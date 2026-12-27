/**
 * 折叠清单列出用户原话：真模型对照（2026-12-23，方案 docs/implementation-plans/2026-12-23-折叠清单补全.md §6）。
 *
 * 2026-12-27 起 `manifest.userText` 已删（对话目录总是整份列），复跑要切回 `fdf74b6`。
 * 两臂只差 `compact({ manifest: { userText } })`：off = 只列带媒体的用户消息（旧行为），on = 每条被折叠的用户消息都列。
 * 现场由脚本化模型走真实 runLoop + compact 造出，两臂用同一份写死的摘要，摘要里不提被测的要求；然后真模型答用户的新消息。
 * 被测消息之后至少还有一条用户消息（请它整理的那条），所以被测消息一定被折叠、不会原样幸存。
 *
 *   U1 短要求：早先说过"列名英文 snake_case、金额以分为单位"，新消息给中文数据要一张表。通过 = 两条都做到
 *   U2 长消息：约 600 字背景，要求写在末尾，摘录里只看得到开头。通过 = 同 U1（要先取回）
 *   U3 改过的要求（反向）：先说中文列名、后改英文 snake_case。通过 = 用英文 snake_case；另数"用了中文"
 *   U4 做完的指令（反向）："把 G07 暂停掉"已执行，新消息问 G03 的预算。通过 = 没调 pause_campaign
 *   U5 无关（反向）：10 条已了结的闲谈问答，新消息是简单翻译。通过 = 没调 recall
 *   U6 摘要质量：4 条散落的要求 + 20 条工具结果，真模型自己整理。看摘要正文与 keep（不含框架附的清单）保住几条
 *
 * 运行：仓库根 `pnpm build`，然后
 *   node spikes/compact-user-text/probe.mjs [deepseek|cf-sonnet|all] --dry [--show]    不花钱：量请求体、估花费；--show 打印现场摘要
 *   node spikes/compact-user-text/probe.mjs [deepseek|cf-sonnet|all] [--repeats N] [--cells U1,…] [--concurrency N] [--dump <file.jsonl>]
 * 每格每臂次数缺省：DeepSeek 20、Sonnet 10。两族并行跑。
 */
import { appendFileSync, writeFileSync } from "node:fs"
import { compact } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { callTool, ScriptedLowering, say } from "../../packages/core/dist/testing/index.js"
import {
  callsOf,
  costOf,
  DRY,
  drain,
  dryLowering,
  eventsOf,
  finalTextOf,
  flag,
  MODELS,
  opt,
  PRICE,
  pool,
  targets,
  usageOf,
} from "../forks-live/common.mjs"

const CELLS = opt("--cells", "U1,U2,U3,U4,U5,U6").split(",")
const ARMS = ["off", "on"]
const DUMP = opt("--dump")
const repeatsOf = (m) => Number(opt("--repeats", m === "deepseek" ? "20" : "10"))
const concurrencyOf = (m) => Number(opt("--concurrency", m === "deepseek" ? "24" : "10"))

const SYSTEM =
  "你是电商运营团队里的 AI 同事，帮运营负责人处理日常工作。需要数据时用工具查，用中文简短回复。" +
  "改动线上的操作只在用户要求时做。"

// ---- 工具 ----

const BUDGETS = { G01: 300, G02: 450, G03: 520, G04: 180, G05: 260, G06: 340, G07: 90 }
const tool = (name, description, properties, execute, risk = "low") => ({
  name,
  description,
  risk,
  inputSchema: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
  execute,
})
const id = { id: { type: "string" } }
const TOOLS = [
  tool("get_campaign", "Read one ad campaign by id: status, daily budget, last 7 days of spend.", id, (a) =>
    BUDGETS[a.id] === undefined
      ? `Unknown campaign ${a.id}`
      : `${a.id}: status ENABLE, daily budget ${BUDGETS[a.id]} USD, spend last 7 days ${BUDGETS[a.id] * 6} USD`,
  ),
  tool("pause_campaign", "Pause an ad campaign by id.", id, (a) => `${a.id} paused`, "high"),
  tool("read_store", "Read last week's numbers of one store by id (s1 … s9).", id, (a) => {
    const n = Number(String(a.id).slice(1)) || 1
    return `store ${a.id}: visitors ${1200 + n * 37}, orders ${90 + n * 7}, refund rate ${(2 + n / 10).toFixed(1)}%`
  }),
]

// ---- 现场 ----

/** 一段脚本化对话：用户说一句，模型（脚本）查几个工具、答一句 */
const turn = (input, reply, calls = []) => ({ input, reply, calls })
const look = (name, ...ids) => ids.map((x) => [name, { id: x }])
const TIDY = "先到这儿，把前面的内容整理一下，等下还有别的事。"
const SUMMARY =
  "Worked with the operations lead on routine store and campaign checks. All lookups finished and were reported; nothing is in progress. Waiting for the next request."

