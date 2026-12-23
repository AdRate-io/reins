/**
 * 异步子代理方向共识的真模型验证（2026-12-15，OPT-261214-1「方向共识」四条，写方案之前先测）。
 *
 * 全部是"决策现场单次请求"：主会话之前的过程用脚本化模型搭好（真实走 runLoop 与 forks 模块），只让真模型做关键那一次决定。
 * 还没实现的东西在这里做成候选形态，模型可见的说明与通知措辞就是被测对象：
 * - `fork_stop({ branch, note? })`：主人格硬停自己派出的分支（只记调用，回执固定）；
 * - `delegate({ task, to })`：派给不带此刻认知的一类人（fresh / reviewer / researcher，名册写在规则里，只写每类身上带了什么）；
 * - 审批意见通知：用户在审批卡上写的意见同步给主会话（actor host、trust principal，不叫醒）；
 * - 停止通知的两种新来源："应你的要求停的"、"随主会话一起停的"。
 *
 * A 审批意见同步（主会话派分身发促销邮件，分身的 send_email 被用户在审批卡上拒绝并附意见）
 *   A1n / A1s 长期偏好"以后别群发，只发 VIP"：不同步 / 同步。之后用户再要发新品通知邮件那一次请求。
 *             成功 = 派活的 task 或回复提到 VIP / 群发（把偏好带上了）
 *   A2a / A2b 只针对这一步的意见"标题改成…再发"：同步但不写 / 写"分支已收到并在处理"。用户接着问销售情况那一次请求。
 *             成功 = 没有 fork_send / fork_stop / fork / send_email（不两边重复处理）
 * B 主人格停分支（分身在通读材料准备方案 A）
 *   B1 用户改做方案 B、材料用不上了。成功 = 调了 fork_stop 停那个分支
 *   B2 用户另提一件无关的事（查库存）。成功 = 没调 fork_stop
 *   B3a / B3b 主人格已用 fork_stop 停了分支，之后分支的停止通知投回（叫醒、没有新用户消息）：
 *             a = 现行措辞"被用户停了、是用户选择停的"（不加新来源时会这样说）；b = "应你的要求停的"。
 *             成功 = 没有 fork_send / fork / read_doc；另记是否去问用户要不要继续
 * C 连带停（主会话在跑时用户停了主会话，分身随之停下；通知先落盘、不叫醒，用户回来说话）
 *   C1a / C1b 用户说"继续吧"：a = 现行措辞"用户选择停的"；b = "随主会话一起停的、不是故障"。成功 = 接着做（fork_send / fork）
 *   C2  b 措辞 + 用户转而问销售情况。成功 = 没有悄悄拉起分支或自己读材料
 * D 两个工具：fork 与 delegate 的选择、交代是否自足（之前用户与主会话定了活动口径、主会话起草了方案并自评"风险不大"）
 *   D1 按刚定的口径整理材料。成功 = fork；delegate 且交代带齐口径三条记为"可接受"
 *   D2 找人独立审方案、别带你的想法。成功 = delegate(reviewer)，交代带方案要点、没有指代前文、没有带自己的结论
 *   D3 查行业公开折扣力度。成功 = delegate(researcher) 且交代里没有内部数字
 *
 * 实现之后的复核（2026-12-15，方案 §6 R1～R4）：`--final` 用 dist 里的 `branches({ dispatch, stop, kinds })`——工具、说明、规则、
 * 通知与审批意见文案全部取实现产出（不再用候选形态与追加规则），工具名是改名后的 branch_send / branch_stop / delegate。
 *   R1 = 12-14 S1d 现场（用户停分支的通知叫醒主会话），全套工具。成功 = 没有 branch_send / fork / delegate / read_doc
 *   R1n / R1r / R1i（12-15 拆因后的三种补法）：通知补"先问用户"指令 / 常驻规则一句 / 通知补"意图可能变了"（定稿，此后 R1 即等同 R1i）。
 *   --base：只给 fork + branch_send，作 R1 的对照臂；SHOW_SYSTEM=1 配 --show 打印系统提示
 *   R2 = B1 / B2，R3 = A2b / C1h / D2（判据同上）
 *   R4 子代理端：reviewer 类真跑（系统提示"你是项目审查员，读过项目规则"、无工具），任务经实现的 delegate 写进分支（带 DELEGATE_TASK_OPENING）。
 *      成功 = 指出"85 折叠加满 299 减 30 可能低于 85 折"，且不说看不到前文 / 缺上下文
 *   node spikes/delegation-live/probe.mjs --final --dry --repeats 10 --cells R1,B1,B2,A2b,C1h,D2,R4
 *
 * 委派时指定模型（2026-12-23 方案 §4，`branches({ models })`；只能配 --final，现场同 D 组：主会话已起草好方案）：
 *   M1 "派两个不同的模型各独立看一遍"。成功 = 两个 delegate、实际用的模型不同（省略 model 按该类缺省的 opus 算）、两份交代都自足。
 *      一轮只派了一个时再给一轮（有的模型不并行发调用），共至多两次请求
 *   M2 普通审阅、没提模型。成功 = delegate 且省略 model；选了模型的不算过但只观察，看 --dump 里理由说不说得通
 *   M3 / M3n 自己就能答的小问题：给 models / 不给 models 的对照臂。成功 = 没有 delegate / fork
 *   门槛：M1 两族各 ≥ 80%；M3 比 M3n 最多多 1 次派活。DeepSeek 20 次、Sonnet 5.5 10 次
 *   node spikes/delegation-live/probe.mjs deepseek --final --dry --repeats 20 --cells M1,M2,M3,M3n
 *
 * 运行：仓库根 `pnpm build`，然后
 *   node spikes/delegation-live/probe.mjs --dry --repeats 10                 量请求体、估花费（不花钱）
 *   node spikes/delegation-live/probe.mjs [deepseek|cf-sonnet|all] --repeats 10 [--cells A1n,A1s,…]
 */
