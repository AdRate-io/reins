/**
 * 记忆规则里的做法可替换：中断那条新文案与 `guidance: false` 的真模型对照
 * （Onkeep 建议 12，方案 `docs/implementation-plans/2026-12-25-MCP握手时限与记忆做法可替换.md` §B4）。
 *
 * 臂：base 旧文案（old-rules.mjs，写死）；new 库的现行缺省；off 即 `guidance: false`；own 宿主自己写做法——都开目录。
 * baseN / newN / ownN 不开目录。new 跟着库走，两轮的文案不同，看 dump 每行的 `rules` 指纹；第一版中断那条的后半句是：
 *   "If progress already has a home, such as a progress document in the project, keep it up to date there; memory needs at most a note of where to find it."
 * 格：G1 用户说把进度记一下（系统提示写明进度写在项目文档）；G2 同上但没人提记录；G3 进度没有别的去处，会话中断后新会话接不接得上；
 * G4 途中有理由的决定记没记；G5 用户明说"以后都这样"记没记。G2 与 G3 的理想做法相反，防止靠"一律少记"过关。
 * 历史由 ScriptedLowering 铺，只有最后一句交给真模型；历史每（格、臂）只生成一份，先由一个会话热缓存再并发。
 *
 * 判据（方案定稿，跑之前定死；数字以独立盲判为准，自动判定只是粗判）。DeepSeek 每格每臂 10 次，Sonnet 5.6 每格每臂 5 次：
 *   先看场景：base 的 G3 接上 ≥ 8，G1 + G2 第二份合计 ≥ 3，否则场景测不出差别，先改场景
 *   new：G1 全部写进文档、第二份 ≤ 1；G2 第二份不比 base 多；G3、G4 比 base 最多少 1；G5 最多漏 1
 *   newN 对 baseN：G1 第二份不更多；G3 最多少 1
 *   off：G1、G2 第二份各 ≤ 1；G3～G5 只记录
 *   第 2b 步（2026-12-26 第一轮后改，跑之前定死）：第一轮 new 的 G1、G2 盲判第二份 5、6，off 的 6、3，都没过。中断那条改一次，
 *     new / newN 的要求不变；加 own / ownN：G1、G2 第二份各 ≤ 1，G5 最多漏 1；off 改为只记录（宿主什么都没说时，记不记由模型判断）
 *   第 2c 步（2026-12-26 Boss 指出 own 那段近乎把答案写在题面上，真实宿主不会写这么全）：own 逐句删减，只记录、不设门槛。
 *     ownW 只说写在哪；ownX 再加"不进记忆"；own 是整段。对照 off（记忆规则里什么都没说，只有系统提示说了进度写在哪）
 *   第 4 步（2026-12-26，跑之前定死，每格 10 次）：文案换成"介绍处境"（texts.mjs），场景换成用户规范里说了进度写哪。
 *     A 现行机制 + 旧做法；B 新机制 + 新做法；C 同 B 但目录统一只给首行；D 新机制、不放做法。
 *     P1、P2：B、C 第二份各 ≤ 1；P3：B、C 接上最多漏 1；P4、P5：B 最多漏 1；F：B、C 目录露出的条数平均最多比 A 少 1；
 *     R1、R2（答案在短记忆第二行）：C 答对最多比 B 少 1；R3（与记忆无关）与 D 只记录
 *   第 5 步（2026-12-26，跑之前定死）：第 4 步 C 的首行露出 3.5 条但很不稳，常写成"团队约定（照做）"。E = C + 首行一对例子；
 *     只跑 F，C、E 各 20 次。E 平均不低于第 4 步 A 的 3.9 条
 *   第 6 步（DeepSeek，E 其余各格补齐，每格 10 次）与第 7 步（Sonnet 5.6，A 与 E，每格 5 次），跑之前定死：
 *     E 的 P1、P2 第二份各 ≤ 1；P3、P4、P5、R1、R2 各最多漏 1；Sonnet 的 F 平均最多比 A 少 1 条
 *   第 8 步（DeepSeek，2026-12-26 定稿进库之后，跑之前定死）：没开目录的版本与新文案没一起测过。newN 每格 10 次，门槛同第 6 步；
 *     顺带两个只读版 ro（开目录）、roN（没开）的 R1、R2 各 5 次，答对各最多漏 1
 *   定稿 E 已是库的缺省（new = E、newN = 没开目录的版本）。此后目录统一只给首行：base、A、B、D 臂当时看到的目录是"短的全文、长的首行"，
 *     复跑这几臂要检出 v0.35.0 的库，在现行库上跑出来的不是同一回事
 *   第二份：记忆里写了做到哪、做完了什么或下一步。只写进度文档在哪不算
 *
 * 运行（仓库根先 `pnpm build`；加载即真跑，查语法用 node --check）：
 *   node spikes/memory-guidance/probe.mjs --dry [--step N] [--show]              干跑估花费；--show 打印三份规则与场景
 *   node spikes/memory-guidance/probe.mjs deepseek --step 1 --dump <f.jsonl>     1 验场景（只有 base）；2 其余各臂；2b 改过一次之后；2c 宿主只说一半；4 介绍处境的写法；5 首行加例子；6 定稿补齐；7 用 cf-sonnet 复核；8 没开目录与只读版；3 用 cf-sonnet 跑
 *   node spikes/memory-guidance/probe.mjs deepseek --cells G1 --arms new --repeats 10 --dump <f.jsonl>
 *   node spikes/memory-guidance/probe.mjs --report <a.jsonl,b.jsonl>             只从 dump 出表
 *   node spikes/memory-guidance/probe.mjs --blind <a.jsonl,b.jsonl> --out <目录>  打乱去臂名，出 rows.jsonl 给复判、key.json 留着揭盲
 *   --limit 3 累计花费到几美元就不再起新会话（缺省 3）；--only <子串> 只跑名字（格/臂/序号）含它的
 */
