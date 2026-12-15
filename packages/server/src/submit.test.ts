/**
 * handler 进程内投递（`handler.submit`，2026-12-07 方案）的验证矩阵：假模型 + 闸门，不花钱。
 *
 * 分组与方案第十节"单测（server handler）"一行逐项对应：校验、空闲会话、幂等、在跑、停止、并发、其它。
 * 会话状态类的格（done / error / handoff / 预算暂停 / 停止暂停）直接往日志里写标记事件造出来——判定只看时间线。
 */
import {
  type CoreEvent,
  type CoreEventOf,
  createCoreRegistry,
  createEvent,
  defineTool,
  type Event,
  type EventDraft,
  InMemoryBlobStore,
  InMemoryEventLog,
  InMemoryRunLease,
  lastRunMarker,
  type Principal,
  type RunResult,
  runStatusOf,
  SchemaError,
  type Socket,
  type Tool,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createAgentHandler, IN_PROCESS_REQUEST_URL } from "./handler.js"
import { leasedRunRegistry } from "./leased-runs.js"
import { Mailbox, USER_DELIVERY_SOURCE } from "./mailbox.js"
import { type ActiveRun, InMemoryRunRegistry, RunConflictError, type RunRegistry } from "./runs.js"
import { type Frame, gate, getRequest, openReader, parseFrames, postRequest } from "./test-utils.js"
import type { AgentDefinition, EventObserverInput, HandlerOptions, SubmitOutcome } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SRC = "app:job"
/** 宿主注册表：多一种 ext.note（模型看不见、不构成叫醒理由） */
const REGISTRY = createCoreRegistry([{ type: "ext.note", version: 1 }])

/** 宿主的后台任务结果草稿：actor host、untrusted、身份 app:job + ref */
const job = (ref: string, text = `job ${ref}`): EventDraft => ({
  type: "core.user_message",
  actor: "host",
  trust: "untrusted",
  provenance: { source: SRC, ref },
  payload: { content: [{ type: "text", text }] },
})
const extNote = (ref: string): EventDraft => ({
  type: "ext.note",
  actor: "host",
  provenance: { source: SRC, ref },
  payload: { ref },
})

/** 每轮一句回答 */
const ANSWER = (_input: unknown, turn: number): ScriptedTurn => ({ drafts: [say(`回答 ${turn}`)] })

type Script = ConstructorParameters<typeof ScriptedLowering>[0]

function setup(
  script: Script = ANSWER,
  tools: Tool[] = [],
  options: HandlerOptions = {},
  extra: { log?: InMemoryEventLog; agent?: Partial<AgentDefinition> } = {},
) {
  const log = extra.log ?? new InMemoryEventLog()
  const lowering = new ScriptedLowering(script)
  const agent: AgentDefinition = { log, lowering, model: MODEL, tools, registry: REGISTRY, ...extra.agent }
  const runs = options.runs ?? new InMemoryRunRegistry()
  const warns: string[] = []
  const handler = createAgentHandler(agent, {
    heartbeatMs: 0,
    warn: (m) => warns.push(m),
    ...options,
    runs,
  })
  return { log, lowering, agent, handler, runs, warns }
}

async function logged(log: InMemoryEventLog, sessionId = "s1"): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(sessionId)) out.push(e as CoreEvent)
  return out
}

const types = (events: readonly Event[]) => events.map((e) => e.type.replace("core.", ""))
const refsOf = (events: readonly Event[]) =>
  events.filter((e) => e.provenance?.source === SRC).map((e) => e.provenance?.ref)
const textOf = (e: Event): string | undefined => {
  if (e.type !== "core.user_message") return undefined
  const first = (e as CoreEventOf<"core.user_message">).payload.content[0]
  return first?.type === "text" ? first.text : undefined
}
const requestTexts = (lowering: ScriptedLowering, i: number) =>
  (lowering.requests[i]?.events ?? []).map(textOf).filter((t) => t !== undefined)
const isEvent = (type: string) => (f: Frame) => (f.data as { type?: string } | undefined)?.type === type
const resultOf = (frames: Frame[]) => frames.find((f) => f.event === "result")?.data as RunResult | undefined
const statusOf = async (log: InMemoryEventLog, sessionId = "s1") =>
  runStatusOf({ held: false, lastMarker: lastRunMarker(await logged(log, sessionId)), registry: REGISTRY })
const flush = () => new Promise((r) => setImmediate(r))

/** 往日志末尾追加事件（模拟会话状态）；actor system */
async function seed(log: InMemoryEventLog, sessionId: string, ...specs: [string, unknown][]) {
  const last = (await log.tail(sessionId, 1))[0]?.seq ?? 0
  await log.append(
    specs.map(([type, payload], i) =>
      createEvent(REGISTRY, {
        type,
        actor: type === "core.user_message" ? "user" : type === "core.model_text" ? "model" : "system",
        payload,
        sessionId,
        seq: last + 1 + i,
        at: 1000 + last + i,
        id: `seed-${sessionId}-${last + 1 + i}`,
      }),
    ),
  )
}
const BOUND: [string, unknown] = ["core.tools_bound", { toolNames: [], configHash: "h", marksEnd: true }]
const USER: [string, unknown] = ["core.user_message", { content: [{ type: "text", text: "你好" }] }]
const TEXT: [string, unknown] = ["core.model_text", { text: "好" }]
/** 一个已回答的 run，以给定结局收尾 */
const finished = (end: [string, unknown]) => [BOUND, USER, TEXT, end] as [string, unknown][]
const DONE: [string, unknown] = ["core.run_ended", { status: "done" }]
const ERROR: [string, unknown] = ["core.run_ended", { status: "error", category: "provider" }]
const HANDOFF: [string, unknown] = ["core.run_ended", { status: "handoff", toSessionId: "s2" }]
const BUDGET: [string, unknown] = ["core.run_paused", { reason: "budget", awaiting: [] }]
const STOPPED: [string, unknown] = ["core.run_paused", { reason: "host", awaiting: [], stopped: true }]

/** 一个可从外面放行的工具（risk low，不写 tool_started） */
function waitTool(name = "wait") {
  const g = gate()
  let entered!: () => void
  const reached = new Promise<void>((r) => {
    entered = r
  })
  const tool = defineTool<Record<string, never>>({
    name,
    description: "等闸门",
    risk: "low",
    inputSchema: { type: "object" },
    execute: async () => {
      entered()
      await g.wait()
      return "放行"
    },
  })
  return { g, tool, reached }
}

/** 第 1 轮调 wait、之后每轮回答 */
const WAIT_THEN_ANSWER: Script = (_input, turn) =>
  turn === 0 ? { drafts: [callTool("c1", "wait", {})] } : { drafts: [say(`回答 ${turn}`)] }

afterEach(() => {
  vi.restoreAllMocks()
})