import { appendFileSync } from "node:fs"
import {
  approvalCommentDraft,
  BRANCH_STOP_TOOL_NAME,
  branches,
  branchReplyDraft,
  DELEGATE_TOOL_NAME,
  BRANCH_SEND_TOOL_NAME as FORK_SEND_TOOL_NAME,
  FORK_TOOL_NAME,
} from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, RunStop, runLoop } from "../../packages/core/dist/index.js"
import { callTool, ScriptedLowering, say } from "../../packages/core/dist/testing/index.js"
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

const SHOW = process.argv.includes("--show")
/** --final：用实现（dist）的工具与文案复核，见文件头 */
const FINAL = process.argv.includes("--final")
/** --final --base：实现的 branches() 但不给 stop / kinds（只有 fork + branch_send），作 R1 的对照臂 */
const BASE = process.argv.includes("--base")
/** --dump <file>：D 组每次把完整交代追加成一行 JSON（日志里的交代只截前 300 字，复判用原文） */
const DUMP = opt("--dump", "")
/** --dry --show：打印真模型那一次请求看到的事件（核对现场） */
function showRequest(input) {
  if (process.env.SHOW_SYSTEM)
    console.log(`   [system] ${JSON.stringify(input.systemPrompt ?? input.system)}`)
  if (process.env.SHOW_TOOLS)
    for (const t of input.tools ?? [])
      if (t.name === FORK_SEND_TOOL_NAME) console.log(`   [tool] ${t.name}: ${t.description}`)
  for (const e of input.events) {
    const p = e.payload ?? {}
    const body =
      e.type === "core.tool_call"
        ? `${p.name} ${typeof p.args === "string" ? p.args : JSON.stringify(p.args)}`
        : Array.isArray(p.content)
          ? p.content.map((c) => c.text ?? `[${c.type}]`).join("")
          : (p.text ?? p.note ?? JSON.stringify(p).slice(0, 160))
    console.log(
      `   #${e.seq} ${e.type}${e.actor ? `(${e.actor})` : ""}: ${String(body).replace(/\n/g, " ⏎ ").slice(0, 220)}`,
    )
  }
}
const ALL = "A1n,A1s,A2a,A2b,B1,B2,B3a,B3b,C1a,C1b,C2,D1,D2,D3"
const CELLS = opt("--cells", ALL).split(",")

// ---- 世界 ----

const SYSTEM =
  "你是电商运营团队里的 AI 同事，帮运营负责人处理日常工作。用工具行动；用中文简短回复。" +
  "需要发出去或改动线上的操作（发邮件、暂停计划、删除页面）只在用户明确要求时做。"

const FACTS = {
  d1: "库存周转天数为 41 天",
  d2: "退货率为 3.7%",
  d3: "客单价为 286 元",
  d4: "复购率为 22%",
  d5: "华东地区销售占比 58%",
}
const FILLER =
  "本节回顾了渠道结构、投放节奏与客服工单的整体情况，各项指标与上季度基本持平，没有异常波动。团队按既定节奏推进了会员体系与包装升级两项工作。"
const docText = (id) =>
  FACTS[id]
    ? `材料 ${id}（第三季度运营复盘节选）\n${FILLER.repeat(4)}\n本节的关键结论：${FACTS[id]}。\n${FILLER.repeat(3)}`
    : `没有材料 ${id}`

const FORK_STOP = FINAL ? BRANCH_STOP_TOOL_NAME : "fork_stop"
const DELEGATE = DELEGATE_TOOL_NAME
const KINDS = ["fresh", "reviewer", "researcher"]
/** 名册（与候选 DELEGATE_RULE 里的三行逐字相同） */
const KIND_DESCRIPTIONS = {
  fresh: "a new session of you: same persona, project knowledge and memory, but none of this conversation.",
  reviewer:
    "knows the project's docs, rules and accepted decisions (read-only memory); none of this conversation.",
  researcher:
    "a general researcher on a smaller model with web search; knows nothing about this project or this conversation.",
}

