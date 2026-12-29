/** unsigned-thinking 两个探针共用：OpenCode Go 的 Anthropic 协议裸请求、收流、用量与花费。不依赖库的构建产物 */
import { randomUUID } from "node:crypto"
import { need } from "../../scripts/local-env.mjs"

const TIMEOUT_MS = 300_000
/** 每百万 token 美元，OpenCode Go 公开型号表 2026-12-29；缓存读写都按输入全价计，只差零头 */
export const PRICE = {
  "qwen4-max": { input: 1.5, output: 4.5 },
  "qwen3.8-flash": { input: 0.15, output: 0.47 },
}

async function* sseEvents(body) {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop()
    for (const frame of frames) {
      const data = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n")
      if (data && data !== "[DONE]") yield JSON.parse(data)
    }
  }
}

/** 按块序号收齐，另记每个思考块的签名帧与有没有收尾 */
export async function consume(body) {
  const blocks = new Map()
  const out = { stopReason: null, usage: {}, done: false, streamError: null }
  const addUsage = (u) => {
    for (const [k, v] of Object.entries(u ?? {})) if (typeof v === "number") out.usage[k] = v
  }
  for await (const e of sseEvents(body)) {
    if (e.type === "message_start") addUsage(e.message?.usage)
    else if (e.type === "content_block_start")
      blocks.set(e.index, {
        type: e.content_block.type,
        id: e.content_block.id,
        name: e.content_block.name,
        text: e.content_block.thinking ?? e.content_block.text ?? "",
        startSignature: e.content_block.signature,
        signatureDeltas: [],
        closed: false,
      })
    else if (e.type === "content_block_delta") {
      const b = blocks.get(e.index)
      if (e.delta.type === "signature_delta") b.signatureDeltas.push(e.delta.signature)
      else b.text += e.delta.thinking ?? e.delta.text ?? e.delta.partial_json ?? ""
    } else if (e.type === "content_block_stop") blocks.get(e.index).closed = true
    else if (e.type === "message_delta") {
      out.stopReason = e.delta?.stop_reason ?? out.stopReason
      addUsage(e.usage)
    } else if (e.type === "message_stop") out.done = true
    else if (e.type === "error") out.streamError = JSON.stringify(e.error)
  }
  return { ...out, blocks: [...blocks.values()] }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 只重试还没开始收流的瞬断（429、5xx、连不上）；重试次数进记录 */
export async function send(job, body) {
  const url = `${need("OPENCODE_GO_BASE_URL").replace(/\/+$/, "")}/messages`
  const init = {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": need("OPENCODE_GO_API_KEY"),
      "anthropic-version": "2023-06-01",
      "x-opencode-session": randomUUID(),
    },
    body: JSON.stringify(body),
  }
  for (let attempt = 0; ; attempt++) {
    let error
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (res.ok) {
        try {
          return { ...job, attempt, status: res.status, ...(await consume(res.body)) }
        } catch (e) {
          return { ...job, attempt, status: res.status, error: `读流失败：${e.message}` }
        }
      }
      error = { status: res.status, error: (await res.text()).slice(0, 500) }
    } catch (e) {
      error = { status: 0, error: `${e.message} ${e.cause?.code ?? ""}`.trim() }
    }
    const transient = error.status === 0 || error.status === 429 || error.status >= 500
    if (!transient || attempt >= 2) return { ...job, attempt, ...error }
    await sleep(3000 * 2 ** attempt)
  }
}

export const inputOf = (r) =>
  (r.usage?.input_tokens ?? 0) +
  (r.usage?.cache_read_input_tokens ?? 0) +
  (r.usage?.cache_creation_input_tokens ?? 0)
export const costOf = (r) =>
  (inputOf(r) * PRICE[r.model].input + (r.usage?.output_tokens ?? 0) * PRICE[r.model].output) / 1e6

export const joined = (r, type) =>
  (r.blocks ?? [])
    .filter((b) => b.type === type)
    .map((b) => b.text)
    .join("\n")

export const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

/** 粗估：中文一字一 token、其余三字符一 token，偏多不偏少 */
export function estimateTokens(text) {
  const cjk = (text.match(/[\u3000-\u9fff\uff00-\uffef]/g) ?? []).length
  return cjk + Math.ceil((text.length - cjk) / 3)
}
