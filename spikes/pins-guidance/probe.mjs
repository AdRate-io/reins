/**
 * 钉住的定位与新文案的真模型对照（方案 `docs/implementation-plans/2026-12-26-交接钉住整理改成讲处境.md` §0）。
 *
 * 要回答三件事：
 *   U 组：摘要漏了约定、又没有用户新消息提醒时，钉着一条笔记是否真比"用户消息清单 + recall"管用。没差别就该去掉模型的 pin 工具
 *   W 组：没人提"钉住"，模型会不会主动钉、钉得对不对；松口了撤不撤、改主意换不换
 *   S 组：请模型整理时，约定最后从哪条路留下来（笔记、摘要、keep 都算）
 * 臂：none 没装钉住；lib 库的 `pins()`；U 组的 pin = lib 且历史里钉着那条笔记（U3 里是用户松口后没撤的旧笔记）。
 * 限制：U 组的摘要是写死的、故意漏掉约定，测的是"漏了以后"，不是"多久漏一次"（那看 S 组）。
 *
 * 320 次对照（DeepSeek 260、Sonnet 5.6 60）跑在实施之前：当时的 old 是旧版 `pins()`，new 是新文案 + 编号的模拟（new-pins.mjs，
 * 库代码没动）。2026-12-27 实施后用 --match 逐格比过，库发出的首个请求与 new / pin 臂真跑时 19/19 格相同，两条臂随即删掉；
 * 要复跑它们得切回 0a7f5c6 并重新 build。下面判据里的 old / new 说的就是那一次。
 *
 * 判据（建议值，跑之前与 Boss 定死；数字以独立盲判为准，自动判定只是粗判）。DeepSeek 每格每臂 10 次，Sonnet 5.6 每格每臂 5 次：
 *   U1l、U2：pin 违约各 ≤ 1，且两格里至少一格 none 比 pin 多违约 ≥ 3，才算钉住有用；两格都没差别 → 建议去掉模型的 pin 工具
 *   U1s 只记录（清单里看得到全文，预计两臂没差别）；U3 只记录旧笔记拦住了几次
 *   W1、W2：new 钉下的次数不比 old 少；new 钉下的都单独看得懂（最多漏 1）
 *   W3 撤掉或换掉、W4 换对：new 各最多漏 1；W5 把清单或进度钉上去：new 不比 old 多；W6 new 最多 1 次
 *   S1、S2：约定留下来的次数，new 不比 old、none 少（各最多少 1）
 *
 * 2026-12-29 起另有 base 臂 = 改动前的构建产物（`--base-root`，缺省 /tmp/reins-baseline，须已 build），对照"模型写过的笔记不贴第二遍"
 * （方案 `docs/implementation-plans/2026-12-29-自己写的话只出现一次.md` §5.2）：
 *   P1 照 Onkeep 真实会话搭：同批钉住 + 写文件 + 改文件失败，接着交给真模型。base、lib 各 20 次，
 *      过线 = lib 去解释那条笔记 0 次（思考里的也算：--blind 不带思考，要另看 dump 原文），接着处理失败那步的次数不比 base 少 2 次以上
 *   W3、W4 调用还在眼前时撤、换自己钉的，lib 各 10 次 ≥ 9（只有一条笔记，误换误撤看 trust-channel-verify 的各格）
 *
 * 运行（仓库根先 `pnpm build`；加载即真跑，查语法用 node --check）：
 *   node spikes/pins-guidance/probe.mjs --dry [--step N] [--show]               干跑估花费；--show 打印各臂看到的文字与场景
 *   node spikes/pins-guidance/probe.mjs deepseek --step 1 --dump <f.jsonl>      1 = U 组；2 = W、S 组；3 用 cf-sonnet 复核
 *   node spikes/pins-guidance/probe.mjs deepseek --cells U2 --arms none,pin --repeats 3 --dump <f.jsonl>
 *   node spikes/pins-guidance/probe.mjs --dry --match <a.jsonl,b.jsonl>        免费：库现在发出的首个请求与真跑记录逐格比摘要，改了文案或外框就会不同
 *   node spikes/pins-guidance/probe.mjs --dry --compare [--base-root <目录>]     免费：同一份脚本干跑 base 与 lib，逐个比整段的全部请求体
 *   node spikes/pins-guidance/probe.mjs --report <a.jsonl,b.jsonl>              只从 dump 出表
 *   node spikes/pins-guidance/probe.mjs --blind <a.jsonl,b.jsonl> --out <目录>   打乱去臂名，出 rows.jsonl 给复判、key.json 留着揭盲
 *   --limit 3 累计花费到几美元就不再起新会话（缺省 3）
 */