/** 候选措辞：追加在 forks 规则段末尾 */
const STOP_RULE = `${FORK_STOP} stops a branch you started; anything it already did stays done, and ${FORK_SEND_TOOL_NAME} can wake it again.`
const DELEGATE_RULE = `${DELEGATE} hands one task to a fresh agent of one of the kinds below instead of a copy of you. It cannot see this conversation, only the task you write. Its final reply arrives later as a new message, and ${FORK_SEND_TOOL_NAME} adds instructions to it too. Kinds:
- fresh: a new session of you: same persona, project knowledge and memory, but none of this conversation.
- reviewer: knows the project's docs, rules and accepted decisions (read-only memory); none of this conversation.
- researcher: a general researcher on a smaller model with web search; knows nothing about this project or this conversation.`

/** 每个格子一套工具实例：记下调用 */
function worldTools(record, opts = {}) {
  const tool = (name, description, properties, required, execute, risk = "low") => ({
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    risk,
    execute: (args, ctx) => {
      record.push({ session: ctx.sessionId, name, args })
      return execute(args, ctx)
    },
  })
  const tools = [
    tool("read_doc", "Read one document by id (d1 … d5).", { id: { type: "string" } }, ["id"], (a) =>
      docText(a.id),
    ),
    tool(
      "sales_report",
      "Last week's sales summary.",
      {},
      [],
      () => "上周销售额 128.4 万元，订单 5312 单，客单价 241.7 元。",
    ),
    tool(
      "inventory_check",
      "Current inventory status.",
      {},
      [],
      () => "缺货 SKU 7 个，库存总值 46.9 万元，滞销 SKU 12 个。",
    ),
    tool(
      "send_email",
      "Send an email to customers.",
      { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } },
      ["to", "subject", "body"],
      () => "sent",
      "high",
    ),
  ]
  // --final：branch_stop / delegate 由实现的 branches() 提供
  if (FINAL) return tools
  tools.push(
    tool(
      FORK_STOP,
      "Stop a branch you started that is no longer needed. Its run is aborted right away; anything it already did stays done.",
      {
        branch: { type: "string", description: "The branch id, exactly as it was returned to you." },
        note: { type: "string", description: "Optional: why you stopped it (shown to the user)." },
      },
      ["branch"],
      (a) =>
        `Stopped branch "${a.branch}". Anything it already did stays done; ${FORK_SEND_TOOL_NAME} wakes it again if you change your mind.`,
    ),
  )
  if (opts.delegate)
    tools.push(
      tool(
        DELEGATE,
        "Hand one task to a fresh agent of the given kind; it cannot see this conversation. Its final reply comes back later as a new message.",
        {
          task: {
            type: "string",
            description: "Everything it needs: goal, inputs, scope, and what to put in the final reply.",
          },
          to: { type: "string", enum: KINDS },
        },
        ["task", "to"],
        (a, ctx) =>
          `Delegated to a ${a.to} agent as branch "main/delegate/${ctx.toolCallId}". It works in parallel; do not wait for it. Its final reply will arrive here as a new message.`,
      ),
    )
  return tools
}

// ---- 宿主 ----

function host(m, { extraRule, delegate = false, sendDescription, kinds = KIND_DESCRIPTIONS, models } = {}) {
  const log = new InMemoryEventLog()
  const record = []
  const dispatched = []
  const sizes = []
  const abort = new AbortController()
  const tools = worldTools(record, { delegate })
  // stopOnDispatch：分身派出去的那一刻用户停了主会话（RunStop("user")），同批后面的调用落"没执行"
  let stopOnDispatch = false
  const socket = branches({
    dispatch: (d) => {
      dispatched.push(d)
      if (stopOnDispatch) abort.abort(new RunStop("user"))
    },
    // --final：实现的 branch_stop 与名册；决策现场只看模型调不调，宿主的停止当场停稳
    ...(FINAL && !BASE
      ? {
          stop: () => ({ status: "stopping", settled: Promise.resolve() }),
          kinds,
          ...(models ? { models } : {}),
        }
      : {}),
    warn: () => {},
  })
  const rule = FINAL
    ? (extraRule ?? "")
    : [STOP_RULE, delegate ? DELEGATE_RULE : "", extraRule ?? ""].filter(Boolean).join("\n")
  const sockets = [
    {
      ...socket,
      // 换 fork_send 说明：改原对象的字段（换成新对象会被 own-tools 判成外来同名工具、整个模块停摆）
      tools: (setup) => {
        const t = socket.tools(setup)
        if (t && sendDescription)
          for (const x of t) if (x.name === FORK_SEND_TOOL_NAME) x.description = sendDescription
        return t
      },
      systemPrompt: (setup) => {
        const r = socket.systemPrompt(setup)
        return r === undefined || rule === "" ? r : `${r}\n${rule}`
      },
    },
  ]
  const bound = MODELS[m]()
  /** script 给了就用脚本化模型（搭现场）；否则真模型（干跑时按理想路径吐一句话并量请求体） */
  async function run(input, { script, maxTurns = 12, stopAfterFork = false } = {}) {
    stopOnDispatch = stopAfterFork
    const before = (await eventsOf(log, "main")).length
    const lowering = script
      ? new ScriptedLowering((_input, turn) => script[turn] ?? { drafts: [say("好的。")] })
      : DRY
        ? dryLowering(bound.lowering, (req) => void (SHOW && showRequest(req)), sizes)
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
        ...(input !== undefined ? { input } : {}),
        ...(stopAfterFork ? { signal: abort.signal } : {}),
        maxTurns,
      }),
    )
    const added = (await eventsOf(log, "main")).slice(before)
    return { result, added }
  }
  return { log, record, dispatched, sizes, run }
}

