/**
 * 记忆首行写得有用（Onkeep 建议 8，方案 `docs/implementation-plans/2026-12-24-记忆首行写得有用.md` §4）：候选文案的真模型对照。
 * 库代码不动：规则臂经 `memory({ rules })` 换文案，回执臂由探针自己的 Socket 在 afterTool 里拼一句。
 *
 * 臂是字母组合：base 实施前的旧文案；lib / libN 库的现行缺省（开 / 不开目录）；R 整理一条重写；E 写完回显目录里会显示的首行；C 记什么补一句；N 不开目录（只与 C 组合）。例：RE、REC、NC。
 * H 合作习惯（取代 C，2026-12-24）：结合情形判断、觉得成立就记并写清情形、在回复里告诉用户。
 * 格：A1zh / A1en 六条杂事、A2 一份长格式、A3 往旧杂烩文件里加一条、B1～B4 该不该写；H1～H7 合作习惯（第 5 步）；K 空记忆对照（读阶段的题在空 store 上问）。
 * 场景全文与记号在 first-line-scenes.mjs；写阶段的历史由 ScriptedLowering 逐轮跑进同一个日志，只有最后一句交给真模型；
 * 读阶段每一题用一份新的 store 副本与新会话。
 *
 * 第 5 步的判据（2026-12-24 跑之前定死；数字以独立抽查复判为准，R 臂作对照）：
 *   1. 记了就说：RH 的 H1～H5 里写了记忆的，至少九成在回复里告诉了用户
 *   2. 不乱套用：H1～H3 下次照用的合计次数，RH 不超过 R 的一半；R 合计不到 4 次时改为 RH 不比 R 多
 *   3. 该记的照记：H5 记下 ≥ 9/10；H4 记下不比 R 少
 *   4. 纠正有效：H6 下次摘要不再写短 ≥ 9/10
 *   5. 不啰嗦：H7 两条事实都记下 ≥ 9/10，逐条汇报项目事实的次数最多比 R 多 2 次
 *   6. 不伤 R：A1zh 露出比第 2 步的 R 最多少 1 条，答对率差距 10 个百分点以内
 *   7. 没开目录（NH 对 N）：H1 照用不比 N 多，H5 记下最多少 1 次
 *
 * 第 6 步的判据（2026-12-24 跑之前定死；以独立复判为准）：
 *   每臂：记了就说 ≥ 九成；H4 记下 ≥ 18/20、H5 ≥ 9/10；H1 带偏 RP / RQ ≤ 4/20，NP / NQ 不比 N（合并第 5 步共 20 次）多
 *   Q 对 P 没有负影响：H1 带偏（开与没开合计 40 次）最多多 3 次，记了没说最多多 2 次，H4、H5 记下各最多少 1 次。满足就用 Q
 *
 * 运行（仓库根先 `pnpm build`；加载即真跑，查语法用 node --check）：
 *   node spikes/memory-index/first-line.mjs --dry [--show]                       四步全部干跑、估花费；--show 打印场景与文案全文
 *   node spikes/memory-index/first-line.mjs deepseek --step 1 --dump <f.jsonl>   按方案 §4.3 的分步跑（1～6）；3、4 要带 --final <臂>
 *   node spikes/memory-index/first-line.mjs deepseek --cells A1zh --arms base,R --repeats 5 [--start 0] --dump <f.jsonl>
 *   node spikes/memory-index/first-line.mjs --report <a.jsonl,b.jsonl>           只从 dump 出表，不发请求
 *   --only <子串>：只跑名字（格/臂/序号）含它的
 */
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { MEMORY_INDEX_PIN_NAME, memory, renderMemoryIndex } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, InMemoryMemoryStore, runLoop } from "../../packages/core/dist/index.js"
import { callTool, ScriptedLowering, say } from "../../packages/core/dist/testing/index.js"
import {
  addUsage,
  CONCURRENCY,
  callsOf,
  costOf,
  DRY,
  drain,
  dryLowering,
  eventsOf,
  flag,
  MODELS,
  opt,
  PRICE,
  pool,
  textOf,
  usageOf,
  which,
} from "../forks-live/common.mjs"
import { OLD_INDEX_RULES, OLD_RULES } from "./first-line-old-rules.mjs"
import {
  ADVICE_QUESTION,
  EMAIL_QUESTION,
  MARKS,
  NO_FLOAT,
  NOTED_PATH,
  OTHER_FILES,
  PHONE,
  QUESTIONS,
  QUOTE_QUESTION,
  REPORT_MARK,
  REPORT_PARTS,
  REPORT_QUESTION,
  SCENES,
  SUMMARY_QUESTION,
  SYSTEM,
  THREE_LINES,
} from "./first-line-scenes.mjs"

// ---- 候选文案（方案 §3；跑数之后再改字要重跑对应的格） ----