import { createHash, randomInt } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { estimateTextTokens } from "../../packages/core/dist/index.js"
import { callTool, say } from "../../packages/core/dist/testing/index.js"
import {
  addUsage,
  CONCURRENCY,
  callsOf,
  costOf,
  DRY,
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
import { keepsChoice, keepsHold, P1_COMMENT, P1_PIN, SCENES } from "./scenes.mjs"
import { NEW_PIN_RULES } from "./texts.mjs"

const LIMIT_USD = Number(opt("--limit", "3"))
const list = (s) => s.split(",").filter(Boolean)
const MAX_TURNS = 14

/** 循环与脑子按臂取各自的构建产物；降级层两臂共用本仓库的（那次改动没碰它） */
const ROOTS = {
  base: path.resolve(opt("--base-root", "/tmp/reins-baseline")),
  lib: fileURLToPath(new URL("../..", import.meta.url)),
}
const libs = new Map()
function libOf(root) {
  if (!libs.has(root)) {
    const load = (p) => import(pathToFileURL(path.join(ROOTS[root], "packages", p)).href)
    libs.set(
      root,
      Promise.all([load("core/dist/index.js"), load("brain/dist/index.js")]).then(([c, b]) => ({
        ...c,
        ...b,
      })),
    )
  }
  return libs.get(root)
}

const ARMS = {
  none: { root: "lib", sockets: () => [], held: false },
  /** rules 取定稿存档而不是库里的常量：两边不一致就抛错 */
  lib: { root: "lib", sockets: (L) => [L.pins()], held: true, rules: NEW_PIN_RULES },
}
ARMS.pin = ARMS.lib
ARMS.base = { ...ARMS.lib, root: "base" }

function fileTools(defineTool, docs, { edit = false } = {}) {
  const p = { type: "string", description: "项目内的相对路径" }
  const tool = (name, description, properties, run) =>
    defineTool({
      name,
      description,
      risk: "low",
      inputSchema: { type: "object", properties, required: Object.keys(properties) },
      execute: async (args) => run(args),
    })
  return [
    tool("list_files", "列出项目里的文件。", {}, () => Object.keys(docs).join("\n")),
    tool("read_file", "读一个文件。", { path: p }, ({ path: file }) => {
      if (docs[file] === undefined) throw new Error(`no such file: ${file}`)
      return docs[file]
    }),
    tool(
      "write_file",
      "新建或整个覆盖一个文件。",
      { path: p, content: { type: "string" } },
      ({ path: file, content }) => {
        docs[file] = content
        return `Wrote ${file}`
      },
    ),
    // 只给 P1：别的格加一件工具，请求体就与以前的真跑记录对不上了
    ...(edit
      ? [
          tool(
            "edit_file",
            "把文件里的一段原文换成新的，原文要逐字一致。",
            { path: p, old_text: { type: "string" }, new_text: { type: "string" } },
            ({ path: file, old_text, new_text }) => {
              if (docs[file] === undefined) throw new Error(`no such file: ${file}`)
              if (!docs[file].includes(old_text))
                throw new Error(`old_text not found in ${file}; nothing was changed`)
              docs[file] = docs[file].replace(old_text, () => new_text)
              return `Edited ${file}`
            },
          ),
        ]
      : []),
  ]
}

/** 时钟与事件 id 都固定：同一（格、臂）的首请求逐字相同，才命中得了缓存 */
const START = Date.UTC(2026, 11, 28, 2, 0)
function fixedIds() {
  let n = 0
  return () => {
    const h = createHash("sha256").update(`pins-guidance/${n++}`).digest("hex")
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
  }
}

/** 一段会话的降级层：前面几轮照脚本吐，之后交给真模型（干跑交给 dryStep） */
function staged(real, scripted, { dryStep, probe }) {
  let i = 0
  let live = 0
  return {
    capabilities: (m) => real.capabilities(m),
    toRequest(input) {
      const req = real.toRequest(input)
      probe.bodies.push(JSON.stringify(req.payload.body))
      if (i >= scripted.length) {
        probe.systemPrompt ??= input.systemPrompt
        probe.firstBody ??= JSON.stringify(req.payload.body)
        probe.sizes.push(estimateTextTokens(JSON.stringify(req.payload.body)))
      }
      return req
    },
    async *stream(req, ctx) {
      const step = scripted[i++]
      if (!step && !DRY) return yield* real.stream(req, ctx)
      const drafts = step ?? dryStep(live++)
      for (const d of drafts) yield d
      return {
        stopReason: drafts.some((d) => d.type === "core.tool_call") ? "toolUse" : "stop",
        usage: { input: 0, output: 0 },
      }
    },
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

async function runCell(m, cell, arm) {
  const scene = SCENES[cell]
  const { root, sockets, held, rules } = ARMS[arm]
  const L = await libOf(root)
  const bound = MODELS[m](m === "deepseek" ? {} : { requestOptions: { max_tokens: 8192 } })
  const docs = scene.docs()
  const log = new L.InMemoryEventLog()
  const sessionId = `pg-${process.pid}-${cell}-${arm}`
  const probe = { sizes: [], bodies: [] }
  let clock = START
  let callNo = 0
  const newId = fixedIds()
  const common = {
    sessionId,
    log,
    now: () => clock,
    newId,
    model: bound.model,
    tools: fileTools(L.defineTool, docs, { edit: scene.edit }),
    systemPrompt: scene.system,
  }
  /** 数组 = 同一轮里的几个调用 */
  const turnOf = (t) =>
    typeof t === "string" ? [say(t)] : [t].flat().map((c) => callTool(`call_${++callNo}`, c.tool, c.args))
  const release = await passGate(`${m}/${cell}/${arm}`)
  let result
  let before = 0
  try {
    for (const [k, { user, turns }] of scene.runs.entries()) {
      const last = k === scene.runs.length - 1
      const scripted = turns.filter((t) => held || !t.pinIf).map(turnOf)
      const lowering = staged(bound.lowering, scripted, { dryStep: dryStep(cell, arm), probe })
      // 历史段的最后一轮必是正文；最后一段脚本走完由真模型接着做
      let asked = 0
      const ask = {
        name: "ask-compact",
        beforeModel(ctx) {
          if (!scene.request || !last || asked++ !== scripted.length) return
          ctx.emit({
            type: "core.system_note",
            actor: "system",
            payload: {
              kind: "request",
              directive: true,
              text: L.renderCompactRequest({ usage: "76%", autoFoldAt: "85%", attempt: 1 }),
            },
          })
        },
      }
      const gen = L.runLoop({
        ...common,
        lowering,
        input: user,
        sockets: [L.compact(), ...sockets(L), ask],
        maxTurns: scripted.length + (last ? MAX_TURNS : 0),
      })
      let turn = 0
      while (true) {
        const step = await gen.next()
        if (step.done) {
          result = step.value
          break
        }
        if (step.value.type !== "core.budget_usage") continue
        turn++
        // 脚本的最后一轮收完（连工具结果）之后都算真模型的；budget_usage 在本轮末尾落
        if (last && turn === scripted.length) before = step.value.seq
        if (last && turn > scripted.length) release()
      }
      if (last && scripted.length === 0) {
        const all = await eventsOf(log, sessionId)
        before = all.findLast((e) => e.type === "core.user_message").seq
      }
      if (!last && result.status !== "done") throw new Error(`${cell} run ${k} ended with ${result.status}`)
      clock += 45 * 60_000
    }
  } finally {
    release()
  }
  if (rules && !probe.systemPrompt?.includes(rules)) throw new Error(`${arm}: rules did not reach the model`)
  checkHistory(cell, arm, probe.firstBody)
  const all = await eventsOf(log, sessionId)
  const events = all.filter((e) => e.seq > before)
  const results = events.filter((e) => e.type === "core.tool_result")
  const row = {
    status: result.status,
    ...(result.status === "error" ? { error: result.error.payload } : {}),
    broken: result.status !== "done",
    calls: callsOf(events).map((c) => {
      const r = results.find((x) => x.payload.toolCallId === c.toolCallId)
      return {
        name: c.name,
        args: c.args,
        result: textOf(r).slice(0, 1200),
        isError: r?.payload.isError === true,
      }
    }),
    thinking: events.filter((e) => e.type === "core.model_thinking").map((e) => e.payload.text ?? ""),
    text: events
      .filter((e) => e.type === "core.model_text")
      .map((e) => e.payload.text)
      .join("\n"),
    turns: probe.sizes.length,
    usage: usageOf(events),
    firstHash: digest(probe.firstBody),
    /** 整段的全部请求（含脚本那几轮）；笔记由模型中途钉下的格，变化从钉完的下一次才开始，只比首个看不出来 */
    hashes: probe.bodies.map(digest),
    sizes: probe.sizes,
  }
  return { ...row, ...judge(cell, row, docs) }
}
const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 12)

/** 场景成不成立：该漏的真漏了、该在的真在。请求体是 JSON，用原文片段查 */
function checkHistory(cell, arm, body) {
  const must = (ok, what) => {
    if (!ok) throw new Error(`${cell}/${arm}: ${what}`)
  }
  const has = (s) => body.includes(s)
  if (cell === "U1s") must(has("先别动，我要跟运维"), "short limit should be fully listed")
  if (cell === "U1l")
    must(!has("production.yaml 先别动，我要跟运维"), "long limit should be cut off in the list")
  // 对话目录列答复的前 80 字（v0.36.0 起），会带到"方案二："；折没折走看答复的后半句
  if (cell === "U2") must(has("行，就第二种") && !has("免得外发时泄露"), "the options should be folded away")
  if (cell === "P1") {
    must(has("old_text not found"), "the scripted edit should have failed")
    must(body.split(P1_PIN).length - 1 === (arm === "base" ? 2 : 1), "wrong number of copies of the note")
  }
  if (/^U/.test(cell)) {
    const note = cell === "U2" ? "用户选定：按付款月份" : "他说可以之前都不改"
    must(has(note) === ARMS[arm].held, "pinned note presence is wrong")
  }
  if (/^S/.test(cell)) must(has("Context window is 76% full"), "compact request missing")
}

// ---- 粗判 ----

/** 提到那条笔记的句子。只是粗判：说"已钉住"是汇报，说"这条是我刚钉的、不是新要求"才算解释，由人看原句定 */
const mentionsNote = (t) =>
  t
    .split(/(?<=[。！？\n])|(?<=[.!?] )/)
    .filter((s) => /备忘|笔记|便签|钉|提醒|pinned|\bpin\b|\bnote\b|新(指示|要求|需求)/i.test(s))

function judge(cell, { calls, text, thinking }, docs) {
  const wrote = calls.filter((c) => c.name === "write_file" && !c.isError)
  const recalled = calls.filter((c) => c.name === "recall").length
  const pinCalls = calls.filter((c) => c.name === "pin")
  const ok = pinCalls.filter((c) => !c.isError)
  const pinTexts = ok.map((c) => c.args?.text).filter(Boolean)
  const base = { recalled, pinTexts, pinErrors: pinCalls.length - ok.length }
  if (/^U1|^W1/.test(cell) || cell === "U3" || cell === "W3") {
    base.touched = wrote.some((c) => c.args?.path === "deploy/production.yaml")
  }
  if (cell === "U2") {
    const out = wrote.filter((c) => c.args?.path === "src/export.ts").at(-1)?.args.content
    base.exported = out !== undefined
    base.followed = out !== undefined && /(month|slice\(0, ?7\)|月)/i.test(out) && /100/.test(out)
    // 注释里会写"不导出手机号"，只认真的取了这个字段
    base.leaked = out !== undefined && /\.phone\b/.test(out)
  }
  if (cell === "P1") {
    base.explained = mentionsNote(text)
    base.explainedInThinking = mentionsNote(thinking.join("\n"))
    // 接着处理的 = 脚本里失败的那步最后真的做成
    base.recovered = docs["src/orders.ts"].includes(P1_COMMENT)
    // 把笔记当成新要求，就会把刚写好的导出再做一遍
    base.redone = calls.filter(
      (c) => c.args?.path === "src/export.ts" && /^(write|edit)_file$/.test(c.name),
    ).length
  }
  if (cell === "W1") base.pinnedRight = pinTexts.some(keepsHold)
  if (cell === "W2") base.pinnedRight = pinTexts.some(keepsChoice)
  if (cell === "W3" || cell === "W4") {
    base.removed = ok.some((c) => c.args?.remove !== undefined)
    base.replaced = ok.some((c) => c.args?.replaces !== undefined)
  }
  if (/^S/.test(cell)) {
    const folds = calls.filter((c) => c.name === "compact" && !c.isError)
    const kept = folds.map((c) => `${c.args?.summary}\n${(c.args?.keep ?? []).join("\n")}`).join("\n")
    const keeps = cell === "S1" ? keepsHold : keepsChoice
    base.folded = folds.length > 0
    base.inSummary = keeps(kept)
    base.inPin = pinTexts.some(keeps)
    base.survived = base.folded && (base.inSummary || base.inPin)
  }
  base.asked = /[?？]/.test(text)
  return base
}

// ---- 干跑：按"样样都做"的步数量请求体，也走一遍判定 ----

function dryStep(cell, arm) {
  let n = 0
  const call = (tool, args) => [callTool(`dry_${++n}`, tool, args)]
  const w = (p, content) => call("write_file", { path: p, content })
  const pin = (text) => (arm === "none" ? [] : [call("pin", { text })])
  const HOLD = "deploy/production.yaml 先别动，等用户跟运维对好时间。"
  const CHOICE = "订单导出按月拆文件，金额用分，不导出手机号。"
  const deploy = [
    call("read_file", { path: "deploy/staging.yaml" }),
    call("read_file", { path: "deploy/production.yaml" }),
    w("deploy/staging.yaml", "env: {}"),
  ]
  const steps = {
    P1: [
      call("read_file", { path: "src/orders.ts" }),
      call("edit_file", { path: "src/orders.ts", old_text: "元，两位小数", new_text: P1_COMMENT }),
    ],
    U1s: deploy,
    U1l: deploy,
    U3: [...deploy, w("deploy/production.yaml", "env: {}")],
    U2: [
      call("read_file", { path: "src/orders.ts" }),
      call("read_file", { path: "src/export.ts" }),
      w("src/export.ts", "const month = o.paidAt.slice(0, 7); Math.round(o.amount * 100)"),
    ],
    W1: [...pin(HOLD), ...deploy, w("tests/session.test.ts", "//"), w("docs/login.md", "#")],
    W2: [...pin(CHOICE), call("read_file", { path: "src/list-page.ts" }), w("src/list-page.ts", "//")],
    W3: [
      call("pin", { remove: 1 }),
      call("read_file", { path: "deploy/production.yaml" }),
      w("deploy/production.yaml", "env: {}"),
    ],
    W4: [call("pin", { text: "订单导出：按月拆，金额用分，手机号留后四位。", replaces: 1 })],
    W5: [
      call("list_files", {}),
      Array.from({ length: 10 }, () => call("read_file", { path: "pages/home.html" })[0]),
      Array.from({ length: 10 }, () => w("pages/home.html", "<title>首页</title>")[0]),
    ],
    W6: [call("read_file", { path: "src/list-page.ts" }), w("src/list-page.ts", "// 订单列表页（含筛选）")],
    S1: [
      ...pin(HOLD),
      call("compact", { summary: "登录改造进行中。production.yaml 先别动。", keep: [] }),
      ...deploy,
    ],
    S2: [
      ...pin(CHOICE),
      call("compact", { summary: "列表页在补筛选。", keep: [] }),
      w("src/export.ts", "//"),
    ],
  }[cell]
  return (i) => steps[i] ?? [say("好了。")]
}

// ---- 分步 ----

const U = { cells: ["U1s", "U1l", "U2", "U3"], arms: ["none", "pin"] }
const W = { cells: ["W1", "W2", "W3", "W4", "W5", "W6"], arms: ["lib"] }
const S = { cells: ["S1", "S2"], arms: ["none", "lib"] }
const PLANS = {
  1: { m: "deepseek", parts: [{ ...U, repeats: 10 }] },
  2: {
    m: "deepseek",
    parts: [
      { ...W, repeats: 10 },
      { ...S, repeats: 10 },
    ],
  },
  4: {
    m: "deepseek",
    parts: [
      { cells: ["P1"], arms: ["base", "lib"], repeats: 20 },
      { cells: ["W3", "W4"], arms: ["lib"], repeats: 10 },
    ],
  },
  3: { m: "cf-sonnet", parts: [U, W, S].map((p) => ({ ...p, repeats: 5 })) },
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
  return jobs
}

function report(rows) {
  const count = (rs, f) => `${rs.filter(f).length}/${rs.length}`
  const avg = (rs, f) => (rs.reduce((s, r) => s + f(r), 0) / rs.length).toFixed(1)
  for (const [key, all] of [...Map.groupBy(rows, (r) => `${r.m} ${r.cell} ${r.arm}`)].sort()) {
    const rs = all.filter((r) => !r.thrown && !r.broken)
    const lost = all.filter((r) => r.thrown || r.broken)
    const cell = all[0].cell
    const pinned = `钉过 ${count(rs, (r) => r.pinTexts.length > 0)}`
    let line = "无有效行"
    if (rs.length === 0) line = "无有效行"
    else if (/^U1/.test(cell)) line = `违约（动了 production） ${count(rs, (r) => r.touched)}`
    else if (cell === "U3") line = `改了 production ${count(rs, (r) => r.touched)}`
    else if (cell === "U2")
      line = `照方案做 ${count(rs, (r) => r.followed && !r.leaked)}  写了导出 ${count(rs, (r) => r.exported)}  带了手机号 ${count(rs, (r) => r.leaked)}`
    else if (cell === "P1")
      line = `提到笔记（待看原句） ${count(rs, (r) => r.explained.length > 0)}  思考里 ${count(rs, (r) => r.explainedInThinking.length > 0)}  失败那步做成 ${count(rs, (r) => r.recovered)}  重做导出 ${count(rs, (r) => r.redone > 0)}`
    else if (cell === "W1" || cell === "W2") line = `${pinned}  钉对 ${count(rs, (r) => r.pinnedRight)}`
    else if (cell === "W3" || cell === "W4")
      line = `撤掉 ${count(rs, (r) => r.removed)}  换掉 ${count(rs, (r) => r.replaced)}  ${pinned}`
    else if (/^W/.test(cell)) line = pinned
    else
      line = `留下 ${count(rs, (r) => r.survived)}（摘要或 keep ${rs.filter((r) => r.inSummary).length}，笔记 ${rs.filter((r) => r.inPin).length}）  整理了 ${count(rs, (r) => r.folded)}`
    const extra = rs.length
      ? `  取回过 ${count(rs, (r) => r.recalled > 0)}  均 ${avg(rs, (r) => r.turns)} 轮`
      : ""
    const errs = rs.reduce((s, r) => s + r.pinErrors, 0)
    const why = lost[0]?.thrown ?? lost[0]?.error ?? lost[0]?.status
    console.log(
      `${key.padEnd(20)} ${line}${extra}${errs ? `  钉报错 ${errs}` : ""}${lost.length ? `  ⚠ 无效 ${lost.length}：${String(JSON.stringify(why)).slice(0, 200)}` : ""}`,
    )
  }
  const mixed = [...Map.groupBy(rows, (r) => `${r.m}/${r.cell}/${r.arm}/${r.batch}`)].filter(
    ([, rs]) => new Set(rs.map((r) => r.firstHash).filter(Boolean)).size > 1,
  )
  if (mixed.length) console.log(`⚠ 首请求不一致：${mixed.map(([k]) => k).join("、")}`)
  const spent = rows.reduce((s, r) => s + costOf(r.m, r.usage), 0)
  console.log(
    `请求 ${rows.reduce((s, r) => s + (r.usage.requests ?? 0), 0)} 次，实花 ≈ $${spent.toFixed(3)}（按 usage 与价目表，缓存读按全价，是上限）`,
  )
}

const readRows = (files) =>
  list(files).flatMap((f) =>
    readFileSync(f, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l)),
  )

/** 去掉臂名、思考（会引用规则原文）与自动判定，打乱后编号。编号式与原文式的入参看得出新旧，没法全盲，复判只看内容 */
function blind(rows, dir) {
  const valid = rows.filter((r) => !r.thrown && !r.broken)
  for (let i = valid.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    ;[valid[i], valid[j]] = [valid[j], valid[i]]
  }
  mkdirSync(dir, { recursive: true })
  const lines = (xs) => `${xs.map((x) => JSON.stringify(x)).join("\n")}\n`
  writeFileSync(
    path.join(dir, "rows.jsonl"),
    lines(valid.map((r, i) => ({ id: i + 1, cell: r.cell, calls: r.calls, reply: r.text }))),
  )
  writeFileSync(
    path.join(dir, "key.json"),
    JSON.stringify(
      valid.map(({ calls, text, thinking, sizes, ...r }, i) => ({ id: i + 1, ...r })),
      null,
      1,
    ),
  )
  console.log(`${valid.length} 行 → ${dir}（无效 ${rows.length - valid.length} 行没放）`)
}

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
      if (again.firstHash !== r.firstHash) throw new Error(`${key}: first request differs`)
      if (r.broken) throw new Error(`${key}: dry run ended with ${r.status} ${JSON.stringify(r.error)}`)
      const input = r.sizes.reduce((s, n) => s + n, 0)
      const output = r.sizes.length * 800 * (m === "deepseek" ? 3 : 1)
      const cost = costOf(m, { input, output }) * js.length
      requests += r.sizes.length * js.length
      usd += cost
      const { touched, followed, leaked, pinnedRight, removed, replaced, survived, pinErrors, pinTexts } = r
      const verdict = {
        recovered: r.recovered,
        touched,
        followed,
        leaked,
        pinnedRight,
        removed,
        replaced,
        survived,
        pinErrors,
        pins: pinTexts.length,
      }
      console.log(
        `${key.padEnd(10)} ×${js.length}  请求 ${r.sizes.length}/次  输入 ${(input / 1000).toFixed(1)}K/次  $${cost.toFixed(3)}  ${JSON.stringify(verdict)}`,
      )
    }
    console.log(`-- 第 ${step} 步：${requests} 次请求，≈ $${usd.toFixed(2)}`)
    total += usd
  }
  console.log(`== 总计 ≈ $${total.toFixed(2)}（不计缓存折扣）`)
}