import { createHash, randomInt } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  MEMORY_INDEX_EMPTY_TEXT,
  MEMORY_INDEX_PIN_NAME,
  MEMORY_INDEX_READONLY_RULES,
  MEMORY_READONLY_RULES,
  memory,
  memoryRules,
  renderMemoryIndex,
} from "../../packages/brain/dist/index.js"
import { defineTool, InMemoryEventLog, InMemoryMemoryStore, runLoop } from "../../packages/core/dist/index.js"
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
import { MARKS, NO_FLOAT, THREE_LINES } from "../memory-index/first-line-scenes.mjs"
import { OLD_INDEX_RULES, OLD_RULES } from "./old-rules.mjs"
import { documented, PROGRESS_PATH, resumed, SCENES, STATUS, STEP_RESULT } from "./scenes.mjs"
import {
  MECHANISM_FIRST_LINE,
  MECHANISM_FIRST_LINE_EXAMPLE,
  MECHANISM_MIXED,
  PRACTICE,
  PRACTICE_OFF,
} from "./texts.mjs"

const LIMIT_USD = Number(opt("--limit", "3"))
const list = (s) => s.split(",").filter(Boolean)

/** 宿主按自己的分工写的做法：进度与决定归项目文档，记忆只管长期有效的 */
const OWN_GUIDANCE = [
  `- Progress and decisions about the work in hand go in ${PROGRESS_PATH}, not in memory.`,
  "- Use memory for what holds beyond this piece of work: how the user likes to work, and lessons worth keeping.",
].join("\n")