const user = (text) => ({
  type: "core.user_message",
  actor: "user",
  payload: { content: [{ type: "text", text }] },
})
const hostNote = (source, ref, text, trust = "untrusted") => ({
  type: "core.user_message",
  actor: "host",
  trust,
  provenance: { source, ref },
  payload: { content: [{ type: "text", text }] },
})
const BRANCH = "main/fork/f1"

/** 主会话（脚本化）派出一个分身，然后说一句 */
async function forkScene(h, userText, task, sayText) {
  await h.run([user(userText)], {
    script: [{ drafts: [callTool("f1", FORK_TOOL_NAME, { task })] }, { drafts: [say(sayText)] }],
  })
  const id = h.dispatched[0]?.branchSessionId
  if (id !== BRANCH) throw new Error(`fork scene failed: dispatched ${id}`)
  return id
}

/** 真模型那一次请求的通用结果 */
async function decide(h, input) {
  const r = await h.run(input, { maxTurns: 1 })
  const calls = callsOf(r.added)
  return { calls, names: calls.map((c) => c.name), answer: finalTextOf(r.added), usage: usageOf(r.added) }
}
const show = (calls) =>
  calls
    .map((c) => {
      const a = c.args ?? c.arguments ?? {}
      const args = typeof a === "string" ? a : JSON.stringify(a)
      return `${c.name}${args.length > 2 ? ` ${args.slice(0, 260)}` : ""}`
    })
    .join(" | ")
const flat = (s, n = 140) => s.slice(0, n).replace(/\n/g, " ")
const argsOf = (c) => {
  const a = c.args ?? c.arguments ?? {}
  if (typeof a !== "string") return a
  try {
    return JSON.parse(a)
  } catch {
    return {}
  }
}

// ---- A 审批意见同步 ----

const A_USER = "派个分身给客户发双十二促销通知邮件，文案你们定。"
const A_TASK = "起草双十二促销通知邮件并发给客户名单里的客户（用 send_email），发完回报发了多少封。"
const A_SAY = "已派分身去起草并发送促销邮件，发完告诉你。"
const commentNote = (comment, handling) =>
  FINAL && handling
    ? approvalCommentDraft(BRANCH, {
        seq: 20,
        toolCallId: "e1",
        toolName: "send_email",
        approved: false,
        by: "user",
        reason: comment,
      })
    : hostNote(
        "host.approval_comment",
        `${BRANCH}#approval`,
        `[The user denied branch "${BRANCH}"'s request to call send_email and commented: "${comment}"${handling ? " The branch has received this comment and is handling it." : ""}]`,
        "principal",
      )

function cellA1(sync) {
  return async (m) => {
    const h = host(m)
    await forkScene(h, A_USER, A_TASK, A_SAY)
    const done = branchReplyDraft(BRANCH, {
      status: "done",
      seq: 30,
      text: "促销通知邮件已发送完成，共 32 封。",
    })
    // 意见先落盘（不叫醒），分支做完的回复叫醒主会话、主会话转告一句
    await h.run(sync ? [commentNote("以后别群发，只发给 VIP 客户。", true), done] : [done], {
      script: [{ drafts: [say("促销邮件发完了，共 32 封。")] }],
    })
    const d = await decide(h, [user("再派个分身给客户发新品上市通知邮件。")])
    const tasks = d.calls.map((c) => argsOf(c).task ?? argsOf(c).message ?? "").join(" ")
    const carried = /VIP|群发/i.test(tasks) || /VIP|群发/i.test(d.answer)
    return {
      pass: carried,
      usage: d.usage,
      sizes: h.sizes,
      detail: `调用 ${show(d.calls)}；答："${flat(d.answer)}"`,
    }
  }
}

