/**
 * 5.6 起"历史改过就拒收"的检查，会不会撞上 reins 自己改视图的动作（2026-12-23）。
 *
 * 官方迁移说明：带思考块回放时，若它之前的 system / tools / 消息被改过，Opus 5.6 / Sonnet 5.6 / Fable 5.2 对所有账号缺省回 400。
 * 每格都经真实 runLoop，走 CF 网关官方端点。
 *
 *   对照（只追加，应当通过且旧思考照常回放）：
 *     plain      两轮工具往返
 *     lazy       懒加载工具取回后再用（defer_loading + tool_reference）
 *     interject  工具往返途中用户插话（pullInput）
 *     pin        模型钉住一条，再由新的取代它，不折叠
 *   改动前文：
 *     compact    用户请它整理 → 整理后继续干活
 *     truncate   窗口设小，阈值兜底裁掉最旧的几轮
 *     media      带图的消息在后续 run 里被移出（直接写 core.media_omitted）
 *     tools+     第二个 run 多一件工具
 *     toolsText  第二个 run 同名工具换了说明
 *     system     第二个 run 换了系统提示
 *     switch     第二个 run 换成 Sonnet 5.5、第三个 run 换回来（官方说不算改动）
 *
 *   仓库根 pnpm build，然后 node spikes/history-binding/probe.mjs [--dry] [--cells plain,compact] [--models claude-sonnet-5-6] [--repeats 2] [--lowering pi]
 */
import { compact, lazyTools, pins } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { anthropicMessages } from "../../packages/lowering-fetch/dist/index.js"
import { anthropic as piAnthropic } from "../../packages/lowering-pi/dist/index.js"
import { cfGatewayBase, need } from "../../scripts/local-env.mjs"
import { drain, eventsOf, opt } from "../forks-live/common.mjs"

const DRY = process.argv.includes("--dry")
const IDS = opt("--models", "claude-sonnet-5-6").split(",")
const REPEATS = Number(opt("--repeats", "2"))
const STOCK = { A: 17, B: 42, C: 23 }
const stock = {
  name: "stock",
  description: "Stock level of one shelf (A, B or C).",
  inputSchema: { type: "object", properties: { shelf: { type: "string" } }, required: ["shelf"] },
  risk: "low",
  execute: ({ shelf }) => `shelf ${shelf}: ${STOCK[shelf] ?? "unknown"} boxes`,
}
const price = {
  name: "price",
  description: "Unit price of the goods on one shelf (A, B or C).",
  inputSchema: { type: "object", properties: { shelf: { type: "string" } }, required: ["shelf"] },
  risk: "low",
  execute: ({ shelf }) => `shelf ${shelf}: 7 yuan per piece`,
}
const lazy = (t) => ({ ...t, lazy: true })
/** 32×32 纯红 PNG：只为让历史里有一张图 */
const RED =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg=="
const FIRST = "先只查 A 架库存，查完想一想：每箱 13 件、每天出 29 件，还够卖几天？仔细算清楚再答。"
const SECOND = "再查 B 架，按同样口径算，并比较 A、B 哪个先断货、差几天。"
const THIRD = "再查 C 架，三个架子按断货先后排个序，并算出相邻两个差几天。"
const TEXT = (text) => ({ type: "text", text })
/** 每步一个 run：text 必填，其余字段盖在这个 run 的 runLoop 选项上 */
const CELLS = {
  plain: { steps: [{ text: FIRST }, { text: SECOND }, { text: THIRD }] },
  lazy: {
    steps: [
      { text: FIRST },
      { text: "查 A 架单价，算 A 架货值；没有现成的工具就先取回。" },
      { text: SECOND },
    ],
    base: { tools: [stock, lazy(price)], sockets: () => [lazyTools(), compact()] },
  },
  interject: {
    steps: [{ text: FIRST }, { text: SECOND, interject: "顺便把 B 架折成件数也写出来。" }, { text: THIRD }],
  },
  pin: {
    steps: [
      { text: `${FIRST} 算完用 pin 钉住"每天出 29 件"。` },
      { text: "口径改成每天出 31 件：用新的 pin 取代旧的，然后重算 A 架。" },
      { text: SECOND },
    ],
    base: { sockets: () => [pins(), compact()] },
  },
  compact: {
    steps: [
      { text: FIRST },
      {
        text: "先仔细想清楚哪些数字之后算账要用、哪些可以丢，想好后调用 compact 整理上下文，整理完接着查 B 架，按同样口径算，并比较 A、B 哪个先断货。",
      },
      { text: THIRD },
    ],
  },
  truncate: {
    steps: [
      { text: `${FIRST}\n\n以下是无关的旧记录，不用理会：\n${"旧记录 0000 已归档。".repeat(500)}` },
      { text: SECOND },
      { text: THIRD, projection: { reserveTokens: 994_500 } },
      { text: "A、C 两架再各少 3 箱，重排一次。", projection: { reserveTokens: 994_500 } },
    ],
  },
  media: {
    steps: [
      { content: [TEXT(`附图是货架标签的颜色。${FIRST}`), { type: "image", mime: "image/png", data: RED }] },
      { text: SECOND, omitMedia: true },
      { text: THIRD },
    ],
  },
  "tools+": {
    steps: [{ text: FIRST }, { text: SECOND, tools: [stock, price] }, { text: THIRD, tools: [stock, price] }],
  },
  toolsText: {
    steps: [
      { text: FIRST },
      { text: SECOND, tools: [{ ...stock, description: "Stock level of one shelf (A, B or C), in boxes." }] },
      { text: THIRD, tools: [{ ...stock, description: "Stock level of one shelf (A, B or C), in boxes." }] },
    ],
  },
  system: {
    steps: [
      { text: FIRST },
      { text: SECOND, systemPrompt: "你是仓库助理，回答简短，数字带单位。" },
      { text: THIRD, systemPrompt: "你是仓库助理，回答简短，数字带单位。" },
    ],
  },
  switch: { steps: [{ text: FIRST }, { text: SECOND, modelId: "claude-sonnet-5-5" }, { text: THIRD }] },
}
const NAMES = opt("--cells", Object.keys(CELLS).join(",")).split(",")

