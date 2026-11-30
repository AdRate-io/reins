/**
 * run 起步解析 Socket 静态贡献接中止（BUG-261125-2，全量开放前加固 H6）。
 *
 * 修复前：runLoop 直接 `await resolveSocketContributions(cfg)`，SocketSetup 也不带 signal——MCP 服务器连得上却不回应时，
 * 停止要等握手与 tools/list 各自 60 秒超时才生效；空闲会话的停止收尾 run 走同一个起步解析，同样被拖住。
 * 现在：signal 经 `SocketSetup.signal` 传下去，runLoop 让解析与 signal 赛跑，中止即走"本轮开始前中止"出口暂停。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent, CoreEventOf } from "../events/core.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, say } from "../testing/scripted-lowering.js"
import { raceAbort } from "./race-abort.js"
import { runLoop } from "./run-loop.js"
import { resolveSocketContributions } from "./static.js"
import { OUTCOME_UNKNOWN_TEXT, RunStop, STOPPED_NOTE, toolStartedAt, withStartedAt } from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket, SocketSetup, Tool } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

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

function cfgOf(lowering: ScriptedLowering, log: InMemoryEventLog, extra: Partial<LoopConfig>): LoopConfig {
  return { sessionId: SESSION, log, lowering, model: MODEL, ...deterministic(), ...extra }
}

/** 不看 signal、永不返回的贡献函数（第三方 Socket 挂住）；记下每次拿到的 setup */
function hangingSocket(seen: SocketSetup[] = []): Socket {
  return {
    name: "hang",
    tools: (setup) => {
      seen.push(setup)
      return new Promise<readonly Tool[]>(() => {})
    },
  }
}

/** 不可重放的写工具：execute 永不返回（模拟执行途中进程死亡） */
function stuckWrite(name: string): Tool {
  return defineTool<Record<string, never>>({
    name,
    description: "",
    inputSchema: { type: "object" },
    execute: () => new Promise(() => {}),
  })
}

/** 驱动 run 直到见到 tool_started 再丢掉生成器（= 进程死亡），日志里留下"动过手、没结果"的 pending */
async function crashDuringTool(cfg: LoopConfig): Promise<void> {
  const gen = runLoop(cfg)
  while (true) {
    const step = await gen.next()
    if (step.done) throw new Error("expected the run to hang inside the tool")
    if (step.value.type === "core.tool_started") {
      void gen.next()
      await new Promise((r) => setTimeout(r, 0))
      return
    }
  }
}

describe("raceAbort", () => {
  it("没有 signal：照常等结果；起步前已中止：不调用 start", async () => {
    expect(await raceAbort(async () => 1, undefined)).toEqual({ aborted: false, value: 1 })
    const ac = new AbortController()
    ac.abort()
    let called = false
    expect(
      await raceAbort(async () => {
        called = true
        return 1
      }, ac.signal),
    ).toEqual({ aborted: true })
    expect(called).toBe(false)
  })

  it("进行中中止：立即判中止，不等挂住的工作", async () => {
    const ac = new AbortController()
    const racing = raceAbort(() => new Promise<number>(() => {}), ac.signal)
    ac.abort()
    expect(await racing).toEqual({ aborted: true })
  })

  it("工作失败而 signal 没中止：原样抛（fail-closed 不变）；中止后才失败：不留 unhandled rejection", async () => {
    const ac = new AbortController()
    await expect(raceAbort(async () => Promise.reject(new Error("boom")), ac.signal)).rejects.toThrow("boom")
    // 跟着 signal 拒绝的工作（MCP 的写法）：输掉之后的 rejection 被接住。vitest 遇到 unhandled rejection 会让整轮失败
    const late = raceAbort(
      () =>
        new Promise<number>((_, reject) => {
          ac.signal.addEventListener("abort", () => setTimeout(() => reject(new Error("aborted late")), 0))
        }),
      ac.signal,
    )
    ac.abort()
    expect(await late).toEqual({ aborted: true })
    await new Promise((r) => setTimeout(r, 5))
  })
})

describe("resolveSocketContributions：signal", () => {
  it("signal 经 SocketSetup 交给每个 Socket；不带时 setup 里没有这个字段（server 预校验、TanStack 适配器）", async () => {
    const seen: SocketSetup[] = []
    const socket: Socket = {
      tools: (setup) => {
        seen.push(setup)
        return []
      },
    }
    const ac = new AbortController()
    const log = new InMemoryEventLog()
    await resolveSocketContributions({ log, model: MODEL, sockets: [socket], signal: ac.signal })
    await resolveSocketContributions({ log, model: MODEL, sockets: [socket] })
    expect(seen[0]?.signal).toBe(ac.signal)
    expect(seen[1] && "signal" in seen[1]).toBe(false)
  })

  it("已中止就不再调后面的 Socket（中止检查在每个副作用之前）", async () => {
    const ac = new AbortController()
    let laterCalled = false
    const first: Socket = {
      tools: () => {
        ac.abort()
        return []
      },
    }
    const later: Socket = {
      tools: () => {
        laterCalled = true
        return []
      },
    }
    await expect(
      resolveSocketContributions({
        log: new InMemoryEventLog(),
        model: MODEL,
        sockets: [first, later],
        signal: ac.signal,
      }),
    ).rejects.toBeDefined()
    expect(laterCalled).toBe(false)
  })
})