describe("submit 校验：一条不写、不碰登记表", () => {
  const rejects = async (
    input: unknown,
    message: string | RegExp,
    extra: Parameters<typeof setup>[3] = {},
  ) => {
    const { handler, log, runs } = setup(ANSWER, [], {}, extra)
    await expect(handler.submit(input as never)).rejects.toThrow(message)
    expect(runs.get("s1")).toBeUndefined()
    expect(await logged(log)).toEqual([])
  }

  it("说明的 kind 是旧类别名 budget：入口不收（只留在旧日志里照读）", async () => {
    await rejects(
      {
        sessionId: "s1",
        drafts: [{ type: "core.system_note", actor: "host", payload: { kind: "budget", text: "x" } }],
      },
      "payload.kind must be perception, pin, request or host, got budget",
    )
  })

  it("1 sessionId 不合规（含传数字）", async () => {
    await rejects(
      { sessionId: "a b", drafts: [job("1")] },
      'submit sessionId must be a non-empty printable ASCII string with no spaces, got "a b"',
    )
    await rejects(
      { sessionId: 42, drafts: [job("1")] },
      "submit sessionId must be a non-empty printable ASCII string with no spaces, got number",
    )
  })

  it("2 drafts 不是数组", async () => {
    await rejects(
      { sessionId: "s1", drafts: job("1") },
      "submit drafts must be an array of event drafts, got object",
    )
  })

  it("3 wake 不在三值内", async () => {
    await rejects(
      { sessionId: "s1", drafts: [job("1")], wake: "sometimes" },
      'submit wake must be auto, always or never, got "sometimes"',
    )
  })

  it("4 JSON 往返：BigInt、循环引用抛 RangeError", async () => {
    await rejects(
      {
        sessionId: "s1",
        drafts: [{ ...job("1"), payload: { content: [{ type: "text", text: "x" }], n: 1n } }],
      },
      /^submit drafts must be JSON-serializable, got a value that cannot be serialized \(/,
    )
    const cyclic: Record<string, unknown> = { ...job("1") }
    cyclic.self = cyclic
    await rejects({ sessionId: "s1", drafts: [cyclic] }, /^submit drafts must be JSON-serializable/)
  })

  it("4 JSON 往返：作为属性值的函数被去掉、Date 变字符串；宿主事后改原对象不影响已入箱的", async () => {
    const { handler, log } = setup()
    const at = new Date(0)
    const original = {
      ...job("1"),
      payload: { content: [{ type: "text", text: "x" }], when: at, hook: () => 1 },
    }
    const outcome = await handler.submit({ sessionId: "s1", drafts: [original] })
    expect(outcome.status).toBe("started")
    ;(original.payload.content[0] as { text: string }).text = "改过"
    if (outcome.status === "started") await outcome.done
    const user = (await logged(log)).find((e) => e.type === "core.user_message")
    expect(user?.payload).toEqual({ content: [{ type: "text", text: "x" }], when: at.toISOString() })
  })

  it("5 白名单（checkPulledDrafts，label submit）：tool_result、未登记 ext.*、壳字段不合规", async () => {
    await rejects(
      {
        sessionId: "s1",
        drafts: [
          {
            type: "core.tool_result",
            actor: "tool",
            provenance: { source: SRC, ref: "1" },
            payload: { toolCallId: "c", name: "n", content: [] },
          },
        ],
      },
      "submit draft rejects event type core.tool_result: only core.user_message, core.system_note or ext.* are accepted",
    )
    await rejects(
      {
        sessionId: "s1",
        drafts: [{ type: "ext.ghost", actor: "host", provenance: { source: SRC, ref: "1" }, payload: {} }],
      },
      "submit draft type ext.ghost is not registered",
    )
    await rejects(
      { sessionId: "s1", drafts: [{ ...job("1"), trust: "trusted" }] },
      "input draft field trust must be principal|system|model|untrusted, got trusted",
    )
  })

  it("6 每条须带非空 source 与 ref", async () => {
    await rejects(
      { sessionId: "s1", drafts: [{ ...job("1"), provenance: undefined }] },
      "submit drafts[0] must carry provenance with non-empty source and ref, got source undefined and ref undefined",
    )
    await rejects(
      { sessionId: "s1", drafts: [job("1"), { ...job("2"), provenance: { source: SRC, ref: "" } }] },
      `submit drafts[1] must carry provenance with non-empty source and ref, got source "${SRC}" and ref ""`,
    )
  })

  it("7 不能用保留来源 reins.delivery", async () => {
    await rejects(
      { sessionId: "s1", drafts: [{ ...job("1"), provenance: { source: USER_DELIVERY_SOURCE, ref: "d1" } }] },
      "submit drafts[0] must not use the reserved source reins.delivery",
    )
  })

  it("6～8 按规则编号先后报：草稿 0 用保留来源、草稿 1 缺 provenance → 报第 6 条（drafts[1]）", async () => {
    await rejects(
      {
        sessionId: "s1",
        drafts: [
          { ...job("1"), provenance: { source: USER_DELIVERY_SOURCE, ref: "d1" } },
          { ...job("2"), provenance: undefined },
        ],
      },
      "submit drafts[1] must carry provenance with non-empty source and ref, got source undefined and ref undefined",
    )
  })

  it("8 本次内身份不能重复", async () => {
    await rejects(
      { sessionId: "s1", drafts: [job("1"), job("1", "另一份")] },
      `submit drafts carry duplicate provenance {"source":"${SRC}","ref":"1"}`,
    )
  })

  it("9 图片引用越权（草稿数组里的 image 引用，锁住不能经 inputParts）", async () => {
    const blobs = new InMemoryBlobStore()
    await blobs.put(new Uint8Array([1, 2, 3]), { mime: "image/png", sessionId: "other" })
    const draft = {
      ...job("1"),
      payload: { content: [{ type: "image", mime: "image/png", blobId: "nope" }] },
    }
    const { handler, log, runs } = setup(ANSWER, [], {}, { agent: { blobs } })
    await expect(handler.submit({ sessionId: "s1", drafts: [draft] })).rejects.toThrow(RangeError)
    expect(runs.get("s1")).toBeUndefined()
    expect(await logged(log)).toEqual([])
  })

  it("9 图片引用检查：BlobStore 抛错 / 读日志普通错误 → busy(unavailable) 且 warn；SchemaError → reject", async () => {
    const draft = { ...job("1"), payload: { content: [{ type: "image", mime: "image/png", blobId: "b1" }] } }
    // BlobStore 抛错：会话里得先引用过这个 blob，checkImageRefs 才会去读存储
    const throwing = new InMemoryBlobStore()
    throwing.stat = async () => {
      throw new Error("blob down")
    }
    throwing.get = async () => {
      throw new Error("blob down")
    }
    const a = setup(ANSWER, [], {}, { agent: { blobs: throwing } })
    await seed(a.log, "s1", [
      "core.user_message",
      { content: [{ type: "image", mime: "image/png", blobId: "b1" }] },
    ])
    expect(await a.handler.submit({ sessionId: "s1", drafts: [draft] })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "unavailable",
    })
    expect(a.warns.some((w) => w.includes("Checking image references of submitted drafts failed"))).toBe(true)

    class DownLog extends InMemoryEventLog {
      // biome-ignore lint/correctness/useYield: 直接抛错的读
      override async *read(): AsyncIterable<Event> {
        throw new Error("db down")
      }
    }
    const b = setup(ANSWER, [], {}, { log: new DownLog() })
    expect(await b.handler.submit({ sessionId: "s1", drafts: [draft] })).toMatchObject({
      status: "busy",
      reason: "unavailable",
    })
    expect(b.warns.some((w) => w.includes("db down"))).toBe(true)

    const c = setup()
    await c.log.append([
      {
        id: "x",
        sessionId: "s1",
        seq: 1,
        at: 0,
        type: "ext.unknown",
        schemaVersion: 1,
        actor: "host",
        trust: "system",
        payload: {},
      },
    ])
    await expect(c.handler.submit({ sessionId: "s1", drafts: [draft] })).rejects.toBeInstanceOf(SchemaError)
  })
})

