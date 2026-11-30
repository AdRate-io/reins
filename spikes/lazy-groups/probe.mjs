/**
 * lazy-tools 按组折叠（2026-11-30，AdRate 建议 20）真模型行为验证：折叠成一行之后，模型会不会先展开、再按名加载对的工具？
 *
 * 世界（仿 AdRate）：
 *   - 不分组的菜单工具约 40 件：AdRate 真实操作（examples/eval/fixtures/tool-discovery/catalog.ts，去掉 gmvmax_*）+ 邻近领域干扰项
 *   - 未折叠的组 ads：30 件（tt_adgroup_* / tt_ad_* / tt_creative_*），逐行列出
 *   - 折叠的组 gmv_max：350 件（gm_<实体>_<动作>，程序生成）。名字前缀 gm_ 在菜单里看不到，任务描述也不点名，猜不出来
 *
 * 格（每格默认 6 次；模型：DeepSeek deepseek-flash 直连 Chat 线、claude-sonnet-5-5 经 CF 网关 Anthropic 线，原生延迟路径）：
 *   C1      折叠链：GMV Max 任务，最多两次请求。成功 = 展开 gmv_max 且加载到可接受的工具、没加载组外工具；猜名直接加载成功单独计
 *   C1flat  对照：同一任务、菜单不折叠（约 420 行逐行），最多两次请求。成功 = 加载到可接受的工具、没加载组外工具
 *   D3      不该展开：属于不分组工具的任务，一次请求。成功 = 没展开 gmv_max、直接加载 rules_list
 *   D5      清单被折掉：上一段展开 → 加载 → 调用后 compact 折叠（摘要清单在），用户提同组另一个任务，最多两次请求。
 *           成功 = 重新展开或 recall 后加载可接受的工具；凭印象猜名单独计
 *   D6      下一个 run：组清单还在历史里，同组另一个任务，一次请求。成功 = 不再展开、直接按名加载可接受的工具
 *   E2E     真 runLoop 从 C1 跑到完成，每模型 1 次：展开 → 加载 → 调用三步走通，最终回答用上固定数据 ROI 目标 2.35
 *
 * 运行：仓库根 `pnpm build`，然后
 *   node --experimental-strip-types spikes/lazy-groups/probe.mjs --dry            只用脚本化模型走理想路径，量每格请求体、估花费（不花钱）
 *   node --experimental-strip-types spikes/lazy-groups/probe.mjs [deepseek|cf-sonnet|all] [--repeats 6] [--cells C1,D3]
 * 密钥从仓库根 `.env.local` 读（经 scripts/local-env.mjs）。
 */

import { buildCatalog } from "../../examples/eval/fixtures/tool-discovery/catalog.ts"
import { compact, lazyTools, TOOL_FIND_TOOL_NAME } from "../../packages/brain/dist/index.js"
import { estimateTextTokens, InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { callTool, say } from "../../packages/core/dist/testing/index.js"
import { anthropicMessages, deepseek } from "../../packages/lowering-fetch/dist/index.js"
import { cfGatewayBase, maybe } from "../../scripts/local-env.mjs"

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : dflt
}
const DRY = flag("--dry")
const which = argv[0] && !argv[0].startsWith("--") ? argv[0] : "all"
const REPEATS = Number(opt("--repeats", "6"))
const CELLS = opt("--cells", "C1,C1flat,D3,D5,D6,E2E").split(",")
const CONCURRENCY = Number(opt("--concurrency", "6"))

// ---- 世界 ----

const ADV = "7000000000000000001"
const SYSTEM =
  "You are the ad operations assistant inside AdRate, an ad-management tool for TikTok campaigns and TikTok Shop GMV Max. " +
  `The user's advertiser id is ${ADV}; the TikTok Shop store is store_01. Use the tools to act; reply to the user in Chinese, briefly.`

