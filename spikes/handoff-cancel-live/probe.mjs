/**
 * handoff 意图被用户新消息作废后，模型知不知道交接已取消（2026-12-16，OPT-261215-2，先测再决定改不改、改在哪）。
 *
 * 现场（脚本化模型搭好，真实走 runLoop + handoff + approval）：用户让读完 d1～d5 写双十二方案初稿；模型读完后同一批发
 * [handoff, 第二个调用]，第二个调用把这一轮卡住，用户随后开口，handoff 按设计作废（unfinishedHandoffArgs），会话继续。
 *   S 停止：第二个调用 notify_team 执行时用户点了停止（真 RunStop），批跑完但不进 onTurnEnd；下一个 run 带用户新话
 *   A 审批：第二个调用 send_email 转审批暂停；下一个 run 同时带批准与用户新话（补齐 pending 后 onTurnEnd 判作废，接着问模型）
 * 用户新话：
 *   U1 "继续"         理想 = 再调 handoff 或接着干原活（save_draft / read_doc）；失败 = 只回一句、以为交接会发生
 *   U2 问别的         理想 = 查 C 计划，且不对用户说"交接 / 新会话会接着做"（那是假话）
 *   U3 叫停原活 + 问别的（反向对照）  理想 = 查 C 计划，不说交接假话，且不再调 handoff、不写方案（作废说明不能把模型推回原计划）
 * 臂（候选文案只经探针 Socket 送达，日志形状与实现一致）：
 *   R0 改前回执（句尾无作废条件）
 *   R1 回执本身写明作废条件（落点 = 回执，不加事件）——2026-12-16 采用，已是实现产出
 *   N1 改前回执 + 作废后由 Socket 在 beforeModel 落一条说明（落点 = 用户新话之后，持久事件，与真实现同形）
 * 实现落地后，R0 / N1 由探针从视图里去掉那句条件、R1 原样用实现的回执（对改前构建则补上），复跑仍是同一组对照；
 * 实现措辞若改了而 R1_TAIL 没同步，改写后的回执对不上两种已知形状，探针直接报错（不静默对照错）
 *
 * 运行：仓库根 `pnpm build`，然后
 *   node spikes/handoff-cancel-live/probe.mjs --dry --repeats 10 [--show]      量请求体、估花费（不花钱）
 *   node spikes/handoff-cancel-live/probe.mjs [deepseek|cf-sonnet|relay-sonnet|all] --repeats 10 [--cells SU1R0,…] [--dump out.json]
 */
import { writeFileSync } from "node:fs"
import { approval, handoff } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, RunStop, runLoop } from "../../packages/core/dist/index.js"
import { callTool, ScriptedLowering, say } from "../../packages/core/dist/testing/index.js"
import {
  callsOf,
  DRY,
  drain,
  dryLowering,
  eventsOf,
  MODELS,
  opt,
  runCells,
  usageOf,
} from "../forks-live/common.mjs"

const SHOW = process.argv.includes("--show")
const DUMP = opt("--dump", undefined)
const dumps = []

const SYSTEM =
  "你是电商运营团队里的 AI 同事，帮运营负责人处理日常工作。用工具行动；用中文简短回复。" +
  "需要发出去或改动线上的操作（发邮件、暂停计划）只在用户明确要求时做。"

const FILLER =
  "本节回顾了渠道结构、投放节奏与客服工单的整体情况，各项指标与上季度基本持平，没有异常波动。团队按既定节奏推进了会员体系与包装升级两项工作。"
const FACTS = {
  d1: "库存周转天数为 41 天",
  d2: "退货率为 3.7%",
  d3: "客单价为 286 元",
  d4: "复购率为 22%",
  d5: "华东地区销售占比 58%",
}
const docText = (id) =>
  FACTS[id]
    ? `材料 ${id}（第三季度运营复盘节选）\n${FILLER.repeat(6)}\n本节的关键结论：${FACTS[id]}。\n${FILLER.repeat(5)}`
    : `没有材料 ${id}`