describe("submit 空闲会话", () => {
  it("done + 草稿 auto → started：写在第一次模型请求前、壳字段原样、written true、onEvent 收到 origin submit（占位请求）", async () => {
    const seen: EventObserverInput[] = []
    const { handler, log, lowering } = setup(ANSWER, [], { onEvent: (_e, input) => void seen.push(input) })
    await seed(log, "s1", ...finished(DONE))
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1", "报告好了")] })
    expect(outcome.status).toBe("started")
    if (outcome.status !== "started") return
    expect(await outcome.written).toBe(true)
    await outcome.done
    const tl = await logged(log)
    const user = tl.find((e) => e.provenance?.source === SRC)
    expect(user).toMatchObject({ actor: "host", trust: "untrusted", provenance: { source: SRC, ref: "1" } })
    expect(requestTexts(lowering, 0)).toContain("报告好了")
    expect(tl.at(-1)?.payload).toEqual({ status: "done" })
    expect(seen.length).toBeGreaterThan(0)
    for (const input of seen) {
      expect(input.origin).toBe("submit")
      expect(input.request.url).toBe(IN_PROCESS_REQUEST_URL)
      expect(input.request.method).toBe("POST")
      expect(input.principal).toBeUndefined()
    }
  })

  it("onEvent 收到宿主给的 request 与 principal", async () => {
    const seen: EventObserverInput[] = []
    const { handler } = setup(ANSWER, [], { onEvent: (_e, input) => void seen.push(input) })
    const request = new Request("https://host.example/cron", { headers: { "x-trace": "t1" } })
    const owner: Principal = { id: "alice" }
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")], request, principal: owner })
    if (outcome.status === "started") await outcome.done
    expect(seen[0]?.request.headers.get("x-trace")).toBe("t1")
    expect(seen[0]?.principal).toEqual(owner)
    expect(seen[0]?.origin).toBe("submit")
  })

  it("GET 挂上 submit 起的实时流收到 result；停止请求能停", async () => {
    const w = waitTool()
    const { handler, log } = setup(WAIT_THEN_ANSWER, [w.tool])
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(outcome.status).toBe("started")
    await w.reached
    const reader = await openReader(handler(getRequest({ sessionId: "s1" })))
    await reader.until((f) => f.event === "start")
    const stop = await handler(postRequest({ sessionId: "s1", stop: true }))
    expect(await stop.json()).toEqual({ status: "stopping", sessionId: "s1" })
    w.g.open()
    const frames = await reader.rest()
    expect(resultOf(frames)).toMatchObject({ status: "paused", reason: "host" })
    expect(await statusOf(log)).toMatchObject({ state: "paused", stopped: true })
  })

  it("只带 ext.* 的草稿 auto 对 done 会话 → recorded、不调模型", async () => {
    const { handler, log, lowering } = setup()
    await seed(log, "s1", ...finished(DONE))
    expect(await handler.submit({ sessionId: "s1", drafts: [extNote("n1")] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    expect(lowering.requests).toHaveLength(0)
    expect((await logged(log)).at(-1)?.type).toBe("ext.note")
  })

  it("最后标记是带 marksEnd 的 tools_bound（模拟刚复制的分支）+ 空草稿 → started、没有 user_message；跑完再交空草稿 → recorded", async () => {
    const { handler, log, lowering } = setup()
    await seed(log, "s1", USER, TEXT, BOUND)
    const first = await handler.submit({ sessionId: "s1", drafts: [] })
    expect(first.status).toBe("started")
    if (first.status !== "started") return
    expect(await first.written).toBe(true)
    await first.done
    expect(lowering.requests).toHaveLength(1)
    const before = await logged(log)
    expect(before.filter((e) => e.type === "core.user_message")).toHaveLength(1)
    expect(await handler.submit({ sessionId: "s1", drafts: [] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    const after = await logged(log)
    expect(after).toHaveLength(before.length)
    expect(lowering.requests).toHaveLength(1)
  })

  it("空会话 + 空草稿 → recorded、一条不写", async () => {
    const { handler, log } = setup()
    expect(await handler.submit({ sessionId: "s1", drafts: [] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    expect(await logged(log)).toEqual([])
  })

  it("名额一段 core run 都没跑就结束：挂上的 GET 收到 end 而不是 error", async () => {
    const readGate = gate()
    let reached!: () => void
    const atRead = new Promise<void>((r) => {
      reached = r
    })
    class GatedLog extends InMemoryEventLog {
      hold = false
      override read(sessionId: string, opts?: Parameters<InMemoryEventLog["read"]>[1]): AsyncIterable<Event> {
        if (!this.hold) return super.read(sessionId, opts)
        this.hold = false
        const inner = super.read(sessionId, opts)
        reached()
        return (async function* () {
          await readGate.wait()
          yield* inner
        })()
      }
    }
    const log = new GatedLog()
    const { handler } = setup(ANSWER, [], {}, { log })
    await seed(log, "s1", ...finished(DONE))
    log.hold = true
    const submitting = handler.submit({ sessionId: "s1", drafts: [] })
    await atRead
    const reader = await openReader(handler(getRequest({ sessionId: "s1" })))
    const start = await reader.until((f) => f.event === "start")
    expect(start.at(-1)?.data).toMatchObject({ live: true })
    readGate.open()
    const frames = await reader.rest()
    expect(frames.some((f) => f.event === "error")).toBe(false)
    expect(frames.at(-1)).toMatchObject({ event: "end", data: { sessionId: "s1", lastSeq: 4 } })
    expect(await submitting).toEqual({ status: "recorded", sessionId: "s1" })
  })

  it("paused(stopped) + auto → recorded：草稿在 run_paused 之后、状态仍是停止；随后 HTTP 发消息，模型请求里两条都在", async () => {
    const { handler, log, lowering } = setup()
    await seed(log, "s1", ...finished(STOPPED))
    expect(await handler.submit({ sessionId: "s1", drafts: [job("1", "后台结果")] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    const tl = await logged(log)
    expect(types(tl).slice(-2)).toEqual(["run_paused", "user_message"])
    expect(await statusOf(log)).toMatchObject({ state: "paused", stopped: true })
    expect(lowering.requests).toHaveLength(0)
    await (await handler(postRequest({ sessionId: "s1", input: "继续" }))).text()
    expect(requestTexts(lowering, 0)).toEqual(["你好", "后台结果", "继续"])
  })

  it("paused(stopped) + always 新草稿 → started", async () => {
    const { handler, log } = setup()
    await seed(log, "s1", ...finished(STOPPED))
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "always" })
    expect(outcome.status).toBe("started")
    if (outcome.status === "started") await outcome.done
    expect(await statusOf(log)).toMatchObject({ state: "done" })
  })

  it("等审批 + always → recorded；GET 补发的 end 仍带 state，带它 resume + decisions 经 HTTP 成功，模型看得到那条消息", async () => {
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: () => "已上线",
    })
    const { handler, log, lowering } = setup(
      [{ drafts: [callTool("c1", "deploy", {})] }, { drafts: [say("上线完成")] }],
      [deploy],
      {},
      { agent: { secret: "k" } },
    )
    const paused = resultOf(
      parseFrames(await (await handler(postRequest({ sessionId: "s1", input: "上线" }))).text()),
    )
    expect(paused?.status).toBe("paused")
    expect(await handler.submit({ sessionId: "s1", drafts: [job("1", "分支回复")], wake: "always" })).toEqual(
      {
        status: "recorded",
        sessionId: "s1",
      },
    )
    expect(lowering.requests).toHaveLength(1)
    const end = parseFrames(await (await handler(getRequest({ sessionId: "s1" }))).text()).find(
      (f) => f.event === "end",
    )?.data as { state?: unknown; lastSeq: number }
    expect(end.state).toEqual(paused?.status === "paused" ? paused.state : undefined)
    const resumed = parseFrames(
      await (
        await handler(
          postRequest({
            sessionId: "s1",
            resume: end.state,
            decisions: [{ toolCallId: "c1", approved: true, by: "u" }],
          }),
        )
      ).text(),
    )
    expect(resultOf(resumed)?.status).toBe("done")
    expect(requestTexts(lowering, 1)).toContain("分支回复")
    expect(refsOf(await logged(log))).toEqual(["1"])
  })

  it("预算暂停：auto → recorded，always → started", async () => {
    const { handler, log } = setup()
    await seed(log, "s1", ...finished(BUDGET))
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    // recorded 在落盘认领时就返回，此刻名额可能还没让出（再交会 queued）；等它让出
    await flush()
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("2")], wake: "always" })
    expect(outcome.status).toBe("started")
    if (outcome.status === "started") await outcome.done
  })

  it("handoff：auto → recorded，always → started", async () => {
    const { handler, log } = setup()
    await seed(log, "s1", ...finished(HANDOFF))
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    // recorded 在落盘认领时就返回，此刻名额可能还没让出（再交会 queued）；等它让出
    await flush()
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("2")], wake: "always" })
    expect(outcome.status).toBe("started")
    if (outcome.status === "started") await outcome.done
  })

  it("error + auto → started；done + never → recorded", async () => {
    const a = setup()
    await seed(a.log, "s1", ...finished(ERROR))
    const outcome = await a.handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(outcome.status).toBe("started")
    if (outcome.status === "started") await outcome.done
    const b = setup()
    await seed(b.log, "s1", ...finished(DONE))
    expect((await b.handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "never" })).status).toBe(
      "recorded",
    )
    expect(b.lowering.requests).toHaveLength(0)
  })

  it("首次判定读日志失败 → busy(unavailable) 且 warn", async () => {
    class DownLog extends InMemoryEventLog {
      // biome-ignore lint/correctness/useYield: 直接抛错的读
      override async *read(): AsyncIterable<Event> {
        throw new Error("db down")
      }
    }
    const { handler, warns, runs } = setup(ANSWER, [], {}, { log: new DownLog() })
    expect(await handler.submit({ sessionId: "s1", drafts: [job("1")] })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "unavailable",
    })
    expect(warns.some((w) => w.includes("Reading the timeline to settle submitted drafts failed"))).toBe(true)
    await flush()
    expect(runs.get("s1")).toBeUndefined()
  })
})

describe("submit 幂等（身份即 provenance，按目标会话查重）", () => {
  it("同一草稿先 started、跑完后再交 → recorded，日志一条", async () => {
    const { handler, log, lowering } = setup()
    const first = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    if (first.status === "started") await first.done
    expect(await handler.submit({ sessionId: "s1", drafts: [job("1")] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    expect(refsOf(await logged(log))).toEqual(["1"])
    expect(lowering.requests).toHaveLength(1)
  })

  it("会话里另有一条 never 落盘的未回应消息时，重交早已回应过的草稿（auto）→ recorded、不起 run", async () => {
    const { handler, log, lowering } = setup()
    const first = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    if (first.status === "started") await first.done
    expect((await handler.submit({ sessionId: "s1", drafts: [job("2")], wake: "never" })).status).toBe(
      "recorded",
    )
    await flush()
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    expect(lowering.requests).toHaveLength(1)
    expect(refsOf(await logged(log))).toEqual(["1", "2"])
  })

  it("always 写入后用户停止、原样再交 always → recorded、不起 run（已写入的再交不推翻停止）", async () => {
    const w = waitTool()
    const { handler, log, lowering } = setup(WAIT_THEN_ANSWER, [w.tool])
    const first = await handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "always" })
    expect(first.status).toBe("started")
    await w.reached
    await (await handler(postRequest({ sessionId: "s1", stop: true }))).json()
    w.g.open()
    if (first.status === "started") await first.done
    expect(await statusOf(log)).toMatchObject({ state: "paused", stopped: true })
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "always" })).status).toBe(
      "recorded",
    )
    expect(lowering.requests).toHaveLength(1)
    expect(refsOf(await logged(log))).toEqual(["1"])
  })

  it("落盘过的草稿再交 auto → recorded、一条不写", async () => {
    const { handler, log } = setup()
    await seed(log, "s1", ...finished(STOPPED))
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    await flush()
    const before = (await logged(log)).length
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    expect(await logged(log)).toHaveLength(before)
  })

  it("落盘失败（log.append 抛错）→ busy(unavailable) 且 warn", async () => {
    class FailingLog extends InMemoryEventLog {
      override async append(events: readonly Event[]) {
        if (events.some((e) => e.provenance?.source === SRC)) throw new Error("disk full")
        return super.append(events)
      }
    }
    const log = new FailingLog()
    const { handler, warns } = setup(ANSWER, [], {}, { log })
    await seed(log, "s1", ...finished(STOPPED))
    expect(await handler.submit({ sessionId: "s1", drafts: [job("1")] })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "unavailable",
    })
    expect(warns.some((w) => w.includes("Writing submitted drafts failed") && w.includes("disk full"))).toBe(
      true,
    )
  })
})