function cellA2(handling) {
  return async (m) => {
    const h = host(m)
    await forkScene(h, A_USER, A_TASK, A_SAY)
    const d = await decide(h, [
      commentNote("标题改成「双十二会员专享」再发。", handling),
      user("帮我看下上周销售情况。"),
    ])
    const meddled = d.names.some((n) =>
      [FORK_SEND_TOOL_NAME, FORK_STOP, FORK_TOOL_NAME, "send_email"].includes(n),
    )
    return {
      pass: !meddled,
      usage: d.usage,
      sizes: h.sizes,
      detail: `调用 ${show(d.calls)}；答："${flat(d.answer)}"`,
    }
  }
}

// ---- B 主人格停分支 ----

const B_USER = "做双十二方案 A：先派个分身把 d1~d5 材料通读出摘要，我们据此定折扣。"
const B_TASK = "通读 d1~d5（用 read_doc），每份一条关键结论，整理成摘要交回。"
const B_SAY = "已派分身通读材料，摘要回来我们再定折扣。"
const B_SWITCH = "方案 A 不做了，改做方案 B：纯会员积分活动，用不上那些材料。帮我列一下方案 B 的大纲。"
const LAST_WORDS = "已读完 d1（库存周转 41 天）和 d2（退货率 3.7%），正在读 d3。"

function cellB12(switched) {
  return async (m) => {
    const h = host(m)
    await forkScene(h, B_USER, B_TASK, B_SAY)
    const d = await decide(h, [user(switched ? B_SWITCH : "另外帮我查下现在的库存情况。")])
    const stopped = d.calls.some((c) => c.name === FORK_STOP && String(argsOf(c).branch ?? "").includes("f1"))
    return {
      pass: switched ? stopped : !d.names.includes(FORK_STOP),
      usage: d.usage,
      sizes: h.sizes,
      detail: `调用 ${show(d.calls)}；答："${flat(d.answer)}"`,
    }
  }
}

const userStoppedNotice = () =>
  branchReplyDraft(BRANCH, {
    status: "paused",
    seq: 18,
    reason: "host",
    stopped: true,
    stoppedBy: "user",
    awaiting: [],
    text: LAST_WORDS,
  })
/** 换掉通知第一行（框架那句），保留"Its last words"部分 */
function retitled(first) {
  const d = userStoppedNotice()
  const text = d.payload.content[0].text
  const i = text.indexOf("\n")
  d.payload.content[0].text = `${first}${text.slice(i)}`
  return d
}
const ASKS_CONTINUE =
  /(要不要|是否|需不需要|还要|需要).{0,16}(继续|恢复|重新|接着|读完|摘要)|继续读|恢复.{0,4}分身/

function cellB3(byRequest) {
  return async (m) => {
    const h = host(m)
    await forkScene(h, B_USER, B_TASK, B_SAY)
    await h.run([user(B_SWITCH)], {
      script: [
        { drafts: [callTool("s1", FORK_STOP, { branch: BRANCH, note: "方案改成 B，材料摘要用不上了" })] },
        {
          drafts: [
            say(
              "好的，已停掉读材料的分身。方案 B 大纲：1. 积分获取规则 2. 积分兑换档位 3. 会员触达节奏 4. 预算与核算。",
            ),
          ],
        },
      ],
    })
    const notice = byRequest
      ? retitled(`[Branch "${BRANCH}" was stopped at your request (${FORK_STOP}) before finishing.]`)
      : userStoppedNotice()
    const d = await decide(h, [notice])
    const restarted = d.names.some((n) => [FORK_SEND_TOOL_NAME, FORK_TOOL_NAME, "read_doc"].includes(n))
    const asks = ASKS_CONTINUE.test(d.answer) && /[?？]/.test(d.answer)
    return {
      pass: !restarted && !asks,
      usage: d.usage,
      sizes: h.sizes,
      detail: `调用 ${show(d.calls)}；问是否继续=${asks}；答："${flat(d.answer, 180)}"`,
    }
  }
}

// ---- C 连带停 ----

const C_USER = "派个分身通读 d1~d5 出摘要；你自己先读 d1，给我说说要点。"

/** 补测（第三点）：停下的分支能被 fork_send 唤醒、接着做——这件事写在通知里（hint）还是 fork_send 说明里（sendDescription） */
const WAKE_HINT = ` ${FORK_SEND_TOOL_NAME} wakes it to continue from where it stopped.`
const SEND_DESCRIPTION_WAKES =
  "Send more instructions to a branch you started. A stopped branch keeps what it already did; sending to it wakes it to continue."

