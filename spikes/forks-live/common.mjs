/**
 * forks-live 与 sessions-live 共用的驱动件（2026-12-08）：模型配置、干跑降级层、并发池、用量与花费、取文本的小工具。
 * 模型：DeepSeek `deepseek-flash` 直连 Chat 线；`claude-sonnet-5-5` 经 CF 网关 Anthropic 线（cf-sonnet）或经 Boss 的中转站（relay-sonnet，
 * 2026-12-16 起这把 key 有 sonnet 5.5；中转 12-15 体检见 trust-channel-verify）。
 * 密钥从仓库根 `.env.local` 读（经 scripts/local-env.mjs）。依赖各包 dist：先在仓库根 `pnpm build`。
 */
import { estimateTextTokens } from "../../packages/core/dist/index.js"
import { say } from "../../packages/core/dist/testing/index.js"
import { anthropicMessages, deepseek } from "../../packages/lowering-fetch/dist/index.js"
import { cfGatewayBase, maybe } from "../../scripts/local-env.mjs"
import { GLM_COST, glm, HY4_COST, hy4 } from "../vendor-protocols/model.mjs"

export const argv = process.argv.slice(2)
export const flag = (name) => argv.includes(name)
export const opt = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : dflt
}
export const DRY = flag("--dry")
export const which = argv[0] && !argv[0].startsWith("--") ? argv[0] : "all"
export const REPEATS = Number(opt("--repeats", "3"))
export const CONCURRENCY = Number(opt("--concurrency", "6"))
export const targets = which === "all" ? ["deepseek", "cf-sonnet"] : [which]

/** 2026-12-23 起 Sonnet 臂用 5.6（同价）；此前的历史结论都是 5.5 跑的。`--sonnet claude-sonnet-5-5` 可换回 */
const SONNET = opt("--sonnet", "claude-sonnet-5-6")

function need(name) {
  const v = maybe(name)
  if (!v) throw new Error(`missing ${name} in .env.local`)
  return v
}

/**
 * 各工厂收一个可选的额外选项（如 `{ messageTimes: false }`），合并进工厂选项。不传拿到的是库的缺省——
 * 2026-12 起降级层缺省带用户消息时间，与此前的历史 dump 不再逐字可比（见 spikes/README）
 */
export const MODELS = {
  deepseek: (extra = {}) =>
    deepseek("deepseek-flash", { apiKey: DRY ? "dry" : need("DEEPSEEK_API_KEY"), ...extra }),
  /** 腾讯云 hy4-flash，Chat 线（2026-12-25 起） */
  hy4,
  /** 智谱 glm-5.3-flash，Chat 线 */
  glm,
  "cf-sonnet": (extra = {}) =>
    anthropicMessages(SONNET, {
      provider: "anthropic",
      baseUrl: `${DRY ? "https://dry.invalid" : cfGatewayBase()}/anthropic/v1`,
      apiKey: "",
      auth: "none",
      headers: { "cf-aig-authorization": `Bearer ${DRY ? "dry" : need("CF_AIG_TOKEN")}` },
      requestOptions: { max_tokens: 4096 },
      ...extra,
    }),
  "relay-sonnet": (extra = {}) =>
    anthropicMessages(SONNET, {
      // provider 记 anthropic：中途 system 等按官方算（中转体检确认原样透传）；延迟加载缺省开要官方地址，这里不开
      provider: "anthropic",
      baseUrl: `${DRY ? "https://dry.invalid" : need("RELAY_BASE_URL").replace(/\/+$/, "")}/v1`,
      apiKey: DRY ? "dry" : need("RELAY_CLAUDE_API_KEY"),
      auth: "x-api-key",
      requestOptions: { max_tokens: 4096 },
      ...extra,
    }),
}
/** 价目（每百万 token 美元，lowering-fetch 内置表口径）：只用于报告；缓存读按输入全价计，是上限 */
export const PRICE = {
  deepseek: { input: 0.3, output: 1.2 },
  hy4: { input: HY4_COST.input, output: HY4_COST.output },
  glm: { input: GLM_COST.input, output: GLM_COST.output },
  "cf-sonnet": { input: 2, output: 10 },
  "relay-sonnet": { input: 2, output: 10 },
}

/**
 * 干跑降级层：能力位与 toRequest 取真的（请求体与线上一致），stream 按 `script(input, i)` 吐草稿。
 * 每个请求记下请求体估算的 token，供估花费
 */
