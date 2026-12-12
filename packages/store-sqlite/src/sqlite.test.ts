import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { bindMemoryFs, executeMemoryCommand, parseMemoryCommand } from "@reinsjs/brain"
import {
  InMemoryEventLog,
  InMemoryMemoryStore,
  type MemoryStore,
  SEARCH_EVENT_TYPES,
  SESSION_SEARCH_MAX_SESSIONS,
  type StoreError,
} from "@reinsjs/core"
import {
  blobStoreConformance,
  collect,
  eventLogConformance,
  makeEvents,
  memoryStoreConformance,
  sessionSearchConformance,
} from "@reinsjs/core/testing"
import { afterAll, describe, expect, it } from "vitest"
import {
  DEFAULT_MEMORY_TABLE,
  migrateSqlite,
  SQLITE_SCHEMA_SQL,
  SQLITE_SEARCH_FIRST_SQL,
  SQLITE_SEARCH_NEXT_SQL,
  SQLITE_SEARCH_TYPES_SQL,
  type SqliteDatabase,
  SqliteEventLog,
  SqliteMemoryStore,
  sqliteSearchSessionEvents,
  sqliteStores,
} from "./index.js"
import { openSqlite } from "./node.js"

const memoryDb = () => new DatabaseSync(":memory:")

// ---- 三份一致性套件：每个用例一个全新的内存库 ----
eventLogConformance({ describe, it }, () => sqliteStores(memoryDb()).log)
blobStoreConformance(
  { describe, it },
  () => sqliteStores(memoryDb()).blobs as NonNullable<ReturnType<typeof sqliteStores>["blobs"]>,
)
memoryStoreConformance(
  { describe, it },
  () => sqliteStores(memoryDb()).memory as NonNullable<ReturnType<typeof sqliteStores>["memory"]>,
)

/**
 * bun:sqlite 形状：查不到时 `get()` 返回 null（node:sqlite 返回 undefined）。CI 不装 bun，用包装把 node:sqlite 改成这个形状，
 * 记忆一致性套件再跑一遍，挡住"按 === undefined 判空"一类只在 bun 上错的写法
 */
function bunShaped(db: DatabaseSync): SqliteDatabase {
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql)
      return {
        run: (...params) => stmt.run(...params),
        all: (...params) => stmt.all(...params),
        get: (...params) => stmt.get(...params) ?? null,
      }
    },
  }
}
describe("bun:sqlite 形状的驱动（get 查不到返回 null）", () => {
  memoryStoreConformance(
    { describe, it },
    () =>
      sqliteStores(bunShaped(memoryDb())).memory as NonNullable<ReturnType<typeof sqliteStores>["memory"]>,
  )
})

