/**
 * 腾讯云 hy4-flash 的 Chat 线模型定义（2026-12-25），行为探针与 examples/eval 共用。能力位按同目录 README 的实测填：
 * 中途 system、收图、`reasoning_content` 回传都通；思考缺省就开，不另设。窗口与输出上限取官方文档。
 * 账号限每分钟 300 次（2026-12-25 撞过：大半请求 429，连"没做错事"的格也成了假通过），所以多进程并行时设
 * HY4_PACE_DIR=<共用的空目录>：各进程按 240 ms 一格抢占发送时刻，合计约 250 次 / 分钟；仍遇 429 就等一会再发。
 * 设了 HY4_TRACE=<file.jsonl> 时逐次留底（状态、结束原因、正文、调用名、用量），给 leaks.mjs 数"调用写成正文"。
 */
import { appendFileSync, mkdirSync } from "node:fs"
import { chatCompletions } from "../../packages/lowering-fetch/dist/index.js"
import { maybe } from "../../scripts/local-env.mjs"

/** 官方美元价（每百万 token，2026-12-25 查阅） */
export const HY4_COST = { input: 0.07, output: 0.281, cacheRead: 0.003, cacheWrite: 0 }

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

const SLOT_MS = 240
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** 抢下一个没人占的时刻：mkdir 是原子的，先建成的得手 */
async function takeSlot(dir) {
  for (let slot = Math.ceil(Date.now() / SLOT_MS); ; slot++) {
    try {
      mkdirSync(`${dir}/${slot}`)
    } catch (err) {
      if (err.code !== "EEXIST") throw err
      continue
    }
    await sleep(Math.max(0, slot * SLOT_MS - Date.now()))
    return
  }
}
async function pacedFetch(input, init) {
  const dir = process.env.HY4_PACE_DIR
  for (let attempt = 1; ; attempt++) {
    if (dir) await takeSlot(dir)
    const res = await globalThis.fetch(input, init)
    if (res.status !== 429 || attempt >= 6 || init?.signal?.aborted) return res
    await res.text().catch(() => "")
    await sleep(5000 * attempt)
  }
}

const tracingFetch = (file) => async (input, init) => {
  const res = await pacedFetch(input, init)
  const t0 = Date.now()
  const tools = (JSON.parse(init.body).tools ?? []).map((t) => t.function.name)
  res
    .clone()
    .text()
    .then((raw) => {
      const row = {
        at: new Date().toISOString(),
        status: res.status,
        ms: Date.now() - t0,
        tools,
        ...digest(raw),
      }
      appendFileSync(file, `${JSON.stringify(res.ok ? row : { ...row, error: raw.slice(0, 300) })}\n`)
    })
    .catch(() => {})
  return res
}

export function hy4(extra = {}) {
  const trace = process.env.HY4_TRACE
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
    fetch: trace ? tracingFetch(trace) : pacedFetch,
    ...extra,
  })
}
