/**
 * 输出触顶时的半截 tool_call（OPT-261125-2，2026-11-30）：线上真实形状 + core 新规则的端到端核实。
 *
 * 第一段 shapes：DeepSeek 直连，极小 max_tokens 逼模型在写工具入参时触顶，三条降级路径各打一次：
 *   chat     lowering-fetch Chat 线（`deepseek()`，api.deepseek.com）
 *   anth     lowering-fetch Anthropic 线（DeepSeek 官方 Anthropic 端口）
 *   pi       lowering-pi（pi-ai 0.85.1 anthropic-messages，同一端口）
 * 每格记：stopReason、每个 tool_call 的 name / args 类型 / args 预览，原始 SSE 落 out.json（已 gitignore）。
 *
 * 第二段 e2e：core runLoop（缺省 Chat 线，`E2E_PATH=anth` 换 Anthropic 端口），第一次模型调用用小 max_tokens（`FIRST_MAX`，
 * 缺省 60；让"先写标题、再写长诗"那一批在触顶时停下），之后的调用放开。判据：第一批最后一个调用落了
 * OUTPUT_LIMIT_NOT_EXECUTED_TEXT、没执行，前面完整的照常执行，模型随后重发并写成。
 *
 * 运行：仓库根 `pnpm build`，然后 `node spikes/length-truncated-tool-call/probe.mjs [shapes|e2e|all] [--repeats 3]`；
 * 密钥从仓库根 `.env.local` 读（经 scripts/local-env.mjs，DEEPSEEK_API_KEY）。
 */
import { writeFile } from "node:fs/promises"
import { InMemoryEventLog, OUTPUT_LIMIT_NOT_EXECUTED_TEXT, runLoop } from "../../packages/core/dist/index.js"
import { anthropicMessages, deepseek } from "../../packages/lowering-fetch/dist/index.js"
import { PiAiLowering } from "../../packages/lowering-pi/dist/index.js"
import { need } from "../../scripts/local-env.mjs"

const key = need("DEEPSEEK_API_KEY")
const MODEL_ID = process.env.MODEL ?? "deepseek-flash"
const ANTHROPIC_PORT = "https://api.deepseek.com/anthropic"
const which = process.argv[2] ?? "all"
const ri = process.argv.indexOf("--repeats")
const repeats = ri >= 0 ? Number(process.argv[ri + 1]) : 3

/** 原始响应体按格记下（out.json） */
const raw = []
let totalCostUsd = 0

/** 把响应体整段读成文本再交回：留原件，同时不改变降级层看到的字节 */
function recordingFetch(label) {
  return async (url, init) => {
    const res = await fetch(url, init)
    const text = await res.text()
    raw.push({ label, url: String(url), status: res.status, body: text })
    return new Response(text, { status: res.status, headers: res.headers })
  }
}

const WRITE_FILE = {
  name: "write_file",
  description: "Write text content to a file.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
}
const SYSTEM =
  "You are a file assistant. Always act through the tools; never write the file content in plain text."
/** shapes 用：一个入参很长的调用，触顶落在入参中间 */
const SHAPE_TASK =
  "Write a 200-word poem about the sea to /tmp/out/sea.txt with write_file. Call the tool right away, no explanations."
/** e2e 用：两个互不依赖的写，短的在前、长的在后，小 max_tokens 让第二个被截断 */
const TASK =
  "Do both in this one reply, in this order, with no explanations: write the title 'Sea' to /tmp/out/title.txt, " +
  "then write a 200-word poem about the sea to /tmp/out/sea.txt. Use write_file for both."

function userMessage(text) {
  return {
    id: "u1",
    seq: 1,
    at: Date.now(),
    sessionId: "probe",
    schemaVersion: 1,
    type: "core.user_message",
    actor: "user",
    payload: { content: [{ type: "text", text }] },
  }
}

function describeArgs(args) {
  const type = typeof args === "string" ? "string" : Array.isArray(args) ? "array" : typeof args
  const preview = (typeof args === "string" ? args : JSON.stringify(args)).slice(-80)
  return { type, preview }
}

/** 三条路径的 lowering 与 model ref；maxTokens 由各自协议的字段带 */
function upstream(path, maxTokens) {
  if (path === "chat") {
    const b = deepseek(MODEL_ID, {
      apiKey: key,
      // DeepSeek 缺省开思考，思考会先吃掉 max_tokens；关掉才能让触顶落在工具入参上
      requestOptions: { max_tokens: maxTokens, thinking: { type: "disabled" } },
      fetch: recordingFetch(`chat/${maxTokens}`),
    })
    return b
  }
  if (path === "anth") {
    return anthropicMessages(MODEL_ID, {
      provider: "deepseek",
      baseUrl: ANTHROPIC_PORT,
      apiKey: key,
      requestOptions: { max_tokens: maxTokens, thinking: { type: "disabled" } },
      fetch: recordingFetch(`anth/${maxTokens}`),
    })
  }
  const model = {
    provider: "probe",
    id: MODEL_ID,
    api: "anthropic-messages",
    baseUrl: ANTHROPIC_PORT,
    reasoning: false,
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    images: false,
  }
  return {
    model: { provider: "probe", id: MODEL_ID },
    lowering: new PiAiLowering({
      apiKey: () => key,
      fetch: recordingFetch(`pi/${maxTokens}`),
      models: [model],
      requestOptions: () => ({ maxTokens, thinkingEnabled: false }),
    }),
  }
}

