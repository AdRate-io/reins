/**
 * 会话关键词搜索的 Postgres 参考实现（2026-12-12，AdRate 建议 22）。口径全在 core：预筛模式 `sessionSearchLikePattern`、
 * 单条命中 `searchHitOf`、扫描驱动 `scanSessionSearch`（停止条件、续扫位置、`exhausted`）；这里只有"取下一批预筛候选"的一条 SQL。
 *
 * - **类型写成 SQL 字面量**：宿主可以照它建部分索引（README）。与 core `SEARCH_EVENT_TYPES` 由跨包用例锁同。
 * - **session_id 一律按 `COLLATE "C"` 比较与排序**：列没有 COLLATE，glibc 的 en_US.UTF-8 不按字节比（大小写、标点在第一层被忽略），
 *   与 sqlite / 内存的码点序分叉；CI 的 alpine（musl）却等于字节序，不写也测不出。
 * - **读 `data::text`、由本包解析**（与事件读取同一取向，踩坑 47）；位置取自壳列（`at::text` 再转数字，bigint 经驱动读回可能是字符串），
 *   读不出的行也有位置。
 * - **预筛也写 `COLLATE "C"`**：C 排序下 `ILIKE` 只折叠 ASCII，与 core 口径完全一致。不写时按库的 locale 折叠——ICU 库对整串转小写
 *   看上下文（希腊字母 Σ 词尾变 ς、词中变 σ），查询与正文分开转就对不上，`'ΑΣΤΡΟ' ILIKE '%ΑΣ%'` 为假，真命中被漏掉；
 *   tr_TR 下 `I` / `i` 也不成对。三元组索引因此建在 `(data::text COLLATE "C")` 上，否则这条查询用不上它。
 *   旧的二次编码行（`sql.ts` 兼容分支）对含 `"` `\` 的查询会漏——README 注明的已知边界。
 */
import {
  type SessionSearchCandidate,
  type SessionSearchOptions,
  type SessionSearchResult,
  scanSessionSearch,
  sessionSearchLikePattern,
} from "@reinsjs/core"
import type { PgClient } from "./client.js"
import { eventOf } from "./sql.js"

/** 预筛 SQL 的类型字面量（与 core `SEARCH_EVENT_TYPES` 同一组，跨包用例锁住） */
export const PG_SEARCH_TYPES_SQL = "('core.user_message','core.model_text','core.handoff')"

const SELECT = `SELECT session_id, seq, at::text AS at, data::text AS data FROM reins_events
WHERE session_id = ANY($1::text[]) AND type IN ${PG_SEARCH_TYPES_SQL} AND data::text COLLATE "C" ILIKE $2`
const ORDER = `ORDER BY at DESC, session_id COLLATE "C" DESC, seq DESC`

/** 首批 */
export const PG_SEARCH_FIRST_SQL = `${SELECT}
${ORDER} LIMIT $3`
/** 续扫：键集条件严格排在上一位置之后 */
export const PG_SEARCH_NEXT_SQL = `${SELECT}
AND (at, session_id COLLATE "C", seq) < ($3::bigint, $4::text COLLATE "C", $5::integer)
${ORDER} LIMIT $6`

/**
 * 建议的部分三元组索引（需 `pg_trgm` 扩展）：预筛 `data::text ILIKE` 沿它走。中文 1～2 字的查询凑不出三元组，用不上它、每批都是全扫
 */
export const PG_SEARCH_TRGM_INDEX_SQL = `CREATE INDEX IF NOT EXISTS reins_events_search_trgm ON reins_events USING gin ((data::text COLLATE "C") gin_trgm_ops) WHERE type IN ${PG_SEARCH_TYPES_SQL}`
/**
 * 建议的部分 B-tree 索引：续扫按全序沿它走。每批都要对集合里全部会话重求预筛再排序，一次工具调用最多约 20 个来回
 */
export const PG_SEARCH_ORDER_INDEX_SQL = `CREATE INDEX IF NOT EXISTS reins_events_search_order ON reins_events (at DESC, session_id COLLATE "C" DESC, seq DESC) WHERE type IN ${PG_SEARCH_TYPES_SQL}`

function parse(text: unknown): unknown {
  try {
    return eventOf(text)
  } catch {
    return undefined
  }
}

/**
 * 在一组会话里逆时间搜关键词，返回命中位置（不带正文）。每批一条语句；会话数上限、入参校验、停止条件见 core `scanSessionSearch`。
 * 返回形状与 core `searchSessionEvents` 相同，可直接接 brain `sessions` 的 `source.search`（`next` 当 cursor、`!exhausted` 当 incomplete）。
 * 建议用搜索专用的连接池并在上面设 `statement_timeout`（设在主池会影响 append）
 */
export function pgSearchSessionEvents(
  client: PgClient,
  opts: SessionSearchOptions,
): Promise<SessionSearchResult> {
  return scanSessionSearch(opts, async ({ sessionIds, query, after, limit }) => {
    const pattern = sessionSearchLikePattern(query)
    const res =
      after === undefined
        ? await client.query(PG_SEARCH_FIRST_SQL, [sessionIds, pattern, limit])
        : await client.query(PG_SEARCH_NEXT_SQL, [
            sessionIds,
            pattern,
            after.at,
            after.sessionId,
            after.seq,
            limit,
          ])
    return res.rows.map(
      (row): SessionSearchCandidate => ({
        sessionId: String(row.session_id),
        seq: Number(row.seq),
        at: Number(row.at),
        data: parse(row.data),
      }),
    )
  })
}
