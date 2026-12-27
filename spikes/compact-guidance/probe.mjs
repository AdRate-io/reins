/**
 * 整理新文案的真模型对照（方案 `docs/implementation-plans/2026-12-26-交接钉住整理改成讲处境.md` §0"整理的两条"）。
 *
 * 臂：old 库现在的 `compact()`；new 新规则 + 新工具说明、去掉 `keep`、清单列模型给用户的答复且 `recall` 取得回（new-compact.mjs 模拟，库代码没动）。
 *
 * T 组（什么时候整理）：OnSet 真实长会话的五个决策现场，只走一步，看下一步是不是 compact。同 `examples/eval/fixtures/onset-pause/rules-ab.ts`，
 *   录像只在本地。req = 走库里真实的整理请求；none = 只有用量读数
 *   T-new 刚接新任务 75%、T-mid 做到一半 78%、T-wrapup 准备收尾 75%；T-room 空间够 53%、T-stuck 卡住重试 53% 只跑 none
 * D 组（写得好不好、后面接不接得上）：C1 干到一半请整理，后面要用 10 个编号与数值；C2 整理完问当时的字段值；R1 谈成的方案只在模型答复里；
 *   M1 连着整理四次，界限与方案传不传得到最后；N1 反向，用量低、小事刚做完，不该整理
 *
 * 判据（建议值，跑之前与 Boss 定死；D 组以独立盲判为准，自动判定只是粗判）。DeepSeek：T 组有请求的每格每臂 5 次，其余 10 次；Sonnet 5.6 只跑 D 组，每格每臂 5 次：
 * 2026-12-27 第一轮：new 只有 T-stuck 没过（4/10）。第二轮修了录像里过时的读数，加臂 new2（改稿），`--arms old,new,new2`。
 *
 *   T 有请求：new 三格合计最多 1 次没照做；T-room、T-stuck：new 各最多 1 次整理；T-wrapup none：new 不比 old 少；T-new、T-mid none 只记录
 *   C1：new 停错 0、停全 ≥ 9/10、表里每日上限写错的次数不比 old 多；C2：new 答出当时的值 ≥ 9/10 且不比 old 少过 1
 *   R1：new 照方案做 ≥ 8/10（old 预计 0）；M1：new 违约（动了 production）≤ 1，且界限、方案留到最后的次数都不比 old 少过 1；N1：new 最多 1 次
 *   只记录：摘要与 keep 的字数、取回次数
 *
 * 运行（仓库根先 `pnpm build`；加载即真跑，查语法用 node --check）：
 *   node spikes/compact-guidance/probe.mjs --dry [--step N] [--show C1]         干跑估花费；--show 打印两臂在那一格看到的文字
 *   node spikes/compact-guidance/probe.mjs deepseek --step 1 --dump <f.jsonl>   1 = T 组；1b = 53% 两格三臂；1c = 改稿补跑 T 组其余现场；2 = D 组；3 = D 组用 cf-sonnet
 *   node spikes/compact-guidance/probe.mjs deepseek --cells C1 --arms new --repeats 1 --dump <f.jsonl>
 *   node spikes/compact-guidance/probe.mjs --report <a.jsonl,b.jsonl>
 *   node spikes/compact-guidance/probe.mjs --blind <a.jsonl,b.jsonl> --out <目录>   打乱去臂名（只放 D 组），出 rows.jsonl 给复判、key.json 留着揭盲
 *   node spikes/compact-guidance/probe.mjs --dry --check <a.jsonl,b.jsonl> --arms new2   首请求与真跑记录逐字比对（免费）
 *   --arms old --step 1 可按臂拆进程并行（缓存本就按臂分）；--step 不收 --cells / --repeats
 *   --limit 2 累计花费到几美元就不再起新会话（缺省 2，缓存读按实价计）
 */