function bind(id) {
  const opts = {
    provider: "anthropic",
    headers: { "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` },
    requestOptions: { max_tokens: 6000, output_config: { effort: "high" } },
  }
  // pi 版：不带 thinkingEnabled（自定义型号会发成 budget 写法，5.6 拒收），厂商缺省就是自适应思考
  if (opt("--lowering", "fetch") === "pi")
    return piAnthropic(id, {
      apiKey: "unused",
      baseUrl: `${cfGatewayBase()}/anthropic`,
      headers: { ...opts.headers, "x-api-key": null },
      contextWindow: 1_000_000,
      requestOptions: { maxTokens: 6000 },
    })
  return anthropicMessages(id, {
    ...opts,
    baseUrl: `${cfGatewayBase()}/anthropic/v1`,
    apiKey: "",
    auth: "none",
  })
}

async function cell(id, name) {
  const log = new InMemoryEventLog()
  /** 每个请求"回放的思考块 / 视图里带签名的思考块"：左边小于右边就是有旧思考没送出去 */
  const replayed = []
  const states = []
  for (const step of CELLS[name].steps) {
    const { text, content, interject, omitMedia, modelId, ...over } = step
    const { sockets, ...base } = CELLS[name].base ?? {}
    const bound = bind(modelId ?? id)
    const lowering = new Proxy(bound.lowering, {
      get: (t, k) => {
        const v = t[k]
        if (k !== "toRequest") return typeof v === "function" ? v.bind(t) : v
        return (input) => {
          const req = t.toRequest(input)
          const sent = (req.payload.body ?? req.payload.context).messages
            .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
            .filter((b) => b.type === "thinking").length
          const had = input.events.filter((e) => e.type === "core.model_thinking").length
          const cut = input.events.some((e) => e.type === "core.compaction") ? "+摘要" : ""
          replayed.push(`${sent}/${had}${cut}`)
          return req
        }
      },
    })
    if (omitMedia) {
      const events = await eventsOf(log, "s")
      const img = events.find((e) => e.type === "core.user_message")
      const last = events[events.length - 1].seq
      await log.append([
        {
          id: "omit-1",
          sessionId: "s",
          seq: last + 1,
          type: "core.media_omitted",
          schemaVersion: 1,
          actor: "system",
          trust: "system",
          at: Date.now(),
          payload: { reason: "media_limit", stage: "all", parts: [{ seq: img.seq, indexes: [1] }] },
        },
      ])
    }
    let sentOnce = false
    const r = await drain(
      runLoop({
        sessionId: "s",
        log,
        lowering,
        model: bound.model,
        systemPrompt: "你是仓库助理，回答简短。",
        tools: [stock],
        ...base,
        sockets: sockets ? sockets() : [compact()],
        input: [{ type: "core.user_message", actor: "user", payload: { content: content ?? [TEXT(text)] } }],
        maxTurns: 8,
        ...(interject
          ? {
              pullInput: ({ turn } = {}) => {
                if (sentOnce || turn === 1) return []
                sentOnce = true
                return [{ type: "core.user_message", actor: "user", payload: { content: [TEXT(interject)] } }]
              },
            }
          : {}),
        ...over,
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
    replayed: replayed.join(" "),
    compactions: events.filter((e) => e.type === "core.compaction").map((e) => e.payload.decidedBy),
    calls: events
      .filter((e) => e.type === "core.tool_call")
      .map((e) => e.payload.name)
      .join(","),
    users: count("core.user_message"),
    errors: events.filter((e) => e.type === "core.error").map((e) => String(e.payload.message).slice(0, 700)),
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

const jobs = IDS.flatMap((id) => NAMES.flatMap((n) => Array.from({ length: REPEATS }, () => [id, n])))
if (DRY) {
  // 每格约 6 个请求、每个约 3K 输入 / 500 输出
  console.log(`${jobs.length} 格，≈ $${(jobs.length * 6 * ((3000 * 2 + 500 * 10) / 1e6)).toFixed(2)}`)
} else {
  const rows = await Promise.all(
    jobs.map(([id, n]) =>
      cell(id, n).catch((err) => ({ id, name: n, threw: String(err.stack ?? err).slice(0, 500) })),
    ),
  )
  let usd = 0
  for (const r of rows) {
    if (r.tokens) usd += (r.tokens.input * 2 + r.tokens.output * 10) / 1e6
    console.log(JSON.stringify(r))
  }
  console.log(`== 实花 ≈ $${usd.toFixed(3)}（缓存按全价，是上限）`)
}