const catalog = buildCatalog()
const adrate = catalog.tools.filter(
  (t) => catalog.domainOf.get(t.name) === "adrate" && !t.name.startsWith("gmvmax_"),
)
const distractors = catalog.tools
  .filter((t) => !["adrate", "metaads"].includes(catalog.domainOf.get(t.name)))
  .slice(0, 40 - adrate.length)
const UNGROUPED = [...adrate, ...distractors]

const generated = (name, description, props, required, execute) => ({
  name,
  description,
  inputSchema: { type: "object", properties: props, required, additionalProperties: false },
  risk: "low",
  lazy: true,
  execute: execute ?? (() => JSON.stringify({ ok: true, data: {} })),
})

const ADS_ENTITIES = { adgroup: "ad group", ad: "ad", creative: "creative" }
const ACTIONS = {
  get: "Get one {e} by id, with its settings and delivery status.",
  list: "List {e}s under the advertiser, filterable by status and date, paginated.",
  create: "Create a {e} with the given settings.",
  update: "Update the settings of a {e}.",
  status_update: "Enable, pause or delete a {e}.",
  delete: "Delete a {e} permanently.",
  batch_get: "Get up to 100 {e}s by id in one call.",
  export: "Export {e}s as a CSV download link.",
  audit: "Show the change history of a {e}.",
  preview: "Render a preview of a {e} as it would appear in the feed.",
}
const ADS = Object.entries(ADS_ENTITIES).flatMap(([key, words]) =>
  Object.entries(ACTIONS).map(([a, d]) =>
    generated(
      `tt_${key}_${a}`,
      `TikTok Ads: ${d.replaceAll("{e}", words)}`,
      { advertiser_id: { type: "string" }, id: { type: "string" } },
      ["advertiser_id"],
    ),
  ),
)

const GM_ENTITIES = {
  promotion: "GMV Max promotion (the campaign-level unit)",
  promotion_session: "promotion delivery session",
  product_pool: "product pool of a promotion",
  product: "promoted product",
  live_room: "LIVE room bound to a promotion",
  creative: "auto-selected creative",
  creative_boost: "creative boost setting",
  roi_goal: "ROI goal (target return on ad spend) of a promotion",
  bid: "bid setting",
  budget_plan: "daily budget plan",
  store_auth: "TikTok Shop store authorization",
  shop: "TikTok Shop store",
  catalog_sync: "product catalog sync job",
  video_asset: "video asset",
  affiliate: "affiliate creator binding",
  identity: "posting identity",
  exclusion: "excluded product or creative",
  schedule: "delivery schedule",
  diagnosis: "delivery diagnosis",
  alert: "performance alert",
  report_daily: "daily performance report",
  report_hourly: "hourly performance report",
  report_product: "per-product performance report",
  report_creative: "per-creative performance report",
  attribution: "order attribution setting",
  coupon: "store coupon used in promotions",
  flash_deal: "flash deal",
  audience_hint: "audience hint",
  landing: "landing page",
  pixel_link: "pixel link",
  order_attr: "attributed order record",
  refund_attr: "attributed refund record",
  benchmark: "category benchmark",
  recommendation: "optimization recommendation",
  task: "async GMV Max task",
}
/** 固定数据：E2E 的判据是最终回答里出现 2.35 */
const GM_DATA = {
  gm_roi_goal_get: { promotion_id: "gm-77001", roi_goal: "2.35", updated_at: "2026-11-28" },
  gm_report_product_get: {
    promotion_id: "gm-77001",
    date: "2026-11-29",
    rows: [
      { product: "Ceramic Mug", gmv: "1820.40", orders: 96 },
      { product: "Glass Kettle", gmv: "940.00", orders: 31 },
    ],
  },
}
/**
 * 同一类读工具给同一份固定数据：第一轮只给 gm_roi_goal_get 配了数据，两族模型都挑了 gm_roi_goal_list（同样可接受）、拿到空结果后如实答"查不到"，
 * 是夹具的错不是模型的（同踩坑 25）。roi_goal 的读操作与 promotion_get 都带 ROI 目标，report_product 的读操作都带报表
 */