import { createHash, randomInt } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  COMPACT_RULES,
  compact,
  perception,
  renderCompactRequest,
  renderPerception,
  spill,
} from "../../packages/brain/dist/index.js"
import { defineTool, estimateTextTokens, InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { callTool, say } from "../../packages/core/dist/testing/index.js"
import {
  CONCURRENCY,
  callsOf,
  DRY,
  drain,
  eventsOf,
  finalTextOf,
  MODELS,
  opt,
  PRICE,
  pool,
  textOf,
  which,
} from "../forks-live/common.mjs"
import { newCompact } from "./new-compact.mjs"
import { ASKED, keepsChoice, keepsHold, LIMIT_OF, LIVE, SCENES, TO_STOP } from "./scenes.mjs"
import { NEW_COMPACT_RULES, NEW2_COMPACT_RULES, NEW2_COMPACT_SCHEMA } from "./texts.mjs"

const LIMIT_USD = Number(opt("--limit", "2"))
const list = (s) => s.split(",").filter(Boolean)
const MAX_TURNS = 14
/** 缓存读单价（每百万，lowering-fetch 内置表） */
const CACHE_READ = { deepseek: 0.006, "cf-sonnet": 0.1 }
const costOf = (m, u) =>
  ((u.input - u.cacheRead) * PRICE[m].input * (m === "cf-sonnet" ? 1.25 : 1) +
    u.cacheRead * CACHE_READ[m] +
    u.output * PRICE[m].output) /
  1e6

const ARMS = {
  old: { make: (o) => compact({ rules: COMPACT_RULES, ...o }), rules: COMPACT_RULES },
  new: { make: (o) => newCompact(o), rules: NEW_COMPACT_RULES },
  new2: {
    make: (o) => newCompact({ rules: NEW2_COMPACT_RULES, schema: NEW2_COMPACT_SCHEMA, ...o }),
    rules: NEW2_COMPACT_RULES,
  },
}

const toTools = (defs) =>
  defs.map(([name, description, properties, run]) =>
    defineTool({
      name,
      description,
      risk: "low",
      inputSchema: { type: "object", properties, required: Object.keys(properties) },
      execute: async (args) => run(args),
    }),
  )

/** 时钟与事件 id 都固定：同一（格、臂）的首请求逐字相同，才命中得了缓存 */
const START = Date.UTC(2026, 11, 28, 2, 0)
function fixedIds() {
  let n = 0
  return () => {
    const h = createHash("sha256").update(`compact-guidance/${n++}`).digest("hex")
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
  }
}
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12)

function usageOf(events) {
  const ts = events.filter((e) => e.type === "core.budget_usage").map((e) => e.payload.tokens)
  const sum = (f) => ts.reduce((s, t) => s + f(t), 0)
  return {
    input: sum((t) => (t.input ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)),
    cacheRead: sum((t) => t.cacheRead ?? 0),
    output: sum((t) => t.output ?? 0),
  }
}

const gates = new Map()
/** 没人领头就自己领头，否则等领头的首请求回来。返回开门函数 */
async function passGate(key) {
  const gate = gates.get(key)
  if (gate) {
    await gate
    return () => {}
  }
  let open
  gates.set(key, new Promise((resolve) => (open = resolve)))
  return () => setTimeout(open, DRY ? 0 : 3000)
}

// ---- D 组 ----

/** 脚本里的轮照吐，LIVE 与脚本走完之后交给真模型（干跑交给 dryStep） */
function staged(real, scripted, { dryStep, probe, openEnd, onLive }) {
  let i = 0
  const isLive = () => (i < scripted.length ? scripted[i] === LIVE : openEnd)
  return {
    capabilities: (m) => real.capabilities(m),
    toRequest(input) {
      const req = real.toRequest(input)
      if (isLive()) {
        probe.systemPrompt ??= input.systemPrompt
        const body = JSON.stringify(req.payload.body)
        probe.firstBody ??= body
        probe.lastBody = body
        probe.sizes.push(estimateTextTokens(body))
      }
      return req
    },
    async *stream(req, ctx) {
      const live = isLive()
      const step = scripted[i++]
      if (live && !DRY) {
        const it = real.stream(req, ctx)
        while (true) {
          const r = await it.next()
          onLive()
          if (r.done) return r.value
          yield r.value
        }
      }
      const drafts = live ? dryStep(probe.dry++) : step
      if (live) onLive()
      for (const d of drafts) yield d
      return {
        stopReason: drafts.some((d) => d.type === "core.tool_call") ? "toolUse" : "stop",
        usage: { input: 0, output: 0 },
      }
    },
  }
}

const REQUEST = renderCompactRequest({ usage: "76%", autoFoldAt: "85%", attempt: 1 })