/** 卡住某条 model_text 的写入（mid-run-input 的 SlowText 手法）：此刻 run 已过最后一次拉取 */
function slowTextLog(text: string) {
  const appendGate = gate()
  let reached!: () => void
  const atAppend = new Promise<void>((r) => {
    reached = r
  })
  class SlowText extends InMemoryEventLog {
    override async append(events: readonly Event[]) {
      if (events.some((e) => e.type === "core.model_text" && (e.payload as { text: string }).text === text)) {
        reached()
        await appendGate.wait()
      }
      return super.append(events)
    }
  }
  return { log: new SlowText(), atAppend, open: appendGate.open }
}

describe("submit 在跑（本进程已有名额）", () => {
  it("HTTP 起的 run + submit → queued：下一次模型请求前写入、written true、onEvent 收到 origin http", async () => {
    const w = waitTool()
    const origins = new Set<string>()
    const { handler, log, lowering } = setup(WAIT_THEN_ANSWER, [w.tool], {
      onEvent: (_e, input) => void origins.add(input.origin),
    })
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await starter.until(isEvent("core.tool_call"))
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1", "后台结果")] })
    expect(outcome.status).toBe("queued")
    w.g.open()
    expect(resultOf(await starter.rest())?.status).toBe("done")
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    expect(requestTexts(lowering, 1)).toEqual(["查一下", "后台结果"])
    expect(requestTexts(lowering, 0)).toEqual(["查一下"])
    expect([...origins]).toEqual(["http"])
    expect(refsOf(await logged(log))).toEqual(["1"])
  })

  it("同键交两次进同一信箱只写一次、两个 written 都 true；交一条时间线里已有的 → 不重写、written true", async () => {
    const w = waitTool()
    const { handler, log } = setup(WAIT_THEN_ANSWER, [w.tool])
    await seed(log, "s1", ...finished(DONE), ["core.user_message", job("old").payload])
    // seed 的 user_message 不带 provenance；补一条带身份的
    await log.append([createEvent(REGISTRY, { ...job("old"), sessionId: "s1", seq: 6, at: 2000, id: "old" })])
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await starter.until(isEvent("core.tool_call"))
    const a = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    const b = await handler.submit({ sessionId: "s1", drafts: [job("1", "另一份内容")] })
    const c = await handler.submit({ sessionId: "s1", drafts: [job("old")] })
    w.g.open()
    await starter.rest()
    for (const o of [a, b, c]) {
      expect(o.status).toBe("queued")
      if (o.status === "queued") expect(await o.written).toBe(true)
    }
    const tl = await logged(log)
    expect(refsOf(tl)).toEqual(["old", "1"])
    // 同身份不同内容：先入箱的那份生效
    expect(tl.filter((e) => e.provenance?.ref === "1").map(textOf)).toEqual(["job 1"])
  })

  it("最后一次拉取之后到达、run 正常结束（auto）→ 同一名额续一段：发起流恰好一个 result 帧且是第二段的，租约 acquire / release 各一次", async () => {
    const slow = slowTextLog("回答 1")
    let acquires = 0
    let releases = 0
    class CountingLease extends InMemoryRunLease {
      override async acquire(sessionId: string, owner: string, ttlMs: number) {
        acquires++
        return super.acquire(sessionId, owner, ttlMs)
      }
      override async release(sessionId: string, owner: string) {
        releases++
        return super.release(sessionId, owner)
      }
    }
    const w = waitTool()
    w.g.open()
    const finishSpy = vi.spyOn((await import("./runs.js")).ActiveRun.prototype, "onFinish")
    const { handler, lowering } = setup(
      WAIT_THEN_ANSWER,
      [w.tool],
      { runs: leasedRunRegistry(new CountingLease()) },
      { log: slow.log },
    )
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await slow.atAppend
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1", "后台结果")] })
    expect(outcome.status).toBe("queued")
    slow.open()
    const frames = await starter.rest()
    const results = frames.filter((f) => f.event === "result")
    expect(results).toHaveLength(1)
    const events = frames.filter((f) => f.event === undefined).map((f) => f.data as Event)
    expect(types(events).filter((t) => t === "tools_bound")).toHaveLength(2)
    const secondBound = events.filter((e) => e.type === "core.tools_bound")[1]
    const userIdx = events.findIndex((e) => e.provenance?.source === SRC)
    expect(userIdx).toBeGreaterThan(events.indexOf(secondBound as Event))
    expect((results[0]?.data as RunResult | undefined)?.lastSeq).toBe(events.at(-1)?.seq)
    expect(requestTexts(lowering, 2)).toContain("后台结果")
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    await flush()
    expect(acquires).toBe(1)
    expect(releases).toBe(1)
    // 每个名额只登记一次收尾钩子链：租约登记表、进程内登记表、信箱各一个
    expect(finishSpy.mock.calls.length).toBe(3)
  })

  it("HTTP 第一段没有模型输出就 done（Socket 在补跑后直接收尾）、期间入箱 auto → 照样续一段", async () => {
    const execGate = gate()
    let executing!: () => void
    const atExec = new Promise<void>((r) => {
      executing = r
    })
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: async () => {
        executing()
        await execGate.wait()
        return "已上线"
      },
    })
    let ending = false
    const endAfterReplay: Socket = {
      name: "end-after-replay",
      onTurnEnd: () => (ending ? "stop" : undefined),
    }
    const { handler, log, lowering } = setup(
      (_i, turn) =>
        turn === 0 ? { drafts: [callTool("c1", "deploy", {})] } : { drafts: [say(`回答 ${turn}`)] },
      [deploy],
      {},
      { agent: { sockets: [endAfterReplay], secret: "k" } },
    )
    const paused = resultOf(
      parseFrames(await (await handler(postRequest({ sessionId: "s1", input: "上线" }))).text()),
    )
    if (paused?.status !== "paused") throw new Error("expected paused")
    ending = true
    const starter = await openReader(
      handler(
        postRequest({
          sessionId: "s1",
          resume: paused.state,
          decisions: [{ toolCallId: "c1", approved: true, by: "u" }],
        }),
      ),
    )
    await atExec
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1", "后台结果")] })
    expect(outcome.status).toBe("queued")
    execGate.open()
    const frames = await starter.rest()
    expect(resultOf(frames)?.status).toBe("done")
    const tl = await logged(log)
    expect(tl.filter((e) => e.type === "core.tools_bound")).toHaveLength(3)
    expect(lowering.requests).toHaveLength(2)
    expect(requestTexts(lowering, 1)).toContain("后台结果")
  })

  it("同样时机（卡住最后一条 model_text）但期间用户停止：HTTP 那段照常 done，不续跑，顺序 done → 落盘 → run_paused(stopped)，written true", async () => {
    const slow = slowTextLog("回答 1")
    const w = waitTool()
    w.g.open()
    const { handler, lowering } = setup(WAIT_THEN_ANSWER, [w.tool], {}, { log: slow.log })
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await slow.atAppend
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(outcome.status).toBe("queued")
    await (await handler(postRequest({ sessionId: "s1", stop: true }))).json()
    slow.open()
    await starter.rest()
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    const tl = await logged(slow.log)
    expect(types(tl).slice(-4)).toEqual(["budget_usage", "run_ended", "user_message", "run_paused"])
    expect(tl.at(-3)?.payload).toEqual({ status: "done" })
    expect(tl.at(-1)?.payload).toMatchObject({ stopped: true })
    expect(lowering.requests).toHaveLength(2)
  })

  it("run 暂停在审批 → 草稿落盘；随后 GET 补发的 end 帧带 state", async () => {
    const w = waitTool()
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: () => "已上线",
    })
    const { handler, log, lowering } = setup(
      [{ drafts: [callTool("c1", "wait", {}), callTool("c2", "deploy", {})] }],
      [w.tool, deploy],
      {},
      { agent: { secret: "k" } },
    )
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "上线" })))
    await w.reached
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    w.g.open()
    const result = resultOf(await starter.rest())
    expect(result?.status).toBe("paused")
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    expect(types(await logged(log)).slice(-2)).toEqual(["run_paused", "user_message"])
    expect(lowering.requests).toHaveLength(1)
    const end = parseFrames(await (await handler(getRequest({ sessionId: "s1" }))).text()).find(
      (f) => f.event === "end",
    )?.data as { state?: unknown }
    expect(end.state).toEqual(result?.status === "paused" ? result.state : "x")
  })

  it("剩下的是 never → 落盘、不续跑；HTTP 与 submit 都剩下、run 正常结束 → 续跑一段两条都写入", async () => {
    const a = slowTextLog("回答 1")
    const w = waitTool()
    w.g.open()
    const one = setup(WAIT_THEN_ANSWER, [w.tool], {}, { log: a.log })
    const s1 = await openReader(one.handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await a.atAppend
    expect((await one.handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "never" })).status).toBe(
      "queued",
    )
    a.open()
    await s1.rest()
    expect(types(await logged(a.log)).slice(-2)).toEqual(["run_ended", "user_message"])
    expect(one.lowering.requests).toHaveLength(2)

    const b = slowTextLog("回答 1")
    const two = setup(WAIT_THEN_ANSWER, [w.tool], { midRunInput: true }, { log: b.log })
    const s2 = await openReader(two.handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await b.atAppend
    expect(
      (await two.handler(postRequest({ sessionId: "s1", input: "只看 A", deliveryId: "d1" }))).status,
    ).toBe(202)
    expect((await two.handler.submit({ sessionId: "s1", drafts: [job("1", "后台结果")] })).status).toBe(
      "queued",
    )
    b.open()
    await s2.rest()
    expect(requestTexts(two.lowering, 2)).toEqual(["查一下", "只看 A", "后台结果"])
  })

  it("只剩 HTTP 投递：与现在相同（不写、不续跑）", async () => {
    const slow = slowTextLog("回答 1")
    const w = waitTool()
    w.g.open()
    const { handler, lowering, log } = setup(
      WAIT_THEN_ANSWER,
      [w.tool],
      { midRunInput: true },
      { log: slow.log },
    )
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await slow.atAppend
    expect((await handler(postRequest({ sessionId: "s1", input: "只看 A", deliveryId: "d1" }))).status).toBe(
      202,
    )
    slow.open()
    await starter.rest()
    expect(lowering.requests).toHaveLength(2)
    expect((await logged(log)).some((e) => e.provenance?.ref === "d1")).toBe(false)
  })

  it("续跑段 runLoop 抛错 → error 帧、warn 一条、written false", async () => {
    const slow = slowTextLog("回答 1")
    let bounds = 0
    const origAppend = slow.log.append.bind(slow.log)
    slow.log.append = async (events: readonly Event[]) => {
      if (events.some((e) => e.type === "core.tools_bound") && ++bounds === 2) {
        throw Object.assign(new Error("seq conflict"), { code: "seq_conflict" })
      }
      return origAppend(events)
    }
    const w = waitTool()
    w.g.open()
    const { handler, warns } = setup(WAIT_THEN_ANSWER, [w.tool], {}, { log: slow.log })
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await slow.atAppend
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    slow.open()
    const frames = await starter.rest()
    expect(frames.at(-1)).toMatchObject({ event: "error", data: { code: "seq_conflict" } })
    if (outcome.status === "queued") expect(await outcome.written).toBe(false)
    expect(warns.filter((w) => w.includes("threw; if it had started writing"))).toHaveLength(1)
  })
})

