/**
 * 会话关键词搜索的 SQLite 参考实现（2026-12-12，AdRate 建议 22）。口径全在 core：预筛模式 `sessionSearchLikePattern`、
 * 单条命中 `searchHitOf`、扫描驱动 `scanSessionSearch`；这里只有"取下一批预筛候选"的一条 SQL。
 *
 * - 会话集合用 `json_each(?)` 一个参数传入，不分组；表名固定 `reins_events`（事件表名不可配）。
 * - `LIKE … ESCAPE '\'`：SQLite 的 LIKE 缺省只折叠 ASCII，与 core 口径正好一致；宿主开了 `PRAGMA case_sensitive_like`
 *   会变成大小写敏感（预筛不再是超集），README 注明。
 * - session_id 按缺省 BINARY 排序即 UTF-8 字节序 = 码点序，与 pg 的 `COLLATE "C"`、内存版一致。
 * - 位置取自壳列，读不出的行也有位置。
 */
import {
  type SessionSearchCandidate,
  type SessionSearchOptions,
  type SessionSearchResult,
  scanSessionSearch,
  sessionSearchLikePattern,
} from "@reinsjs/core"
import type { SqliteDatabase } from "./driver.js"

/** 预筛 SQL 的类型字面量（与 core `SEARCH_EVENT_TYPES` 同一组，跨包用例锁住） */
export const SQLITE_SEARCH_TYPES_SQL = "('core.user_message','core.model_text','core.handoff')"

const SELECT = `SELECT session_id, seq, at, data FROM reins_events
WHERE session_id IN (SELECT value FROM json_each(?)) AND type IN ${SQLITE_SEARCH_TYPES_SQL} AND data LIKE ? ESCAPE '\\'`
const ORDER = "ORDER BY at DESC, session_id DESC, seq DESC"

export const SQLITE_SEARCH_FIRST_SQL = `${SELECT}
${ORDER} LIMIT ?`
export const SQLITE_SEARCH_NEXT_SQL = `${SELECT}
AND (at, session_id, seq) < (?, ?, ?)
${ORDER} LIMIT ?`

interface Row {
  session_id: string
  seq: number | bigint
  at: number | bigint
  data: string
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * 在一组会话里逆时间搜关键词，返回命中位置（不带正文）。会话数上限、入参校验、停止条件见 core `scanSessionSearch`。
 * 返回形状与 core `searchSessionEvents` 相同，可直接接 brain `sessions` 的 `source.search`
 */
export function sqliteSearchSessionEvents(
  db: SqliteDatabase,
  opts: SessionSearchOptions,
): Promise<SessionSearchResult> {
  return scanSessionSearch(opts, ({ sessionIds, query, after, limit }) => {
    const ids = JSON.stringify(sessionIds)
    const pattern = sessionSearchLikePattern(query)
    const rows = (
      after === undefined
        ? db.prepare(SQLITE_SEARCH_FIRST_SQL).all(ids, pattern, limit)
        : db.prepare(SQLITE_SEARCH_NEXT_SQL).all(ids, pattern, after.at, after.sessionId, after.seq, limit)
    ) as Row[]
    return rows.map(
      (row): SessionSearchCandidate => ({
        sessionId: String(row.session_id),
        seq: Number(row.seq),
        at: Number(row.at),
        data: parse(row.data),
      }),
    )
  })
}