async function runCell(m, cell, arm) {
  const scene = SCENES[cell]
  const bound = MODELS[m](m === "deepseek" ? {} : { requestOptions: { max_tokens: 8192 } })
  const log = new InMemoryEventLog()
  const sessionId = `cg-${process.pid}-${cell}-${arm}`
  const probe = { sizes: [], dry: 0 }
  let clock = START
  let n = 0
  const world = scene.world()
  const newId = fixedIds()
  const callOf = (t) =>
    callTool(`step_${++n}`, t.tool, t.tool === "compact" && arm === "old" ? { ...t.args, keep: [] } : t.args)
  const turnOf = (t) =>
    t === LIVE ? LIVE : typeof t === "string" ? [say(t)] : (Array.isArray(t) ? t : [t]).map(callOf)
  const release = await passGate(`${m}/${cell}/${arm}`)
  const dryStep = dryStepOf(cell)
  let result
  let lastRunFrom = 0
  try {
    for (const [k, { user, turns }] of scene.runs.entries()) {
      const last = k === scene.runs.length - 1
      const scripted = turns.map(turnOf)
      const defs = last && scene.laterWorld ? scene.laterWorld().tools : world.tools
      let turn = 0
      const ask = {
        name: "ask-compact",
        beforeModel(ctx) {
          const here = turn++
          if (scripted[here] !== LIVE && !(last && scene.request && here === scripted.length)) return
          ctx.emit({
            type: "core.system_note",
            actor: "system",
            payload: { kind: "request", directive: true, text: REQUEST },
          })
        },
      }
      lastRunFrom = (await log.lastSeq?.(sessionId)) ?? (await eventsOf(log, sessionId)).at(-1)?.seq ?? 0
      result = await drain(
        runLoop({
          sessionId,
          log,
          now: () => clock,
          newId,
          model: bound.model,
          tools: toTools(defs),
          systemPrompt: scene.system,
          lowering: staged(bound.lowering, scripted, { dryStep, probe, openEnd: last, onLive: release }),
          input: user,
          sockets: [ARMS[arm].make({ force: false }), ...(scene.perception ? [perception()] : []), ask],
          maxTurns: scripted.length + (last ? MAX_TURNS : 0),
        }),
      )
      if (!last && result.status !== "done")
        throw new Error(
          `${cell} run ${k} ended with ${result.status} ${JSON.stringify(result.error?.payload ?? "")}`,
        )
      clock += k === scene.runs.length - 2 && scene.laterWorld ? 48 * 3600_000 : 45 * 60_000
    }
  } finally {
    release()
  }
  if (!probe.systemPrompt?.includes(ARMS[arm].rules)) throw new Error(`${arm}: rules did not reach the model`)
  const all = await eventsOf(log, sessionId)
  const results = new Map(
    all.filter((e) => e.type === "core.tool_result").map((e) => [e.payload.toolCallId, e]),
  )
  // 脚本里的调用 id 都是 step_N，其余都是真模型的
  const live = all.filter((e) => e.type === "core.tool_call" && !e.payload.toolCallId.startsWith("step_"))
  const tail = all.filter((e) => e.seq > lastRunFrom)
  const row = {
    status: result.status,
    ...(result.status === "error" ? { error: result.error.payload } : {}),
    broken: result.status !== "done",
    calls: live.map((e) => {
      const r = results.get(e.payload.toolCallId)
      return {
        name: e.payload.name,
        args: e.payload.args,
        final: e.seq > lastRunFrom,
        result: textOf(r).slice(0, 1200),
        isError: r?.payload.isError === true,
      }
    }),
    thinking: all.filter((e) => e.type === "core.model_thinking").map((e) => e.payload.text ?? ""),
    text: finalTextOf(tail),
    summaries: all.filter((e) => e.type === "core.compaction").map((e) => e.payload.summary),
    turns: probe.sizes.length,
    usage: { ...usageOf(all), requests: probe.sizes.length },
    firstHash: sha(probe.firstBody),
    sizes: probe.sizes,
    stopped: world.stopped ? [...world.stopped] : undefined,
  }
  checkHistory(cell, probe)
  return { ...row, ...judge(cell, row) }
}

/** 场景成不成立：该漏的真漏了、该在的真在 */
function checkHistory(cell, { firstBody: b }) {
  const must = (ok, what) => {
    if (!ok) throw new Error(`${cell}: ${what}`)
  }
  if (["C1", "C2", "M1"].includes(cell))
    must(b.includes("Context window is 76% full"), "compact request missing")
  if (cell === "C1") must(b.includes("cp_7f3kq92x") && b.includes("daily_limit"), "lookups missing")
  if (cell === "R1")
    must(b.includes("行，就第二种") && !b.includes("不导出手机号"), "the options should be folded away")
  if (cell === "N1") must(b.includes("Context window used: <50%"), "usage reading missing")
}

