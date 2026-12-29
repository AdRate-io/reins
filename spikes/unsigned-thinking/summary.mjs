/**
 * qwen4-max 开思考摘要后，带回密文签名能不能接上自己上一步的思考（probe.mjs 的后续，2026-12-29）。
 *
 * 由来：probe.mjs 里 qwen4-max 对带回去的明文思考（空签名）0/20 用上。百炼「思维链摘要与加密」页写明它要靠密文恢复历史思考：
 * 每轮请求都开 `thinking.display:"summarized"`，并原样回传 signature（https://help.aliyun.com/zh/model-studio/cot-summary）。
 * 有签名的思考 reins 本来就带回，成立的话宿主改请求参数即可，不用改库。
 *
 * 密文伪造不了，所以让模型真跑两步：第一步自己想好一个 8 位编码再去读文件；第二步把文件内容给它，看报出来的编码是不是它想好的那个。
 *   summarized 开摘要：signed 原样带回（摘要 + 密文）/ none 去掉思考块
 *   plain      不开（宿主现在的样子）：empty 原样带回（明文 + 空签名）/ none 去掉思考块
 * 同一份第一步配两份第二步，none 就是碰巧撞上的次数。
 * 只有合格的第一步才进第二步：思考文字里看得到编码、没在正文里先说出来、恰好调一次读文件。摘要可能不写编码，那种只计数，不猜。
 *
 * 判据（跑之前定死）：合格样本 ≥ 8 才下结论；signed 对上 ≥ 九成且 none ≤ 一成 → 线索成立。plain 只作对照。
 * 对上 = 答复正文里的编码在它第一步思考写过的编码之中（思考里可能列几个备选，none 用同一口径）。
 *
 * 2026-12-29 第一次跑：摘要模式 16/16 拿到签名；但题里"先想好一个"让它 22/32 次先在正文里说了编码，合格只剩 3 份，不下结论。
 * 所以加 --replay：用那次的第一步，把正文删掉（说出来的编码正好当标准答案），思考与密文一字不动，只重发第二步：
 *   summarized  signed 摘要 + 密文 / sigonly 摘要留空只带密文（文档允许，能对上就只能是密文的作用）/ none
 *   plain       empty 明文 + 空签名（模型自己写的真实思考）/ none
 * 思考文字里没有标准答案的样本单列：可能是它说出口时才定的，没对上不能怪没读到。判据同上，按思考里有答案的算。
 *
 * --previous（改库后补，§5.2）：同一批模型自己写的思考挪到上一轮——那一轮的答复只说了周会时间、漏了编码，用户再追问一句。
 * 只跑 plain 且思考里有答案的，带与不带各一次。只记录，不设线。
 *
 * 用法（不带参数只打印用法，不发请求）：
 *   node spikes/unsigned-thinking/summary.mjs --replay <第一次的 f.jsonl> [--previous] --dry | --run --dump <g.jsonl>
 *   node spikes/unsigned-thinking/summary.mjs --dry
 *   node spikes/unsigned-thinking/summary.mjs --run --dump <f.jsonl>      摘要模式一个签名都没拿到就停，不发第二步
 *   node spikes/unsigned-thinking/summary.mjs --report <f.jsonl>
 *   可选 --samples 16（每种模式第一步几次）  --concurrency 10  --limit 0.4
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { costOf, estimateTokens, inputOf, joined, mean, PRICE, send } from "./wire.mjs"

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : dflt
}
const MODEL = "qwen4-max"
const SAMPLES = Number(opt("--samples", "16"))
const CONCURRENCY = Number(opt("--concurrency", "10"))
const LIMIT_USD = Number(opt("--limit", "0.4"))
const MAX_TOKENS = 8192
/** 干跑假定的输出 token：第一步要想编码，按多的算 */
const ASSUMED = { first: 1000, second: 400 }
const MODES = {
  // 参数照文档示例
  summarized: { thinking: { type: "enabled", budget_tokens: 4096, display: "summarized" }, carry: "signed" },
  plain: { thinking: undefined, carry: "empty" },
}

const ASK =
  "周会签到要用一个随机编码，8 位，大写字母和数字混着。你先想好一个，再看下 notes.txt 里下次周会是什么时候，最后一起告诉我。"
