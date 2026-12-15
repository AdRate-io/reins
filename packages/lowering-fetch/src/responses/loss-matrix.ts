/**
 * OpenAI Responses 的有损矩阵（P7：有损必声明）。每条实际落点必须命中其中一条，矩阵里不能有死条目（loss-matrix.test.ts）。
 * 与 lowering-pi 的 "openai-responses" 表逐格对照：能 exact 的一样（user / assistant-message / reasoning-item / function_call /
 * function_call_output / developer / system）。不同处三格——无加密项或别家的 reasoning 这里 dropped 而非 pi-ai 的
 * "降为正文 / 厂商看着办"、tool_call 入参不是对象也照发（arguments 本就是 JSON 字符串，不必包 { value }）、
 * tool_result 的 isError 以前缀表达（协议没有错误位）并按模型能力处置图片。
 */

import { type LandingSpec, NOT_SYSTEM_TRUSTED_NOTE } from "@reinsjs/core"
import { NOT_SENT } from "../chat/loss-matrix.js"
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

export const RESPONSES_LOSS_MATRIX: Readonly<Record<string, readonly LandingSpec[]>> = {
  "core.user_message": [
    exact(
      "user",
      `a user message in input, as input_text / input_image blocks (video and audio the model takes also go in input_image; never input_audio, which the relay silently drops); ${RELAY_DIALECT_NOTE}`,
    ),
    lossy(
      "user",
      "moved after that batch of tool results (the order changes), a closing tag of the content's own trust frame escaped, images / video / audio replaced with placeholder text because the model takes none of that kind, or an image reference whose blob is unavailable, or an image of an unsupported type logged before the type check, replaced with placeholder text",
      "the user speaks up before all tool results are in / the content holds the closing tag of its own frame / it carries images / video / audio the model does not take / it carries an image reference whose blob is unavailable / it carries an image whose type is outside image/jpeg, png, gif, webp",
    ),
    dropped(
      "none",
      "the content is empty, so no empty message is sent",
      "the user message has no non-empty content",
    ),
  ],
  "core.model_text": [
    exact(
      "assistant-message",
      "a type:message assistant output item; each text segment of a turn becomes its own item; the item id is replayed when it comes from the same model, otherwise a new one is made up",
    ),
    dropped("none", "empty text is not sent", "the text is an empty string"),
  ],
  "core.model_thinking": [
    exact(
      "reasoning-item",
      "the whole reasoning item (including encrypted_content) is replayed verbatim",
      "replay.thinkingSignature is a reasoning item with encrypted_content and comes from the same source (provider + api + model)",
    ),
    dropped(
      "none",
      "reasoning with no encrypted_content (the encrypted item was not requested, or the stream broke), from another source, or from another model of the same family (encrypted reasoning is only valid for the model that produced it) cannot be replayed, and is not downgraded to text",
    ),
  ],
  "core.tool_call": [
    exact(
      "function_call",
      "arguments is a JSON string, and non-object arguments are serialized as they are; the fc_ item id is replayed only for the same model (to stay clear of the pairing check)",
    ),
  ],
  "core.tool_result": [
    exact(
      "function_call_output",
      `matched by call_id; output is a string for text, or an array of content blocks when images / video / audio are present (all in input_image); tool reference parts are expanded into text (Responses has no deferred-loading landing); ${RELAY_DIALECT_NOTE}`,
    ),
    lossy(
      "function_call_output",
      "isError is expressed with a [tool error] prefix (the protocol has no error flag), or a closing tag of the result's own trust frame is escaped, or text that followed an image (such as the closing tag of the trust frame) moves before the images because the output puts all text first, or images / video / audio are replaced with placeholder text because the model takes none of that kind (or an image reference's blob is unavailable, or the image's type is outside image/jpeg, png, gif, webp)",
    ),
  ],
  "core.system_note": [
    exact(
      "developer",
      "a developer message anywhere in input, the text wrapped in a <system_note kind> tag",
      "a reasoning model (or responses.systemRole = developer); the note is trusted as system and is not a directive",
    ),
    exact(
      "system",
      "a system message anywhere in input, the text wrapped in a <system_note kind> tag",
      "a non-reasoning model (or responses.systemRole = system); the note is trusted as system and is not a directive",
    ),
    lossy(
      "user-role",
      "wrapped in a <system_note> tag and sent with the user role",
      "the host declared midConversationSystem: false for an unusual upstream, or the note is a directive the model must act on (SystemNotePayload.directive)",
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
