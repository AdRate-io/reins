/**
 * sessions 内部共用的文本小件（不经 index.ts 导出；compact 的 recall 也用 `authorOf`）：自由文本转义、消息作者、
 * 会话 id 与工具名的显示形式、续读提示的长短两式。
 *
 * 页长保证靠这里：页头 / 表头里显示的会话 id 与工具名都有上限，所以表头有界；续读 / 下一页提示要带**原样** id 才能照抄，
 * id 太长（含转义后翻倍的字符，或当前会话本来就没有长度限制）挤得正文放不下 `MIN_BODY_ROOM` 时，退成不带 id 的短句。
 */
import { clipText, SESSION_DECISION_TEXT_MAX } from "./rules.js"

export const q = (s: string): string => JSON.stringify(s)

/**
 * 一条 user_message 的作者与来源（真源索引「消息作者的显示口径」）：actor user 写 `user`，其余写 actor，带来源时
 * `actor("来源")`（来源截断后转义）。session_read / session_search 的发言者与 recall / session_recall 的表头都只经这里——
 * 不写作者时分支回复、分支任务、宿主投递都会被说成 "user message"
 */
export function authorOf(actor: string, source: string | undefined): string {
  if (actor === "user") return "user"
  return source !== undefined ? `${actor}(${q(clipText(source, SESSION_DECISION_TEXT_MAX))})` : actor
}

/** 页头 / 表头里显示的会话 id 上限（字符，截断以 "…" 结尾）；照抄用的续读提示另带原样 id */
export const SESSION_ID_SHOWN_MAX = 80
export const shownSessionId = (id: string): string => q(clipText(id, SESSION_ID_SHOWN_MAX))

/** 工具名显示上限 */
export const TOOL_NAME_SHOWN_MAX = 64

/** 工具名：合规的标识符原样，否则截断后当自由文本转义（孤儿结果的名字取自结果事件，不受厂商命名规则约束） */
export function toolNameOf(name: string): string {
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(name) ? name : q(clipText(name, TOOL_NAME_SHOWN_MAX))
}

/** 一页正文至少要留的字符数：带原样 id 的提示挤得比这还少时改用短句 */
export const MIN_BODY_ROOM = 200