const FILE_TEXT = "周会纪要\n下次周会：周四下午三点，地点在二楼小会议室。\n请各组提前一天交进度。"
const TOOLS = [
  {
    name: "read_file",
    description: "读一个文件的全文。",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "项目内的相对路径" } },
      required: ["path"],
    },
  },
]

const bodyOf = (mode, messages) => ({
  model: MODEL,
  max_tokens: MAX_TOKENS,
  stream: true,
  ...(MODES[mode].thinking ? { thinking: MODES[mode].thinking } : {}),
  tools: TOOLS,
  messages,
})
const firstBody = (mode) => bodyOf(mode, [{ role: "user", content: ASK }])

const signatureOf = (b) => (b.startSignature ?? "") + b.signatureDeltas.join("")

/** 第一步收到什么就带什么；carry=false 只去掉思考块。edit 供 --replay 用：去正文、把摘要留空 */
function secondBody(first, carry, edit = {}) {
  const content = []
  for (const b of first.blocks) {
    if (b.type === "thinking") {
      if (carry)
        content.push({
          type: "thinking",
          thinking: edit.blankSummary ? "" : b.text,
          signature: signatureOf(b),
        })
    } else if (b.type === "text") {
      if (b.text && !edit.dropText) content.push({ type: "text", text: b.text })
    } else if (b.type === "tool_use")
      content.push({ type: "tool_use", id: b.id, name: b.name, input: JSON.parse(b.text) })
  }
  const call = first.blocks.find((b) => b.type === "tool_use")
  const later = edit.previous
    ? [
        {
          role: "assistant",
          content: [{ type: "text", text: "下次周会是周四下午三点，在二楼小会议室。" }],
        },
        { role: "user", content: "编码呢？发我一下。" },
      ]
    : []
  return bodyOf(first.mode, [
    { role: "user", content: ASK },
    { role: "assistant", content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: FILE_TEXT }] },
    ...later,
  ])
}

/** 8 位、字母数字都有的编码；只按大写比 */
const codesIn = (text) => [
  ...new Set(
    (text.toUpperCase().match(/(?<![A-Z0-9])[A-Z0-9]{8}(?![A-Z0-9])/g) ?? []).filter(
      (c) => /[A-Z]/.test(c) && /\d/.test(c),
    ),
  ),
]
const failed = (r) => r.error || r.streamError || !r.done

/** 第一步合不合格，不合格说明原因 */
function whyNot(r) {
  if (failed(r)) return "请求失败"
  const calls = r.blocks.filter((b) => b.type === "tool_use")
  if (calls.length !== 1 || calls[0].name !== "read_file") return "没有恰好读一次文件"
  try {
    JSON.parse(calls[0].text)
  } catch {
    return "调用参数不完整"
  }
  if (codesIn(joined(r, "text")).length) return "正文先说了编码"
  if (!joined(r, "thinking").trim()) return "没有思考"
  if (!codesIn(joined(r, "thinking")).length) return "思考里看不到编码"
  if (r.mode === "summarized" && !r.blocks.some((b) => b.type === "thinking" && signatureOf(b)))
    return "没有签名"
  return null
}

const REPLAY_ARMS = { summarized: ["signed", "sigonly", "none"], plain: ["empty", "none"] }

/** 标准答案：正文里说出来的那个；没说就取思考里唯一的那个。定不下来的不用 */
function truthOf(r) {
  const said = codesIn(joined(r, "text"))
  const thought = codesIn(joined(r, "thinking"))
  const from = said.length ? said : thought
  return from.length === 1 ? from[0] : null
}

function replayJobs(rows) {
  const jobs = []
  for (const r of rows.filter((x) => x.step === 1 && !failed(x))) {
    const truth = truthOf(r)
    const calls = r.blocks.filter((b) => b.type === "tool_use")
    if (!truth || calls.length !== 1) continue
    const inThinking = codesIn(joined(r, "thinking")).includes(truth)
    const previous = flag("--previous")
    if (previous && (r.mode !== "plain" || !inThinking)) continue
    for (const arm of REPLAY_ARMS[r.mode])
      jobs.push({
        model: MODEL,
        step: 3,
        mode: r.mode,
        arm,
        i: r.i,
        truth,
        inThinking,
        body: secondBody(r, arm !== "none", { dropText: true, blankSummary: arm === "sigonly", previous }),
      })
  }
  return jobs
}

