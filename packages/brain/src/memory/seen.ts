/**
 * 模型看到的是哪一版记忆（2026-12-25，Onkeep 建议 9）。
 *
 * 记忆是普通文件，用户会在编辑器里改，别的会话也会写。模型按旧内容整份重写、按行号插入、删除时，会把中间改过的悄悄盖掉。
 * `writeIf` 只保证一条命令内从读到写之间没人改过，管不到"模型手里的内容早已过期"。
 *
 * "看到的是哪一版"从会话日志推出，不存内存：重启、换实例、分支会话都有效。算看过的有：`view` 过的文件；记忆目录里带了全文的
 * 和空的；自己 `create` 写下的；自己 `str_replace` / `insert` 改完的（改之前那一版也看过才算——否则是照着旧内容改了别处，
 * 用户新写的那部分模型仍不知道）；被拒绝时附给它看的。摘要记在 `memory_op.digest` 与目录快照说明的 `meta.memoryIndex.digests`。
 */
import { type CoreEventOf, type Event, isEventShell, type MemoryOpPayload } from "@reinsjs/core"
import { isSnapshotPin, pinMetaOf } from "../pins/pins.js"
import { MEMORY_INDEX_PIN_NAME } from "./memory-index.js"
import { isUnder } from "./paths.js"

const encoder = new TextEncoder()

/** 内容摘要：SHA-256 前 16 位十六进制。按原文算、不 trim：按行号插入在意开头的空行 */
export async function contentDigest(content: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(content))
  return Array.from(new Uint8Array(hash).subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")
}

/** 文件夹摘要：里面有哪些文件、各是哪一版。路径取相对的 */
export function directoryDigest(
  files: readonly { path: string; digest: string }[],
  dir: string,
): Promise<string> {
  const entries = files
    .map((f) => [f.path.slice(dir.length + 1), f.digest] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return contentDigest(JSON.stringify(entries))
}

/**
 * 路径 → 模型最后看到的那一版的摘要。文件夹路径上的是"列给它看过的那批文件"的摘要（`directoryDigest`）。
 *
 * `toolCallId` 是正在执行的这次调用。看到的东西（`view`、目录快照）只认它发出之前的：同一批里 `view` + `create` 一起发，
 * 写 `create` 时还没看到 `view` 的结果。自己写下的不限：否则同一批连续改同一个文件会被拦。
 */
export function seenMemoryOf(events: readonly unknown[], toolCallId: string): ReadonlyMap<string, string> {
  const ordered = events.filter(isEventShell).sort((a, b) => a.seq - b.seq)
  let callSeq = Number.POSITIVE_INFINITY
  for (const e of ordered) {
    if (e.type === "core.tool_call" && fieldsOf(e.payload).toolCallId === toolCallId) callSeq = e.seq
  }
  const seen = new Map<string, string>()
  const forget = (path: string) => {
    for (const p of [...seen.keys()]) if (p === path || isUnder(path, p)) seen.delete(p)
  }
  for (const e of ordered) {
    if (e.type === "core.system_note") {
      if (e.seq >= callSeq || !isMemoryIndexNote(e)) continue
      for (const [path, digest] of Object.entries(indexDigestsOf(e))) {
        if (typeof digest === "string") seen.set(path, digest)
      }
      continue
    }
    if (e.type !== "core.memory_op") continue
    const { op, path, toPath, digest, baseDigest } = fieldsOf(e.payload) as Partial<MemoryOpPayload>
    if (typeof path !== "string") continue
    switch (op) {
      case "view":
        if (typeof digest === "string" && e.seq < callSeq) seen.set(path, digest)
        break
      case "create":
        if (typeof digest === "string") seen.set(path, digest)
        break
      case "str_replace":
      case "insert":
        // 改之前那一版没看过：留着旧记录，下次比对自然不符
        if (typeof digest === "string" && typeof baseDigest === "string" && seen.get(path) === baseDigest)
          seen.set(path, digest)
        break
      case "delete":
        forget(path)
        break
      case "rename": {
        if (typeof toPath !== "string") break
        const moved = [...seen].filter(([p]) => p === path || isUnder(path, p))
        forget(path)
        // 目标此前不存在；还留着的是它上一次存在时的记录
        forget(toPath)
        for (const [p, d] of moved) seen.set(toPath + p.slice(path.length), d)
        break
      }
    }
  }
  return seen
}

const isMemoryIndexNote = (e: Event): e is CoreEventOf<"core.system_note"> =>
  // 原始行没过注册表：payload 可能不是对象，pins 的判定函数直接读它的字段
  typeof e.payload === "object" &&
  e.payload !== null &&
  isSnapshotPin(e) &&
  pinMetaOf(e as CoreEventOf<"core.system_note">)?.spec === MEMORY_INDEX_PIN_NAME

function indexDigestsOf(e: CoreEventOf<"core.system_note">): Record<string, unknown> {
  return fieldsOf(fieldsOf(e.payload.meta?.memoryIndex).digests)
}

/** 日志按原始行读、没过注册表：不是对象就当没有字段 */
function fieldsOf(x: unknown): Record<string, unknown> {
  return typeof x === "object" && x !== null ? (x as Record<string, unknown>) : {}
}