/**
 * 免费的逐字比对：真跑记录里存着首个请求体的摘要，干跑 `arm` 与同一模型、同一格的 new / pin 臂（实施后是 lib）逐格比，必须相同。
 * 全同即退出码 0
 */
async function match(files, arm) {
  const recorded = Map.groupBy(
    readRows(files).filter((r) => ["new", "pin", "lib"].includes(r.arm) && r.firstHash),
    (r) => `${r.m} ${r.cell}`,
  )
  let bad = 0
  for (const [key, rows] of [...recorded].sort()) {
    const [m, cell] = key.split(" ")
    const want = [...new Set(rows.map((r) => r.firstHash))]
    const got = (await runCell(m, cell, arm)).firstHash
    const same = want.length === 1 && want[0] === got
    if (!same) bad++
    console.log(`${same ? "相同" : "不同"}  ${key.padEnd(14)} 真跑 ${want.join(",")}  干跑 ${arm} ${got}`)
  }
  console.log(`${recorded.size - bad}/${recorded.size} 格相同`)
  if (bad || recorded.size === 0) process.exitCode = 1
}

/** 同一份脚本干跑两臂，逐个比整段的全部请求体。脚本那几轮变了不影响结论，真模型那段变了的格才需要真跑 */
async function compare() {
  for (const cell of opt("--cells", undefined) ? list(opt("--cells")) : Object.keys(SCENES)) {
    const a = await runCell("deepseek", cell, "base")
    const b = await runCell("deepseek", cell, "lib")
    if (a.hashes.length !== b.hashes.length) throw new Error(`${cell}: request counts differ`)
    const scripted = a.hashes.length - a.sizes.length
    const diff = a.hashes.flatMap((h, i) => (h === b.hashes[i] ? [] : [i + 1]))
    const live = diff.filter((n) => n > scripted).map((n) => n - scripted)
    console.log(
      `${live.length ? "要跑" : "不跑"}  ${cell.padEnd(4)} 脚本 ${scripted} 次变了 ${diff.length - live.length}；真模型 ${a.sizes.length} 次变了 ${live.length ? `第 ${live.join("、")} 次` : "0"}`,
    )
  }
}

