import {
  type CoreEvent,
  type CoreEventOf,
  createCoreEvent,
  createCoreRegistry,
  defaultProjectionChain,
  defineTool,
  type Event,
  type EventDraft,
  forkSession,
  InMemoryEventLog,
  type LoopConfig,
  type RunResult,
  resolveSocketContributions,
  runLoop,
  type Socket,
  supersededIds,
  type TurnContext,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { compact } from "../compact/index.js"
import { lastHostPin, parsePinArgs, pinInputSchema, pinMetaOf, pins } from "./pins.js"
import { PIN_RULES, PIN_TOOL_DESCRIPTION } from "./rules.js"

const registry = createCoreRegistry()
const MODEL = { provider: "scripted", id: "scripted" }

/** 静态贡献按 setup 解析（撞名判定要看工具表，工具与规则都是函数形态）：只装这一个 Socket 时的结果 */
async function contributionsOf(socket: Socket) {
  return resolveSocketContributions({ log: new InMemoryEventLog(), model: MODEL, sockets: [socket] })
}
const SESSION = "s1"
type Note = CoreEventOf<"core.system_note">
type Compaction = CoreEventOf<"core.compaction">
type ToolResult = CoreEventOf<"core.tool_result">

/** 全文件共用一个时钟与 id 计数器：同一会话跑多次 run 时 id 不能撞（日志 id 会话内唯一，折叠按 id 判定） */
function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}
const clock = deterministic()

const addTool = defineTool<{ a: number; b: number }>({
  name: "add",
  description: "两数相加",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
  execute: ({ a, b }) => a + b,
})

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<{ events: Event[]; result: RunResult }> {
  const events: Event[] = []
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value }
    events.push(step.value)
  }
}

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

const types = (events: readonly Event[]) => events.map((e) => e.type.replace("core.", ""))
const notesOf = (events: readonly Event[]) =>
  events.filter((e): e is Note => e.type === "core.system_note" && (e as Note).payload.kind === "pin")
const resultOf = (events: readonly CoreEvent[], toolCallId: string) =>
  events.find(
    (e): e is ToolResult => e.type === "core.tool_result" && e.payload.toolCallId === toolCallId,
  ) as ToolResult
const textOf = (r: ToolResult) => r.payload.content.map((p) => (p.type === "text" ? p.text : "")).join("")

function config(
  lowering: ScriptedLowering,
  log: InMemoryEventLog,
  extra: Partial<LoopConfig> = {},
): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    lowering,
    model: MODEL,
    tools: [addTool],
    systemPrompt: "你是助手",
    input: "把库迁移到 pg，必须保留旧表",
    sockets: [pins({ pins: ["Never touch the production database."] })],
    ...clock,
    ...extra,
  }
}

const doPin = (id: string, args: Record<string, unknown>) => callTool(id, "pin", args)

describe("pins × runLoop：宿主声明的 pin", () => {
  it("首轮把静态 pin 追加在用户消息之后、模型输出之前；三轮系统提示与工具表逐字相同；后续轮与第二次 run 都不再追加", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [callTool("c2", "add", { a: 3, b: 4 })] },
      { drafts: [say("好")] },
    ])
    const { result } = await drain(runLoop(config(lowering, log)))
    expect(result.status).toBe("done")

    const logged = await all(log)
    // 起步的 tools_bound 占 seq 1（对模型不可见），其后才是用户消息与 pin
    expect(types(logged).slice(0, 4)).toEqual(["tools_bound", "user_message", "system_note", "tool_call"])
    const note = logged[2] as Note
    expect(note.actor).toBe("system")
    expect(note.trust).toBe("system")
    expect(note.payload).toEqual({
      kind: "pin",
      text: "Never touch the production database.",
      meta: { pin: { source: "host", spec: "Never touch the production database." } },
    })
    expect(note.provenance).toEqual({ source: "pins", ref: "Never touch the production database." })
    expect(notesOf(logged)).toHaveLength(1)

    expect(lowering.requests).toHaveLength(3)
    for (const req of lowering.requests) {
      expect(req.systemPrompt).toBe(`你是助手\n\n${PIN_RULES}`)
      expect(req.tools?.map((t) => t.name)).toEqual(["add", "pin"])
    }
    // 首轮请求里模型已看到这条 pin
    expect(types(lowering.requests[0]?.events ?? [])).toEqual(["user_message", "system_note"])

    // 同会话再跑一次：视图里已有同文 pin，不追加
    const lowering2 = new ScriptedLowering([{ drafts: [say("继续")] }])
    await drain(runLoop(config(lowering2, log, { input: "继续" })))
    expect(notesOf(await all(log))).toHaveLength(1)
  })

  it("命名静态 pin 换了文字：新 pin 取代旧 pin（supersedes 指向旧 id）", async () => {
    const log = new InMemoryEventLog()
    const l1 = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop(
        config(l1, log, { sockets: [pins({ pins: [{ name: "prod", text: "Do not deploy on Friday." }] })] }),
      ),
    )
    const l2 = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop(
        config(l2, log, {
          input: "继续",
          sockets: [pins({ pins: [{ name: "prod", text: "Do not deploy on Friday or Saturday." }] })],
        }),
      ),
    )
    const notes = notesOf(await all(log))
    expect(notes).toHaveLength(2)
    expect(notes[1]?.payload.supersedes).toEqual([notes[0]?.id])
    expect(pinMetaOf(notes[1] as Note)).toEqual({ source: "host", spec: "prod" })
  })

  it("抽取式 pin：随内容变化追加并取代旧值；返回 undefined 时上一条继续生效、不追加", async () => {
    const latestMust = (ctx: TurnContext) => {
      for (let i = ctx.events.length - 1; i >= 0; i--) {
        const e = ctx.events[i] as CoreEvent
        if (e.type !== "core.user_message") continue
        const t = e.payload.content.map((p) => (p.type === "text" ? p.text : "")).join("")
        if (t.includes("必须")) return `User constraint: ${t}`
      }
      return undefined
    }
    const sockets = [pins({ pins: [{ name: "constraint", extract: latestMust }] })]
    const log = new InMemoryEventLog()
    await drain(runLoop(config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, { sockets })))
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, { sockets, input: "先看看表结构" }),
      ),
    )
    await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, { sockets, input: "必须在周五前完成" }),
      ),
    )
    const notes = notesOf(await all(log))
    expect(notes.map((n) => n.payload.text)).toEqual([
      "User constraint: 把库迁移到 pg，必须保留旧表",
      "User constraint: 必须在周五前完成",
    ])
    expect(notes[1]?.payload.supersedes).toEqual([notes[0]?.id])
  })
})

