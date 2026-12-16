/**
 * 批准说明（OPT-261216-2，方案 2026-12-16-处境事实对模型可见 §A）：宿主经 `decisions` 批准的调用真正执行后，
 * 结果后面紧跟一条模型可见的 `system_note(kind=host)`，让模型知道"这次调用是谁批准后才执行的"。
 * 看不见时被问"谁批的"，两族模型几乎都会肯定地说"没人审批"并自责（处境事实探针）。
 *
 * - 为什么落盘而不在呈现层由 `approval_decision` 现译：要说的是"批准**之后执行了**"，牵涉结论与执行两条事件，
 *   结论之后还可能被 ttl 过期、deny 规则、"结果未知"拦下，只有循环在执行那一刻确知；呈现层现推就要复刻这套判定。
 * - 为什么与结果同一次 append：说明依据的"刚执行过"只在内存里，分两次写、进程死在中间就再也补不回来。
 * - `by` 白名单只挡空白、换行、标点并限长，写不出带格式的长段指令；挡不住无空格的短句（中文、驼峰），
 *   所以 `by` 的内容按审批方自己的话对待——审批本身由框架执行，模型被说服也绕不过。
 */
import type { CoreEventDraft } from "../events/create.js"
import { quoteToolName } from "./tools.js"
import type { ToolCallEvent } from "./types.js"

/**
 * 能原样写进批准说明的 `by`：字母数字开头，字母数字与 `._@:+-`，1～32 字符。
 * 只挡空白、换行、标点并限长；挡不住无空格的短句，`by` 的内容属审批方的可信范围
 */
export const APPROVER_SHOWN_RE = /^[\p{L}\p{N}][\p{L}\p{N}._@:+-]{0,31}$/u

/** 宿主批准后执行了的调用，跟在结果后的那句说明（模型可见）。`by` 不是字符串或不匹配 APPROVER_SHOWN_RE 时走无名版本 */
export function approvedCallNoteText(name: string, by: unknown): string {
  // 先判 typeof：`by` 可能从日志读出（注册表不校验载荷）或由进程内宿主传入非字符串，RE.test(undefined) 会测 "undefined" 而通过
  const shown = typeof by === "string" && APPROVER_SHOWN_RE.test(by) ? ` by ${by}` : ""
  return `This ${quoteToolName(name)} call ran after it was approved${shown}.`
}

/** 那条说明的草稿：actor host、kind host、parentId 指向调用、meta.approval 记 toolCallId 与原始 by；不带 provenance */
export function approvedCallNoteDraft(call: ToolCallEvent, by: unknown): CoreEventDraft {
  const { toolCallId, name } = call.payload
  return {
    // actor host 与工具表变化说明同一写法（tools-bound.ts），缺省 trust = system。
    // 不带 provenance：server 信箱的认领键对 source、ref 都非空的 system_note 生效，带上会混进去重
    type: "core.system_note",
    actor: "host",
    parentId: call.id,
    payload: {
      kind: "host",
      text: approvedCallNoteText(name, by),
      // 不进模型；by 记原值（未经白名单），给宿主 UI / eval 认这条说明
      meta: { approval: { toolCallId, by } },
    },
  }
}