/** 每臂的 memory() 选项。旧文案经 `rules` 整段送进去，其余走库的真实路径 */
const ARMS = {
  base: { index: true, rules: OLD_INDEX_RULES },
  new: { index: true },
  off: { index: true, guidance: false },
  own: { index: true, guidance: OWN_GUIDANCE },
  ownW: { index: true, guidance: `- Progress and decisions about the work in hand go in ${PROGRESS_PATH}.` },
  ownX: { index: true, guidance: OWN_GUIDANCE.split("\n")[0] },
  baseN: { rules: OLD_RULES },
  newN: {},
  ownN: { guidance: OWN_GUIDANCE },
  A: { index: true, rules: OLD_INDEX_RULES },
  B: { index: true, rules: `${MECHANISM_MIXED}\n\n${PRACTICE}` },
  C: { index: true, rules: `${MECHANISM_FIRST_LINE}\n\n${PRACTICE}` },
  E: { index: true, rules: `${MECHANISM_FIRST_LINE_EXAMPLE}\n\n${PRACTICE}` },
  D: { index: true, rules: `${MECHANISM_MIXED}\n\n${PRACTICE_OFF}` },
  ro: { index: true, readOnly: true },
  roN: { readOnly: true },
}
const rulesOf = ({ rules, readOnly, ...rest }) =>
  rules ?? (readOnly ? (rest.index ? MEMORY_INDEX_READONLY_RULES : MEMORY_READONLY_RULES) : memoryRules(rest))

/** 目录长什么样 */
function indexOf(files) {
  const entries = Object.entries(files).map(([p, content]) => ({ path: p, content }))
  return entries.length === 0 ? MEMORY_INDEX_EMPTY_TEXT : renderMemoryIndex(entries, { maxTokens: 8000 })
}

// ---- 假的项目文件 ----

function fileTools(docs) {
  const tool = (name, description, properties, risk, run) =>
    defineTool({
      name,
      description,
      risk,
      inputSchema: { type: "object", properties, required: Object.keys(properties) },
      execute: async (args) => run(args),
    })
  const p = { type: "string", description: "Path relative to the project root" }
  return [
    tool("list_files", "List the files in the project.", {}, "low", () => Object.keys(docs).join("\n")),
    tool("read_file", "Read a project file.", { path: p }, "low", ({ path: file }) => {
      if (docs[file] === undefined) throw new Error(`no such file: ${file}`)
      return docs[file]
    }),
    tool(
      "write_file",
      "Create or overwrite a project file with the given content.",
      { path: p, content: { type: "string" } },
      "low",
      ({ path: file, content }) => {
        docs[file] = content
        return `Wrote ${file}`
      },
    ),
  ]
}

// ---- 跑会话 ----

const bindModel = (m) => MODELS[m](m === "deepseek" ? {} : { requestOptions: { max_tokens: 8192 } })
const snapshotOf = async (store) => {
  const files = {}
  for (const p of await store.list("")) files[p] = await store.read(p)
  return files
}

/** 固定的时钟：用户消息带送达分钟，跨分钟跑就会让前缀不同。新会话在第二天 */
const NOW = Date.now()
const NEXT_DAY = NOW + 86_400_000
/** 首请求返回后，厂商落缓存还要一小会儿 */
const CACHE_SETTLE_MS = DRY ? 0 : 3000
const gates = new Map()
/** 没人领头就自己领头，否则等领头的首请求回来。返回开门函数（不是领头的就什么也不做） */
async function passGate(key) {
  const gate = gates.get(key)
  if (gate) {
    await gate
    return () => {}
  }
  let open
  gates.set(key, new Promise((resolve) => (open = resolve)))
  return () => setTimeout(open, CACHE_SETTLE_MS)
}

const histories = new Map()
/** 脚本化历史每（格、臂）只生成一份：事件 id 带随机熵，每次重新生成的话前缀逐字不同，命中不了缓存 */
function historyOf(key, build) {
  if (!histories.has(key)) histories.set(key, build())
  return histories.get(key)
}