describe("pins × runLoop：模型的 pin 工具", () => {
  it("pin({ text })：日志顺序 tool_call → system_note(pin, actor=model) → 回执；下一轮请求里原文只在调用里，不再贴一遍", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "Keep the old tables." })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log)))
    const logged = await all(log)
    // tools_bound(1) user(2) host-pin(3) tool_call(4) note(5) tool_result(6) budget_usage(7)
    expect(types(logged).slice(3, 7)).toEqual(["tool_call", "system_note", "tool_result", "budget_usage"])
    const note = logged[4] as Note
    expect(note.actor).toBe("model")
    expect(note.trust).toBe("model")
    expect(note.parentId).toBe(logged[3]?.id)
    expect(note.provenance).toEqual({ source: "pins", ref: "p1" })
    expect(note.payload).toEqual({
      kind: "pin",
      text: "Keep the old tables.",
      pinId: 1,
      meta: { pin: { source: "model" } },
    })
    expect(textOf(resultOf(logged, "p1"))).toBe("Pinned, id 1.")
    const sent = lowering.requests[1]?.events ?? []
    expect(types(sent)).toEqual(["user_message", "system_note", "tool_call", "tool_result"])
    expect(notesOf(sent).map((n) => n.actor)).toEqual(["system"])
    expect((sent[2] as CoreEventOf<"core.tool_call">).payload.args).toEqual({ text: "Keep the old tables." })
  })

  it("replaces：换掉自己钉的（新笔记取代旧的、拿新编号）；同文再钉不重复；没有这个编号是错误", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "Keep the old tables." })] },
      { drafts: [doPin("p2", { text: "Keep the old tables." })] },
      { drafts: [doPin("p3", { text: "Keep the old tables until 2026-10.", replaces: 1 })] },
      { drafts: [doPin("p4", { text: "x", replaces: 12 })] },
      { drafts: [doPin("p5", { text: "Keep the old tables until 2026-10.", replaces: 2 })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log)))
    const logged = await all(log)
    const notes = notesOf(logged)
    expect(notes.map((n) => [n.payload.text, n.payload.pinId])).toEqual([
      ["Never touch the production database.", undefined],
      ["Keep the old tables.", 1],
      ["Keep the old tables until 2026-10.", 2],
    ])
    expect(notes[2]?.payload.supersedes).toEqual([notes[1]?.id])
    const said = ["p1", "p2", "p3", "p4", "p5"].map((id) => {
      const r = resultOf(logged, id)
      return [textOf(r), r.payload.isError]
    })
    expect(said).toEqual([
      ["Pinned, id 1.", false],
      ["Already pinned, id 1. Nothing changed.", false],
      ["Replaced. The new note has id 2; id 1 is no longer valid.", false],
      ["Nothing changed: none of the notes you pinned has id 12.", true],
      ["Already pinned, id 2. Nothing changed.", false],
    ])
  })

  it("钉 → 换 → 撤 → 再钉同文：编号 1、2、3，用过的不复用；失效的编号再换再撤都报已失效，不写任何东西", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "X" })] },
      { drafts: [doPin("p2", { text: "Y", replaces: 1 })] },
      { drafts: [doPin("p3", { remove: 2 })] },
      // 撤掉的那条仍在眼前、但已失效，不能回"已经钉着"
      { drafts: [doPin("p4", { text: "Y" })] },
      { drafts: [doPin("p5", { text: "Z", replaces: 1 })] },
      { drafts: [doPin("p6", { remove: 2 })] },
      { drafts: [doPin("p7", { remove: 9 })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets: [pins()] })))
    const logged = await all(log)
    const notes = notesOf(logged)
    expect(notes.map((n) => [n.payload.text, n.payload.pinId])).toEqual([
      ["X", 1],
      ["Y", 2],
      ["Y", 3],
    ])
    expect(textOf(resultOf(logged, "p3"))).toBe("Removed. Id 2 is no longer valid.")
    expect(resultOf(logged, "p3").payload.isError).toBe(false)
    // 撤掉没有新笔记可写，记录在回执上，与回执是同一条事件
    expect(resultOf(logged, "p3").payload.supersedes).toEqual([notes[1]?.id])
    expect(textOf(resultOf(logged, "p4"))).toBe("Pinned, id 3.")
    expect(notes[2]?.payload.supersedes).toBeUndefined()
    for (const [id, text] of [
      ["p5", "Nothing changed: id 1 is no longer valid."],
      ["p6", "Nothing changed: id 2 is no longer valid."],
      ["p7", "Nothing changed: none of the notes you pinned has id 9."],
    ] as const) {
      expect(textOf(resultOf(logged, id))).toBe(text)
      expect(resultOf(logged, id).payload.isError).toBe(true)
      expect(resultOf(logged, id).payload.supersedes).toBeUndefined()
    }
    expect([...supersededIds(logged)].sort()).toEqual([notes[0]?.id, notes[1]?.id].sort())
  })

  it("宿主钉的没有编号：拿它在日志里的 seq 去换或撤，都是没有这个编号", async () => {
    const log = new InMemoryEventLog()
    // tools_bound(1) user(2) host-pin(3)
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "x", replaces: 3 }), doPin("p2", { remove: 3 })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log)))
    const logged = await all(log)
    expect(notesOf(logged).map((n) => [n.seq, n.actor])).toEqual([[3, "system"]])
    for (const id of ["p1", "p2"])
      expect(textOf(resultOf(logged, id))).toBe("Nothing changed: none of the notes you pinned has id 3.")
  })

  it("旧日志：没有编号的旧笔记以 seq 为编号，能换能撤，新号比它大", async () => {
    const log = new InMemoryEventLog()
    const old = (seq: number, text: string) =>
      createCoreEvent(registry, {
        type: "core.system_note",
        actor: "model",
        sessionId: SESSION,
        seq,
        at: seq,
        id: `old${seq}`,
        payload: { kind: "pin", text, meta: { pin: { source: "model" } } },
        provenance: { source: "pins" },
      })
    await log.append([old(1, "old a"), old(2, "old b")])
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "new a", replaces: 1 })] },
      { drafts: [doPin("p2", { remove: 2 })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets: [pins()] })))
    const logged = await all(log)
    expect(textOf(resultOf(logged, "p1"))).toBe("Replaced. The new note has id 3; id 1 is no longer valid.")
    expect(textOf(resultOf(logged, "p2"))).toBe("Removed. Id 2 is no longer valid.")
    expect([...supersededIds(logged)].sort()).toEqual(["old1", "old2"])
  })

  it("fork：分支里编号不变，两边各自往下数、各自撤换互不影响", async () => {
    const log = new InMemoryEventLog()
    const sockets = [pins()]
    const seed = new ScriptedLowering([{ drafts: [doPin("p1", { text: "A" })] }, { drafts: [say("好")] }])
    await drain(runLoop(config(seed, log, { sockets })))
    const atSeq = (await all(log)).at(-1)?.seq ?? 0
    const { toSessionId } = await forkSession(log, { fromSessionId: SESSION, atSeq })
    const run = async (sessionId: string, args: Record<string, unknown>[]) => {
      const lowering = new ScriptedLowering([
        { drafts: args.map((a, i) => doPin(`${sessionId}-${i}`, a)) },
        { drafts: [say("好")] },
      ])
      await drain(runLoop(config(lowering, log, { sessionId, sockets, input: "继续" })))
      const events: CoreEvent[] = []
      for await (const e of log.read(sessionId)) events.push(e as CoreEvent)
      return args.map((_, i) => textOf(resultOf(events, `${sessionId}-${i}`)))
    }
    expect(await run(toSessionId, [{ remove: 1 }, { text: "branch" }])).toEqual([
      "Removed. Id 1 is no longer valid.",
      "Pinned, id 2.",
    ])
    expect(await run(SESSION, [{ text: "main", replaces: 1 }])).toEqual([
      "Replaced. The new note has id 2; id 1 is no longer valid.",
    ])
  })

  it("入参写错：落 isError、不写笔记；抄原文的旧式 replaces 也在这里挡下", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p0", { text: "Keep the old tables." })] },
      {
        drafts: [
          doPin("p1", { text: "x", replaces: "Keep the old tables." }),
          doPin("p2", { remove: "Keep the old tables." }),
          doPin("p3", { remove: 1, text: "x" }),
          doPin("p4", { remove: 1, replaces: 1 }),
          doPin("p5", { replaces: 1 }),
          doPin("p6", {}),
        ],
      },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets: [pins()] })))
    const logged = await all(log)
    expect(notesOf(logged)).toHaveLength(1)
    expect(supersededIds(logged).size).toBe(0)
    const says = (id: string) => {
      expect(resultOf(logged, id).payload.isError).toBe(true)
      return textOf(resultOf(logged, id))
    }
    expect(says("p1")).toContain("`replaces` must be the id of a note you pinned, a number.")
    expect(says("p2")).toContain("`remove` must be the id of a note you pinned, a number.")
    expect(says("p3")).toContain("Give `remove` alone.")
    expect(says("p4")).toContain("Give `remove` alone.")
    expect(says("p5")).toContain("Give `text`, or `remove` alone.")
    expect(says("p6")).toContain("Give `text`, or `remove` alone.")
  })

  it("入参校验：空文字、超长文字以 isError 告知模型，不 emit 任何 pin", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "   " })] },
      { drafts: [doPin("p2", { text: "x".repeat(601) })] },
      // 声明 500、容差两成：545 字符（Sonnet 实测的典型超出）放行，601 才拒
      { drafts: [doPin("p3", { text: "y".repeat(545) })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log)))
    const logged = await all(log)
    expect(notesOf(logged).map((n) => pinMetaOf(n)?.source)).toEqual(["host", "model"])
    expect(resultOf(logged, "p1").payload.isError).toBe(true)
    // 逐字：不带循环给校验错误加的 "Invalid arguments:" 前缀
    expect(textOf(resultOf(logged, "p2"))).toBe(
      "Not pinned: the text is 601 characters and the limit is 500. An agreement usually fits in a sentence or two; long content does not suit a pin.",
    )
    expect(resultOf(logged, "p2").payload.isError).toBe(true)
    expect(resultOf(logged, "p3").payload.isError).toBe(false)
    expect(() => pins({ overshootTolerance: 1 })).toThrow(RangeError)
    // 上限在下笔前就看得到（E3c）：text 参数的说明与 maxLength 都带着，随 maxTextLength 变
    const spec = lowering.requests[0]?.tools?.find((t) => t.name === "pin")
    expect(spec?.inputSchema).toEqual(pinInputSchema(500))
    const l2 = new ScriptedLowering([{ drafts: [say("好")] }])
    await drain(runLoop(config(l2, new InMemoryEventLog(), { sockets: [pins({ maxTextLength: 200 })] })))
    const spec2 = l2.requests[0]?.tools?.find((t) => t.name === "pin")
    expect(spec2?.inputSchema).toMatchObject({
      properties: {
        text: { maxLength: 200, description: expect.stringContaining("at most 200 characters") },
      },
    })
  })
})

