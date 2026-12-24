/**
 * 记忆索引（memory({ index })）的用例：纯函数排版、按 namespace 读取、与 runLoop 集成（注入时机、信任级、规则切换、
 * 失败与停摆）。口径见 memory-index.ts 文件头与方案 docs/implementation-plans/2026-12-04-记忆索引常驻.md
 */
import {
  type CoreEvent,
  type CoreEventOf,
  defineTool,
  type Event,
  estimateTextTokens,
  frameSourceOf,
  frameSuffixOf,
  InMemoryEventLog,
  InMemoryMemoryStore,
  type LoopConfig,
  type MemoryStore,
  presentNote,
  type RunResult,
  resolveSocketContributions,
  runLoop,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { compact } from "../compact/index.js"
import { pinMetaOf, pins } from "../pins/pins.js"
import { bindMemoryFs, expandMemoryDirectories } from "./commands.js"
import { memory } from "./memory.js"
import {
  loadMemoryIndex,
  MEMORY_INDEX_FIRST_LINE_MAX_CHARS,
  MEMORY_INDEX_PIN_NAME,
  renderMemoryIndex,
} from "./memory-index.js"
import {
  MEMORY_INDEX_EMPTY_TEXT,
  MEMORY_INDEX_HEADER,
  MEMORY_INDEX_RULES,
  MEMORY_INDEX_UNAVAILABLE_TEXT,
  MEMORY_RULES,
} from "./rules.js"

type Note = CoreEventOf<"core.system_note">
const SESSION = "s1"
const LIMITS = { fullFileTokens: 100, maxTokens: 8000 }

/** 恰好放得下开头说明 + 第一条（短文件全文）的上限：按排版器同一个估算函数算，不手算 */
const roomForFirst = (path: string, content: string) =>
  estimateTextTokens(MEMORY_INDEX_HEADER) + estimateTextTokens(`\n\n${path} (full)\n${content.trim()}`)

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

const indexNotes = (events: readonly Event[]) =>
  events.filter(
    (e): e is Note => e.type === "core.system_note" && pinMetaOf(e as Note)?.spec === MEMORY_INDEX_PIN_NAME,
  )

const addTool = defineTool<{ a: number; b: number }>({
  name: "add",
  description: "两数相加",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
  risk: "low",
  execute: ({ a, b }) => a + b,
})

function config(
  lowering: ScriptedLowering,
  log: InMemoryEventLog,
  extra: Partial<LoopConfig> = {},
): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    memory: new InMemoryMemoryStore(),
    lowering,
    model: { provider: "scripted", id: "scripted" },
    tools: [addTool],
    systemPrompt: "你是助手",
    input: "开始",
    sockets: [memory({ index: true })],
    ...deterministic(),
    ...extra,
  }
}

/** 记下每次 list / read 的存储包装，可让某一类操作抛错 */
function spyStore(inner: InMemoryMemoryStore, fail: { list?: boolean; read?: boolean } = {}) {
  const calls = { list: 0, read: 0, listPrefixes: [] as string[] }
  const store: MemoryStore = {
    async list(prefix) {
      calls.list++
      calls.listPrefixes.push(prefix)
      if (fail.list) throw new Error("store down")
      return inner.list(prefix)
    },
    async read(path) {
      calls.read++
      if (fail.read) throw new Error("store down")
      return inner.read(path)
    },
    write: (p, c) => inner.write(p, c),
    delete: (p) => inner.delete(p),
    writeIf: (p, e, c) => inner.writeIf(p, e, c),
  }
  return { store, calls }
}

// ---------------------------------------------------------------------------

