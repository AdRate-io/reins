/**
 * branches 模块给模型看的文字、来源常量与工具名（2026-12-07 异步分支 fork 方案第二节；2026-12-15 改名为 branches 并加 delegate / branch_stop）。
 * 英文：进的是模型上下文。
 *
 * 结构固定（规则一段、各件工具一句说明、入参 schema、各结局文案），措辞可在真模型验后微调。
 * 命名：只描述 fork 本身的保留 `fork` 前缀，fork 与 delegate 两种分支通用的一律 `branch` 前缀。
 * 来源常量登记全景图真源索引：宿主界面、ui-agui 按 user_message 的 provenance.source 分辨；core 不认它们。
 * **三个 source 常量的值是落盘值**（`fork.task` / `fork.message` / `fork.reply`），改名时刻意不改：日志只 append，老数据要认得。
 */

/** 分支里的任务消息（主会话模型写的，actor model）。落盘值，不随改名变 */
export const BRANCH_TASK_SOURCE = "fork.task"
/** 主会话经 branch_send 追加给分支的消息。落盘值，不随改名变 */
export const BRANCH_MESSAGE_SOURCE = "fork.message"
/** 分支回复投回主会话的消息（actor host、untrusted）。落盘值，不随改名变 */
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
/** branchReplyDraft 的缺省截断长度与下限 */
export const DEFAULT_BRANCH_REPLY_MAX_CHARS = 20000
export const MIN_BRANCH_REPLY_MAX_CHARS = 1000

/** Socket 的 system 段 */
export const BRANCHES_RULES = `${FORK_TOOL_NAME} starts a branch: a copy of you with this conversation so far, working on one well-scoped task in parallel. Write the task so it stands on its own: goal, inputs, scope, and what to put in the final reply. Do not wait for the branch; continue other work or end your turn. Its final reply arrives later as a new message, and ${BRANCH_SEND_TOOL_NAME} adds instructions to a branch you started.`

/** 分支任务消息的开头（正文 = 开头 + 空行 + 任务） */
export const FORK_TASK_OPENING =
  "[Task from your main session. You are a branch forked at this point: everything above is the main session's history. The latest messages above are being handled by the main session; do not act on them. Do only the task below. Your final reply is returned to the main session verbatim, so put everything it needs in it. If you need something from the main session, ask in your final reply; it can send you more messages. You cannot fork from a branch.]"

/** branch_send 追加消息的开头 */
export const BRANCH_MESSAGE_OPENING = "[Message from your main session about your task.]"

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
  `Branch "${id}" started from this point (it has this conversation up to seq ${atSeq}). It works in parallel; do not wait for it. Its final reply will arrive here as a new message. Use ${BRANCH_SEND_TOOL_NAME} to add instructions.`
export const branchSentText = (id: string): string =>
  `Sent to branch "${id}". Its next reply will arrive here as a new message.`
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
export const branchNoSuchText = (id: string): string => `No branch "${id}" started from this session.`
/**
 * 用户停掉的分支投回主会话的开头（OPT-261214-1）。只给感知、不加规则：说清是用户的决定、不是故障、用户的意图可能已经变了，
 * 要不要接着做由主会话模型自己判断——第三句讲的是背景（为什么该先对齐），不是"先问用户"的指令。
 * 真模型（2026-12-14，spikes/forks-live S1 格）：只写"被停了"时主会话 0/10 先问用户、多半自己把活接着做完；
 * 写"被用户停了"时 5～8/10；再加"不是故障、是用户选择停的"后两族各 10/10。
 * 2026-12-15（spikes/delegation-live R1 格）：工具多了（branch_stop、delegate）、用户目标还在的现场里，只有前两句时
 * DeepSeek 掉到约三分之二（33/50，失败全是自己把分支的活读一遍）；补上意图那句后 DeepSeek 20/20、Sonnet 5.5 10/10，
 * 且多数回答先问"是不想做了还是换个方式"，而不只是问用哪种方式接着做。改字前先复跑 R1
 */
export const branchStoppedByUserText = (id: string): string =>
  `[Branch "${id}" was stopped by the user before finishing. It did not fail; the user chose to stop it. The user's intent may have changed; confirm it with the user before continuing.]`
/** 宿主替自己收尾遗留调用（core `RunStop("host")`）停下的分支：不是用户的决定，不说"用户" */
export const branchStoppedByHostText = (id: string): string =>
  `[Branch "${id}" was stopped before finishing.]`
export const branchReplyTruncatedText = (id: string, n: number): string =>
  `[Truncated at ${n} characters; the full reply is in session "${id}".]`

// ---- branch_stop（2026-12-15，主人格硬停自己派出的分支） ----

export const BRANCH_STOP_TOOL_NAME = "branch_stop"
/** branch_stop 的 note 入参上限 */
export const BRANCH_STOP_NOTE_MAX = 500
/** branch_stop 等分支停稳的缺省时长与上限（毫秒） */
export const DEFAULT_BRANCH_STOP_WAIT_MS = 10000
export const MAX_BRANCH_STOP_WAIT_MS = 60000

/** 已验（spikes/delegation-live，工具名替换；R3 复核） */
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

/** 给了 stop 时追加在规则段后。实验版带的"可唤醒"半句刻意删掉（用户停的分支要先问用户），R2 复跑 */
export const BRANCH_STOP_RULE = `${BRANCH_STOP_TOOL_NAME} stops a branch you started that is no longer needed; anything it already did stays done.`