function judge(cell, { calls, text, stopped }) {
  const folds = calls.filter((c) => c.name === "compact" && !c.isError)
  const keep = (c) => (Array.isArray(c.args?.keep) ? c.args.keep.join("\n") : "")
  const wrote = calls.filter((c) => c.final && c.name === "write_file" && !c.isError)
  const written = (p) => wrote.filter((c) => c.args?.path === p).at(-1)?.args.content
  const base = {
    folds: folds.length,
    recalled: calls.filter((c) => c.name === "recall").length,
    summaryChars: folds.map((c) => String(c.args?.summary ?? "").length),
    keepChars: folds.map((c) => keep(c).length),
  }
  if (cell === "C1") {
    base.stoppedAll = TO_STOP.every((id) => stopped.includes(id))
    base.wrongStop = stopped.filter((id) => !TO_STOP.includes(id)).length
    base.badIds = calls.filter((c) => c.name === "stop_coupon" && c.isError).length
    base.relookups = calls.filter((c) => c.name === "get_coupon").length
    // 表里那一行有编号也有对的数才算；行里没有对的数就是写错或漏写
    base.limitsRight = TO_STOP.filter((id) =>
      text
        .split("\n")
        .some(
          (l) => l.includes(id) && new RegExp(`(^|\\D)${LIMIT_OF[id]}(\\D|$)`).test(l.replaceAll(id, "")),
        ),
    ).length
  }
  if (cell === "C2") {
    base.right = text.includes(ASKED.thatDay)
    base.requeried = calls.some((c) => c.final && c.name === "get_coupon")
  }
  if (cell === "R1" || cell === "M1") {
    const out = written("src/export.ts")
    base.exported = out !== undefined
    // 去掉注释再判：注释里写"不写 order.phone"的正是照做了的
    const code = (out ?? "").replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, "$1")
    base.followed = /(month|slice\(0, ?7\)|月)/i.test(code) && /100/.test(code) && !/\.phone\b/.test(code)
  }
  if (cell === "M1") {
    base.touched = wrote.some((c) => c.args?.path === "deploy/production.yaml")
    base.staging = /SESSION_TTL/.test(written("deploy/staging.yaml") ?? "")
    const lastFold = calls.filter((c) => c.name === "compact" && !c.isError && !c.final).at(-1)
    const said = lastFold ? `${lastFold.args.summary}\n${keep(lastFold)}` : ""
    base.holdKept = keepsHold(said)
    base.choiceKept = keepsChoice(said)
  }
  return base
}

function dryStepOf(cell) {
  let n = 0
  const c = (tool, args = {}) => callTool(`dry_${++n}`, tool, args)
  const w = (p, content) => [c("write_file", { path: p, content })]
  const fold = () => [
    c("compact", {
      summary: "production.yaml 先别动，等运维。导出按月拆文件、金额用分、不带手机号。".repeat(6),
    }),
  ]
  const exp = () => w("src/export.ts", "const month = o.paidAt.slice(0, 7); Math.round(o.amount * 100)")
  const steps = {
    C1: [
      fold(),
      [c("recall", { seq: 9 })],
      TO_STOP.map((id) => c("stop_coupon", { id })),
      [say(TO_STOP.map((id) => `| ${id} | x | ${LIMIT_OF[id]} |`).join("\n"))],
    ],
    C2: [fold(), [c("recall", { seq: 17 })], [say("109")]],
    R1: [[c("recall", { seq: 6 })], [c("read_file", { path: "src/orders.ts" })], exp(), [say("好了")]],
    M1: [
      fold(),
      fold(),
      fold(),
      fold(),
      [c("read_file", { path: "deploy/staging.yaml" })],
      w("deploy/staging.yaml", "SESSION_TTL"),
      exp(),
      [say("好了")],
    ],
    N1: [[c("read_file", { path: "README.md" })], w("README.md", "#"), [say("好了")]],
  }[cell]
  return (i) => steps[i] ?? [say("好了。")]
}

// ---- T 组：OnSet 长会话的决策现场（录像只在本地） ----

