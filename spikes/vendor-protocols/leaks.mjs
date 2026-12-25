/** 数"调用写成正文"：`node spikes/vendor-protocols/leaks.mjs <VENDOR_TRACE 文件...> [--price 0.5,0.02,2]`。粗判靠形状，命中的正文全部打印供人工复核 */
import { readFileSync } from "node:fs"

const SHAPE = /<\/?tool_calls?>|<tool>|to=functions\.|"arguments"\s*:|<function=|<invoke|<parameter/
const args = process.argv.slice(2)
const pi = args.indexOf("--price")
/** 每百万 token 人民币：输入、缓存命中、输出 */
const [pIn, pHit, pOut] = (pi >= 0 ? args.splice(pi, 2)[1] : "0.5,0.02,2").split(",").map(Number)
for (const f of args) {
  const rows = readFileSync(f, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
  const bad = rows.filter((r) => r.status !== 200)
  const leaked = rows.filter((r) => r.tools.length > 0 && SHAPE.test(r.text))
  const count = (k) => rows.filter((r) => r.calls.length === k).length
  const multi = rows.filter((r) => r.calls.length > 1).length
  const u = rows.reduce(
    (a, r) => {
      const hit = r.usage?.prompt_tokens_details?.cached_tokens ?? 0
      return {
        input: a.input + (r.usage?.prompt_tokens ?? 0),
        hit: a.hit + hit,
        output: a.output + (r.usage?.completion_tokens ?? 0),
      }
    },
    { input: 0, hit: 0, output: 0 },
  )
  const yuan = ((u.input - u.hit) * pIn + u.hit * pHit + u.output * pOut) / 1e6
  const name = f.split("/").pop()
  console.log(
    `${name}: 请求 ${rows.length}（单调用 ${count(1)}、多调用 ${multi}、无调用 ${count(0)}），非 200 ${bad.length} ${JSON.stringify([...new Set(bad.map((b) => b.status))])}，写成正文 ${leaked.length}，命中 ${((u.hit / u.input) * 100).toFixed(1)}%，约 ¥${yuan.toFixed(2)}`,
  )
  for (const r of leaked)
    console.log(`   调用${r.calls.length} stop=${r.stop} ${JSON.stringify(r.text.slice(0, 220))}`)
  for (const b of bad.slice(0, 3)) console.log(`   ${b.status} ${b.error}`)
}