async function shapes() {
  const rows = []
  for (const path of ["chat", "anth", "pi"]) {
    for (const maxTokens of [30, 60]) {
      const { model, lowering } = upstream(path, maxTokens)
      const req = lowering.toRequest({
        events: [userMessage(SHAPE_TASK)],
        tools: [WRITE_FILE],
        model,
        systemPrompt: SYSTEM,
      })
      const drafts = []
      let outcome
      let thrown
      try {
        const gen = lowering.stream(req, {})
        while (true) {
          const step = await gen.next()
          if (step.done) {
            outcome = step.value
            break
          }
          drafts.push(step.value)
        }
      } catch (e) {
        thrown = String(e?.message ?? e).slice(0, 300)
      }
      totalCostUsd += outcome?.costUsd ?? 0
      const calls = drafts
        .filter((d) => d.type === "core.tool_call")
        .map((d) => ({ name: d.payload.name, ...describeArgs(d.payload.args) }))
      rows.push({
        path,
        maxTokens,
        stopReason: outcome?.stopReason,
        error: thrown ?? outcome?.errorMessage,
        output: outcome?.usage?.output,
        calls,
      })
      console.log(
        `[${path} max=${maxTokens}] stopReason=${outcome?.stopReason ?? "-"} output=${outcome?.usage?.output ?? "-"}` +
          `${thrown ? ` THROWN ${thrown}` : ""}`,
      )
      for (const c of calls) console.log(`    ${c.name}  args:${c.type}  …${JSON.stringify(c.preview)}`)
    }
  }
  return rows
}

/** 第一次模型调用用小 max_tokens，之后放开：两套 Chat 线按调用次数轮换 */
function switchingLowering(firstMax, path) {
  const small = upstream(path, firstMax)
  const large = upstream(path, 2048)
  let n = 0
  return {
    model: small.model,
    lowering: {
      capabilities: (m) => large.lowering.capabilities(m),
      toRequest: (input) => {
        const l = n++ === 0 ? small.lowering : large.lowering
        const req = l.toRequest(input)
        return { ...req, payload: { l, inner: req } }
      },
      stream: (req, ctx) => req.payload.l.stream(req.payload.inner, ctx),
    },
  }
}

async function e2e() {
  const rows = []
  for (let i = 0; i < repeats; i++) {
    const log = new InMemoryEventLog()
    const executed = []
    const tool = (spec) => ({
      ...spec,
      risk: "low",
      execute: (a) => {
        executed.push({ name: spec.name, args: a })
        return `Wrote ${String(a.content ?? "").length} chars to ${a.path}`
      },
    })
    const { model, lowering } = switchingLowering(
      Number(process.env.FIRST_MAX ?? 60),
      process.env.E2E_PATH ?? "chat",
    )
    const gen = runLoop({
      sessionId: `e2e-${i}`,
      log,
      lowering,
      model,
      tools: [tool(WRITE_FILE)],
      systemPrompt: SYSTEM,
      input: TASK,
      maxTurns: 5,
    })
    let result
    while (true) {
      const step = await gen.next()
      if (step.done) {
        result = step.value
        break
      }
    }
    const events = []
    for await (const e of log.read(`e2e-${i}`)) events.push(e)
    // 按 DeepSeek 峰值价估（上限），与内置价目表同一组数
    const usage = events
      .filter((e) => e.type === "core.budget_usage")
      .reduce(
        (s, e) =>
          s +
          e.payload.tokens.input * 0.3e-6 +
          e.payload.tokens.output * 1.2e-6 +
          (e.payload.tokens.cacheRead ?? 0) * 0.006e-6,
        0,
      )
    totalCostUsd += usage
    const truncated = events.filter(
      (e) => e.type === "core.tool_result" && e.payload.content[0]?.text === OUTPUT_LIMIT_NOT_EXECUTED_TEXT,
    )
    const firstCalls = []
    for (const e of events) {
      if (e.type === "core.budget_usage") break
      if (e.type === "core.tool_call")
        firstCalls.push({ name: e.payload.name, ...describeArgs(e.payload.args) })
    }
    const wrote = executed.some((x) => x.name === "write_file" && String(x.args?.content ?? "").length > 0)
    // 第一批里被截断的那个（最后一个）与它前面的：前面的应已执行，被截断的那个事件没有执行（结果是触顶那句）
    const firstBatchIds = events
      .slice(
        0,
        events.findIndex((e) => e.type === "core.budget_usage"),
      )
      .filter((e) => e.type === "core.tool_call")
      .map((e) => e.payload.toolCallId)
    const truncatedIsLast = truncated.length === 1 && truncated[0].payload.toolCallId === firstBatchIds.at(-1)
    rows.push({
      i,
      status: result.status,
      firstCalls,
      truncated: truncated.length,
      truncatedIsLast,
      executed,
      wrote,
    })
    console.log(
      `[e2e #${i + 1}] ${result.status}  first batch: ${firstCalls.map((c) => `${c.name}(${c.type})`).join(", ")}` +
        `  truncated-results=${truncated.length}  executed=${executed.map((x) => x.name).join(",")}  wrote=${wrote}  truncatedIsLast=${truncatedIsLast}`,
    )
  }
  return rows
}

const out = {}
if (which === "shapes" || which === "all") out.shapes = await shapes()
if (which === "e2e" || which === "all") out.e2e = await e2e()
out.raw = raw
await writeFile(new URL("./out.json", import.meta.url), JSON.stringify(out, null, 2))
console.log(`\n估算花费（DeepSeek 峰值价，上限）：$${totalCostUsd.toFixed(4)}`)