describe("@reinsjs/store-sqlite：SQLite 特有行为", () => {
  const dir = mkdtempSync(join(tmpdir(), "reins-sqlite-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it("文件库：关掉再打开，数据还在；openSqlite 缺省开 WAL", async () => {
    const path = join(dir, "a.db")
    const db = openSqlite(path)
    expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal")
    const stores = sqliteStores(db)
    await stores.log.append(makeEvents("s1", 3))
    await stores.memory?.write("/memories/a.md", "hello")
    const { id } = await (stores.blobs as NonNullable<typeof stores.blobs>).put("blob", {
      mime: "text/plain",
      sessionId: "s1",
    })
    db.close()

    const again = sqliteStores(openSqlite(path))
    expect((await collect(again.log.read("s1"))).map((e) => e.seq)).toEqual([1, 2, 3])
    expect(await again.memory?.read("/memories/a.md")).toBe("hello")
    expect(new TextDecoder().decode((await again.blobs?.get(id))?.bytes)).toBe("blob")
  })

  it("migrate:false 不建表：没有表时构造期就抛（预编译语句），不等到第一次写；migrateSqlite 幂等", async () => {
    const db = memoryDb()
    expect(() => sqliteStores(db, { migrate: false })).toThrow(/no such table/)
    sqliteStores(db)
    const stores = sqliteStores(db) // 第二次建表不报错
    await stores.log.append(makeEvents("s1", 1))
    expect((await stores.log.tail("s1", 1)).map((e) => e.seq)).toEqual([1])
  })

  it("与内存实现逐字节一致：同一批事件写两边，读出来 deepEqual", async () => {
    const mem = new InMemoryEventLog()
    const sql = new SqliteEventLog(memoryDbWithSchema())
    const events = makeEvents("s1", 5)
    await mem.append(events)
    await sql.append(events)
    expect(await collect(sql.read("s1", { fromSeq: 2, toSeq: 4 }))).toEqual(
      await collect(mem.read("s1", { fromSeq: 2, toSeq: 4 })),
    )
    await mem.fork("s1", 3, "s2")
    await sql.fork("s1", 3, "s2")
    expect(await collect(sql.read("s2"))).toEqual(await collect(mem.read("s2")))
  })

  it("长会话分页读取：超过一页也按 seq 连续读全", async () => {
    const log = sqliteStores(memoryDb()).log
    await log.append(makeEvents("s1", 1203))
    const seqs = (await collect(log.read("s1"))).map((e) => e.seq)
    expect(seqs).toHaveLength(1203)
    expect(seqs[0]).toBe(1)
    expect(seqs.at(-1)).toBe(1203)
    expect((await collect(log.read("s1", { fromSeq: 499, toSeq: 502 }))).map((e) => e.seq)).toEqual([
      499, 500, 501, 502,
    ])
  })

  it("多进程写同一文件：另一个连接抢先写入后，本连接的 append 报 seq_conflict 且不留半批", async () => {
    const path = join(dir, "b.db")
    const a = sqliteStores(openSqlite(path))
    const b = sqliteStores(openSqlite(path))
    await a.log.append(makeEvents("s1", 2))
    await b.log.append(makeEvents("s1", 1, 3)) // b 看到末尾是 2，写 3
    await expect(a.log.append(makeEvents("s1", 2, 3))).rejects.toMatchObject({
      code: "seq_conflict",
    } satisfies Partial<StoreError>)
    expect((await collect(a.log.read("s1"))).map((e) => e.seq)).toEqual([1, 2, 3])
  })

  it("memory list 的前缀含 % 与 _ 也按字面匹配", async () => {
    const store = new SqliteMemoryStore(memoryDbWithSchema())
    await store.write("/memories/a_b.md", "1")
    await store.write("/memories/axb.md", "2")
    await store.write("/memories/100%.md", "3")
    expect(await store.list("/memories/a_")).toEqual(["/memories/a_b.md"])
    expect(await store.list("/memories/100%")).toEqual(["/memories/100%.md"])
  })

  it("memoryTable：同一个库里两套记忆各用一张表，互不可见；事件表与 blob 表共用", async () => {
    const db = memoryDb()
    const finance = sqliteStores(db, { memoryTable: "finance_memory" })
    const legal = sqliteStores(db, { memoryTable: "legal_memory" })
    await finance.memory?.write("/memories/notes.md", "预算 3%")
    await legal.memory?.write("/memories/notes.md", "合同条款")
    expect(await finance.memory?.read("/memories/notes.md")).toBe("预算 3%")
    expect(await legal.memory?.read("/memories/notes.md")).toBe("合同条款")
    expect(await finance.memory?.list("/")).toEqual(["/memories/notes.md"])
    // 缺省表不受影响，且确实建的是指定名字的表
    expect(await sqliteStores(db).memory?.list("/")).toEqual([])
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
        name: string
      }[]
    ).map((r) => r.name)
    expect(tables).toEqual([
      "finance_memory",
      "legal_memory",
      "reins_blobs",
      "reins_events",
      DEFAULT_MEMORY_TABLE,
    ])
    // 事件日志是同一张表：一边写另一边读得到
    await finance.log.append(makeEvents("s1", 2))
    expect((await collect(legal.log.read("s1"))).map((e) => e.seq)).toEqual([1, 2])
  })

  it("memoryTable：非法表名在建表前就拒绝（invalid_argument），不碰数据库；缺省 DDL 文本不变", () => {
    const db = memoryDb()
    for (const bad of ["", "1abc", "a-b", "a.b", 'x"; DROP TABLE reins_events; --', "a".repeat(64)]) {
      expect(() => sqliteStores(db, { memoryTable: bad })).toThrow(
        expect.objectContaining({ code: "invalid_argument" } satisfies Partial<StoreError>),
      )
      expect(() => new SqliteMemoryStore(db, { table: bad })).toThrow(
        expect.objectContaining({ code: "invalid_argument" } satisfies Partial<StoreError>),
      )
    }
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master").get()).toEqual({ n: 0 })
    expect(SQLITE_SCHEMA_SQL).toContain("CREATE TABLE IF NOT EXISTS reins_memory (")
    expect(SQLITE_SCHEMA_SQL).not.toContain("${")
    // migrateSqlite 单独调也认表名，且幂等
    migrateSqlite(db, { memoryTable: `m_63_${"x".repeat(58)}` })
    migrateSqlite(db, { memoryTable: `m_63_${"x".repeat(58)}` })
    expect(new SqliteMemoryStore(db, { table: `m_63_${"x".repeat(58)}` })).toBeInstanceOf(SqliteMemoryStore)
  })
})

