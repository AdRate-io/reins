/**
 * 分支判定与 id 推导（异步分支 fork 方案第二节）。
 *
 * - `branchTaskOf`：本会话是不是分支——找 provenance.source 为 `fork.task` 的 core.user_message。只看壳与原始字段、不过注册表：
 *   fork、branch_send、branchReplyOf 与宿主的续跑扫描都调它（真源索引「分支判定」）。
 * - `deliveryIdOf` / `deriveBranchId`：fork 与 branch_send 只经这两个函数拼 id，重放与"认出已开的分支"才稳定。
 */
import { type Event, isAddressableSessionId, isEventShell } from "@reinsjs/core"
import {
  BRANCH_SEND_TOOL_NAME,
  BRANCH_TASK_SOURCE,
  DELEGATE_TOOL_NAME,
  FORK_TOOL_NAME,
  KIND_NAME_RE,
  LEGACY_SEND_TOOL_NAME,
} from "./rules.js"

/** 追加消息工具名的全部写法：现名 + 改名前的 `fork_send`（老会话主时间线里的调用要能重建）。认追加消息只经这里 */
export const SEND_TOOL_NAMES: ReadonlySet<string> = new Set([BRANCH_SEND_TOOL_NAME, LEGACY_SEND_TOOL_NAME])

/**
 * 本会话是不是分支：第一条来源为 `fork.task`、ref 为非空字符串的 core.user_message；不是分支返回 undefined。
 * `agentKind`：子代理分支（delegate 写的任务，`payload.meta.delegateKind` 是合规类名）给出，fork 分支没有——宿主续跑扫描据此选 agent
 */
export function branchTaskOf(
  raw: readonly unknown[],
): { seq: number; parentSessionId: string; agentKind?: string } | undefined {
  for (const e of raw) {
    if (!isEventShell(e) || e.type !== "core.user_message") continue
    const p = (e as { provenance?: unknown }).provenance as { source?: unknown; ref?: unknown } | undefined
    if (typeof p !== "object" || p === null || p.source !== BRANCH_TASK_SOURCE) continue
    if (typeof p.ref !== "string" || p.ref === "") continue
    const kind = delegateKindOf(e)
    return { seq: e.seq, parentSessionId: p.ref, ...(kind !== undefined ? { agentKind: kind } : {}) }
  }
  return undefined
}

/** 任务消息里的子代理类名（`payload.meta.delegateKind`）；不合规为 undefined */
export function delegateKindOf(e: Event): string | undefined {
  const meta = (e.payload as { meta?: unknown } | null)?.meta as { delegateKind?: unknown } | undefined
  const kind = typeof meta === "object" && meta !== null ? meta.delegateKind : undefined
  return typeof kind === "string" && KIND_NAME_RE.test(kind) ? kind : undefined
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
 * 成功的调用：配对 tool_result `isError === false` 的 toolCallId 集合。`openedBranchOf` 认"开成功的分支"与
 * `branchMessagesOf` 认"发成功的追加消息"只经它判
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

/** 开分支的调用（fork / delegate）：本会话开成功的那次 */
export interface OpenedBranch {
  /** 开这个分支的 fork / delegate 调用 */
  toolCallId: string
  name: "fork" | "delegate"
  /** delegate 调用的 `to`（fork 没有） */
  agentKind?: string
}

/**
 * 本会话开成功的分支里 id 等于 branch 的那个（真源索引「开过的分支」）：成功（`succeededCallIds`）的 fork / delegate 调用里，
 * 按它的 toolCallId 重新推导出的 id 等于 branch。branch_send、branch_stop 只经它找分支（与 fetch_blob 按"本会话引用过"授权同一思路）。
 * `derive` 是本会话的推导（toolCallId → 分支 id，推不出为 undefined）
 */
export function openedBranchOf(
  timeline: readonly Event[],
  branch: string,
  derive: (toolCallId: string) => string | undefined,
): OpenedBranch | undefined {
  const succeeded = succeededCallIds(timeline)
  for (const e of timeline) {
    if (e.type !== "core.tool_call") continue
    const p = e.payload as { toolCallId?: unknown; name?: unknown; args?: unknown } | null
    if (p?.name !== FORK_TOOL_NAME && p?.name !== DELEGATE_TOOL_NAME) continue
    if (typeof p.toolCallId !== "string" || !succeeded.has(p.toolCallId)) continue
    if (derive(p.toolCallId) !== branch) continue
    if (p.name === FORK_TOOL_NAME) return { toolCallId: p.toolCallId, name: "fork" }
    const to = (p.args as { to?: unknown } | null | undefined)?.to
    return {
      toolCallId: p.toolCallId,
      name: "delegate",
      ...(typeof to === "string" && KIND_NAME_RE.test(to) ? { agentKind: to } : {}),
    }
  }
  return undefined
}
