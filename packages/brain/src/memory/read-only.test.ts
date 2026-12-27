/**
 * 记忆整块只读（2026-12-15 子代理按类委派与分支停止方案 §3.7）：独立说明与 schema、写命令拒绝且不碰存储、
 * 报错只提 view、规则两版、`rules` 字符串照旧替换、不发 writeIf 告警、可重放；配合 runLoop 跑一遍真实路径。
 */
import {
  type CoreEventOf,
  type Event,
  InMemoryEventLog,
  InMemoryMemoryStore,
  type MemoryStore,
  type RunResult,
  runLoop,
  type Socket,
  type SocketSetup,
  type Tool,
  type ToolContext,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it, vi } from "vitest"
import { MEMORY_INPUT_SCHEMA, MEMORY_READONLY_INPUT_SCHEMA, MEMORY_READONLY_TEXT } from "./commands.js"
import { memory } from "./memory.js"
import {
  MEMORY_INDEX_READONLY_RULES,
  MEMORY_INDEX_RULES,
  MEMORY_READONLY_RULES,
  MEMORY_READONLY_TOOL_DESCRIPTION,
  MEMORY_RULES,
  MEMORY_TOOL_DESCRIPTION,
  MEMORY_TOOL_NAME,
} from "./rules.js"

const MODEL = { provider: "scripted", id: "scripted" }

/** 只转发四个必选方法的包装层：没有 writeIf */
function fourMethods(inner: MemoryStore): MemoryStore {
  return {
    list: (p) => inner.list(p),
    read: (p) => inner.read(p),
    write: (p, c) => inner.write(p, c),
    delete: (p) => inner.delete(p),
  }
}

function setupOf(store: MemoryStore): SocketSetup {
  return {
    log: new InMemoryEventLog(),
    model: MODEL,
    hostTools: [],
    tools: [],
    memory: store,
    autoTruncates: true,
    socketNames: [],
  }
}

async function contributions(socket: Socket, store: MemoryStore) {
  const setup = setupOf(store)
  const tools = typeof socket.tools === "function" ? await socket.tools(setup) : socket.tools
  const rules =
    typeof socket.systemPrompt === "function" ? await socket.systemPrompt(setup) : socket.systemPrompt
  return { tool: tools?.[0] as Tool, rules }
}

async function exec(tool: Tool, args: unknown, store: MemoryStore) {
  const ctx: ToolContext = {
    sessionId: "s1",
    toolCallId: "c1",
    log: new InMemoryEventLog(),
    emit: () => {},
    memory: store,
  }
  if (!tool.execute) throw new Error("tool missing")
  const out = (await tool.execute(args, ctx)) as { content: { text: string }[]; isError: boolean }
  return { text: out.content.map((p) => p.text).join(""), isError: out.isError }
}