describe("runLoop：起步解析与中止赛跑", () => {
  it("挂住不返回的 Socket + 解析途中中止：及时暂停，只写 run_paused（不写 tools_bound、不写 error），不问模型", async () => {
    const log = new InMemoryEventLog()
    const seen: SocketSetup[] = []
    const lowering = new ScriptedLowering([{ drafts: [say("不该被问到")] }])
    const ac = new AbortController()
    const gen = runLoop(cfgOf(lowering, log, { sockets: [hangingSocket(seen)], signal: ac.signal }))
    const first = gen.next()
    // 等它进到贡献函数里挂住
    await new Promise((r) => setTimeout(r, 0))
    expect(seen).toHaveLength(1)
    expect(seen[0]?.signal).toBe(ac.signal)
    ac.abort()
    const events: Event[] = []
    let step = await first
    while (!step.done) {
      events.push(step.value)
      step = await gen.next()
    }
    const result = step.value
    expect(result).toMatchObject({
      status: "paused",
      reason: "host",
      interruptions: [{ kind: "host", note: "host aborted before this turn started" }],
    })
    expect(types(events)).toEqual(["run_paused"])
    expect(types(await all(log))).toEqual(["run_paused"])
    expect(lowering.requests).toHaveLength(0)
  })

  it("不是续跑的 input 照写，再暂停（与解析赢了、随后才中止同一结局）", async () => {
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const run = drain(
      runLoop(
        cfgOf(new ScriptedLowering([]), log, {
          sockets: [hangingSocket()],
          signal: ac.signal,
          input: "你好",
        }),
      ),
    )
    await new Promise((r) => setTimeout(r, 0))
    ac.abort(new RunStop())
    const { result } = await run
    expect(result).toMatchObject({
      status: "paused",
      reason: "host",
      interruptions: [{ note: STOPPED_NOTE }],
    })
    expect(types(await all(log))).toEqual(["user_message", "run_paused"])
  })

  it("续跑（resume + decisions）时解析输给中止：run_resumed / approval_decision / input 一条不记，直接暂停", async () => {
    const log = new InMemoryEventLog()
    let hang = false
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      needsApproval: true,
      execute: () => "deployed",
    })
    const socket: Socket = {
      name: "sometimes-hangs",
      tools: () => (hang ? new Promise<readonly Tool[]>(() => {}) : Promise.resolve([deploy])),
    }
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "deploy", {})] },
      { drafts: [say("ok")] },
    ])
    const first = await drain(runLoop(cfgOf(lowering, log, { sockets: [socket], input: "deploy" })))
    expect(first.result).toMatchObject({ status: "paused", reason: "approval" })
    const before = (await all(log)).length

    hang = true
    const ac = new AbortController()
    const run = drain(
      runLoop(
        cfgOf(lowering, log, {
          sockets: [socket],
          signal: ac.signal,
          input: "顺便说一句",
          ...(first.result.status === "paused" ? { resume: first.result.state } : {}),
          decisions: [{ toolCallId: "c1", approved: true, by: "alice" }],
        }),
      ),
    )
    await new Promise((r) => setTimeout(r, 0))
    ac.abort()
    const { result } = await run
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    const after = await all(log)
    expect(types(after.slice(before))).toEqual(["run_paused"])
    // 调用仍在等审批：结论没被消费，下次再交
    const paused = after.at(-1) as CoreEventOf<"core.run_paused">
    expect(paused.payload.awaiting).toMatchObject([{ toolCallId: "c1", name: "deploy", kind: "approval" }])

    // 这次暂停只有宿主工具表、签不出对得上的状态：沿用上一次审批暂停签好的那份（pending 没变），
    // 补发交出的末尾状态因此仍能续跑，不会撞 config_mismatch
    if (first.result.status !== "paused") throw new Error("first run should pause")
    expect(paused.payload.state).toEqual(first.result.state)
    expect(result.status === "paused" ? result.state : undefined).toEqual(first.result.state)
    hang = false
    const pausedState = paused.payload.state
    if (pausedState === undefined) throw new Error("run_paused should carry its state")
    const resumed = await drain(
      runLoop(
        cfgOf(lowering, log, {
          sockets: [socket],
          resume: pausedState,
          decisions: [{ toolCallId: "c1", approved: true, by: "alice" }],
        }),
      ),
    )
    expect(resumed.result.status).toBe("done")
  })
})

