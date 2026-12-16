import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent, CoreEventOf } from "../events/core.js"
import { createCoreEvent } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, say } from "../testing/scripted-lowering.js"
import { runLoop } from "./run-loop.js"
import { pausedStateOf, type RunStateError, signRunState, verifyRunState } from "./state.js"
import { RunStop, STOPPED_NOTE } from "./stop.js"
import type { LoopConfig, RunResult, SerializedRunState, Tool } from "./types.js"

const registry = createCoreRegistry()
const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"
const SECRET = "boss-only-knows"

const deployTool: Tool = {
  name: "deploy",
  description: "上线",
  inputSchema: { type: "object" },
  needsApproval: true,
  execute: (input) => `已上线 ${JSON.stringify(input)}`,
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

/**
 * 进程 A：模型要上线，工具要审批 → 暂停。返回它交出去的状态（已是普通字符串，可放 URL）与共享的日志。
 * 进程 B 只拿到这两样东西。
 */
async function processA(opts: { secret?: string } = { secret: SECRET }) {
  const secret = opts.secret
  const log = new InMemoryEventLog()
  const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "deploy", { env: "prod" })] }])
  const cfg: LoopConfig = {
    sessionId: SESSION,
    log,
    lowering,
    model: MODEL,
    tools: [deployTool],
    systemPrompt: "你是运维",
    ...(secret !== undefined ? { secret } : {}),
  }
  const { result } = await drain(runLoop({ ...cfg, input: "上线到生产" }))
  if (result.status !== "paused") throw new Error(`期望 paused，得到 ${result.status}`)
  return { log, stateString: JSON.stringify(result.state), result, cfg }
}

/** 进程 B：全新的降级层实例与配置对象，只共享日志 */
function processB(log: InMemoryEventLog, overrides: Partial<LoopConfig> = {}): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    lowering: new ScriptedLowering([{ drafts: [say("上线完成")] }]),
    model: MODEL,
    tools: [deployTool],
    systemPrompt: "你是运维",
    secret: SECRET,
    ...overrides,
  }
}

