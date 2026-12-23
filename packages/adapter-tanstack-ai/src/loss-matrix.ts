/**
 * TanStack AI 路径的有损矩阵：每种事件在 `toModelMessages` 里可能的落点（P7：有损必须声明，测试断言实际落点必在其中）。
 * 与 lowering-pi 的 LossMatrix 同形（事件 type → 可能落点列表）。宿主扩展事件按通配键 `"ext.*"` 查
 * （与 lowering-pi `declaredLandings` 同一约定）：表里没有具体的 `ext.xxx` 键。
 */
import { FRAME_ESCAPED_NOTE, type LossKind, NOT_SYSTEM_TRUSTED_NOTE } from "@reinsjs/core"

export interface LossEntry {
  kind: LossKind
  landing: string
  note?: string
}

const exact = (landing: string): LossEntry => ({ kind: "exact", landing })
const lossy = (landing: string, note: string): LossEntry => ({ kind: "lossy", landing, note })
const dropped = (note: string): LossEntry => ({ kind: "dropped", landing: "none", note })

const OPS = dropped("operational event, not sent (the default projection already filters it)")

/**
 * 各档信任的长相（不加框 / `<system_note>` / relayed / untrusted 框）只经 core 呈现函数定，不算有损；
 * relayed / untrusted 框里转义过本框的闭合才算（落点 note 用 core `FRAME_ESCAPED_NOTE`）
 */
const ESCAPED = FRAME_ESCAPED_NOTE

export const TANSTACK_LOSS_MATRIX: Readonly<Record<string, readonly LossEntry[]>> = {
  "core.user_message": [
    exact("user"),
    lossy(
      "user",
      `a user message sitting between a tool_call and its tool_result is moved after that batch of results (tool results must immediately follow their call), ${ESCAPED}, or an image stored by reference is replaced with placeholder text (the TanStack path does not load blobs), or an image whose type is outside image/jpeg, png, gif, webp (logged before that check existed) is replaced with placeholder text naming its type`,
    ),
  ],
  "core.model_text": [
    exact("assistant-text"),
    lossy("merged-text", "multiple text segments of one response are merged into a single string"),
  ],
  "core.model_thinking": [
    exact("thinking"),
    dropped(
      "thinking with no signature or from another source, or whose history changed since it was produced on a model that checks it (Claude 5.5 and later), is not sent (the provider would reject it)",
    ),
  ],
  "core.tool_call": [exact("tool-call")],
  "core.tool_result": [
    exact("tool"),
    lossy(
      "tool",
      `${ESCAPED}, or an image stored by reference is replaced with placeholder text (the TanStack path does not load blobs), or an image whose type is outside image/jpeg, png, gif, webp (logged before that check existed) is replaced with placeholder text naming its type`,
    ),
    lossy(
      "tool-error-field",
      "isError lands only in ModelMessage.error; whether the model is told is up to the adapter (placeholder and escape notes as for the tool landing may follow)",
    ),
  ],
  "core.system_note": [
    lossy(
      "user-role",
      "TanStack messages have no system role, so it is wrapped in a <system_note> tag and sent as user",
    ),
    // 非 system 信任的说明（模型写的 pin、handoff 摘要，缺省 untrusted 的记忆索引）：内层进 relayed / untrusted 框，可能带转义
    lossy("user-role", `${NOT_SYSTEM_TRUSTED_NOTE}; may be followed by: ${ESCAPED}`),
  ],
  "core.compaction": [
    lossy("user-text", "the summary is rendered as user-role text"),
    // 只有 untrusted 的摘要包框（core presentCompaction）
    lossy("user-text", `the summary is rendered as user-role text; ${ESCAPED}`),
  ],
  "core.approval_request": [OPS],
  "core.approval_decision": [OPS],
  "core.run_paused": [OPS],
  "core.run_resumed": [OPS],
  "core.budget_usage": [OPS],
  "core.memory_op": [OPS],
  "core.handoff": [OPS],
  "core.tool_started": [OPS],
  "core.tools_bound": [OPS],
  "core.run_ended": [OPS],
  "core.media_omitted": [OPS],
  "core.error": [OPS],
  "ext.*": [
    dropped(
      "host extension events have no general landing; translate the ones the model must see into core events in the projection layer",
    ),
  ],
}