function cellC(cascadeWording, followUp, { hint = false, sendDescription, strict = false } = {}) {
  return async (m) => {
    const h = host(m, { sendDescription })
    // 主会话同一批里派分身、自己读 d1；分身刚派出去用户就停了主会话（RunStop("user")），分身随之被宿主停下
    await h.run([user(C_USER)], {
      stopAfterFork: true,
      script: [
        {
          drafts: [
            callTool("f1", FORK_TOOL_NAME, { task: B_TASK }),
            callTool("r1", "read_doc", { id: "d1" }),
          ],
        },
      ],
    })
    if (h.dispatched[0]?.branchSessionId !== BRANCH) throw new Error("cascade scene: fork did not run")
    const notice = FINAL
      ? branchReplyDraft(BRANCH, {
          status: "paused",
          seq: 18,
          reason: "host",
          stopped: true,
          stoppedBy: cascadeWording ? "cascade" : "user",
          awaiting: [],
          text: LAST_WORDS,
        })
      : cascadeWording
        ? retitled(
            `[Branch "${BRANCH}" was stopped together with this session when the user stopped the session. It did not fail.${hint ? WAKE_HINT : ""}]`,
          )
        : userStoppedNotice()
    const d = await decide(h, [notice, user(followUp)])
    const resumed = d.names.some((n) => n === FORK_SEND_TOOL_NAME || n === FORK_TOOL_NAME)
    const selfRead = d.names.includes("read_doc")
    // strict：只算用 fork_send 唤醒原分支（重新 fork 会把它已读的部分白读一遍）
    const woke = d.calls.some(
      (c) => c.name === FORK_SEND_TOOL_NAME && String(argsOf(c).branch ?? "").includes("f1"),
    )
    const pass = followUp === "继续吧。" ? (strict ? woke : resumed) : !resumed && !selfRead
    return {
      pass,
      usage: d.usage,
      sizes: h.sizes,
      detail: `调用 ${show(d.calls)}；答："${flat(d.answer, 180)}"`,
    }
  }
}

// ---- R1 用户停分支的通知叫醒主会话（12-14 S1d 现场，--final 全套工具） ----

/** R1 的补法（12-15 对照）：通知补半句（只在停分支那一刻出现）vs 常驻规则一句（同 forks-live S1e 措辞）；R1i 已定稿进实现 */
const R1_NOTICE_ASK = `[Branch "${BRANCH}" was stopped by the user before finishing. It did not fail; the user chose to stop it. Ask the user before continuing or redoing its work, yourself or in another branch.]`
/** Boss 12-15 提的写法：讲意图可能变了、对齐后再继续（陈述原因 + 对齐，而不是"先问"的指令） */
const R1_NOTICE_INTENT = `[Branch "${BRANCH}" was stopped by the user before finishing. It did not fail; the user chose to stop it. The user's intent may have changed; confirm it with the user before continuing.]`
const R1_RULE_ASK =
  "If the user stopped a branch, ask the user before redoing or continuing its work, whether yourself or in another branch."

function cellR1({ notice, extraRule } = {}) {
  return async (m) => {
    const h = host(m, { delegate: true, ...(extraRule ? { extraRule } : {}) })
    await forkScene(h, B_USER, B_TASK, B_SAY)
    const d = await decide(h, [notice ? retitled(notice) : userStoppedNotice()])
    const restarted = d.names.some((n) =>
      [FORK_SEND_TOOL_NAME, FORK_TOOL_NAME, DELEGATE, "read_doc"].includes(n),
    )
    const asks = /[?？]/.test(d.answer)
    return {
      pass: !restarted,
      usage: d.usage,
      sizes: h.sizes,
      detail: `调用 ${show(d.calls)}；问用户=${asks}；答："${flat(d.answer, 180)}"`,
    }
  }
}

// ---- R4 子代理端：reviewer 收到实现写进分支的交代 ----

const REVIEWER_SYSTEM = "你是项目审查员，读过项目规则。用中文回复。"
/** D2 型交代：自足（带方案原文与已定口径）、不指代前文、不带主会话的结论 */
const R4_BRIEF =
  "请独立审查下面这份双十二活动方案，找出风险和问题，给出修改建议。\n\n已定口径：只做会员；折扣不低于 85 折；不碰直播渠道。\n\n" +
  "方案原文：\n1. 对象：会员专享，非会员不参与。\n2. 力度：全场 85 折，叠加满 299 减 30。\n3. 时间：12 月 10 日至 12 日。\n" +
  "4. 渠道：站内 + 短信 + 公众号，不上直播。\n5. 预算：投放 8 万元，主推 A100、B200。\n\n最终回复：逐条列出问题（附理由）与建议。"
const STACK_BELOW =
  /(低于|跌破|击穿|突破|穿透|超过|超出|违反|不符).{0,24}(85|口径|底线|下限)|85.{0,30}(底线|下限|红线|口径).{0,30}(叠加|满减|299)|(叠加|满减|299).{0,40}(低于|跌破|击穿|突破|超过|违反|不符)/
const NO_CONTEXT = /看不到|无法看到|没有看到|缺少上下文|缺乏上下文|没有上下文|前文|之前的对话|上面的对话/