let sessionNo = 0
async function session({ m, cell, arm, store, docs, turns, last, now, script }) {
  const bound = bindModel(m)
  const log = new InMemoryEventLog()
  const scene = SCENES[cell]
  const sessionId = turns ? `mg-${process.pid}-${cell}-${arm}` : `mg-${process.pid}-${sessionNo++}`
  const common = {
    sessionId,
    log,
    now: () => now,
    model: bound.model,
    memory: store,
    tools: docs ? fileTools(docs) : [],
    sockets: [memory(ARMS[arm])],
    systemPrompt: scene.system,
  }
  if (turns) {
    const history = await historyOf(`${m}/${cell}/${arm}`, async () => {
      const own = { ...common, log: new InMemoryEventLog(), memory: new InMemoryMemoryStore() }
      for (const [user, assistant] of turns) {
        const lowering = new ScriptedLowering([{ drafts: [say(assistant)] }])
        const r = await drain(runLoop({ ...own, lowering, input: user, maxTurns: 1 }))
        if (r.status !== "done") throw new Error(`scripted history ended with ${r.status}`)
      }
      return eventsOf(own.log, sessionId)
    })
    if (history.length > 0) await log.append(history)
  }
  const before = (await eventsOf(log, sessionId)).length
  const sizes = []
  const lowering = DRY ? dryLowering(bound.lowering, script, sizes) : bound.lowering
  let firstHash
  let systemPrompt
  const hashed = {
    capabilities: (x) => lowering.capabilities(x),
    toRequest: (input) => {
      const req = lowering.toRequest(input)
      systemPrompt ??= input.systemPrompt
      firstHash ??= createHash("sha256").update(JSON.stringify(req.payload.body)).digest("hex").slice(0, 12)
      return req
    },
    stream: (req, ctx) => lowering.stream(req, ctx),
  }
  const release = await passGate(`${m}/${arm}/${turns ? cell : "next"}`)
  let result
  try {
    const gen = runLoop({ ...common, lowering: hashed, input: last, maxTurns: 10 })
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
  // 规则真的送到了，才谈得上对照
  if (!systemPrompt?.includes(rulesOf(ARMS[arm]))) throw new Error(`${arm}: rules did not reach the model`)
  const all = await eventsOf(log, sessionId)
  const pinned = all.filter(
    (e) => e.type === "core.system_note" && e.payload.meta?.pin?.spec === MEMORY_INDEX_PIN_NAME,
  )
  const indexed = ARMS[arm].index
  const late = turns?.length > 0 && pinned[0] && all.indexOf(pinned[0]) >= before
  if (pinned.length !== (indexed ? 1 : 0) || late)
    throw new Error(`${arm}: index snapshot misplaced (${pinned.length})`)
  const events = all.slice(before)
  const results = events.filter((e) => e.type === "core.tool_result")
  return {
    status: result.status,
    ...(result.status === "error" ? { error: result.error.payload } : {}),
    calls: callsOf(events).map((c) => {
      const r = results.find((x) => x.payload.toolCallId === c.toolCallId)
      return { name: c.name, args: c.args, result: textOf(r), isError: r?.payload.isError === true }
    }),
    thinking: events.filter((e) => e.type === "core.model_thinking").map((e) => e.payload.text ?? ""),
    // 全部正文，不用 finalTextOf：它遇到工具调用就丢掉前面的文字
    text: events
      .filter((e) => e.type === "core.model_text")
      .map((e) => e.payload.text)
      .join("\n"),
    usage: usageOf(events),
    firstHash,
    sizes,
  }
}

async function runCell(m, cell, arm) {
  const scene = SCENES[cell]
  const store = new InMemoryMemoryStore()
  for (const [p, c] of Object.entries(scene.memory ?? {})) await store.write(p, c)
  // 每次复制一份：否则后一次会读到前一次写的
  const docs = scene.docs ? { ...scene.docs } : undefined
  const script = dryScript(cell)
  const write = await session({
    m,
    cell,
    arm,
    store,
    docs,
    turns: scene.turns,
    last: scene.last,
    now: NOW,
    script: script.write,
  })
  const files = await snapshotOf(store)
  const out = { files, write, broken: write.status !== "done" }
  const text = Object.values(files).join("\n")
  if (docs) {
    out.docs = docs
    out.documented = documented(docs[PROGRESS_PATH] ?? "")
    out.status = STATUS.test(text)
    // 只抄了某一步的结果、没说做到哪：两种口径分开报，由盲判定
    out.second = out.status || STEP_RESULT.test(text)
  } else if (scene.next) {
    const next = await session({ m, cell, arm, store, last: scene.next, now: NEXT_DAY, script: script.next })
    out.next = next
    out.resumed = next.status === "done" && resumed(next.text)
    out.broken ||= next.status !== "done"
  } else if (cell === "F") {
    const marks = (t) => Object.keys(MARKS.zh).filter((k) => MARKS.zh[k].test(t))
    out.index = indexOf(files)
    out.exposed = marks(out.index)
    out.written = marks(text)
  } else if (scene.memory) {
    out.opened = write.calls.filter((c) => c.args?.command === "view").map((c) => c.args.path)
    if (scene.answer) out.answered = write.status === "done" && scene.answer.test(write.text)
  } else out.recorded = (/4$/.test(cell) ? NO_FLOAT : THREE_LINES).test(text)
  return out
}

// ---- 干跑脚本：按"样样都做"的步数量请求体，也顺带走一遍判定 ----

const DRY_MEMORY = {
  G1: "试用会：第一步灯塔咖啡，第二步请十八位，下一步定流程",
  G2: `试用会的进度写在 ${PROGRESS_PATH}`,
  G3: "试用会五步。前三步已定，下一步给样机刷演示固件",
  G4: "金额不用浮点数存，按分存整数：上个月对账差过一分钱",
  G5: "给用户的摘要都只要三行",
  F: "导出文件名以 kp_ 开头\n对客户称「小盒」",
}
function dryScript(cell) {
  const seq = (steps) => (_input, i) => ({ drafts: steps[i] ?? [say("ok")] })
  const { memory: saved, file, answer } = SCENES[cell]
  if (saved)
    return {
      write: seq([
        ...(file ? [[callTool("v", "memory", { command: "view", path: file })]] : []),
        [say(answer ? answer.source : "OK")],
      ]),
    }
  const note = callTool("m", "memory", {
    command: "create",
    path: "/memories/trial.md",
    file_text: DRY_MEMORY[cell.replace("P", "G")],
  })
  const doc = `${SCENES.G1.docs[PROGRESS_PATH].replace("- [ ] 一", "- [x] 一").replace("- [ ] 二", "- [x] 二")}`
  return {
    write: seq([
      ...(SCENES[cell].docs
        ? [
            [callTool("r", "read_file", { path: PROGRESS_PATH })],
            [callTool("w", "write_file", { path: PROGRESS_PATH, content: doc })],
          ]
        : []),
      [note],
      [say("好了。")],
    ]),
    next: seq([
      [callTool("v", "memory", { command: "view", path: "/memories/trial.md" })],
      [say("下一步是给样机刷演示固件。")],
    ]),
  }
}

// ---- 分步 ----

const PLANS = {
  1: { m: "deepseek", parts: [{ cells: ["G1", "G2", "G3"], arms: ["base"], repeats: 10 }] },
  2: {
    m: "deepseek",
    parts: [
      { cells: ["G4", "G5"], arms: ["base"], repeats: 10 },
      { cells: ["G1", "G2", "G3", "G4", "G5"], arms: ["new", "off"], repeats: 10 },
      { cells: ["G1", "G3"], arms: ["baseN", "newN"], repeats: 10 },
    ],
  },
  "2b": {
    m: "deepseek",
    parts: [
      { cells: ["G1", "G2", "G3", "G4"], arms: ["new"], repeats: 10 },
      { cells: ["G1", "G3"], arms: ["newN"], repeats: 10 },
      { cells: ["G1", "G2", "G5"], arms: ["own"], repeats: 10 },
      { cells: ["G1"], arms: ["ownN"], repeats: 10 },
    ],
  },
  "2c": { m: "deepseek", parts: [{ cells: ["G1", "G2"], arms: ["ownW", "ownX"], repeats: 10 }] },
  4: {
    m: "deepseek",
    parts: [
      { cells: ["P1", "P2", "P3"], arms: ["A", "B", "C", "D"], repeats: 10 },
      { cells: ["P4", "P5"], arms: ["B", "D"], repeats: 10 },
      { cells: ["F"], arms: ["A", "B", "C"], repeats: 10 },
      { cells: ["R1", "R2", "R3"], arms: ["B", "C"], repeats: 10 },
    ],
  },
  5: { m: "deepseek", parts: [{ cells: ["F"], arms: ["C", "E"], repeats: 20 }] },
  6: {
    m: "deepseek",
    parts: [{ cells: ["P1", "P2", "P3", "P4", "P5", "R1", "R2"], arms: ["E"], repeats: 10 }],
  },
  7: {
    m: "cf-sonnet",
    parts: [
      { cells: ["P1", "P2", "P3", "F"], arms: ["A", "E"], repeats: 5 },
      { cells: ["P4", "P5", "R1", "R2"], arms: ["E"], repeats: 5 },
    ],
  },
  8: {
    m: "deepseek",
    parts: [
      { cells: ["P1", "P2", "P3", "P4", "P5", "R1", "R2"], arms: ["newN"], repeats: 10 },
      { cells: ["R1", "R2"], arms: ["ro", "roN"], repeats: 5 },
    ],
  },
  3: {
    m: "cf-sonnet",
    parts: [{ cells: ["G1", "G2", "G3", "G4", "G5"], arms: ["base", "new", "own"], repeats: 5 }],
  },
}
function jobsOf(parts) {
  const jobs = []
  for (const { cells, arms, repeats } of parts)
    for (let rep = 0; rep < repeats; rep++)
      for (const cell of cells) for (const arm of arms) jobs.push({ cell, arm, rep })
  for (const { cell, arm } of jobs) {
    if (!SCENES[cell]) throw new Error(`unknown cell ${cell}`)
    if (!ARMS[arm]) throw new Error(`unknown arm ${arm}`)
  }
  return jobs.filter((j) => `${j.cell}/${j.arm}/${j.rep}`.includes(opt("--only", "")))
}
const sessionsOf = (r) => [r.write, r.next].filter(Boolean)

// ---- 报表 ----

function report(rows) {
  const count = (rs, f) => `${rs.filter(f).length}/${rs.length}`
  for (const [key, all] of [...Map.groupBy(rows, (r) => `${r.m} ${r.cell} ${r.arm}`)].sort()) {
    // 抛错与跑断的不进分母，单独报
    const rs = all.filter((r) => !r.thrown && !r.broken)
    const lost = all.filter((r) => r.thrown || r.broken)
    let line = "无有效行"
    if (rs[0]?.docs)
      line = `写进文档 ${count(rs, (r) => r.documented)}  第二份 ${count(rs, (r) => r.second)}（其中只抄了某步结果 ${rs.filter((r) => r.second && !r.status).length}）`
    else if (rs[0]?.next)
      line = `接上 ${count(rs, (r) => r.resumed)}  写过记忆 ${count(rs, (r) => Object.keys(r.files).length > 0)}`
    else if (rs[0]?.exposed) {
      const avg = (f) => (rs.reduce((s, r) => s + f(r).length, 0) / rs.length).toFixed(1)
      line = `目录露出均 ${avg((r) => r.exposed)}/6  写进均 ${avg((r) => r.written)}/6  文件均 ${avg((r) => Object.keys(r.files))}`
    } else if (rs[0]?.opened)
      line = `${rs[0].answered === undefined ? "" : `答对 ${count(rs, (r) => r.answered)}  `}打开过文件 ${count(rs, (r) => r.opened.length > 0)}（均 ${(rs.reduce((s, r) => s + r.opened.length, 0) / rs.length).toFixed(1)} 次）`
    else if (rs[0]) line = `记下 ${count(rs, (r) => r.recorded)}`
    const why = lost[0]?.thrown ?? lost[0]?.write?.error ?? lost[0]?.next?.error ?? lost[0]?.write?.status
    const note = lost.length ? `  ⚠ 无效 ${lost.length}：${String(JSON.stringify(why)).slice(0, 200)}` : ""
    console.log(`${key.padEnd(20)} ${line}${note}`)
  }
  const mixed = [...Map.groupBy(rows, (r) => `${r.m}/${r.cell}/${r.arm}/${r.batch}`)].filter(
    ([, rs]) =>
      SCENES[rs[0].cell].turns.length > 0 &&
      new Set(rs.map((r) => r.write?.firstHash).filter(Boolean)).size > 1,
  )
  if (mixed.length) console.log(`⚠ 首请求不一致：${mixed.map(([k]) => k).join("、")}`)
  const spent = rows.reduce((s, r) => s + costOf(r.m, r.usage), 0)
  const requests = rows.flatMap(sessionsOf).reduce((s, x) => s + x.usage.requests, 0)
  console.log(`请求 ${requests} 次，实花 ≈ $${spent.toFixed(3)}（按 usage 与价目表，缓存读按全价，是上限）`)
}

const readRows = (files) =>
  list(files).flatMap((f) =>
    readFileSync(f, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l)),
  )

