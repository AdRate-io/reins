/**
 * 会话 id 的字符口径（真源索引）。原是 server/handler.ts 的本地正则，2026-12-07 挪进 core 共用：
 * HTTP 边界（server）与跨会话工具（brain sessions、branches）判的是同一件事——这个 id 能不能被外部点名。
 */

/**
 * 可见 ASCII（0x21–0x7e，不含空格）。会话 id 会被回写进 `X-Reins-Session` header，越界值让 `new Response(...)` 抛 TypeError
 * 变成 500；比 latin1 更严是为了"一句话说得清 + 回写值不被 header 的首尾 trim 改变"。uuidv7、nanoid、`user:1/sess-2` 都通过
 */
export const SESSION_ID_RE = /^[\x21-\x7e]+$/

/** 能被跨会话工具点名的会话 id 的长度上限（server 的 HTTP 入口不加这道长度限制，行为不变） */
export const SESSION_ID_MAX = 256

/**
 * 能被跨会话工具点名的会话 id：字符串、过 `SESSION_ID_RE` 且不超过 `SESSION_ID_MAX`。
 * 不合规的会话照样能自己跑（id 由宿主定），只是不能被别的会话读取或分叉
 */
export function isAddressableSessionId(x: unknown): x is string {
  return typeof x === "string" && x.length <= SESSION_ID_MAX && SESSION_ID_RE.test(x)
}
