/**
 * 各家因图片张数 / 尺寸 / 体积拒收时到底回什么（2026-12-23，方案 docs/implementation-plans/2026-12-23-媒体被拒后缩减重试.md §4）。
 *
 * 直接 fetch、不经降级层，记状态码与错误体全文；fetch 抛错记 name、cause.code 与耗时。图片现场生成。
 * `c` 结尾的是对照格（应当收下）：没有它，分不清被拒是因为张数，还是因为图太小。N1 是与图片无关的 400，识别函数不得误认。
 *
 *   node spikes/media-rejection/probe.mjs --dry                     不花钱：每格请求体大小与"万一被收下"的费用上限
 *   node spikes/media-rejection/probe.mjs [--cells D1c,D2c,…]       每格一次；结果按格并入 results-<日期>.json（已脱敏）
 */

import { randomBytes } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { crc32, deflateSync } from "node:zlib"
import { cfGatewayBase, need } from "../../scripts/local-env.mjs"

const argv = process.argv.slice(2)
const DRY = argv.includes("--dry")
const only = argv.includes("--cells") ? argv[argv.indexOf("--cells") + 1].split(",") : undefined
const MiB = 1024 * 1024

// ---- 图片 ----

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}
/** RGB PNG；noise 时填随机像素（压不动，用来凑体积），否则纯色 */
function png(w, h, noise = false) {
  const stride = w * 3 + 1
  const raw = noise ? randomBytes(stride * h) : Buffer.alloc(stride * h, 0x80)
  for (let y = 0; y < h; y++) raw[y * stride] = 0
  const head = Buffer.alloc(13)
  head.writeUInt32BE(w, 0)
  head.writeUInt32BE(h, 4)
  head.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(raw, { level: noise ? 0 : 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64")
}
const small = (n) => Array(n).fill(png(8, 8))
/** n 张、第一张换成指定尺寸 */
const withOne = (n, w, h) => [png(w, h), ...small(n - 1)]
/** n 张随机图，每张 base64 约 4.9 MiB；10 张即请求体略过 49 MiB */
const heavy = (n = 10) => Array.from({ length: n }, () => png(1135, 1135, true))

// ---- 端点 ----

const ASK = "Reply with the single word ok."
const BAD_TOOL = "bad tool name!"
const chatBody = (model) => (images, extra) => ({
  model,
  max_tokens: 16,
  messages: [
    {
      role: "user",
      content: [
        ...images.map((d) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${d}` } })),
        { type: "text", text: ASK },
      ],
    },
  ],
  ...(extra?.badTool
    ? {
        tools: [
          { type: "function", function: { name: BAD_TOOL, parameters: { type: "object", properties: {} } } },
        ],
      }
    : {}),
})
const messagesBody = (model) => (images, extra) => ({
  model,
  max_tokens: 16,
  messages: [
    {
      role: "user",
      content: [
        ...images.map((d) => ({
          type: "image",
          source: { type: "base64", media_type: "image/png", data: d },
        })),
        { type: "text", text: ASK },
      ],
    },
  ],
  ...(extra?.badTool
    ? { tools: [{ name: BAD_TOOL, input_schema: { type: "object", properties: {} } }] }
    : {}),
})
const responsesBody = (model) => (images, extra) => ({
  model,
  max_output_tokens: 16,
  store: false,
  input: [
    {
      role: "user",
      content: [
        ...images.map((d) => ({
          type: "input_image",
          image_url: `data:image/png;base64,${d}`,
          ...(extra?.detail ? { detail: extra.detail } : {}),
        })),
        { type: "input_text", text: ASK },
      ],
    },
  ],
  ...(extra?.badTool
    ? { tools: [{ type: "function", name: BAD_TOOL, parameters: { type: "object", properties: {} } }] }
    : {}),
})
const ANT = { "anthropic-version": "2023-06-01" }
/** maxTokens：一张图最多算多少 token（估上限用）；price：每百万输入 token 美元 */
const ENDPOINTS = {
  dsChat: {
    url: () => "https://api.deepseek.com/chat/completions",
    headers: () => ({ authorization: `Bearer ${need("DEEPSEEK_API_KEY")}` }),
    body: chatBody("deepseek-flash"),
    maxTokens: () => 1024,
    price: 0.3,
  },
  dsAnt: {
    url: () => "https://api.deepseek.com/anthropic/v1/messages",
    headers: () => ({ ...ANT, "x-api-key": need("DEEPSEEK_API_KEY") }),
    body: messagesBody("deepseek-flash"),
    maxTokens: () => 1024,
    price: 0.3,
  },
  claude: {
    url: () => `${cfGatewayBase()}/anthropic/v1/messages`,
    headers: () => ({ ...ANT, "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` }),
    body: messagesBody("claude-haiku-5-5"),
    maxTokens: (big) => (big ? 5000 : 110),
    price: 0.5,
  },
  relay: {
    url: () => `${need("RELAY_BASE_URL").replace(/\/+$/, "")}/v1/messages`,
    headers: () => ({ ...ANT, "x-api-key": need("RELAY_CLAUDE_API_KEY") }),
    body: messagesBody("claude-haiku-5-5"),
    maxTokens: (big) => (big ? 5000 : 110),
    price: 0.5,
  },
  openai: {
    url: () => `${cfGatewayBase()}/openai/v1/responses`,
    headers: () => ({ "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` }),
    body: responsesBody("gpt-5.4-nano"),
    maxTokens: (big) => (big ? 46000 : 2),
    price: 0.2,
  },
}

// ---- 格 ----

/** expect：reject / accept / observe（只看表现）；big：图不小，估上限时按大图算 */
const CELLS = {
  D1c: ["dsChat", "accept", () => withOne(14, 4097, 8)],
  D1: ["dsChat", "reject", () => withOne(15, 4097, 8)],
  D2c: ["dsChat", "accept", () => small(1)],
  D2: ["dsChat", "reject", () => small(601)],
  D3: ["dsChat", "reject", () => heavy(), { big: true }],
  // D3 实测照收后补：98 MiB、图片解码后约 74 MiB，两条文档上限都越过
  D6: ["dsChat", "observe", () => heavy(20), { big: true }],
  D4: ["dsChat", "reject", () => [png(8193, 8)]],
  D5a: ["dsAnt", "reject", () => withOne(15, 4097, 8)],
  D5b: ["dsAnt", "reject", () => heavy(), { big: true }],
  DN1: ["dsChat", "reject", () => small(1), { badTool: true }],
  R3: ["relay", "observe", () => heavy(), { big: true }],
  A1c: ["claude", "accept", () => withOne(20, 3001, 8)],
  A1: ["claude", "reject", () => withOne(21, 3001, 8)],
  A2c: ["claude", "accept", () => small(1)],
  A2: ["claude", "reject", () => small(601)],
  A3: ["claude", "reject", () => [png(8001, 8)]],
  A4: ["claude", "reject", () => [png(1700, 1700, true)], { big: true }],
  // 137 MiB，越过 Claude 的 128 MB 请求体上限；也可能先撞网关自己的上限
  A5: ["claude", "observe", () => heavy(28), { big: true }],
  AN1: ["claude", "reject", () => small(1), { badTool: true }],
  O1c: ["openai", "accept", () => small(1)],
  O1: ["openai", "reject", () => small(1501)],
  // 175 × 175 = 30,625 个 32 px 块；auto 会先缩放，要 original 才按原尺寸算
  O2: ["openai", "reject", () => [png(5600, 5600)], { big: true, detail: "original" }],
  ON1: ["openai", "reject", () => small(1), { badTool: true }],
}

/** 脱敏：本地私有值按值替换；请求 id 类字段抹掉；base64 长串截断 */
function redact(text) {
  let s = text
  for (const v of [process.env.CF_ACCOUNT_ID, process.env.CF_GATEWAY_ID, process.env.RELAY_BASE_URL].filter(
    Boolean,
  )) {
    s = s.replaceAll(v, "<redacted>")
    try {
      s = s.replaceAll(new URL(v).hostname, "<redacted>")
    } catch {}
  }
  return s
    .replace(/\b(req|msg|resp|chatcmpl|org|proj|user)[_-][A-Za-z0-9-]{8,}/g, "$1_<redacted>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/[A-Za-z0-9+/]{200,}={0,2}/g, "<base64>")
}

async function run(name) {
  const [endpoint, expect, images, extra] = CELLS[name]
  const ep = ENDPOINTS[endpoint]
  const imgs = images()
  const body = JSON.stringify(ep.body(imgs, extra))
  const row = { cell: name, endpoint, expect, images: imgs.length, bodyMiB: +(body.length / MiB).toFixed(2) }
  if (DRY) {
    const cap = ((imgs.length * ep.maxTokens(extra?.big)) / 1e6) * ep.price
    return { ...row, capUsd: +cap.toFixed(4) }
  }
  const t0 = Date.now()
  try {
    const res = await fetch(ep.url(), {
      method: "POST",
      headers: { "content-type": "application/json", ...ep.headers() },
      body,
      signal: AbortSignal.timeout(180_000),
    })
    const text = await res.text()
    return {
      ...row,
      at: new Date(t0).toISOString(),
      ms: Date.now() - t0,
      status: res.status,
      contentType: res.headers.get("content-type"),
      body: redact(text).slice(0, 3000),
    }
  } catch (err) {
    return {
      ...row,
      at: new Date(t0).toISOString(),
      ms: Date.now() - t0,
      threw: {
        name: err.name,
        message: redact(String(err.message)),
        causeCode: err.cause?.code,
        cause: redact(String(err.cause ?? "")),
      },
    }
  }
}

const names = only ?? Object.keys(CELLS)
// 小格并发；大请求体同一端点依次发，不同端点并行
const isHeavy = (n) => CELLS[n][3]?.big === true
const rows = await Promise.all(names.filter((n) => !isHeavy(n)).map(run))
const byEndpoint = Map.groupBy(names.filter(isHeavy), (n) => CELLS[n][0])
await Promise.all(
  [...byEndpoint.values()].map(async (group) => {
    for (const n of group) rows.push(await run(n))
  }),
)

if (DRY) {
  for (const r of rows)
    console.log(
      `${r.cell.padEnd(4)} ${r.endpoint.padEnd(7)} ${r.expect.padEnd(7)} ${r.images} 张 ${r.bodyMiB} MiB  若收下 ≤ $${r.capUsd}`,
    )
  const sum = (f) =>
    rows
      .filter(f)
      .reduce((a, r) => a + r.capUsd, 0)
      .toFixed(3)
  console.log(
    `按预期（只有对照格与中转格计费）≤ $${sum((r) => r.expect !== "reject")}；全部都被收下的上限 $${sum(() => true)}`,
  )
} else {
  const file = new URL(`./results-${new Date().toISOString().slice(0, 10)}.json`, import.meta.url)
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
  for (const r of rows) {
    saved[r.cell] = r
    console.log(
      `${r.cell.padEnd(4)} [${r.expect}] ${r.images} 张 ${r.bodyMiB} MiB ${r.ms}ms → ${r.threw ? `抛错 ${JSON.stringify(r.threw)}` : `${r.status} ${r.contentType} ${r.body.slice(0, 700)}`}`,
    )
  }
  const sorted = Object.fromEntries(
    Object.keys(CELLS)
      .filter((k) => saved[k])
      .map((k) => [k, saved[k]]),
  )
  writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`)
}