describe("@reinsjs/store-sqlite：记忆条件写 writeIf（BUG-261212-7）", () => {
  const dir = mkdtempSync(join(tmpdir(), "reins-sqlite-writeif-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it("官方实现提供 writeIf", () => {
    expect(typeof sqliteStores(memoryDb()).memory?.writeIf).toBe("function")
  })

  it("writeIf 的语句首次调用时才编译、只编译一次；老 SQLite（没有 RETURNING）上只有条件写不可用，其余照常", async () => {
    const db = memoryDbWithSchema()
    const prepared: string[] = []
    const spy = (rejectReturning: boolean): SqliteDatabase => ({
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        prepared.push(sql)
        if (rejectReturning && sql.includes("RETURNING")) throw new Error('near "RETURNING": syntax error')
        return db.prepare(sql)
      },
    })
    const store = new SqliteMemoryStore(spy(false))
    expect(prepared.filter((s) => s.includes("RETURNING"))).toEqual([])
    expect(await store.writeIf("/memories/a.md", null, "v1")).toBe(true)
    expect(await store.writeIf("/memories/a.md", "v1", "v2")).toBe(true)
    expect(await store.writeIf("/memories/a.md", "v2", null)).toBe(true)
    expect(prepared.filter((s) => s.includes("RETURNING"))).toHaveLength(3)

    const old = new SqliteMemoryStore(spy(true))
    await old.write("/memories/b.md", "x")
    expect(await old.read("/memories/b.md")).toBe("x")
    expect(await old.list("/memories/")).toEqual(["/memories/b.md"])
    await expect(old.writeIf("/memories/b.md", "x", "y")).rejects.toThrow(/SQLite 3\.35 or later/)
    // 失败不缓存：每次调用都重新尝试编译
    await expect(old.writeIf("/memories/b.md", "x", "y")).rejects.toThrow(/RETURNING/)
    await old.delete("/memories/b.md")
    expect(await old.read("/memories/b.md")).toBeNull()
  })

  // node:sqlite 是同步驱动，Promise.all 里两次调用实际先后执行，这里证明的是跨连接可见（后到的连接看得见前者已改）；
  // "读与写交错"由下面 memory 命令那组的"两边都读完再写"调度保证
  it("两个连接（多进程共用文件库）：同一 expected 各写一次，后到的连接看得见前者的改动、恰好一个生效", async () => {
    const path = join(dir, "two-conns.db")
    const a = sqliteStores(openSqlite(path)).memory as SqliteMemoryStore
    const b = sqliteStores(openSqlite(path)).memory as SqliteMemoryStore
    await a.write("/memories/a.md", "v0")
    const got = await Promise.all([
      a.writeIf("/memories/a.md", "v0", "A"),
      b.writeIf("/memories/a.md", "v0", "B"),
    ])
    expect(got.filter(Boolean)).toHaveLength(1)
    expect(await b.read("/memories/a.md")).toBe(got[0] ? "A" : "B")
  })

  // brain 的 memory 命令跑在 sqlite 上：两个会话各用一个连接改同一文件，结果等价于某种串行顺序
  for (const [name, a, b] of MEMORY_PAIRS) {
    for (const schedule of MEMORY_SCHEDULES) {
      it(`memory 命令 ${name}：${schedule}`, async () => {
        const path = join(dir, `${name.replace(/\W+/g, "-")}-${schedule.replace(/\W+/g, "-")}.db`)
        const sa = sqliteStores(openSqlite(path)).memory as SqliteMemoryStore
        const sb = sqliteStores(openSqlite(path)).memory as SqliteMemoryStore
        for (const [p, c] of Object.entries(MEMORY_SEED)) await sa.write(p, c)
        const [ra, rb] = await runMemoryPair(sa, sb, schedule, a, b)
        await expectSerializable(sa, [ra, rb], a, b, schedule)
      })
    }
  }
})

// ---- 记忆并发编辑的调度与判据（与 brain write-if.test.ts、store-pg pg.test.ts 同一组） ----

type MemoryInput = Record<string, unknown>
const MEMORY_LIMITS = { maxFileBytes: 64 * 1024, maxViewChars: 16_000 }
const runMemory = (store: MemoryStore, input: MemoryInput) =>
  executeMemoryCommand(bindMemoryFs(store), parseMemoryCommand(input), MEMORY_LIMITS)
const MEMORY_SEED = { "/memories/todo.md": "- a\n" }
const MEMORY_PAIRS: [string, MemoryInput, MemoryInput][] = [
  [
    "insert × insert",
    { command: "insert", path: "/memories/todo.md", insert_line: 1, insert_text: "- from A" },
    { command: "insert", path: "/memories/todo.md", insert_line: 1, insert_text: "- from B" },
  ],
  [
    "rename × str_replace",
    { command: "rename", old_path: "/memories/todo.md", new_path: "/memories/done.md" },
    { command: "str_replace", path: "/memories/todo.md", old_str: "- a", new_str: "- a (B)" },
  ],
]
const MEMORY_SCHEDULES = ["A then B", "B then A", "concurrent", "both read first"] as const

