/**
 * 进程内停止（`handler.stop`）与停止观测（`onStop`）（2026-12-15 子代理按类委派与分支停止方案 §3.3）：假模型 + 闸门，不花钱。
 *
 * 各路 status、最后一条 run_paused 的 `stoppedBy`、`settled` 的时机、校验、HTTP 停止不变（恒为 user、应答形状不变）、
 * `onStop` 的调用时机与 fail-open。会话状态类的格直接往日志里写标记事件造出来——判定只看时间线。
 */
import {
  type CoreEvent,
  createCoreRegistry,
  createEvent,
  defineTool,
  type Event,
  type EventDraft,
  InMemoryEventLog,
  lastRunMarker,
  runStatusOf,
  type StopBy,
  type Tool,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { createAgentHandler } from "./handler.js"
import { type ActiveRun, InMemoryRunRegistry, RunConflictError, type RunRegistry } from "./runs.js"
import { gate, openReader, postRequest } from "./test-utils.js"
import type { AgentDefinition, HandlerOptions, StopObserverInput } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const REGISTRY = createCoreRegistry()
type Script = ConstructorParameters<typeof ScriptedLowering>[0]

const ANSWER = (_input: unknown, turn: number): ScriptedTurn => ({ drafts: [say(`回答 ${turn}`)] })
const WAIT_THEN_ANSWER: Script = (_input, turn) =>
  turn === 0 ? { drafts: [callTool("c1", "wait", {})] } : { drafts: [say(`回答 ${turn}`)] }

function waitTool() {
  const g = gate()
  let entered!: () => void
  const reached = new Promise<void>((r) => {
    entered = r
  })
  const tool = defineTool<Record<string, never>>({
    name: "wait",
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

function setup(
  script: Script = ANSWER,
  tools: Tool[] = [],
  options: HandlerOptions = {},
  extra: { log?: InMemoryEventLog } = {},
) {
  const log = extra.log ?? new InMemoryEventLog()
  const lowering = new ScriptedLowering(script)
  const agent: AgentDefinition = { log, lowering, model: MODEL, tools, registry: REGISTRY }
  const runs = options.runs ?? new InMemoryRunRegistry()
  const warns: string[] = []
  const handler = createAgentHandler(agent, { heartbeatMs: 0, warn: (m) => warns.push(m), ...options, runs })
  return { log, lowering, handler, runs, warns }
}

async function logged(log: InMemoryEventLog, sessionId = "s1"): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(sessionId)) out.push(e as CoreEvent)
  return out
}
const statusOf = async (log: InMemoryEventLog, sessionId = "s1") =>
  runStatusOf({ held: false, lastMarker: lastRunMarker(await logged(log, sessionId)), registry: REGISTRY })
const flush = () => new Promise((r) => setImmediate(r))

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
const DONE: [string, unknown] = ["core.run_ended", { status: "done" }]
const CALL: [string, unknown] = ["core.tool_call", { toolCallId: "c1", name: "deploy", args: {} }]

const job = (ref: string): EventDraft => ({
  type: "core.user_message",
  actor: "host",
  trust: "untrusted",
  provenance: { source: "app:job", ref },
  payload: { content: [{ type: "text", text: `job ${ref}` }] },
})

/** 一个 promise 此刻是否已 resolve（排一轮微任务后看） */
async function isSettled(p: Promise<unknown>): Promise<boolean> {
  let done = false
  void p.then(() => {
    done = true
  })
  await flush()
  return done
}

describe("handler.stop：各路 status 与 stoppedBy", () => {
  it("本进程有名额（HTTP 起的 run 卡在工具里）→ stopping；settled 在名额 done 之后 resolve；run_paused 记 by", async () => {
    const w = waitTool()
    const { handler, log, runs } = setup(WAIT_THEN_ANSWER, [w.tool])
    const reader = await openReader(handler(postRequest({ sessionId: "s1", input: "去做" })))
    await w.reached
    const run = runs.get("s1") as ActiveRun
    const out = await handler.stop({ sessionId: "s1", by: "parent" })
    expect(out.status).toBe("stopping")
    if (out.status !== "stopping") return
    expect(await isSettled(out.settled)).toBe(false)
    w.g.open()
    await reader.rest()
    await run.done
    await out.settled
    expect(await statusOf(log)).toMatchObject({ state: "paused", stopped: true, stoppedBy: "parent" })
  })

  it("submit 起的名额在跑 → stopping，by 原样记下", async () => {
    const w = waitTool()
    const { handler, log } = setup(WAIT_THEN_ANSWER, [w.tool])
    const started = await handler.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(started.status).toBe("started")
    await w.reached
    const out = await handler.stop({ sessionId: "s1", by: "cascade" })
    expect(out.status).toBe("stopping")
    w.g.open()
    if (out.status === "stopping") await out.settled
    expect(await statusOf(log)).toMatchObject({ stopped: true, stoppedBy: "cascade" })
  })

  it("会话已停稳（done）→ idle、settled 已 resolve、不写任何东西", async () => {
    const { handler, log } = setup()
    await seed(log, "s1", BOUND, USER, TEXT, DONE)
    const out = await handler.stop({ sessionId: "s1", by: "user" })
    expect(out.status).toBe("idle")
    if (out.status === "idle") expect(await isSettled(out.settled)).toBe(true)
    expect(await logged(log)).toHaveLength(4)
  })

  it("空闲会话有 pending → 起收尾名额（origin submit），收尾成没执行、stoppedBy 随 by", async () => {
    for (const by of ["user", "host", "parent", "cascade"] as const) {
      const origins: string[] = []
      const { handler, log, lowering } = setup(ANSWER, [], {
        onEvent: (_e, input) => {
          origins.push(input.origin)
        },
      })
      await seed(log, "s1", BOUND, USER, CALL, ["core.run_paused", { reason: "host", awaiting: [] }])
      const out = await handler.stop({ sessionId: "s1", by })
      expect(out.status).toBe("stopping")
      if (out.status === "stopping") await out.settled
      const tl = await logged(log)
      expect(tl.at(-2)?.type).toBe("core.tool_result")
      expect(await statusOf(log)).toMatchObject({ stopped: true, stoppedBy: by })
      expect(new Set(origins)).toEqual(new Set(["submit"]))
      expect(lowering.requests).toHaveLength(0)
    }
  })

  it("从没跑过 run、只有任务消息的会话（子代理分支首跑前）→ stopping、补记 run_paused(stopped)；之后 auto 叫醒只落盘不跑", async () => {
    const { handler, log, lowering } = setup()
    await seed(log, "s1", USER)
    const out = await handler.stop({ sessionId: "s1", by: "parent" })
    expect(out.status).toBe("stopping")
    if (out.status === "stopping") await out.settled
    expect(await statusOf(log)).toMatchObject({ state: "paused", stopped: true, stoppedBy: "parent" })
    expect(await handler.submit({ sessionId: "s1", drafts: [] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    expect(lowering.requests).toHaveLength(0)
  })

  it("名额判定期间停止、期间先交一条：补记段沿用 by（名额 controller 的 signal）", async () => {
    const g = gate()
    let entered!: () => void
    const atHook = new Promise<void>((r) => {
      entered = r
    })
    let armed = true
    const { handler, log, runs } = setup(ANSWER, [], {
      onEvent: async (e) => {
        if (armed && e.type === "core.run_ended") {
          armed = false
          entered()
          await g.wait()
        }
      },
    })
    const reader = await openReader(handler(postRequest({ sessionId: "s1", input: "查一下" })))
    const run = runs.get("s1") as ActiveRun
    await atHook
    expect((await handler.submit({ sessionId: "s1", drafts: [job("1")] })).status).toBe("queued")
    const out = await handler.stop({ sessionId: "s1", by: "cascade" })
    expect(out.status).toBe("stopping")
    g.open()
    await reader.rest()
    await run.done
    const tl = await logged(log)
    expect(tl.map((e) => e.type).slice(-3)).toEqual([
      "core.run_ended",
      "core.user_message",
      "core.run_paused",
    ])
    expect(tl.at(-1)?.payload).toMatchObject({ stopped: true, stoppedBy: "cascade" })
  })

  it("租约冲突 → busy(other_instance)；本进程名额冲突、再试一圈仍冲突 → busy(unavailable)", async () => {
    const lease: RunRegistry = {
      get: () => undefined,
      create: async (id) => {
        throw new RunConflictError(id, "lease")
      },
    }
    const a = setup(ANSWER, [], { runs: lease })
    await seed(a.log, "s1", USER)
    expect(await a.handler.stop({ sessionId: "s1", by: "parent" })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "other_instance",
    })

    let creates = 0
    const ghost: RunRegistry = {
      get: () => undefined,
      create: async (id) => {
        creates++
        throw new RunConflictError(id, "process")
      },
    }
    const b = setup(ANSWER, [], { runs: ghost })
    await seed(b.log, "s1", USER)
    expect(await b.handler.stop({ sessionId: "s1", by: "parent" })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "unavailable",
    })
    expect(creates).toBe(2)
  })

  it("撞上本进程刚登记还没开箱的名额：再试一圈拿到它并中止 → stopping", async () => {
    const inner = new InMemoryRunRegistry()
    let hidden = true
    let taken: ActiveRun | undefined
    const runs: RunRegistry = {
      get: (id) => (hidden ? undefined : inner.get(id)),
      create: async (id, c) => {
        if (taken === undefined) {
          // 模拟别处（HTTP POST 起步途中）刚登记：先占下，再让这次 create 冲突
          taken = await inner.create(id, new AbortController())
          hidden = false
          throw new RunConflictError(id, "process")
        }
        return inner.create(id, c)
      },
    }
    const { handler, log } = setup(ANSWER, [], { runs })
    await seed(log, "s1", USER)
    const out = await handler.stop({ sessionId: "s1", by: "parent" })
    expect(out.status).toBe("stopping")
    expect(taken?.controller.signal.aborted).toBe(true)
    expect((taken?.controller.signal.reason as { by?: StopBy } | undefined)?.by).toBe("parent")
  })

  it("读日志失败 → busy(unavailable) 并 warn；HTTP 停止照旧上抛", async () => {
    class BrokenLog extends InMemoryEventLog {
      broken = false
      override read(sessionId: string, opts?: Parameters<InMemoryEventLog["read"]>[1]): AsyncIterable<Event> {
        if (this.broken) throw new Error("db down")
        return super.read(sessionId, opts)
      }
    }
    const log = new BrokenLog()
    const { handler, warns } = setup(ANSWER, [], {}, { log })
    log.broken = true
    expect(await handler.stop({ sessionId: "s1", by: "user" })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "unavailable",
    })
    expect(warns.some((w) => w.includes("db down"))).toBe(true)
    await expect(handler(postRequest({ sessionId: "s1", stop: true }))).rejects.toThrow("db down")
  })

  it("校验：非法 sessionId / by 抛 RangeError，不碰登记表", async () => {
    let touched = 0
    const runs: RunRegistry = {
      get: () => {
        touched++
        return undefined
      },
      create: async () => {
        touched++
        throw new Error("x")
      },
    }
    const { handler } = setup(ANSWER, [], { runs })
    await expect(handler.stop({ sessionId: "has space", by: "user" })).rejects.toThrow(
      'stop sessionId must be a non-empty printable ASCII string with no spaces, got "has space"',
    )
    await expect(handler.stop({ sessionId: "s1", by: "boss" as never })).rejects.toThrow(
      'stop by must be one of user, host, parent, cascade, got "boss"',
    )
    await expect(handler.stop({ sessionId: "s1" } as never)).rejects.toBeInstanceOf(RangeError)
    expect(touched).toBe(0)
  })

  it("HTTP 停止仍记 user，应答形状不变", async () => {
    const w = waitTool()
    const { handler, log, runs } = setup(WAIT_THEN_ANSWER, [w.tool])
    const reader = await openReader(handler(postRequest({ sessionId: "s1", input: "去做" })))
    await w.reached
    const res = await handler(postRequest({ sessionId: "s1", stop: true }))
    expect(await res.json()).toEqual({ status: "stopping", sessionId: "s1" })
    w.g.open()
    await reader.rest()
    await runs.get("s1")?.done
    expect(await statusOf(log)).toMatchObject({ stopped: true, stoppedBy: "user" })
  })
})

describe("onStop：每一次被受理的停止调一次", () => {
  it("HTTP 与进程内、在跑与空闲各调一次，入参如实", async () => {
    const seen: StopObserverInput[] = []
    const w = waitTool()
    const { handler, log } = setup(WAIT_THEN_ANSWER, [w.tool], {
      principal: () => ({ id: "u1" }),
      onStop: (input) => {
        seen.push(input)
      },
    })
    const reader = await openReader(handler(postRequest({ sessionId: "s1", input: "去做" })))
    await w.reached
    await handler(postRequest({ sessionId: "s1", stop: true }))
    w.g.open()
    await reader.rest()
    await flush()
    // 空闲（已停稳）再停：HTTP 与进程内
    await handler(postRequest({ sessionId: "s1", stop: true }))
    await handler.stop({ sessionId: "s1", by: "cascade", principal: { id: "host" } })
    // 别的会话在跑时进程内停
    await seed(log, "s2", BOUND, USER, TEXT, DONE)
    await handler.stop({ sessionId: "s2", by: "parent" })
    expect(seen).toEqual([
      { sessionId: "s1", by: "user", status: "stopping", principal: { id: "u1" } },
      { sessionId: "s1", by: "user", status: "idle", principal: { id: "u1" } },
      { sessionId: "s1", by: "cascade", status: "idle", principal: { id: "host" } },
      { sessionId: "s2", by: "parent", status: "idle" },
    ])
  })

  it("busy 也调（status busy）；HTTP 应答仍是原来的 idle", async () => {
    const seen: StopObserverInput[] = []
    const lease: RunRegistry = {
      get: () => undefined,
      create: async (id) => {
        throw new RunConflictError(id, "lease")
      },
    }
    const { handler, log } = setup(ANSWER, [], { runs: lease, onStop: (i) => void seen.push(i) })
    await seed(log, "s1", USER, TEXT, BOUND)
    expect(await (await handler(postRequest({ sessionId: "s1", stop: true }))).json()).toEqual({
      status: "idle",
      sessionId: "s1",
    })
    expect(seen.map((s) => s.status)).toEqual(["busy"])
  })

  it("同步抛错与 reject 只 warn，不影响应答；返回的 promise 交给 waitUntil（HTTP 取 ctx、进程内取入参）", async () => {
    const thrower = setup(ANSWER, [], {
      onStop: () => {
        throw new Error("hook boom")
      },
    })
    expect(await (await thrower.handler(postRequest({ sessionId: "s1", stop: true }))).json()).toEqual({
      status: "idle",
      sessionId: "s1",
    })
    expect((await thrower.handler.stop({ sessionId: "s1", by: "user" })).status).toBe("idle")
    expect(thrower.warns.filter((w) => w.includes("onStop hook threw"))).toHaveLength(2)

    const g = gate()
    const rejecter = setup(ANSWER, [], {
      onStop: async () => {
        await g.wait()
        throw new Error("late boom")
      },
    })
    const httpWaited: Promise<unknown>[] = []
    const res = await rejecter.handler(postRequest({ sessionId: "s1", stop: true }), {
      waitUntil: (p) => void httpWaited.push(p),
    })
    expect(await res.json()).toEqual({ status: "idle", sessionId: "s1" })
    const inWaited: Promise<unknown>[] = []
    const out = await rejecter.handler.stop({
      sessionId: "s1",
      by: "parent",
      waitUntil: (p) => void inWaited.push(p),
    })
    expect(out.status).toBe("idle")
    expect(httpWaited).toHaveLength(1)
    expect(inWaited).toHaveLength(1)
    g.open()
    await Promise.all([...httpWaited, ...inWaited])
    expect(rejecter.warns.filter((w) => w.includes("late boom"))).toHaveLength(2)
  })
})
