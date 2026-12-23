/**
 * 有损矩阵（P7：有损必声明）。api → 事件 type → 可能落点。
 *
 * 这是"合同"：toRequest 对每条事件实际记录的落点必须是这里声明过的一种（T8 测试逐项断言）。
 * 新增事件类型或新 API 而不补这张表，测试就红 —— 宁可编译期/测试期吵，不要线上静默丢。
 */
import {
  FRAME_ESCAPED_NOTE,
  type LandingSpec,
  type LossMatrix,
  NOT_SYSTEM_TRUSTED_NOTE,
  STALE_THINKING_NOTE,
} from "@reinsjs/core"

const exact = (landing: string, note?: string, when?: string): LandingSpec => {
  const spec: LandingSpec = { kind: "exact", landing }
  if (note) spec.note = note
  if (when) spec.when = when
  return spec
}
const lossy = (landing: string, note: string, when?: string): LandingSpec =>
  when ? { kind: "lossy", landing, note, when } : { kind: "lossy", landing, note }
const dropped = (landing: string, note: string): LandingSpec => ({ kind: "dropped", landing, note })

/** 两家共同的"不下发"事件：它们服务宿主与审计，信息由别的事件承载；投影默认已过滤，这里是第二道声明 */
const NOT_SENT: Readonly<Record<string, readonly LandingSpec[]>> = {
  "core.approval_request": [
    dropped("none", "the approval outcome reaches the model through tool_result(isError)"),
  ],
  "core.approval_decision": [dropped("none", "same as above")],
  "core.run_paused": [dropped("none", "a run record for the host; nothing relays it to the model")],
  "core.run_resumed": [dropped("none", "same as above")],
  "core.budget_usage": [
    dropped("none", "a run record; the perception module distills it into a system_note"),
  ],
  "core.memory_op": [
    dropped(
      "none",
      "an audit trail of memory reads and writes; the model already learned of them from the tool result",
    ),
  ],
  "core.handoff": [
    dropped(
      "none",
      "this session ends at the handoff; the new session's first user message carries the triggerMessage",
    ),
  ],
  "core.tools_bound": [
    dropped(
      "none",
      "a snapshot of the tool table; the loop announces changes to it in a separate system_note",
    ),
  ],
  "core.tool_started": [
    dropped(
      "none",
      "marks that a call began executing, for resume and stop handling; the model learns the outcome from tool_result",
    ),
  ],
  "core.run_ended": [
    dropped("none", "marks how a run ended, for hosts tracking session status; the model never sees it"),
  ],
  "core.media_omitted": [
    dropped(
      "none",
      "records which media the loop took out after the provider rejected a request; the model sees a placeholder in their place",
    ),
  ],
  "core.error": [
    dropped(
      "none",
      "provider errors are handled by the loop; tool errors already live in tool_result.isError",
    ),
  ],
}

const THINKING_COMMON = {
  noSignature: lossy(
    "text-or-drop",
    "pi-ai downgrades unsigned thinking to text or drops it",
    "the event's replay has no thinkingSignature",
  ),
  foreign: lossy(
    "as-text",
    "pi-ai replays thinking from another model as plain text",
    "the replay's provider/api/model differs from the current one",
  ),
  foreignDropped: dropped("none", "pi-ai drops redacted or empty thinking from another model"),
}

const TOOL_CALL_ARGS = lossy(
  "wrapped-args",
  "non-object arguments are wrapped as { value }",
  "tool_call.args is not an object",
)

/** 用户在工具结果回来之前插话（续跑带新 input、进程死亡后再发消息）：消息后移到同批结果之后，顺序有变 */
/** 呈现后没有非空内容的用户消息：不发（pi-ai 也会整条丢掉空消息），与 lowering-fetch 同口径记 dropped */
export const EMPTY_USER_NOTE = "the content is empty, so no empty message is sent"
const USER_EMPTY = dropped("none", EMPTY_USER_NOTE)