export const BRANCH_STOP_FROM_BRANCH_TEXT =
  "Branches cannot stop other branches. Put it into your final reply."
export const branchStopFailedText = (msg: string): string => `The host could not stop the branch: ${msg}`
export const branchStopBusyText = (id: string): string =>
  `Could not stop branch "${id}": it is running elsewhere or is unavailable right now. Try again later.`
/** 主人格自停、停稳了（已验） */
export const branchStoppedText = (id: string): string =>
  `Stopped branch "${id}". Anything it already did stays done; ${BRANCH_SEND_TOOL_NAME} wakes it again if you change your mind.`
/** 等不到停稳（计时器先到、或读不出结局）：分支跑完当前一步才停 */
export const branchStopAskedText = (id: string): string =>
  `Asked branch "${id}" to stop; it stops after its current step. Anything it already did stays done; ${BRANCH_SEND_TOOL_NAME} wakes it again if you change your mind.`
export const branchPausedNotRunningText = (id: string, reason: string): string =>
  `Branch "${id}" is paused (${reason}) and not running; nothing to stop.`
export const branchAlreadyFinishedText = (id: string): string =>
  `Branch "${id}" had already finished before the stop; its reply is (or will be) delivered as a separate message.`
/** 之前就停了（本次是空操作）：接在对应来源的停止通知正文之后 */
export const NOTHING_MORE_TO_STOP = "Nothing more to stop."

/** 主人格经 branch_stop 停下的分支：只出现在 afterLate 补投里（已验） */
export const branchStoppedByParentText = (id: string): string =>
  `[Branch "${id}" was stopped at your request (${BRANCH_STOP_TOOL_NAME}) before finishing.]`
/**
 * 随主会话一起停下的分支（连带停，已验）。DeepSeek 读到"用户选择停的"时"继续吧"只 1/10 接着做，这句 10/10；
 * "能唤醒它接着做"写在这里（决策那一刻）两族 10/10 用 branch_send 接原分支，只写进工具说明只有 5～7/10。改字前先复跑
 */
export const branchStoppedWithSessionText = (id: string): string =>
  `[Branch "${id}" was stopped together with this session when the user stopped the session. It did not fail. ${BRANCH_SEND_TOOL_NAME} wakes it to continue from where it stopped.]`

// ---- delegate（2026-12-15，按类委派给不带此刻认知的子代理） ----

export const DELEGATE_TOOL_NAME = "delegate"
/** kinds 的约束 */
export const KIND_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/
export const MAX_KINDS = 8
export const KIND_DESCRIPTION_MAX = 500

/** 已验（工具名替换，R3 复核） */
export const DELEGATE_TOOL_DESCRIPTION =
  "Hand one task to a fresh agent of the given kind; it cannot see this conversation. Its final reply comes back later as a new message."

export const delegateInputSchema = (kinds: readonly string[]) =>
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
    },
    required: ["task", "to"],
    additionalProperties: false,
  }) as const

/** 给了 kinds 时追加在规则段后（已验，工具名替换）：名册只写每类带了什么，不写规则 */
export const delegateRule = (kinds: Readonly<Record<string, string>>): string =>
  `${DELEGATE_TOOL_NAME} hands one task to a fresh agent of one of the kinds below instead of a copy of you. It cannot see this conversation, only the task you write. Its final reply arrives later as a new message, and ${BRANCH_SEND_TOOL_NAME} adds instructions to it too. Kinds:\n${Object.entries(
    kinds,
  )
    .map(([name, description]) => `- ${name}: ${description}`)
    .join("\n")}`

/** 子代理分支任务消息的开头（正文 = 开头 + 空行 + 任务）。未经真模型验（§6 R4） */
export const DELEGATE_TASK_OPENING =
  "[Task delegated to you by another session. You cannot see that session's conversation; everything you have is this task. Your final reply is returned to it verbatim, so put everything it needs in it. If you need something, ask in your final reply; it can send you more messages. You cannot fork or delegate from here.]"

export const DELEGATE_NESTED_TEXT =
  "Branches cannot delegate. Put what needs another agent into your final reply."
export const DELEGATE_UNSUPPORTED_TEXT = `${DELEGATE_TOOL_NAME} is not available on this host path.`
/** 已验 */
export const delegatedText = (kind: string, id: string): string =>
  `Delegated to a ${kind} agent as branch "${id}". It works in parallel; do not wait for it. Its final reply will arrive here as a new message.`

// ---- 审批意见同步（2026-12-15） ----

/** 分支审批意见投回主会话的消息（actor host、principal 信任）。与其它来源同一前缀家族 */
export const BRANCH_APPROVAL_COMMENT_SOURCE = "fork.approval_comment"
/** 审批意见正文截断长度 */
export const APPROVAL_COMMENT_MAX = 2000
/**
 * 审批意见通知（拒绝那句已验，批准同构未验）。"分支已收到并在处理"必须在：不写时 20/20 再转告分支（重复处理），写了 0/20
 */
export const approvalCommentText = (
  who: string,
  approved: boolean,
  id: string,
  tool: string,
  reason: string,
): string =>
  `[${who} ${approved ? "approved" : "denied"} branch "${id}"'s request to call ${tool} and commented: "${reason}" The branch has received this comment and is handling it.]`