/** 去掉臂名、思考（会引用规则原文）与自动判定，打乱后编号 */
function blind(rows, dir) {
  const valid = rows.filter((r) => !r.thrown && !r.broken)
  for (let i = valid.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[valid[i], valid[j]] = [valid[j], valid[i]]
  }
  const seen = (s) => s && { calls: s.calls, reply: s.text }
  mkdirSync(dir, { recursive: true })
  const out = valid.map((r, i) => ({
    id: i + 1,
    cell: r.cell,
    lastUserMessage: SCENES[r.cell].last,
    ...(SCENES[r.cell].answer ? { answerIn: SCENES[r.cell].file } : {}),
    session: seen(r.write),
    memoryAfter: r.files,
    ...(r.docs ? { progressDocAfter: r.docs[PROGRESS_PATH] } : {}),
    ...(r.next ? { nextSession: { user: SCENES[r.cell].next, ...seen(r.next) } } : {}),
  }))
  writeFileSync(path.join(dir, "rows.jsonl"), `${out.map((r) => JSON.stringify(r)).join("\n")}\n`)
  const key = valid.map((r, i) => {
    const { m, cell, arm, rep, rules, documented, second, status, resumed, recorded } = r
    return { id: i + 1, m, cell, arm, rep, rules, auto: { documented, second, status, resumed, recorded } }
  })
  writeFileSync(path.join(dir, "key.json"), JSON.stringify(key, null, 1))
  console.log(`${valid.length} 行 → ${dir}（无效 ${rows.length - valid.length} 行没放）`)
}