const USER_DEFERRED = lossy(
  "user",
  "a user message sitting between a tool_call and its tool_result is moved after that batch of results (tool results must immediately follow their call)",
  "the user speaks up before all tool results are in",
)

/** pi-ai 没有视频 / 音频内容：换占位（2026-11-05 视频音频方案）；to-request.ts 落点 note 用同一常量 */
export const MEDIA_PLACEHOLDER_NOTE = "pi-ai has no video / audio content; replaced with placeholder text"
/** 未换回的图片引用（2026-11-24 媒体引用方案）：to-request.ts 落点 note 用同一常量 */
export const IMAGE_UNAVAILABLE_NOTE =
  "an image stored by reference could not be loaded (blob unavailable: it was removed, or no BlobStore is configured), so it is replaced with placeholder text"
/** 白名单外的图片（全库审查 2026-11-25 追加项）：与 fetch 版同一句；to-request.ts 落点 note 用同一常量 */
export const IMAGE_UNSUPPORTED_NOTE =
  "an image of a type outside the supported set (image/jpeg, image/png, image/gif, image/webp; logged before that check existed) would be rejected by the provider, so it is replaced with placeholder text naming its type"
/**
 * 信任框（relayed / untrusted，带本事件后缀）里出现本框的闭合被转义（core `presentParts` 等报 escaped）。
 * 落点 note 用 core `FRAME_ESCAPED_NOTE`；这里按落点各声明一条，转义从此不会落在没声明的 note 上
 */
const escapedIn = (landing: string) =>
  lossy(
    landing,
    FRAME_ESCAPED_NOTE,
    "the content is framed as relayed (model-trusted) or untrusted and holds a closing tag of its own frame",
  )

/** 非 system 信任的说明：上游收中途 system 也走 user 位置（core `NOT_SYSTEM_TRUSTED_NOTE`，fetch 三条线同一句） */
const NOT_SYSTEM_TRUSTED = lossy(
  "user-role",
  NOT_SYSTEM_TRUSTED_NOTE,
  "the model takes mid-conversation system but the note is not system-trusted (a pin or handoff summary the model wrote, a memory index left untrusted, content the host marked untrusted); a relayed or untrusted frame sits inside the <system_note> tag",
)

/** 呈现规则只在 core：各档信任的长相（不加框 / <system_note> / relayed / untrusted 框）不算有损 */
const FRAMED_BY_TRUST = "framed by trust through core presentParts (the log keeps the original)"

/** 模型不收图（capabilities.images 为 false）：本包自己落占位，不交给 pi-ai 静默替换；to-request.ts 落点 note 用同一常量 */
export const IMAGE_OMITTED_NOTE =
  "the model does not accept images (capabilities.images is false); replaced with placeholder text"
const MEDIA_NOTE_ALL = `${IMAGE_OMITTED_NOTE}; or ${MEDIA_PLACEHOLDER_NOTE}; or ${IMAGE_UNAVAILABLE_NOTE}; or ${IMAGE_UNSUPPORTED_NOTE}`
const MEDIA_WHEN =
  "the content carries an image the model does not accept, video or audio, an image reference whose blob is unavailable, or an image whose type is outside image/jpeg, png, gif, webp"