describe("renderMemoryIndex：排版", () => {
  it("短文件全文、长文件首行（跳空行、去行首 #）、空文件标 (empty)；开头一句说明", () => {
    const long = `\n\n## Weekly report format\n${"Section details. ".repeat(40)}`
    const text = renderMemoryIndex(
      [
        { path: "/memories/address.md", content: "Call the user Chief.\n" },
        { path: "/memories/blank.md", content: "  \n" },
        { path: "/memories/report.md", content: long },
      ],
      LIMITS,
    )
    expect(text).toBe(
      [
        MEMORY_INDEX_HEADER,
        "/memories/address.md (full)\nCall the user Chief.",
        "/memories/blank.md (empty)",
        "/memories/report.md (first line)\nWeekly report format",
      ].join("\n\n"),
    )
  })

  it("全文还是首行按 token 估算分流：中文一字一 token、英文约四字符一 token", () => {
    const zh60 = "称".repeat(60)
    const zh150 = `${"称".repeat(20)}\n${"细".repeat(130)}`
    const en300 = "a".repeat(300)
    const text = renderMemoryIndex(
      [
        { path: "/memories/a.md", content: zh60 },
        { path: "/memories/b.md", content: zh150 },
        { path: "/memories/c.md", content: en300 },
      ],
      LIMITS,
    )
    expect(text).toContain(`/memories/a.md (full)\n${zh60}`)
    expect(text).toContain(`/memories/b.md (first line)\n${"称".repeat(20)}`)
    expect(text).toContain(`/memories/c.md (full)\n${en300}`)
    // fullFileTokens: 0 时有内容的文件一律只放首行
    expect(
      renderMemoryIndex([{ path: "/memories/a.md", content: "x" }], { ...LIMITS, fullFileTokens: 0 }),
    ).toContain("/memories/a.md (first line)\nx")
  })

  it("首行超过上限按码点截断加 …；只剩 # 的行当空行", () => {
    const line = "长".repeat(MEMORY_INDEX_FIRST_LINE_MAX_CHARS + 50)
    const text = renderMemoryIndex([{ path: "/memories/a.md", content: `#\n${line}\nmore` }], LIMITS)
    expect(text).toContain(`/memories/a.md (first line)\n${"长".repeat(MEMORY_INDEX_FIRST_LINE_MAX_CHARS)}…`)
  })

  it("firstLineMaxChars：按宿主给的上限截断；Infinity 不截断（AdRate 建议 21）", () => {
    const line = "长".repeat(MEMORY_INDEX_FIRST_LINE_MAX_CHARS + 50)
    const files = [{ path: "/memories/a.md", content: `${line}\nmore` }]
    expect(renderMemoryIndex(files, { ...LIMITS, firstLineMaxChars: 10 })).toContain(
      `/memories/a.md (first line)\n${"长".repeat(10)}…`,
    )
    // 恰好等于上限不截断；按码点数，代理对算一个字符
    expect(renderMemoryIndex(files, { ...LIMITS, firstLineMaxChars: line.length })).not.toContain("…")
    const emoji = `${"😀".repeat(5)}\n${"x ".repeat(300)}`
    expect(
      renderMemoryIndex([{ path: "/memories/e.md", content: emoji }], { ...LIMITS, firstLineMaxChars: 5 }),
    ).toContain(`/memories/e.md (first line)\n${"😀".repeat(5)}`)
    expect(
      renderMemoryIndex([{ path: "/memories/e.md", content: emoji }], { ...LIMITS, firstLineMaxChars: 5 }),
    ).not.toContain("…")
    expect(
      renderMemoryIndex([{ path: "/memories/e.md", content: emoji }], { ...LIMITS, firstLineMaxChars: 4 }),
    ).toContain(`/memories/e.md (first line)\n${"😀".repeat(4)}…`)
    for (const bad of [0, -3, Number.NaN]) {
      expect(() => renderMemoryIndex(files, { ...LIMITS, firstLineMaxChars: bad })).toThrow(
        `firstLineMaxChars must be an integer >= 1 or Infinity, got ${String(bad)}`,
      )
    }
    const unbounded = renderMemoryIndex(files, { ...LIMITS, firstLineMaxChars: Number.POSITIVE_INFINITY })
    expect(unbounded).toContain(`/memories/a.md (first line)\n${line}`)
    expect(unbounded).not.toContain("…")
  })

  it("先估算再追加：放不下的那条及其后全部计入末尾；第一条就放不下也一样", () => {
    const files = ["a", "b", "c"].map((n) => ({ path: `/memories/${n}.md`, content: `${n} `.repeat(30) }))
    const headerOnly = renderMemoryIndex([], LIMITS)
    expect(headerOnly).toBe(MEMORY_INDEX_HEADER)
    const tight = renderMemoryIndex(files, { ...LIMITS, maxTokens: 1 })
    expect(tight).toBe(`${MEMORY_INDEX_HEADER}\n\n…and 3 more files; view \`/memories\` to see them.`)
    const max = roomForFirst("/memories/a.md", files[0]?.content ?? "")
    const roomForOne = renderMemoryIndex(files, { ...LIMITS, maxTokens: max })
    expect(renderMemoryIndex(files, { ...LIMITS, maxTokens: max - 1 })).toContain("…and 3 more files")
    expect(roomForOne).toContain("/memories/a.md (full)")
    expect(roomForOne).not.toContain("/memories/b.md")
    expect(roomForOne.endsWith("…and 2 more files; view `/memories` to see them.")).toBe(true)
  })
})