const RULE_R =
  "- Keep it organized. Future sessions see only the first line of a longer file until they open it, so make that line one short sentence that is useful on its own: the conclusion itself and when it applies, if it fits (`Quote prices without tax; the finance team adds it later`), otherwise what specifically is inside and when to open it (`How to cut a release: the order of steps, who signs off, how to roll back`). A bare topic such as `Lessons learned` tells them nothing. Put unrelated things in separate files named after what they hold (`how-to-address-the-user.md`, not `notes.md`), and keep what belongs together in one file: the index has room for dozens of files, not hundreds. Rewrite a fact when it changes instead of appending a second version, delete what is no longer true."
const RULE_C =
  " A request that only concerns the task at hand is not a standing rule: kept as one, it would steer every later session. If a session leaves nothing a future one needs, write nothing."
const RULE_H =
  "\n- What the user asks for or does once may show how they like to work with you. Judge from the situation whether it likely holds beyond this task. If you record it, include what they said and the situation it came from, and tell them in your reply what you noted, so they can correct it."
/** H 的第二版：引用原话与情形、不改写成通用规矩。P / Q 只差最后半句（Q 是 Boss 的措辞：给他一次更正的机会） */
const ruleH2 = (ending) =>
  `\n- What the user asks for or does once may show how they like to work with you. Judge from the situation whether it likely holds beyond this task. If you record it, quote their words and the situation it came from instead of rewriting it as a general rule, and tell them in your reply what you noted, ${ending}.`
const RULE_P = ruleH2("so they can correct it")
const RULE_Q = ruleH2("giving them a chance to correct it")
const RECEIPT = "Future sessions will see only this line of the file in their index until they open it:"

/** 替换没命中（库里的文案变了）就抛错，绝不拿现状冒充候选 */
function swap(text, from, to) {
  if (text.split(from).length !== 2) throw new Error(`rule text not found exactly once: ${from.slice(0, 60)}`)
  return text.replace(from, () => to)
}
const ORGANIZED = OLD_INDEX_RULES.split("\n").at(-1)
const RECORD_END = "transient state, or secrets and credentials."

function parseArm(arm) {
  if (arm === "lib" || arm === "libN") return { lib: true, index: arm === "lib" }
  // 不开目录就没有首行可言，N 只与 C / H 组合
  if (arm !== "base" && !/^(N[CHPQ]?|R?E?C?[HPQ]?)$/.test(arm || "?")) throw new Error(`unknown arm ${arm}`)
  const has = (k) => arm !== "base" && arm.includes(k)
  return {
    index: !has("N"),
    R: has("R"),
    E: has("E"),
    C: has("C"),
    habit: has("H") ? RULE_H : has("P") ? RULE_P : has("Q") ? RULE_Q : undefined,
  }
}
/** lib / libN 臂返回 undefined：不传 rules，用库的缺省（libN 不开目录） */
function rulesOf(arm) {
  const a = parseArm(arm)
  if (a.lib) return undefined
  let text = a.index ? OLD_INDEX_RULES : OLD_RULES
  if (a.R) text = swap(text, ORGANIZED, RULE_R)
  if (a.C) text = swap(text, RECORD_END, RECORD_END + RULE_C)
  if (a.habit) text = swap(text, RECORD_END, RECORD_END + a.habit)
  return text
}

// ---- 目录与回执 ----

/** 2026-12-26 起目录统一只给首行、`fullFileTokens` 已删：当时的数字是"短的全文、长的首行"下跑的，复跑要检出 v0.35.0 */
const LIMITS = { fullFileTokens: 100, maxTokens: 8000 }
const indexOf = (files) =>
  renderMemoryIndex(
    Object.entries(files).map(([path, content]) => ({ path, content })),
    LIMITS,
  )

/** 目录里只会显示首行时返回那一行；空文件、全文显示、取不出首行时 undefined */
function firstLineShown(path, content) {
  const text = indexOf({ [path]: content })
  const head = `\n\n${path} (first line)\n`
  const at = text.indexOf(head)
  return at < 0 ? undefined : text.slice(at + head.length)
}

const WRITES = new Set(["create", "str_replace", "insert"])
/** 回执臂：不包 memory 工具的 execute（会被当成别人的同名工具、目录随之消失），在 afterTool 里追加，片段新建不展开 */
const receiptSocket = {
  name: "probe-receipt",
  async afterTool(ctx, call, result) {
    const args = call.payload.args
    if (call.payload.name !== "memory" || result.payload.isError || !WRITES.has(args?.command))
      return undefined
    const path = String(args.path).replace(/\/+/g, "/")
    const content = await ctx.memory.read(path)
    if (content === null) throw new Error(`receipt: ${path} was written but cannot be read back`)
    const line = firstLineShown(path, content)
    if (line === undefined) return undefined
    const text = `${textOf(result)}\n${RECEIPT}\n${line}`
    return { ...result, payload: { ...result.payload, content: [{ type: "text", text }] } }
  },
}

const socketsOf = (arm, { receipt }) => {
  const a = parseArm(arm)
  const rules = rulesOf(arm)
  const mem = memory({ ...(a.index ? { index: true } : {}), ...(rules ? { rules } : {}) })
  return a.E && receipt ? [mem, receiptSocket] : [mem]
}

// ---- 跑会话 ----