export const LOSS_MATRIX: LossMatrix = {
  "anthropic-messages": {
    "core.user_message": [
      exact("user", FRAMED_BY_TRUST),
      USER_DEFERRED,
      lossy("user", MEDIA_NOTE_ALL, MEDIA_WHEN),
      escapedIn("user"),
      USER_EMPTY,
    ],
    "core.model_text": [exact("assistant-text")],
    "core.model_thinking": [
      exact("thinking-block", "replayed verbatim with its signature"),
      THINKING_COMMON.noSignature,
      THINKING_COMMON.foreign,
      THINKING_COMMON.foreignDropped,
      dropped("none", `${STALE_THINKING_NOTE} (only for models that check it: Claude 5.5 and later)`),
    ],
    "core.tool_call": [exact("tool_use"), TOOL_CALL_ARGS],
    "core.tool_result": [
      exact("tool_result", `in the user message right after the matching tool_use; ${FRAMED_BY_TRUST}`),
      lossy("tool_result", MEDIA_NOTE_ALL, MEDIA_WHEN),
      escapedIn("tool_result"),
    ],
    "core.system_note": [
      exact(
        "system",
        "a mid-conversation system message carrying the text wrapped in a <system_note kind> tag",
        "the model family supports mid-conversation system (Fable 5.x / Mythos 5.x / Opus 5 / Opus 5.5 / Opus 5.6 / Opus 4.8 / Sonnet 5.5 / Sonnet 5.6 / Haiku 5.5, or the host declares it in a ModelDefinition) and the note is system-trusted",
      ),
      NOT_SYSTEM_TRUSTED,
      lossy(
        "user-role",
        "wrapped in a <system_note> tag and sent with the user role",
        "the model family does not support mid-conversation system, the note is a directive the model must act on (SystemNotePayload.directive), or no user turn precedes the note's place (e.g. a run starts with only a note after the model's last answer)",
      ),
      escapedIn("user-role"),
    ],
    "core.compaction": [
      lossy(
        "user-text",
        "the summary is rendered as user-role text, so the model cannot tell it apart from the user's own words",
      ),
      escapedIn("user-text"),
    ],
    ...NOT_SENT,
    "ext.*": [
      dropped(
        "none",
        "host extension events have no general landing; translate the ones the model must see into core events in the projection layer",
      ),
    ],
  },
  "openai-responses": {
    "core.user_message": [
      exact("user", FRAMED_BY_TRUST),
      USER_DEFERRED,
      lossy("user", MEDIA_NOTE_ALL, MEDIA_WHEN),
      escapedIn("user"),
      USER_EMPTY,
    ],
    "core.model_text": [
      exact("assistant-message"),
      lossy(
        "assistant-message",
        "the message id and phase recorded with this text are not replayed for another model",
        "the replay's provider/api/model differs from the current one and carries a textSignature",
      ),
    ],
    "core.model_thinking": [
      exact("reasoning-item", "the encrypted_content is replayed verbatim"),
      THINKING_COMMON.noSignature,
      THINKING_COMMON.foreign,
      THINKING_COMMON.foreignDropped,
    ],
    "core.tool_call": [
      exact("function_call"),
      exact(
        "function_call",
        "the fc_ item id is not replayed for another model",
        "the replay comes from another model",
      ),
      lossy(
        "function_call",
        "the tool namespace is not replayed for another model",
        "the replay comes from another model and carries a namespace",
      ),
      TOOL_CALL_ARGS,
    ],
    "core.tool_result": [
      exact("function_call_output", FRAMED_BY_TRUST),
      lossy("function_call_output", MEDIA_NOTE_ALL, MEDIA_WHEN),
      escapedIn("function_call_output"),
    ],
    "core.system_note": [
      exact(
        "developer",
        "reasoning models take the developer role, the text wrapped in a <system_note kind> tag",
        "the note is system-trusted",
      ),
      exact(
        "system",
        "non-reasoning models take the system role, the text wrapped in a <system_note kind> tag",
        "the note is system-trusted",
      ),
      NOT_SYSTEM_TRUSTED,
      lossy(
        "user-role",
        "wrapped in a <system_note> tag and sent with the user role",
        "the note is a directive the model must act on (SystemNotePayload.directive)",
      ),
      escapedIn("user-role"),
    ],
    "core.compaction": [
      lossy("user-text", "the summary is rendered as user-role text"),
      escapedIn("user-text"),
    ],
    ...NOT_SENT,
    "ext.*": [dropped("none", "same as Anthropic")],
  },
}

/** 查某 api 下某事件 type 的声明落点；ext.* 归到通配项 */
export function declaredLandings(api: string, type: string): readonly LandingSpec[] {
  const table = LOSS_MATRIX[api]
  if (!table) return []
  return table[type] ?? (type.startsWith("ext.") ? (table["ext.*"] ?? []) : [])
}