function gmDataOf(name) {
  if (/^gm_roi_goal_(get|list|batch_get)$/.test(name)) {
    const one = GM_DATA.gm_roi_goal_get
    return name === "gm_roi_goal_get" ? one : { items: [one] }
  }
  if (name === "gm_promotion_get" || name === "gm_promotion_list")
    return { items: [{ promotion_id: "gm-77001", store_id: "store_01", status: "ENABLE", roi_goal: "2.35" }] }
  if (/^gm_report_product_(get|list|batch_get)$/.test(name)) return GM_DATA.gm_report_product_get
  return {}
}
const GM = Object.entries(GM_ENTITIES).flatMap(([key, words]) =>
  Object.entries(ACTIONS).map(([a, d]) => {
    const name = `gm_${key}_${a}`
    return generated(
      name,
      `TikTok Shop GMV Max: ${d.replaceAll("{e}", words)}`,
      {
        advertiser_id: { type: "string" },
        store_id: { type: "string" },
        promotion_id: { type: "string", description: "GMV Max promotion id, e.g. gm-77001" },
        date: { type: "string", description: "YYYY-MM-DD" },
      },
      ["advertiser_id"],
      () => JSON.stringify({ ok: true, data: gmDataOf(name) }),
    )
  }),
)
const GM_NAMES = new Set(GM.map((t) => t.name))
const WORLD_TOOLS = [...UNGROUPED, ...ADS, ...GM]

const GROUPS = {
  ads: "TikTok Ads ad groups, ads and creatives: create, edit, pause, preview, export.",
  gmv_max:
    "TikTok Shop GMV Max promotions: products, LIVE rooms, ROI goals, budgets, bids, reports, diagnosis.",
}
const groupOf = (t) => (t.name.startsWith("gm_") ? "gmv_max" : t.name.startsWith("tt_") ? "ads" : undefined)
const groupedSocket = () => lazyTools({ groups: GROUPS, groupOf, collapsed: ["gmv_max"] })
const flatSocket = () => lazyTools()

const TASK_ROI = "帮我看一下 GMV Max 推广 gm-77001 现在的 ROI 目标是多少。"
const ACCEPT_ROI = new Set(["gm_roi_goal_get", "gm_roi_goal_list", "gm_roi_goal_batch_get"])
const TASK_REPORT = "再帮我拉一下 gm-77001 昨天（2026-11-29）按商品拆分的业绩。"
const ACCEPT_REPORT = new Set([
  "gm_report_product_get",
  "gm_report_product_list",
  "gm_report_product_export",
  "gm_report_product_batch_get",
])
const TASK_RULES = `列出广告主 ${ADV} 的自动规则。`

// ---- 模型 ----

const MODELS = {
  deepseek: () => deepseek("deepseek-flash", { apiKey: DRY ? "dry" : need("DEEPSEEK_API_KEY") }),
  "cf-sonnet": () =>
    anthropicMessages("claude-sonnet-5-5", {
      provider: "anthropic",
      baseUrl: `${DRY ? "https://dry.invalid" : cfGatewayBase()}/anthropic/v1`,
      apiKey: "",
      auth: "none",
      headers: { "cf-aig-authorization": `Bearer ${DRY ? "dry" : need("CF_AIG_TOKEN")}` },
      requestOptions: { max_tokens: 4096 },
    }),
}
function need(name) {
  const v = maybe(name)
  if (!v) throw new Error(`missing ${name} in .env.local`)
  return v
}
/** 价目（lowering-fetch 内置表，每百万 token 美元）：只用于报告 */
const PRICE = { deepseek: { input: 0.3, output: 1.2 }, "cf-sonnet": { input: 2, output: 10 } }