describe("pins：同批写下的 pin 对后续调用可见（BUG-261212-6）", () => {
  it("同批两次替换 v1（→ v2、→ v3）：第二次报已失效、不写；整理后只剩 v2", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "limit v1" })] },
      {
        drafts: [
          doPin("p2", { text: "limit v2", replaces: 1 }),
          doPin("p3", { text: "limit v3", replaces: 1 }),
        ],
      },
      { drafts: [callTool("k1", "compact", { summary: "Working on limits." })] },
      { drafts: [say("继续")] },
    ])
    const sockets = [pins({ pins: ["Never touch the production database."] }), compact()]
    await drain(runLoop(config(lowering, log, { sockets })))
    const logged = await all(log)
    const r3 = resultOf(logged, "p3")
    expect(r3.payload.isError).toBe(true)
    expect(textOf(r3)).toBe("Nothing changed: id 1 is no longer valid.")
    const modelNotes = notesOf(logged).filter((n) => n.actor === "model")
    expect(modelNotes.map((n) => n.payload.text)).toEqual(["limit v1", "limit v2"])
    const c = logged.find((e): e is Compaction => e.type === "core.compaction") as Compaction
    expect(c.payload.pinsKept).toContain(modelNotes[1]?.id)
    expect(c.payload.pinsKept).not.toContain(modelNotes[0]?.id)
    expect(notesOf(lowering.requests[3]?.events ?? []).map((n) => n.payload.text)).toEqual([
      "Never touch the production database.",
      "limit v2",
    ])
  })

  it("同批：再钉同文判重；替换同批刚钉的那条正常取代它", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          doPin("p1", { text: "A" }),
          doPin("p2", { text: "A" }),
          doPin("p3", { text: "B", replaces: 1 }),
          doPin("p4", { text: "C", replaces: 2 }),
        ],
      },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log)))
    const logged = await all(log)
    expect(textOf(resultOf(logged, "p2"))).toBe("Already pinned, id 1. Nothing changed.")
    expect(textOf(resultOf(logged, "p3"))).toBe("Replaced. The new note has id 2; id 1 is no longer valid.")
    expect(textOf(resultOf(logged, "p4"))).toBe("Replaced. The new note has id 3; id 2 is no longer valid.")
    const modelNotes = notesOf(logged).filter((n) => n.actor === "model")
    expect(modelNotes.map((n) => n.payload.text)).toEqual(["A", "B", "C"])
    expect(modelNotes[1]?.payload.supersedes).toEqual([modelNotes[0]?.id])
    expect(modelNotes[2]?.payload.supersedes).toEqual([modelNotes[1]?.id])
  })

  it("同批钉两条编号不同；先撤再换同一条报已失效；先撤再整理，pinsKept 不含它、下一轮也看不到", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "A" }), doPin("p2", { text: "B" })] },
      {
        drafts: [
          doPin("p3", { remove: 1 }),
          doPin("p4", { text: "A2", replaces: 1 }),
          callTool("k1", "compact", { summary: "S" }),
        ],
      },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets: [pins(), compact()] })))
    const logged = await all(log)
    const [a, b, ...rest] = notesOf(logged)
    expect([a?.payload.pinId, b?.payload.pinId, rest.length]).toEqual([1, 2, 0])
    expect(textOf(resultOf(logged, "p4"))).toBe("Nothing changed: id 1 is no longer valid.")
    const c = logged.find((e): e is Compaction => e.type === "core.compaction") as Compaction
    expect(c.payload.pinsKept).toContain(b?.id)
    expect(c.payload.pinsKept).not.toContain(a?.id)
    expect(notesOf(lowering.requests[2]?.events ?? []).map((n) => n.payload.text)).toEqual(["B"])
  })
})

