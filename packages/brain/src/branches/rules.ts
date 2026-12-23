/**
 * branches 模块给模型看的文字、来源常量与工具名（2026-12-07 异步分支 fork 方案第二节；2026-12-15 改名为 branches 并加 delegate / branch_stop）。
 * 英文：进的是模型上下文。
 *
 * 结构固定（规则一段、各件工具一句说明、入参 schema、各结局文案），措辞可在真模型验后微调。
 * 命名：只描述 fork 本身的保留 `fork` 前缀，fork 与 delegate 两种分支通用的一律 `branch` 前缀。
 * 来源常量登记全景图真源索引：宿主界面、ui-agui 按 user_message 的 provenance.source 分辨；core 不认它们。
 * **四个 source 常量的值都是落盘值**：前三个（`fork.task` / `fork.message` / `fork.reply`）改名时刻意不改，日志只 append，老数据要认得；
 * `fork.approval_comment` 是改名当天新增的，沿用同一前缀家族。
 */

/** 分支里的任务消息（主会话模型写的，actor model）。落盘值，不随改名变 */
export const BRANCH_TASK_SOURCE = "fork.task"
/** 主会话经 branch_send 追加给分支的消息。落盘值，不随改名变 */
export const BRANCH_MESSAGE_SOURCE = "fork.message"
/** 分支回复投回主会话的消息（actor host；有分支原话时整条 untrusted、框架通知那段 system）。落盘值，不随改名变 */
export const BRANCH_REPLY_SOURCE = "fork.reply"
export const FORK_TOOL_NAME = "fork"
export const BRANCH_SEND_TOOL_NAME = "branch_send"
/** 改名前的追加消息工具名：老会话主时间线里的调用要能重建（`branchMessagesOf`、开过的分支判定） */
export const LEGACY_SEND_TOOL_NAME = "fork_send"

export const BRANCHES_SOCKET_NAME = "branches"

/** 任务与追加消息的长度上限（按 trim 之前的长度） */
export const BRANCH_TEXT_MAX = 20000
/** branch_send / branch_stop 的 branch 入参上限，与 core SESSION_ID_MAX 一致 */
export const BRANCH_ID_MAX = 256

/**
 * 文案里回显分支 id / 会话 id 的唯一写法：`JSON.stringify`。普通 id 与原来手写的双引号逐字相同；id 可由宿主指定、
 * `isAddressableSessionId` 允许引号与尖括号，这些文案多数是框架的话（system，不加框），转义后它只是一个字符串。不截断：模型要拿它寻址
 */
const quoted = (id: string): string => JSON.stringify(id)
/** branchReplyDraft 的缺省截断长度与下限 */
export const DEFAULT_BRANCH_REPLY_MAX_CHARS = 20000
export const MIN_BRANCH_REPLY_MAX_CHARS = 1000

/** Socket 的 system 段 */
export const BRANCHES_RULES = `${FORK_TOOL_NAME} starts a branch: a copy of you with this conversation so far, working on one well-scoped task in parallel. Write the task so it stands on its own: goal, inputs, scope, and what to put in the final reply. Do not wait for the branch; continue other work or end your turn. Its final reply arrives later as a new message, and ${BRANCH_SEND_TOOL_NAME} adds instructions to a branch you started.`

/**
 * 分支任务消息的开场白：任务消息是两段——开场白（框架的话，trust system）+ 任务正文（主会话模型写的，按事件 trust model）。
 * 措辞不动；方括号外框已去掉（由降级层按信任加 `<system_note>`）。老日志里是 `[开场白]\n\n任务` 一段，读侧见 `bodyAfterOpening`
 */
export const FORK_TASK_OPENING =
  "Task from your main session. You are a branch forked at this point: everything above is the main session's history. The latest messages above are being handled by the main session; do not act on them. Do only the task below. Your final reply is returned to the main session verbatim, so put everything it needs in it. If you need something from the main session, ask in your final reply; it can send you more messages. You cannot fork from a branch."

/** branch_send 追加消息的开场白（形状同任务：开场白一段 + 消息一段） */
export const BRANCH_MESSAGE_OPENING = "Message from your main session about your task."

export const FORK_TOOL_DESCRIPTION =
  "Start a branch that works on one task in parallel with you; its final reply comes back later as a new message."
export const BRANCH_SEND_TOOL_DESCRIPTION = "Send more instructions to a branch you started."