describe("停止收尾 run（起步前已中止）不再被挂住的 Socket 拖住", () => {
  /**
   * 一次进程死亡留下"动过手、没结果"的调用 c1，然后 Socket 变成挂住不返回，再起一个预先停止的收尾 run
   * （server 空闲停止 / asTool 收尾子会话的形状）。返回收尾结果文本、started 的 at、收尾 run 里贡献函数被调了几次
   */
  async function crashThenStop(opts: { hostTools: Tool[]; socketTools: Tool[]; call: string }) {
    let hang = false
    let callsWhileHanging = 0
    const socket: Socket = {
      name: "mcp-like",
      tools: () => {
        if (!hang) return Promise.resolve(opts.socketTools)
        callsWhileHanging++
        return new Promise<readonly Tool[]>(() => {})
      },
    }
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", opts.call, {})] }])
    await crashDuringTool(cfgOf(lowering, log, { tools: opts.hostTools, sockets: [socket], input: "a" }))
    const at = toolStartedAt(await all(log)).get("c1")
    expect(at).toBeTypeOf("number")
    hang = true
    const ac = new AbortController()
    ac.abort(new RunStop())
    const { events, result } = await drain(
      runLoop(
        cfgOf(new ScriptedLowering([]), log, { tools: opts.hostTools, sockets: [socket], signal: ac.signal }),
      ),
    )
    expect(result).toMatchObject({
      status: "paused",
      reason: "host",
      interruptions: [{ note: STOPPED_NOTE }],
    })
    expect(types(events)).toEqual(["tool_result", "run_paused"])
    const r = events[0] as CoreEventOf<"core.tool_result">
    const first = r.payload.content[0]
    return { text: first?.type === "text" ? first.text : "", at, callsWhileHanging }
  }

  it("贡献函数一次都不调；Socket 贡献的工具按'工具未知'收尾，不缀开始时间（行为变化）", async () => {
    const { text, callsWhileHanging } = await crashThenStop({
      hostTools: [],
      socketTools: [stuckWrite("mcp_write")],
      call: "mcp_write",
    })
    // 起步前已中止的 run 不解析：拿不到 Socket 的工具，按工具未知落"结果未知"——修复前这里缀 " This call started at …"
    expect(text).toBe(OUTCOME_UNKNOWN_TEXT)
    expect(callsWhileHanging).toBe(0)
  })

  it("宿主工具不受影响：仍按已知、不可重放缀开始时间", async () => {
    const { text, at } = await crashThenStop({
      hostTools: [stuckWrite("host_write")],
      socketTools: [],
      call: "host_write",
    })
    expect(text).toBe(withStartedAt(OUTCOME_UNKNOWN_TEXT, at))
  })
})

describe("沿用凭据时 awaiting 按当前时间线重算（独立审查 2026-11-30）", () => {
  it("批准后动手、进程死亡，再起一个解析输给中止的 run：不再报'等审批'（否则宿主留一张答不了的审批卡）", async () => {
    const log = new InMemoryEventLog()
    let hangTools = false
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: () => new Promise(() => {}),
    })
    const socket: Socket = {
      name: "mcp-like",
      tools: () => (hangTools ? new Promise<readonly Tool[]>(() => {}) : Promise.resolve([deploy])),
    }
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "deploy", {})] },
      { drafts: [say("ok")] },
    ])
    const first = await drain(runLoop(cfgOf(lowering, log, { sockets: [socket], input: "deploy" })))
    if (first.result.status !== "paused") throw new Error("first run should pause for approval")
    // 批准并开始执行，执行途中进程死亡（丢掉生成器）
    const gen = runLoop(
      cfgOf(lowering, log, {
        sockets: [socket],
        resume: first.result.state,
        decisions: [{ toolCallId: "c1", approved: true, by: "alice" }],
      }),
    )
    while (true) {
      const step = await gen.next()
      if (step.done) throw new Error("run should hang inside execute")
      if (step.value.type === "core.tool_started") break
    }
    void gen.next()
    await new Promise((r) => setTimeout(r, 10))
    // MCP 挂住，用户发新话后断线（非停止中止）：pending 未变，沿用第一次暂停的状态
    hangTools = true
    const ac = new AbortController()
    const run = drain(
      runLoop(cfgOf(lowering, log, { sockets: [socket], signal: ac.signal, input: "还在吗" })),
    )
    await new Promise((r) => setTimeout(r, 0))
    ac.abort(new Error("connection lost"))
    const { result } = await run
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    const paused = (await all(log)).at(-1) as CoreEventOf<"core.run_paused">
    expect(paused.payload.state).toEqual(first.result.state)
    expect(paused.payload.awaiting).toEqual([])
  })
})