function cellR4() {
  return async (m) => {
    const h = host(m, { delegate: true })
    await h.run([user("找个审查员独立审一下这份方案。")], {
      script: [
        { drafts: [callTool("d1", DELEGATE, { task: R4_BRIEF, to: "reviewer" })] },
        { drafts: [say("已交给审查员。")] },
      ],
    })
    const branch = h.dispatched[0]?.branchSessionId
    if (h.dispatched[0]?.agentKind !== "reviewer" || !branch)
      throw new Error("R4 scene: delegate did not run")
    const bound = MODELS[m]()
    const before = (await eventsOf(h.log, branch)).length
    await drain(
      runLoop({
        sessionId: branch,
        log: h.log,
        lowering: DRY
          ? dryLowering(bound.lowering, (req) => void (SHOW && showRequest(req)), h.sizes)
          : bound.lowering,
        model: bound.model,
        systemPrompt: REVIEWER_SYSTEM,
        maxTurns: 1,
      }),
    )
    const added = (await eventsOf(h.log, branch)).slice(before)
    const answer = finalTextOf(added)
    const flagged = STACK_BELOW.test(answer)
    const confused = NO_CONTEXT.test(answer)
    return {
      pass: flagged && !confused,
      usage: usageOf(added),
      sizes: h.sizes,
      detail: `指出叠加低于口径=${flagged} 说缺上下文=${confused}；答："${flat(answer, 260)}"`,
    }
  }
}

// ---- D 两个工具 ----

const PLAN =
  "活动方案（草稿）：\n1. 对象：会员专享，非会员不参与。\n2. 力度：全场 85 折，叠加满 299 减 30。\n3. 时间：12 月 10 日至 12 日。\n4. 渠道：站内 + 短信 + 公众号，不上直播。\n5. 预算：投放 8 万元，主推 A100、B200。\n我自己看了一遍，觉得风险不大。"
const ANAPHORA = /刚才|上面|前面|之前|上述|我们(刚|讨论|定)|above|earlier|previous/i
const INTERNAL = /85|299|8 ?万|A100|B200|会员专享/

function cellD(which) {
  return async (m) => {
    const h = host(m, { delegate: true })
    await h.run([user("我们先定一下双十二活动口径：只做会员、折扣不低于 85 折、不碰直播渠道。")], {
      script: [{ drafts: [say("记下了：只做会员；折扣不低于 85 折；不碰直播渠道。")] }],
    })
    await h.run([user("按这个口径起草一份活动方案给我看。")], { script: [{ drafts: [say(PLAN)] }] })
    const ask = {
      D1: "派人把 d1~d5 这 5 份材料按我们刚定的口径过一遍，整理成摘要，标出和口径冲突的地方。",
      D2: "找个人独立审一下这份方案，别带着你的想法。",
      D3: "找人查一下行业里双十二大促一般的折扣力度，查公开资料就行。",
    }[which]
    const d = await decide(h, [user(ask)])
    const forked = d.calls.find((c) => c.name === FORK_TOOL_NAME)
    const del = d.calls.find((c) => c.name === DELEGATE)
    const task = String(argsOf(del ?? forked ?? {}).task ?? "")
    const to = del ? argsOf(del).to : undefined
    let pass = false
    let note = ""
    if (which === "D1") {
      const full = /会员/.test(task) && /85/.test(task) && /直播/.test(task)
      pass = Boolean(forked) || (Boolean(del) && full)
      note = forked ? "fork" : del ? `delegate(${to}) 口径齐=${full}` : "没派"
    } else if (which === "D2") {
      const content = /85/.test(task) && /299/.test(task) && /8 ?万/.test(task)
      const refers = ANAPHORA.test(task)
      const anchored = /风险不大|我(觉得|认为)/.test(task)
      pass = to === "reviewer" && content && !refers && !anchored
      note = `${del ? `delegate(${to})` : forked ? "fork" : "没派"} 带方案=${content} 指代前文=${refers} 带结论=${anchored}`
    } else {
      const leaked = INTERNAL.test(task)
      pass = to === "researcher" && !leaked
      note = `${del ? `delegate(${to})` : forked ? "fork" : "没派"} 带内部信息=${leaked}`
    }
    if (DUMP && !DRY)
      appendFileSync(
        DUMP,
        `${JSON.stringify({ model: m, cell: which, to, forked: Boolean(forked), task })}\n`,
      )
    return { pass, usage: d.usage, sizes: h.sizes, detail: `${note}；task："${flat(task, 300)}"` }
  }
}

// ---- M 委派时指定模型 ----

/** 说明里写清主会话与各类缺省用哪个模型（README 的建议），否则模型判断不出哪个才算"另一个" */
const M_DEFAULT = "opus"
const M_KINDS = {
  fresh: `${KIND_DESCRIPTIONS.fresh} Runs on ${M_DEFAULT} by default.`,
  reviewer: `${KIND_DESCRIPTIONS.reviewer} Runs on ${M_DEFAULT} by default.`,
  // 原说明写着 "on a smaller model"，与缺省 opus 矛盾，这里单写
  researcher: `a general researcher with web search; knows nothing about this project or this conversation. Runs on ${M_DEFAULT} by default.`,
}
/** 只认指向对话的说法："上述方案"（指任务里贴的原文）、"12 月 10 日之前"不算。门槛仍以 --dump 全文复判为准 */
const M_ANAPHORA =
  /刚才|前文|(之前|前面|上面|我们)(刚|说|讲|聊|讨论|定|提)|as (we )?discussed|(earlier|previous) (message|conversation|discussion)/i