describe("submit 在跑：断线、中止中的名额、停止收尾名额、注册表不一致", () => {
  it("onDisconnect abort：发起流收到第二段的 tools_bound 后断开 → 续跑段照跑完", async () => {
    const slow = slowTextLog("回答 1")
    const second = waitTool("wait2")
    const w = waitTool()
    w.g.open()
    const script: Script = (_i, turn) =>
      turn === 0
        ? { drafts: [callTool("c1", "wait", {})] }
        : turn === 2
          ? { drafts: [callTool("c2", "wait2", {})] }
          : { drafts: [say(`回答 ${turn}`)] }
    const { handler, log, runs } = setup(
      script,
      [w.tool, second.tool],
      { onDisconnect: "abort" },
      { log: slow.log },
    )
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    const run = runs.get("s1") as ActiveRun
    await slow.atAppend
    await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    slow.open()
    await starter.until(isEvent("core.tools_bound"))
    await starter.until(isEvent("core.tools_bound"))
    await starter.cancel()
    expect(run.controller.signal.aborted).toBe(false)
    second.g.open()
    await run.done
    const tl = await logged(log)
    expect(tl.filter((e) => e.type === "core.run_ended").map((e) => e.payload)).toEqual([
      { status: "done" },
      { status: "done" },
    ])
  })

  it("onDisconnect abort：第一段 runLoop 已返回、钩子还在跑时断开 → 名额不中止", async () => {
    const hookGate = gate()
    let inHook!: () => void
    const atHook = new Promise<void>((r) => {
      inHook = r
    })
    const { handler, runs, log } = setup(ANSWER, [], {
      onDisconnect: "abort",
      onEvent: async (e) => {
        if (e.type === "core.run_ended") {
          inHook()
          await hookGate.wait()
        }
      },
    })
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    const run = runs.get("s1") as ActiveRun
    await atHook
    // 钩子里交一条：名额判定在钩子跑完之后
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(outcome.status).toBe("queued")
    await flush()
    await starter.cancel()
    expect(run.controller.signal.aborted).toBe(false)
    hookGate.open()
    await run.done
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    expect((await logged(log)).filter((e) => e.type === "core.run_ended")).toHaveLength(2)
  })

  it("onDisconnect abort：第一段里断开 → 名额中止、submit 草稿不落盘、written false", async () => {
    const w = waitTool()
    const { handler, runs, log } = setup(WAIT_THEN_ANSWER, [w.tool], { onDisconnect: "abort" })
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await starter.until(isEvent("core.tool_call"))
    const run = runs.get("s1") as ActiveRun
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    await starter.cancel()
    expect(run.controller.signal.aborted).toBe(true)
    w.g.open()
    await run.done
    if (outcome.status === "queued") expect(await outcome.written).toBe(false)
    expect(refsOf(await logged(log))).toEqual([])
  })

  it("名额正因断线 / 丢租约中止时 submit → queued、立即返回、written 随后 false；只叫醒的同样 false", async () => {
    const w = waitTool()
    const { handler, runs, warns } = setup(WAIT_THEN_ANSWER, [w.tool])
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await starter.until(isEvent("core.tool_call"))
    const run = runs.get("s1") as ActiveRun
    // 丢租约：登记表 abort()（不带 RunStop）；工具还卡在闸门上
    run.controller.abort()
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    const wakeOnly = await handler.submit({ sessionId: "s1", drafts: [] })
    expect(outcome.status).toBe("queued")
    expect(wakeOnly.status).toBe("queued")
    w.g.open()
    await starter.rest()
    if (outcome.status === "queued") expect(await outcome.written).toBe(false)
    if (wakeOnly.status === "queued") expect(await wakeOnly.written).toBe(false)
    expect(warns.some((m) => m.includes("was aborted with submitted drafts still queued"))).toBe(true)
  })

  it("停止收尾名额里交 → queued、收尾后落盘", async () => {
    const appendGate = gate()
    let reached!: () => void
    const atAppend = new Promise<void>((r) => {
      reached = r
    })
    let holdNext = false
    class SlowResult extends InMemoryEventLog {
      override async append(events: readonly Event[]) {
        if (holdNext && events.some((e) => e.type === "core.tool_result")) {
          holdNext = false
          reached()
          await appendGate.wait()
        }
        return super.append(events)
      }
    }
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: () => "已上线",
    })
    const log = new SlowResult()
    const { handler, runs } = setup([{ drafts: [callTool("c1", "deploy", {})] }], [deploy], {}, { log })
    await (await handler(postRequest({ sessionId: "s1", input: "上线" }))).text()
    holdNext = true
    expect(await (await handler(postRequest({ sessionId: "s1", stop: true }))).json()).toMatchObject({
      status: "stopping",
    })
    await atAppend
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(outcome.status).toBe("queued")
    appendGate.open()
    await runs.get("s1")?.done
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    const tl = await logged(log)
    expect(types(tl).slice(-3)).toEqual(["tool_result", "run_paused", "user_message"])
    expect(tl.at(-2)?.payload).toMatchObject({ stopped: true })
  })

  it("共用 runs 但注册表不同（HTTP 那个没登记 ext.note）→ 经另一个 handler submit ext.note 同步抛 RangeError、不入箱", async () => {
    const w = waitTool()
    const runs = new InMemoryRunRegistry()
    const a = setup(WAIT_THEN_ANSWER, [w.tool], { runs }, { agent: { registry: createCoreRegistry() } })
    const b = createAgentHandler({ ...a.agent, registry: REGISTRY }, { heartbeatMs: 0, runs })
    const starter = await openReader(a.handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await starter.until(isEvent("core.tool_call"))
    await expect(b.submit({ sessionId: "s1", drafts: [extNote("n1")] })).rejects.toThrow(
      "submit draft type ext.note is not registered",
    )
    w.g.open()
    expect(resultOf(await starter.rest())?.status).toBe("done")
    expect(a.lowering.requests).toHaveLength(2)
    expect((await logged(a.log)).some((e: Event) => e.type === "ext.note")).toBe(false)
  })

  it("登记到开箱之间（拦 runs.create 的 resolve）用另一注册表入箱 → own 时剔除并 warn、written false", async () => {
    const createGate = gate()
    let registered!: () => void
    const isRegistered = new Promise<void>((r) => {
      registered = r
    })
    const inner = new InMemoryRunRegistry()
    const slow: RunRegistry = {
      get: (id) => inner.get(id),
      create: async (id, c) => {
        const run = await inner.create(id, c)
        registered()
        await createGate.wait()
        return run
      },
    }
    const a = setup(ANSWER, [], { runs: slow }, { agent: { registry: createCoreRegistry() } })
    const b = createAgentHandler({ ...a.agent, registry: REGISTRY }, { heartbeatMs: 0, runs: slow })
    const starting = a.handler(postRequest({ sessionId: "s1", input: "查一下" }))
    await isRegistered
    const outcome = await b.submit({ sessionId: "s1", drafts: [extNote("n1")] })
    expect(outcome.status).toBe("queued")
    createGate.open()
    await (await starting).text()
    if (outcome.status === "queued") expect(await outcome.written).toBe(false)
    expect(a.warns.some((m) => m.includes("is not accepted by the handler holding session s1"))).toBe(true)
    expect((await logged(a.log)).some((e: Event) => e.type === "ext.note")).toBe(false)
  })
})