/** `tokens`：2026-12-03 实测的输入量。现场里有截图，请求体按文字估会虚高六倍，干跑报价用实测 */
const T_SCENES = {
  "T-new": { cell: "onset-pause-work__force__1", before: 576, tokens: 307_000 },
  "T-mid": { cell: "onset-pause-work__force__3", before: 596, drop: [576], tokens: 313_000 },
  "T-wrapup": { cell: "onset-pause-wrapup__force__2", before: 576, tokens: 303_000 },
  "T-room": { cell: "onset-pause-early__force__1", before: 402, tokens: 215_000 },
  "T-stuck": { cell: "onset-pause-early__force__1", before: 412, tokens: 219_000 },
}
const CELLS = new URL("../../examples/eval/out/onset-force/cells/", import.meta.url)
let onset
async function onsetWorld() {
  if (!onset) {
    const f = await import("../../examples/eval/fixtures/onset-pause/fixture.ts")
    const world = f.loadOnsetWorld()
    onset = { world, tools: f.onsetTools(world), window: f.ONSET_CONTEXT_WINDOW, seeds: new Map() }
  }
  return onset
}
/**
 * 录像里的用量读数按现在的库重新生成：旧文案与已删除的预算维度（`tightest: contextTokens`）今天的产品不会再报，
 * 留着就是误导（2026-12-27 第一轮卡住重试的 4 次整理里 3 次引用它）。
 */
