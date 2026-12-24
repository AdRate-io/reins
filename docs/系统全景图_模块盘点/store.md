# 模块盘点：@reinsjs/store-sqlite / @reinsjs/store-pg

> 对应技术方案 §5、任务 B9（S3 为 SQLite 驱动选型 spike）、D4（pg run 租约）。以代码为准，写于 2026-09-10，2026-09-14 D4 更新，2026-11-05 postgres.js 适配与文本过库更新。

## 1 架构概览

两个**可选**存储包，各自把 `@reinsjs/core` 的存储接口（`EventLog` / `BlobStore` / `MemoryStore`，pg 另有 `RunLease`，定义在 `packages/core/src/store/types.ts`）落到一种数据库上，合起来由 `sqliteStores(db, opts)` / `pgStores(client, opts)` 打包成 `Stores`，直接交给 `createAgent({ store })`。

依赖方向是单向的：

```
@reinsjs/core（接口 types.ts + 错误 errors.ts + 一致性套件 core/src/testing/）
        ▲                                  ▲
        │ dependencies: workspace:*        │
@reinsjs/store-sqlite                 @reinsjs/store-pg
   └ /node 子路径 → node:sqlite        └ devDep: pg / @electric-sql/pglite / postgres 3 + 4 / drizzle-orm（仅测试）
   （两包另有 devDep `@reinsjs/brain`，只给记忆条件写的跨包并发用例，2026-12-12）
```

- 两个 store 包**互不依赖**，也不被 core 依赖；core 不知道它们存在。
- 运行时依赖只有 `@reinsjs/core` 一个。数据库驱动**不进 dependencies**：由宿主自己 `new DatabaseSync(...)` / `new Pool(...)` 后把对象传进来，包只认接口形状。
- 零 `node:*` 的硬约束：`@reinsjs/store-sqlite` 主入口与 `@reinsjs/store-pg` 全包都没有 `node:*`；唯一的例外是子路径 `@reinsjs/store-sqlite/node`（`src/node.ts`），它存在的目的就是 import `node:sqlite`。
- **共跑一套一致性测试**：`@reinsjs/core/testing` 导出 `eventLogConformance` / `blobStoreConformance` / `memoryStoreConformance`（文件 `packages/core/src/testing/event-log.ts`、`blob-store.ts`、`memory-store.ts`，公共断言与 `collect` 在 `harness.ts`）。套件只要 `{ describe, it }`，断言自带、不绑 vitest。两包各自把 `sqliteStores(...)` / `pgStores(...)` 的三个成员喂给同一组套件（`sqlite.test.ts` 顶部、`pg.test.ts` 的 `fresh()`），内存实现 `InMemoryEventLog` 是基准，特有行为测试再直接与它 `deepEqual` 对比。

## 2 文件清单