describe("loadMemoryIndex：读与 memory 工具同一块存储", () => {
  it("按 namespace 只读本人的（/users/1 与 /users/12 不串），按路径字典序；不可达的怪键不列", async () => {
    const store = new InMemoryMemoryStore()
    await store.write("/users/1/memories/b.md", "B one")
    await store.write("/users/1/memories/a.md", "A one")
    await store.write("/users/12/memories/a.md", "A twelve")
    await store.write("/users/1/memories/bad /x.md", "unreachable")
    const text = await loadMemoryIndex(bindMemoryFs(store, "/users/1"), LIMITS)
    expect(text).toBe(
      [MEMORY_INDEX_HEADER, "/memories/a.md (full)\nA one", "/memories/b.md (full)\nB one"].join("\n\n"),
    )
  })

  it("空目录返回 undefined；读满即停：放不下之后的文件只计数、不读", async () => {
    const inner = new InMemoryMemoryStore()
    expect(await loadMemoryIndex(bindMemoryFs(inner), LIMITS)).toBeUndefined()
    for (let i = 0; i < 40; i++)
      await inner.write(`/memories/f${String(i).padStart(2, "0")}.md`, "x ".repeat(40))
    const { store, calls } = spyStore(inner)
    const text = await loadMemoryIndex(bindMemoryFs(store), {
      ...LIMITS,
      maxTokens: roomForFirst("/memories/f00.md", "x ".repeat(40)),
    })
    expect(text).toContain("/memories/f00.md (full)")
    expect(text?.endsWith("…and 39 more files; view `/memories` to see them.")).toBe(true)
    expect(calls.read).toBe(16) // 第一批读完已放不下，后面两批不读
  })

  it("能列不能读：一个都没读成功时抛出（绝不说成'目录是空的'）；宿主 read 同步抛错同样接住", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "A")
    await inner.write("/memories/b.md", "B")
    const asyncFail: MemoryStore = {
      list: (p) => inner.list(p),
      read: async () => {
        throw new Error("read down")
      },
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    await expect(loadMemoryIndex(bindMemoryFs(asyncFail), LIMITS)).rejects.toThrow("read down")
    const syncFail: MemoryStore = {
      ...asyncFail,
      list: (p) => inner.list(p),
      read: () => {
        throw new Error("sync read down")
      },
    }
    await expect(loadMemoryIndex(bindMemoryFs(syncFail), LIMITS)).rejects.toThrow("sync read down")

    // 经 memory({ index })：出"自己 view"句并告警
    const warnings: string[] = []
    const log = new InMemoryEventLog()
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, {
          memory: asyncFail,
          sockets: [memory({ index: true, warn: (m) => warnings.push(m) })],
        }),
      ),
    )
    expect(indexNotes(await all(log)).map((n) => n.payload.text)).toEqual([MEMORY_INDEX_UNAVAILABLE_TEXT])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("read down")
  })

  it("单个文件读取失败只跳过它、计进末尾那句，后面的照常列出", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "A")
    await inner.write("/memories/b.md", "B")
    await inner.write("/memories/c.md", "C")
    const store: MemoryStore = {
      list: (p) => inner.list(p),
      read: async (p) => {
        if (p.endsWith("/b.md")) throw new Error("bad row")
        return inner.read(p)
      },
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    const errors: unknown[] = []
    expect(await loadMemoryIndex(bindMemoryFs(store), LIMITS, { onReadError: (e) => errors.push(e) })).toBe(
      [
        MEMORY_INDEX_HEADER,
        "/memories/a.md (full)\nA",
        "/memories/c.md (full)\nC",
        "…and 1 more file; view `/memories` to see them.",
      ].join("\n\n"),
    )
    expect(errors.map((e) => (e as Error).message)).toEqual(["bad row"])
  })

  it("宿主声明的常设目录：还没有文件的列成空目录（只列最深一层），有文件的不另列；只有空目录时不说'目录是空的'", async () => {
    const store = new InMemoryMemoryStore()
    const dirs = expandMemoryDirectories(["/memories/personal", "/memories/project/notes"])
    expect(await loadMemoryIndex(bindMemoryFs(store, "", dirs), LIMITS)).toBe(
      [
        MEMORY_INDEX_HEADER,
        "/memories/personal/ (empty directory)",
        "/memories/project/notes/ (empty directory)",
      ].join("\n\n"),
    )
    await store.write("/memories/personal/style.md", "Short answers.")
    expect(await loadMemoryIndex(bindMemoryFs(store, "", dirs), LIMITS)).toBe(
      [
        MEMORY_INDEX_HEADER,
        "/memories/personal/style.md (full)\nShort answers.",
        "/memories/project/notes/ (empty directory)",
      ].join("\n\n"),
    )
    expect(renderMemoryIndex([], LIMITS, ["/memories/x"])).toBe(
      `${MEMORY_INDEX_HEADER}\n\n/memories/x/ (empty directory)`,
    )
  })

  it("列举与读取之间被删的文件跳过不计；全被删了与空目录同", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "A")
    const vanishing: MemoryStore = {
      list: (p) => inner.list(p),
      read: async () => null,
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    expect(await loadMemoryIndex(bindMemoryFs(vanishing), LIMITS)).toBeUndefined()
  })
})