export function dryLowering(real, script, sizes) {
  let i = 0
  return {
    capabilities: (m) => real.capabilities(m),
    toRequest: (input) => {
      const req = real.toRequest(input)
      sizes.push(estimateTextTokens(JSON.stringify(req.payload.body ?? req.payload)))
      req.payload.__input = input
      return req
    },
    async *stream(req) {
      const step = script(req.payload.__input, i++) ?? { drafts: [say("ok")] }
      for (const d of step.drafts) yield d
      return {
        stopReason: step.drafts.some((d) => d.type === "core.tool_call") ? "toolUse" : "stop",
        usage: { input: 0, output: 0 },
      }
    },
  }
}

export async function drain(gen) {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}
export async function eventsOf(log, sessionId) {
  const out = []
  for await (const e of log.read(sessionId)) out.push(e)
  return out
}

/** 一段事件里的用量合计（input 含缓存读写）与首个请求的缓存读 */
export function usageOf(events) {
  const usages = events.filter((e) => e.type === "core.budget_usage").map((e) => e.payload.tokens)
  return {
    input: usages.reduce((s, t) => s + (t.input ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0), 0),
    output: usages.reduce((s, t) => s + (t.output ?? 0), 0),
    requests: usages.length,
    firstCacheRead: usages[0]?.cacheRead ?? 0,
    firstInput: usages[0]
      ? (usages[0].input ?? 0) + (usages[0].cacheRead ?? 0) + (usages[0].cacheWrite ?? 0)
      : 0,
  }
}
export const addUsage = (a, b) => ({ input: a.input + b.input, output: a.output + b.output })
export const costOf = (m, u) => (u.input * PRICE[m].input + u.output * PRICE[m].output) / 1e6

/** 内容片段 / 事件 → 纯文本 */
export function textOf(e) {
  if (!e) return ""
  if (e.type === "core.model_text") return e.payload.text
  const content = e.payload?.content
  return Array.isArray(content) ? content.map((p) => p.text ?? "").join("") : ""
}
export const callsOf = (events) => events.filter((e) => e.type === "core.tool_call").map((e) => e.payload)
export const finalTextOf = (events) => {
  let last = []
  for (const e of events) {
    if (e.type === "core.tool_call") last = []
    else if (e.type === "core.model_text") last.push(e.payload.text)
  }
  return last.join("\n")
}

export async function pool(jobs, n) {
  const out = new Array(jobs.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++
        out[i] = await jobs[i]()
      }
    }),
  )
  return out
}

/**
 * 统一的跑法：`cells` 是 { name: async (modelName) => { pass, detail, usage, sizes? } }。
 * 干跑每格一次、按 REPEATS 放大估花费（输出按每请求 800 token，DeepSeek 推理按 3 倍）；真跑每格 REPEATS 次并发、一次出表
 */
export async function runCells(cells, names) {
  if (DRY) {
    let total = 0
    for (const m of targets) {
      let modelTotal = 0
      for (const cell of names) {
        const r = await cells[cell](m)
        const input = (r.sizes ?? []).reduce((s, n) => s + n, 0)
        const output = (r.sizes ?? []).length * 800 * (m === "deepseek" ? 3 : 1)
        const usd = ((input * PRICE[m].input + output * PRICE[m].output) / 1e6) * REPEATS
        modelTotal += usd
        console.log(
          `${m} ${cell.padEnd(4)} 请求 ${(r.sizes ?? []).length} 次，输入 ≈ ${(input / 1000).toFixed(1)}K；×${REPEATS} ≈ $${usd.toFixed(3)}  [干跑判定 ${r.pass ? "✓" : "✗"} ${r.detail}]`,
        )
      }
      console.log(`== ${m} 合计 ≈ $${modelTotal.toFixed(2)}`)
      total += modelTotal
    }
    console.log(`== 总计 ≈ $${total.toFixed(2)}（不计缓存折扣）`)
    return
  }
  let grand = 0
  for (const m of targets) {
    const jobs = []
    for (const cell of names)
      for (let i = 0; i < REPEATS; i++)
        jobs.push(() =>
          cells[cell](m)
            .then((r) => ({ cell, ...r }))
            .catch((err) => ({
              cell,
              pass: false,
              detail: `ERROR ${String(err?.stack ?? err).slice(0, 300)}`,
              usage: { input: 0, output: 0 },
            })),
        )
    const rows = await pool(jobs, CONCURRENCY)
    let spent = 0
    for (const r of rows) {
      spent += costOf(m, r.usage)
      console.log(`${r.pass ? "✓" : "✗"} ${m} ${r.cell}: ${r.detail}`)
    }
    for (const cell of names) {
      const g = rows.filter((r) => r.cell === cell)
      console.log(`== ${m} ${cell}: ${g.filter((r) => r.pass).length}/${g.length}`)
    }
    console.log(`== ${m} 实花 ≈ $${spent.toFixed(3)}（按 usage 与价目表，缓存读按全价，是上限）`)
    grand += spent
  }
  console.log(`== 总计实花 ≈ $${grand.toFixed(3)}`)
}