| 路径 | 职责 |
| --- | --- |
| `packages/store-sqlite/src/index.ts` | 桶文件，再导出全部；文件头说明"一份 SQL、驱动由运行时给" |
| `packages/store-sqlite/src/driver.ts` | 驱动最小形状 `SqliteDatabase = { exec, prepare }`、`transaction()` 同步事务、`isUniqueViolation()` |
| `packages/store-sqlite/src/schema.ts` | `sqliteSchemaSql({ memoryTable })` 三张建表语句（`SQLITE_SCHEMA_SQL` 是缺省表名版）+ 幂等 `migrateSqlite(db, opts)`；`assertTableName` 表名白名单、`DEFAULT_MEMORY_TABLE` |
| `packages/store-sqlite/src/event-log.ts` | `SqliteEventLog`：预编译 5 条语句，append / read / tail / fork |
| `packages/store-sqlite/src/blob-store.ts` | `SqliteBlobStore`：BLOB 列存字节，`slice` 用 `substr` 库内切，`stat` 用不取 bytes 列的预编译语句 |
| `packages/store-sqlite/src/memory-store.ts` | `SqliteMemoryStore(db, { table?, now? })`：path→content KV，前缀查询用 `substr`，表名构造期过白名单；`writeIf`（2026-12-12）每种情形一条带 `RETURNING path` 的语句、按返回行数判，三条语句首次调用才编译（`compileWriteIf`，失败不缓存），"此刻不存在"按 `get()` 真假判（node 回 undefined、bun 回 null，踩坑 60） |
| `packages/store-sqlite/src/search.ts` | 会话关键词搜索参考实现（2026-12-12，AdRate 建议 22）：`sqliteSearchSessionEvents(db, opts)` 只写"取下一批预筛候选"——`session_id IN (SELECT value FROM json_each(?))`、类型字面量 `SQLITE_SEARCH_TYPES_SQL`、`data LIKE ? ESCAPE '\'`、键集 `(at, session_id, seq) < (?, ?, ?)`、`ORDER BY at DESC, session_id DESC, seq DESC`（BINARY 即字节序），位置取自壳列；扫描、停止、续扫位置都交给 core `scanSessionSearch`。`SQLITE_SEARCH_FIRST_SQL` / `SQLITE_SEARCH_NEXT_SQL` 导出给用例锁文本 |
| `packages/store-sqlite/src/search.recipe.test.ts` | README "Keyword search across sessions" 配方（`searchOwnSessions`）的可执行版本，与 README 逐字一致 |
| `packages/store-sqlite/src/stores.ts` | `sqliteStores(db, { migrate?, memoryTable?, now? })` 组装 `Stores`，缺省建表，`memoryTable` 同时透传给建表与 MemoryStore |
| `packages/store-sqlite/src/node.ts` | `/node` 子路径：`openSqlite(path, opts)` 用 `node:sqlite` 开库，文件库缺省 WAL + busy_timeout |
| `packages/store-pg/src/index.ts` | 桶文件；文件头说明"只认 query，不开事务，连接池友好" |
| `packages/store-pg/src/client.ts` | 客户端最小形状 `PgClient = { query(text, params) → { rows } }`、`isUniqueViolation()`（SQLSTATE 23505） |
| `packages/store-pg/src/postgres-js.ts` | `postgresJsClient(sql)`：结构类型 `PostgresJsSql`（只用 `unsafe` 与 `options.transform`），`unsafe` 结果补成 `{ rows }`、参数复制一份；构造期拒绝 `transform.column/value/row.from` 任一设了的实例（`invalid_argument`） |
| `packages/store-pg/src/schema.ts` | `pgSchemaStatements({ memoryTable })` 逐条 DDL（`PG_SCHEMA_STATEMENTS` / `PG_SCHEMA_SQL` 是缺省表名版）+ 幂等 `migratePg(client, opts)`；`assertTableName`、`DEFAULT_MEMORY_TABLE` |
| `packages/store-pg/src/event-log.ts` | `PgEventLog`：append / fork 各是一条语句（事件绑 `text[]`、SQL 内 `::json`），read 分页、tail 倒排（取 `data::text`，`sql.ts` 的 `eventOf` 自己解析，字符串标量旧行再解一层） |
| `packages/store-pg/src/blob-store.ts` | `PgBlobStore`：`bytea` 列，`slice` 用 `substring(... FROM ... FOR ...)`，`stat` 的 SELECT 不取 bytes 列 |
| `packages/store-pg/src/memory-store.ts` | `PgMemoryStore(client, { table?, now? })`：`left()` 前缀匹配，`ORDER BY path COLLATE "C"`，表名构造期过白名单；`writeIf`（2026-12-12）每种情形一条语句（`INSERT … ON CONFLICT DO NOTHING` / `UPDATE … WHERE content = $n` / `DELETE … WHERE content = $n`，都 `RETURNING path`；两个 null 是一条 SELECT），不开事务 |
| `packages/store-pg/src/run-lease.ts` | D4 `PgRunLease(client)`：`reins_runs` 上三条单语句（acquire = `INSERT … ON CONFLICT DO UPDATE … WHERE 已过期 OR owner 相同 RETURNING`、renew = 条件 UPDATE、release = 按 owner DELETE），过期比的是 `(extract(epoch from now()) * 1000)::bigint` 库时钟；acquire 的抢占条件 `NOT (…)` 与 renew 的"持有中"条件都取自 `heldSql` |
| `packages/store-pg/src/run-states.ts` | 会话运行状态（2026-11-15）：`pgRunStates(client, ids)` 一条 SQL——`unnest($1::text[])` ⋈ `reins_runs`（`heldSql("r")`）⋈ LATERAL 按主键倒序取最后一条 `type = ANY($2)` 的事件（`$2` 绑 core `RUN_MARKER_TYPES`），解码走 `eventOf`、分类走 core `runStatusOf`（paused 带暂停原因码 `code`，2026-11-23，本包不改代码；asTool 移除前写下的老 `run_paused` 照常读——awaiting 的 subagent 项照实带出、`subagents` 键忽略，判定全在 core，`pg.test.ts` 有过库用例）；入参最多 `PG_RUN_STATES_MAX` = 500 个非空字符串，空数组回空 Map、重复合并、不存在的会话为 idle。PG 16.13 实测：单会话 20 万条非标记事件约 15 ms，500 会话一批 46～85 ms，不加索引 |
| `packages/store-pg/src/search.ts` | 会话关键词搜索参考实现（2026-12-12，AdRate 建议 22）：`pgSearchSessionEvents(client, opts)` 每批一条语句——`session_id = ANY($1::text[])`、类型字面量 `PG_SEARCH_TYPES_SQL`、`data::text COLLATE "C" ILIKE $2`（缺省转义符反斜杠；C 排序下只折叠 ASCII）、键集 `(at, session_id COLLATE "C", seq) < ($3::bigint, $4::text COLLATE "C", $5::integer)`、`ORDER BY at DESC, session_id COLLATE "C" DESC, seq DESC`；读 `at::text` 与 `data::text`（`eventOf` 解析，解不出的行 data 为 undefined、位置照给）；扫描交给 core `scanSessionSearch`。另导出 `PG_SEARCH_FIRST_SQL` / `PG_SEARCH_NEXT_SQL`（用例锁文本）与两条建议索引 `PG_SEARCH_TRGM_INDEX_SQL`（GIN 三元组建在 `(data::text COLLATE "C")` 上，要 pg_trgm）/ `PG_SEARCH_ORDER_INDEX_SQL`（按全序的部分 B-tree），都带同一组类型字面量 |
| `packages/store-pg/src/search.recipe.test.ts` | README "Keyword search across sessions" 配方（`searchOwnSessions`）的可执行版本，PGlite 上续搜两页 |
| `packages/store-pg/src/sql.ts` | 包内共享（不经 index 导出）：`DB_NOW_MS`（库时钟毫秒）、`heldSql(table)`（租约持有中判据，真源；别名在此一处拼）、`eventOf`（读侧解码，含二次编码旧行兼容） |
| `packages/store-pg/src/stores.ts` | `pgStores(client, { migrate?, memoryTable?, now? })` 组装 `Stores`（异步，因为建表要 await），含 `runLease` |
| `packages/store-pg/src/run-lease.cross.test.ts` | 跨包用例：两个 `@reinsjs/server` handler 各一个 `leasedRunRegistry`，共用 PGlite 里的租约与日志——第二个 POST 409、第一个跑完 `reins_runs` 清空、第二个再起成功、两个 run 的 seq 连续；另一例包一层租约，在 `release` 被调用那一刻查最后一条标记（done / 审批暂停 / error / 停止收尾 run 都已是终结事件，此刻 `pgRunStates` 判 running），锁住“终结事件先于释放租约”的无空档前提；第三例（2026-12-07，handler 进程内投递）：A 经 `submit` 起 run 占租约，B 对同会话 `submit` 得 `busy(other_instance)`、停止撞租约回原答复，释放后 B 再交同一草稿 `recorded`、新草稿 `started` |
| `packages/store-pg/src/run-states.recipe.test.ts` | README “Session status for a session list” 配方（`badgeOf` / `canDelete`）的可执行版本，与 README 逐字一致 |
| `sqlite.test.ts` / `pg.test.ts` | 各自挂一致性套件（pg 多一份 `runLeaseConformance`），再加特有行为：持久化与 WAL、`migrate:false`、与内存实现 deepEqual、千级事件分页、并发写 `seq_conflict`、前缀含 `%` `_` 的字面匹配、`memoryTable` 两表隔离 + 非法表名在建表前拒绝且不发语句、pg 租约（两实例同时 acquire 恰一个成功、过期后接手行被改写、`pgStores` 带 `runLease`）、pg 库内形状（`json_typeof = 'object'` 且 `data::text` 逐字等于 `JSON.stringify`，append 与 fork）与字符串标量旧行兼容、主键冲突在 `err.code = 23505` 被认出、真库并发 append 同一 seq 撞主键翻成 `seq_conflict`（仅真库列，20 轮至少撞到一次）；记忆条件写（2026-12-12）：官方实现提供 `writeIf`、brain memory 命令编辑 × 编辑 / 改名 × 编辑三种调度结果等价串行；会话关键词搜索（同日）：两包各挂 core `sessionSearchConformance`（结果与同一日志上的 core 通用参考实现逐条一致 + 写死的期望顺序，含 fork 会话里的 `"` `\` 与非 ASCII）、类型字面量与 `SEARCH_EVENT_TYPES` 同组、会话数超上限抛 `invalid_argument`；pg 另有 README 索引语句建得起来且建后结果不变、SQL 文本带 `COLLATE "C"`；sqlite 另有"bun 形状驱动"列（`get()` 查不到回 null）再跑一遍记忆一致性套件、语句首次调用才编译且老 SQLite 上只有条件写不可用、两个连接同一 expected 恰一个生效；pg 另有连接池上多实例同一 expected 并发每轮恰一个生效、八个会话同时 insert 同一文件不丢更新；列按 `BackendKind`（direct / real）决定跑哪些用例；pg 缺省只有 PGlite 直连，设 `REINS_PG_URL` 再加 pg、postgres.js 3 / 4、Drizzle 包过的 postgres.js 3 / 4 五列真库列（CI 必设，没设直接失败） |
| `packages/store-pg/src/postgres-js.test.ts` | 适配器本身：v3 / v4 的 camel、只改列名、自定义 value / row 在构造期拒绝且不连库；没有 `options` 的实例（tx / reserve）运行时拒绝、两版 `TransactionSql` 类型层 `@ts-expect-error` 锁住；`column.to` / `undefined` 放行；参数复制、结果补成 `{ rows }` |

**三张表与索引（pg 四张）。** 两边列名一致，只有类型不同：`reins_events`（`session_id` / `seq` / `id` / `type` / `at` / `data`，主键 `(session_id, seq)`），`reins_blobs`（`id` 主键 / `session_id` / `mime` / `size` / `created_at` / `bytes`），`reins_memory`（`path` 主键 / `content` / `updated_at`）；pg 另有 `reins_runs`（`session_id` 主键 / `owner` / `expires_at` bigint，D4 run 租约，`expires_at` 是**库时钟**的 Unix 毫秒）。SQLite 侧 `data` 是 `TEXT`、`bytes` 是 `BLOB`、时间是 `INTEGER`，且**故意不加 `STRICT`**（兼容更老的 SQLite，类型由写入端保证）；Postgres 侧 `data` 是 `json`、`bytes` 是 `bytea`、时间是 `bigint`（Unix 毫秒），`seq` 是 `integer`。**除主键外没有任何 `CREATE INDEX`**：事件查询全部走 `(session_id, seq)` 前缀，blob 与 memory 都按主键点查，`reins_blobs.session_id` 上没有索引（不存在按会话扫 blob 的查询）。事件整条以 JSON 存 `data`，读出来直接反序列化，壳字段只是给主键和排序用——所以 schema 演进由 core 的事件注册表 upcast 负责，表结构不用动。

## 3 核心流程

**append 的 seq 连续性校验（乐观并发 `seq_conflict`）** —— 两边语义相同，实现路子不同。

- SQLite（`SqliteEventLog.append`）：先在 JS 里查全批 `sessionId` 一致，否则 `session_mismatch`；空数组 `empty_batch`。然后进 `transaction()`（`BEGIN IMMEDIATE`，拿写锁）：`SELECT COALESCE(MAX(seq),0) FROM reins_events WHERE session_id = ?` 得末尾，`expected = last + 1`，逐条比对 `e.seq !== expected` 就抛 `seq_conflict`——**整批校验通过后才开始插**，所以"要么全写要么全不写"。事务外再兜一层：主键 `UNIQUE constraint failed` 被 `isUniqueViolation()` 认出来，翻译成 `seq_conflict`（同进程有 `BEGIN IMMEDIATE` 撞不到，这层是给多进程写同一个文件的）。
- Postgres（`PgEventLog.append`）：JS 里只校验批内自洽（同会话、逐条 +1、首条 ≥ 1），**末尾一致性交给 SQL 的 WHERE**：

  ```sql
  INSERT INTO reins_events (...)
  SELECT $1, u.seq, ..., u.data::json FROM unnest($2::int[], ..., $6::text[]) AS u(...)
  WHERE (SELECT COALESCE(MAX(seq),0) FROM reins_events WHERE session_id = $1) = $7   -- $7 = first.seq - 1
  RETURNING seq
  ```

  `RETURNING` 回来 0 行 = 末尾不符 = 一条都没插，此时再查一次末尾拼出准确的 `expected` 抛 `seq_conflict`；两个写入者同时通过 WHERE 则撞主键 23505，同样翻成 `seq_conflict`。整个 append 是**一条语句**，不开事务、不借连接，所以传 `Pool` 进来也是对的。

**read / tail。** `read` 两边都按 `READ_PAGE = 500` 分页：`WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT 500`，取回不足一页即结束，否则 `from += rows.length` 继续（依赖 seq 连续，这由 append 保证）。默认上界 SQLite 用 `Number.MAX_SAFE_INTEGER`、Postgres 用 `2_147_483_647`（`seq` 是 int4，绑定值超了会报类型错，所以宿主显式传的 `toSeq` 也先截到 int4、`fromSeq` 超出即不发查询，`MAX_SAFE_INTEGER` / `Infinity` 这类"读到末尾"写法与内存实现同样读到末尾）。`tail` 用 `ORDER BY seq DESC LIMIT n` 再 `.reverse()` 成升序。pg 两者都取 `data::text`、由 `eventOf` 解析（见第 4 节「文本过库」）；`n` 非负整数校验不过抛 `invalid_argument`，`n = 0` 直接返回 `[]`。read 出来的事件都是 `JSON.parse` 的新对象，天然是副本。

**fork。** 契约相同（复制 `[1, atSeq]`，保留 `id` 与 `seq`，只换 `sessionId`；`atSeq` 越界 `out_of_range`，目标非空 `target_not_empty`），实现分岔：

- SQLite 在一个事务里做完检查与复制，复制是纯 SQL 的 `INSERT ... SELECT ... json_set(data, '$.sessionId', ?) ... WHERE session_id = ? AND seq <= ?`——数据不出库。
- Postgres 没法这么干：`json` 列没有 `jsonb_set`，而换成 `jsonb` 会重排键序（见下）。所以 `fork` 先 `read()` 出来、在 JS 里 `{...e, sessionId}`、再用与 append 同款的 `INSERT … SELECT unnest(...) WHERE NOT EXISTS (SELECT 1 FROM reins_events WHERE session_id = $1)` 整批插回——这个 WHERE 让"检查目标为空"和"写入"落在同一条语句里，检查与插入之间有人抢写也不会交错（插 0 行 → `target_not_empty`）。

**blob put / get / stat / slice。** `put` 用 core 的 `uuidv7()` 生成 id，字符串按 UTF-8 `TextEncoder` 编码，记下 `size = byteLength` 与 `now()`。`get` 缺失抛 `not_found`，返回 `new Uint8Array(row.bytes)`（复制一份，不把驱动缓冲区交出去）。`slice(id, {start, end})` 把区间钳到非负后**在库内切**，不读整个 blob：SQLite `substr(bytes, ?, ?)`、Postgres `substring(bytes FROM $2 FOR $3)`，两者起点都从 1 起所以传 `start + 1`，长度不足自然截断。Postgres 的 FROM / FOR 是 int4，起止先截到 int4 再算长度（`end: Infinity` 等同取到末尾，合同"越界部分截断"）。`stat` 只 SELECT 元信息四列、与 `get` 共用同一个 `metaOf` 行转换（口径不分叉），缺失同样抛 `not_found`；目前只有 server 的 HTTP 预校验调它。

**memory list 前缀查询。** 两边都**不用 `LIKE`**，免得给 `%` 和 `_` 转义：SQLite `WHERE substr(path, 1, ?) = ?`，Postgres `WHERE left(path, $2) = $1`；长度参数绑**码点数**而不是 `prefix.length`——两库按字符截，JS 的 length 是 UTF-16 码元数，前缀带 emoji / 扩展区汉字时差一、永远匹配不上。排序上 SQLite 默认就是字节序，Postgres 显式 `ORDER BY path COLLATE "C"`，两边与内存实现的字典序一致。`write` 是 upsert（`ON CONFLICT(path) DO UPDATE`），`delete` 天然幂等。

**记忆条件写 `writeIf`（2026-12-12，BUG-261212-7）。** brain memory 的写、删与单文件改名靠它把"读到的版本"带进写入。两边同一套写法：expected null + content 非 null 是 `INSERT … ON CONFLICT(path) DO NOTHING`，两个都非 null 是 `UPDATE … SET content, updated_at WHERE path AND content = expected`，content null 是 `DELETE … WHERE path AND content = expected`，都 `RETURNING path` 按行数判；两个都 null 是"此刻不存在"一条 SELECT。按内容比、不加版本列，不用迁移表结构。并发安全：SQLite 驱动同步、语句本身原子，多连接共用文件库也成立；pg 在 READ COMMITTED 下两个 UPDATE / DELETE 撞同一行时后到者等行锁、放行后按新版本重判 WHERE，内容已变即零行，两个 INSERT 撞主键时后到者等前者提交再走 DO NOTHING——宿主把缺省隔离级别设成 SERIALIZABLE 时并发编辑会抛 40001 原始错误（结果仍安全，未做重试）。SQLite 的 `RETURNING` 要 ≥ 3.35（node:sqlite 内置满足，bun:sqlite 在 macOS 可能用系统库），所以这几条语句首次调用才编译：老库上只有 `writeIf` 抛错、store 其余功能照常，memory 编辑随之直接失败（fail-closed），不退回覆盖写。

**run 租约（pg，D4）。** `PgRunLease` 三个方法各一条语句，过期判定全在 SQL 里比 `now()`：acquire 是 `INSERT … ON CONFLICT (session_id) DO UPDATE SET owner, expires_at WHERE reins_runs.expires_at < 库时间 OR reins_runs.owner = EXCLUDED.owner RETURNING owner`——插到 1 行即占到（含"自己再占"的幂等续期），0 行即别人持有且未过期；两个实例同时对空会话 acquire 时 Postgres 的 ON CONFLICT 让后到者看到先到者已提交的行再判 WHERE，恰一个成功（PGlite 实测）。renew 是 `UPDATE … WHERE session_id AND owner AND expires_at >= 库时间 RETURNING`，0 行即丢了租约；release 是 `DELETE … WHERE session_id AND owner`，非持有者删不掉。不用 advisory lock 的原因：会话级锁绑连接而 `PgClient` 经连接池每条语句可能走不同连接，事务级锁又要 BEGIN/COMMIT。

**装配与选项。** `sqliteStores(db, opts)` 同步返回 `Stores`，`pgStores(client, opts)` 返回 `Promise<Stores>`（建表要 await）。两者的 opts 一样有三项：`migrate`（缺省 `true`，起步幂等建表；自己管迁移的宿主传 `false`）、`memoryTable`（记忆表名，缺省 `reins_memory`，同时喂给建表语句与 MemoryStore；`SqliteMemoryStore` / `PgMemoryStore` 单独构造时对应 `table` 选项）和 `now`（缺省 `() => Date.now()`，注入给 BlobStore 与 MemoryStore 的时间戳；EventLog 不用它，事件的 `at` 由调用方带来）。`openSqlite(path, opts)` 另有 `wal`（文件库缺省开）与 `busyTimeoutMs`（缺省 5000），`:memory:` 不适用这两项，`PRAGMA foreign_keys = ON` 无条件开。

**会话关键词搜索（2026-12-12，AdRate 建议 22）。** 口径全在 core（`replay/session-search.ts`）：两包只各写一条"取下一批预筛候选"的 SQL，交给 core `scanSessionSearch` 驱动——每批向存储要 `min(100, 剩余扫描额度)` 条，逐条 `searchHitOf` 确认，凑够 `maxHits` 或扫满 `scanBudget` 即停（`next` 落在最后一条确认过的候选上），一批不满即到底。预筛模式 `sessionSearchLikePattern(query)` 对整条 JSON 文本做 LIKE：pg `COLLATE "C" ILIKE`（缺省转义符；C 排序下只折叠 ASCII），sqlite `LIKE … ESCAPE '\'`（缺省只折叠 ASCII，正好是口径）；两者都是超集，假阳性（键名、id、base64）由逐条确认剔除。会话 id 的比较与排序 pg 写 `COLLATE "C"`、sqlite 缺省 BINARY，与 JS 码点序一致。