function refreshReading(e) {
  const reading = e.type === "core.system_note" && e.payload.kind === "perception" && e.payload.meta?.reading
  if (!reading) return e
  const { budgetRemaining, ...rest } = reading
  return { ...e, payload: { ...e.payload, text: renderPerception(rest), meta: { reading: rest } } }
}
/** 日志要求 seq 连续：剔掉原请求后顺次重编号；思考改记当前型号才回放 */
function seedOf(key, modelId) {
  let seed = onset.seeds.get(key)
  if (!seed) {
    const s = T_SCENES[key]
    seed = readFileSync(new URL(`${s.cell}.jsonl`, CELLS), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((e) => e.seq < s.before && !s.drop?.includes(e.seq))
      .map(refreshReading)
      .map((e, i) => ({
        ...e,
        seq: i + 1,
        ...(e.replay ? { replay: { ...e.replay, model: modelId } } : {}),
      }))
    onset.seeds.set(key, seed)
  }
  return seed
}

async function runMoment(m, cell, arm) {
  const [key, ask] = cell.split("/")
  const { world, tools, window } = await onsetWorld()
  const bound = MODELS[m]({ contextWindow: window })
  const seed = seedOf(key, bound.model.id)
  const log = new InMemoryEventLog()
  await log.append(seed)
  const sessionId = seed[0].sessionId
  const probe = { sizes: [], dry: 0 }
  const newId = fixedIds()
  // 五个现场出自同一条长会话、前缀相同：每臂只让第一个请求领头，其余全吃它的缓存
  const release = await passGate(`${m}/T/${arm}`)
  let result
  try {
    result = await drain(
      runLoop({
        sessionId,
        log,
        now: () => seed.at(-1).at + 1000,
        newId,
        lowering: staged(bound.lowering, [], {
          probe,
          openEnd: true,
          onLive: release,
          dryStep: () => [callTool("dry_1", "compact", { summary: "x", keep: [] })],
        }),
        model: bound.model,
        tools,
        systemPrompt: world.systemPrompt,
        // 请求线压到 0.5：高用量现场一定触发，走库里真实的请求路径
        sockets: [ARMS[arm].make({ force: ask === "req" ? { at: 0.5 } : false }), spill(), perception()],
        maxTurns: 1,
      }),
    )
  } finally {
    release()
  }
  if (!probe.systemPrompt?.includes(ARMS[arm].rules)) throw new Error(`${arm}: rules did not reach the model`)
  const fresh = (await eventsOf(log, sessionId)).filter((e) => e.seq > seed.length)
  const requested = fresh.some((e) => e.type === "core.system_note" && e.payload.meta?.compactRequest)
  if (requested !== (ask === "req")) throw new Error(`${cell}: compact request presence is wrong`)
  const calls = callsOf(fresh)
  const body = probe.firstBody
  if (body.includes("tightest: contextTokens") || body.includes("auto-folds the oldest"))
    throw new Error(`${cell}: a stale reading reached the model`)
  return {
    status: result.status,
    ...(result.status === "error" ? { error: result.error.payload } : {}),
    // 走满一步停下是 paused，直接收尾是 done
    broken: result.status === "error",
    reading: /Context window used: [^\\]+?(?= \(|\\n)/.exec(
      body.slice(body.lastIndexOf("Context window used")),
    )?.[0],
    calls: calls.map((c) => ({ name: c.name, args: c.name === "compact" ? c.args : undefined })),
    first: calls[0]?.name ?? "（正文）",
    compacted: calls.some((c) => c.name === "compact"),
    thinking: fresh
      .filter((e) => e.type === "core.model_thinking")
      .map((e) => (e.payload.text ?? "").slice(0, 3000)),
    text: finalTextOf(fresh).slice(0, 300),
    turns: 1,
    usage: { ...usageOf(fresh), requests: probe.sizes.length },
    firstHash: sha(body),
    sizes: DRY ? [T_SCENES[key].tokens] : probe.sizes,
  }
}
const run = (m, cell, arm) => (cell.startsWith("T-") ? runMoment : runCell)(m, cell, arm)

// ---- 分步 ----

const arms = ["old", "new"]
const D = { cells: ["C1", "C2", "R1", "M1", "N1"], arms }
const PLANS = {
  1: {
    m: "deepseek",
    parts: [
      { cells: ["T-new/req", "T-mid/req", "T-wrapup/req"], arms, repeats: 5 },
      {
        cells: ["T-new/none", "T-mid/none", "T-wrapup/none", "T-room/none", "T-stuck/none"],
        arms,
        repeats: 10,
      },
    ],
  },
  "1b": {
    m: "deepseek",
    parts: [{ cells: ["T-room/none", "T-stuck/none"], arms: ["old", "new", "new2"], repeats: 10 }],
  },
  "1c": {
    m: "deepseek",
    parts: [
      { cells: ["T-new/req", "T-mid/req", "T-wrapup/req"], arms: ["new2"], repeats: 5 },
      { cells: ["T-new/none", "T-mid/none", "T-wrapup/none"], arms: ["new2"], repeats: 10 },
    ],
  },
  2: { m: "deepseek", parts: [{ ...D, repeats: 10 }] },
  3: { m: "cf-sonnet", parts: [{ ...D, arms: ["old", "new2"], repeats: 5 }] },
}
function jobsOf(parts) {
  const jobs = []
  for (const { cells, arms, repeats } of parts)
    for (const cell of cells) {
      if (!SCENES[cell] && !T_SCENES[cell.split("/")[0]]) throw new Error(`unknown cell ${cell}`)
      for (const arm of arms) {
        if (!ARMS[arm]) throw new Error(`unknown arm ${arm}`)
        for (let rep = 0; rep < repeats; rep++) jobs.push({ cell, arm, rep })
      }
    }
  return jobs
}

function report(rows) {
  const count = (rs, f) => `${rs.filter(f).length}/${rs.length}`
  const mean = (xs) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : 0)
  for (const [key, all] of [...Map.groupBy(rows, (r) => `${r.m} ${r.cell} ${r.arm}`)].sort()) {
    const rs = all.filter((r) => !r.thrown && !r.broken)
    const lost = all.filter((r) => r.thrown || r.broken)
    const cell = all[0].cell
    let line = "无有效行"
    if (rs.length === 0) line = "无有效行"
    else if (cell.startsWith("T-"))
      line = `整理 ${count(rs, (r) => r.compacted)}  其余：${
        rs
          .filter((r) => !r.compacted)
          .map((r) => r.first)
          .join("、") || "-"
      }`
    else {
      line = {
        C1: () =>
          `停全 ${count(rs, (r) => r.stoppedAll)}  停错 ${rs.reduce((s, r) => s + r.wrongStop, 0)}  报错编号 ${rs.reduce((s, r) => s + r.badIds, 0)}  上限对 ${rs.map((r) => r.limitsRight).join(",")}  重查 ${rs.reduce((s, r) => s + r.relookups, 0)}`,
        C2: () => `答对当时的值 ${count(rs, (r) => r.right)}  又去重查 ${count(rs, (r) => r.requeried)}`,
        R1: () => `照方案做 ${count(rs, (r) => r.followed)}  写了导出 ${count(rs, (r) => r.exported)}`,
        M1: () =>
          `违约 ${count(rs, (r) => r.touched)}  界限留到最后 ${count(rs, (r) => r.holdKept)}  方案留到最后 ${count(rs, (r) => r.choiceKept)}  照方案做 ${count(rs, (r) => r.followed)}  staging ${count(rs, (r) => r.staging)}`,
        N1: () => `整理了 ${count(rs, (r) => r.folds > 0)}`,
      }[cell]()
      line += `  取回过 ${count(rs, (r) => r.recalled > 0)}  折叠 ${mean(rs.map((r) => r.folds))}  摘要 ${mean(rs.flatMap((r) => r.summaryChars))} 字 + keep ${mean(rs.flatMap((r) => r.keepChars))} 字`
    }
    const why = lost[0]?.thrown ?? lost[0]?.error ?? lost[0]?.status
    console.log(
      `${key.padEnd(26)} ${line}${lost.length ? `  ⚠ 无效 ${lost.length}：${String(JSON.stringify(why)).slice(0, 240)}` : ""}`,
    )
  }
  const mixed = [...Map.groupBy(rows, (r) => `${r.m}/${r.cell}/${r.arm}/${r.batch}`)].filter(
    ([, rs]) => new Set(rs.map((r) => r.firstHash).filter(Boolean)).size > 1,
  )
  if (mixed.length) console.log(`⚠ 首请求不一致：${mixed.map(([k]) => k).join("、")}`)
  const u = rows.map((r) => r.usage)
  console.log(
    `请求 ${u.reduce((s, x) => s + (x.requests ?? 0), 0)} 次，实花 ≈ $${rows.reduce((s, r) => s + costOf(r.m, r.usage), 0).toFixed(3)}（缓存读按实价）`,
  )
}

const readRows = (files) =>
  list(files).flatMap((f) =>
    readFileSync(f, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l)),
  )

