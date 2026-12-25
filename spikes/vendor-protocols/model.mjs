/**
 * 新厂商模型的定义（2026-12-25），行为探针与 examples/eval 共用。能力位按同目录各份实测结论填；窗口与输出上限取官方文档，思考用缺省。
 *
 * 限额两家口径不同，多进程并行时设 VENDOR_LIMIT_DIR=<共用的空目录> 才生效：
 * - 腾讯限每分钟 300 次：各进程抢占发送时刻，每 240 ms 一格；
 * - 智谱限同时在途 50 个：各进程共用 40 个名额，响应流读完才放。进程被杀会占着名额，下次换个空目录。
 * 仍遇 429 就等一会再发。撞限额时"没做错事"的格会假通过，跑完必须看 leaks.mjs 的非 200 数。
 * 设了 VENDOR_TRACE=<file.jsonl> 时逐次留底（状态、结束原因、正文、调用名、用量），给 leaks.mjs 统计。
 */
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, rmdirSync } from "node:fs"
import { anthropicMessages, chatCompletions } from "../../packages/lowering-fetch/dist/index.js"
import { maybe } from "../../scripts/local-env.mjs"

/** 官方美元价（每百万 token，2026-12-25 查阅） */
export const HY4_COST = { input: 0.07, output: 0.281, cacheRead: 0.003, cacheWrite: 0 }
/** 官方人民币价 0.8 / 2.8 / 命中 0.23，按 7.1 折成美元 */
export const GLM_COST = { input: 0.113, output: 0.394, cacheRead: 0.032, cacheWrite: 0 }

/** SSE 原文 → 一行留底 */
function digest(raw) {
  const out = { text: "", think: 0, calls: [], stop: null, usage: null }
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue
    let j
    try {
      j = JSON.parse(line.slice(5))
    } catch {
      continue
    }
    if (j.usage) out.usage = j.usage
    const c = j.choices?.[0]
    if (!c) continue
    if (c.finish_reason) out.stop = c.finish_reason
    out.text += c.delta?.content ?? ""
    out.think += (c.delta?.reasoning_content ?? "").length
    for (const t of c.delta?.tool_calls ?? []) if (t.function?.name) out.calls.push(t.function.name)
  }
  return out
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** mkdir 是原子的：先建成的得手 */
function claim(path) {
  try {
    mkdirSync(path)
    return true
  } catch (err) {
    if (err.code === "EEXIST") return false
    throw err
  }
}
const SLOT_MS = 240
/** 按发送时刻限速（每分钟次数） */
async function byRate(dir) {
  let slot = Math.ceil(Date.now() / SLOT_MS)
  while (!claim(`${dir}/rate-${slot}`)) slot++
  await sleep(Math.max(0, slot * SLOT_MS - Date.now()))
  return () => {}
}
const IN_FLIGHT = 40
/** 按在途数限速，返回放名额的函数 */
async function byInFlight(dir) {
  for (;;) {
    for (let i = 0; i < IN_FLIGHT; i++) {
      const path = `${dir}/seat-${i}`
      if (claim(path)) return () => rmdirSync(path)
    }
    await sleep(100 + Math.random() * 200)
  }
}

/** 限额、429 重试与留底；名额在整个响应体读完（或断开）后才放 */
const limitedFetch = (limit) => async (input, init) => {
  const dir = process.env.VENDOR_LIMIT_DIR
  const trace = process.env.VENDOR_TRACE
  for (let attempt = 1; ; attempt++) {
    const release = dir ? await limit(dir) : () => {}
    const t0 = Date.now()
    let res
    try {
      res = await globalThis.fetch(input, init)
    } catch (err) {
      release()
      throw err
    }
    const last = res.status !== 429 || attempt >= 6 || init?.signal?.aborted
    const raw = res
      .clone()
      .text()
      .catch(() => "")
    raw.then((text) => {
      release()
      if (!trace) return
      const tools = (JSON.parse(init.body).tools ?? []).map((t) => t.function?.name ?? t.name)
      const row = {
        at: new Date().toISOString(),
        status: res.status,
        ms: Date.now() - t0,
        tools,
        ...digest(text),
      }
      appendFileSync(trace, `${JSON.stringify(res.ok ? row : { ...row, error: text.slice(0, 300) })}\n`)
    })
    if (last) return res
    await raw
    await sleep(5000 * attempt)
  }
}

export function hy4(extra = {}) {
  return chatCompletions("hy4-flash", {
    provider: "tencent",
    baseUrl: `${maybe("TENCENT_BASE_URL") ?? "https://tokenhub.tencentmaas.com"}/v1`,
    apiKey: maybe("TENCENT_API_KEY") ?? "missing",
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    reasoning: true,
    images: true,
    cost: HY4_COST,
    chat: { reasoningContent: true },
    fetch: limitedFetch(byRate),
    ...extra,
  })
}

/**
 * 智谱要带固定的会话标识，同一会话才稳定命中缓存（不带约三成，带了 36/36，2026-12-25）。真宿主该用 sessionId；
 * 这里拿不到，取"系统提示 + 第一条用户消息"的摘要代替。Chat 线放 prompt_cache_key，Anthropic 线放请求头
 */
const sticky = (next) => (input, init) => {
  const body = JSON.parse(init.body)
  const first = body.messages.find((m) => m.role === "user")
  const key = createHash("sha256")
    .update(JSON.stringify([body.system ?? body.messages[0], first]))
    .digest("hex")
    .slice(0, 32)
  if (String(input).endsWith("/messages")) {
    const headers = new Headers(init.headers)
    headers.set("X-Session-Id", key)
    return next(input, { ...init, headers })
  }
  return next(input, { ...init, body: JSON.stringify({ ...body, prompt_cache_key: key }) })
}

const GLM = {
  provider: "zhipu",
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
  reasoning: true,
  images: true,
  cost: GLM_COST,
}
const glmBase = () => maybe("ZHIPU_BASE_URL") ?? "https://open.bigmodel.cn/api"
const glmKey = () => maybe("ZHIPU_API_KEY") ?? "missing"
/** Chat 线：与 Hy4、DeepSeek 同协议，行为对照用它 */
export function glm(extra = {}) {
  return chatCompletions("glm-5.3-flash", {
    ...GLM,
    baseUrl: `${glmBase()}/paas/v4`,
    apiKey: glmKey(),
    chat: { reasoningContent: true },
    fetch: sticky(limitedFetch(byInFlight)),
    ...extra,
  })
}
/** Anthropic 线：这家支持原生延迟加载，思考带签名 */
export function glmAnthropic(extra = {}) {
  return anthropicMessages("glm-5.3-flash", {
    ...GLM,
    baseUrl: `${glmBase()}/anthropic/v1`,
    apiKey: glmKey(),
    midConversationSystem: true,
    anthropic: { deferredTools: true },
    fetch: sticky(limitedFetch(byInFlight)),
    ...extra,
  })
}