**表名：只有记忆表可配**（P2，2026-09-10）。`reins_events` / `reins_blobs` 是字面量，不可配——它们的隔离单位是 `session_id`，多个 agent 共用一份日志本就是设计；`reins_memory` 通过 `memoryTable` / `table` 换名，用于"多个角色共用一个库、各自一张记忆表"（技术方案 §9.6 隔离第一层）。表名字面拼进 SQL（参数绑定绑不了标识符），所以 `assertTableName` 白名单 `^[A-Za-z_][A-Za-z0-9_]{0,62}$` 是唯一一道防注入闸，两包各一份同一正则，不合规抛 `StoreError("invalid_argument")` 且不碰数据库；不加引号，Postgres 未加引号标识符统一折小写，DDL 与查询同一规则。

## 4 核心设计决策

- **会话搜索只在存储包写预筛 SQL，扫描与判定留在 core（2026-12-12）** — 两包各一条"取下一批"，停止条件、续扫位置、命中判定全走 core，三家（含内存版）由同一份一致性套件锁成逐条一致。为什么：命中口径要跟事件 schema 一起演进，写进 SQL 会在升版时静默搜不到；截断边界写三份必然漂移。pg 的会话 id 比较 / 排序与预筛都写 `COLLATE "C"`：不写排序，非 C locale 下大小写与标点在第一层被忽略；不写预筛，ICU 库对整串按上下文转小写（希腊字母 Σ 词尾变 ς），`'ΑΣΤΡΟ' ILIKE '%ΑΣ%'` 为假、真命中被漏（独立审查查出）。本机 ICU en-US 库实测两处去掉任一都失败，CI 的 alpine（musl）测不出，靠用例锁 SQL 文本；三元组索引必须建在同一表达式上才用得上（EXPLAIN 实测走 Bitmap Index Scan）。边界：二次编码旧行对含 `"` `\` 的查询会漏；中文 1～2 字查询用不上三元组索引；glibc locale 未测。
- **记忆条件写按内容比对、一条语句、不加版本列（2026-12-12）** — 单文件本有大小上限，比内容不贵；加版本列要迁移表结构，宿主自管迁移的还得跟着改。一条语句不开事务，与本包"传连接池就对"的通则一致。边界：pg 依赖缺省的 READ COMMITTED（SERIALIZABLE 下抛 40001）；SQLite 要 ≥ 3.35，老库上条件写报错、不退回覆盖写。
- **一份 SQL、驱动由运行时给（S3）** — 只依赖 `{ exec, prepare }` 这个最小形状，`node:sqlite` 的 `DatabaseSync` 与 `bun:sqlite` 的 `Database` 天然满足，SQL 层一份不分叉。为什么：不用 better-sqlite3（原生编译、装机负担）也不用 sqlite-wasm（Node 下无持久化），零原生依赖。边界：Cloudflare 不走本包，Durable Objects SQLite 另起 `@reinsjs/store-do`（第二期）。
- **Postgres 只认 `query(text, params) → { rows }`，且每个写都是单条语句** — pg 的 Pool / Client 与 PGlite 都直接满足，postgres.js 经 `postgresJsClient`（不是"随手包一层"：要配合文本过库，并拒绝 transform，见下条）。为什么：单条语句在 Postgres 里天然原子，省掉"从池里借同一条连接跑 BEGIN/COMMIT"的复杂度，传连接池即正确。边界：这条约束反过来限制了实现——`fork` 因此不能用事务包"先查后插"，只能靠 `WHERE NOT EXISTS` 把守卫塞进同一条语句。
- **pg 事件只按文本过库（2026-11-05，AdRate 建议 5）** — 写 `text[]` 再在 SQL 里 `::json`，读 `data::text`。为什么：绑成 `json[]` 时 postgres.js 按服务端报的参数类型把已序列化的字符串再编码一次，库里全成字符串标量；读 json 列又会被宿主 transform（camel）改键。修在 SQL 让所有驱动一视同仁，`postgresJsClient` 只做形状转换和 transform 拒绝。边界：字符串标量旧行只读兼容、不回写；测试必须断言库内形状，只比读回会被兼容分支盖住（踩坑 47）。
- **`data` 用 `json` 而不是 `jsonb`（B9）** — jsonb 会重排对象键序，读回来 `JSON.stringify` 就变了；而 T10 的 `pendingDigest` / `configHash` 正是按 `JSON.stringify` 算的，存 Postgres 的会话一续跑就会误报"pending 被篡改"。json 按文本原样存取，各后端逐字节一致。边界：代价是失去 jsonb 的索引与 `jsonb_set`，`fork` 只能在 JS 里改 sessionId。
- **seq 由调用方分配、存储层只校验连续性（T4）** — 日志不发号，只校验"同一批同会话、从末尾 +1 连续"，不符就 `seq_conflict`。为什么：存储层不知道 seq 该是多少，只有循环层知道；这样并发写入者会明确报错而不是静默交错，乐观并发就这么简单。边界：主键 `(session_id, seq)` 的唯一约束是最后一道闸（多进程 / 多实例），两边都把它翻译成同一个 `seq_conflict`。
- **fork 保留原事件 id（T4）** — 复制时只换 `sessionId`，`id` 与 `seq` 原样。为什么：`parentId` / `pinsKept` 这类会话内引用要继续有效。边界：事件 id 的唯一性范围因此是"会话内"而非全局。
- **一致性套件不绑测试框架（T4/T5）** — `@reinsjs/core/testing` 只接收 `{ describe, it }`，断言自带（`ConformanceError`）。为什么：Bun、node:test 都能跑同一套件，第三方后端可自证合规。边界：套件里不能用 `expect`，特有行为测试才用 vitest。
- **本地缺省 PGlite，CI 必跑真库（B9；2026-11-06 真库列进 CI）** — pg 包本地缺省用进程内 WASM Postgres 跑全套；设 `REINS_PG_URL` 再以 pg、postgres.js 3 / 4、Drizzle 包过的 postgres.js 3 / 4 对真库各跑一遍。CI 起 `postgres:16.13-alpine` 服务容器（AdRate 生产同版本）并设 URL，没设时 `pg.test.ts` 直接失败。为什么：postgres.js 的参数类型推断与序列化在协议层，只能对真服务端测；2026-11-05 曾用 `@electric-sql/pglite-socket` 在进程内代替，它多连接交错、报错后语句返回空结果（踩坑 48），为绕开它要给用例加特判，次日移除。边界：本地没设 URL 时测不到 postgres.js，发版前本地必须设；Drizzle 列挡不住二次编码回归（它把 json serializer 换成透传），挡这个的是普通 postgres.js 列。
- **只让记忆表换名，事件表与 blob 表不可配（P2）** — `memoryTable` 只作用于 `reins_memory`。为什么：隔离需求只出现在记忆（按角色各一套），事件按 `session_id` 隔离、blob 归属由时间线判定已足够，多开选项只会让"一个库多套 reins"这种未出现的场景提前定型；构造器从 `(db, now)` 改成 `(db, { table, now })` 选项对象，再加项不破坏签名。边界：真要整套隔离，用不同数据库 / schema（Postgres `search_path`）而不是表名前缀。
- **run 租约用库时间、单条语句、同 owner 幂等（D4）** — 判定时钟必须唯一才能让各实例对"谁持有"达成一致，本机时钟偏几秒就会同时两个持有者；单条语句是本包的既有约束；同 owner 幂等让 server 侧"同进程并发 create"不必先查后占。边界：SQLite 未做（单文件库典型是单进程），需要时按同一契约加一张表跑 `runLeaseConformance` 即可。
- **`removeNodeProtocol: false`（B11 附）** — store-sqlite 的 tsup 配置必须关掉这个缺省项。为什么：tsup 8 会把 `node:sqlite` 剥成裸的 `sqlite`（一个不存在的 npm 包），运行时 `ERR_MODULE_NOT_FOUND`；源码与 vitest 路径全绿完全掩盖了它，只有真跑 dist 才暴露。边界：所有含 `node:*` 子路径的包，验收都要加一条"跑一次 dist 产物"。


---

## 5 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### 存储

- ⚠️ **pg 的 `data` 列必须是 `json` 不能是 `jsonb`** — jsonb 重排键序，`pendingDigest` / `configHash` 按 `JSON.stringify` 算，一续跑就误报篡改。
- ⚠️ **pg 事件只按文本过库：写 `$n::text[]` 再在 SQL 里 `::json`，读 `data::text`，绝不绑 `json[]`** — postgres.js 会按服务端报的类型把已序列化的字符串再编码一次；验证要直接查库内 `json_typeof`，只比读回会被字符串标量旧行的兼容分支盖住（踩坑 47）。`postgresJsClient` 拒绝带结果 transform 的实例（camel 改列名）与没有 `options` 的 tx / reserve 连接（看不见 transform）。
- **store-pg 的 pg / postgres.js / Drizzle 列只对真服务端测：CI 起 `postgres:16.13-alpine`（AdRate 生产同版本）并设 `REINS_PG_URL`，CI 里没设 `pg.test.ts` 直接失败** — 本地没设只跑 PGlite 直连；不要再用 pglite-socket 之类进程内服务端代替（多连接交错、报错后返回空结果，踩坑 48）。Drizzle 列挡不住二次编码回归（它把 json serializer 换成透传），挡这个的是普通 postgres.js 列。
- **含 `node:*` 的包 tsup 必须 `removeNodeProtocol: false`** — tsup 8 缺省剥 `node:` 前缀，源码与 vitest 全绿、只有跑 dist 才炸；新 `/node` 入口登记进 `check:dist` 的 `NODE_ALLOWED`（踩坑 5）。
- **`memoryTable` / `table` 是字面拼进 SQL 的，`assertTableName` 白名单是唯一防注入闸，两包各一份同一正则** — 标识符绑不了参数。
- **`pgRunStates` 无空档靠"终结事件先于释放租约" + 一条 SQL 取快照** — release 在 `ActiveRun` 收尾钩子里、生成器返回之后；别把租约与日志拆成两次查询，也别在 release 之后补写事件（跨包用例在 release 那一刻断言）。
- **pg 侧刻意不开事务，每个写是单条语句** — 传连接池就是对的；任何"先查后写"两步逻辑都破坏这个前提。run 租约过期只比数据库 `now()`、`acquire` 对同一 owner 幂等；不用 advisory lock（会话级锁绑连接，池里解不了）。
- **记忆 `writeIf` 也是单条语句、按 `RETURNING` 行数判** — pg 靠 READ COMMITTED 下后到者等行锁后重判 WHERE，宿主把缺省隔离级别设成 SERIALIZABLE 时并发编辑抛 40001 原始错误（结果仍安全）；SQLite 的 `RETURNING` 要 ≥ 3.35，语句首次调用才编译，老库上只有条件写报错、memory 编辑随之失败；SQLite `get()` 查不到 node 回 undefined、bun 回 null，判空按真假（踩坑 60）。
