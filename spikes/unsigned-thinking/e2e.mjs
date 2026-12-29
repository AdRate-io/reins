/**
 * 空签名的思考照样带回，经 reins 整条跑一遍（方案 `docs/implementation-plans/2026-12-29-空签名的思考照样带回.md` §5.2）。
 * 真实 runLoop + lowering-fetch 的构建产物，线路 OpenCode Go。三件前后依赖的工具：查订单号 → 查仓库 → 查库存，值每次随机。
 *
 *   chain       两个型号各 2 遍，声明 acceptsUnsignedThinking
 *   stop-mid    两个型号各 1 遍：第二次请求思考到一半停止，再说一句接着跑。半截的那段不许带
 *   stop-closed 两个型号各 1 遍：第二次请求刚想完、还没说话就停止。只有思考的一轮整条不许发
 *               qwen4-max 在这条链上只有第一步思考，停第二次停不到思考上（2026-12-29 首跑两格"没测到"），用 --stop-on 1
 *   summarized  qwen4-max 2 遍，开思考摘要、**不声明**：带密文签名的本来就该带回，验这条现成的路走得通
 *
 * 判据（跑之前定死，全中才算过）：
 *   1. 每次请求体里的思考块（正文、签名、顺序）与线上原始字节里收到的逐字相同。"该带哪些"从原始 SSE 另算一遍，不用库的解析：
 *      收了尾、这一轮有正文或调用、签名符合该格（空 / 非空）
 *   2. 带回的落点都是 exact/thinking-block；没带的都是 dropped
 *   3. 每次请求 200，run 以 done 结束，最后的答复里有库存数
 *   4. 至少带回过一段思考；停止的两格停的那一轮确实收到了思考，否则记"没测到"，不算过
 *
 * 用法（先在仓库根 pnpm build；不带参数只打印用法，不发请求）：
 *   node spikes/unsigned-thinking/e2e.mjs --dry
 *   node spikes/unsigned-thinking/e2e.mjs --run --dump <f.jsonl> [--cells chain,stop-mid,stop-closed,summarized] [--models …] [--stop-on 1] [--limit 0.5]
 */
import { randomInt } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { defineTool, InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { anthropicMessages } from "../../packages/lowering-fetch/dist/index.js"
import { need } from "../../scripts/local-env.mjs"
import { consume, costOf, PRICE } from "./wire.mjs"

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : dflt
}
const CELLS = opt("--cells", "chain,stop-mid,stop-closed,summarized").split(",")
const MODELS = opt("--models", "qwen4-max,qwen3.8-flash").split(",")
const LIMIT_USD = Number(opt("--limit", "0.5"))
/** 停在第几次请求；停的那次得真的在思考才算测到 */
const STOP_ON = Number(opt("--stop-on", "2"))
const MAX_TOKENS = 8192
const REPEATS = { chain: 2, "stop-mid": 1, "stop-closed": 1, summarized: 2 }
/** 干跑假定：每次请求的输出 token（Onkeep 量到的每步思考长度）与起步输入 */
const ASSUMED_OUTPUT = { "qwen4-max": 1400, "qwen3.8-flash": 4500 }
const BASE_INPUT = 700
const SUMMARIZED = { thinking: { type: "enabled", budget_tokens: 4096, display: "summarized" } }

const SYSTEM = "你是仓库的 AI 同事，帮忙查订单。用中文简短回复。"
const ASK = "帮我看下客户「青禾」最近那笔订单，货在哪个仓，那个仓里这款还剩多少件？"

function scene() {
  const order = `SO-${randomInt(10_000, 100_000)}`
  const warehouse = `WH-${randomInt(100, 1000)}`
  const stock = String(randomInt(1000, 10_000))
  const tool = (name, description, key, expected, answer) =>
    defineTool({
      name,
      description,
      risk: "low",
      inputSchema: { type: "object", properties: { [key]: { type: "string" } }, required: [key] },
      execute: (args) => (String(args[key]).includes(expected) ? answer : `查不到 ${String(args[key])}`),
    })
  const tools = [
    tool("find_order", "按客户名查最近一笔订单的订单号。", "customer", "青禾", `最近订单：${order}`),
    tool("get_order", "按订单号查商品与发货仓。", "order_id", order, `商品：折叠桌；发货仓：${warehouse}`),
    tool("get_stock", "按仓库编号查折叠桌的库存。", "warehouse_id", warehouse, `折叠桌库存 ${stock} 件`),
  ]
  return { tools, stock }
}

const thinkingFrames = { "stop-mid": '"thinking_delta"', "stop-closed": '"content_block_stop"' }

