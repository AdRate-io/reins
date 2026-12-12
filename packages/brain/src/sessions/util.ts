/**
 * sessions 内部共用的小件（不经 index.ts 导出）：工具结果的两种形状、对象判定、中止检查、错误文本。
 */
import type { ContentPart, ToolContext } from "@reinsjs/core"

export type ToolOutput = { content: ContentPart[]; isError: boolean }
export const ok = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: false })
export const fail = (text: string): ToolOutput => ({ content: [{ type: "text", text }], isError: true })

export const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null
export const isPosInt = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 1

/** 中止检查：已中止就抛 signal.reason，由循环按既有口径收尾 */
export function throwIfAborted(ctx: ToolContext): void {
  if (ctx.signal?.aborted) throw ctx.signal.reason
}

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** 每个实例每种原因只告警一次 */
export type WarnOnce = (key: string, message: string) => void