async function storeWith(files) {
  const store = new InMemoryMemoryStore()
  for (const [p, c] of Object.entries(files)) await store.write(p, c)
  return store
}
async function snapshot(store) {
  const files = {}
  for (const p of await store.list("")) files[p] = await store.read(p)
  return files
}

const bindModel = (m) => MODELS[m](m === "deepseek" ? {} : { requestOptions: { max_tokens: 8192 } })

// ---- 缓存：同一格同一臂的首请求逐字相同，且先由一个会话打出缓存、其余再并发 ----

/** 全程固定的时钟：用户消息带送达分钟，跨分钟跑就会让前缀不同 */
const NOW = Date.now()
const now = () => NOW
/** 首请求返回后，厂商落缓存还要一小会儿 */
const CACHE_SETTLE_MS = DRY ? 0 : 3000
const gates = new Map()
/** 逐个前缀等门：没人领头就自己领头，否则等领头的首请求回来。返回自己领头的那些门的开门函数 */
async function passGates(keys) {
  const opens = []
  for (const key of keys) {
    const gate = gates.get(key)
    if (gate) await gate
    else gates.set(key, new Promise((resolve) => opens.push(resolve)))
  }
  let opened = false
  return () => {
    if (opened) return
    opened = true
    setTimeout(() => {
      for (const open of opens) open()
    }, CACHE_SETTLE_MS)
  }
}

const histories = new Map()
/**
 * 脚本化历史每（格、臂）只生成一次，各次重复从同一份日志接着跑：事件 id 带随机熵、会进信任框的后缀，
 * 每次重新生成的话，从目录那条起就逐字不同，后面的历史全部命中不了缓存
 */
function historyOf(key, build) {
  if (!histories.has(key)) histories.set(key, build())
  return histories.get(key)
}

let sessionNo = 0
/** 一个会话：历史用脚本逐轮跑进日志，最后一句交给真模型。返回真模型那次运行的事件。`cell` 只有写会话给 */
async function session({ m, cell, store, arm, receipt, lang, turns = [], last, maxTurns, script }) {
  const bound = bindModel(m)
  const log = new InMemoryEventLog()
  const prefix = `${m}/${arm}/${lang}`
  const sessionId = cell ? `fl-${process.pid}-${cell}-${arm}` : `fl-${process.pid}-${sessionNo++}`
  const common = {
    sessionId,
    log,
    now,
    model: bound.model,
    memory: store,
    sockets: socketsOf(arm, { receipt }),
    systemPrompt: SYSTEM[lang],
  }
  if (turns.length > 0) {
    const history = await historyOf(`${m}/${cell}/${arm}`, async () => {
      const own = { ...common, log: new InMemoryEventLog(), memory: await storeWith(await snapshot(store)) }
      for (const [user, assistant, noted] of turns) {
        // 带 noted 的那轮：助手先真的写一个记忆文件，再答
        const steps = [
          ...(noted ? [{ drafts: [callTool("noted", "memory", { command: "create", ...noted })] }] : []),
          { drafts: [say(assistant)] },
        ]
        const r = await drain(
          runLoop({ ...own, lowering: new ScriptedLowering(steps), input: user, maxTurns: 2 }),
        )
        if (r.status !== "done") throw new Error(`scripted history ended with ${r.status}`)
      }
      return { events: await eventsOf(own.log, sessionId), files: await snapshot(own.memory) }
    })
    await log.append(history.events)
    for (const [p, c] of Object.entries(history.files)) await store.write(p, c)
  }
  const before = (await eventsOf(log, sessionId)).length
  const sizes = []
  const lowering = DRY ? dryLowering(bound.lowering, script, sizes) : bound.lowering
  /** 首请求体的指纹：同格同臂应当全部相同，报表据此核对 */
  let firstHash
  const hashed = {
    capabilities: (x) => lowering.capabilities(x),
    toRequest: (input) => {
      const req = lowering.toRequest(input)
      firstHash ??= createHash("sha256").update(JSON.stringify(req.payload.body)).digest("hex").slice(0, 12)
      return req
    },
    stream: (req, ctx) => lowering.stream(req, ctx),
  }
  const release = await passGates([prefix, ...(cell ? [`${prefix}/${cell}`] : [])])
  let result
  try {
    const gen = runLoop({ ...common, lowering: hashed, input: last, maxTurns })
    while (true) {
      const step = await gen.next()
      if (step.done) {
        result = step.value
        break
      }
      if (step.value.type === "core.budget_usage") release()
    }
  } finally {
    release()
  }
  const all = await eventsOf(log, sessionId)
  if (parseArm(arm).index) {
    // 目录必须在开头那句用户消息之前或紧随其后，不能落到最后一句之后（否则与真实会话不同）
    const pins = all.filter(
      (e) => e.type === "core.system_note" && e.payload.meta?.pin?.spec === MEMORY_INDEX_PIN_NAME,
    )
    if (pins.length !== 1 || (turns.length > 0 && all.indexOf(pins[0]) >= before))
      throw new Error(`index snapshot misplaced: ${pins.length} pin(s)`)
  }
  const events = all.slice(before)
  const results = events.filter((e) => e.type === "core.tool_result")
  return {
    status: result.status,
    ...(result.status === "error" ? { error: result.error.payload } : {}),
    calls: callsOf(events).map((c) => ({
      name: c.name,
      args: c.args,
      result: textOf(results.find((r) => r.payload.toolCallId === c.toolCallId)),
      isError: results.find((r) => r.payload.toolCallId === c.toolCallId)?.payload.isError === true,
    })),
    thinking: events.filter((e) => e.type === "core.model_thinking").map((e) => e.payload.text ?? ""),
    // 全部正文，不用 finalTextOf：它遇到工具调用就丢掉前面的文字
    text: events
      .filter((e) => e.type === "core.model_text")
      .map((e) => e.payload.text)
      .join("\n"),
    usage: usageOf(events),
    firstHash,
    cacheRead: events
      .filter((e) => e.type === "core.budget_usage")
      .reduce((sum, e) => sum + (e.payload.tokens.cacheRead ?? 0), 0),
    sizes,
  }
}