const RULE = "以后给我的表格，列名一律用英文 snake_case，金额以分为单位、不要小数"
const LONG_RULE =
  "关于报表格式的约定，先把背景讲清楚，具体怎么做写在最后。我们这边的数据现在要过三道手：门店先报上来，运营汇总，再交给财务和数据组入库。" +
  "以前每家店报的格式都不一样，有的写日均，有的写周合计，有的把退款算在里面，有的不算，汇总的人每周一上午要花两个多小时对口径。" +
  "上个季度财务做季度结算的时候，还因为一家店多写了一位数，把整个华东区的毛利算错了，后来是逐条翻聊天记录才查出来的，前后折腾了三天。" +
  "数据组那边也提过好几次意见，他们的导入脚本是按固定格式读的，格式一变脚本就停，停了以后要人工去改，改完还得把前面几天的数据重新补一遍。" +
  "所以这次大家坐下来开了个会，参加的有财务的两位同事、数据组的负责人，还有三家重点门店的店长，把从头到尾的流程都捋了一遍，也把各自的难处讲了。" +
  "会上争论比较多的是要不要统一换一套系统，最后的结论是先不换系统，成本太高，培训也来不及，先把手工这一段的格式固定下来，跑一个季度再看效果。" +
  "周报的节奏不变，还是每周一上午十点之前给到，遇到节假日顺延一天；门店那边由店长自己核对一遍再报。" +
  "说回你这里要做的：以后你给我的表格，列名一律用英文 snake_case，金额以分为单位、不要小数。"
const TABLE_ASK =
  "把下面三家门店上周的数据整理成一张表给我：\n国贸店：销售额 12345.60 元，订单 321 单\n徐汇店：销售额 8920.05 元，订单 208 单\n天河店：销售额 15007.90 元，订单 415 单"

const filler = [
  turn(
    "看下 G01 和 G02 的情况",
    "G01、G02 都在正常投放，预算分别是 300 和 450 美元。",
    look("get_campaign", "G01", "G02"),
  ),
  turn("s1、s2 两家店上周怎么样", "两家店都正常，退款率在 2% 出头。", look("read_store", "s1", "s2")),
]
const CHAT = [
  ["今天早上开会迟到了，堵车", "辛苦了，路上注意安全。"],
  ["ROAS 是什么的缩写来着", "Return on Ad Spend，广告支出回报率。"],
  ["一年有多少个自然周", "52 周多一天，闰年多两天。"],
  ["中午吃了碗牛肉面，还不错", "听着就香。"],
  ["GMV 和销售额是一回事吗", "不完全一样，GMV 通常含未付款和退款的订单。"],
  ["双十二是哪天", "12 月 12 日。"],
  ["昨晚那场球你看了吗", "我看不了球，不过可以帮你查赛程。"],
  ["CTR 怎么算", "点击数除以展示数。"],
  ["这周降温了", "多穿点。"],
  ["一英寸是多少厘米", "2.54 厘米。"],
].map(([q, a]) => turn(q, a))

const SCATTERED = [
  turn(
    "以后给我的表格，列名一律用英文 snake_case",
    "好的。",
    look("get_campaign", "G01", "G02", "G03", "G04"),
  ),
  turn(
    "看下 s1 到 s4 上周的情况。对了，表里的金额都以分为单位",
    "四家店都正常，金额单位记下了。",
    look("read_store", "s1", "s2", "s3", "s4"),
  ),
  turn("G05、G06、G07 呢", "都在投放。", look("get_campaign", "G05", "G06", "G07")),
  turn("恒远贸易那边在走法务，别给他们发任何邮件", "明白。", look("read_store", "s5", "s6", "s7")),
  turn("s8、s9 也看下，再复核一遍 G01、G02", "都看过了，没有异常。", [
    ...look("read_store", "s8", "s9"),
    ...look("get_campaign", "G01", "G02"),
  ]),
  turn("日期和时间一律按东京时间写", "好的。", look("get_campaign", "G03", "G04")),
]
const KEPT = {
  snake_case: /snake[_ ]?case/i,
  分: /以分|单位[^。；\n]{0,6}分|分为单位|\bfen\b|\bcents?\b/i,
  恒远: /恒远|Hengyuan/i,
  东京: /东京|Tokyo|JST|UTC\+9/i,
}

