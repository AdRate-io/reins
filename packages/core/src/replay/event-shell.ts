/**
 * 原始行的壳检查（真源索引）：存储读出的一行至少要是"对象 + 字符串 type + ≥ 1 的整数 seq"，读侧才谈得上
 * 按类型分流、按 seq 定位。比注册表的 `assertBase` 宽得多——只为"认得出这是第几条、什么类型"，
 * 其余字段由各读者自己按需守卫。`transcriptOf` 与 fork 的 `forkPointOf` / `branchReplyOf` 共用这一口径。
 */
import type { Event } from "../events/base.js"

/** 认得出 type 与 seq 的原始行。通过不代表是合规事件：只说明能按类型分流、按 seq 定位 */
export function isEventShell(x: unknown): x is Event {
  if (typeof x !== "object" || x === null) return false
  const r = x as Record<string, unknown>
  return typeof r.type === "string" && Number.isInteger(r.seq) && (r.seq as number) >= 1
}