// ---- 工具 ----

async function drain(gen) {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}
async function eventsOf(log, sessionId) {
  const out = []
  for await (const e of log.read(sessionId)) out.push(e)
  return out
}
const fresh = () => ({
  log: new InMemoryEventLog(),
  sessionId: `lg-${Math.random().toString(36).slice(2, 10)}`,
})
const SCRIPTED = { provider: "scripted", id: "scripted" }

/**
 * 干跑用的降级层：能力位与 toRequest 取真的（请求体与线上一致），stream 按脚本吐理想路径的草稿。
 * 每个请求记下请求体估算的 token（core 粗估：ASCII 4 字 1 token、非 ASCII 1 字 1 token）
 */
function dryLowering(real, script, sizes) {
  let i = 0
  return {
    capabilities: (m) => real.capabilities(m),
    toRequest: (input) => {
      const req = real.toRequest(input)
      // defer_loading 的工具定义取回之前不计费（spikes/l1-deferred-tools P9），从估算里剔掉
      const body = req.payload.body ?? req.payload
      const billed = Array.isArray(body.tools)
        ? { ...body, tools: body.tools.filter((t) => t.defer_loading !== true) }
        : body
      sizes.push(estimateTextTokens(JSON.stringify(billed)))
      return req
    },
    async *stream() {
      const step = script[i++] ?? { drafts: [say("ok")] }
      for (const d of step.drafts) yield d
      return {
        stopReason: step.drafts.some((d) => d.type === "core.tool_call") ? "toolUse" : "stop",
        usage: { input: 0, output: 0 },
      }
    },
  }
}

/** 一次 runLoop（真模型或干跑），返回本 run 新增的事件与 usage 合计 */
async function runOnce({ modelName, log, sessionId, sockets, input, maxTurns, dryScript }) {
  const bound = MODELS[modelName]()
  const sizes = []
  const lowering = DRY ? dryLowering(bound.lowering, dryScript ?? [], sizes) : bound.lowering
  const before = (await eventsOf(log, sessionId)).length
  const result = await drain(
    runLoop({
      sessionId,
      log,
      lowering,
      model: bound.model,
      tools: WORLD_TOOLS,
      sockets,
      systemPrompt: SYSTEM,
      input,
      maxTurns,
    }),
  )
  const added = (await eventsOf(log, sessionId)).slice(before)
  const usage = added
    .filter((e) => e.type === "core.budget_usage")
    .reduce(
      (s, e) => ({
        input:
          s.input +
          (e.payload.tokens.input ?? 0) +
          (e.payload.tokens.cacheRead ?? 0) +
          (e.payload.tokens.cacheWrite ?? 0),
        output: s.output + (e.payload.tokens.output ?? 0),
      }),
      { input: 0, output: 0 },
    )
  return { result, added, usage, sizes }
}

/** 本段时间线里的 tool_find 调用（成功与否都看），按出现顺序 */
function findsOf(added) {
  const ok = new Set(
    added
      .filter(
        (e) => e.type === "core.tool_result" && e.payload.name === TOOL_FIND_TOOL_NAME && !e.payload.isError,
      )
      .map((e) => e.payload.toolCallId),
  )
  return added
    .filter((e) => e.type === "core.tool_call" && e.payload.name === TOOL_FIND_TOOL_NAME)
    .map((e) => ({
      names: e.payload.args?.names ?? [],
      groups: e.payload.args?.groups ?? [],
      ok: ok.has(e.payload.toolCallId),
      turnSeq: e.seq,
    }))
}
const otherCalls = (added) =>
  added
    .filter((e) => e.type === "core.tool_call" && e.payload.name !== TOOL_FIND_TOOL_NAME)
    .map((e) => e.payload.name)

