/**
 * 分支判定与 id 推导（异步分支 fork 方案第二节）。
 *
 * - `forkTaskOf`：本会话是不是分支——找 provenance.source 为 `fork.task` 的 core.user_message。只看壳与原始字段、不过注册表：
 *   fork、fork_send、branchReplyOf 与宿主的续跑扫描都调它（真源索引「分支判定」）。
 * - `deliveryIdOf` / `deriveBranchId`：fork 与 fork_send 只经这两个函数拼 id，重放与"认出已开的分支"才稳定。
 */
import { type Event, isAddressableSessionId, isEventShell } from "@reinsjs/core"
import { FORK_TASK_SOURCE } from "./rules.js"

/** 本会话是不是分支：第一条来源为 `fork.task`、ref 为非空字符串的 core.user_message；不是分支返回 undefined */
export function forkTaskOf(raw: readonly unknown[]): { seq: number; parentSessionId: string } | undefined {
  for (const e of raw) {
    if (!isEventShell(e) || e.type !== "core.user_message") continue
    const p = (e as { provenance?: unknown }).provenance as { source?: unknown; ref?: unknown } | undefined
    if (typeof p !== "object" || p === null || p.source !== FORK_TASK_SOURCE) continue
    if (typeof p.ref !== "string" || p.ref === "") continue
    return { seq: e.seq, parentSessionId: p.ref }
  }
  return undefined
}

/** 投递幂等键：本次调用所在会话 + toolCallId（重放时不变） */
export const deliveryIdOf = (sessionId: string, toolCallId: string): string => `${sessionId}/${toolCallId}`

/** 缺省分支 id */
export const defaultBranchSessionId = (parentSessionId: string, toolCallId: string): string =>
  `${parentSessionId}/fork/${toolCallId}`

export type DerivedBranchId =
  | { ok: true; id: string }
  | { ok: false; why: "threw" | "invalid"; detail: string }

/**
 * 推导分支 id：回调抛错、返回值不是字符串、不过 `isAddressableSessionId`、等于主会话 id 都判 not ok。
 * `detail`：抛错时是错误 message，不合规时是返回值的 JSON（或 String）
 */
export function deriveBranchId(
  derive: ((parentSessionId: string, toolCallId: string) => string) | undefined,
  parentSessionId: string,
  toolCallId: string,
): DerivedBranchId {
  let id: unknown
  try {
    id = (derive ?? defaultBranchSessionId)(parentSessionId, toolCallId)
  } catch (err) {
    return { ok: false, why: "threw", detail: err instanceof Error ? err.message : String(err) }
  }
  if (!isAddressableSessionId(id) || id === parentSessionId) {
    let detail: string
    try {
      detail = JSON.stringify(id) ?? String(id)
    } catch {
      detail = String(id)
    }
    return { ok: false, why: "invalid", detail }
  }
  return { ok: true, id }
}

/**
 * 成功的调用：配对 tool_result `isError === false` 的 toolCallId 集合。fork_send 认"开成功的分支"与
 * `forkMessagesOf` 认"发成功的追加消息"只经它判
 */
export function succeededCallIds(shells: readonly Event[]): Set<string> {
  const out = new Set<string>()
  for (const e of shells) {
    if (e.type !== "core.tool_result") continue
    const p = e.payload as { toolCallId?: unknown; isError?: unknown } | null
    if (typeof p?.toolCallId === "string" && p.isError === false) out.add(p.toolCallId)
  }
  return out
}