describe("RunState：进程 A 暂停、进程 B 恢复", () => {
  it("状态小、可放 URL、已签名", async () => {
    const { stateString, result } = await processA()
    // D4 加了 modelDigest / pendingToolsDigest 两个摘要，仍远小于 URL 参数的常见上限
    expect(stateString.length).toBeLessThan(600)
    const state = JSON.parse(stateString) as SerializedRunState
    expect(state).toMatchObject({ v: 1, sessionId: SESSION, lastSeq: 6, pendingToolCallIds: ["c1"] })
    expect(state.sig).toMatch(/^[0-9a-f]{64}$/)
    expect(state.pendingDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(state.modelDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(state.pendingToolsDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(await verifyRunState(state, SECRET)).toBe(true)
    expect(await verifyRunState(state, "别的密钥")).toBe(false)
    expect(result.status === "paused" && result.reason).toBe("approval")
  })

  it("进程 B 带批准恢复：记 run_resumed 与 approval_decision，执行工具，跑到 done", async () => {
    const { log, stateString } = await processA()
    const before = (await all(log)).length

    const cfgB = processB(log, {
      resume: JSON.parse(stateString),
      decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
    })
    const { events, result } = await drain(runLoop(cfgB))
    expect(result).toEqual({ status: "done", sessionId: SESSION, lastSeq: 15 })

    const logged = await all(log)
    expect(types(logged.slice(before))).toEqual([
      // 续跑起步的工具表快照：每个 run 的第一条，在 run_resumed / approval_decision 之前
      "tools_bound",
      "run_resumed",
      "approval_decision",
      // deploy 是写工具（没声明 risk）：执行前先记"开始动手"
      "tool_started",
      "tool_result",
      // 批准说明与结果同批落（announceApprovals 缺省开）
      "system_note",
      "model_text",
      "budget_usage",
      "run_ended",
    ])
    const resumed = logged[before + 1] as CoreEventOf<"core.run_resumed">
    expect(resumed.payload).toEqual({ by: "boss" })
    expect(resumed.actor).toBe("host")
    const decision = logged[before + 2] as CoreEventOf<"core.approval_decision">
    expect(decision.payload).toEqual({ toolCallId: "c1", approved: true, by: "boss" })
    const res = logged[before + 4] as CoreEventOf<"core.tool_result">
    expect(res.payload).toMatchObject({
      isError: false,
      content: [{ type: "text", text: '已上线 {"env":"prod"}' }],
    })
    // 进程 B 也把新事件逐条 yield 出来了
    expect(events.map((e) => e.seq)).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15])
    // 模型看到的是干净的对话加一句批准说明：审批与暂停/恢复事件本身不可见
    const b = cfgB.lowering as ScriptedLowering
    expect(types(b.requests[0]?.events ?? [])).toEqual([
      "user_message",
      "tool_call",
      "tool_result",
      "system_note",
    ])
  })

  it("进程 B 拒绝：工具不执行，模型看到 isError 的结果", async () => {
    const { log, stateString } = await processA()
    const { result } = await drain(
      runLoop(
        processB(log, {
          resume: JSON.parse(stateString),
          decisions: [{ toolCallId: "c1", approved: false, by: "boss", reason: "先别" }],
        }),
      ),
    )
    expect(result.status).toBe("done")
    const res = (await all(log)).find((e) => e.type === "core.tool_result") as CoreEventOf<"core.tool_result">
    expect(res.payload.isError).toBe(true)
    expect(res.payload.content).toEqual([{ type: "text", text: "Approval denied: 先别" }])
  })

  it("恢复但没给结论：不重复发 approval_request，再次暂停并交出新状态", async () => {
    const { log, stateString } = await processA()
    const { result } = await drain(runLoop(processB(log, { resume: JSON.parse(stateString) })))
    expect(result.status).toBe("paused")
    if (result.status !== "paused") return
    expect(types(await all(log)).filter((t) => t === "approval_request")).toHaveLength(1)
    expect(result.state.lastSeq).toBeGreaterThan((JSON.parse(stateString) as SerializedRunState).lastSeq)
    expect(await verifyRunState(result.state, SECRET)).toBe(true)
  })

  it("不传 resume 只传 decisions 也行：宿主自己保证会话对得上", async () => {
    const { log } = await processA()
    const { result } = await drain(
      runLoop(processB(log, { decisions: [{ toolCallId: "c1", approved: true, by: "boss" }] })),
    )
    expect(result.status).toBe("done")
    expect(types(await all(log))).not.toContain("run_resumed")
  })
})

describe("RunState：恢复校验 fail-closed，拒绝发生在写日志之前", () => {
  async function expectReject(cfg: LoopConfig, code: RunStateError["code"]) {
    const before = (await all(cfg.log as InMemoryEventLog)).length
    await expect(drain(runLoop(cfg))).rejects.toMatchObject({ name: "RunStateError", code })
    expect((await all(cfg.log as InMemoryEventLog)).length).toBe(before)
  }

  it("改了 pending 列表 → bad_signature", async () => {
    const { log, stateString } = await processA()
    const state = JSON.parse(stateString) as SerializedRunState
    state.pendingToolCallIds = ["c2"]
    await expectReject(processB(log, { resume: state }), "bad_signature")
  })

  it("改了 lastSeq → bad_signature", async () => {
    const { log, stateString } = await processA()
    const state = JSON.parse(stateString) as SerializedRunState
    state.lastSeq = 3
    await expectReject(processB(log, { resume: state }), "bad_signature")
  })

  it("进程 B 密钥不同 → bad_signature", async () => {
    const { log, stateString } = await processA()
    await expectReject(processB(log, { resume: JSON.parse(stateString), secret: "另一把" }), "bad_signature")
  })

  it("去掉签名 → missing_signature；用正确密钥重新签回去又能过", async () => {
    const { log, stateString } = await processA()
    const { sig: _drop, ...unsigned } = JSON.parse(stateString) as SerializedRunState
    await expectReject(processB(log, { resume: unsigned as SerializedRunState }), "missing_signature")
    const resigned = await signRunState(unsigned as SerializedRunState, SECRET)
    const { result } = await drain(
      runLoop(
        processB(log, { resume: resigned, decisions: [{ toolCallId: "c1", approved: true, by: "boss" }] }),
      ),
    )
    expect(result.status).toBe("done")
  })

  it("状态属于别的会话 → session_mismatch", async () => {
    const { log, stateString } = await processA()
    const state = JSON.parse(stateString) as SerializedRunState
    await expectReject(processB(log, { resume: { ...state, sessionId: "s2" } }), "session_mismatch")
  })

  it("D4：加了别的工具、改了系统提示 → 放行（只守 pending 调用的工具与模型；工具增删由工具变化说明告诉模型）", async () => {
    const { log, stateString } = await processA()
    const extra: Tool = { name: "rollback", description: "", inputSchema: {}, execute: () => "" }
    const { result } = await drain(
      runLoop(
        processB(log, {
          resume: JSON.parse(stateString),
          tools: [deployTool, extra],
          systemPrompt: "你是财务",
          decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
        }),
      ),
    )
    expect(result.status).toBe("done")
    // 模型被告知多了 rollback
    const notes = (await all(log)).filter((e) => e.type === "core.system_note")
    expect(notes.some((e) => JSON.stringify(e.payload).includes("rollback"))).toBe(true)
  })

  it("D4：pending 调用的工具定义变了（schema / 描述 / 不在表里）→ config_mismatch 点名该工具；allowConfigDrift 放行", async () => {
    const { log, stateString } = await processA()
    const changed: Tool = { ...deployTool, inputSchema: { type: "object", required: ["env"] } }
    await expectReject(
      processB(log, { resume: JSON.parse(stateString), tools: [changed] }),
      "config_mismatch",
    )
    await expect(
      drain(runLoop(processB(log, { resume: JSON.parse(stateString), tools: [changed] }))),
    ).rejects.toThrow(/pending tool deploy/)
    await expectReject(
      processB(log, { resume: JSON.parse(stateString), tools: [{ ...deployTool, description: "下线" }] }),
      "config_mismatch",
    )
    await expectReject(processB(log, { resume: JSON.parse(stateString), tools: [] }), "config_mismatch")
    const { result } = await drain(
      runLoop(
        processB(log, {
          resume: JSON.parse(stateString),
          tools: [changed],
          allowConfigDrift: true,
          decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
        }),
      ),
    )
    expect(result.status).toBe("done")
  })

  it("D4：模型变了 → config_mismatch", async () => {
    const { log, stateString } = await processA()
    await expect(
      drain(
        runLoop(
          processB(log, { resume: JSON.parse(stateString), model: { provider: "scripted", id: "other" } }),
        ),
      ),
    ).rejects.toMatchObject({ code: "config_mismatch", message: expect.stringMatching(/model differs/) })
  })

  it("D4：没有两个新摘要的旧状态仍按 configHash 整体比对（兼容不破）", async () => {
    const { log, stateString } = await processA()
    const {
      sig: _s,
      modelDigest: _m,
      pendingToolsDigest: _p,
      ...old
    } = JSON.parse(stateString) as SerializedRunState
    const legacy = await signRunState(old as SerializedRunState, SECRET)
    const extra: Tool = { name: "rollback", description: "", inputSchema: {}, execute: () => "" }
    await expectReject(processB(log, { resume: legacy, tools: [deployTool, extra] }), "config_mismatch")
    await expectReject(processB(log, { resume: legacy, systemPrompt: "你是财务" }), "config_mismatch")
    const { result } = await drain(
      runLoop(
        processB(log, { resume: legacy, decisions: [{ toolCallId: "c1", approved: true, by: "boss" }] }),
      ),
    )
    expect(result.status).toBe("done")
  })

  it("D4：新摘要进签名材料——给合法旧状态塞新字段、从新状态删掉新字段或改其一，验签都失败", async () => {
    const { log, stateString } = await processA()
    const signed = JSON.parse(stateString) as SerializedRunState
    const { sig: _s, modelDigest: _m, pendingToolsDigest: _p, ...old } = signed
    const legacy = await signRunState(old as SerializedRunState, SECRET)
    expect(await verifyRunState(legacy, SECRET)).toBe(true)
    // 伪造：旧状态塞入新字段（想把校验从 configHash 换成更松的那条路）
    const forged = { ...legacy, modelDigest: signed.modelDigest, pendingToolsDigest: "0".repeat(64) }
    await expectReject(processB(log, { resume: forged as SerializedRunState }), "bad_signature")
    // 降级：从新状态删掉新字段，签名仍是新材料的
    const stripped = { ...old, sig: signed.sig }
    await expectReject(processB(log, { resume: stripped as SerializedRunState }), "bad_signature")
    await expectReject(
      processB(log, { resume: { ...signed, pendingToolsDigest: "1".repeat(64) } }),
      "bad_signature",
    )
    // 新字段类型不对 → malformed
    await expectReject(
      processB(log, { resume: { ...signed, modelDigest: 1 } as unknown as SerializedRunState }),
      "malformed",
    )
  })

  it("连到一份空日志 → log_behind", async () => {
    const { stateString } = await processA()
    await expectReject(processB(new InMemoryEventLog(), { resume: JSON.parse(stateString) }), "log_behind")
  })

  it("日志里的 pending 调用已被别人回填 → pending_mismatch", async () => {
    const { log, stateString } = await processA()
    const tailSeq = (await log.tail(SESSION, 1))[0]?.seq ?? 0
    await log.append([
      createCoreEvent(registry, {
        type: "core.tool_result",
        actor: "tool",
        sessionId: SESSION,
        seq: tailSeq + 1,
        payload: {
          toolCallId: "c1",
          name: "deploy",
          content: [{ type: "text", text: "手动" }],
          isError: false,
        },
      }),
    ])
    await expectReject(processB(log, { resume: JSON.parse(stateString) }), "pending_mismatch")
  })

  it("decisions 指向不在等待中的调用 → unknown_tool_call", async () => {
    const { log, stateString } = await processA()
    await expectReject(
      processB(log, {
        resume: JSON.parse(stateString),
        decisions: [{ toolCallId: "c9", approved: true, by: "boss" }],
      }),
      "unknown_tool_call",
    )
  })

  it("decisions 不能批一个从没发出审批请求的 pending 调用（全库审查 2026-11-25 #12）", async () => {
    // 工具批 [read, del(需审批)]：read 执行时普通中止 → paused(host)，del 留作 pending 但没有 approval_request
    const log = new InMemoryEventLog()
    const ac = new AbortController()
    const executed: string[] = []
    const read: Tool = {
      name: "read",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      execute: () => {
        executed.push("read")
        ac.abort()
        return "ok"
      },
    }
    const del: Tool = {
      name: "del",
      description: "",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: () => {
        executed.push("del")
        return "deleted"
      },
    }
    const cfg: LoopConfig = {
      sessionId: SESSION,
      log,
      lowering: new ScriptedLowering([
        { drafts: [callTool("r1", "read", {}), callTool("d1", "del", {})] },
        { drafts: [say("done")] },
      ]),
      model: MODEL,
      tools: [read, del],
      secret: SECRET,
    }
    const first = await drain(runLoop({ ...cfg, signal: ac.signal, input: "go" }))
    if (first.result.status !== "paused") throw new Error("expected paused")
    expect(types(await all(log))).not.toContain("approval_request")
    const before = (await all(log)).length
    await expectReject(
      { ...cfg, resume: first.result.state, decisions: [{ toolCallId: "d1", approved: true, by: "u" }] },
      "unknown_tool_call",
    )
    expect((await all(log)).length).toBe(before)
    expect(executed).toEqual(["read"])
    // 不带结论续跑：补跑时照常发审批请求，批准要等这一次
    const second = await drain(runLoop({ ...cfg, resume: first.result.state }))
    expect(second.result).toMatchObject({ status: "paused", reason: "approval" })
    expect(executed).toEqual(["read"])
  })

  it("同一请求里同一调用的两条结论整批拒（第一条落下后它就不在等审批了）", async () => {
    const { log, stateString } = await processA()
    await expectReject(
      processB(log, {
        resume: JSON.parse(stateString),
        decisions: [
          { toolCallId: "c1", approved: false, by: "boss" },
          { toolCallId: "c1", approved: true, by: "boss" },
        ],
      }),
      "unknown_tool_call",
    )
  })

  it("形状不对 → malformed", async () => {
    const { log } = await processA()
    await expectReject(processB(log, { resume: { v: 2 } as unknown as SerializedRunState }), "malformed")
  })

  it("没配密钥：状态不签名、恢复不验签（只适合可信环境）", async () => {
    const { log, stateString } = await processA({})
    const state = JSON.parse(stateString) as SerializedRunState
    expect(state.sig).toBeUndefined()
    const cfg = processB(log, {
      resume: state,
      decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
    })
    delete cfg.secret
    const { result } = await drain(runLoop(cfg))
    expect(result.status).toBe("done")
  })
})

describe("RunState 随 run_paused 进时间线（AdRate 建议 8）", () => {
  it("run_paused.payload.state 与 RunResult.state 逐字相同，lastSeq 就是这条事件自己的 seq；从日志取出照样能续跑", async () => {
    const { log, result } = await processA()
    if (result.status !== "paused") throw new Error("expected paused")
    const tail = (await all(log)).at(-1) as CoreEventOf<"core.run_paused">
    expect(tail.type).toBe("core.run_paused")
    expect(tail.payload).toEqual({
      reason: "approval",
      state: result.state,
      awaiting: [{ kind: "approval", toolCallId: "c1", name: "deploy", requestedAt: expect.any(Number) }],
    })
    expect(tail.seq).toBe(result.state.lastSeq)
    expect(pausedStateOf(tail)).toEqual(result.state)

    // 另一个进程只凭日志末尾拿到凭据（经 JSON 往返，与存储里读出来的一样）
    const fromLog = JSON.parse(JSON.stringify(pausedStateOf(tail))) as SerializedRunState
    const { result: resumed } = await drain(
      runLoop(
        processB(log, { resume: fromLog, decisions: [{ toolCallId: "c1", approved: true, by: "boss" }] }),
      ),
    )
    expect(resumed.status).toBe("done")
  })

  it("用户停止收尾：run_paused 照样带状态，pending 为空（与 live result 同口径）", async () => {
    const { log } = await processA()
    const { result } = await drain(runLoop(processB(log, { signal: AbortSignal.abort(new RunStop()) })))
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    if (result.status !== "paused") return
    const tail = (await all(log)).at(-1) as CoreEventOf<"core.run_paused">
    // note 是停止那一句（AdRate 建议 16：budget / host 中断的说明随暂停落库），停止不带原因码
    expect(tail.payload).toEqual({
      reason: "host",
      state: result.state,
      awaiting: [],
      stopped: true,
      stoppedBy: "user",
      note: STOPPED_NOTE,
    })
    expect(result.state.pendingToolCallIds).toEqual([])
  })

  it("maxTurns 兜底暂停：日志里的状态与 RunResult.state 相同，从日志取出可续跑", async () => {
    const log = new InMemoryEventLog()
    const ping: Tool = {
      name: "ping",
      description: "探活",
      inputSchema: {},
      risk: "low",
      execute: () => "pong",
    }
    const loop = (lowering: ScriptedLowering, extra: Partial<LoopConfig> = {}) =>
      runLoop({ sessionId: SESSION, log, lowering, model: MODEL, tools: [ping], secret: SECRET, ...extra })
    const busy = new ScriptedLowering([
      { drafts: [callTool("p1", "ping", {})] },
      { drafts: [callTool("p2", "ping", {})] },
    ])
    const { result } = await drain(loop(busy, { input: "一直探", maxTurns: 1 }))
    expect(result).toMatchObject({ status: "paused", reason: "budget" })
    if (result.status !== "paused") return
    const tail = (await all(log)).at(-1)
    expect(tail?.seq).toBe(result.state.lastSeq)
    expect(pausedStateOf(tail)).toEqual(result.state)
    const fromLog = JSON.parse(JSON.stringify(pausedStateOf(tail))) as SerializedRunState
    const { result: resumed } = await drain(
      loop(new ScriptedLowering([{ drafts: [say("好了")] }]), { resume: fromLog }),
    )
    expect(resumed.status).toBe("done")
  })

  it("宿主中止（非用户停止）：pending 留着，日志里的状态可续跑并批准执行", async () => {
    const { log } = await processA()
    const { result } = await drain(runLoop(processB(log, { signal: AbortSignal.abort() })))
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    if (result.status !== "paused") return
    const tail = (await all(log)).at(-1)
    expect(pausedStateOf(tail)).toEqual(result.state)
    expect(result.state.pendingToolCallIds).toEqual(["c1"])
    const fromLog = JSON.parse(JSON.stringify(pausedStateOf(tail))) as SerializedRunState
    const { result: resumed } = await drain(
      runLoop(
        processB(log, { resume: fromLog, decisions: [{ toolCallId: "c1", approved: true, by: "boss" }] }),
      ),
    )
    expect(resumed.status).toBe("done")
  })

  it("pausedStateOf：不是 run_paused、没带 state、state 形状坏、没有事件 → undefined", () => {
    const at = 0
    const mk = (type: "core.run_paused" | "core.run_resumed", payload: Record<string, unknown>) =>
      ({ id: "e", sessionId: SESSION, seq: 1, at, type, actor: "system", schemaVersion: 1, payload }) as Event
    expect(pausedStateOf(undefined)).toBeUndefined()
    expect(pausedStateOf(mk("core.run_resumed", { state: { v: 1 } }))).toBeUndefined()
    expect(pausedStateOf(mk("core.run_paused", { reason: "approval" }))).toBeUndefined()
    expect(pausedStateOf(mk("core.run_paused", { reason: "approval", state: { v: 2 } }))).toBeUndefined()
  })
})