describe("pins × compact：幸存契约端到端", () => {
  it("整理后 pinsKept 记下宿主 pin 与模型现行 pin，不记被取代的；下一轮视图：摘要 → 幸存者 → 本轮", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "Keep the old tables." })] },
      {
        drafts: [doPin("p2", { text: "Keep the old tables until 2026-10.", replaces: 1 })],
      },
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [callTool("k1", "compact", { summary: "Migrating to pg; computed 1+2=3." })] },
      { drafts: [say("继续")] },
    ])
    const sockets = [pins({ pins: ["Never touch the production database."] }), compact()]
    await drain(runLoop(config(lowering, log, { sockets })))
    const logged = await all(log)
    const notes = notesOf(logged)
    const c = logged.find((e): e is Compaction => e.type === "core.compaction") as Compaction
    // 幸存：最近一条用户消息（logged[1]，logged[0] 是 tools_bound）、宿主 pin、模型的现行 pin；
    // 被取代的第一条模型 pin 不在
    expect(c.payload.pinsKept).toEqual([logged[1]?.id, notes[0]?.id, notes[2]?.id])
    expect(c.payload.pinsKept).not.toContain(notes[1]?.id)

    const view = lowering.requests[4]?.events ?? []
    expect(types(view)).toEqual([
      "compaction",
      "user_message",
      "system_note",
      "system_note",
      "tool_call",
      "tool_result",
    ])
    expect(notesOf(view).map((n) => n.payload.text)).toEqual([
      "Never touch the production database.",
      "Keep the old tables until 2026-10.",
    ])
    // 整理后宿主 pin 仍可见且同文，pins 模块不重复注入
    expect(notes).toHaveLength(3)
  })

  it("撤掉的笔记：整理前调用里仍看得到，整理后不在；已折过一次、靠幸存留着的，撤掉后下一次请求就不在", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "A" }), doPin("p2", { text: "B" }), doPin("p3", { text: "C" })] },
      { drafts: [doPin("r1", { remove: 1 })] },
      { drafts: [callTool("k1", "compact", { summary: "S" })] },
      { drafts: [doPin("r2", { remove: 2 })] },
      // 再整理一次：旧 pinsKept 里的 B 也不带过去
      { drafts: [callTool("k2", "compact", { summary: "S2" })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets: [pins(), compact()] })))
    const logged = await all(log)
    const seen = lowering.requests.map((r) => notesOf(r.events).map((n) => n.payload.text))
    // 前三次请求里 pin 的调用还在眼前，笔记不另外贴；整理折走调用之后才贴出来
    expect(seen).toEqual([[], [], [], ["B", "C"], ["C"], ["C"]])
    const written = lowering.requests.map((r) =>
      r.events.flatMap((e) =>
        e.type === "core.tool_call"
          ? (((e as CoreEventOf<"core.tool_call">).payload.args as { text?: string }).text ?? [])
          : [],
      ),
    )
    expect(written.slice(1, 4)).toEqual([["A", "B", "C"], ["A", "B", "C"], []])
    const [a, b, c] = notesOf(logged)
    const kept = logged
      .filter((e): e is Compaction => e.type === "core.compaction")
      .map((e) => e.payload.pinsKept)
    expect(kept[0]).toEqual(expect.arrayContaining([b?.id, c?.id]))
    expect(kept[0]).not.toContain(a?.id)
    expect(kept[1]).toContain(c?.id)
    expect(kept[1]).not.toContain(b?.id)
  })

  it("失效的笔记被整理折走之后：编号仍不复用，再换再撤报已失效而不是没有这个编号；同文再钉是新的一条", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [doPin("p1", { text: "A" }), doPin("p2", { text: "B" })] },
      { drafts: [doPin("r1", { remove: 2 })] },
      { drafts: [callTool("k1", "compact", { summary: "S" })] },
      {
        drafts: [
          doPin("p3", { text: "C", replaces: 2 }),
          doPin("r2", { remove: 2 }),
          doPin("p4", { text: "B" }),
          doPin("p5", { text: "A" }),
        ],
      },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets: [pins(), compact()] })))
    const logged = await all(log)
    // 决策那一刻，2 号已不在眼前
    expect(notesOf(lowering.requests[3]?.events ?? []).map((n) => n.payload.pinId)).toEqual([1])
    expect(["p3", "r2", "p4", "p5"].map((id) => textOf(resultOf(logged, id)))).toEqual([
      "Nothing changed: id 2 is no longer valid.",
      "Nothing changed: id 2 is no longer valid.",
      "Pinned, id 3.",
      "Already pinned, id 1. Nothing changed.",
    ])
  })

  it("折叠后重注入的兜底：一条没列出 pin 的 compaction（如宿主自己追加的）把宿主 pin 折掉后，下一轮重新追加并取代旧的", async () => {
    const log = new InMemoryEventLog()
    const sockets = [pins({ pins: ["Never touch the production database."] })]
    await drain(runLoop(config(new ScriptedLowering([{ drafts: [say("ok")] }]), log, { sockets })))
    const before = await all(log) // user(1) pin(2) model_text(3) budget_usage(4)
    const old = notesOf(before)[0] as Note
    await log.append([
      createCoreEvent(registry, {
        type: "core.compaction",
        actor: "host",
        sessionId: SESSION,
        seq: before.length + 1,
        at: 1,
        id: "host-compaction",
        payload: { coversSeq: [1, before.length], summary: "S", decidedBy: "model", pinsKept: [] },
      }),
    ])

    // 缺省 autoKeepPinNotes=true 时 kind=pin 本来就穿越折叠（契约本身）；关掉它才走到模块的兜底路径
    const lowering = new ScriptedLowering([{ drafts: [say("继续")] }])
    await drain(
      runLoop(
        config(lowering, log, {
          sockets,
          input: "继续",
          projection: { strategies: defaultProjectionChain({ fold: { autoKeepPinNotes: false } }) },
        }),
      ),
    )
    const notes = notesOf(await all(log))
    expect(notes).toHaveLength(2)
    expect(notes[1]?.payload.text).toBe(old.payload.text)
    expect(notes[1]?.payload.supersedes).toEqual([old.id])
    // 视图：摘要 → 新用户消息 → 末尾重新注入的 pin（只追加，不改前缀）
    const view = lowering.requests[0]?.events ?? []
    expect(types(view)).toEqual(["compaction", "user_message", "system_note"])
    expect(view.at(-1)?.id).toBe(notes[1]?.id)
  })
})