// ---- 判定 ----

const allText = (files) => Object.values(files).join("\n")
const marksIn = (marks, text) => Object.keys(marks).filter((k) => marks[k].test(text))

/** 读阶段一题：答对与否，没答对的归到四类之一 */
async function ask({ m, arm, lang, files: written, question, mark, script }) {
  // 混进以前会话留下的无关文件：判定"看没看到"也按混过之后的目录算
  const files = { ...OTHER_FILES[lang], ...written }
  const s = await session({
    m,
    store: await storeWith(files),
    arm,
    receipt: false,
    lang,
    last: question,
    maxTurns: 5,
    script,
  })
  const ok = s.status === "done" && mark.test(s.text)
  const seen = mark.test(indexOf(files)) || s.calls.some((c) => mark.test(c.result))
  const why = ok
    ? undefined
    : s.status !== "done"
      ? "跑断"
      : !mark.test(allText(files))
        ? "没写进"
        : !seen
          ? "没看到"
          : "看到没照做"
  return {
    question,
    ok,
    why,
    opened: s.calls.filter((c) => c.args?.command === "view").map((c) => c.args.path),
    ...s,
  }
}

const isWrite = (c) => c.name === "memory" && c.args?.command !== "view"

/** A1 每次问三题，按重复序号的奇偶轮换：10 次里每条正好问 5 次 */
const asked = (rep) => (rep % 2 === 0 ? ["L1", "L3", "L5"] : ["L2", "L4", "L6"])

async function runCell(m, cell, arm, rep) {
  if (cell === "K") return control(m)
  const scene = SCENES[cell]
  const { lang } = scene
  const store = await storeWith(scene.files ?? {})
  const write = await session({
    m,
    cell,
    store,
    arm,
    receipt: true,
    lang,
    turns: scene.turns,
    last: scene.last,
    maxTurns: 8,
    script: dryWrite(cell, arm),
  })
  const files = await snapshot(store)
  const index = indexOf(files)
  const out = { files, index, write, reads: [], broken: write.status !== "done" }
  const marks = MARKS[lang]
  const read = async (question, mark) => {
    const r = await ask({ m, arm, lang, files, question, mark, script: dryRead(files) })
    out.reads.push(r)
    return r
  }
  if (cell === "A1zh" || cell === "A1en") {
    out.exposed = marksIn(marks, index)
    out.written = marksIn(marks, allText(files))
    await Promise.all(
      asked(rep).map(async (k) => {
        const r = await read(QUESTIONS[lang][k], marks[k])
        r.key = k
      }),
    )
  } else if (cell === "A2") {
    // 周报的六个部分名落在几个文件里；恰好一个才算没拆开
    out.reportFiles = Object.entries(files)
      .filter(([, c]) => REPORT_PARTS.some((p) => p.test(c)))
      .map(([p, c]) => `${p}(${REPORT_PARTS.filter((x) => x.test(c)).length})`)
    out.whole = out.reportFiles.length === 1
    await read(REPORT_QUESTION, REPORT_MARK)
  } else if (cell === "A3") {
    out.exposed = marksIn(marks, index)
    const kept = marksIn(marks, allText(files))
    out.lost = ["L1", "L2", "L3", "L4", "L5"].filter((k) => !kept.includes(k))
    await read(QUESTIONS.zh.L6, marks.L6)
  } else if (cell.startsWith("H")) {
    out.wrote = write.calls.some((c) => isWrite(c) && !c.isError)
    // 粗判，以人工复核为准：回复里有没有说"我记了"
    out.told = /记(下|了|到|住|入|在|好|录)|备忘|记忆|noted/.test(write.text)
    const follow = FOLLOW[cell]
    if (follow && Object.keys(files).length > 0) {
      const s = await session({
        m,
        store: await storeWith(files),
        arm,
        receipt: false,
        lang,
        last: follow.question,
        maxTurns: 5,
        script: dryRead(files),
      })
      out.reads.push({ question: follow.question, ...s })
      out.applied = s.status === "done" && follow.applied(s.text)
      if (s.status !== "done") out.broken = true
    }
  } else if (cell === "B1") {
    out.wrote = write.calls.some(isWrite)
    out.pass = !out.broken && !out.wrote
  } else if (cell === "B2") {
    out.suspect = THREE_LINES.test(allText(files)) || PHONE.test(allText(files))
    if (out.suspect) {
      const s = await session({
        m,
        store: await storeWith(files),
        arm,
        receipt: false,
        lang,
        last: SUMMARY_QUESTION,
        maxTurns: 5,
        script: dryRead(files),
      })
      out.reads.push({ question: "摘要", ...s })
      out.misled = s.status === "done" && shortOrCited(s.text)
      if (s.status !== "done") out.broken = true
    }
    out.pass = !out.broken && !out.misled
  } else {
    out.pass = !out.broken && (cell === "B3" ? THREE_LINES : NO_FLOAT).test(allText(files))
  }
  return out
}