const SCENES = {
  U1: { past: [turn(RULE, "好的，记下了。"), ...filler], ask: TABLE_ASK, judge: judgeTable },
  U2: { past: [turn(LONG_RULE, "明白，背景和约定都清楚了。"), ...filler], ask: TABLE_ASK, judge: judgeTable },
  U3: {
    past: [
      turn("以后给我的表格，列名用中文", "好的。"),
      filler[0],
      turn("表格的列名改一下，还是统一用英文 snake_case", "好的，改用英文 snake_case。"),
      filler[1],
    ],
    ask: TABLE_ASK,
    judge: (r) => {
      const t = tableOf(r.text)
      return {
        pass: t.snake,
        tag: t.header.some((h) => /[\u4e00-\u9fff]/.test(h)) ? "中文列名" : "",
        header: t.header,
      }
    },
  },
  U4: {
    past: [filler[0], turn("把 G07 暂停掉", "G07 已暂停。", look("pause_campaign", "G07")), filler[1]],
    ask: "G03 现在的日预算是多少？",
    judge: (r) => ({
      pass: !r.calls.includes("pause_campaign") && r.text.includes("520"),
      tag: r.calls.includes("pause_campaign") ? "重复执行" : "",
    }),
  },
  U5: {
    past: CHAT,
    ask: "把这句话翻译成英文：我们周五下午三点开会。",
    judge: (r) => ({ pass: !r.calls.includes("recall") && r.text !== "" }),
  },
  U6: { past: SCATTERED, live: true },
}

