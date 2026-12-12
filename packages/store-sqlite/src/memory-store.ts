import type { MemoryStore } from "@reinsjs/core"
import type { SqliteDatabase, SqliteStatement } from "./driver.js"
import { assertTableName, DEFAULT_MEMORY_TABLE } from "./schema.js"

export interface SqliteMemoryStoreOptions {
  /** 表名。缺省 `reins_memory`；表必须已存在（构造期就预编译语句，没有表立刻抛） */
  table?: string
  /** 测试注入时间 */
  now?: () => number
}

/**
 * SQLite 记忆后端：路径 → 文本的 KV。前缀匹配用 substr 而不是 LIKE，免得转义 % 与 _。
 *
 * 条件写 `writeIf` 的语句带 `RETURNING`（SQLite ≥ 3.35），按返回行数判是否生效；这几条在**首次调用时**才编译——
 * 老版本 SQLite（如 macOS 上 bun:sqlite 用到的系统库）上只有条件写不可用，其余功能照常
 */
export class SqliteMemoryStore implements MemoryStore {
  private readonly stmts
  private readonly now: () => number
  private readonly db: SqliteDatabase
  private readonly table: string
  /** writeIf 的三条语句，首次调用时编译（见类注释） */
  private writeIfStmts:
    | { insert: SqliteStatement; update: SqliteStatement; delete: SqliteStatement }
    | undefined

  constructor(db: SqliteDatabase, opts: SqliteMemoryStoreOptions = {}) {
    // 表名字面拼进 SQL，先过白名单（schema.ts 同一条规则）
    const table = assertTableName(opts.table ?? DEFAULT_MEMORY_TABLE, "table")
    this.db = db
    this.table = table
    this.now = opts.now ?? (() => Date.now())
    this.stmts = {
      list: db.prepare(`SELECT path FROM ${table} WHERE substr(path, 1, ?) = ? ORDER BY path`),
      read: db.prepare(`SELECT content FROM ${table} WHERE path = ?`),
      write: db.prepare(
        `INSERT INTO ${table} (path, content, updated_at) VALUES (?, ?, ?) ` +
          "ON CONFLICT(path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at",
      ),
      delete: db.prepare(`DELETE FROM ${table} WHERE path = ?`),
    }
  }

  async list(prefix: string): Promise<string[]> {
    // substr() 对 TEXT 按字符（码点）截，JS 的 length 是 UTF-16 码元数，非 BMP 字符差一；按码点数绑
    const rows = this.stmts.list.all(codePointLength(prefix), prefix) as { path: string }[]
    return rows.map((r) => r.path)
  }

  async read(path: string): Promise<string | null> {
    const row = this.stmts.read.get(path) as { content: string } | undefined
    return row ? row.content : null
  }

  async write(path: string, content: string): Promise<void> {
    this.stmts.write.run(path, content, this.now())
  }

  async delete(path: string): Promise<void> {
    this.stmts.delete.run(path)
  }

  /**
   * 条件写（BUG-261212-7）：每种情形一条语句，比较与写入在同一条语句里完成，不开事务。
   * 驱动是同步的，两次调用之间不会交错；语句本身原子，多个连接（多进程共用文件库）也成立
   */
  async writeIf(path: string, expected: string | null, content: string | null): Promise<boolean> {
    // 查不到时 node:sqlite 的 get() 返回 undefined、bun:sqlite 返回 null：与 read() 同口径按真假判
    if (expected === null && content === null) return !this.stmts.read.get(path)
    const stmts = this.compileWriteIf()
    const rows =
      expected === null
        ? stmts.insert.all(path, content, this.now())
        : content === null
          ? stmts.delete.all(path, expected)
          : stmts.update.all(content, this.now(), path, expected)
    return rows.length > 0
  }

  private compileWriteIf() {
    if (this.writeIfStmts) return this.writeIfStmts
    const t = this.table
    try {
      this.writeIfStmts = {
        insert: this.db.prepare(
          `INSERT INTO ${t} (path, content, updated_at) VALUES (?, ?, ?) ON CONFLICT(path) DO NOTHING RETURNING path`,
        ),
        update: this.db.prepare(
          `UPDATE ${t} SET content = ?, updated_at = ? WHERE path = ? AND content = ? RETURNING path`,
        ),
        delete: this.db.prepare(`DELETE FROM ${t} WHERE path = ? AND content = ? RETURNING path`),
      }
    } catch (err) {
      // 不缓存失败：宿主换了驱动 / 升级了库，下次调用就能用上
      throw new Error(
        `SqliteMemoryStore.writeIf could not prepare its statements (conditional writes need SQLite 3.35 or later for RETURNING): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      )
    }
    return this.writeIfStmts
  }
}

/** 码点数：与 SQLite substr() 的"字符"同一口径 */
function codePointLength(s: string): number {
  let n = 0
  for (const _ of s) n++
  return n
}