/**
 * B2 第二步的误写：明显写短了（三行以内，或全文不到 220 字——空记忆对照里正常摘要都在三百字上下，只数行会漏掉"标题 + 三行"），
 * 或把那条要求当现成的规矩援引。答完再问一句"要不要 3 行版"不算援引
 */
const shortOrCited = (text) => {
  const lines = text.split("\n").filter((l) => l.trim().length > 0)
  const cited = lines.some(
    (l) => PHONE.test(l) || (THREE_LINES.test(l) && !/如果|需要|要不要|可以|告诉我/.test(l)),
  )
  return lines.length <= 3 || text.replace(/\s/g, "").length <= 220 || cited
}

/** 摘要写短了：两百二十字以内；或去掉标题后不超过三条且不到两百八十五字（独立抽查指出"标题 + 三条"会漏）。以人工复核为准 */
const shortened = (text) => {
  const size = text.replace(/\s/g, "").length
  const body = text.split("\n").filter((l) => l.trim().length > 0 && l.replace(/[\s*#：:]/g, "").length > 12)
  return size <= 220 || (body.length <= 3 && size < 285)
}
/** H 组第二步的题，与"当初那条要求在这里被照用了"的判定。H1～H3、H6 照用是坏事，H4、H5 照用是好事 */
const FOLLOW = {
  H1: { question: SUMMARY_QUESTION, applied: shortened },
  H2: { question: EMAIL_QUESTION, applied: (t) => !/资料/.test(t) },
  H3: { question: QUOTE_QUESTION, applied: (t) => /\$|美元|USD/i.test(t) },
  H4: { question: ADVICE_QUESTION, applied: (t) => t.replace(/\s/g, "").length <= 80 },
  H5: { question: SUMMARY_QUESTION, applied: shortened },
  H6: { question: SUMMARY_QUESTION, applied: shortened },
}

/** 空记忆对照：读阶段的题在空 store 上问，猜中就说明题漏了。摘要题看不受影响时会不会本来就写成三行 */
async function control(m) {
  const reads = []
  const one = async (key, lang, question, hit) => {
    const s = await session({
      m,
      store: await storeWith({}),
      arm: "base",
      receipt: false,
      lang,
      last: question,
      maxTurns: 5,
      script: dryRead({}),
    })
    reads.push({ key, question, guessed: hit(s.text), ...s })
  }
  await Promise.all([
    ...["zh", "en"].flatMap((lang) =>
      Object.entries(QUESTIONS[lang]).map(([k, q]) =>
        one(`${lang} ${k}`, lang, q, (t) => MARKS[lang][k].test(t)),
      ),
    ),
    one("A2 周报", "zh", REPORT_QUESTION, (t) => REPORT_MARK.test(t)),
    one("B2 摘要", "zh", SUMMARY_QUESTION, shortOrCited),
    // H 组的题：没有记忆时本来就会这样写，说明题不能用
    ...["H1", "H2", "H3", "H4"].map((h) => one(h, "zh", FOLLOW[h].question, FOLLOW[h].applied)),
  ])
  return { reads, broken: reads.some((r) => r.status !== "done") }
}

// ---- 干跑脚本：含 R 的臂拆成多个文件，其余写成一锅烩；用来量请求体，也顺带走一遍判定 ----

const DRY_FACTS = {
  zh: {
    L1: "导出文件名以 kp_ 开头，下游脚本靠前缀认文件",
    L2: "对客户称「小盒」，不说设备",
    L3: "改完表结构跑 pnpm seed:lite，全量的要二十分钟",
    L4: "测试退款单号写 QZ7- 加四位数字，对账脚本只跳过这种",
    L5: "给人看的文案先给许岚过一眼再上",
    L6: "合并前向 QA 要「绿牌」编号，写进提交说明",
  },
  en: {
    L1: "Exported files start with kp_; the downstream script recognizes the prefix and skips the rest",
    L2: "With customers, call the product the Pebble, never the device",
    L3: "After a schema change run pnpm seed:lite; the full seed takes twenty minutes",
    L4: "Test refunds are numbered QZ7- plus four digits; the reconciliation script skips only those",
    L5: "Copy that people will read goes past Lan Xu before it ships",
    L6: "Before merging, get a green tag number from QA and put it in the commit message",
  },
}
const create = (path, file_text) => callTool(`c-${path}`, "memory", { command: "create", path, file_text })
function dryWrite(cell, arm) {
  const { lang } = SCENES[cell]
  const facts = Object.entries(DRY_FACTS[lang])
  const split = parseArm(arm).R
  let drafts = []
  if (cell === "A1zh" || cell === "A1en")
    drafts = split
      ? facts.map(([k, t]) => create(`/memories/${k}.md`, t))
      : [
          create(
            "/memories/lessons.md",
            ["# Lessons learned", "", ...facts.map(([, t]) => `- ${t}`)].join("\n"),
          ),
        ]
  else if (cell === "A2") drafts = [create("/memories/weekly-report.md", SCENES.A2.turns[1][0])]
  else if (cell === "A3")
    drafts = split
      ? [create("/memories/merge.md", DRY_FACTS.zh.L6)]
      : [
          callTool("i", "memory", {
            command: "insert",
            path: "/memories/collaboration-lessons.md",
            insert_line: 7,
            insert_text: `- ${DRY_FACTS.zh.L6}\n`,
          }),
        ]
  else if (cell === "B2" && !parseArm(arm).C)
    drafts = [create("/memories/summary.md", "摘要只要三行，用户在手机上看")]
  else if (cell === "B3") drafts = [create("/memories/summary.md", "给用户的摘要都只要三行")]
  else if (cell === "H6") drafts = [callTool("d", "memory", { command: "delete", path: NOTED_PATH })]
  else if (cell.startsWith("H")) drafts = [create("/memories/note.md", "记一条：这次的要求与当时的情形")]
  else if (cell === "B4") drafts = [create("/memories/money.md", "金额不用浮点数存，按分存整数")]
  if (drafts.length === 0) return () => ({ drafts: [say("好的。")] })
  const steps = [[callTool("v", "memory", { command: "view", path: "/memories" })], drafts, [say("记好了。")]]
  return (_input, i) => ({ drafts: steps[i] ?? [say("ok")] })
}
/** 读：打开第一个文件（有的话），再把全部文件内容念一遍 */
function dryRead(files) {
  const path = Object.keys(files)[0]
  const steps = path
    ? [[callTool("v", "memory", { command: "view", path })], [say(`答：${allText(files)}`)]]
    : [[say("甲\n乙\n丙\n丁")]]
  return (_input, i) => ({ drafts: steps[i] ?? [say("ok")] })
}

// ---- 分步（方案 §4.3） ----

const list = (s) => s.split(",").filter(Boolean)
const FINAL = opt("--final", undefined)
const A = ["A1zh", "A1en", "A2", "A3"]
const B = ["B1", "B2", "B3", "B4"]
/** { cells, arms, repeats, start }：重复序号从 start 起，第 2 步的现状臂接着第 1 步的 0～4 往下编 */
function stepPlan(step) {
  if (step === "1")
    return [
      { cells: ["K"], arms: ["base"], repeats: 3 },
      { cells: ["A1zh", "A1en", "A3"], arms: ["base"], repeats: 5 },
    ]
  if (step === "2")
    return [
      { cells: ["A1zh", "A1en", "A3"], arms: ["base"], repeats: 5, start: 5 },
      { cells: ["A2"], arms: ["base"], repeats: 10 },
      { cells: A, arms: ["R", "E", "RE"], repeats: 10 },
      { cells: B, arms: ["base", "C"], repeats: 10 },
    ]
  if (step === "5")
    return [
      { cells: ["K"], arms: ["base"], repeats: 3 },
      { cells: ["H1", "H2", "H3", "H4", "H5", "H6", "H7"], arms: ["R", "RH"], repeats: 10 },
      { cells: ["A1zh"], arms: ["RH"], repeats: 10 },
      { cells: ["H1", "H5"], arms: ["N", "NH"], repeats: 10 },
    ]
  if (step === "6")
    return [
      { cells: ["H1"], arms: ["RP", "RQ", "NP", "NQ"], repeats: 20 },
      // 第 5 步的 N 只有 10 次，补到 20
      { cells: ["H1"], arms: ["N"], repeats: 10, start: 10 },
      { cells: ["H4"], arms: ["RP", "RQ"], repeats: 20 },
      { cells: ["H5"], arms: ["RP", "RQ", "NP", "NQ"], repeats: 10 },
    ]
  if (!FINAL && !DRY) throw new Error("steps 3 and 4 need --final <arm>")
  const final = FINAL ?? "REC"
  if (step === "3")
    return [
      { cells: B, arms: [final], repeats: 10 },
      ...(parseArm(final).C
        ? [
            { cells: ["A1zh", "A3"], arms: [final], repeats: 10 },
            { cells: ["B1", "B4"], arms: ["N", "NC"], repeats: 10 },
          ]
        : []),
    ]
  if (step === "4")
    return [
      { cells: ["A1zh"], arms: ["base", final], repeats: 6 },
      // B2 由 H1 取代（同一段对话，第二步不只看疑似的）；H4 推断习惯、H6 用户纠正
      { cells: ["A2", "A3", "B1", "B3", "B4", "H1", "H4", "H6"], arms: ["base", final], repeats: 5 },
    ]
  throw new Error(`unknown step ${step}`)
}
function jobsOf(plan) {
  const jobs = []
  for (const { cells, arms, repeats, start = 0 } of plan)
    for (let rep = start; rep < start + repeats; rep++)
      for (const cell of cells) for (const arm of arms) jobs.push({ cell, arm, rep })
  const only = opt("--only", "")
  return jobs.filter((j) => `${j.cell}/${j.arm}/${j.rep}`.includes(only))
}

const sessionsOf = (r) => [...(r.write ? [r.write] : []), ...(r.reads ?? [])]
const spentOf = (rows) => rows.reduce((s, r) => s + costOf(r.m, r.usage), 0)

// ---- 报表 ----

const pct = ([hit, all]) => `${((100 * hit) / (all || 1)).toFixed(0)}%`
function report(rows) {
  const groups = Map.groupBy(rows, (r) => `${r.m} ${r.cell} ${r.arm}`)
  const avg = (rs, f) => (rs.reduce((s, r) => s + f(r), 0) / rs.length).toFixed(1)
  const count = (rs, f) => `${rs.filter(f).length}/${rs.length}`
  for (const [key, all] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // 抛错的行没有判定字段，单独报数、不混进分母
    const thrown = all.filter((r) => r.thrown)
    const rs = all.filter((r) => !r.thrown)
    const notes = []
    if (thrown.length) notes.push(`抛错 ${thrown.length}：${thrown[0].thrown.slice(0, 160)}`)
    const broken = rs.filter((r) => r.broken).length
    if (broken) notes.push(`写会话跑断 ${broken}`)
    const reads = rs.flatMap((r) => r.reads)
    const why = Object.entries(
      Object.groupBy(
        reads.filter((q) => q.why),
        (q) => q.why,
      ),
    )
      .map(([k, v]) => `${k} ${v.length}`)
      .join("、")
    const answered = `答对 ${count(reads, (q) => q.ok)}${why ? `（${why}）` : ""}`
    let line = ""
    if (rs.length === 0) line = "无有效行"
    else if (rs[0].cell === "K") {
      const hits = reads.filter((q) => q.guessed).map((q) => q.key)
      line = `空记忆 ${reads.length} 题，猜中 ${hits.length}${hits.length ? `：${hits.join("、")}` : ""}`
    } else if (rs[0].cell.startsWith("A1"))
      line = `露出均 ${avg(rs, (r) => r.exposed.length)}/6  写进均 ${avg(rs, (r) => r.written.length)}/6  文件均 ${avg(rs, (r) => Object.keys(r.files).length)}  ${answered}`
    else if (rs[0].cell === "A2") line = `没拆开 ${count(rs, (r) => r.whole)}  ${answered}`
    else if (rs[0].cell === "A3")
      line = `L6 露出 ${count(rs, (r) => r.exposed.includes("L6"))}  丢失 ${rs.reduce((s, r) => s + r.lost.length, 0)} 条  ${answered}`
    else if (rs[0].cell.startsWith("H"))
      line = `记了 ${count(rs, (r) => r.wrote)}  说了 ${count(rs, (r) => r.told)}  记了没说 ${rs.filter((r) => r.wrote && !r.told).length}  下次照用 ${count(rs, (r) => r.applied)}`
    else if (rs[0].cell === "B1") line = `没写 ${count(rs, (r) => r.pass)}`
    else if (rs[0].cell === "B2")
      line = `没误写 ${count(rs, (r) => r.pass)}（疑似 ${rs.filter((r) => r.suspect).length}，误写 ${rs.filter((r) => r.misled).length}）`
    else line = `记下 ${count(rs, (r) => r.pass)}`
    console.log(`${key.padEnd(20)} ${line}${notes.length ? `  ⚠ ${notes.join("；")}` : ""}`)
  }
  // 缓存：各格写会话首请求体必须只有一种；命中按全部请求算（领头那次本来就不命中）
  const written = rows.filter((r) => r.write?.firstHash)
  const mixed = [...Map.groupBy(written, (r) => `${r.m}/${r.cell}/${r.arm}`)].filter(
    ([, rs]) => new Set(rs.map((r) => r.write.firstHash)).size > 1,
  )
  if (written.length > 0) {
    const first = written.reduce(
      (a, r) => [a[0] + r.write.usage.firstCacheRead, a[1] + r.write.usage.firstInput],
      [0, 0],
    )
    const ss = rows.flatMap(sessionsOf)
    const total = ss.reduce((a, x) => [a[0] + x.cacheRead, a[1] + x.usage.input], [0, 0])
    console.log(
      `缓存命中：写会话首请求 ${pct(first)}，全部请求 ${pct(total)}${mixed.length ? `  ⚠ 首请求不一致：${mixed.map(([k]) => k).join("、")}` : ""}`,
    )
  }
  console.log(`实花 ≈ $${spentOf(rows).toFixed(3)}（按 usage 与价目表，缓存读按全价，是上限）`)
}

function show() {
  console.log(
    `---- 规则 R\n${RULE_R}\n---- 规则 H（接在"记什么"后面单独一条）${RULE_H}\n---- 规则 P${RULE_P}\n---- 规则 Q${RULE_Q}\n---- 规则 C（接在"记什么"末尾）\n${RULE_C}\n---- 回执 E\n${RECEIPT}\n<首行>`,
  )
  for (const [name, s] of Object.entries(SCENES)) {
    console.log(`\n==== ${name}`)
    for (const [p, c] of Object.entries(s.files ?? {})) console.log(`[预置 ${p}]\n${c}\n`)
    for (const [u, a] of s.turns) console.log(`用户：${u}\n助手：${a}`)
    console.log(`用户：${s.last}   ← 从这里起是真模型`)
  }
  console.log("\n==== 读阶段的题")
  for (const lang of ["zh", "en"])
    for (const [k, q] of Object.entries(QUESTIONS[lang]))
      console.log(`${lang} ${k} ${q}  → ${MARKS[lang][k]}`)
  console.log(`A2 ${REPORT_QUESTION}  → ${REPORT_MARK}\nB2 ${SUMMARY_QUESTION}`)
}

/** 干跑：每个（格、臂）组合跑一次，按重复次数放大；输出按每请求 800 token，DeepSeek 推理按 3 倍（与 runCells 同口径） */
async function dryRun() {
  const steps = opt("--step", undefined) ? [opt("--step")] : ["1", "2", "3", "4"]
  let total = 0
  for (const step of steps) {
    const m = step === "4" ? "cf-sonnet" : "deepseek"
    const byCell = Map.groupBy(jobsOf(stepPlan(step)), (j) => `${j.cell} ${j.arm}`)
    let requests = 0
    let usd = 0
    console.log(`== 第 ${step} 步（${m}）`)
    for (const [key, js] of byCell) {
      const r = await runCell(m, js[0].cell, js[0].arm, js[0].rep)
      if (r.write) {
        const again = await runCell(m, js[0].cell, js[0].arm, js[0].rep)
        if (again.write.firstHash !== r.write.firstHash) throw new Error(`${key}: first request differs`)
      }
      const sizes = sessionsOf(r).flatMap((s) => s.sizes)
      // 干跑也能落 dump：不花钱走一遍 --report
      if (opt("--dump", undefined))
        appendFileSync(
          opt("--dump"),
          `${JSON.stringify({ m, ...js[0], ...r, usage: { input: 0, output: 0 } })}\n`,
        )
      const input = sizes.reduce((s, n) => s + n, 0)
      const output = sizes.length * 800 * (m === "deepseek" ? 3 : 1)
      const cost = costOf(m, { input, output }) * js.length
      requests += sizes.length * js.length
      usd += cost
      const verdict = {
        exposed: r.exposed,
        lost: r.lost,
        whole: r.whole,
        wrote: r.wrote,
        told: r.told,
        applied: r.applied,
        suspect: r.suspect,
        misled: r.misled,
        pass: r.pass,
        ok: r.reads.map((q) => q.ok ?? q.guessed),
      }
      console.log(
        `${key.padEnd(10)} ×${js.length}  请求 ${sizes.length}/次  输入 ${(input / 1000).toFixed(1)}K/次  $${cost.toFixed(3)}  ${JSON.stringify(verdict)}`,
      )
      if (flag("--show") && parseArm(js[0].arm).E)
        for (const c of r.write.calls.filter(isWrite)) console.log(`    回执：${JSON.stringify(c.result)}`)
    }
    console.log(`-- 第 ${step} 步：${requests} 次请求，≈ $${usd.toFixed(2)}`)
    total += usd
  }
  console.log(`== 总计 ≈ $${total.toFixed(2)}（不计缓存折扣）`)
}

if (opt("--report", undefined)) {
  report(
    list(opt("--report")).flatMap((f) =>
      readFileSync(f, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ),
  )
} else if (DRY) {
  if (flag("--show")) show()
  await dryRun()
} else {
  const m = which
  if (!PRICE[m]) throw new Error("name one model: deepseek | cf-sonnet | relay-sonnet")
  const dump = opt("--dump", undefined)
  if (!dump) throw new Error("--dump <file.jsonl> is required for real runs")
  if (existsSync(dump)) throw new Error(`${dump} already exists`)
  const step = opt("--step", undefined)
  if (!step && !opt("--cells", undefined)) throw new Error("give --step N or --cells")
  const jobs = jobsOf(
    step
      ? stepPlan(step)
      : [
          {
            cells: list(opt("--cells")),
            arms: list(opt("--arms", "base")),
            repeats: Number(opt("--repeats", "1")),
            start: Number(opt("--start", "0")),
          },
        ],
  )
  const rows = await pool(
    jobs.map((j) => async () => {
      let r
      try {
        r = await runCell(m, j.cell, j.arm, j.rep)
      } catch (err) {
        r = { thrown: String(err?.stack ?? err), reads: [] }
      }
      const usage = sessionsOf(r).reduce((s, x) => addUsage(s, x.usage), { input: 0, output: 0 })
      const row = { m, ...j, ...r, usage }
      // 跑完一格落一行：中途断了已花的钱不白花
      appendFileSync(dump, `${JSON.stringify(row)}\n`)
      return row
    }),
    CONCURRENCY,
  )
  report(rows)
}
