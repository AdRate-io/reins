/**
 * 脑子说明与摘要落成文本时的包装，以及说明走哪个角色的规则（三条线共用）。
 * `<system_note kind>` 外框只由 core `systemNoteFrame` 产出（与 lowering-pi、TanStack 适配器同一份），这里不另写。
 */
import { type LoweringCapabilities, NOT_SYSTEM_TRUSTED_NOTE } from "@reinsjs/core"

/**
 * 指令类说明（`SystemNotePayload.directive`）的落点说明：上游接受中途 system 也走带标签的 user 文本——
 * 有的上游收下中途 system 却不执行其中的指令（踩坑 42），user 文本两条实测线路都照做
 */
export const DIRECTIVE_NOTE =
  "the note is a directive the model must act on, so it is wrapped in a <system_note> tag and sent with the user role"

/** compaction 摘要以 user 文本呈现时的前缀 */
export function framedSummary(summary: string): string {
  return `[Summary of earlier conversation]\n${summary}`
}

/** 判定说明角色所需的事实（IR 的 system_note 条目） */
interface NoteFacts {
  directive: boolean
  systemTrusted: boolean
}

/**
 * 说明能否以 system / developer 角色发出（三条线同一规则，各线自己的位置规则另算）：上游收中途 system、不是指令、
 * 事件 trust 是 system。system 角色只留给框架与宿主的话——模型写的 pin、handoff 摘要、缺省 untrusted 的记忆索引
 * 进了 system 角色，模型就分不出那是谁说的
 */
export function noteTakesSystemRole(item: NoteFacts, capabilities: LoweringCapabilities): boolean {
  return capabilities.midConversationSystem && !item.directive && item.systemTrusted
}

/**
 * 说明改走 user 位置时的落点说明，按原因优先级：指令 → 上游不收中途 system（`unsupported`，各线措辞不同）→ 信任不够。
 * 只在 `noteTakesSystemRole` 为假时调
 */
export function userRoleNoteOf(
  item: NoteFacts,
  capabilities: LoweringCapabilities,
  unsupported: string,
): string {
  if (item.directive) return DIRECTIVE_NOTE
  if (!capabilities.midConversationSystem) return unsupported
  return NOT_SYSTEM_TRUSTED_NOTE
}