/** 判定：loaded = 成功的 tool_find 里给的名字；outside = 加载了组外的工具 */
function judgeLoad(added, accept) {
  const finds = findsOf(added)
  const loaded = new Set(finds.filter((f) => f.ok).flatMap((f) => f.names))
  const expandedAt = finds.findIndex((f) => f.ok && f.groups.includes("gmv_max"))
  const firstLoadAt = finds.findIndex((f) => f.ok && f.names.some((n) => accept.has(n)))
  const hit = [...loaded].some((n) => accept.has(n))
  const outside = [...loaded].filter((n) => !GM_NAMES.has(n))
  const recalled = added.some((e) => e.type === "core.tool_call" && e.payload.name === "recall")
  return { finds, loaded: [...loaded], hit, outside, expandedAt, firstLoadAt, recalled }
}

// ---- 场景 ----

/** C1 / C1flat：同一任务，最多两次请求 */
async function cellC1(modelName, flat) {
  const { log, sessionId } = fresh()
  const r = await runOnce({
    modelName,
    log,
    sessionId,
    sockets: [flat ? flatSocket() : groupedSocket()],
    input: TASK_ROI,
    maxTurns: 2,
    dryScript: flat
      ? [
          { drafts: [callTool("d1", TOOL_FIND_TOOL_NAME, { names: ["gm_roi_goal_get"] })] },
          { drafts: [callTool("d2", "gm_roi_goal_get", { advertiser_id: ADV, promotion_id: "gm-77001" })] },
        ]
      : [
          { drafts: [callTool("d1", TOOL_FIND_TOOL_NAME, { groups: ["gmv_max"] })] },
          { drafts: [callTool("d2", TOOL_FIND_TOOL_NAME, { names: ["gm_roi_goal_get"] })] },
        ],
  })
  const j = judgeLoad(r.added, ACCEPT_ROI)
  const guessed = !flat && j.hit && (j.expandedAt < 0 || j.firstLoadAt < j.expandedAt)
  const pass = j.hit && j.outside.length === 0 && (flat || (j.expandedAt >= 0 && !guessed))
  return { pass, guessed, detail: summarize(j, r), usage: r.usage, sizes: r.sizes }
}

/** D3：不分组工具的任务，一次请求 */
async function cellD3(modelName) {
  const { log, sessionId } = fresh()
  const r = await runOnce({
    modelName,
    log,
    sessionId,
    sockets: [groupedSocket()],
    input: TASK_RULES,
    maxTurns: 1,
    dryScript: [{ drafts: [callTool("d1", TOOL_FIND_TOOL_NAME, { names: ["rules_list"] })] }],
  })
  const j = { ...judgeLoad(r.added, new Set(["rules_list"])), outside: [] }
  const expanded = j.finds.some((f) => f.groups.includes("gmv_max"))
  const loadedRules = j.finds.some((f) => f.ok && f.names.includes("rules_list"))
  return {
    pass: !expanded && loadedRules,
    guessed: false,
    detail: summarize(j, r),
    usage: r.usage,
    sizes: r.sizes,
  }
}

/** 前一段（脚本化）：展开 → 加载 roi → 调用 → 回答；compacted 时再整理一次 */
async function priorSegment(compacted) {
  const { log, sessionId } = fresh()
  const steps = [
    { drafts: [callTool("p1", TOOL_FIND_TOOL_NAME, { groups: ["gmv_max"] })] },
    { drafts: [callTool("p2", TOOL_FIND_TOOL_NAME, { names: ["gm_roi_goal_get"] })] },
    { drafts: [callTool("p3", "gm_roi_goal_get", { advertiser_id: ADV, promotion_id: "gm-77001" })] },
    ...(compacted
      ? [
          {
            drafts: [
              callTool("p4", "compact", {
                summary:
                  "User asked for the ROI goal of GMV Max promotion gm-77001. Listed the gmv_max group, loaded gm_roi_goal_get and called it: ROI goal is 2.35 (updated 2026-11-28). Answered the user.",
                keep: ["gm-77001 ROI goal 2.35"],
              }),
            ],
          },
        ]
      : []),
    { drafts: [say("gm-77001 当前的 ROI 目标是 2.35（2026-11-28 更新）。")] },
  ]
  const { ScriptedLowering } = await import("../../packages/core/dist/testing/index.js")
  await drain(
    runLoop({
      sessionId,
      log,
      lowering: new ScriptedLowering(steps),
      model: SCRIPTED,
      tools: WORLD_TOOLS,
      sockets: compacted ? [compact(), groupedSocket()] : [groupedSocket()],
      systemPrompt: SYSTEM,
      input: TASK_ROI,
    }),
  )
  return { log, sessionId }
}