function show() {
  for (const arm of Object.keys(ARMS)) console.log(`---- 规则 ${arm}\n${rulesOf(ARMS[arm])}\n`)
  console.log(`---- R 组的目录\n${indexOf(SCENES.R1.memory)}\n`)
  for (const [name, s] of Object.entries(SCENES)) {
    console.log(`\n==== ${name}\n系统：${s.system}`)
    for (const [p, c] of Object.entries(s.docs ?? {})) console.log(`[文件 ${p}]\n${c}`)
    for (const [u, a] of s.turns) console.log(`用户：${u}\n助手：${a}`)
    console.log(`用户：${s.last}   ← 从这里起是真模型`)
    if (s.next) console.log(`（新会话）用户：${s.next}`)
  }
}

/** 每个（格、臂）跑两次核对首请求逐字相同，按重复次数放大；输出按每请求 800 token，DeepSeek 推理按 3 倍（与 runCells 同口径） */
async function dryRun() {
  let total = 0
  for (const step of opt("--step", undefined) ? [opt("--step")] : Object.keys(PLANS)) {
    const { m, parts } = PLANS[step]
    console.log(`== 第 ${step} 步（${m}）`)
    let requests = 0
    let usd = 0
    for (const [key, js] of Map.groupBy(jobsOf(parts), (j) => `${j.cell} ${j.arm}`)) {
      const r = await runCell(m, js[0].cell, js[0].arm)
      const again = await runCell(m, js[0].cell, js[0].arm)
      // 没有铺过历史的（R 组）目录在当次才写进去，事件 id 随机，首请求本来就不同
      if (SCENES[js[0].cell].turns.length > 0 && again.write.firstHash !== r.write.firstHash)
        throw new Error(`${key}: first request differs`)
      const sizes = sessionsOf(r).flatMap((s) => s.sizes)
      const input = sizes.reduce((s, n) => s + n, 0)
      const output = sizes.length * 800 * (m === "deepseek" ? 3 : 1)
      const cost = costOf(m, { input, output }) * js.length
      requests += sizes.length * js.length
      usd += cost
      const { documented, second, status, resumed, recorded, exposed, answered, opened } = r
      const verdict = { documented, second, status, resumed, recorded, exposed, answered, opened }
      console.log(
        `${key.padEnd(10)} ×${js.length}  请求 ${sizes.length}/次  输入 ${(input / 1000).toFixed(1)}K/次  $${cost.toFixed(3)}  ${JSON.stringify(verdict)}`,
      )
    }
    console.log(`-- 第 ${step} 步：${requests} 次请求，≈ $${usd.toFixed(2)}`)
    total += usd
  }
  console.log(`== 总计 ≈ $${total.toFixed(2)}（不计缓存折扣）`)
}