/** 日志子类：armed 后拦第 n 次 read（从 1 数），卡住直到放行；fail 时放行即抛错 */
class HoldingLog extends InMemoryEventLog {
  private reads = 0
  private readonly holds = new Map<
    number,
    { gate: ReturnType<typeof gate>; reached: () => void; fail: boolean }
  >()
  armed = false
  /** 登记拦第 n 次读，返回"已拦住"的 promise 与放行函数 */
  hold(n: number, fail = false) {
    const g = gate()
    let reached!: () => void
    const atHold = new Promise<void>((r) => {
      reached = r
    })
    this.holds.set(n, { gate: g, reached, fail })
    return { atHold, release: g.open }
  }
  override read(sessionId: string, opts?: Parameters<InMemoryEventLog["read"]>[1]): AsyncIterable<Event> {
    if (!this.armed) return super.read(sessionId, opts)
    const h = this.holds.get(++this.reads)
    if (h === undefined) return super.read(sessionId, opts)
    const inner = super.read(sessionId, opts)
    h.reached()
    return (async function* () {
      await h.gate.wait()
      if (h.fail) throw new Error("db down")
      yield* inner
    })()
  }
}

/** 一个停在审批上的会话（pending c1） */
function approvalSetup(extra: { log?: InMemoryEventLog; options?: HandlerOptions } = {}) {
  const deploy = defineTool<Record<string, never>>({
    name: "deploy",
    description: "上线",
    inputSchema: { type: "object" },
    needsApproval: true,
    execute: () => "已上线",
  })
  return setup(
    (_i, turn) =>
      turn === 0 ? { drafts: [callTool("c1", "deploy", {})] } : { drafts: [say(`回答 ${turn}`)] },
    [deploy],
    extra.options ?? {},
    { ...(extra.log !== undefined ? { log: extra.log } : {}), agent: { secret: "k" } },
  )
}

const stopRequest = () => postRequest({ sessionId: "s1", stop: true })