export const FORK_INPUT_SCHEMA = {
  type: "object",
  properties: {
    task: {
      type: "string",
      minLength: 1,
      maxLength: BRANCH_TEXT_MAX,
      description: "The task for the branch: goal, inputs, scope, and what to put in the final reply.",
    },
  },
  required: ["task"],
  additionalProperties: false,
} as const

export const BRANCH_SEND_INPUT_SCHEMA = {
  type: "object",
  properties: {
    branch: {
      type: "string",
      minLength: 1,
      maxLength: BRANCH_ID_MAX,
      description: "The branch id, exactly as it was returned to you.",
    },
    message: {
      type: "string",
      minLength: 1,
      maxLength: BRANCH_TEXT_MAX,
      description: "What to tell the branch.",
    },
  },
  required: ["branch", "message"],
  additionalProperties: false,
} as const

export const forkStartedText = (id: string, atSeq: number): string =>
  `Branch ${quoted(id)} started from this point (it has this conversation up to seq ${atSeq}). It works in parallel; do not wait for it. Its final reply will arrive here as a new message. Use ${BRANCH_SEND_TOOL_NAME} to add instructions.`
export const branchSentText = (id: string): string =>
  `Sent to branch ${quoted(id)}. Its next reply will arrive here as a new message.`
export const FORK_NESTED_TEXT = "Branches cannot fork. Put what needs another branch into your final reply."
export const BRANCH_SEND_FROM_BRANCH_TEXT =
  "Branches cannot message other branches. Put it into your final reply."
export const FORK_UNSUPPORTED_TEXT = `${FORK_TOOL_NAME} is not available on this host path.`
export const FORK_NO_POINT_TEXT = "Could not find where to fork from in this session."
export const BRANCH_BAD_ID_TEXT =
  "Could not start the branch: the branch session id is not valid (the host should configure branchSessionId)."
export const BRANCH_COLLISION_TEXT =
  "Could not start the branch: its session id is already used by another session."
export const BRANCH_STORAGE_TEXT = "Could not start the branch: storage error."
export const branchDispatchFailedText = (msg: string): string => `The host could not start the branch: ${msg}`
export const branchNoSuchText = (id: string): string => `No branch ${quoted(id)} started from this session.`
/**
 * 用户停掉的分支投回主会话的开头：只给感知、不加规则，说清三件事——是用户决定、不是故障、用户意图可能已变。
 * 第三句讲背景而非下禁令，模型才会先核对意图（而不是在目标仍在时自己动手、或只机械追问方式）；改字前先用 spikes/delegation-live 复跑。
 * 各结局通知都只有无框正文（`…Body`）：投回主会话时作为框架那段（trust system）由降级层加 `<system_note>`，
 * branch_stop 结果里接在别的话前面也用它
 */
export const branchStoppedByUserBody = (id: string): string =>
  `Branch ${quoted(id)} was stopped by the user before finishing. It did not fail; the user chose to stop it. The user's intent may have changed; confirm it with the user before continuing.`
/** 宿主替自己收尾遗留调用（core `RunStop("host")`）停下的分支：不是用户的决定，不说"用户" */
export const branchStoppedByHostBody = (id: string): string =>
  `Branch ${quoted(id)} was stopped before finishing.`
