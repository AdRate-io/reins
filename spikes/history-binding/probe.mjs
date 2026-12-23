/**
 * 5.6 起"历史改过就拒收"的检查，会不会撞上 reins 自己改视图的动作（2026-12-23）。
 *
 * 官方迁移说明：带思考块回放时，若它之前的 system / tools / 消息被改过，Opus 5.6 / Sonnet 5.6 / Fable 5.2 对所有账号缺省回 400。
 * reins 的折叠会改前文，而执行 compact 的那一轮连同思考原样保留。经真实 runLoop + compact()，走 CF 网关官方端点。
 *
 *   plain    两轮工具往返，不折叠（对照：只追加，应当通过）
 *   compact  工具往返 → 用户请它整理 → 整理后继续干活
 *
 *   仓库根 pnpm build，然后 node spikes/history-binding/probe.mjs [--dry] [--models claude-sonnet-5-6,claude-sonnet-5-5] [--repeats 2]
 */
import { compact } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { anthropicMessages } from "../../packages/lowering-fetch/dist/index.js"
import { cfGatewayBase, need } from "../../scripts/local-env.mjs"
import { drain, eventsOf, opt } from "../forks-live/common.mjs"

const DRY = process.argv.includes("--dry")
const IDS = opt("--models", "claude-sonnet-5-6,claude-sonnet-5-5").split(",")
const REPEATS = Number(opt("--repeats", "2"))
const STOCK = { A: 17, B: 42, C: 23 }
const tools = [
  {
    name: "stock",
    description: "Stock level of one shelf (A, B or C).",
    inputSchema: { type: "object", properties: { shelf: { type: "string" } }, required: ["shelf"] },
    risk: "low",
    execute: ({ shelf }) => `shelf ${shelf}: ${STOCK[shelf] ?? "unknown"} boxes`,
  },
]
const user = (text) => [
  { type: "core.user_message", actor: "user", payload: { content: [{ type: "text", text }] } },
]
const STEPS = {
  plain: [
    "先只查 A 架库存，查完想一想：每箱 13 件、每天出 29 件，还够卖几天？",
    "再查 B 架，按同样口径算，并比较 A、B 哪个先断货。",
  ],
  compact: [
    "先只查 A 架库存，查完想一想：每箱 13 件、每天出 29 件，还够卖几天？",
    "先仔细想清楚哪些数字之后算账要用、哪些可以丢，想好后调用 compact 整理上下文，整理完接着查 B 架，按同样口径算，并比较 A、B 哪个先断货。",
    "再查 C 架，三个架子按断货先后排个序。",
  ],
}

async function cell(id, name) {
  const bound = anthropicMessages(id, {
    provider: "anthropic",
    baseUrl: `${cfGatewayBase()}/anthropic/v1`,
    apiKey: "",
    auth: "none",
    headers: { "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` },
    requestOptions: { max_tokens: 6000, output_config: { effort: "high" } },
  })
  const log = new InMemoryEventLog()
  /** 每个请求：历史里回放了几个思考块、含不含摘要——"折叠后还回放着折叠那一轮的思考"才算测到 */
  const replayed = []
  const lowering = new Proxy(bound.lowering, {
    get: (t, k) => {
      const v = t[k]
      if (k !== "toRequest") return typeof v === "function" ? v.bind(t) : v
      return (input) => {
        const req = t.toRequest(input)
        const body = JSON.stringify(req.payload.body)
        replayed.push(
          `${(body.match(/"type":"thinking"/g) ?? []).length - (/"thinking":\{"type":"thinking"/.test(body) ? 1 : 0)}${input.events.some((e) => e.type === "core.compaction") ? "+摘要" : ""}`,
        )
        return req
      }
    },
  })
  const states = []
  for (const text of STEPS[name]) {
    const r = await drain(
      runLoop({
        sessionId: "s",
        log,
        lowering,
        model: bound.model,
        systemPrompt: "你是仓库助理，回答简短。",
        tools,
        sockets: [compact()],
        input: user(text),
        maxTurns: 8,
      }),
    )
    states.push(r.status)
    if (r.status !== "done") break
  }
  const events = await eventsOf(log, "s")
  const count = (t) => events.filter((e) => e.type === t).length
  return {
    id,
    name,
    states,
    replayed,
    thinking: count("core.model_thinking"),
    compactions: count("core.compaction"),
    errors: events.filter((e) => e.type === "core.error").map((e) => String(e.payload.message).slice(0, 420)),
    tokens: events
      .filter((e) => e.type === "core.budget_usage")
      .reduce(
        (s, e) => ({
          input:
            s.input +
            (e.payload.tokens.input ?? 0) +
            (e.payload.tokens.cacheRead ?? 0) +
            (e.payload.tokens.cacheWrite ?? 0),
          output: s.output + (e.payload.tokens.output ?? 0),
        }),
        { input: 0, output: 0 },
      ),
  }
}

const jobs = IDS.flatMap((id) =>
  Object.keys(STEPS).flatMap((n) => Array.from({ length: REPEATS }, () => [id, n])),
)
if (DRY) {
  // 每格至多约 8 个请求、每个约 3K 输入 / 600 输出
  console.log(`${jobs.length} 格，上限 ≈ $${(jobs.length * 8 * ((3000 * 2 + 600 * 10) / 1e6)).toFixed(2)}`)
} else {
  const rows = await Promise.all(
    jobs.map(([id, n]) => cell(id, n).catch((err) => ({ id, name: n, threw: String(err).slice(0, 300) }))),
  )
  let usd = 0
  for (const r of rows) {
    if (r.tokens) usd += (r.tokens.input * 2 + r.tokens.output * 10) / 1e6
    console.log(JSON.stringify(r))
  }
  console.log(`== 实花 ≈ $${usd.toFixed(3)}（缓存按全价，是上限）`)
}
