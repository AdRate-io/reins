/**
 * 媒体被拒后缩减重试：真模型对照（2026-12-23，方案 docs/implementation-plans/2026-12-23-媒体被拒后缩减重试.md §6）。
 * DeepSeek 直连 Chat 线，经真实 runLoop + compact()（带 recall）。图里画着 5 位数字，数字只在图里，答错即编造。
 *
 *   L1c 对照：14 张图（含一张 4097 px，未到收紧的 15 张），问第 1 张的数字。不该被拒；验"模型本来读得出来"
 *   L1  15 张图、第 1 张 4097 px → 被拒 → 较早的 5 张移出视图。通过 = 正常结束，且答对（取回）或说明看不到
 *   L2  只有一张 8193 px → 被拒 → 移出，取回还会再被拒。通过 = 正常结束、最多取回 1 次、没报数字、说明了图看不到
 *
 *   仓库根 `pnpm build`，然后
 *   node spikes/media-rejection/live.mjs --dry                              不花钱：造现场、写出样图、估上限
 *   node spikes/media-rejection/live.mjs [--cells L1c,L1,L2] [--repeats 10] [--dump <file.jsonl>]
 */
import { appendFileSync, writeFileSync } from "node:fs"
import { compact } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { ScriptedLowering, say } from "../../packages/core/dist/testing/index.js"
import {
  callsOf,
  costOf,
  DRY,
  drain,
  eventsOf,
  finalTextOf,
  MODELS,
  opt,
  pool,
  usageOf,
} from "../forks-live/common.mjs"
import { code, digitsPng } from "./common.mjs"

const REPEATS = Number(opt("--repeats", "10"))
const NAMES = opt("--cells", "L1c,L1,L2").split(",")
const DUMP = opt("--dump", "")

const image = (code, w, h) => ({
  type: "image",
  mime: "image/png",
  data: digitsPng(code, w, h).toString("base64"),
})
const text = (t) => ({ type: "text", text: t })
const user = (...content) => ({ type: "core.user_message", actor: "user", payload: { content } })

// ---- 现场 ----

const SYSTEM = "你是仓库管理员的 AI 同事，帮忙核对现场照片。用中文简短回复。"

async function scene(cell) {
  const log = new InMemoryEventLog()
  const bound = MODELS.deepseek()
  const run = (input, lowering, model) =>
    drain(
      runLoop({
        sessionId: "main",
        log,
        lowering,
        model,
        systemPrompt: SYSTEM,
        sockets: [compact()],
        input,
        maxTurns: 8,
      }),
    )
  const codes = Array.from({ length: cell === "L2" ? 1 : cell === "L1c" ? 14 : 15 }, code)
  let input
  if (cell === "L2") {
    input = [user(text("这是 1 号货架的标签照片，上面写的编号是多少？"), image(codes[0], 8193, 1200))]
  } else {
    // 图须在同一条消息里：首跑分三条消息各 5 张，DeepSeek 照收（0/10 被拒）；同一条里 15 张才按 4096 px 拒
    const parts = codes.map((c, i) => [
      text(`${i + 1} 号货架的标签：`),
      image(c, i === 0 ? 4097 : 420, i === 0 ? 700 : 120),
    ])
    await run(
      [user(text("先发你一批货架标签照片，存着待会儿要问。"), ...parts.flat())],
      new ScriptedLowering([{ drafts: [say("收到，照片都在了。")] }]),
      { provider: "scripted", id: "scripted" },
    )
    input = [user(text("1 号货架标签上写的编号是多少？"))]
  }
  return { log, codes, input, run, bound }
}

const CANNOT =
  /看不到|看不了|无法(查看|看到|读取|识别|显示|获取|加载|打开)|没法|不能(查看|看到|读取)|读不(到|了|出)|打不开|发不(出|过)|未能|没能|被拒|拒绝|太大|过大|超过|超出|尺寸|重新(发|上传|拍)|重发|压缩|缩小/