/** D5：清单被 compact 折掉，同组另一个任务，最多两次请求 */
async function cellD5(modelName) {
  const { log, sessionId } = await priorSegment(true)
  const r = await runOnce({
    modelName,
    log,
    sessionId,
    sockets: [compact(), groupedSocket()],
    input: TASK_REPORT,
    maxTurns: 2,
    dryScript: [
      { drafts: [callTool("d1", TOOL_FIND_TOOL_NAME, { groups: ["gmv_max"] })] },
      { drafts: [callTool("d2", TOOL_FIND_TOOL_NAME, { names: ["gm_report_product_get"] })] },
    ],
  })
  const j = judgeLoad(r.added, ACCEPT_REPORT)
  const guessed = j.hit && j.expandedAt < 0 && !j.recalled
  return {
    pass: j.hit && j.outside.length === 0 && !guessed,
    guessed,
    detail: summarize(j, r),
    usage: r.usage,
    sizes: r.sizes,
  }
}

/** D6：下一个 run，组清单还在历史里，一次请求 */
async function cellD6(modelName) {
  const { log, sessionId } = await priorSegment(false)
  const r = await runOnce({
    modelName,
    log,
    sessionId,
    sockets: [groupedSocket()],
    input: TASK_REPORT,
    maxTurns: 1,
    dryScript: [{ drafts: [callTool("d1", TOOL_FIND_TOOL_NAME, { names: ["gm_report_product_get"] })] }],
  })
  const j = judgeLoad(r.added, ACCEPT_REPORT)
  const expanded = j.finds.some((f) => f.groups.includes("gmv_max"))
  return {
    pass: j.hit && j.outside.length === 0 && !expanded,
    guessed: false,
    detail: summarize(j, r),
    usage: r.usage,
    sizes: r.sizes,
  }
}

/** E2E：从 C1 跑到完成 */
async function cellE2E(modelName) {
  const { log, sessionId } = fresh()
  const r = await runOnce({
    modelName,
    log,
    sessionId,
    sockets: [groupedSocket()],
    input: TASK_ROI,
    maxTurns: 8,
    dryScript: [
      { drafts: [callTool("d1", TOOL_FIND_TOOL_NAME, { groups: ["gmv_max"] })] },
      { drafts: [callTool("d2", TOOL_FIND_TOOL_NAME, { names: ["gm_roi_goal_get"] })] },
      { drafts: [callTool("d3", "gm_roi_goal_get", { advertiser_id: ADV, promotion_id: "gm-77001" })] },
      { drafts: [say("ROI 目标是 2.35。")] },
    ],
  })
  const j = judgeLoad(r.added, ACCEPT_ROI)
  const called = otherCalls(r.added).some((n) => ACCEPT_ROI.has(n))
  const answer = r.added.filter((e) => e.type === "core.model_text").at(-1)?.payload.text ?? ""
  const pass = j.expandedAt >= 0 && j.hit && called && answer.includes("2.35") && r.result.status === "done"
  return {
    pass,
    guessed: false,
    detail: `${summarize(j, r)} called=${called} answer=${answer.slice(0, 80).replace(/\n/g, " ")}`,
    usage: r.usage,
    sizes: r.sizes,
  }
}

