/**
 * 记忆条件写（BUG-261212-7）：两个会话改同一份记忆文件时，编辑与单文件改名不再"两边都成功、结果不等于任何串行顺序"。
 *
 * 三种调度：先 A 后 B（及反过来）/ 直接并发 / 两边都读完再放行写（报告里"都到 tool_started 后放行"在存储层的最坏交错）。
 * 判据：两边都成功时结果等于某个串行顺序；一边失败时文件等于只跑了另一边。sqlite / pg 上的同一组在各自包的测试里。
 */
import {
  type CoreEvent,
  type CoreEventOf,
  defineTool,
  type Event,
  InMemoryEventLog,
  InMemoryMemoryStore,
  type MemoryStore,
  type RunResult,
  resolveSocketContributions,
  runLoop,
  type Socket,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import {
  bindMemoryFs,
  executeMemoryCommand,
  type MemoryLimits,
  type MemoryOutcome,
  parseMemoryCommand,
} from "./commands.js"
import { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_VIEW_CHARS, memory } from "./memory.js"
import { MEMORY_TOOL_NAME } from "./rules.js"

const LIMITS: MemoryLimits = { maxFileBytes: DEFAULT_MAX_FILE_BYTES, maxViewChars: DEFAULT_MAX_VIEW_CHARS }
const MODEL = { provider: "scripted", id: "scripted" }
const CONFLICT = "was changed or removed by another session after it was read"

type Input = Record<string, unknown>
const run = (store: MemoryStore, input: Input): Promise<MemoryOutcome> =>
  executeMemoryCommand(bindMemoryFs(store), parseMemoryCommand(input), LIMITS)

/** 只转发四个必选方法的包装层：没有 writeIf，memory 退回覆盖写 */
function fourMethods(inner: MemoryStore): MemoryStore {
  return {
    list: (p) => inner.list(p),
    read: (p) => inner.read(p),
    write: (p, c) => inner.write(p, c),
    delete: (p) => inner.delete(p),
  }
}

/** /memories 下全部文件 → 内容 */
async function snapshot(store: MemoryStore): Promise<Record<string, string | null>> {
  const paths = await store.list("/memories/")
  return Object.fromEntries(await Promise.all(paths.map(async (p) => [p, await store.read(p)] as const)))
}

/** 在一份全新的内存记忆上按顺序跑命令，得到参照结局 */
async function serial(seed: Record<string, string>, inputs: Input[]) {
  const store = new InMemoryMemoryStore()
  for (const [p, c] of Object.entries(seed)) await store.write(p, c)
  for (const input of inputs) await run(store, input)
  return snapshot(store)
}

/** 两边都到了第一个写动作才一起放行：读全部发生在任何写之前 */
function bothReadFirst(store: MemoryStore): [MemoryStore, MemoryStore] {
  let arrived = 0
  let open!: () => void
  const opened = new Promise<void>((r) => {
    open = r
  })
  const side = (): MemoryStore => {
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
  return [side(), side()]
}

const SCHEDULES = ["A then B", "B then A", "concurrent", "both read first"] as const
type Schedule = (typeof SCHEDULES)[number]

async function runPair(store: MemoryStore, schedule: Schedule, a: Input, b: Input) {
  switch (schedule) {
    case "A then B": {
      const ra = await run(store, a)
      return [ra, await run(store, b)] as const
    }
    case "B then A": {
      const rb = await run(store, b)
      return [await run(store, a), rb] as const
    }
    case "concurrent":
      return Promise.all([run(store, a), run(store, b)])
    case "both read first": {
      const [sa, sb] = bothReadFirst(store)
      return Promise.all([run(sa, a), run(sb, b)])
    }
  }
}

const SEED = { "/memories/todo.md": "- a\n" }
const PAIRS: [string, Input, Input][] = [
  [
    "insert × insert",
    { command: "insert", path: "/memories/todo.md", insert_line: 1, insert_text: "- from A" },
    { command: "insert", path: "/memories/todo.md", insert_line: 1, insert_text: "- from B" },
  ],
  [
    "str_replace × insert",
    { command: "str_replace", path: "/memories/todo.md", old_str: "- a", new_str: "- a (A)" },
    { command: "insert", path: "/memories/todo.md", insert_line: 0, insert_text: "- from B" },
  ],
  [
    "rename × str_replace",
    { command: "rename", old_path: "/memories/todo.md", new_path: "/memories/done.md" },
    { command: "str_replace", path: "/memories/todo.md", old_str: "- a", new_str: "- a (B)" },
  ],
  [
    "create × str_replace",
    { command: "create", path: "/memories/todo.md", file_text: "- rewritten by A\n" },
    { command: "str_replace", path: "/memories/todo.md", old_str: "- a", new_str: "- a (B)" },
  ],
  [
    "delete × insert",
    { command: "delete", path: "/memories/todo.md" },
    { command: "insert", path: "/memories/todo.md", insert_line: 0, insert_text: "- from B" },
  ],
]

describe("记忆条件写：两个会话改同一文件，结果等价于某种串行顺序（BUG-261212-7）", () => {
  for (const [name, a, b] of PAIRS) {
    for (const schedule of SCHEDULES) {
      it(`${name}：${schedule}`, async () => {
        const store = new InMemoryMemoryStore()
        for (const [p, c] of Object.entries(SEED)) await store.write(p, c)
        const [ra, rb] = await runPair(store, schedule, a, b)
        const final = await snapshot(store)
        if (!ra.isError && !rb.isError) {
          expect([await serial(SEED, [a, b]), await serial(SEED, [b, a])]).toContainEqual(final)
        } else if (!ra.isError) {
          expect(final).toEqual(await serial(SEED, [a]))
        } else {
          expect(rb.isError, `两边都失败：${ra.text} / ${rb.text}`).toBe(false)
          expect(final).toEqual(await serial(SEED, [b]))
        }
        if (schedule === "both read first") {
          // 读都在写之前：必有一边撞上冲突，且它什么都没写（上面已按"只跑了另一边"核对文件）
          expect([ra, rb].filter((r) => r.isError && r.text.includes(CONFLICT))).toHaveLength(1)
          expect([ra, rb].filter((r) => r.ops !== undefined)).toHaveLength(1)
        }
      })
    }
  }

  it("没有 writeIf 的存储退回覆盖写：两边都读完再写时后写的盖掉先写的（告警所说的残余）", async () => {
    const store = new InMemoryMemoryStore()
    await store.write("/memories/todo.md", "- a\n")
    const [sa, sb] = bothReadFirst(fourMethods(store))
    const [, a, b] = PAIRS[0] as [string, Input, Input]
    const [ra, rb] = await Promise.all([run(sa, a), run(sb, b)])
    expect([ra.isError, rb.isError]).toEqual([false, false])
    const final = (await store.read("/memories/todo.md")) ?? ""
    // 只剩一边的插入：不等于任何串行顺序，正是 BUG-261212-7 的现象
    expect([final.includes("- from A"), final.includes("- from B")].filter(Boolean)).toHaveLength(1)
  })
})

describe("单文件 rename 的条件写分支", () => {
  /** 在内存存储上包一层：在指定动作发生前后插入"另一个会话"的写 */
  function hooked(
    inner: InMemoryMemoryStore,
    hooks: {
      afterRead?: (path: string) => Promise<void>
      afterList?: (prefix: string) => Promise<void>
      beforeWriteIf?: (path: string, expected: string | null, content: string | null) => Promise<void>
    },
  ): MemoryStore {
    return {
      list: async (p) => {
        const out = await inner.list(p)
        await hooks.afterList?.(p)
        return out
      },
      read: async (p) => {
        const out = await inner.read(p)
        await hooks.afterRead?.(p)
        return out
      },
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: async (p, e, c) => {
        await hooks.beforeWriteIf?.(p, e, c)
        return inner.writeIf(p, e, c)
      },
    }
  }
  const RENAME = { command: "rename", old_path: "/memories/a.md", new_path: "/memories/b.md" }

  it("预检之后别人建了同名目标：回'目标已存在'，源与别人的目标都不动", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "mine")
    let done = false
    const store = hooked(inner, {
      afterList: async (prefix) => {
        if (prefix !== "/memories/b.md/" || done) return
        done = true
        await inner.write("/memories/b.md", "theirs")
      },
    })
    const out = await run(store, RENAME)
    expect(out).toEqual({ text: "Error: The destination /memories/b.md already exists", isError: true })
    expect(await snapshot(inner)).toEqual({ "/memories/a.md": "mine", "/memories/b.md": "theirs" })
  })

  it("读到源之后别人改了源：撤掉刚写的目标，回冲突，源保留别人的改动", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "mine")
    let done = false
    const store = hooked(inner, {
      afterRead: async (p) => {
        if (p !== "/memories/a.md" || done) return
        done = true
        await inner.write("/memories/a.md", "edited by B")
      },
    })
    const out = await run(store, RENAME)
    expect(out.isError).toBe(true)
    expect(out.ops).toBeUndefined()
    expect(out.text).toBe(
      "Error: The file /memories/a.md was changed or removed by another session after it was read; nothing was renamed. View it again and redo the rename.",
    )
    expect(await snapshot(inner)).toEqual({ "/memories/a.md": "edited by B" })
  })

  it("源被改、目标在这期间也被别人改了：目标留着不撤，文案点出两个路径", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "mine")
    const store = hooked(inner, {
      beforeWriteIf: async (p, _e, c) => {
        // 条件删源之前：别人同时改了源和刚写下的目标
        if (p === "/memories/a.md" && c === null) {
          await inner.write("/memories/a.md", "edited by B")
          await inner.write("/memories/b.md", "edited by C")
        }
      },
    })
    const out = await run(store, RENAME)
    expect(out.isError).toBe(true)
    expect(out.text).toContain("/memories/a.md was changed or removed by another session")
    expect(out.text).toContain("/memories/b.md was written as part of the rename")
    expect(await snapshot(inner)).toEqual({
      "/memories/a.md": "edited by B",
      "/memories/b.md": "edited by C",
    })
  })

  it("目标是隐含目录时仍回'已存在'（writeIf 只看同名行，预检不能省）", async () => {
    const store = new InMemoryMemoryStore()
    await store.write("/memories/a.md", "mine")
    await store.write("/memories/b.md/child.md", "x")
    const out = await run(store, RENAME)
    expect(out).toEqual({ text: "Error: The destination /memories/b.md already exists", isError: true })
    expect(await store.read("/memories/b.md")).toBeNull()
  })
})