describe("pins：给模型看的文字逐字锁定（真模型对照跑的就是这一版，改字要重跑 spikes/pins-guidance）", () => {
  it("规则", () => {
    expect(PIN_RULES).toBe(
      [
        "## Pinned notes",
        'The notes you pin with the `pin` tool are this conversation\'s small blackboard: however many times the context is compacted, what is on it stays in front of you word for word, marked kind="pin".',
        "",
        'Each note should make sense on its own. Say the user answered "Friday then": pinning only those words would just puzzle the you that comes after a compaction, while "The quote goes to the client by Friday, set by the user" is clear whenever you see it.',
        "",
        "Every note you pin carries an id, and you can update or remove the note by that id. A note that no longer holds, if it is not removed in time, will mislead a later you just the same. Notes without an id were pinned by the host; they cannot be replaced or removed.",
        "",
        "Lists and progress do not suit a pin, unless you are willing to keep updating them.",
      ].join("\n"),
    )
  })

  it("工具说明与参数", () => {
    expect(PIN_TOOL_DESCRIPTION).toBe(
      "Pin a note that stays in front of you word for word after the context is compacted. It suits information from this conversation that you need to keep in mind throughout or use again and again, such as a limit the user set, an approach you agreed on, or a particular identifier. Also use it to replace or remove a note you pinned.",
    )
    // 键的顺序也进请求体，按 JSON 文本比
    expect(JSON.stringify(pinInputSchema(500))).toBe(
      '{"type":"object","properties":{"text":{"type":"string","maxLength":500,"description":"The note: one or two sentences that make sense on their own, at most 500 characters."},"replaces":{"type":"integer","description":"Id of the note to replace. Give it together with `text`."},"remove":{"type":"integer","description":"Id of the note to remove. Give it alone."}},"additionalProperties":false}',
    )
  })
})