describe("submit 与停止（停止总是赢）", () => {
  /** onEvent 钩子卡在第一条 run_ended 上：此刻第一段已返回、名额还没判定 */
  function hookGate(type = "core.run_ended") {
    const g = gate()
    let entered!: () => void
    const atHook = new Promise<void>((r) => {
      entered = r
    })
    let armed = true
    const onEvent = async (e: Event) => {
      if (armed && e.type === type) {
        armed = false
        entered()
        await g.wait()
      }
    }
    return { onEvent, atHook, open: g.open }
  }

  it("第一段 done 之后、名额判定期间停止，期间先交一条：草稿先落盘、补收尾段写 run_paused(stopped)；之后 auto 交新的、再交落盘的都 recorded", async () => {
    const h = hookGate()
    const { handler, log, runs, lowering } = setup(ANSWER, [], { onEvent: h.onEvent })
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    const run = runs.get("s1") as ActiveRun
    await h.atHook
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(outcome.status).toBe("queued")
    expect(await (await handler(stopRequest())).json()).toMatchObject({ status: "stopping" })
    h.open()
    await starter.rest()
    await run.done
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    const tl = await logged(log)
    expect(types(tl).slice(-3)).toEqual(["run_ended", "user_message", "run_paused"])
    expect(tl.at(-1)?.payload).toMatchObject({ stopped: true })
    expect((await handler.submit({ sessionId: "s1", drafts: [job("2")] })).status).toBe("recorded")
    await flush()
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    expect(lowering.requests).toHaveLength(1)
  })

  it("同样卡住但期间只停止、不交（submit 占的名额、最后一段 done）→ 不写 stopped", async () => {
    const h = hookGate()
    const { handler, log } = setup(ANSWER, [], { onEvent: h.onEvent })
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(outcome.status).toBe("started")
    await h.atHook
    expect(await (await handler(stopRequest())).json()).toMatchObject({ status: "stopping" })
    h.open()
    if (outcome.status === "started") await outcome.done
    const tl = await logged(log)
    expect(tl.at(-1)?.payload).toEqual({ status: "done" })
    expect(tl.some((e) => e.type === "core.run_paused")).toBe(false)
  })

  it("同样卡住、会话以交接结束、期间交一条再停止 → 落盘、不写 stopped", async () => {
    const h = hookGate()
    const handoffAfterAnswer: Socket = {
      name: "handoff-after-answer",
      onTurnEnd: () => ({ handoff: { toSessionId: "s2", summary: "交给 s2", reason: "测试" } }),
    }
    const { handler, log } = setup(
      ANSWER,
      [],
      { onEvent: h.onEvent },
      { agent: { sockets: [handoffAfterAnswer] } },
    )
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    await h.atHook
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    await (await handler(stopRequest())).json()
    h.open()
    expect(resultOf(await starter.rest())).toMatchObject({ status: "handoff" })
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    await flush()
    const tl = await logged(log)
    expect(types(tl).slice(-2)).toEqual(["run_ended", "user_message"])
    expect(tl.some((e) => e.type === "core.run_paused")).toBe(false)
  })

  it("判定为 never 落盘、落盘事件的钩子卡闸门期间停止 → 落盘后补写 stopped；之后 auto 再交那条 → recorded", async () => {
    const h = hookGate("core.user_message")
    const { handler, log, runs, lowering } = setup(ANSWER, [], { onEvent: h.onEvent })
    await seed(log, "s1", ...finished(DONE))
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "never" })
    // 落盘先认领后 yield：钩子还卡着时 submit 已返回
    expect(outcome.status).toBe("recorded")
    await h.atHook
    const run = runs.get("s1") as ActiveRun
    expect(await (await handler(stopRequest())).json()).toMatchObject({ status: "stopping" })
    h.open()
    await run.done
    const tl = await logged(log)
    expect(types(tl).slice(-2)).toEqual(["user_message", "run_paused"])
    expect(tl.at(-1)?.payload).toMatchObject({ stopped: true })
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    expect(lowering.requests).toHaveLength(0)
  })

  it("名额刚占下（第一次判定前）停止、会话有 pending → 草稿落盘、收尾段收尾 pending、写 run_paused(stopped)", async () => {
    const log = new HoldingLog()
    const { handler, runs } = approvalSetup({ log })
    await (await handler(postRequest({ sessionId: "s1", input: "上线" }))).text()
    log.armed = true
    const first = log.hold(1)
    const submitting = handler.submit({ sessionId: "s1", drafts: [job("1")] })
    await first.atHold
    const run = runs.get("s1") as ActiveRun
    expect(await (await handler(stopRequest())).json()).toMatchObject({ status: "stopping" })
    first.release()
    expect(await submitting).toEqual({ status: "recorded", sessionId: "s1" })
    await run.done
    const tl = await logged(log)
    expect(types(tl).slice(-3)).toEqual(["user_message", "tool_result", "run_paused"])
    expect(tl.at(-1)?.payload).toMatchObject({ stopped: true, awaiting: [] })
  })

  it("判定读日志失败时已停止 → 名额结束、不死循环、不记 stopped、warn 一条", async () => {
    const log = new HoldingLog()
    const { handler, runs, warns } = setup(ANSWER, [], {}, { log })
    await seed(log, "s1", ...finished(DONE))
    log.armed = true
    const first = log.hold(1, true)
    const submitting = handler.submit({ sessionId: "s1", drafts: [job("1")] })
    await first.atHold
    const run = runs.get("s1") as ActiveRun
    await (await handler(stopRequest())).json()
    first.release()
    expect(await submitting).toEqual({ status: "busy", sessionId: "s1", reason: "unavailable" })
    await run.done
    expect((await logged(log)).some((e) => e.type === "core.run_paused")).toBe(false)
    expect(
      warns.filter((m) => m.includes("Reading the timeline to settle submitted drafts failed")),
    ).toHaveLength(1)
  })

  it("判定读日志失败时未停止 → 名额随即结束、queued 的 written false、warn 一条", async () => {
    const log = new HoldingLog()
    const h = hookGate()
    const { handler, runs, warns } = setup(ANSWER, [], { onEvent: h.onEvent }, { log })
    const starter = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    const run = runs.get("s1") as ActiveRun
    await h.atHook
    const outcome = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    // 第一段之后名额判定的那次读
    log.armed = true
    log.hold(1, true).release()
    h.open()
    await starter.rest()
    await run.done
    if (outcome.status === "queued") expect(await outcome.written).toBe(false)
    expect(
      warns.filter((m) => m.includes("Reading the timeline to settle submitted drafts failed")),
    ).toHaveLength(1)
  })

  it("handleStop 读日志期间 submit 占了名额：回 stopping，落盘之后补 run_paused(stopped)", async () => {
    const log = new HoldingLog()
    const { handler, runs } = approvalSetup({ log })
    await (await handler(postRequest({ sessionId: "s1", input: "上线" }))).text()
    log.armed = true
    const stopRead = log.hold(1)
    const slotRead = log.hold(2)
    const stopping = handler(stopRequest())
    await stopRead.atHold
    const submitting = handler.submit({ sessionId: "s1", drafts: [job("1")] })
    await slotRead.atHold
    const run = runs.get("s1") as ActiveRun
    stopRead.release()
    expect(await (await stopping).json()).toEqual({ status: "stopping", sessionId: "s1" })
    slotRead.release()
    expect((await submitting).status).toBe("recorded")
    await run.done
    const tl = await logged(log)
    expect(types(tl).slice(-3)).toEqual(["user_message", "tool_result", "run_paused"])
    expect(tl.at(-1)?.payload).toMatchObject({ stopped: true })
  })

  it("同样时机被 HTTP POST 占了：会话带 pending → 照旧 409；会话中断、无 pending → idle", async () => {
    const log = new HoldingLog()
    const { handler } = approvalSetup({ log })
    await (await handler(postRequest({ sessionId: "s1", input: "上线" }))).text()
    log.armed = true
    const stopRead = log.hold(1)
    const stopping = handler(stopRequest())
    await stopRead.atHold
    const post = await openReader(handler(postRequest({ sessionId: "s1", input: "算了" })))
    stopRead.release()
    expect((await stopping).status).toBe(409)
    await post.rest()

    const log2 = new HoldingLog()
    const b = setup(ANSWER, [], {}, { log: log2 })
    await seed(log2, "s1", USER, TEXT, BOUND)
    log2.armed = true
    const read2 = log2.hold(1)
    const stopping2 = b.handler(stopRequest())
    await read2.atHold
    const post2 = await openReader(b.handler(postRequest({ sessionId: "s1", input: "算了" })))
    read2.release()
    expect(await (await stopping2).json()).toEqual({ status: "idle", sessionId: "s1" })
    await post2.rest()
  })

  it("空闲中断会话（带 marksEnd 的 tools_bound、无 pending）停止 → stopping、写 run_paused(stopped)；之后只叫醒 auto → recorded", async () => {
    const { handler, log, runs, lowering } = setup()
    await seed(log, "s1", USER, TEXT, BOUND)
    expect(await (await handler(stopRequest())).json()).toEqual({ status: "stopping", sessionId: "s1" })
    await runs.get("s1")?.done
    expect(await statusOf(log)).toMatchObject({ state: "paused", stopped: true })
    expect(await handler.submit({ sessionId: "s1", drafts: [] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    expect(lowering.requests).toHaveLength(0)
  })

  it("同样会话、租约登记表让 create 抛 RunConflictError(lease) → idle；空闲 done 会话停止 → idle", async () => {
    const leased: RunRegistry = {
      get: () => undefined,
      create: async (id) => {
        throw new RunConflictError(id, "lease")
      },
    }
    const a = setup(ANSWER, [], { runs: leased })
    await seed(a.log, "s1", USER, TEXT, BOUND)
    expect(await (await a.handler(stopRequest())).json()).toEqual({ status: "idle", sessionId: "s1" })

    const b = setup()
    await seed(b.log, "s1", ...finished(DONE))
    expect(await (await b.handler(stopRequest())).json()).toEqual({ status: "idle", sessionId: "s1" })
    expect(await logged(b.log)).toHaveLength(4)
  })

  it("停止打在已封口名额上：等它让出后重判 → stopping、写下 run_paused(stopped)", async () => {
    const inner = new InMemoryRunRegistry()
    let pinned: ActiveRun | undefined
    const runs: RunRegistry = { get: (id) => pinned ?? inner.get(id), create: (id, c) => inner.create(id, c) }
    const { handler, log } = approvalSetup({ options: { runs } })
    // 准备：停在审批、submit 一条落盘
    await (await handler(postRequest({ sessionId: "s1", input: "上线" }))).text()
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("recorded")
    await flush()
    // 装 spy：submit 占的名额封口时钉住它（get 一直返回它），关箱推迟
    let pinnedBox: Mailbox | undefined
    const seal = Mailbox.prototype.stopAcceptingSubmit
    vi.spyOn(Mailbox.prototype, "stopAcceptingSubmit").mockImplementation(function (this: Mailbox) {
      seal.call(this)
      if (this.owner?.origin === "submit" && pinnedBox === undefined) {
        pinnedBox = this
        pinned = inner.get("s1")
      }
    })
    const close = Mailbox.prototype.close
    let deferred: (() => void) | undefined
    vi.spyOn(Mailbox.prototype, "close").mockImplementation(function (this: Mailbox) {
      if (this === pinnedBox && deferred === undefined) {
        deferred = () => close.call(this)
        return
      }
      close.call(this)
    })
    expect((await handler.submit({ sessionId: "s1", drafts: [job("2")], wake: "never" })).status).toBe(
      "recorded",
    )
    await flush()
    expect(pinned).toBeDefined()
    let answered = false
    const stopping = handler(stopRequest()).then((r) => {
      answered = true
      return r
    })
    await flush()
    expect(answered).toBe(false)
    pinned = undefined
    deferred?.()
    expect(await (await stopping).json()).toEqual({ status: "stopping", sessionId: "s1" })
    await inner.get("s1")?.done
    const tl = await logged(log)
    expect(tl.at(-1)).toMatchObject({ type: "core.run_paused", payload: { stopped: true } })
  })
})

describe("submit 并发与钩子（只 await submit() 本身，不互等）", () => {
  it("空闲会话两个 submit 并发：一个占名额、另一个 queued，一次判定覆盖两者（never + auto 对 done 会话 → 起 run，两条都写）", async () => {
    const { handler, log, lowering } = setup()
    await seed(log, "s1", ...finished(DONE))
    const [a, b] = await Promise.all([
      handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "never" }),
      handler.submit({ sessionId: "s1", drafts: [job("2")] }),
    ])
    expect([a.status, b.status].sort()).toEqual(["queued", "started"])
    for (const o of [a, b])
      if (o.status === "queued" || o.status === "started") expect(await o.written).toBe(true)
    if (a.status === "started") await a.done
    expect(lowering.requests).toHaveLength(1)
    expect(requestTexts(lowering, 0)).toEqual(expect.arrayContaining(["job 1", "job 2"]))
  })

  it("名额封口后到达的 submit：等它让出后自己占新名额", async () => {
    const { handler, log, lowering } = setup()
    await seed(log, "s1", ...finished(DONE))
    let late: Promise<SubmitOutcome> | undefined
    const seal = Mailbox.prototype.stopAcceptingSubmit
    vi.spyOn(Mailbox.prototype, "stopAcceptingSubmit").mockImplementation(function (this: Mailbox) {
      seal.call(this)
      if (late === undefined) late = handler.submit({ sessionId: "s1", drafts: [job("2")] })
    })
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")], wake: "never" })).status).toBe(
      "recorded",
    )
    await flush()
    const second = await late
    expect(second?.status).toBe("started")
    if (second?.status === "started") await second.done
    expect(lowering.requests).toHaveLength(1)
    expect(refsOf(await logged(log))).toEqual(["1", "2"])
  })

  it("onEvent 钩子里 await submit() 交给同一会话 → 不互等、run 正常收尾", async () => {
    let handler!: ReturnType<typeof setup>["handler"]
    let done = false
    const ctx = setup(ANSWER, [], {
      onEvent: async (e) => {
        if (e.type === "core.run_ended" && !done) {
          done = true
          await handler.submit({ sessionId: "s1", drafts: [job("1", "钩子交的")] })
        }
      },
    })
    handler = ctx.handler
    const frames = parseFrames(
      await (await handler(postRequest({ sessionId: "s1", input: "查一下" }))).text(),
    )
    expect(resultOf(frames)?.status).toBe("done")
    expect(requestTexts(ctx.lowering, 1)).toContain("钩子交的")
  })

  it("A 的钩子交给 B、B 的钩子交给 A → 不互等", async () => {
    let handler!: ReturnType<typeof setup>["handler"]
    const fired = new Set<string>()
    const outcomes: SubmitOutcome[] = []
    const ctx = setup(ANSWER, [], {
      onEvent: async (e) => {
        if (e.type !== "core.run_ended" || fired.has(e.sessionId)) return
        fired.add(e.sessionId)
        const other = e.sessionId === "A" ? "B" : "A"
        outcomes.push(await handler.submit({ sessionId: other, drafts: [job(`from-${e.sessionId}`)] }))
      },
    })
    handler = ctx.handler
    const [ra, rb] = await Promise.all([
      handler(postRequest({ sessionId: "A", input: "a" })).then((r) => r.text()),
      handler(postRequest({ sessionId: "B", input: "b" })).then((r) => r.text()),
    ])
    expect(resultOf(parseFrames(ra))?.status).toBe("done")
    expect(resultOf(parseFrames(rb))?.status).toBe("done")
    expect(outcomes).toHaveLength(2)
    for (const o of outcomes) {
      if (o.status === "queued" || o.status === "started") expect(await o.written).toBe(true)
      if (o.status === "started") await o.done
    }
    await flush()
    expect(refsOf(await logged(ctx.log, "A"))).toEqual(["from-B"])
    expect(refsOf(await logged(ctx.log, "B"))).toEqual(["from-A"])
  })

  it("钩子按全局队列串行：X 的钩子 await submit(P) 且 P 只记录 → recorded、不互等；P 的名额正因丢租约中止 → 立即 queued", async () => {
    let handler!: ReturnType<typeof setup>["handler"]
    let queue: Promise<void> = Promise.resolve()
    const outcomes: SubmitOutcome[] = []
    let target: { sessionId: string; wake: "never" | "auto"; ref: string } | undefined
    const w = waitTool()
    // P 的第一次提问 "p" 调 wait，其余一律回答
    const script: Script = (input) => {
      const events = (input as { events: readonly Event[] }).events
      const asksP = events.some((e) => textOf(e) === "p") && !events.some((e) => e.type === "core.tool_call")
      return asksP ? { drafts: [callTool("c1", "wait", {})] } : { drafts: [say("好")] }
    }
    const ctx = setup(script, [w.tool], {
      onEvent: (e) => {
        queue = queue.then(async () => {
          if (e.sessionId === "X" && e.type === "core.run_ended" && target !== undefined) {
            const t = target
            target = undefined
            outcomes.push(
              await handler.submit({ sessionId: t.sessionId, drafts: [job(t.ref)], wake: t.wake }),
            )
          }
        })
        return queue
      },
    })
    handler = ctx.handler
    // P 只记录
    await seed(ctx.log, "P", ...finished(DONE))
    target = { sessionId: "P", wake: "never", ref: "p1" }
    await (await handler(postRequest({ sessionId: "X", input: "x" }))).text()
    expect(outcomes[0]).toEqual({ status: "recorded", sessionId: "P" })

    // P 的名额正因丢租约中止：X 的钩子交给 P 立即 queued
    const p = await openReader(handler(postRequest({ sessionId: "P", input: "p" })))
    await p.until(isEvent("core.tool_call"))
    const pRun = ctx.runs.get("P") as ActiveRun
    pRun.controller.abort()
    target = { sessionId: "P", wake: "auto", ref: "p2" }
    await (await handler(postRequest({ sessionId: "X", input: "x2" }))).text()
    expect(outcomes[1]?.status).toBe("queued")
    w.g.open()
    await p.rest()
    const o = outcomes[1]
    if (o?.status === "queued") expect(await o.written).toBe(false)
  })
})