describe("memory({ readOnly: true })", () => {
  it("独立的说明与 schema：只讲 view、command 只有 view、只留 path 与 view_range；可重放", async () => {
    const store = new InMemoryMemoryStore()
    const { tool } = await contributions(memory({ readOnly: true }), store)
    expect(tool.name).toBe(MEMORY_TOOL_NAME)
    expect(tool.description).toBe(MEMORY_READONLY_TOOL_DESCRIPTION)
    expect(tool.description).not.toMatch(/create|str_replace|insert|delete|rename/)
    expect(tool.inputSchema).toEqual(MEMORY_READONLY_INPUT_SCHEMA)
    expect(Object.keys(MEMORY_READONLY_INPUT_SCHEMA.properties)).toEqual(["command", "path", "view_range"])
    expect(MEMORY_READONLY_INPUT_SCHEMA.properties.command.enum).toEqual(["view"])
    expect(tool).toMatchObject({ risk: "low", replayable: true })
    // 不开只读时逐字不变
    const normal = (await contributions(memory(), store)).tool
    expect(normal.description).toBe(MEMORY_TOOL_DESCRIPTION)
    expect(normal.inputSchema).toEqual(MEMORY_INPUT_SCHEMA)
    expect(normal.replayable).toBe(false)
  })

  it("validate：view 照常解析；其余命令（含不认识的）报错只提 view", async () => {
    const { tool } = await contributions(memory({ readOnly: true }), new InMemoryMemoryStore())
    expect(tool.validate?.({ command: "view", path: "/memories" })).toEqual({
      command: "view",
      path: "/memories",
    })
    for (const command of ["create", "str_replace", "insert", "delete", "rename", "nope"])
      expect(() => tool.validate?.({ command, path: "/memories/a.md", file_text: "x" })).toThrow(
        MEMORY_READONLY_TEXT,
      )
    expect(MEMORY_READONLY_TEXT).toBe("Memory is read-only in this session; only view is available.")
  })

  it("execute 绕过 validate 交写命令：isError、不碰存储", async () => {
    const store = new InMemoryMemoryStore()
    await store.write("/memories/a.md", "keep")
    const write = vi.spyOn(store, "write")
    const del = vi.spyOn(store, "delete")
    const { tool } = await contributions(memory({ readOnly: true }), store)
    for (const cmd of [
      { command: "create", path: "/memories/b.md", fileText: "x" },
      { command: "delete", path: "/memories/a.md" },
      { command: "rename", oldPath: "/memories/a.md", newPath: "/memories/c.md" },
    ])
      expect(await exec(tool, cmd, store)).toEqual({ text: MEMORY_READONLY_TEXT, isError: true })
    expect(write).not.toHaveBeenCalled()
    expect(del).not.toHaveBeenCalled()
    expect(await store.read("/memories/a.md")).toBe("keep")
    expect(await exec(tool, { command: "view", path: "/memories/a.md" }, store)).toMatchObject({
      isError: false,
    })
  })

  it("规则两版（普通 / 开了 index）；rules 字符串照旧整体替换、false 不出", async () => {
    const store = new InMemoryMemoryStore()
    expect((await contributions(memory({ readOnly: true }), store)).rules).toBe(MEMORY_READONLY_RULES)
    expect((await contributions(memory({ readOnly: true, index: true }), store)).rules).toBe(
      MEMORY_INDEX_READONLY_RULES,
    )
    for (const r of [MEMORY_READONLY_RULES, MEMORY_INDEX_READONLY_RULES]) {
      expect(r.startsWith("## Memory\n")).toBe(true)
      expect(r).toContain("read-only")
      // 可写规则里真有这几句，否则下面的断言是空的
      for (const w of [
        "worth keeping",
        "asks for once",
        "ends before you are ready",
        "how a later you first",
      ])
        expect(MEMORY_RULES).toContain(w)
      expect(r).not.toMatch(/worth keeping|asks for once|ends before you are ready|how a later you first/)
    }
    expect((await contributions(memory({ readOnly: true, rules: "custom" }), store)).rules).toBe("custom")
    expect((await contributions(memory({ readOnly: true, rules: false }), store)).rules).toBeUndefined()
    // 不开只读时不变
    expect((await contributions(memory(), store)).rules).toBe(MEMORY_RULES)
    expect((await contributions(memory({ index: true }), store)).rules).toBe(MEMORY_INDEX_RULES)
  })

  it("存储没有 writeIf：只读时不告警，可写时照旧告警", async () => {
    const store = fourMethods(new InMemoryMemoryStore())
    const warn = vi.fn()
    await contributions(memory({ readOnly: true, warn }), store)
    expect(warn).not.toHaveBeenCalled()
    await contributions(memory({ warn }), store)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("readOnly 不是布尔值：构造期 RangeError", () => {
    expect(() => memory({ readOnly: "yes" as never })).toThrow(
      "memory.readOnly must be a boolean, got string",
    )
  })

  it("经 runLoop：模型 view 读到内容，再试 create 被 validate 拒绝、存储不变", async () => {
    const store = new InMemoryMemoryStore()
    await store.write("/memories/rules.md", "85 折不与满减叠加")
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("v1", MEMORY_TOOL_NAME, { command: "view", path: "/memories/rules.md" })] },
      {
        drafts: [
          callTool("w1", MEMORY_TOOL_NAME, { command: "create", path: "/memories/x.md", file_text: "x" }),
        ],
      },
      { drafts: [say("done")] },
    ])
    const gen = runLoop({
      sessionId: "s1",
      log,
      memory: store,
      lowering,
      model: MODEL,
      input: "go",
      sockets: [memory({ readOnly: true })],
    })
    let step = await gen.next()
    const events: Event[] = []
    while (!step.done) {
      events.push(step.value)
      step = await gen.next()
    }
    expect((step.value as RunResult).status).toBe("done")
    const results = events.filter((e): e is CoreEventOf<"core.tool_result"> => e.type === "core.tool_result")
    const text = (r: CoreEventOf<"core.tool_result">) =>
      r.payload.content.map((p) => (p.type === "text" ? p.text : "")).join("")
    expect(text(results[0] as CoreEventOf<"core.tool_result">)).toContain("85 折不与满减叠加")
    expect(results[1]?.payload.isError).toBe(true)
    expect(text(results[1] as CoreEventOf<"core.tool_result">)).toContain(MEMORY_READONLY_TEXT)
    expect(await store.list("/memories/")).toEqual(["/memories/rules.md"])
  })
})