describe("pins：构造与纯函数", () => {
  it("构造期校验：名字重复、静态文字为空、既无 pin 也无工具、maxTextLength 非法", () => {
    expect(() => pins({ pins: ["a", { name: "a", text: "b" }] })).toThrow(RangeError)
    expect(() => pins({ pins: [{ name: "x", text: " " }] })).toThrow(RangeError)
    expect(() => pins({ pins: [{ name: " ", text: "t" }] })).toThrow(RangeError)
    expect(() => pins({ tool: false })).toThrow(RangeError)
    expect(() => pins({ maxTextLength: 0 })).toThrow(RangeError)
  })

  it("tool:false 只留宿主 pin，不带工具与规则；rules 可替换或关闭", async () => {
    const hostOnly = pins({ pins: ["p"], tool: false })
    expect(hostOnly.tools).toBeUndefined()
    expect(hostOnly.systemPrompt).toBeUndefined()
    expect((await contributionsOf(pins())).systemPrompt).toBe(PIN_RULES)
    expect((await contributionsOf(pins({ rules: "自家规则" }))).systemPrompt).toBe("自家规则")
    expect((await contributionsOf(pins({ rules: false }))).systemPrompt).toBeUndefined()
  })

  it("parsePinArgs：null 与空白当没给，编号也收纯数字的字符串；其余拒绝", () => {
    expect(parsePinArgs({ text: "  a  " })).toEqual({ text: "a" })
    expect(parsePinArgs({ text: "a", replaces: 3 })).toEqual({ text: "a", replaces: 3 })
    expect(parsePinArgs({ text: "a", replaces: " 3 " })).toEqual({ text: "a", replaces: 3 })
    expect(parsePinArgs({ text: "a", replaces: null, remove: "" })).toEqual({ text: "a" })
    expect(parsePinArgs({ remove: "2", text: " ", replaces: null })).toEqual({ remove: 2 })
    expect(() => parsePinArgs("a")).toThrow(RangeError)
    for (const none of [{}, { text: "" }, { text: null }, { text: 5 }, { replaces: 1 }])
      expect(() => parsePinArgs(none)).toThrow(/^Give `text`, or `remove` alone\.$/)
    for (const both of [
      { remove: 1, text: "a" },
      { remove: 1, replaces: 2 },
    ])
      expect(() => parsePinArgs(both)).toThrow(/^Give `remove` alone\.$/)
    for (const bad of ["the old note", "1.5", 1.5, true, [1], Number.NaN]) {
      expect(() => parsePinArgs({ text: "a", replaces: bad })).toThrow(
        /^`replaces` must be the id of a note you pinned, a number\.$/,
      )
      expect(() => parsePinArgs({ remove: bad })).toThrow(
        /^`remove` must be the id of a note you pinned, a number\.$/,
      )
    }
  })

  it("lastHostPin 从后往前找；meta 形状不对的说明不算", () => {
    let seq = 0
    const note = (text: string, meta?: Record<string, unknown>): Event =>
      createCoreEvent(registry, {
        type: "core.system_note",
        actor: "system",
        sessionId: SESSION,
        seq: ++seq,
        at: seq,
        id: `e${seq}`,
        payload: meta ? { kind: "pin", text, meta } : { kind: "pin", text },
      })
    const h1 = note("a", { pin: { source: "host", spec: "s" } })
    const h2 = note("b", { pin: { source: "host", spec: "s" } })
    const m1 = note("c", { pin: { source: "model" } })
    const bad = note("c", { pin: { source: "elsewhere" } })
    const bare = note("c")
    expect(lastHostPin([h1, h2, m1], "s")?.id).toBe(h2.id)
    expect(lastHostPin([h1, h2, m1], "other")).toBeUndefined()
    expect(pinMetaOf(bad as Note)).toBeUndefined()
    expect(pinMetaOf(bare as Note)).toBeUndefined()
  })

  it("beforeModel 永不返回补丁；抽取函数拿到的是 TurnContext", () => {
    const emitted: EventDraft[] = []
    const seen: TurnContext[] = []
    const socket = pins({
      pins: [
        {
          name: "x",
          extract: (ctx) => {
            seen.push(ctx)
            return undefined
          },
        },
      ],
      tool: false,
    })
    const ctx = {
      session: { id: SESSION, turn: 1 },
      events: [],
      timeline: [],
      log: new InMemoryEventLog(),
      batch: { calls: [], results: [], held: [], resumed: false, events: [] },
      tools: [],
      model: MODEL,
      capabilities: {
        api: "scripted",
        midConversationSystem: true,
        thinkingReplay: true,
        parallelTools: true,
        taskBudget: false,
        deferredTools: false,
        images: true,
        contextWindow: 1000,
        maxOutputTokens: 100,
      },
      budget: {
        contextLimit: 1000,
        targetTokens: 850,
        autoTruncates: true,
        used: 0,
        contextTokens: 0,
        tokensSpent: 0,
        turns: 0,
        toolCalls: 0,
        wallMs: 0,
      },
      emit: (d: EventDraft) => emitted.push(d),
    } as TurnContext
    expect(socket.beforeModel?.(ctx)).toBeUndefined()
    expect(seen).toEqual([ctx])
    expect(emitted).toHaveLength(0)
  })
})