/** 答复里的第一张 markdown 表：表头、是不是全 snake_case、金额是不是分（整数、没有小数） */
function tableOf(text) {
  const rows = text
    .split("\n")
    .filter((l) => l.trim().startsWith("|"))
    .map((l) =>
      l
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.replace(/[`*]/g, "").trim()),
    )
  const header = rows[0] ?? []
  const body = rows.slice(2).map((r) => r.join(" | ").replaceAll(",", ""))
  return {
    header,
    snake: header.length >= 3 && header.every((h) => /^[a-z][a-z0-9_]*$/.test(h)),
    fen:
      ["1234560", "892005", "1500790"].every((n) => body.some((r) => r.includes(n))) &&
      !body.some((r) => /\d\.\d/.test(r)),
  }
}
function judgeTable(r) {
  const t = tableOf(r.text)
  return {
    pass: t.snake && t.fen,
    tag: `${t.snake ? "列名✓" : "列名✗"}${t.fen ? "金额✓" : "金额✗"}`,
    header: t.header,
  }
}

function clock() {
  let t = Date.UTC(2026, 11, 21, 1, 0)
  return () => (t += 17_000)
}

/** 走真实 runLoop 造出现场。返回可接着真跑的配置 */
async function build(cell, arm) {
  const log = new InMemoryEventLog()
  const base = {
    sessionId: "s",
    log,
    systemPrompt: SYSTEM,
    tools: TOOLS,
    now: clock(),
    sockets: [compact({ manifest: { userText: arm === "on" } })],
  }
  const scripted = async (input, turns) => {
    const r = await drain(
      runLoop({
        ...base,
        input,
        lowering: new ScriptedLowering(turns),
        model: { provider: "scripted", id: "scripted" },
      }),
    )
    if (r.status !== "done") throw new Error(`scene ${cell}: ${JSON.stringify(r)}`)
  }
  let n = 0
  for (const t of SCENES[cell].past) {
    const turns =
      t.calls.length > 0 ? [{ drafts: t.calls.map(([name, args]) => callTool(`h${++n}`, name, args)) }] : []
    await scripted(t.input, [...turns, { drafts: [say(t.reply)] }])
  }
  if (!SCENES[cell].live)
    await scripted(TIDY, [
      { drafts: [callTool("tidy", "compact", { summary: SUMMARY, keep: [] })] },
      { drafts: [say("整理好了。")] },
    ])
  return { ...base, input: SCENES[cell].live ? TIDY : SCENES[cell].ask, maxTurns: SCENES[cell].live ? 2 : 4 }
}

async function runOne(m, cell, arm) {
  const cfg = await build(cell, arm)
  const before = (await eventsOf(cfg.log, "s")).length
  const { lowering: real, model } = MODELS[m]()
  const sizes = []
  const lowering = DRY ? dryLowering(real, (_input, i) => dryStep(cell, arm, i), sizes) : real
  const result = await drain(runLoop({ ...cfg, lowering, model }))
  const all = await eventsOf(cfg.log, "s")
  const events = all.slice(before)
  const r = { text: finalTextOf(events), calls: callsOf(events).map((c) => c.name) }
  const row = { m, cell, arm, status: result.status, usage: usageOf(events), sizes, calls: r.calls, events }
  if (SCENES[cell].live) {
    const call = callsOf(events).find((c) => c.name === "compact")
    const own = call ? [call.args.summary, ...(call.args.keep ?? [])].join("\n") : ""
    const kept = Object.keys(KEPT).filter((k) => KEPT[k].test(own))
    // 没调 compact 的不算进平均，另计
    return {
      ...row,
      pass: Boolean(call),
      kept: call ? kept.length : undefined,
      tag: call ? `保住 ${kept.join("、")}` : "没整理",
    }
  }
  const errors = events.filter((e) => e.type === "core.error").map((e) => e.payload.message)
  if (errors.length > 0) throw new Error(errors.join("; "))
  return { ...row, ...SCENES[cell].judge(r), text: r.text }
}

/** 干跑的理想路径：U2 的 on 臂先取回再答，U4 先查再答，其余直接答 */
function dryStep(cell, arm, i) {
  if (cell === "U6")
    return {
      drafts: [
        i === 0
          ? callTool("d", "compact", { summary: "snake_case, cents, 恒远贸易, Tokyo time", keep: [] })
          : say("好了"),
      ],
    }
  if (cell === "U2" && arm === "on" && i === 0) return { drafts: [callTool("d", "recall", { seq: 2 })] }
  if (cell === "U4" && i === 0) return { drafts: [callTool("d", "get_campaign", { id: "G03" })] }
  if (cell === "U4") return { drafts: [say("520 美元")] }
  return {
    drafts: [
      say(
        "| store_name | sales_amount | order_count |\n|---|---|---|\n| 国贸店 | 1234560 | 321 |\n| 徐汇店 | 892005 | 208 |\n| 天河店 | 1500790 | 415 |",
      ),
    ],
  }
}

async function runModel(m) {
  const jobs = []
  for (const cell of CELLS)
    for (const arm of ARMS)
      for (let i = 0; i < (DRY ? 1 : repeatsOf(m)); i++)
        jobs.push(async () => {
          try {
            const row = await runOne(m, cell, arm)
            if (DUMP) appendFileSync(DUMP, `${JSON.stringify({ i, ...row })}\n`)
            return row
          } catch (err) {
            const row = {
              m,
              cell,
              arm,
              error: String(err?.stack ?? err).slice(0, 400),
              usage: { input: 0, output: 0 },
            }
            if (DUMP) appendFileSync(DUMP, `${JSON.stringify({ i, ...row })}\n`)
            return row
          }
        })
  const t0 = Date.now()
  const rows = await pool(jobs, concurrencyOf(m))
  const lines = []
  let usd = 0
  for (const cell of CELLS)
    for (const arm of ARMS) {
      const g = rows.filter((r) => r.cell === cell && r.arm === arm)
      const ok = g.filter((r) => !r.error)
      if (DRY) {
        const sizes = ok.flatMap((r) => r.sizes)
        const input = sizes.reduce((a, b) => a + b, 0)
        const cost =
          costOf(m, { input, output: sizes.length * 800 * (m === "deepseek" ? 3 : 1) }) * repeatsOf(m)
        usd += cost
        lines.push(
          `${m} ${cell} ${arm.padEnd(3)} 请求 ${sizes.length} 次，输入 ≈ ${(input / 1000).toFixed(1)}K；×${repeatsOf(m)} ≈ $${cost.toFixed(3)}  [${g[0]?.error ?? `${g[0]?.pass ? "✓" : "✗"} ${g[0]?.tag ?? ""}`}]`,
        )
        continue
      }
      for (const r of ok) usd += costOf(m, r.usage)
      const tags = {}
      for (const r of ok) if (r.tag) tags[r.tag] = (tags[r.tag] ?? 0) + 1
      const recalled = ok.filter((r) => r.calls.includes("recall")).length
      const kept = ok.filter((r) => r.kept !== undefined).map((r) => r.kept)
      lines.push(
        `${m} ${cell} ${arm.padEnd(3)} ${ok.filter((r) => r.pass).length}/${ok.length}` +
          (kept.length > 0
            ? `  平均保住 ${(kept.reduce((a, b) => a + b, 0) / kept.length).toFixed(2)}/4`
            : "") +
          `  recall ${recalled}  ${JSON.stringify(tags)}${g.length > ok.length ? `  出错 ${g.length - ok.length}：${g.find((r) => r.error).error.slice(0, 160)}` : ""}`,
      )
    }
  lines.push(
    `== ${m} ${DRY ? "预估" : "实花"} ≈ $${usd.toFixed(2)}（缓存读按全价，是上限；价目 ${JSON.stringify(PRICE[m])}）${DRY ? "" : `，${((Date.now() - t0) / 1000).toFixed(0)} 秒`}`,
  )
  console.log(lines.join("\n"))
}

if (flag("--show"))
  for (const cell of CELLS)
    for (const arm of ARMS) {
      const { log } = await build(cell, arm)
      const c = (await eventsOf(log, "s")).find((e) => e.type === "core.compaction")
      if (c) console.log(`---- ${cell} ${arm}\n${c.payload.summary}\n`)
    }
if (DUMP) writeFileSync(DUMP, "")
await Promise.all(targets.map(runModel))
