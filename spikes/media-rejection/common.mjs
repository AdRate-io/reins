/** 探针共用：现场生成 PNG（纯色、带数字）、结果脱敏 */
import { randomBytes } from "node:crypto"
import { crc32, deflateSync } from "node:zlib"

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}
/** RGB PNG；noise 时填随机像素（压不动，用来凑体积），否则纯色 */
export function png(w, h, noise = false) {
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
// ---- 带数字的图：白底黑字的 5 位数字（5×7 点阵放大） ----

const FONT = [
  "0111010001100111010111001100010111 0",
  "00100011000010000100001000010001110",
  "01110100010000100010001000100011111",
  "11111000100010000010000011000101110",
  "00010001100101010010111110001000010",
  "11111100001111000001000011000101110",
  "00110010001000011110100011000101110",
  "11111000010001000100010000100001000",
  "01110100011000101110100011000101110",
  "01110100011000101111000010001001100",
].map((s) => s.replace(/ /g, ""))
/** w×h 的灰度 PNG，居中画一串数字；返回 Buffer */
export function digitsPng(code, w, h) {
  const scale = Math.floor(Math.min(w / (code.length * 6 + 1), h / 9))
  const left = Math.floor((w - (code.length * 6 - 1) * scale) / 2)
  const top = Math.floor((h - 7 * scale) / 2)
  const raw = Buffer.alloc((w + 1) * h, 0xff)
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0
    const row = Math.floor((y - top) / scale)
    if (y < top || row > 6) continue
    for (let i = 0; i < code.length; i++)
      for (let col = 0; col < 5; col++)
        if (FONT[Number(code[i])][row * 5 + col] === "1") {
          const x = y * (w + 1) + 1 + left + (i * 6 + col) * scale
          raw.fill(0, x, x + scale)
        }
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(w, 0)
  head.writeUInt32BE(h, 4)
  head.set([8, 0, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", head),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ])
}

/** 只用互不形近的 1 / 2 / 4 / 7：首跑用全部数字，对照格 0/3，错的都是形近字（0→6、3→5、8→6），会被误判成编造 */
export const code = () => Array.from({ length: 5 }, () => "1247"[Math.floor(Math.random() * 4)]).join("")
/** 脱敏：本地私有值按值替换；请求 id 类字段抹掉；base64 长串截断 */
export function redact(text) {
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