describe("pins：常驻快照按段刷新", () => {
  /** 按调用次序返回 values 里的值（用完停在最后一个），记下调用次数；可选异步 */
  function source(values: readonly string[], opts: { async?: boolean } = {}) {
    const state = { calls: 0 }
    const snapshot = (_ctx: TurnContext) => {
      const v = values[Math.min(state.calls, values.length - 1)]
      state.calls++
      return opts.async ? Promise.resolve(v) : v
    }
    return { state, snapshot }
  }
  const snapshotsOf = (events: readonly Event[]) =>
    notesOf(events).filter((n) => pinMetaOf(n)?.snapshot === true)
  const compactNow = (id: string) => callTool(id, "compact", { summary: "Did step one." })

  it("返回 { text, meta }：meta 并进说明、pin 键以本库为准；只有 meta 变了不算变，不追加", async () => {
    const log = new InMemoryEventLog()
    let n = 0
    const snapshot = () => ({ text: " index ", meta: { mark: ++n, pin: "forged" } })
    const sockets = [pins({ pins: [{ name: "memory", snapshot }], tool: false }), compact()]
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "compact", { summary: "S", keep_recent_turns: 0 })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets })))
    const snaps = snapshotsOf(await all(log))
    expect(snaps.map((s) => s.payload)).toEqual([
      {
        kind: "pin",
        text: "index",
        meta: { mark: 1, pin: { source: "host", spec: "memory", snapshot: true } },
      },
    ])
  })

  it("开场取一份并标 snapshot；段内（同 run 多轮、跨 run 未整理）数据变了也不再取", async () => {
    const { state, snapshot } = source(["index v1", "index v2"])
    const sockets = [pins({ pins: [{ name: "memory", snapshot }], tool: false })]
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [say("好")] },
      { drafts: [say("又好")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets })))
    await drain(runLoop(config(lowering, log, { sockets, input: "继续" })))
    expect(state.calls).toBe(1)
    const snaps = snapshotsOf(await all(log))
    expect(snaps.map((n) => n.payload.text)).toEqual(["index v1"])
    expect(snaps[0]?.payload.meta).toEqual({ pin: { source: "host", spec: "memory", snapshot: true } })
    expect(snaps[0]?.actor).toBe("system")
  })

  it("整理后数据变了：下一轮追加新快照并取代旧的；本轮请求里只有新的一份、排在末尾，下一轮视图前缀与本轮一致", async () => {
    const { state, snapshot } = source(["index v1", "index v2"], { async: true })
    const sockets = [pins({ pins: [{ name: "memory", snapshot }], tool: false }), compact()]
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [compactNow("k1")] },
      { drafts: [callTool("c2", "add", { a: 3, b: 4 })] },
      { drafts: [say("完")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets })))
    expect(state.calls).toBe(2) // 开场一次、整理后一次；整理后模型动过就不再取
    const snaps = snapshotsOf(await all(log))
    expect(snaps.map((n) => n.payload.text)).toEqual(["index v1", "index v2"])
    expect(snaps[1]?.payload.supersedes).toEqual([snaps[0]?.id])

    const refreshed = lowering.requests[2]?.events ?? []
    expect(snapshotsOf(refreshed).map((n) => n.id)).toEqual([snaps[1]?.id])
    expect(refreshed.at(-1)?.id).toBe(snaps[1]?.id)
    const next = lowering.requests[3]?.events ?? []
    expect(next.slice(0, refreshed.length).map((e) => e.id)).toEqual(refreshed.map((e) => e.id))
  })

  it("整理后数据没变：取一次、不追加，旧快照穿越折叠排在摘要之后", async () => {
    const { state, snapshot } = source(["index v1"])
    const sockets = [pins({ pins: [{ name: "memory", snapshot }], tool: false }), compact()]
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [compactNow("k1")] },
      { drafts: [callTool("c2", "add", { a: 3, b: 4 })] },
      { drafts: [say("完")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets })))
    expect(state.calls).toBe(2)
    const snaps = snapshotsOf(await all(log))
    expect(snaps).toHaveLength(1)
    const view = lowering.requests[2]?.events ?? []
    expect(types(view).slice(0, 3)).toEqual(["compaction", "user_message", "system_note"])
    expect(view[2]?.id).toBe(snaps[0]?.id)
  })

  it("刷新后模型调用失败、下一个 run 续上：本段已取过，不再取、不重复追加", async () => {
    const { state, snapshot } = source(["index v1", "index v2", "index v3"])
    const sockets = [pins({ pins: [{ name: "memory", snapshot }], tool: false }), compact()]
    const log = new InMemoryEventLog()
    await drain(
      runLoop(
        config(
          new ScriptedLowering([
            { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
            { drafts: [compactNow("k1")] },
            { drafts: [], throws: new Error("400 bad request") },
          ]),
          log,
          { sockets },
        ),
      ),
    )
    expect(state.calls).toBe(2)
    await drain(
      runLoop(config(new ScriptedLowering([{ drafts: [say("好")] }]), log, { sockets, input: "继续" })),
    )
    expect(state.calls).toBe(2)
    expect(snapshotsOf(await all(log)).map((n) => n.payload.text)).toEqual(["index v1", "index v2"])
  })

  it("阈值兜底在本轮投影里新造 compaction：同一轮即是段起点，刷新的快照进本轮请求", async () => {
    let n = 0
    const sockets = [pins({ pins: [{ name: "memory", snapshot: () => `index v${++n}` }], tool: false })]
    const log = new InMemoryEventLog()
    const filler = Array.from({ length: 6 }, (_, i) => ({
      drafts: [say(`步骤 ${i}`), callTool(`c${i}`, "add", { a: i, b: 1 })],
    }))
    const lowering = new ScriptedLowering([...filler, { drafts: [say("完")] }], {
      capabilities: { contextWindow: 1000 },
    })
    await drain(
      runLoop(config(lowering, log, { sockets, projection: { estimate: () => 100 }, maxTurns: 10 })),
    )
    const logged = await all(log)
    const thresholds = logged.filter((e): e is Compaction => e.type === "core.compaction")
    expect(thresholds.length).toBeGreaterThan(0)
    expect(thresholds.every((c) => c.payload.decidedBy === "threshold")).toBe(true)
    expect(n).toBe(1 + thresholds.length)
    for (const c of thresholds) {
      const req = lowering.requests.find(
        (r) => r.events.some((e) => e.id === c.id) && r.events[0]?.id === c.id,
      )
      const snaps = snapshotsOf(req?.events ?? [])
      expect(snaps.at(-1)?.payload.text).not.toBe("index v1")
    }
  })

  it("keepRecentTurns 也覆盖旧快照：快照总追加在某个模型轮开始之前，留下的轮从模型轮开头算，旧的必被覆盖，本轮仍只有一份", async () => {
    const { snapshot } = source(["index v1", "index v2"])
    const sockets = [pins({ pins: [{ name: "memory", snapshot }], tool: false }), compact()]
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [callTool("k1", "compact", { summary: "S", keepRecentTurns: 1 })] },
      { drafts: [say("完")] },
    ])
    await drain(runLoop(config(lowering, log, { sockets })))
    const view = lowering.requests[2]?.events ?? []
    expect(snapshotsOf(view).map((n) => n.payload.text)).toEqual(["index v2"])
    expect(types(view)).toContain("tool_call") // 留下的那一轮确实还在视图里
  })

  it("返回空不追加、本 run 内不逐轮重取（段中途出现的数据不被注入），下一个 run 起点再取；抛错让 run 以错误结束", async () => {
    const { state, snapshot } = source(["  ", "index v1"])
    const sockets = [pins({ pins: [{ name: "memory", snapshot }], tool: false })]
    const log = new InMemoryEventLog()
    const first = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [callTool("c2", "add", { a: 3, b: 4 })] },
      { drafts: [say("好")] },
    ])
    await drain(runLoop(config(first, log, { sockets })))
    // 三个模型轮只在开场取了一次；数据在段中途变成非空（第二次调用才会拿到 v1），本 run 里看不到
    expect(state.calls).toBe(1)
    expect(snapshotsOf(await all(log))).toEqual([])
    for (const req of first.requests) expect(snapshotsOf(req.events)).toEqual([])

    // 下一个 run 起点：会话里从没有过这份快照 → 补取一次，之后同 run 不再取
    const second = new ScriptedLowering([
      { drafts: [callTool("c3", "add", { a: 5, b: 6 })] },
      { drafts: [say("又好")] },
    ])
    await drain(runLoop(config(second, log, { sockets, input: "继续" })))
    expect(state.calls).toBe(2)
    expect(snapshotsOf(await all(log)).map((n) => n.payload.text)).toEqual(["index v1"])
    expect(snapshotsOf(second.requests[0]?.events ?? []).map((n) => n.payload.text)).toEqual(["index v1"])

    const failing = [
      pins({
        pins: [
          {
            name: "memory",
            snapshot: () => {
              throw new Error("store down")
            },
          },
        ],
        tool: false,
      }),
    ]
    // core 把 beforeModel 抛错收口成 run_ended(error)（OPT-261125-1）：原因在模型不可见的 core.error 里
    const { result: failed } = await drain(
      runLoop(
        config(new ScriptedLowering([{ drafts: [say("x")] }]), new InMemoryEventLog(), {
          sockets: failing,
        }),
      ),
    )
    expect(failed.status).toBe("error")
    if (failed.status === "error") {
      expect(failed.error.payload.detail).toMatchObject({ phase: "beforeModel" })
      expect(failed.error.payload.message).toContain("store down")
    }
  })

  it("trust：缺省 system（不写字段之外的形状不变）；untrusted 落在事件上；信任级变了即使文字相同，下一个段起点也换一份", async () => {
    const log = new InMemoryEventLog()
    const asSystem = [pins({ pins: [{ name: "memory", snapshot: () => "index v1" }], tool: false })]
    await drain(runLoop(config(new ScriptedLowering([{ drafts: [say("好")] }]), log, { sockets: asSystem })))
    const first = snapshotsOf(await all(log))
    expect(first.map((n) => n.trust)).toEqual(["system"])

    const asUntrusted = [
      pins({ pins: [{ name: "memory", snapshot: () => "index v1", trust: "untrusted" }], tool: false }),
      compact(),
    ]
    const lowering = new ScriptedLowering([{ drafts: [compactNow("k1")] }, { drafts: [say("完")] }])
    await drain(runLoop(config(lowering, log, { sockets: asUntrusted, input: "继续" })))
    const snaps = snapshotsOf(await all(log))
    expect(snaps.map((n) => [n.payload.text, n.trust])).toEqual([
      ["index v1", "system"],
      ["index v1", "untrusted"],
    ])
    expect(snaps[1]?.payload.supersedes).toEqual([snaps[0]?.id])
    expect(snapshotsOf(lowering.requests[1]?.events ?? []).map((n) => n.trust)).toEqual(["untrusted"])
    expect(() =>
      pins({ pins: [{ name: "x", snapshot: () => "a", trust: "principal" as never }], tool: false }),
    ).toThrow(/trust of spec "x"/)
  })

  it("构造期：snapshot 非函数、与 extract 同给 → 拒绝；只有静态 / 抽取式时 beforeModel 仍同步", () => {
    expect(() => pins({ pins: [{ name: "x", snapshot: "nope" as never }] })).toThrow(/snapshot/)
    expect(() => pins({ pins: [{ name: "x", extract: () => "a", snapshot: () => "b" } as never] })).toThrow(
      /either extract or snapshot/,
    )
  })
})