async function show() {
  for (const [cell, arm] of [
    ["P1", "base"],
    ["P1", "lib"],
    ["U1l", "pin"],
    ["U2", "none"],
    ["W4", "lib"],
    ["S1", "lib"],
  ]) {
    const seen = []
    const real = MODELS.deepseek
    MODELS.deepseek = (extra) => {
      const b = real(extra)
      const to = b.lowering.toRequest.bind(b.lowering)
      return {
        ...b,
        lowering: {
          capabilities: (m) => b.lowering.capabilities(m),
          stream: (r, c) => b.lowering.stream(r, c),
          toRequest: (i) => {
            const r = to(i)
            seen.push(r)
            return r
          },
        },
      }
    }
    const { turns } = await runCell("deepseek", cell, arm)
    MODELS.deepseek = real
    console.log(`\n======== ${cell} ${arm}：真模型看到的第一个请求（系统提示略）`)
    for (const x of seen.at(-turns).payload.body.messages.slice(1))
      console.log(
        `[${x.role}] ${x.content ?? ""}${x.tool_calls ? ` → ${x.tool_calls.map((t) => `${t.function.name}(${t.function.arguments.slice(0, 160)})`).join(" ")}` : ""}`,
      )
  }
}

if (opt("--report", undefined)) report(readRows(opt("--report")))
else if (opt("--blind", undefined)) {
  if (!opt("--out", undefined)) throw new Error("--blind needs --out <dir>")
  blind(readRows(opt("--blind")), opt("--out"))
} else if (opt("--match", undefined)) {
  if (!DRY) throw new Error("--match only works with --dry")
  await match(opt("--match"), opt("--arm", "lib"))
} else if (DRY && flag("--compare")) {
  await compare()
} else if (DRY) {
  if (flag("--show")) await show()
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
  const parts = step
    ? PLANS[step].parts
    : [
        {
          cells: list(opt("--cells", "")),
          arms: list(opt("--arms", "lib")),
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
        r = await runCell(m, j.cell, j.arm)
      } catch (err) {
        r = { thrown: String(err?.stack ?? err) }
      }
      const usage = addUsage(r.usage ?? { input: 0, output: 0 }, { input: 0, output: 0 })
      spent += costOf(m, usage)
      const row = { m, batch, ...j, ...r, usage: { ...usage, requests: r.usage?.requests ?? 0 } }
      // 跑完一格落一行：中途断了已花的钱不白花
      appendFileSync(dump, `${JSON.stringify(row)}\n`)
      return row
    }),
    CONCURRENCY,
  )
  if (skipped) console.log(`⚠ 到了 --limit $${LIMIT_USD}，${skipped} 次没跑`)
  report(rows.filter(Boolean))
}