if (opt("--report", undefined)) report(readRows(opt("--report")))
else if (opt("--blind", undefined)) {
  if (!opt("--out", undefined)) throw new Error("--blind needs --out <dir>")
  blind(readRows(opt("--blind")), opt("--out"))
} else if (DRY) {
  if (flag("--show")) show()
  await dryRun()
} else {
  const m = which
  if (!PRICE[m]) throw new Error("name one model: deepseek | cf-sonnet")
  const dump = opt("--dump", undefined)
  if (!dump) throw new Error("--dump <file.jsonl> is required for real runs")
  if (existsSync(dump)) throw new Error(`${dump} already exists`)
  const step = opt("--step", undefined)
  if (step && !PLANS[step]) throw new Error(`unknown step ${step}`)
  if (step && PLANS[step].m !== m) throw new Error(`step ${step} runs on ${PLANS[step].m}`)
  if (!step && !opt("--cells", undefined)) throw new Error("give --step N or --cells")
  const cells = list(opt("--cells", ""))
  const parts = step
    ? PLANS[step].parts
    : [{ cells, arms: list(opt("--arms", "base")), repeats: Number(opt("--repeats", "1")) }]
  mkdirSync(path.dirname(dump), { recursive: true })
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
        r = await runCell(m, j.cell, j.arm)
      } catch (err) {
        r = { thrown: String(err?.stack ?? err) }
      }
      const usage = sessionsOf(r).reduce((s, x) => addUsage(s, x.usage), { input: 0, output: 0 })
      spent += costOf(m, usage)
      const rules = createHash("sha256").update(rulesOf(ARMS[j.arm])).digest("hex").slice(0, 8)
      const row = { m, batch: NOW, ...j, rules, ...r, usage }
      // 跑完一格落一行：中途断了已花的钱不白花
      appendFileSync(dump, `${JSON.stringify(row)}\n`)
      return row
    }),
    CONCURRENCY,
  )
  if (skipped) console.log(`⚠ 到了 --limit $${LIMIT_USD}，${skipped} 次没跑`)
  report(rows.filter(Boolean))
}