describe("memory({ index }) × runLoop", () => {
  it("首轮注入索引（untrusted、来源 pins、快照 pin）；规则换成索引版；不开 index 时规则与事件不变", async () => {
    const store = new InMemoryMemoryStore()
    await store.write("/memories/address.md", "Call the user Chief.")
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [say("Hi Chief")] }])
    await drain(runLoop(config(lowering, log, { memory: store })))
    const notes = indexNotes(lowering.requests[0]?.events ?? [])
    expect(notes).toHaveLength(1)
    const note = notes[0] as Note
    expect(note.payload.text).toBe(
      `${MEMORY_INDEX_HEADER}\n\n/memories/address.md (full)\nCall the user Chief.`,
    )
    expect(note.trust).toBe("untrusted")
    // 降级层呈现：整段进 untrusted 框，来源 pins
    expect(frameSourceOf(note)).toBe("pins")
    expect(presentNote(note, note.payload.text).text).toBe(
      `<untrusted-${frameSuffixOf(note)} source="pins">\n${note.payload.text}\n</untrusted-${frameSuffixOf(note)}>`,
    )
    expect(pinMetaOf(note)).toEqual({ source: "host", spec: MEMORY_INDEX_PIN_NAME, snapshot: true })
    expect(lowering.requests[0]?.systemPrompt).toContain(MEMORY_INDEX_RULES)
    expect(lowering.requests[0]?.systemPrompt).not.toContain(MEMORY_RULES)

    const plainLog = new InMemoryEventLog()
    const plain = new ScriptedLowering([{ drafts: [say("Hi")] }])
    await drain(runLoop(config(plain, plainLog, { memory: store, sockets: [memory()] })))
    expect(indexNotes(await all(plainLog))).toEqual([])
    expect(plain.requests[0]?.systemPrompt).toContain(MEMORY_RULES)
  })

  it("规则：合作习惯一条两套可写规则都有；首行怎么写只在开了索引时说", () => {
    const line = (rules: string, start: string) => rules.split("\n").filter((l) => l.startsWith(start))
    const habits = line(MEMORY_INDEX_RULES, "- What the user asks for or does once")
    expect(habits).toHaveLength(1)
    // 留原话与情形、告诉用户、给更正机会：三样缺一，"这次只要三行"就会悄悄变成默认
    expect(habits[0]).toMatch(/quote their words and the situation/)
    expect(habits[0]).toMatch(/tell them in your reply what you noted, giving them a chance to correct it\.$/)
    expect(line(MEMORY_RULES, "- What the user asks for or does once")).toEqual(habits)

    const organize = line(MEMORY_INDEX_RULES, "- Keep it organized")
    expect(organize).toHaveLength(1)
    expect(organize[0]).toMatch(/make that line one short sentence that is useful on its own/)
    // 旧要求教出来的就是标题，不能再出现
    expect(MEMORY_INDEX_RULES).not.toMatch(/says what the file is about/)
    // 没有索引就没有"以后只看得到首行"这回事
    expect(MEMORY_RULES).not.toMatch(/first line/)
  })

  it("trust: system 时索引按 system 信任落；自定义 rules 原样用", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop(
        config(lowering, log, { sockets: [memory({ index: { trust: "system" }, rules: "HOST RULES" })] }),
      ),
    )
    const note = indexNotes(await all(log))[0] as Note
    expect(note.payload.text).toBe(MEMORY_INDEX_EMPTY_TEXT)
    expect(note.trust).toBe("system")
    // system 信任的说明不加信任框
    expect(presentNote(note, note.payload.text).text).toBe(note.payload.text)
    expect(lowering.requests[0]?.systemPrompt).toContain("HOST RULES")
    expect(lowering.requests[0]?.systemPrompt).not.toContain(MEMORY_INDEX_RULES)
  })

  it("空目录出一句话且只取一次；段内写了记忆不刷新、不补注；整理后按当时目录刷新并取代旧的", async () => {
    const inner = new InMemoryMemoryStore()
    const { store, calls } = spyStore(inner)
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("m1", "memory", { command: "create", path: "/memories/db.md", file_text: "Use pg." }),
        ],
      },
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [callTool("k1", "compact", { summary: "Recorded the db decision.", keep: [] })] },
      { drafts: [say("Done.")] },
    ])
    await drain(
      runLoop(config(lowering, log, { memory: store, sockets: [memory({ index: true }), compact()] })),
    )
    expect(indexNotes(lowering.requests[1]?.events ?? []).map((n) => n.payload.text)).toEqual([
      MEMORY_INDEX_EMPTY_TEXT,
    ])
    expect(indexNotes(lowering.requests[2]?.events ?? []).map((n) => n.payload.text)).toEqual([
      MEMORY_INDEX_EMPTY_TEXT,
    ])
    const refreshed = indexNotes(lowering.requests[3]?.events ?? [])
    expect(refreshed.map((n) => n.payload.text)).toEqual([
      `${MEMORY_INDEX_HEADER}\n\n/memories/db.md (full)\nUse pg.`,
    ])
    const logged = indexNotes(await all(log))
    expect(logged).toHaveLength(2)
    expect(logged[1]?.payload.supersedes).toEqual([logged[0]?.id])
    // 索引按整个目录列举（前缀 "/memories/"）：只在开场与整理后各一次；其余列举是 memory 工具自己的
    expect(calls.listPrefixes.filter((p) => p === "/memories/")).toHaveLength(2)
  })

  it("读取失败：出'自己 view'句并告警一次，run 照常；已有旧索引时整理后读取失败也换成这句，不沿用过时的旧索引", async () => {
    const warnings: string[] = []
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "A")
    const failing = spyStore(inner, { list: true })
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [say("ok")] }])
    const result = await drain(
      runLoop(
        config(lowering, log, {
          memory: failing.store,
          sockets: [memory({ index: true, warn: (m) => warnings.push(m) })],
        }),
      ),
    )
    expect(result.status).toBe("done")
    expect(indexNotes(await all(log)).map((n) => n.payload.text)).toEqual([MEMORY_INDEX_UNAVAILABLE_TEXT])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("store down")

    // 旧索引在场：整理后读不出来 → 换成"自己 view"句并取代旧的（旧的是上一段的，段内可能已写过记忆）
    const flaky = { fail: false }
    const store: MemoryStore = {
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
      list: async (p) => {
        if (flaky.fail) throw new Error("store down")
        return inner.list(p)
      },
      read: (p) => inner.read(p),
    }
    const log2 = new InMemoryEventLog()
    const lowering2 = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [callTool("k1", "compact", { summary: "S", keep: [] })] },
      { drafts: [say("Done.")] },
    ])
    const sockets = [memory({ index: true, warn: () => {} }), compact()]
    const gen = runLoop(config(lowering2, log2, { memory: store, sockets }))
    // 首轮取到索引（生成器吐出那条快照）后再让存储坏掉
    while (!flaky.fail) {
      const step = await gen.next()
      if (step.done) throw new Error("run ended before the index was taken")
      if (indexNotes([step.value]).length > 0) flaky.fail = true
    }
    await drain(gen)
    const logged = indexNotes(await all(log2))
    expect(logged.map((n) => n.payload.text)).toEqual([
      `${MEMORY_INDEX_HEADER}\n\n/memories/a.md (full)\nA`,
      MEMORY_INDEX_UNAVAILABLE_TEXT,
    ])
    expect(logged[1]?.payload.supersedes).toEqual([logged[0]?.id])
    expect(indexNotes(lowering2.requests[2]?.events ?? []).map((n) => n.payload.text)).toEqual([
      MEMORY_INDEX_UNAVAILABLE_TEXT,
    ])
  })

  it("宿主另用 pins() 声明了同名 memory-index 快照：每次整理全部取代，生效的份数不随整理次数增长", async () => {
    const store = new InMemoryMemoryStore()
    await store.write("/memories/a.md", "A")
    const log = new InMemoryEventLog()
    const turns = []
    for (let i = 0; i < 4; i++) {
      turns.push({ drafts: [callTool(`c${i}`, "add", { a: i, b: 1 })] })
      turns.push({ drafts: [callTool(`k${i}`, "compact", { summary: `S${i}`, keep: [] })] })
    }
    turns.push({ drafts: [say("Done.")] })
    const lowering = new ScriptedLowering(turns)
    const sockets = [
      pins({ pins: [{ name: MEMORY_INDEX_PIN_NAME, snapshot: () => "host index" }], tool: false }),
      memory({ index: true }),
      compact(),
    ]
    await drain(runLoop(config(lowering, log, { memory: store, sockets, maxTurns: 20 })))
    const last = indexNotes(lowering.requests.at(-1)?.events ?? [])
    expect(last.length).toBeLessThanOrEqual(2)
    const logged = indexNotes(await all(log))
    const superseded = new Set(logged.flatMap((n) => n.payload.supersedes ?? []))
    expect(logged.filter((n) => !superseded.has(n.id)).length).toBeLessThanOrEqual(2)
  })

  it("工具路径与索引路径交给 namespace 的都是 { sessionId, principal }", async () => {
    const seen: unknown[] = []
    const log = new InMemoryEventLog()
    await drain(
      runLoop(
        config(
          new ScriptedLowering([
            { drafts: [callTool("m1", "memory", { command: "view", path: "/memories" })] },
            { drafts: [say("ok")] },
          ]),
          log,
          {
            principal: { id: "u1" },
            sockets: [
              memory({
                index: true,
                namespace: (ctx) => {
                  seen.push(ctx)
                  return "/users/u1"
                },
              }),
            ],
          },
        ),
      ),
    )
    expect(seen.length).toBeGreaterThanOrEqual(2)
    for (const ctx of seen) expect(ctx).toEqual({ sessionId: SESSION, principal: { id: "u1" } })
  })

  it("宿主中止时取索引不留痕、不告警", async () => {
    const warnings: string[] = []
    const inner = new InMemoryMemoryStore()
    for (let i = 0; i < 40; i++) await inner.write(`/memories/f${String(i).padStart(2, "0")}.md`, "x")
    const ac = new AbortController()
    const store: MemoryStore = {
      list: (p) => inner.list(p),
      read: async (p) => {
        ac.abort()
        return inner.read(p)
      },
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    const log = new InMemoryEventLog()
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, {
          memory: store,
          signal: ac.signal,
          sockets: [memory({ index: true, warn: (m) => warnings.push(m) })],
        }),
      ),
    )
    expect(indexNotes(await all(log))).toEqual([])
    expect(warnings).toEqual([])
    // 给了 onError 也一样：中止不算出错
    const errors: unknown[] = []
    const ac2 = new AbortController()
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), new InMemoryEventLog(), {
          memory: {
            ...store,
            read: async (p) => {
              ac2.abort()
              return inner.read(p)
            },
          },
          signal: ac2.signal,
          sockets: [memory({ index: { onError: (e) => errors.push(e) } })],
        }),
      ),
    )
    expect(errors).toEqual([])

    // 部分读失败同口径：读的过程中被中止、另一份读抛 AbortError，也不报
    const ac3 = new AbortController()
    const two = new InMemoryMemoryStore()
    await two.write("/memories/a.md", "A")
    await two.write("/memories/b.md", "B")
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), new InMemoryEventLog(), {
          memory: {
            ...two,
            list: (p) => two.list(p),
            read: async (p) => {
              if (p.endsWith("/a.md")) {
                ac3.abort()
                return two.read(p)
              }
              throw new DOMException("aborted", "AbortError")
            },
            write: (p, c) => two.write(p, c),
            delete: (p) => two.delete(p),
            writeIf: (p, e, c) => two.writeIf(p, e, c),
          },
          signal: ac3.signal,
          sockets: [memory({ index: { onError: (e) => errors.push(e) } })],
        }),
      ),
    )
    expect(errors).toEqual([])
  })

  it("namespace：快照只拿到 { sessionId, principal }；不合规或抛错 → '自己 view' 句、不碰存储（fail-closed）", async () => {
    const seen: unknown[] = []
    const inner = new InMemoryMemoryStore()
    await inner.write("/users/u1/memories/a.md", "Mine")
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop(
        config(lowering, log, {
          memory: inner,
          principal: { id: "u1" },
          sockets: [
            memory({
              index: true,
              namespace: (ctx) => {
                seen.push(ctx)
                return `/users/${ctx.principal?.id}`
              },
            }),
          ],
        }),
      ),
    )
    expect(seen[0]).toEqual({ sessionId: SESSION, principal: { id: "u1" } })
    expect(indexNotes(await all(log))[0]?.payload.text).toContain("/memories/a.md (full)\nMine")

    for (const ns of [
      () => "/x/memories",
      () => {
        throw new Error("no identity")
      },
    ]) {
      const warnings: string[] = []
      const { store, calls } = spyStore(inner)
      const l = new InMemoryEventLog()
      await drain(
        runLoop(
          config(new ScriptedLowering([{ drafts: [say("ok")] }]), l, {
            memory: store,
            sockets: [memory({ index: true, namespace: ns, warn: (m) => warnings.push(m) })],
          }),
        ),
      )
      expect(indexNotes(await all(l)).map((n) => n.payload.text)).toEqual([MEMORY_INDEX_UNAVAILABLE_TEXT])
      expect(calls.list + calls.read).toBe(0)
      expect(warnings).toHaveLength(1)
    }
  })

  it("index.onError：每次取索引出错各调一次、带 { sessionId, principal }，不再走 warn；部分读失败也报；中止不报（AdRate 建议 21）", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "A")
    await inner.write("/memories/b.md", "B")
    const seen: { message: string; scope: unknown }[] = []
    const warnings: string[] = []
    // 一个实例跨多个会话共用（AdRate 一个进程一份 brain）：每个会话的失败都报，不是只报第一个
    const shared = memory({
      index: { onError: (err, scope) => seen.push({ message: (err as Error).message, scope }) },
      warn: (m) => warnings.push(m),
    })
    const failing = spyStore(inner, { list: true })
    for (const [sessionId, principal] of [
      ["s1", { id: "u1" }],
      ["s2", { id: "u2" }],
    ] as const) {
      await drain(
        runLoop(
          config(new ScriptedLowering([{ drafts: [say("ok")] }]), new InMemoryEventLog(), {
            sessionId,
            principal,
            memory: failing.store,
            sockets: [shared],
          }),
        ),
      )
    }
    expect(seen).toEqual([
      { message: "store down", scope: { sessionId: "s1", principal: { id: "u1" } } },
      { message: "store down", scope: { sessionId: "s2", principal: { id: "u2" } } },
    ])
    expect(warnings).toEqual([])

    // 部分读失败：索引照出（跳过那份），回调带第一个错误；没有 principal 时 scope 只有 sessionId
    const partial: MemoryStore = {
      list: (p) => inner.list(p),
      read: async (p) => {
        if (p.endsWith("/b.md")) throw new Error("bad row")
        return inner.read(p)
      },
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    const partialSeen: unknown[] = []
    const log = new InMemoryEventLog()
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, {
          memory: partial,
          sockets: [
            memory({ index: { onError: (err, scope) => partialSeen.push([(err as Error).message, scope]) } }),
          ],
        }),
      ),
    )
    expect(indexNotes(await all(log))[0]?.payload.text).toContain("…and 1 more file")
    expect(partialSeen).toEqual([["bad row", { sessionId: SESSION }]])

    // namespace 返回值不合规：交 RangeError（带坏值），不碰存储
    const nsSeen: unknown[] = []
    const { store, calls } = spyStore(inner)
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), new InMemoryEventLog(), {
          memory: store,
          sockets: [
            memory({
              index: { onError: (err) => nsSeen.push(err) },
              namespace: () => "/x/memories",
              warn: (m) => warnings.push(m),
            }),
          ],
        }),
      ),
    )
    expect(nsSeen).toHaveLength(1)
    expect(nsSeen[0]).toBeInstanceOf(RangeError)
    expect((nsSeen[0] as Error).message).toContain('got "/x/memories"')
    expect(calls.list + calls.read).toBe(0)
    expect(warnings).toEqual([])
  })

  it("index.onError 自己抛错或 reject：run 照常、索引照出'自己 view'句，只经 warn 报一次", async () => {
    const failing = spyStore(new InMemoryMemoryStore(), { list: true })
    for (const onError of [
      () => {
        throw new Error("sink down")
      },
      async () => {
        throw new Error("sink down")
      },
      // 非原生 thenable（跨 realm 的 Promise 同理）
      () =>
        ({
          // biome-ignore lint/suspicious/noThenProperty: 刻意造一个非原生 thenable
          then: (_ok: unknown, fail: (e: unknown) => void) => fail(new Error("sink down")),
        }) as unknown as undefined,
    ]) {
      const warnings: string[] = []
      const shared = memory({ index: { onError }, warn: (m) => warnings.push(m) })
      for (const sessionId of ["s1", "s2"]) {
        const log = new InMemoryEventLog()
        const result = await drain(
          runLoop(
            config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, {
              sessionId,
              memory: failing.store,
              sockets: [shared],
            }),
          ),
        )
        expect(result.status).toBe("done")
        const notes: Note[] = []
        for await (const e of log.read(sessionId)) if (indexNotes([e]).length > 0) notes.push(e as Note)
        expect(notes.map((n) => n.payload.text)).toEqual([MEMORY_INDEX_UNAVAILABLE_TEXT])
      }
      await new Promise((r) => setTimeout(r, 0))
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain("memory.index.onError threw: sink down")
    }
  })

  it("工具没注册时索引也不出：没有 MemoryStore；工具表里已有别家的 memory 工具", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [say("ok")] }])
    const { memory: _omit, ...noStore } = config(lowering, log)
    await drain(runLoop({ ...noStore, sockets: [memory({ index: true, warn: () => {} })] }))
    expect(indexNotes(await all(log))).toEqual([])

    const hostMemory = defineTool({
      name: "memory",
      description: "host memory",
      inputSchema: { type: "object" },
      risk: "low",
      execute: () => "x",
    })
    const log2 = new InMemoryEventLog()
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), log2, {
          tools: [hostMemory],
          sockets: [memory({ index: true, warn: () => {} })],
        }),
      ),
    )
    expect(indexNotes(await all(log2))).toEqual([])
  })

  it("构造期校验 index 选项；规则只在开了 index 且工具注册时进系统提示", async () => {
    expect(() => memory({ index: "yes" as never })).toThrow(/memory.index must be/)
    expect(() => memory({ index: { fullFileTokens: -1 } })).toThrow(/fullFileTokens/)
    expect(() => memory({ index: { maxTokens: 0 } })).toThrow(/maxTokens/)
    expect(() => memory({ index: { trust: "principal" as never } })).toThrow(/trust/)
    for (const bad of [0, 1.5, -1, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => memory({ index: { firstLineMaxChars: bad } })).toThrow(
        `memory.index.firstLineMaxChars must be an integer >= 1 or Infinity, got ${String(bad)}`,
      )
    }
    expect(() => memory({ index: { firstLineMaxChars: Number.POSITIVE_INFINITY } })).not.toThrow()
    expect(() => memory({ index: { onError: "log" as never } })).toThrow(
      "memory.index.onError must be a function, got string",
    )
    const contributions = await resolveSocketContributions({
      log: new InMemoryEventLog(),
      memory: new InMemoryMemoryStore(),
      model: { provider: "scripted", id: "scripted" },
      sockets: [memory({ index: true })],
    })
    expect(contributions.systemPrompt).toContain(MEMORY_INDEX_RULES)
    const noStore = await resolveSocketContributions({
      log: new InMemoryEventLog(),
      model: { provider: "scripted", id: "scripted" },
      sockets: [memory({ index: true, warn: () => {} })],
    })
    expect(noStore.systemPrompt).toBeUndefined()
  })
})
