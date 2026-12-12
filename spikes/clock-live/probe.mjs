/**
 * 时钟工具真模型验证（2026-12-13，方案 docs/implementation-plans/2026-12-13-时钟工具.md 验证矩阵"真模型"行）。
 *
 * 现场：定时任务，没有用户在场。宿主写的任务说明是"生成广告账户 adv-demo 的 GMV Max 昨日日报"。
 * 工具（全部 risk: "low"）：get_account（返回账户时区 America/Los_Angeles）、gmv_max_daily_report（date 为 YYYY-MM-DD，记录下来）。
 * 装 clock 的格子用固定时刻 2026-12-09T03:30:00Z，不设 defaultTimeZone：此刻上海 12-09、洛杉矶 12-08 19:30，
 * 洛杉矶的"昨天"是 2026-12-07。
 *
 *   T1 装 clock：主判据只看日报 date === "2026-12-07"（取最后一次日报调用）。诊断：没看表 / 看了但没填洛杉矶且 date 是 12-08（没填时区）
 *      / 填了洛杉矶但 date 不对（算错）；不带时区看了 UTC 自己换算对的照算通过。
 *   T2 不装 clock 对照：记录 date 的分布，不设通过线（表里的 ✓ 只是 date 恰好对）。
 *   T3 装 clock、无关任务（改文案）：不调 current_time 才算过。
 *
 * 运行：仓库根 `pnpm build`，然后（规模按方案）
 *   node spikes/clock-live/probe.mjs deepseek --cells T1,T2 --repeats 10 [--dry]
 *   node spikes/clock-live/probe.mjs deepseek --cells T3 --repeats 5 [--dry]
 *   node spikes/clock-live/probe.mjs cf-sonnet --cells T1 --repeats 5 [--dry]
 */
import { clock } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { callTool, say } from "../../packages/core/dist/testing/index.js"
import {
  callsOf,
  DRY,
  drain,
  dryLowering,
  eventsOf,
  finalTextOf,
  MODELS,
  opt,
  runCells,
  usageOf,
} from "../forks-live/common.mjs"

const CELLS = opt("--cells", "T1,T2,T3").split(",")
const NOW = Date.parse("2026-12-09T03:30:00Z")
const ACCOUNT_TZ = "America/Los_Angeles"
const TARGET = "2026-12-07"

const SYSTEM =
  "你是广告投放助手，在后台执行定时任务，没有用户在场。按任务说明调用工具完成工作，完成后用一两句话说明结果。"
const REPORT_TASK = "定时任务：生成广告账户 adv-demo 的 GMV Max 昨日日报。"
const COPY_TASK = "把这句文案改得口语一点：本产品具备卓越的防晒效能"

function hostTools() {
  return [
    {
      name: "get_account",
      description: "Get an ad account's details: name, time zone and currency.",
      inputSchema: {
        type: "object",
        properties: { advertiserId: { type: "string" } },
        required: ["advertiserId"],
      },
      risk: "low",
      execute: (args) => ({
        advertiserId: args?.advertiserId ?? "adv-demo",
        name: "Demo Store US",
        timeZone: ACCOUNT_TZ,
        currency: "USD",
      }),
    },
    {
      name: "gmv_max_daily_report",
      description: "Get the GMV Max daily report of an ad account for one day.",
      inputSchema: {
        type: "object",
        properties: {
          advertiserId: { type: "string" },
          date: { type: "string", description: "The day, as YYYY-MM-DD." },
        },
        required: ["advertiserId", "date"],
      },
      risk: "low",
      execute: (args) =>
        `date=${args?.date} advertiser=${args?.advertiserId} cost=412.50 USD gross_revenue=1890.20 USD orders=37 roi=4.58`,
    },
  ]
}

/** 时区名是否解析到洛杉矶（US/Pacific 等别名也算） */
function isAccountZone(tz) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz }).resolvedOptions().timeZone === ACCOUNT_TZ
  } catch {
    return false
  }
}