/** 截下请求体与原始响应；stopAt 给了就在第二次请求里、凑够那种帧后停止，后面的字节不再往下送 */
function tap(stopAt, abort) {
  const wire = []
  const fetchTapped = async (url, init) => {
    const entry = { request: JSON.parse(init.body), status: 0, raw: "", stopped: false }
    wire.push(entry)
    const res = await fetch(url, init)
    entry.status = res.status
    if (!res.ok || !res.body) {
      entry.raw = await res.text()
      return new Response(entry.raw, { status: res.status, headers: res.headers })
    }
    const stopping = stopAt !== undefined && wire.length === STOP_ON
    const decoder = new TextDecoder()
    let buffer = ""
    let seen = 0
    const body = res.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          if (entry.stopped) return
          if (!stopping) {
            entry.raw += decoder.decode(chunk, { stream: true })
            controller.enqueue(chunk)
            return
          }
          // 要停的这一次按整帧往下送，停的位置才准
          buffer += decoder.decode(chunk, { stream: true })
          while (!entry.stopped) {
            const end = /\r?\n\r?\n/.exec(buffer)
            if (!end) break
            const frame = buffer.slice(0, end.index + end[0].length)
            buffer = buffer.slice(frame.length)
            entry.raw += frame
            controller.enqueue(new TextEncoder().encode(frame))
            if (frame.includes(thinkingFrames[stopAt])) seen++
            if (seen >= (stopAt === "stop-mid" ? 5 : 1)) {
              entry.stopped = true
              setTimeout(abort, 100)
            }
          }
        },
      }),
    )
    return new Response(body, { status: res.status, headers: res.headers })
  }
  return { wire, fetchTapped }
}

const signatureOf = (b) => (b.startSignature ?? "") + b.signatureDeltas.join("")

async function cell({ name, model, i }) {
  const { tools, stock } = scene()
  const summarized = name === "summarized"
  const ac = new AbortController()
  const { wire, fetchTapped } = tap(name.startsWith("stop-") ? name : undefined, () => ac.abort())
  const bound = anthropicMessages(model, {
    provider: "opencode-go",
    baseUrl: need("OPENCODE_GO_BASE_URL").replace(/\/+$/, ""),
    apiKey: need("OPENCODE_GO_API_KEY"),
    contextWindow: 200_000,
    maxOutputTokens: MAX_TOKENS,
    reasoning: true,
    cost: PRICE[model],
    sessionAffinityHeader: "x-opencode-session",
    timeoutMs: 180_000,
    fetch: fetchTapped,
    ...(summarized ? { requestOptions: SUMMARIZED } : { anthropic: { acceptsUnsignedThinking: true } }),
  })
  const landings = []
  const lowering = Object.create(bound.lowering, {
    toRequest: {
      value: (input) => {
        const req = bound.lowering.toRequest(input)
        landings.push(req.landings.filter((l) => l.type === "core.model_thinking"))
        return req
      },
    },
  })
  const log = new InMemoryEventLog()
  const run = async (input, signal) => {
    const gen = runLoop({
      sessionId: "main",
      log,
      lowering,
      model: bound.model,
      systemPrompt: SYSTEM,
      tools,
      input,
      ...(signal ? { signal } : {}),
    })
    const events = []
    let step = await gen.next()
    for (; !step.done; step = await gen.next()) events.push(step.value)
    return { status: step.value.status, events }
  }
  let last = await run(ASK, ac.signal)
  const firstStatus = last.status
  if (name.startsWith("stop-")) last = await run("刚才手滑点了停止，接着查吧。")

  // 每次响应按原始字节另解析一遍，算出下一次请求该带哪些思考
  const replies = await Promise.all(wire.map((w) => consume(new Response(w.raw).body)))
  const eligible = (r) =>
    r.blocks.some((b) => b.type === "tool_use" || (b.type === "text" && b.text !== ""))
      ? r.blocks
          .filter((b) => b.type === "thinking" && b.closed && (b.text !== "" || signatureOf(b) !== ""))
          .map((b) => ({ type: "thinking", thinking: b.text, signature: signatureOf(b) }))
      : []
  const problems = []
  let carried = 0
  wire.forEach((w, n) => {
    if (w.status !== 200) problems.push(`第 ${n + 1} 次请求 ${w.status} ${w.raw.slice(0, 300)}`)
    const want = replies.slice(0, n).flatMap(eligible)
    const got = w.request.messages
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content)
      .filter((b) => b.type === "thinking")
    if (JSON.stringify(got) !== JSON.stringify(want))
      problems.push(`第 ${n + 1} 次请求的思考与收到的不同：该带 ${want.length} 段，带了 ${got.length} 段`)
    if (got.some((b) => (b.signature !== "") !== summarized))
      problems.push(`第 ${n + 1} 次请求的签名${summarized ? "有空的" : "不是空的"}`)
    const exact = (landings[n] ?? []).filter((l) => l.kind === "exact" && l.landing === "thinking-block")
    const dropped = (landings[n] ?? []).filter((l) => l.kind === "dropped")
    if (exact.length !== got.length || exact.length + dropped.length !== (landings[n] ?? []).length)
      problems.push(`第 ${n + 1} 次请求的落点对不上：${JSON.stringify(landings[n])}`)
    carried = Math.max(carried, got.length)
  })
  if (last.status !== "done") problems.push(`run 以 ${last.status} 结束`)
  const answer = last.events
    .filter((e) => e.type === "core.model_text")
    .map((e) => e.payload.text)
    .join("\n")
  if (!answer.replaceAll(",", "").includes(stock))
    problems.push(`答复里没有库存数 ${stock}：${answer.slice(0, 200)}`)
  if (carried === 0) problems.push("没测到：一段思考都没带回过")
  if (name.startsWith("stop-")) {
    const cut = replies[STOP_ON - 1]
    const thought = cut?.blocks.filter((b) => b.type === "thinking" && b.text !== "") ?? []
    const closed = thought.some((b) => b.closed)
    if (!wire[STOP_ON - 1]?.stopped || !thought.length || closed !== (name === "stop-closed"))
      problems.push(
        `没测到：停的那一轮 ${JSON.stringify(cut?.blocks.map((b) => [b.type, b.text.length, b.closed]))}`,
      )
    const kept = (landings.at(-1) ?? []).filter((l) => l.kind === "dropped")
    if (kept.length !== 1) problems.push(`停掉的那段该有且只有一条 dropped，实际 ${kept.length}`)
  }
  const usage = { input_tokens: 0, output_tokens: 0 }
  for (const r of replies) for (const [k, v] of Object.entries(r.usage)) usage[k] = (usage[k] ?? 0) + v
  return {
    cell: name,
    model,
    i,
    ok: problems.length === 0,
    problems,
    firstStatus,
    requests: wire.length,
    carried,
    thinkingChars: replies.map((r) =>
      r.blocks.filter((b) => b.type === "thinking").map((b) => b.text.length),
    ),
    signatures: replies.map((r) =>
      r.blocks.filter((b) => b.type === "thinking").map((b) => signatureOf(b).length),
    ),
    notes: (landings.at(-1) ?? []).map((l) => `${l.kind}/${l.landing} ${l.note ?? ""}`),
    answer,
    usage,
    usd: costOf({ model, usage }),
    wire: wire.map((w) => ({ status: w.status, request: w.request, raw: w.raw })),
  }
}