describe("整份覆盖与删除也带上读到的版本（2026-12-25）", () => {
  it.each([
    ["create", { command: "create", path: "/memories/a.md", file_text: "new" }],
    ["delete", { command: "delete", path: "/memories/a.md" }],
  ])("%s：读到之后、动手之前别人改了，回冲突，别人的改动还在", async (_name, input) => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/a.md", "mine")
    const store: MemoryStore = {
      ...fourMethods(inner),
      read: async (p) => {
        const out = await inner.read(p)
        await inner.write(p, "edited by B")
        return out
      },
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    const out = await run(store, input)
    expect(out.isError).toBe(true)
    expect(out.text).toContain(CONFLICT)
    expect(await inner.read("/memories/a.md")).toBe("edited by B")
  })

  it("create 一个不存在的文件，动手之前别人建了同名的：回冲突，不盖掉", async () => {
    const inner = new InMemoryMemoryStore()
    const store: MemoryStore = {
      ...fourMethods(inner),
      list: async (p) => {
        const out = await inner.list(p)
        await inner.write("/memories/a.md", "theirs")
        return out
      },
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    const out = await run(store, { command: "create", path: "/memories/a.md", file_text: "mine" })
    expect(out.isError).toBe(true)
    expect(await inner.read("/memories/a.md")).toBe("theirs")
  })
})

describe("bindMemoryFs 与 writeIf", () => {
  it("只在存储有 writeIf 时挂上；按命名空间前缀映射，存储类的 this 不丢", async () => {
    expect(bindMemoryFs(fourMethods(new InMemoryMemoryStore())).writeIf).toBeUndefined()
    const store = new InMemoryMemoryStore()
    const fs = bindMemoryFs(store, "/users/u1")
    expect(await fs.writeIf?.("/memories/a.md", null, "x")).toBe(true)
    expect(await store.read("/users/u1/memories/a.md")).toBe("x")
    expect(await fs.writeIf?.("/memories/a.md", "stale", "y")).toBe(false)
    expect(await fs.writeIf?.("/memories/a.md", "x", null)).toBe(true)
    expect(await store.list("/")).toEqual([])
  })
})

describe("memory 工具 × 条件写", () => {
  const SESSION = "s1"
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
  function deterministic() {
    let t = 1_800_000_000_000
    let n = 0
    return { now: () => ++t, newId: () => `id${++n}` }
  }
  const baseConfig = (store: MemoryStore, socket = memory({ warn: () => {} })) => ({
    sessionId: SESSION,
    memory: store,
    model: MODEL,
    systemPrompt: "你是助手",
    input: "开始",
    sockets: [socket],
    ...deterministic(),
  })

  it("冲突经循环：tool_result 是 isError 的冲突文案，不留 memory_op，文件里只有别人的改动", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/todo.md", "- a\n")
    let done = false
    // 读到之后、写回之前另一个会话插了一行
    const store: MemoryStore = {
      ...fourMethods(inner),
      read: async (p) => {
        const out = await inner.read(p)
        if (!done) {
          done = true
          await inner.write(p, "- a\n- from other session\n")
        }
        return out
      },
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("c1", MEMORY_TOOL_NAME, {
            command: "insert",
            path: "/memories/todo.md",
            // 0 行不比对"模型看没看过"（seen.test.ts）：这里测的是条件写
            insert_line: 0,
            insert_text: "- b",
          }),
        ],
      },
      { drafts: [say("好")] },
    ])
    const result = await drain(runLoop({ ...baseConfig(store), log, lowering }))
    expect(result.status).toBe("done")
    const events = await all(log)
    const toolResult = events.find((e): e is CoreEventOf<"core.tool_result"> => e.type === "core.tool_result")
    expect(toolResult?.payload.isError).toBe(true)
    expect(toolResult?.payload.content).toEqual([
      {
        type: "text",
        text: "Error: The file /memories/todo.md was changed or removed by another session after it was read; nothing was written. View it again and redo the edit.",
      },
    ])
    expect(events.some((e) => e.type === "core.memory_op")).toBe(false)
    expect(await inner.read("/memories/todo.md")).toBe("- a\n- from other session\n")
  })

  it("同批两次 str_replace 改同一文件、第二次读完后被别人改掉：成功那次的 memory_op 在 ctx.batch.events 里，冲突那次没有，文件保留别人的内容", async () => {
    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/todo.md", "- a\n- b\n")
    const OTHER = "- rewritten by another session\n"
    let done = false
    // 第二次编辑读到第一次写下的内容之后、写回之前，另一个会话整份改掉
    const store: MemoryStore = {
      ...fourMethods(inner),
      read: async (p) => {
        const out = await inner.read(p)
        if (!done && out === "- A\n- b\n") {
          done = true
          await inner.write(p, OTHER)
        }
        return out
      },
      writeIf: (p, e, c) => inner.writeIf(p, e, c),
    }
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("c1", MEMORY_TOOL_NAME, {
            command: "str_replace",
            path: "/memories/todo.md",
            old_str: "- a",
            new_str: "- A",
          }),
          callTool("c2", MEMORY_TOOL_NAME, {
            command: "str_replace",
            path: "/memories/todo.md",
            old_str: "- b",
            new_str: "- B",
          }),
        ],
      },
      { drafts: [say("好")] },
    ])
    /** 有工具调用那轮的 onTurnEnd 看到的批内事件（批随落随更，存快照） */
    let batchEvents: Event[] | undefined
    const probe: Socket = {
      onTurnEnd: (ctx) => {
        if (ctx.batch.calls.length > 0) batchEvents = [...ctx.batch.events]
        return undefined
      },
    }
    const result = await drain(
      runLoop({
        ...baseConfig(store),
        sockets: [memory({ warn: () => {} }), probe],
        log,
        lowering,
      }),
    )
    expect(result.status).toBe("done")
    const opRefs = (events: readonly Event[]) =>
      events.filter((e) => e.type === "core.memory_op").map((e) => e.provenance?.ref)
    expect(opRefs(batchEvents ?? [])).toEqual(["c1"])
    const events = await all(log)
    expect(opRefs(events)).toEqual(["c1"])
    const resultOf = (id: string) =>
      events.find(
        (e): e is CoreEventOf<"core.tool_result"> =>
          e.type === "core.tool_result" && e.payload.toolCallId === id,
      )
    expect(resultOf("c1")?.payload.isError).toBe(false)
    expect(resultOf("c2")?.payload.isError).toBe(true)
    expect(JSON.stringify(resultOf("c2")?.payload.content)).toContain(CONFLICT)
    expect(await inner.read("/memories/todo.md")).toBe(OTHER)
  })

  it("存储没有 writeIf：工具照常注册、编辑照常覆盖写，告警恰好一次（与'没有 MemoryStore'那条各自独立）", async () => {
    const warnings: string[] = []
    const socket = memory({ warn: (m) => warnings.push(m) })
    // 先撞"没有 MemoryStore"那条
    await resolveSocketContributions({ log: new InMemoryEventLog(), model: MODEL, sockets: [socket] })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("No MemoryStore configured")

    const inner = new InMemoryMemoryStore()
    await inner.write("/memories/todo.md", "- a\n")
    const store = fourMethods(inner)
    for (let i = 0; i < 2; i++) {
      const r = await resolveSocketContributions({
        log: new InMemoryEventLog(),
        model: MODEL,
        memory: store,
        sockets: [socket],
      })
      expect(r.tools.map((t) => t.name)).toEqual([MEMORY_TOOL_NAME])
    }
    expect(warnings).toHaveLength(2)
    expect(warnings[1]).toContain("The MemoryStore has no writeIf")

    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("c1", MEMORY_TOOL_NAME, {
            command: "insert",
            path: "/memories/todo.md",
            // 0 行不比对"模型看没看过"（seen.test.ts）：这里测的是条件写
            insert_line: 0,
            insert_text: "- b",
          }),
        ],
      },
      { drafts: [say("好")] },
    ])
    expect((await drain(runLoop({ ...baseConfig(store, socket), log, lowering }))).status).toBe("done")
    expect(await inner.read("/memories/todo.md")).toBe("- b\n- a\n")
    expect(warnings).toHaveLength(2)
  })

  it("存储有 writeIf 不告警；工具被别家同名工具顶掉时也不报 writeIf（只报撞名）", async () => {
    const warnings: string[] = []
    await resolveSocketContributions({
      log: new InMemoryEventLog(),
      model: MODEL,
      memory: new InMemoryMemoryStore(),
      sockets: [memory({ warn: (m) => warnings.push(m) })],
    })
    expect(warnings).toEqual([])

    const hostMemory = defineTool({
      name: MEMORY_TOOL_NAME,
      description: "host",
      inputSchema: { type: "object" },
      risk: "low",
      execute: async () => ({ content: [{ type: "text", text: "host" }] }),
    })
    await resolveSocketContributions({
      log: new InMemoryEventLog(),
      model: MODEL,
      memory: fourMethods(new InMemoryMemoryStore()),
      tools: [hostMemory],
      sockets: [memory({ warn: (m) => warnings.push(m) })],
    })
    expect(warnings).toEqual([expect.stringContaining(`already has a tool named ${MEMORY_TOOL_NAME} `)])
  })
})