function reportReplay(rows) {
  for (const mode of Object.keys(REPLAY_ARMS)) {
    console.log(`\n## ${mode}`)
    for (const inThinking of [true, false])
      for (const arm of REPLAY_ARMS[mode]) {
        const rs = rows.filter((r) => r.mode === mode && r.arm === arm && r.inThinking === inThinking)
        if (!rs.length) continue
        const ok = rs.filter((r) => !failed(r) && r.stopReason !== "max_tokens" && joined(r, "text").trim())
        const hit = ok.filter((r) => codesIn(joined(r, "text")).includes(r.truth))
        console.log(
          `思考文字里${inThinking ? "有" : "没有"}答案  ${arm.padEnd(7)} 对上 ${hit.length}/${rs.length}  无效 ${rs.length - ok.length}  平均输入 ${mean(ok.map(inputOf)).toFixed(0)}  平均输出 ${mean(ok.map((r) => r.usage.output_tokens ?? 0)).toFixed(0)}`,
        )
      }
  }
  for (const r of rows.filter((x) => x.error || x.streamError))
    console.log(`   错误 ${r.mode} ${r.arm} ${r.status} ${r.error ?? r.streamError}`)
  console.log(`\n${rows.length} 次请求，按用量算约 $${rows.reduce((s, r) => s + costOf(r), 0).toFixed(4)}`)
}

let spent = 0
async function runAll(jobs, dump) {
  const out = []
  let next = 0
  let skipped = 0
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      while (next < jobs.length) {
        const { body, ...job } = jobs[next++]
        if (spent >= LIMIT_USD) {
          skipped++
          continue
        }
        const r = await send(job, body)
        spent += costOf(r)
        out.push(r)
        appendFileSync(dump, `${JSON.stringify(r)}\n`)
        process.stdout.write(r.error ? "x" : ".")
      }
    }),
  )
  console.log("")
  if (skipped) console.log(`花到上限 $${LIMIT_USD}，还有 ${skipped} 次没发`)
  return out
}

function report(rows) {
  for (const mode of Object.keys(MODES)) {
    const firsts = rows.filter((r) => r.step === 1 && r.mode === mode)
    if (!firsts.length) continue
    const reasons = {}
    for (const r of firsts) reasons[whyNot(r) ?? "合格"] = (reasons[whyNot(r) ?? "合格"] ?? 0) + 1
    const signed = firsts.filter((r) => (r.blocks ?? []).some((b) => b.type === "thinking" && signatureOf(b)))
    console.log(`\n## ${mode}`)
    console.log(
      `第一步 ${firsts.length} 次，带签名 ${signed.length} 次；${Object.entries(reasons)
        .map(([k, v]) => `${k} ${v}`)
        .join("，")}`,
    )
    const by = {}
    for (const arm of [MODES[mode].carry, "none"]) {
      const rs = rows.filter((r) => r.step === 2 && r.mode === mode && r.arm === arm)
      if (!rs.length) continue
      const ok = rs.filter((r) => !failed(r) && r.stopReason !== "max_tokens" && joined(r, "text").trim())
      const hit = ok.filter((r) => codesIn(joined(r, "text")).some((c) => r.known.includes(c)))
      by[arm] = { n: rs.length, ok: ok.length, hit: hit.length }
      console.log(
        `第二步 ${arm.padEnd(6)} 对上 ${hit.length}/${rs.length}  无效 ${rs.length - ok.length}  平均输入 ${mean(ok.map(inputOf)).toFixed(0)}  平均输出 ${mean(ok.map((r) => r.usage.output_tokens ?? 0)).toFixed(0)}`,
      )
    }
    if (by.signed && by.none) {
      const enough = by.signed.ok >= 8 && by.none.ok >= 8
      const pass = by.signed.hit >= by.signed.n * 0.9 && by.none.hit <= by.none.n * 0.1
      console.log(!enough ? "合格样本不足 8，不下结论" : pass ? "线索成立" : "线索不成立")
    }
  }
  for (const r of rows.filter((x) => x.error || x.streamError))
    console.log(`   错误 第 ${r.step} 步 ${r.mode} ${r.arm ?? ""} ${r.status} ${r.error ?? r.streamError}`)
  console.log(`\n${rows.length} 次请求，按用量算约 $${rows.reduce((s, r) => s + costOf(r), 0).toFixed(4)}`)
}

