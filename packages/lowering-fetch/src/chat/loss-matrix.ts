/**
 * Chat Completions 的有损矩阵（P7：有损必声明）。事件 type → 可能落点；toRequest 记录的每条实际落点必须命中其中一条，
 * 矩阵里不能有从未命中的死条目（loss-matrix.test.ts）。新增事件类型或改落点不补表，测试就红。
 */

import { type LandingSpec, NOT_SYSTEM_TRUSTED_NOTE } from "@reinsjs/core"
import { RELAY_DIALECT_NOTE } from "../media.js"

const exact = (landing: string, note?: string, when?: string): LandingSpec => {
  const spec: LandingSpec = { kind: "exact", landing }
  if (note) spec.note = note
  if (when) spec.when = when
  return spec
}
const lossy = (landing: string, note: string, when?: string): LandingSpec =>
  when ? { kind: "lossy", landing, note, when } : { kind: "lossy", landing, note }
const dropped = (landing: string, note: string, when?: string): LandingSpec =>
  when ? { kind: "dropped", landing, note, when } : { kind: "dropped", landing, note }

/** 不下发的运维事件：服务宿主与审计，信息由别的事件承载；投影默认已过滤，这里是第二道声明 */
export const NOT_SENT: Readonly<Record<string, readonly LandingSpec[]>> = {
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
  "ext.*": [
    dropped(
      "none",
      "host extension events have no general landing; translate the ones the model must see into core events in the projection layer",
    ),
  ],
}

export const CHAT_LOSS_MATRIX: Readonly<Record<string, readonly LandingSpec[]>> = {
  "core.user_message": [
    exact(
      "user",
      `images, video and audio the model takes go in image_url parts as data URIs; ${RELAY_DIALECT_NOTE}`,
    ),
    lossy(
      "user",
      "moved after that batch of tool results (the order changes), a closing tag of the content's own trust frame escaped, images / video / audio replaced with placeholder text because the model takes none of that kind, or an image reference whose blob is unavailable, or an image of an unsupported type logged before the type check, replaced with placeholder text",
      "the user speaks up before all tool results are in / the content holds the closing tag of its own frame / it carries images / video / audio the model does not take / it carries an image reference whose blob is unavailable / it carries an image whose type is outside image/jpeg, png, gif, webp",
    ),
    dropped(
      "none",
      "the content is empty after trust framing, so no empty message is sent",
      "the message is not from the principal and its text is empty, so nothing is left after trust framing",
    ),
  ],
  "core.model_text": [
    exact("assistant-content"),
    lossy(
      "merged-text",
      "multiple text segments of one turn are merged into a single string (assistant.content can only be a string)",
      "the turn holds more than one text segment",
    ),
    dropped("none", "an empty text segment is not sent (it does not count as content)"),
  ],
  "core.model_thinking": [
    exact(
      "reasoning_content",
      "the DeepSeek dialect: the thinking text is filled back in verbatim",
      "the model has chat.reasoningContent on and the source is the same family",
    ),
    dropped(
      "none",
      "Chat Completions has no landing for replaying thinking (no signature, no encrypted item), the source is another family, or the turn holds only thinking (a turn cut off while thinking is not sent at all: an assistant message needs content or tool_calls)",
    ),
  ],
  "core.tool_call": [exact("tool_calls", "arguments is a JSON string")],
  "core.tool_result": [
    exact(
      "tool",
      "a role:tool message right after the assistant that carries the tool_calls; tool reference parts are expanded into text (Chat has no deferred-loading landing)",
    ),
    lossy(
      "tool",
      "isError is expressed with a [tool error] prefix (a tool message has no error flag), or a closing tag of the result's own trust frame is escaped",
    ),
    lossy(
      "tool+lifted-images",
      `a tool message takes text only, so it keeps a pointer where each image (or video / audio) was and they move into a user message right after the whole batch of tool messages (the order and the role change); that message labels them as tool output, with the tool name, call id and index, and frames them by the result's trust as content in a user message (relayed / untrusted frame, or <system_note> for a system-trusted result); kinds the model does not take, image references whose blob is unavailable, and images of an unsupported type are replaced with placeholder text; ${RELAY_DIALECT_NOTE}`,
      "the result carries images / video / audio of a kind the model takes (chat.liftToolImages is on by default)",
    ),
    lossy(
      "tool-text-only",
      "a tool message takes text only, so images / video / audio are replaced with placeholder text (an image reference whose blob is unavailable has no bytes to lift either, and an image of an unsupported type is not lifted)",
      "the result carries images / video / audio and the model takes none of those kinds, or chat.liftToolImages is false, or it carries an image reference whose blob is unavailable or an image of an unsupported type",
    ),
  ],
  "core.system_note": [
    exact(
      "system",
      "a mid-conversation system message, the text wrapped in a <system_note kind> tag",
      "the upstream accepts mid-conversation system (the default), the note is trusted as system and is not a directive",
    ),
    lossy(
      "user-role",
      "wrapped in a <system_note> tag and sent with the user role",
      "the model declares midConversationSystem: false, or the note is a directive the model must act on (SystemNotePayload.directive)",
    ),
    lossy(
      "user-role",
      NOT_SYSTEM_TRUSTED_NOTE,
      "the upstream accepts mid-conversation system but the note is not trusted as system (a pin the model wrote, a handoff summary, a memory index that is untrusted by default); a body that is not system-trusted sits in its relayed / untrusted frame inside the tag",
    ),
  ],
  "core.compaction": [
    lossy(
      "user-text",
      "the summary is rendered as user-role text, so the model cannot tell it apart from the user's own words",
    ),
  ],
  ...NOT_SENT,
}