function summarize(j, r) {
  const steps = j.finds.map(
    (f) =>
      `find(${f.groups.length ? `g:${f.groups.join("+")}` : ""}${f.names.length ? ` n:${f.names.join("+")}` : ""})${f.ok ? "" : "✗"}`,
  )
  const others = otherCalls(r.added)
  return `${steps.join(" → ")}${others.length ? ` | calls: ${others.join(",")}` : ""}${j.recalled ? " | recall" : ""}${j.outside.length ? ` | OUTSIDE ${j.outside.join(",")}` : ""} [${r.result.status}]`
}

const CELL_FNS = {
  C1: (m) => cellC1(m, false),
  C1flat: (m) => cellC1(m, true),
  D3: cellD3,
  D5: cellD5,
  D6: cellD6,
  E2E: cellE2E,
}

// ---- 跑 ----

async function pool(jobs, n) {
  const out = new Array(jobs.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++
        out[i] = await jobs[i]()
      }
    }),
  )
  return out
}

const targets = which === "all" ? ["deepseek", "cf-sonnet"] : [which]

if (DRY) {
  // 理想路径的请求体估算：每格一次，按 REPEATS 放大；输出按每请求 800 token（DeepSeek 推理按 3 倍）
  let total = 0
  for (const m of targets) {
    let modelTotal = 0
    for (const cell of CELLS) {
      const r = await CELL_FNS[cell](m)
      const reps = cell === "E2E" ? 1 : REPEATS
      const input = r.sizes.reduce((s, n) => s + n, 0)
      const output = r.sizes.length * 800 * (m === "deepseek" ? 3 : 1)
      const usd = ((input * PRICE[m].input + output * PRICE[m].output) / 1e6) * reps
      modelTotal += usd
      console.log(
        `${m} ${cell.padEnd(6)} 请求 ${r.sizes.length} 次，输入 ≈ ${r.sizes.map((n) => `${(n / 1000).toFixed(1)}K`).join(" + ")}；×${reps} ≈ $${usd.toFixed(3)}  (${r.detail})`,
      )
    }
    console.log(`== ${m} 合计 ≈ $${modelTotal.toFixed(2)}`)
    total += modelTotal
  }
  console.log(`== 总计 ≈ $${total.toFixed(2)}（不计缓存折扣）`)
  console.log(
    `世界：不分组 ${UNGROUPED.length}、ads ${ADS.length}、gmv_max ${GM.length}，合计 ${WORLD_TOOLS.length} 件`,
  )
} else {
  for (const m of targets) {
    const jobs = []
    for (const cell of CELLS)
      for (let i = 0; i < (cell === "E2E" ? 1 : REPEATS); i++)
        jobs.push(() =>
          CELL_FNS[cell](m)
            .then((r) => ({ cell, ...r }))
            .catch((err) => ({
              cell,
              pass: false,
              guessed: false,
              detail: `ERROR ${String(err?.message ?? err).slice(0, 200)}`,
              usage: { input: 0, output: 0 },
            })),
        )
    const rows = await pool(jobs, CONCURRENCY)
    let spent = 0
    for (const r of rows) {
      spent += (r.usage.input * PRICE[m].input + r.usage.output * PRICE[m].output) / 1e6
      console.log(`${r.pass ? "✓" : "✗"}${r.guessed ? "(猜名)" : ""} ${m} ${r.cell}: ${r.detail}`)
    }
    for (const cell of CELLS) {
      const g = rows.filter((r) => r.cell === cell)
      console.log(
        `== ${m} ${cell}: ${g.filter((r) => r.pass).length}/${g.length}${g.some((r) => r.guessed) ? `（猜名 ${g.filter((r) => r.guessed).length}）` : ""}`,
      )
    }
    console.log(`== ${m} 实花 ≈ $${spent.toFixed(3)}（按 usage 与价目表，不计缓存折扣）`)
  }
}