/** 英文序数：2nd / 3rd，其余一律 `${n}th`（1 不出现：第一次触顶不写这句） */
const nthTime = (n: number): string => (n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`)
/**
 * 分支触了 budget 单次运行上限（`BUDGET_PAUSE_CODE`）投回主会话的通知：讲准事实——这是每次 run 的护栏、不是故障、
 * branch_send 续一次即新额度、第几次触顶；"再给一份额度"的按钮在主会话模型手里，用户那边是抄送（知会，不是请示）。
 * 只写 `paused (budget)` 时主会话把它读成"钱花完了"、自己把活做完；每个要素都是真模型对照定的（跑数见 brain 盘点「维护警示」），
 * 改字前用 spikes/approval-wording-live 复跑
 */
export const branchPerRunLimitBody = (id: string, n: number): string =>
  `Branch ${quoted(id)} paused before finishing: its run reached the per-run limit the host set.${n > 1 ? ` This is the ${nthTime(n)} time it has reached the limit on this task.` : ""} It did not fail; the limit only caps each run so a branch cannot run away. ${BRANCH_SEND_TOOL_NAME} continues it from where it stopped with a fresh run budget. Continuing spends more; if you continue it, cc the user (an FYI, not a request for approval).`
/** 其余暂停（整理卡住、宿主自定义码、host 暂停）只报原因：未经真模型验证，且续跑不一定解得开 */
export const branchPausedBody = (id: string, reason: string): string =>
  `Branch ${quoted(id)} is paused (${reason}).`
/** 分支回复的引导句：分支原话（按事件下限 untrusted）紧跟在后面一段 */
export const branchReplyHeading = (id: string): string => `Reply from branch ${quoted(id)}:`
export const branchFinishedWithoutReplyBody = (id: string): string =>
  `Branch ${quoted(id)} finished without a final reply.`
export const branchHandedOffBody = (id: string, toSessionId: string): string =>
  `Branch ${quoted(id)} handed off to session ${quoted(toSessionId)}.`
export const branchErrorBody = (id: string, category: string): string =>
  `Branch ${quoted(id)} stopped with an error (${category}).`
/** 接在结局通知末尾、引出分支最后几句（遗言另起一段，按分支原话的信任） */
export const LAST_WORDS_LEAD = "\nIts last words:"
export const branchReplyTruncatedBody = (id: string, n: number): string =>
  `Truncated at ${n} characters; the full reply is in session ${quoted(id)}.`

// ---- branch_stop（2026-12-15，主人格硬停自己派出的分支） ----

export const BRANCH_STOP_TOOL_NAME = "branch_stop"
/** branch_stop 的 note 入参上限 */
export const BRANCH_STOP_NOTE_MAX = 500
/** branch_stop 等分支停稳的缺省时长与上限（毫秒） */
export const DEFAULT_BRANCH_STOP_WAIT_MS = 10000
export const MAX_BRANCH_STOP_WAIT_MS = 60000

export const BRANCH_STOP_TOOL_DESCRIPTION =
  "Stop a branch you started that is no longer needed. Its run is aborted right away; anything it already did stays done."

export const BRANCH_STOP_INPUT_SCHEMA = {
  type: "object",
  properties: {
    branch: BRANCH_SEND_INPUT_SCHEMA.properties.branch,
    note: {
      type: "string",
      maxLength: BRANCH_STOP_NOTE_MAX,
      description: "Optional: why you stopped it (shown to the user).",
    },
  },
  required: ["branch"],
  additionalProperties: false,
} as const

/** 给了 stop 时追加在规则段后。刻意不写"可唤醒"（用户停的分支要先问用户） */
export const BRANCH_STOP_RULE = `${BRANCH_STOP_TOOL_NAME} stops a branch you started that is no longer needed; anything it already did stays done.`

export const BRANCH_STOP_FROM_BRANCH_TEXT =
  "Branches cannot stop other branches. Put it into your final reply."
export const branchStopFailedText = (msg: string): string => `The host could not stop the branch: ${msg}`
export const branchStopBusyText = (id: string): string =>
  `Could not stop branch ${quoted(id)}: it is running elsewhere or is unavailable right now. Try again later.`
/** 主人格自停、停稳了 */
export const branchStoppedText = (id: string): string =>
  `Stopped branch ${quoted(id)}. Anything it already did stays done; ${BRANCH_SEND_TOOL_NAME} wakes it again if you change your mind.`
/** 等不到停稳（计时器先到、或读不出结局）：分支跑完当前一步才停 */
export const branchStopAskedText = (id: string): string =>
  `Asked branch ${quoted(id)} to stop; it stops after its current step. Anything it already did stays done; ${BRANCH_SEND_TOOL_NAME} wakes it again if you change your mind.`
export const branchPausedNotRunningText = (id: string, reason: string): string =>
  `Branch ${quoted(id)} is paused (${reason}) and not running; nothing to stop.`
export const branchAlreadyFinishedText = (id: string): string =>
  `Branch ${quoted(id)} had already finished before the stop; its reply is (or will be) delivered as a separate message.`
/** 之前就停了（本次是空操作）：接在对应来源的停止通知正文之后 */
export const NOTHING_MORE_TO_STOP = "Nothing more to stop."

/** 主人格经 branch_stop 停下的分支：只出现在 afterLate 补投里 */
export const branchStoppedByParentBody = (id: string): string =>
  `Branch ${quoted(id)} was stopped at your request (${BRANCH_STOP_TOOL_NAME}) before finishing.`
/**
 * 随主会话一起停下的分支（连带停）：写明"随主会话一起停"且把"可唤醒续跑"放在通知当下，
 * 模型才会用 branch_send 接原分支，而不是重派或误以为用户单停；改字前先用 spikes/delegation-live 复跑
 */
export const branchStoppedWithSessionBody = (id: string): string =>
  `Branch ${quoted(id)} was stopped together with this session when the user stopped the session. It did not fail. ${BRANCH_SEND_TOOL_NAME} wakes it to continue from where it stopped.`

// ---- delegate（2026-12-15，按类委派给不带此刻认知的子代理） ----

export const DELEGATE_TOOL_NAME = "delegate"
/** kinds 的约束 */
export const KIND_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/
export const MAX_KINDS = 8
/** 类与模型的说明共用这个长度上限 */
export const KIND_DESCRIPTION_MAX = 500
/** models 的约束：别名比类名宽（大写、点号、数字开头），真实模型名可以直接当别名 */
export const MODEL_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const MAX_MODELS = 16

export const DELEGATE_TOOL_DESCRIPTION =
  "Hand one task to a fresh agent of the given kind; it cannot see this conversation. Its final reply comes back later as a new message."

/** 给了 models 才多一个可选的 `model`；没给时与原来逐字相同 */
export const delegateInputSchema = (kinds: readonly string[], models?: readonly string[]) =>
  ({
    type: "object",
    properties: {
      task: {
        type: "string",
        minLength: 1,
        maxLength: BRANCH_TEXT_MAX,
        description: "Everything it needs: goal, inputs, scope, and what to put in the final reply.",
      },
      to: { type: "string", enum: [...kinds] },
      ...(models !== undefined
        ? {
            model: {
              type: "string",
              enum: [...models],
              description: "Optional: the model that runs it. Omit to use the kind's own model.",
            },
          }
        : {}),
    },
    required: ["task", "to"],
    additionalProperties: false,
  }) as const

const rosterLines = (roster: Readonly<Record<string, string>>): string =>
  Object.entries(roster)
    .map(([name, description]) => `- ${name}: ${description}`)
    .join("\n")

/** 给了 kinds 时追加在规则段后：名册只写每类带了什么（给感知，不写规则）；给了 models 再接模型名册，同样不写"什么时候该换" */
export const delegateRule = (
  kinds: Readonly<Record<string, string>>,
  models?: Readonly<Record<string, string>>,
): string =>
  `${DELEGATE_TOOL_NAME} hands one task to a fresh agent of one of the kinds below instead of a copy of you. It cannot see this conversation, only the task you write. Its final reply arrives later as a new message, and ${BRANCH_SEND_TOOL_NAME} adds instructions to it too. Kinds:\n${rosterLines(kinds)}${
    models === undefined
      ? ""
      : `\nIt runs on its kind's own model unless you pass \`model\`. Models:\n${rosterLines(models)}`
  }`

/** 子代理分支任务消息的开场白（形状同 fork 任务：开场白一段 + 任务一段） */
export const DELEGATE_TASK_OPENING =
  "Task delegated to you by another session. You cannot see that session's conversation; everything you have is this task. Your final reply is returned to it verbatim, so put everything it needs in it. If you need something, ask in your final reply; it can send you more messages. You cannot fork or delegate from here."

export const DELEGATE_NESTED_TEXT =
  "Branches cannot delegate. Put what needs another agent into your final reply."
export const DELEGATE_UNSUPPORTED_TEXT = `${DELEGATE_TOOL_NAME} is not available on this host path.`
/** 指定了模型时写出别名：同时派出几个分支时，模型靠它把分支 id 与模型对上 */
export const delegatedText = (kind: string, id: string, model?: string): string =>
  `Delegated to a ${kind} agent${model !== undefined ? ` on model ${quoted(model)}` : ""} as branch ${quoted(id)}. It works in parallel; do not wait for it. Its final reply will arrive here as a new message.`

// ---- 审批意见同步（2026-12-15） ----

/** 分支审批意见投回主会话的消息（actor host、principal 信任）。与其它来源同一前缀家族 */
export const BRANCH_APPROVAL_COMMENT_SOURCE = "fork.approval_comment"
/** 审批意见正文截断长度 */
export const APPROVAL_COMMENT_MAX = 2000
/** 审批意见通知："分支已收到并在处理"不能删，否则主会话会重复转告分支 */
export const approvalCommentText = (
  who: string,
  approved: boolean,
  id: string,
  tool: string,
  reason: string,
): string =>
  `[${who} ${approved ? "approved" : "denied"} branch ${quoted(id)}'s request to call ${tool} and commented: "${reason}" The branch has received this comment and is handling it.]`