const jobs = CELLS.flatMap((name) =>
  MODELS.filter((m) => name !== "summarized" || m === "qwen4-max").flatMap((model) =>
    Array.from({ length: REPEATS[name] }, (_, i) => ({ name, model, i })),
  ),
)

if (flag("--dry")) {
  let expected = 0
  let ceiling = 0
  for (const j of jobs) {
    // 链子正常 4 次请求；停止的两格多 1 次
    const requests = j.name.startsWith("stop-") ? 5 : 4
    for (const [out, add] of [
      [ASSUMED_OUTPUT[j.model], (v) => (expected += v)],
      [MAX_TOKENS, (v) => (ceiling += v)],
    ])
      for (let n = 0; n < requests; n++)
        add(((BASE_INPUT + n * (out + 150)) * PRICE[j.model].input + out * PRICE[j.model].output) / 1e6)
  }
  console.log(jobs.map((j) => `${j.name} ${j.model} #${j.i}`).join("\n"))
  console.log(
    `\n${jobs.length} 遍，约 ${jobs.reduce((s, j) => s + (j.name.startsWith("stop-") ? 5 : 4), 0)} 次请求；预计 $${expected.toFixed(3)}（每次输出按 ${JSON.stringify(ASSUMED_OUTPUT)}），每次都顶满输出 $${ceiling.toFixed(2)}；花到 $${LIMIT_USD} 不再开新的一遍`,
  )
} else if (flag("--run")) {
  const dump = opt("--dump")
  if (!dump || existsSync(dump)) throw new Error("真跑要给一个还不存在的 --dump <f.jsonl>")
  mkdirSync(path.dirname(path.resolve(dump)), { recursive: true })
  let spent = 0
  let next = 0
  let failed = 0
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]
        if (spent >= LIMIT_USD) {
          console.log(`花到上限，没跑：${job.name} ${job.model} #${job.i}`)
          failed++
          continue
        }
        const r = await cell(job).catch((e) => ({
          cell: job.name,
          model: job.model,
          i: job.i,
          ok: false,
          problems: [String(e?.stack ?? e)],
          usd: 0,
        }))
        spent += r.usd
        if (!r.ok) failed++
        appendFileSync(dump, `${JSON.stringify(r)}\n`)
        console.log(
          `${r.ok ? "过  " : "没过"} ${r.cell} ${r.model} #${r.i}  请求 ${r.requests}  带回最多 ${r.carried} 段  思考字数 ${JSON.stringify(r.thinkingChars)}  签名长 ${JSON.stringify(r.signatures)}  $${r.usd.toFixed(4)}`,
        )
        for (const p of r.problems) console.log(`     ${p}`)
        if (r.cell.startsWith("stop-")) for (const n of r.notes ?? []) console.log(`     ${n}`)
      }
    }),
  )
  console.log(
    `\n${jobs.length} 遍，没过 ${failed}，按用量算约 $${spent.toFixed(4)}（中途停止的那次请求没有用量，少算一点）`,
  )
  if (failed) process.exitCode = 1
} else console.log("用法：--dry | --run --dump <f.jsonl>（见文件头）")