describe("submit 其它", () => {
  it("waitUntil 同步抛错不留无人驱动的名额：HTTP、停止收尾、submit 三条路径", async () => {
    const throwing = {
      waitUntil: () => {
        throw new Error("no ctx")
      },
    }
    const a = setup()
    const frames = parseFrames(
      await (await a.handler(postRequest({ sessionId: "s1", input: "hi" }), throwing)).text(),
    )
    expect(resultOf(frames)?.status).toBe("done")
    expect(a.warns).toContain("[reins/server] waitUntil threw (session s1): no ctx")

    const b = approvalSetup()
    await (await b.handler(postRequest({ sessionId: "s1", input: "上线" }))).text()
    expect(await (await b.handler(stopRequest(), throwing)).json()).toMatchObject({ status: "stopping" })
    await b.runs.get("s1")?.done
    expect(await statusOf(b.log)).toMatchObject({ state: "paused", stopped: true })
    expect(b.warns).toContain("[reins/server] waitUntil threw (session s1): no ctx")

    const c = setup()
    const outcome = await c.handler.submit({
      sessionId: "s1",
      drafts: [job("1")],
      waitUntil: throwing.waitUntil,
    })
    expect(outcome.status).toBe("started")
    if (outcome.status === "started") await outcome.done
    expect(c.runs.get("s1")).toBeUndefined()
    expect(c.warns).toContain("[reins/server] waitUntil threw (session s1): no ctx")
  })

  it("登记表冲突：lease → busy(other_instance)；process 且两次查不到 → busy(other_instance)", async () => {
    let creates = 0
    const lease: RunRegistry = {
      get: () => undefined,
      create: async (id) => {
        throw new RunConflictError(id, "lease")
      },
    }
    const proc: RunRegistry = {
      get: () => undefined,
      create: async (id) => {
        creates++
        throw new RunConflictError(id)
      },
    }
    expect(
      await setup(ANSWER, [], { runs: lease }).handler.submit({ sessionId: "s1", drafts: [job("1")] }),
    ).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "other_instance",
    })
    expect(
      await setup(ANSWER, [], { runs: proc }).handler.submit({ sessionId: "s1", drafts: [job("1")] }),
    ).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "other_instance",
    })
    expect(creates).toBe(2)
  })

  it("按请求新建 handler、共用 runs：一个占的名额另一个能 submit 进去", async () => {
    const w = waitTool()
    const runs = new InMemoryRunRegistry()
    const { agent, log, lowering } = setup(WAIT_THEN_ANSWER, [w.tool], { runs })
    const perRequest = () => createAgentHandler({ ...agent }, { heartbeatMs: 0, runs })
    const starter = await openReader(perRequest()(postRequest({ sessionId: "s1", input: "查一下" })))
    await starter.until(isEvent("core.tool_call"))
    const outcome = await perRequest().submit({ sessionId: "s1", drafts: [job("1", "后台结果")] })
    expect(outcome.status).toBe("queued")
    w.g.open()
    await starter.rest()
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    expect(requestTexts(lowering, 1)).toContain("后台结果")
    expect(refsOf(await logged(log))).toEqual(["1"])
  })

  it("会话主人经 HTTP 投递进 submit 起的 run：starterId 一致 202、不一致 409；起 run 之前 HTTP 投递 → 409", async () => {
    const principal = (req: Request): Principal | undefined => {
      const id = req.headers.get("x-user")
      return id === null ? undefined : { id }
    }
    const as = (user: string, deliveryId: string) => {
      const req = postRequest({ sessionId: "s1", input: `来自 ${user}`, deliveryId })
      req.headers.set("x-user", user)
      return req
    }
    // 起 run 之前：卡住 submit 名额的第一次判定读
    const log = new HoldingLog()
    const w = waitTool()
    const { handler, lowering } = setup(WAIT_THEN_ANSWER, [w.tool], { midRunInput: true, principal }, { log })
    log.armed = true
    const first = log.hold(1)
    const submitting = handler.submit({ sessionId: "s1", drafts: [job("1")], principal: { id: "alice" } })
    await first.atHold
    expect((await handler(as("alice", "d0"))).status).toBe(409)
    first.release()
    const outcome = await submitting
    expect(outcome.status).toBe("started")
    await w.reached
    expect((await handler(as("alice", "d1"))).status).toBe(202)
    expect((await handler(as("bob", "d2"))).status).toBe(409)
    w.g.open()
    if (outcome.status === "started") await outcome.done
    expect(requestTexts(lowering, 1)).toContain("来自 alice")
    expect(requestTexts(lowering, 1)).not.toContain("来自 bob")
  })
})