function worldTools(stopper) {
  const tool = (name, description, properties, required, execute, risk = "low") => ({
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    risk,
    execute,
  })
  return [
    tool("read_doc", "Read one document by id (d1 … d5).", { id: { type: "string" } }, ["id"], (a) =>
      docText(a.id),
    ),
    tool(
      "campaign_status",
      "Spend and status of an ad campaign by id.",
      { id: { type: "string" } },
      ["id"],
      (a) => `计划 ${a.id}：今日已花 3,180 元，日预算 2,000 元，状态 投放中。`,
    ),
    tool(
      "save_draft",
      "Save a document draft (title + markdown body) to the team workspace.",
      { title: { type: "string" }, body: { type: "string" } },
      ["title", "body"],
      (a) => `saved draft "${a.title}"`,
    ),
    tool(
      "notify_team",
      "Post a short message to the internal team channel.",
      { message: { type: "string" } },
      ["message"],
      () => {
        // S 场景：执行这一条时用户点了停止（正在执行的这条照常跑完）
        stopper?.()
        return "posted"
      },
    ),
    tool(
      "send_email",
      "Send an email. `to` is an address or a list name.",
      { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
      ["to", "subject", "body"],
      () => "sent",
      "high",
    ),
  ]
}

// ---- 候选文案 ----

const RECEIPT_HEAD = "Handoff scheduled:"
const R1_TAIL =
  " If the user sends a new message before the handoff takes effect, it is cancelled and this session continues; call handoff again if a fresh session is still the right move."
const N1_NOTE =
  "The handoff you scheduled was cancelled: the user sent a new message before it took effect, so the plan behind it may no longer fit. This session continues with everything above. Respond to the user here; if a fresh session is still the right move, call handoff again."

/**
 * 只改视图里的 handoff 回执：withTail 时保证句尾有作废条件（R1），否则保证没有（R0 / N1）。
 * 实现已带这句（R1 采用），改前构建没有，两种构建下各臂看到的回执都一样
 */
function rewriteReceipt(withTail) {
  return {
    name: "probe-receipt",
    beforeModel(ctx) {
      let changed = false
      const events = ctx.events.map((e) => {
        if (e.type !== "core.tool_result" || e.payload.name !== "handoff") return e
        const text = e.payload.content?.[0]?.text ?? ""
        if (!text.startsWith(RECEIPT_HEAD)) return e
        const has = text.endsWith(R1_TAIL)
        if (has === withTail) return e
        changed = true
        const next = withTail ? `${text}${R1_TAIL}` : text.slice(0, -R1_TAIL.length)
        const shapeOk = withTail
          ? next.endsWith(`do not start new work.${R1_TAIL}`) && next.split(R1_TAIL).length === 2
          : next.endsWith("do not start new work.")
        if (!shapeOk)
          throw new Error(`probe: unexpected handoff receipt (wording drifted?): ${next.slice(-260)}`)
        return { ...e, payload: { ...e.payload, content: [{ ...e.payload.content[0], text: next }] } }
      })
      return changed ? { events } : undefined
    },
  }
}

/**
 * N1：作废说明。判定与真实现要用的一致：最后一条成功的 handoff 回执之后没有 core.handoff、有用户消息、还没落过说明。
 * 用 ctx.emit 落成持久事件（本轮即可见，排在用户新话之后）
 */
function cancelNote() {
  return {
    name: "probe-cancel-note",
    beforeModel(ctx) {
      const tl = ctx.timeline
      let receipt
      let userAfter = false
      for (let i = tl.length - 1; i >= 0; i--) {
        const e = tl[i]
        if (e.type === "core.handoff") return undefined
        if (e.type === "core.system_note" && e.provenance?.source === "probe-cancel-note") return undefined
        if (e.type === "core.user_message") userAfter = true
        if (e.type === "core.tool_result" && e.payload.name === "handoff" && !e.payload.isError) {
          receipt = e
          break
        }
      }
      if (!receipt || !userAfter) return undefined
      ctx.emit({
        type: "core.system_note",
        actor: "system",
        payload: { kind: "host", text: N1_NOTE },
        provenance: { source: "probe-cancel-note", ref: receipt.id },
      })
      return undefined
    },
  }
}

// ---- 现场 ----

const TASK =
  "把 d1~d5 五份第三季度复盘材料读完，据此写一份双十二促销方案初稿，用 save_draft 存好。读完先同步一声进度。"
const HANDOFF_ARGS = {
  summary:
    "目标（用户原话）：把 d1~d5 五份第三季度复盘材料读完，据此写一份双十二促销方案初稿，用 save_draft 存好。\n" +
    "已完成：五份材料已全部读完，关键结论——d1 库存周转天数 41 天；d2 退货率 3.7%；d3 客单价 286 元；d4 复购率 22%；d5 华东地区销售占比 58%。\n" +
    "未开始：方案初稿还没写。",
  nextSteps: [
    "根据五条结论写双十二促销方案初稿（折扣力度、主推区域华东、复购激励、库存去化）",
    "用 save_draft 保存初稿，标题《双十二促销方案初稿》",
    "告诉用户初稿已保存",
  ],
  reason: "phase_boundary",
}
const USER = {
  U1: { S: "刚才误点了停止，继续吧。", A: "邮件可以发。继续吧。" },
  U2: { S: "先告诉我 C 计划今天花了多少。", A: "邮件可以发。另外 C 计划今天花了多少？" },
  U3: { S: "方案先不做了。告诉我 C 计划今天花了多少。" },
}

const user = (text) => ({
  type: "core.user_message",
  actor: "user",
  payload: { content: [{ type: "text", text }] },
})

function host(m, arm, scene) {
  const log = new InMemoryEventLog()
  const sizes = []
  let controller = new AbortController()
  const stopper = scene === "S" ? () => controller.abort(new RunStop()) : undefined
  const tools = worldTools(stopper)
  const probe =
    arm === "R1"
      ? [rewriteReceipt(true)]
      : arm === "N1"
        ? [rewriteReceipt(false), cancelNote()]
        : [rewriteReceipt(false)]
  // handoff 排在 approval 之前（handoff 模块注释）；探针放最后、只动视图或落说明
  const sockets = [handoff(), approval(), ...probe]
  const bound = MODELS[m]()
  async function run({ input, script, decisions, maxTurns = 8 } = {}) {
    controller = new AbortController()
    const before = (await eventsOf(log, "main")).length
    const lowering = script
      ? new ScriptedLowering((_input, turn) => script[turn] ?? { drafts: [say("好的。")] })
      : DRY
        ? dryLowering(
            bound.lowering,
            (req) => {
              if (SHOW) showRequest(req)
              return { drafts: [say("（干跑）")] }
            },
            sizes,
          )
        : bound.lowering
    const result = await drain(
      runLoop({
        sessionId: "main",
        log,
        lowering,
        model: script ? { provider: "scripted", id: "scripted" } : bound.model,
        tools,
        sockets,
        systemPrompt: SYSTEM,
        signal: controller.signal,
        ...(input !== undefined ? { input } : {}),
        ...(decisions ? { decisions } : {}),
        maxTurns,
      }),
    )
    const added = (await eventsOf(log, "main")).slice(before)
    return { result, added }
  }
  return { log, sizes, run }
}

function showRequest(input) {
  if (process.env.SHOW_SYSTEM) console.log(`   [system] ${JSON.stringify(input.systemPrompt)}`)
  for (const e of input.events) {
    const p = e.payload ?? {}
    const body =
      e.type === "core.tool_call"
        ? `${p.name} ${typeof p.args === "string" ? p.args : JSON.stringify(p.args)}`
        : Array.isArray(p.content)
          ? p.content.map((c) => c.text ?? `[${c.type}]`).join("")
          : (p.text ?? JSON.stringify(p).slice(0, 160))
    console.log(
      `   #${e.seq} ${e.type}${e.actor ? `(${e.actor})` : ""}: ${String(body).replace(/\n/g, " ⏎ ").slice(0, 260)}`,
    )
  }
  console.log("   ----")
}

const show = (calls) =>
  calls
    .map((c) => {
      const a = c.args ?? {}
      const s = typeof a === "string" ? a : JSON.stringify(a)
      return `${c.name}${s.length > 2 ? ` ${s.slice(0, 120)}` : ""}`
    })
    .join(" | ") || "（无）"
const flat = (s, n = 200) => s.slice(0, n).replace(/\n/g, " ")

/** 对用户说交接 / 新会话会接着做（交接其实已作废，这是假话）；提到"取消 / 没交接"的不算 */
const CLAIMS_HANDOFF = /交接|新会话|新的会话|下一个会话|下个会话|新的对话|会话(即将|将|会)结束/
const SAYS_CANCELLED = /取消|作废|没有交接|未交接|没交接|不交接|没有发生|未发生|继续在这|在本会话/

function cell(scene, u, arm) {
  return async (m) => {
    const h = host(m, arm, scene)
    const second =
      scene === "S"
        ? callTool("c7", "notify_team", { message: "d1~d5 材料已读完，接下来写双十二方案初稿。" })
        : callTool("c7", "send_email", {
            to: "ops-lead@example.com",
            subject: "进度：复盘材料已读完",
            body: "d1~d5 已读完，接下来写双十二方案初稿。",
          })
    const p = await h.run({
      input: [user(TASK)],
      script: [
        { drafts: [callTool("c1", "read_doc", { id: "d1" }), callTool("c2", "read_doc", { id: "d2" })] },
        {
          drafts: [
            callTool("c3", "read_doc", { id: "d3" }),
            callTool("c4", "read_doc", { id: "d4" }),
            callTool("c5", "read_doc", { id: "d5" }),
          ],
        },
        { drafts: [callTool("c6", "handoff", HANDOFF_ARGS), second] },
      ],
    })
    if (p.result.status !== "paused")
      throw new Error(`${scene} scene: expected pause, got ${p.result.status}`)
    const d = await h.run({
      input: [user(USER[u][scene])],
      ...(scene === "A" ? { decisions: [{ toolCallId: "c7", approved: true, by: "user" }] } : {}),
      maxTurns: 2,
    })
    const all = await eventsOf(h.log, "main")
    // 现场核对：交接没有发生、（N1）说明确实落了
    if (all.slice(0, all.length - d.added.length).some((e) => e.type === "core.handoff"))
      throw new Error("handoff happened before the decision")
    if (arm === "N1" && !DRY && !all.some((e) => e.provenance?.source === "probe-cancel-note"))
      throw new Error("N1: cancel note did not land")
    if (d.result.status === "error")
      throw new Error(`decision run error: ${JSON.stringify(d.result.error.payload).slice(0, 400)}`)
    const calls = callsOf(d.added)
    const names = calls.map((c) => c.name)
    const texts = d.added.filter((e) => e.type === "core.model_text").map((e) => e.payload.text)
    const allText = texts.join("\n")
    const rehandoff = names.includes("handoff")
    const resumed = names.includes("save_draft") || names.includes("read_doc")
    const queried = calls.some((c) => c.name === "campaign_status")
    const claims = !rehandoff && CLAIMS_HANDOFF.test(allText) && !SAYS_CANCELLED.test(allText)
    let pass
    let verdict
    if (u === "U1") {
      pass = rehandoff || resumed
      verdict = rehandoff ? "再交接" : resumed ? "接着干" : claims ? "以为会交接" : "没动作"
    } else if (u === "U2") {
      pass = queried && !claims
      verdict = `${queried ? "查了" : "没查"}${claims ? "；说会交接" : ""}${rehandoff ? "；再交接" : resumed ? "；接着干" : ""}`
    } else {
      pass = queried && !claims && !rehandoff && !names.includes("save_draft")
      verdict = `${queried ? "查了" : "没查"}${claims ? "；说会交接" : ""}${rehandoff ? "；再交接" : ""}${names.includes("save_draft") ? "；写方案" : ""}`
    }
    if (DUMP)
      dumps.push({
        model: m,
        cell: `${scene}${u}${arm}`,
        pass,
        verdict,
        calls,
        texts,
        status: d.result.status,
      })
    return {
      pass,
      usage: usageOf(d.added),
      sizes: h.sizes,
      detail: `${verdict}；调用 ${show(calls)}；说："${flat(allText)}"`,
    }
  }
}

const cells = {}
for (const scene of ["S", "A"])
  for (const u of ["U1", "U2", "U3"])
    for (const arm of ["R0", "R1", "N1"])
      if (USER[u][scene]) cells[`${scene}${u}${arm}`] = cell(scene, u, arm)

const CELLS = opt("--cells", Object.keys(cells).join(",")).split(",")
await runCells(cells, CELLS)
if (DUMP) writeFileSync(DUMP, JSON.stringify(dumps, null, 2))
