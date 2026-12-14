/**
 * forks 模块给模型看的文字、来源常量与工具名（2026-12-07 异步分支 fork 方案第二节）。英文：进的是模型上下文。
 *
 * 结构固定（规则一段、两件工具各一句说明、入参 schema、各结局文案），措辞可在真模型验后微调。
 * 来源常量登记全景图真源索引：宿主界面、ui-agui 按 user_message 的 provenance.source 分辨；core 不认它们。
 */

/** 分支里的任务消息（主会话模型写的，actor model） */
export const FORK_TASK_SOURCE = "fork.task"
/** 主会话经 fork_send 追加给分支的消息 */
export const FORK_MESSAGE_SOURCE = "fork.message"
/** 分支回复投回主会话的消息（actor host、untrusted） */
export const FORK_REPLY_SOURCE = "fork.reply"
export const FORK_TOOL_NAME = "fork"
export const FORK_SEND_TOOL_NAME = "fork_send"

export const FORKS_SOCKET_NAME = "forks"

/** 任务与追加消息的长度上限（按 trim 之前的长度） */
export const FORK_TEXT_MAX = 20000
/** fork_send 的 branch 入参上限，与 core SESSION_ID_MAX 一致 */
export const FORK_BRANCH_MAX = 256
/** branchReplyDraft 的缺省截断长度与下限 */
export const DEFAULT_FORK_REPLY_MAX_CHARS = 20000
export const MIN_FORK_REPLY_MAX_CHARS = 1000

/** Socket 的 system 段 */
export const FORKS_RULES = `${FORK_TOOL_NAME} starts a branch: a copy of you with this conversation so far, working on one well-scoped task in parallel. Write the task so it stands on its own: goal, inputs, scope, and what to put in the final reply. Do not wait for the branch; continue other work or end your turn. Its final reply arrives later as a new message, and ${FORK_SEND_TOOL_NAME} adds instructions to a branch you started.`

/** 分支任务消息的开头（正文 = 开头 + 空行 + 任务） */
export const FORK_TASK_OPENING =
  "[Task from your main session. You are a branch forked at this point: everything above is the main session's history. The latest messages above are being handled by the main session; do not act on them. Do only the task below. Your final reply is returned to the main session verbatim, so put everything it needs in it. If you need something from the main session, ask in your final reply; it can send you more messages. You cannot fork from a branch.]"

/** fork_send 追加消息的开头 */
export const FORK_MESSAGE_OPENING = "[Message from your main session about your task.]"

export const FORK_TOOL_DESCRIPTION =
  "Start a branch that works on one task in parallel with you; its final reply comes back later as a new message."
export const FORK_SEND_TOOL_DESCRIPTION = "Send more instructions to a branch you started."

export const FORK_INPUT_SCHEMA = {
  type: "object",
  properties: {
    task: {
      type: "string",
      minLength: 1,
      maxLength: FORK_TEXT_MAX,
      description: "The task for the branch: goal, inputs, scope, and what to put in the final reply.",
    },
  },
  required: ["task"],
  additionalProperties: false,
} as const

export const FORK_SEND_INPUT_SCHEMA = {
  type: "object",
  properties: {
    branch: {
      type: "string",
      minLength: 1,
      maxLength: FORK_BRANCH_MAX,
      description: "The branch id, exactly as fork returned it.",
    },
    message: {
      type: "string",
      minLength: 1,
      maxLength: FORK_TEXT_MAX,
      description: "What to tell the branch.",
    },
  },
  required: ["branch", "message"],
  additionalProperties: false,
} as const

export const forkStartedText = (id: string, atSeq: number): string =>
  `Branch "${id}" started from this point (it has this conversation up to seq ${atSeq}). It works in parallel; do not wait for it. Its final reply will arrive here as a new message. Use ${FORK_SEND_TOOL_NAME} to add instructions.`
export const forkSentText = (id: string): string =>
  `Sent to branch "${id}". Its next reply will arrive here as a new message.`
export const FORK_NESTED_TEXT = "Branches cannot fork. Put what needs another branch into your final reply."
export const FORK_SEND_FROM_BRANCH_TEXT =
  "Branches cannot message other branches. Put it into your final reply."
export const FORK_UNSUPPORTED_TEXT = `${FORK_TOOL_NAME} is not available on this host path.`
export const FORK_NO_POINT_TEXT = "Could not find where to fork from in this session."
export const FORK_BAD_ID_TEXT =
  "Could not start the branch: the branch session id is not valid (the host should configure branchSessionId)."
export const FORK_COLLISION_TEXT =
  "Could not start the branch: its session id is already used by another session."
export const FORK_STORAGE_TEXT = "Could not start the branch: storage error."
export const forkDispatchFailedText = (msg: string): string => `The host could not start the branch: ${msg}`
export const forkNoSuchBranchText = (id: string): string => `No branch "${id}" started from this session.`
/**
 * 用户停掉的分支投回主会话的开头（OPT-261214-1）。只给感知、不加规则：说清是用户的决定、不是故障，要不要接着做由主会话模型自己判断。
 * 真模型（2026-12-14，spikes/forks-live S1 格）：只写"被停了"时主会话 0/10 先问用户、多半自己把活接着做完；
 * 写"被用户停了"时 5～8/10；再加"不是故障、是用户选择停的"后 DeepSeek 与 Sonnet 5.5 各 10/10 先问用户，0 次重启分支。改字前先复跑
 */
export const forkStoppedByUserText = (id: string): string =>
  `[Branch "${id}" was stopped by the user before finishing. It did not fail; the user chose to stop it.]`
/** 宿主替自己收尾遗留调用（core `RunStop("host")`）停下的分支：不是用户的决定，不说"用户" */
export const forkStoppedByHostText = (id: string): string => `[Branch "${id}" was stopped before finishing.]`
export const forkReplyTruncatedText = (id: string, n: number): string =>
  `[Truncated at ${n} characters; the full reply is in session "${id}".]`