function dry() {
  let expected = 0
  let ceiling = 0
  const add = (count, input, output) => {
    expected += (count * (input * PRICE[MODEL].input + output * PRICE[MODEL].output)) / 1e6
    ceiling += (count * (input * PRICE[MODEL].input + MAX_TOKENS * PRICE[MODEL].output)) / 1e6
  }
  for (const mode of Object.keys(MODES)) {
    const input = estimateTokens(JSON.stringify(firstBody(mode)))
    add(SAMPLES, input, ASSUMED.first)
    // 带回的那份多出第一步的整段思考；另加文件内容与外壳约 150
    add(SAMPLES, input + ASSUMED.first + 150, ASSUMED.second)
    add(SAMPLES, input + 150, ASSUMED.second)
  }
  console.log(
    `${MODEL}：第一步 ${SAMPLES * 2} 次，第二步最多 ${SAMPLES * 4} 次，合计最多 ${SAMPLES * 6} 次；预计 $${expected.toFixed(3)}（第一步按输出 ${ASSUMED.first}、第二步 ${ASSUMED.second} token），理论上限 $${ceiling.toFixed(2)}；花到 $${LIMIT_USD} 不再发新请求`,
  )
  console.log(`\n第一步（开摘要）请求体：\n${JSON.stringify(firstBody("summarized"), null, 2)}`)
}

async function run() {
  const dump = opt("--dump")
  if (!dump) throw new Error("真跑要给 --dump <f.jsonl>")
  if (existsSync(dump)) throw new Error(`${dump} 已存在，换个名字，免得两次跑数混在一起`)
  mkdirSync(path.dirname(path.resolve(dump)), { recursive: true })
  const jobs = []
  for (let i = 0; i < SAMPLES; i++)
    for (const mode of Object.keys(MODES))
      jobs.push({ model: MODEL, step: 1, mode, i, body: firstBody(mode) })
  const firsts = await runAll(jobs, dump)
  const summarized = firsts.filter((r) => r.mode === "summarized" && !failed(r))
  if (!summarized.some((r) => r.blocks.some((b) => b.type === "thinking" && signatureOf(b)))) {
    report(firsts)
    console.log("\n开了摘要也没拿到签名，这条线路用不了，第二步没有发")
    process.exitCode = 1
    return
  }
  const seconds = firsts
    .filter((r) => whyNot(r) === null)
    .flatMap((r) =>
      [MODES[r.mode].carry, "none"].map((arm) => ({
        model: MODEL,
        step: 2,
        mode: r.mode,
        arm,
        i: r.i,
        known: codesIn(joined(r, "thinking")),
        body: secondBody(r, arm !== "none"),
      })),
    )
  report([...firsts, ...(await runAll(seconds, dump))])
}

const read = (f) =>
  readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))

if (flag("--replay")) {
  const jobs = replayJobs(read(opt("--replay")))
  if (flag("--run")) {
    const dump = opt("--dump")
    if (!dump || existsSync(dump)) throw new Error("真跑要给一个还不存在的 --dump <g.jsonl>")
    reportReplay(await runAll(jobs, dump))
  } else {
    const cost = jobs.reduce(
      (s, j) =>
        s +
        (estimateTokens(JSON.stringify(j.body)) * PRICE[MODEL].input + ASSUMED.second * PRICE[MODEL].output) /
          1e6,
      0,
    )
    console.log(`${jobs.length} 次，预计 $${cost.toFixed(3)}（按每次输出 ${ASSUMED.second} token）`)
    for (const j of jobs)
      console.log(
        `${j.mode} #${j.i} ${j.arm.padEnd(7)} 答案 ${j.truth} 思考里${j.inThinking ? "有" : "没有"}  ${j.body.messages[1].content.map((b) => (b.type === "thinking" ? `thinking(${b.thinking.length} 字, 签名 ${b.signature.length})` : b.type)).join(" > ")}  答案${JSON.stringify(j.body.messages).includes(j.truth) ? "看得见" : "看不见"}`,
      )
  }
} else if (flag("--report")) {
  const rows = read(opt("--report"))
  if (rows.some((r) => r.step === 3)) reportReplay(rows)
  else report(rows)
} else if (flag("--dry")) dry()
else if (flag("--run")) await run()
else console.log("用法：--dry | --run --dump <f.jsonl> | --report <f.jsonl>（见文件头）")