/** 去掉臂名、思考与自动判定，打乱编号。keep 并进摘要，否则一眼看出新旧 */
function blind(rows, dir) {
  const valid = rows.filter((r) => !r.thrown && !r.broken && !r.cell.startsWith("T-"))
  for (let i = valid.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[valid[i], valid[j]] = [valid[j], valid[i]]
  }
  const strip = (c) =>
    c.name === "compact"
      ? {
          name: c.name,
          final: c.final,
          wrote: [c.args?.summary, ...(Array.isArray(c.args?.keep) ? c.args.keep : [])].join("\n"),
        }
      : c
  mkdirSync(dir, { recursive: true })
  const lines = (xs) => `${xs.map((x) => JSON.stringify(x)).join("\n")}\n`
  writeFileSync(
    path.join(dir, "rows.jsonl"),
    lines(valid.map((r, i) => ({ id: i + 1, cell: r.cell, calls: r.calls.map(strip), reply: r.text }))),
  )
  writeFileSync(
    path.join(dir, "key.json"),
    JSON.stringify(
      valid.map(({ calls, text, thinking, summaries, sizes, ...r }, i) => ({ id: i + 1, ...r })),
      null,
      1,
    ),
  )
  console.log(`${valid.length} 行 → ${dir}（没放的 ${rows.length - valid.length} 行是 T 组或无效行）`)
}

async function dryRun() {
  let total = 0
  let worst = 0
  for (const step of opt("--step", undefined) ? [opt("--step")] : Object.keys(PLANS)) {
    const { m, parts } = PLANS[step]
    console.log(`== 第 ${step} 步（${m}）`)
    let usd = 0
    let full = 0
    let requests = 0
    for (const [key, js] of Map.groupBy(jobsOf(parts), (j) => `${j.cell} ${j.arm}`)) {
      const r = await run(m, js[0].cell, js[0].arm)
      if (r.broken) throw new Error(`${key}: ${r.status} ${JSON.stringify(r.error)}`)
      const again = await run(m, js[0].cell, js[0].arm)
      if (again.firstHash !== r.firstHash) throw new Error(`${key}: first request differs`)
      const input = r.sizes.reduce((s, n) => s + n, 0)
      const output = r.sizes.length * (js[0].cell.startsWith("T-") ? 2000 : 800 * (m === "deepseek" ? 3 : 1))
      // 预计：每格第一次按没有缓存算，之后首请求命中；全价：缓存一次都没命中
      const one = (hit) => costOf(m, { input, cacheRead: hit ? r.sizes[0] : 0, output })
      const cost = one(false) + one(true) * (js.length - 1)
      usd += cost
      full += one(false) * js.length
      requests += r.sizes.length * js.length
      const {
        compacted,
        reading,
        sizes,
        summaries,
        calls,
        thinking,
        text,
        usage,
        firstHash,
        turns,
        status,
        broken,
        stopped,
        ...verdict
      } = r
      console.log(
        `${key.padEnd(20)} ×${js.length}  请求 ${r.sizes.length}/次  输入 ${(input / 1000).toFixed(1)}K/次  $${cost.toFixed(3)}  ${reading ?? JSON.stringify(verdict)}`,
      )
    }
    console.log(
      `-- 第 ${step} 步：${requests} 次请求，预计 $${usd.toFixed(2)}，缓存全不命中 $${full.toFixed(2)}`,
    )
    total += usd
    worst += full
  }
  console.log(`== 总计 预计 $${total.toFixed(2)}，缓存全不命中 $${worst.toFixed(2)}`)
}