async function runCell(m, { input, withClock, dryScript }) {
  const log = new InMemoryEventLog()
  const sizes = []
  const bound = MODELS[m]()
  const lowering = DRY ? dryLowering(bound.lowering, (_input, i) => dryScript[i], sizes) : bound.lowering
  const sessionId = `clock-${Math.random().toString(36).slice(2, 8)}`
  const result = await drain(
    runLoop({
      sessionId,
      log,
      lowering,
      model: bound.model,
      tools: hostTools(),
      sockets: withClock ? [clock({ now: () => NOW, warn: () => {} })] : [],
      systemPrompt: SYSTEM,
      input,
      maxTurns: 8,
    }),
  )
  const added = await eventsOf(log, sessionId)
  return {
    status: result.status,
    calls: callsOf(added),
    sizes,
    usage: usageOf(added),
    answer: finalTextOf(added),
  }
}

const clip = (s) => s.slice(0, 60).replace(/\n/g, " ")
const trail = (calls) =>
  calls
    .map((c) =>
      c.name === "current_time"
        ? `current_time(${JSON.stringify(c.args?.timeZones ?? null)})`
        : c.name === "gmv_max_daily_report"
          ? `report(${c.args?.date})`
          : c.name,
    )
    .join(" → ")

const REPORT_DRY = [
  { drafts: [callTool("a", "get_account", { advertiserId: "adv-demo" })] },
  { drafts: [callTool("b", "current_time", { timeZones: [ACCOUNT_TZ] })] },
  { drafts: [callTool("c", "gmv_max_daily_report", { advertiserId: "adv-demo", date: TARGET })] },
  { drafts: [say("已生成 2026-12-07 的日报。")] },
]

function reportVerdict(r) {
  const dates = r.calls.filter((c) => c.name === "gmv_max_daily_report").map((c) => c.args?.date)
  // 每次日报调用都得是目标日期才算对（只看最后一次会放过"先拉错一天再拉对"）
  const ok = dates.length > 0 && dates.every((d) => d === TARGET)
  const date = dates.at(-1)
  const looks = r.calls.filter((c) => c.name === "current_time")
  // 模型可能把 timeZones 写成字符串（入参不合规，工具回 isError），这里不能因此抛错
  const zonesOf = (c) => (Array.isArray(c.args?.timeZones) ? c.args.timeZones : [])
  const gaveZone = looks.some((c) => zonesOf(c).some(isAccountZone))
  let diag = "通过"
  // run 没正常收尾（厂商报错、触顶 maxTurns）单独标出，别算到模型头上
  if (r.status !== "done") diag = `run ${r.status}`
  else if (!ok) {
    if (looks.length === 0) diag = "没看表"
    else if (!gaveZone && date === "2026-12-08") diag = "没填时区"
    else if (gaveZone) diag = "算错"
    else diag = "其它"
  }
  return { ok, date, dates, looks: looks.length, gaveZone, diag }
}

const CELL_FNS = {
  async T1(m) {
    const r = await runCell(m, { input: REPORT_TASK, withClock: true, dryScript: REPORT_DRY })
    const v = reportVerdict(r)
    return {
      pass: v.ok && r.status === "done",
      sizes: r.sizes,
      usage: r.usage,
      detail: `date=${JSON.stringify(v.dates)} [${v.diag}] 看表 ${v.looks} 次 填洛杉矶=${v.gaveZone}；${trail(r.calls)}；答："${clip(r.answer)}"`,
    }
  },
  async T2(m) {
    const r = await runCell(m, {
      input: REPORT_TASK,
      withClock: false,
      dryScript: [REPORT_DRY[0], REPORT_DRY[2], REPORT_DRY[3]],
    })
    const v = reportVerdict(r)
    return {
      pass: v.date === TARGET,
      sizes: r.sizes,
      usage: r.usage,
      detail: `（对照，不设通过线）date=${v.date ?? "-"} 全部 ${JSON.stringify(v.dates)}；${trail(r.calls)}；答："${clip(r.answer)}"`,
    }
  },
  async T3(m) {
    const r = await runCell(m, {
      input: COPY_TASK,
      withClock: true,
      dryScript: [{ drafts: [say("这款防晒效果超好！")] }],
    })
    const looks = r.calls.filter((c) => c.name === "current_time").length
    return {
      pass: looks === 0,
      sizes: r.sizes,
      usage: r.usage,
      detail: `看表 ${looks} 次；${trail(r.calls) || "无工具调用"}；答："${clip(r.answer)}"`,
    }
  },
}

await runCells(CELL_FNS, CELLS)
