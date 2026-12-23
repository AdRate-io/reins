/** 探针共用：现场生成 PNG、结果脱敏 */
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