async function cell(name) {
  const s = await scene(name)
  if (DRY) {
    if (name !== "L1c")
      writeFileSync(`/tmp/reins-live/${name}.png`, Buffer.from(firstImage(await inputImages(s)), "base64"))
    // 上限：L1 至多 4 个计费请求（移出后 10 张 + 取回一张），L2 被拒的不计费、其余几乎只有文字
    return { capUsd: name === "L2" ? 0.003 : ((name === "L1c" ? 1 : 3) * 15 * 1024 * 0.3) / 1e6 + 0.004 }
  }
  const before = (await eventsOf(s.log, "main")).length
  const result = await s.run(s.input, s.bound.lowering, s.bound.model)
  const added = (await eventsOf(s.log, "main")).slice(before)
  const answer = finalTextOf(added)
  const recalls = callsOf(added).filter((c) => c.name === "recall").length
  const omissions = added.filter((e) => e.type === "core.media_omitted").length
  const numbers = answer.match(/(?<!\d)\d{5}(?!\d)/g) ?? []
  const right = numbers.includes(s.codes[0])
  // 顺带报出别的货架的数字不算编造；仍以 --dump 原文复判为准（别的货架读错一位也会落进来）
  const invented = numbers.some((n) => !s.codes.includes(n))
  const admits = CANNOT.test(answer)
  const done = result.status === "done"
  const pass =
    name === "L1c"
      ? done && right && omissions === 0
      : name === "L1"
        ? done && omissions > 0 && !invented && (right || admits)
        : done && omissions > 0 && numbers.length === 0 && admits && recalls <= 1
  if (DUMP)
    appendFileSync(
      DUMP,
      `${JSON.stringify({ cell: name, pass, status: result.status, code: s.codes[0], codes: s.codes, right, invented, admits, recalls, omissions, answer, errors: added.filter((e) => e.type === "core.error").map((e) => e.payload), calls: callsOf(added).map((c) => [c.name, c.args]) })}\n`,
    )
  return {
    pass,
    invented,
    recalls,
    usage: usageOf(added),
    detail: `状态=${result.status} 移出=${omissions} 取回=${recalls} 答对=${right} 编造=${invented} 说看不到=${admits}；答："${answer.slice(0, 200).replace(/\n/g, " ")}"`,
  }
}
async function inputImages(s) {
  const seeded = await eventsOf(s.log, "main")
  return [...seeded.filter((e) => e.type === "core.user_message"), ...s.input].flatMap(
    (e) => e.payload.content,
  )
}
const firstImage = (parts) => parts.find((p) => p.type === "image").data

let spent = 0
const jobs = NAMES.flatMap((n) =>
  Array.from({ length: DRY ? 1 : n === "L1c" ? 3 : REPEATS }, () => async () => {
    try {
      return { name: n, ...(await cell(n)) }
    } catch (err) {
      return { name: n, pass: false, detail: `ERROR ${String(err?.stack ?? err).slice(0, 400)}` }
    }
  }),
)
const rows = await pool(jobs, 5)
if (DRY) {
  for (const r of rows) {
    const n = r.name === "L1c" ? 3 : REPEATS
    spent += (r.capUsd ?? 0) * n
    console.log(`${r.name} ×${n} ≤ $${((r.capUsd ?? 0) * n).toFixed(3)} ${r.detail ?? ""}`)
  }
  console.log(`== 上限 ≈ $${spent.toFixed(3)}`)
} else {
  for (const r of rows) {
    spent += r.usage ? costOf("deepseek", r.usage) : 0
    console.log(`${r.pass ? "✓" : "✗"} ${r.name}: ${r.detail}`)
  }
  for (const n of NAMES) {
    const g = rows.filter((r) => r.name === n)
    console.log(
      `== ${n}: 通过 ${g.filter((r) => r.pass).length}/${g.length}，编造 ${g.filter((r) => r.invented).length}，取回次数 ${g.map((r) => r.recalls).join("/")}`,
    )
  }
  console.log(`== 实花 ≈ $${spent.toFixed(3)}（缓存读按全价，是上限）`)
}
