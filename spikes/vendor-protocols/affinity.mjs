/**
 * 智谱会话标识：走库的真实链路（runLoop + lowering-fetch 缺省），看缓存是不是稳定命中（会话标识方案第 5 节）。
 *
 *   pnpm build && node spikes/vendor-protocols/affinity.mjs          试跑：假 fetch，不联网不花钱，只核对请求数、并发与标识
 *   node spikes/vendor-protocols/affinity.mjs --run [--only lines,forks,burst]   真跑，341 个请求，约 ¥0.6、半分钟到一分钟
 *
 * lines：三条线各 5 个会话 × 5 轮，每轮隔 1.2 秒。通过线：每条线非首请求大段命中 ≥ 18/20
 * forks：8 组"主会话两轮 → forkSession → 分支首轮"，Chat 线。通过线：分支首请求 ≥ 7/8
 * burst：主会话暖 1 轮，30 个分支同时起步、各 4 轮，两臂只差每轮隔不隔 2 秒，Chat 线。只记现象
 *
 * "大段命中" = 缓存读到的 token 占这次输入一半以上。账号限同时在途 50 个，这里最多 30 个。欠费也回 429（code 1113）。
 */
import { randomUUID } from "node:crypto"
import { forkSession, InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import {
  anthropicMessages,
  chatCompletions,
  openaiResponses,
} from "../../packages/lowering-fetch/dist/index.js"
import { need } from "../../scripts/local-env.mjs"

const real = process.argv.includes("--run")
const onlyAt = process.argv.indexOf("--only")
const GROUPS = ["lines", "forks", "burst"]
const only = onlyAt >= 0 ? (process.argv[onlyAt + 1] ?? "").split(",") : GROUPS
if (!only.every((g) => GROUPS.includes(g))) throw new Error(`--only 只收 ${GROUPS.join(",")}`)

const sleep = (ms) => new Promise((r) => setTimeout(r, real ? ms : 0))

/** 逐次留底：状态码、标识头、在途数。只看不改，标识由库自己加 */
const wire = []
let inFlight = 0
let peak = 0
async function watchedFetch(input, init) {
  const row = { url: String(input), key: new Headers(init.headers).get("x-session-id"), status: 0 }
  wire.push(row)
  peak = Math.max(peak, ++inFlight)
  try {
    if (!real) {
      row.status = 400
      return new Response("dry run", { status: 400 })
    }
    const res = await globalThis.fetch(input, init)
    row.status = res.status
    if (!res.ok) row.error = (await res.clone().text()).slice(0, 200)
    return res
  } finally {
    inFlight--
  }
}

const common = {
  provider: "zhipu",
  apiKey: real ? need("ZHIPU_API_KEY") : "dry",
  contextWindow: 1_000_000,
  maxOutputTokens: 2_000,
  reasoning: true,
  fetch: watchedFetch,
}
const BASE = "https://open.bigmodel.cn/api"
const ID = "glm-5.3-flash"
const LINES = {
  Chat: () =>
    chatCompletions(ID, {
      ...common,
      baseUrl: `${BASE}/paas/v4`,
      chat: { reasoningContent: true },
      requestOptions: { max_tokens: 2_000, reasoning_effort: "low" },
    }),
  Anthropic: () => anthropicMessages(ID, { ...common, baseUrl: `${BASE}/anthropic/v1` }),
  Responses: () =>
    openaiResponses(ID, {
      ...common,
      baseUrl: `${BASE}/v1`,
      requestOptions: { max_output_tokens: 2_000, reasoning: { effort: "low" } },
    }),
}

/** 约 4,900 token，开头带一次性随机段：各会话前缀不同，也不会命中上一次跑留下的缓存（踩坑 30） */
function systemPrompt() {
  const rows = Array.from(
    { length: 180 },
    (_, i) =>
      `规则 ${i + 1}：仓库 ${(i * 7919) % 997} 的货物在第 ${(i * 31) % 53} 周盘点，差异超过 ${i % 9} 件时登记。`,
  )
  return `会话编号 ${randomUUID()}。你是仓库助手，只用一个词回答。\n${rows.join("\n")}`
}

/** 一轮 = 一个 run；回这次请求的用量，失败回 undefined */
async function turn(session, text) {
  const { model, lowering } = session.bound
  const gen = runLoop({
    log: session.log,
    sessionId: session.id,
    model,
    lowering,
    systemPrompt: session.prompt,
    input: text,
    maxTurns: 1,
    // 不重试：重试会让"第几次请求"对不上号
    retry: { maxAttempts: 1 },
  })
  let usage
  for (;;) {
    const step = await gen.next()
    if (step.done) break
    if (step.value.type === "core.budget_usage") usage = step.value.payload.tokens
  }
  if (usage === undefined) return undefined
  const cached = usage.cacheRead ?? 0
  const total = usage.input + cached + (usage.cacheWrite ?? 0)
  const row = { total, cached, output: usage.output, hit: cached > total / 2 }
  spent.push(row)
  return row
}
const spent = []
const newSession = (line) => ({
  log: new InMemoryEventLog(),
  id: randomUUID(),
  prompt: systemPrompt(),
  bound: LINES[line](),
})
async function fork(main) {
  let atSeq = 0
  for await (const e of main.log.read(main.id)) atSeq = e.seq
  const { toSessionId } = await forkSession(main.log, { fromSessionId: main.id, atSeq })
  return { ...main, id: toSessionId }
}
const ask = (n) => `第 ${n} 问：规则 ${n * 3} 说的是哪一周？只答数字。`
const score = (rows) => `${rows.filter((r) => r?.hit).length}/${rows.length}`
const times = (n, f) => Promise.all(Array.from({ length: n }, (_, i) => f(i)))
const verdict = (ok) => (real ? (ok ? "通过" : "未过") : "试跑不判")

async function lines() {
  const one = async (line) => {
    const all = await times(5, async () => {
      const s = newSession(line)
      const rows = []
      for (let i = 1; i <= 5; i++) {
        if (i > 1) await sleep(1200)
        rows.push(await turn(s, ask(i)))
      }
      return rows
    })
    const later = all.flatMap((rows) => rows.slice(1))
    const hits = later.filter((r) => r?.hit).length
    console.log(
      `lines ${line}：非首请求命中 ${score(later)}，首请求输入 ${all[0][0]?.total}　${verdict(hits >= 18)}`,
    )
  }
  await Promise.all(Object.keys(LINES).map(one))
}

async function forks() {
  const firsts = await times(8, async () => {
    const main = newSession("Chat")
    await turn(main, ask(1))
    await sleep(1200)
    await turn(main, ask(2))
    await sleep(1200)
    return turn(await fork(main), "换个话题：规则 9 说的是哪一周？只答数字。")
  })
  console.log(`forks：分支首请求命中 ${score(firsts)}　${verdict(firsts.filter((r) => r?.hit).length >= 7)}`)
}

// 前两组互不相干，一起跑（在途最多 23 个）；burst 量的就是并发，单独跑
await Promise.all([only.includes("lines") && lines(), only.includes("forks") && forks()])

if (only.includes("burst")) {
  for (const gap of [0, 2000]) {
    const main = newSession("Chat")
    await turn(main, ask(1))
    await sleep(3000)
    const t0 = Date.now()
    const all = await times(30, async (b) => {
      const s = await fork(main)
      const rows = []
      for (let i = 1; i <= 4; i++) {
        if (i > 1) await sleep(gap)
        rows.push(await turn(s, `分支 ${b + 1}，${ask(i + 1)}`))
      }
      return rows
    })
    const byTurn = [0, 1, 2, 3].map((i) => score(all.map((rows) => rows[i])))
    console.log(
      `burst 每轮隔 ${gap} ms：各轮命中 ${byTurn.join("、")}，用时 ${((Date.now() - t0) / 1000).toFixed(0)} 秒`,
    )
  }
}

const count = (key) =>
  Object.entries(Object.groupBy(wire, (r) => String(r[key]))).map(([k, v]) => `${k}×${v.length}`)
const sum = (k) => spent.reduce((a, r) => a + r[k], 0)
const yuan = ((sum("total") - sum("cached")) * 0.8 + sum("cached") * 0.23 + sum("output") * 2.8) / 1e6
console.log(
  `请求 ${wire.length}，状态 ${count("status").join(" ")}，没带标识 ${wire.filter((r) => !r.key).length}，标识 ${new Set(wire.map((r) => r.key)).size} 种，在途峰值 ${peak}（到响应头）`,
)
if (real)
  console.log(`输入 ${sum("total")}（命中 ${sum("cached")}），输出 ${sum("output")}，约 ¥${yuan.toFixed(2)}`)
for (const r of wire.filter((w) => real && w.status !== 200).slice(0, 5))
  console.log(`  ${r.status} ${r.error}`)