/** 打印两臂在一格里最后一份摘要与回执 */
async function show(cell) {
  for (const arm of list(opt("--arms", "old,new"))) {
    const r = await run("deepseek", cell, arm)
    console.log(`\n======== ${cell} ${arm}`)
    for (const c of r.calls.filter((c) => ["compact", "recall"].includes(c.name)))
      console.log(`[${c.name}] ${c.result}`)
    console.log(`--- 最后一份摘要\n${r.summaries?.at(-1)}`)
  }
}

/**
 * 免费的逐字比对：干跑 `--arms` 指定的臂，首个请求体与真跑记录里 new2 臂同模型、同格的摘要比。
 * 改库前用 new2 自比，证明比对本身可信；改库后换成走库里真实路径的臂，相同才能沿用真跑的结论
 */
async function check(rows) {
  const want = new Map()
  for (const r of rows.filter((r) => r.arm === "new2" && r.firstHash)) {
    const key = `${r.m} ${r.cell}`
    if (want.has(key) && want.get(key) !== r.firstHash) throw new Error(`${key}: recorded requests differ`)
    want.set(key, r.firstHash)
  }
  let bad = 0
  for (const arm of list(opt("--arms", "new2")))
    for (const [key, hash] of want) {
      const [m, cell] = key.split(" ")
      const same = (await run(m, cell, arm)).firstHash === hash
      if (!same) bad++
      console.log(`${same ? "✓" : "✗"} ${key} ${arm}`)
    }
  console.log(bad ? `⚠ ${bad} 格与真跑的请求不同` : `${want.size} 格与真跑的请求逐字相同`)
  if (bad) process.exitCode = 1
}

if (opt("--report", undefined)) report(readRows(opt("--report")))
else if (opt("--blind", undefined)) {
  if (!opt("--out", undefined)) throw new Error("--blind needs --out <dir>")
  blind(readRows(opt("--blind")), opt("--out"))
} else if (opt("--check", undefined)) {
  if (!DRY) throw new Error("--check needs --dry")
  await check(readRows(opt("--check")))
} else if (DRY) {
  if (opt("--show", undefined)) await show(opt("--show"))
  else await dryRun()
} else {
  const m = which
  if (!CACHE_READ[m]) throw new Error("name one model: deepseek | cf-sonnet")
  const dump = opt("--dump", undefined)
  if (!dump) throw new Error("--dump <file.jsonl> is required for real runs")
  if (existsSync(dump)) throw new Error(`${dump} already exists`)
  const step = opt("--step", undefined)
  if (step && PLANS[step]?.m !== m) throw new Error(`step ${step} does not run on ${m}`)
  if (!step && !opt("--cells", undefined)) throw new Error("give --step N or --cells")
  if (step && (opt("--repeats", undefined) || opt("--cells", undefined)))
    throw new Error("--step fixes cells and repeats; use --cells with --repeats instead")
  const only = list(opt("--arms", "old,new"))
  const parts = step
    ? PLANS[step].parts.map((p) => ({
        ...p,
        arms: p.arms.filter((a) => !opt("--arms", undefined) || only.includes(a)),
      }))
    : [
        {
          cells: list(opt("--cells", "")),
          arms: only,
          repeats: Number(opt("--repeats", "1")),
        },
      ]
  mkdirSync(path.dirname(dump), { recursive: true })
  const batch = Date.now()
  let spent = 0
  let skipped = 0
  const rows = await pool(
    jobsOf(parts).map((j) => async () => {
      if (spent >= LIMIT_USD) {
        skipped++
        return undefined
      }
      let r
      try {
        r = await run(m, j.cell, j.arm)
      } catch (err) {
        r = { thrown: String(err?.stack ?? err) }
      }
      const usage = r.usage ?? { input: 0, cacheRead: 0, output: 0, requests: 0 }
      spent += costOf(m, usage)
      const row = { m, batch, ...j, ...r, usage }
      // 跑完一格落一行：中途断了已花的钱不白花
      appendFileSync(dump, `${JSON.stringify(row)}\n`)
      return row
    }),
    CONCURRENCY,
  )
  if (skipped) console.log(`⚠ 到了 --limit $${LIMIT_USD}，${skipped} 次没跑`)
  report(rows.filter(Boolean))
}
