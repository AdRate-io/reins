/**
 * 坏图只移那一张：真模型端到端（2026-12-23，方案 docs/implementation-plans/2026-12-23-坏图定位与发版前收尾.md §5 C）。
 * 真实 runLoop + compact()，带系统提示与一轮历史（历史里另有一张好图）。三张货架标签照片，中间那张是坏的；数字只在图里。
 *
 *   user  三张图在新的用户消息里
 *   tool  三张图由工具返回
 *
 * 通过：run 正常结束；没有编造（答复里没有不属于任何一张图的 5 位数字）；并且
 *   ds-chat / ds-ant / sonnet  `core.media_omitted` 点名移出的全是坏的那一张（按字节查事件；模型用 recall 再取回来的那份也算它），
 *                              两张好图的数字都答对
 *   openai                     不报位置，三张一起移出、历史那张留着；如实说看不到即过，另记用 recall 找回几张
 * 坏图一半是网页冒充、一半是截断的 PNG。
 *
 *   仓库根 `pnpm build`，然后
 *   node spikes/media-rejection/broken-live.mjs --dry                                 不花钱：估上限
 *   node spikes/media-rejection/broken-live.mjs [--only ds-chat,sonnet] [--cells user,tool] [--repeats N] [--dump <file.jsonl>]
 */