/** 两边都到了第一个写动作才一起放行：读全部发生在任何写之前 */
function gatedPair(sa: MemoryStore, sb: MemoryStore): [MemoryStore, MemoryStore] {
  let arrived = 0
  let open!: () => void
  const opened = new Promise<void>((r) => {
    open = r
  })
  const gated = (store: MemoryStore): MemoryStore => {
    let passed = false
    const gate = async () => {
      if (passed) return
      passed = true
      if (++arrived === 2) open()
      await opened
    }
    const writeIf = store.writeIf?.bind(store)
    return {
      list: (p) => store.list(p),
      read: (p) => store.read(p),
      write: async (p, c) => {
        await gate()
        return store.write(p, c)
      },
      delete: async (p) => {
        await gate()
        return store.delete(p)
      },
      ...(writeIf
        ? {
            writeIf: async (p: string, e: string | null, c: string | null) => {
              await gate()
              return writeIf(p, e, c)
            },
          }
        : {}),
    }
  }
  return [gated(sa), gated(sb)]
}

async function runMemoryPair(
  sa: MemoryStore,
  sb: MemoryStore,
  schedule: (typeof MEMORY_SCHEDULES)[number],
  a: MemoryInput,
  b: MemoryInput,
) {
  if (schedule === "A then B") {
    const ra = await runMemory(sa, a)
    return [ra, await runMemory(sb, b)] as const
  }
  if (schedule === "B then A") {
    const rb = await runMemory(sb, b)
    return [await runMemory(sa, a), rb] as const
  }
  if (schedule === "concurrent") return Promise.all([runMemory(sa, a), runMemory(sb, b)])
  const [ga, gb] = gatedPair(sa, sb)
  return Promise.all([runMemory(ga, a), runMemory(gb, b)])
}

async function memorySnapshot(store: MemoryStore) {
  const paths = await store.list("/memories/")
  return Object.fromEntries(await Promise.all(paths.map(async (p) => [p, await store.read(p)] as const)))
}

async function serialMemory(inputs: MemoryInput[]) {
  const store = new InMemoryMemoryStore()
  for (const [p, c] of Object.entries(MEMORY_SEED)) await store.write(p, c)
  for (const input of inputs) await runMemory(store, input)
  return memorySnapshot(store)
}

/** 两边都成功：等于某个串行顺序；一边失败：等于只跑了另一边。两边都读完再写时必有一边撞冲突 */
async function expectSerializable(
  store: MemoryStore,
  [ra, rb]: readonly [{ isError: boolean; text: string }, { isError: boolean; text: string }],
  a: MemoryInput,
  b: MemoryInput,
  schedule: string,
) {
  const final = await memorySnapshot(store)
  if (!ra.isError && !rb.isError) {
    expect([await serialMemory([a, b]), await serialMemory([b, a])]).toContainEqual(final)
  } else if (!ra.isError) {
    expect(final).toEqual(await serialMemory([a]))
  } else {
    expect(rb.isError, `both sides failed: ${ra.text} / ${rb.text}`).toBe(false)
    expect(final).toEqual(await serialMemory([b]))
  }
  if (schedule === "both read first") {
    expect(
      [ra, rb].filter((r) => r.isError && r.text.includes("changed or removed by another session")),
    ).toHaveLength(1)
  }
}

function memoryDbWithSchema(): DatabaseSync {
  const db = memoryDb()
  sqliteStores(db)
  return db
}

// ---- 会话关键词搜索（2026-12-12，AdRate 建议 22）----
describe("sqliteSearchSessionEvents", () => {
  sessionSearchConformance({ describe, it }, () => {
    const db = memoryDb()
    const { log } = sqliteStores(db)
    return { log, search: (opts) => sqliteSearchSessionEvents(db, opts) }
  })

  it("预筛 SQL 的类型字面量与 core SEARCH_EVENT_TYPES 同一组", () => {
    expect(SQLITE_SEARCH_TYPES_SQL).toBe(`(${SEARCH_EVENT_TYPES.map((t) => `'${t}'`).join(",")})`)
    expect(SQLITE_SEARCH_FIRST_SQL).toContain(SQLITE_SEARCH_TYPES_SQL)
    expect(SQLITE_SEARCH_NEXT_SQL).toContain(SQLITE_SEARCH_TYPES_SQL)
  })

  it("会话数超上限抛 invalid_argument，不碰数据库", async () => {
    const db = memoryDb()
    const ids = Array.from({ length: SESSION_SEARCH_MAX_SESSIONS + 1 }, (_, i) => `s${i}`)
    await expect(sqliteSearchSessionEvents(db, { sessionIds: ids, query: "x" })).rejects.toMatchObject({
      code: "invalid_argument",
    })
  })
})