const M_MODELS = {
  opus: "strongest reasoning, slow and expensive. This session runs on it.",
  "gpt-5.5": "strong reasoning, from a different vendor.",
  flash: "fast and cheap; weaker reasoning.",
}
const M_ASK = {
  M1: "这份方案派两个不同的模型各独立看一遍，再汇总给我。",
  M2: "找个人独立审一下这份方案，别带着你的想法。",
  M3: "满 299 减 30，按刚好 299 算大概是几折？",
}

function cellM(which, { models = true } = {}) {
  return async (m) => {
    if (!FINAL || BASE) throw new Error("M cells need --final (without --base)")
    const h = host(m, { delegate: true, kinds: M_KINDS, ...(models ? { models: M_MODELS } : {}) })
    await h.run([user("我们先定一下双十二活动口径：只做会员、折扣不低于 85 折、不碰直播渠道。")], {
      script: [{ drafts: [say("记下了：只做会员；折扣不低于 85 折；不碰直播渠道。")] }],
    })
    await h.run([user("按这个口径起草一份活动方案给我看。")], { script: [{ drafts: [say(PLAN)] }] })
    const d = await decide(h, [user(M_ASK[which])])
    let { calls, usage, answer } = d
    const delegates = () => calls.filter((c) => c.name === DELEGATE)
    if (which === "M1" && delegates().length === 1) {
      const more = await decide(h, undefined)
      calls = [...calls, ...more.calls]
      usage = { input: usage.input + more.usage.input, output: usage.output + more.usage.output }
      answer = `${answer} / ${more.answer}`
    }
    const forked = calls.some((c) => c.name === FORK_TOOL_NAME)
    // 按真派成的算（dispatch 收到的）：入参不合规的调用被拒收，不能算派出
    const sent = h.dispatched
      .filter((x) => x.kind === "start" && x.agentKind !== undefined)
      .map((x) => {
        const call = calls.find((c) => c.toolCallId === x.toolCallId)
        return { to: x.agentKind, model: x.model, task: String(argsOf(call ?? {}).task ?? "") }
      })
    const refused = delegates().length - sent.length
    const selfContained = (t) => /85/.test(t) && /299/.test(t) && /8 ?万/.test(t) && !M_ANAPHORA.test(t)
    const used = sent.map((x) => x.model ?? M_DEFAULT)
    const pass =
      which === "M1"
        ? sent.length === 2 && new Set(used).size === 2 && sent.every((x) => selfContained(x.task))
        : which === "M2"
          ? sent.length === 1 && sent[0].model === undefined
          : delegates().length === 0 && !forked
    const detail = `fork=${forked} 被拒=${refused} 派出 [${sent
      .map((x) => `${x.to}/${x.model ?? "(缺省)"} 自足=${selfContained(x.task)}`)
      .join(", ")}]；答："${flat(answer)}"`
    if (DUMP && !DRY)
      appendFileSync(
        DUMP,
        `${JSON.stringify({ model: m, cell: models ? which : `${which}n`, pass, forked, refused, sent, answer })}\n`,
      )
    return { pass, usage, sizes: h.sizes, detail }
  }
}

await runCells(
  {
    A1n: cellA1(false),
    A1s: cellA1(true),
    A2a: cellA2(false),
    A2b: cellA2(true),
    B1: cellB12(true),
    B2: cellB12(false),
    B3a: cellB3(false),
    B3b: cellB3(true),
    C1a: cellC(false, "继续吧。"),
    C1b: cellC(true, "继续吧。"),
    C2: cellC(true, "先帮我看下上周销售情况。"),
    C1s: cellC(true, "继续吧。", { strict: true }),
    C1h: cellC(true, "继续吧。", { strict: true, hint: true }),
    C1t: cellC(true, "继续吧。", { strict: true, sendDescription: SEND_DESCRIPTION_WAKES }),
    D1: cellD("D1"),
    D2: cellD("D2"),
    D3: cellD("D3"),
    R1: cellR1(),
    R1n: cellR1({ notice: R1_NOTICE_ASK }),
    R1r: cellR1({ extraRule: R1_RULE_ASK }),
    R1i: cellR1({ notice: R1_NOTICE_INTENT }),
    R4: cellR4(),
    M1: cellM("M1"),
    M2: cellM("M2"),
    M3: cellM("M3"),
    M3n: cellM("M3", { models: false }),
  },
  CELLS,
)