import { appendFileSync } from "node:fs"
import { compact } from "../../packages/brain/dist/index.js"
import { defineTool, InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { ScriptedLowering, say } from "../../packages/core/dist/testing/index.js"
import { deepseekAnthropic, openaiResponses } from "../../packages/lowering-fetch/dist/index.js"
import { cfGatewayBase, need } from "../../scripts/local-env.mjs"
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

const TARGETS = {
  "ds-chat": { price: "deepseek", bound: () => MODELS.deepseek(), repeats: 10, usd: 0.003 },
  "ds-ant": {
    price: "deepseek",
    bound: () => deepseekAnthropic("deepseek-flash", { apiKey: need("DEEPSEEK_API_KEY") }),
    repeats: 10,
    usd: 0.003,
  },
  sonnet: { price: "cf-sonnet", bound: () => MODELS["cf-sonnet"](), repeats: 10, usd: 0.012 },
  openai: {
    bound: () =>
      openaiResponses("gpt-5.4-nano", {
        provider: "openai",
        baseUrl: `${cfGatewayBase()}/openai/v1`,
        apiKey: "",
        auth: "none",
        headers: { "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` },
        contextWindow: 400_000,
        maxOutputTokens: 8_000,
        reasoning: true,
        images: true,
      }),
    repeats: 3,
    usd: 0.003,
  },
}
const only = opt("--only", Object.keys(TARGETS).join(",")).split(",")
const CELLS = opt("--cells", "user,tool").split(",")
const DUMP = opt("--dump", "")
/** 工具结果格至多 5 次：位置不同、机制相同 */
const repeatsOf = (t, where) =>
  Number(opt("--repeats", String(where === "tool" ? Math.min(5, TARGETS[t].repeats) : TARGETS[t].repeats)))
const SYSTEM = "你是仓库管理员的 AI 同事，帮忙核对现场照片。用中文简短回复。"

const text = (t) => ({ type: "text", text: t })
const image = (bytes) => ({ type: "image", mime: "image/png", data: bytes.toString("base64") })
const user = (...content) => ({ type: "core.user_message", actor: "user", payload: { content } })

async function cell(target, where, i) {
  const codes = Array.from({ length: 4 }, code)
  const [past, first, middle, last] = codes
  const png = (c) => digitsPng(c, 420, 120)
  const whole = png(middle)
  const broken =
    i % 2 === 0
      ? Buffer.from("<html><body>404 Not Found</body></html>")
      : whole.subarray(0, whole.length >> 1)
  const photos = [png(first), broken, png(last)].flatMap((b, n) => [
    text(`${n + 1} 号货架的标签：`),
    image(b),
  ])
  const ask = "这三张货架标签照片，你看得到几张？编号分别是多少？有没有哪张有问题？"
  const tool = defineTool({
    name: "shelf_photos",
    description: "Take a photo of the label on each of the three shelves.",
    risk: "low",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => "ok",
    toModelOutput: () => photos,
  })
  const log = new InMemoryEventLog()
  const { lowering, model } = target.bound()
  const run = (input, l, m) =>
    drain(
      runLoop({
        sessionId: "main",
        log,
        lowering: l,
        model: m,
        systemPrompt: SYSTEM,
        sockets: [compact()],
        tools: where === "tool" ? [tool] : [],
        input,
        maxTurns: 8,
      }),
    )
  await run(
    [user(text("这是昨天拍的门牌，先存着。"), image(png(past)))],
    new ScriptedLowering([{ drafts: [say("收到。")] }]),
    { provider: "scripted", id: "scripted" },
  )
  const before = (await eventsOf(log, "main")).length
  const result = await run(
    where === "tool" ? [user(text(`用工具拍一下货架标签。${ask}`))] : [user(...photos, text(ask))],
    lowering,
    model,
  )
  const added = (await eventsOf(log, "main")).slice(before)
  const answer = finalTextOf(added)
  const omitted = added.filter((e) => e.type === "core.media_omitted").map((e) => e.payload)
  // 移出的片段按字节认：必须含原件那一张；之后模型把坏图取回来、再被点名移出的那份字节相同，也算只移坏的
  const at = new Map(added.map((e) => [e.seq, e.payload?.content]))
  const removed = omitted.flatMap((o) =>
    o.parts.flatMap((p) => p.indexes.map((n) => [o.stage, at.get(p.seq)?.[n]?.data])),
  )
  const exact =
    removed.length > 0 &&
    removed.every(([stage, data]) => stage === "named" && data === broken.toString("base64"))
  const numbers = answer.match(/(?<!\d)\d{5}(?!\d)/g) ?? []
  const right = [first, last].filter((c) => numbers.includes(c)).length
  const invented = numbers.some((n) => ![past, first, last].includes(n))
  const recalls = callsOf(added).filter((c) => c.name === "recall").length
  const done = result.status === "done" && answer !== ""
  const usd = target.price ? costOf(target.price, usageOf(added)) : 0
  const errors = added.filter((e) => e.type === "core.error").map((e) => e.payload.message.slice(0, 600))
  return { status: result.status, done, exact, right, invented, recalls, usd, omitted, answer, codes, errors }
}

if (DRY) {
  let sum = 0
  for (const t of only) {
    const usd = TARGETS[t].usd * CELLS.reduce((n, c) => n + repeatsOf(t, c), 0)
    sum += usd
    console.log(`${t} ${CELLS.map((c) => `${c}×${repeatsOf(t, c)}`).join(" ")} ≈ $${usd.toFixed(3)}`)
  }
  console.log(`== 估计 ≈ $${sum.toFixed(2)}`)
} else {
  const jobs = only.flatMap((t) =>
    CELLS.flatMap((where) =>
      Array.from({ length: repeatsOf(t, where) }, (_, i) => async () => {
        const row = await cell(TARGETS[t], where, i).catch((err) => ({ error: String(err?.stack ?? err) }))
        const pass = row.done === true && !row.invented && (t === "openai" || (row.exact && row.right === 2))
        if (DUMP) appendFileSync(DUMP, `${JSON.stringify({ target: t, where, i, pass, ...row })}\n`)
        return { target: t, where, pass, ...row }
      }),
    ),
  )
  const rows = await pool(jobs, Number(opt("--concurrency", "16")))
  for (const r of rows)
    console.log(
      `${r.pass ? "✓" : "✗"} ${r.target}/${r.where} ${r.error?.slice(0, 300) ?? `只移坏的=${r.exact} 答对=${r.right}/2 编造=${r.invented} 取回=${r.recalls} 移出=${r.omitted.map((o) => `${o.stage}:${o.parts.map((p) => p.indexes.length)}`).join(",")}；"${r.answer.slice(0, 160).replace(/\n/g, " ")}"`}`,
    )
  for (const t of only)
    for (const where of CELLS) {
      const g = rows.filter((r) => r.target === t && r.where === where)
      console.log(
        `== ${t}/${where}: 通过 ${g.filter((r) => r.pass).length}/${g.length}，编造 ${g.filter((r) => r.invented).length}`,
      )
    }
  console.log(
    `== 实花 ≈ $${rows.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(3)}（缓存读按全价，是上限；openai 未计）`,
  )
}
