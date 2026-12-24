/**
 * 脑子模块按 README 推荐顺序整套同装的集成用例（全库审查 2026-11-25 #70）。
 *
 * 各模块的单测各管各的；这里锁住"装在一起时的顺序约定"与跨 run 的停止 / 续跑场景，
 * 改动 ctx.timeline 语义、Socket 顺序或 approval 管线时由它拦下回归：
 * haltOnFailure → handoff → stopAfter → compact → budget → pins → lazyTools → approval。
 */
import {
  type CoreEvent,
  type Event,
  InMemoryBlobStore,
  InMemoryEventLog,
  type LoopConfig,
  MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT,
  type ReadOptions,
  type RunResult,
  RunStop,
  runLoop,
  type Tool,
  type ToolResultEvent,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { approval, type PolicyCall } from "./approval/index.js"
import { budget } from "./budget/index.js"
import { compact } from "./compact/index.js"
import { haltOnFailure } from "./halt-on-failure/index.js"
import { handoff } from "./handoff/index.js"
import { lazyTools, TOOL_FIND_TOOL_NAME } from "./lazy-tools/index.js"
import { perception } from "./perception/index.js"
import { pins } from "./pins/index.js"
import { spill } from "./spill/index.js"
import { stopAfter } from "./stop-after/index.js"

const SESSION = "s1"
const MODEL = { provider: "scripted", id: "scripted" }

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

const resultOf = (events: readonly CoreEvent[], toolCallId: string) =>
  events.find(
    (e): e is ToolResultEvent => e.type === "core.tool_result" && e.payload.toolCallId === toolCallId,
  ) as ToolResultEvent
const textOf = (r: ToolResultEvent) =>
  r.payload.content.map((p) => (p.type === "text" ? p.text : "")).join("")

const tool = (name: string, extra: Partial<Tool> = {}): Tool => ({
  name,
  description: `Tool ${name}.`,
  inputSchema: { type: "object" },
  execute: () => `${name} ran`,
  ...extra,
})

/** README 推荐的完整顺序；每次 run 新建实例（模拟换进程续跑，内存里没有上一个 run 的状态） */
const stack = () => [
  haltOnFailure({ applies: (_call, t) => t?.risk !== "low" }),
  handoff(),
  stopAfter({ tools: ["end_run"] }),
  compact(),
  budget({ limits: { turns: 30 } }),
  pins(),
  lazyTools({ warn: () => {} }),
  approval({
    ask: [
      {
        id: "deploy-gate",
        match: (c: PolicyCall) => c.name === "deploy",
        summary: (c: PolicyCall) => `deploy to ${(c.args as { env: { name: string } }).env.name}`,
      },
    ],
  }),
]

const tools = () => [
  tool("greet", { risk: "low" }),
  tool("end_run", { risk: "low" }),
  tool("deploy", { risk: "high" }),
  tool("ads_disable", { lazy: true, risk: "high" }),
]

/**
 * 同一会话跨多次 run 时传同一个 clock：每次新建 deterministic() 会让事件 id 从 id1 重新编号、at 回退，
 * 同一日志里撞号，按 id 判定的逻辑（supersedes、pinsKept）会误判
 */
function config(
  lowering: ScriptedLowering,
  log: InMemoryEventLog,
  extra: Partial<LoopConfig> = {},
  clock: ReturnType<typeof deterministic> = deterministic(),
): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    lowering,
    model: MODEL,
    tools: tools(),
    sockets: stack(),
    ...clock,
    ...extra,
  }
}

describe("脑子模块整套同装（README 推荐顺序）", () => {
  it("未取回的菜单工具被 lazyTools 拦下指向 tool_find，摘要函数抛错按 deny 收口，run 照常结束", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c0", "ads_disable", {})] },
      { drafts: [callTool("c1", "deploy", { env: null })] },
      { drafts: [say("好")] },
    ])
    const { result } = await drain(runLoop(config(lowering, log, { input: "开始" })))
    expect(result.status).toBe("done")
    const events = await all(log)
    expect(textOf(resultOf(events, "c0"))).toContain(TOOL_FIND_TOOL_NAME)
    const denied = resultOf(events, "c1")
    expect(denied.payload.isError).toBe(true)
    expect(textOf(denied)).toContain("deploy-gate")
    expect(events.some((e) => e.type === "core.approval_request")).toBe(false)
  })

  it("交接与要审批的调用同批 → 暂停 → 用户停止 → 新消息只得到文字回复：不兑现旧交接", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("h1", "handoff", { summary: "Hand over.", nextSteps: ["a"] }),
          callTool("d1", "deploy", { env: { name: "prod" } }),
        ],
      },
      { drafts: [say("好，换个事")] },
    ])
    const clock = deterministic()
    const first = await drain(runLoop(config(lowering, log, { input: "上线" }, clock)))
    expect(first.result.status).toBe("paused")
    const ac = new AbortController()
    ac.abort(new RunStop("user"))
    const stopped = await drain(runLoop(config(lowering, log, { signal: ac.signal }, clock)))
    expect(stopped.result.status).toBe("paused")
    const third = await drain(runLoop(config(lowering, log, { input: "算了，换个事" }, clock)))
    expect(third.result.status).toBe("done")
    const events = await all(log)
    expect(events.some((e) => e.type === "core.handoff")).toBe(false)
    // 三次 run 共用一个时钟：同一会话里事件 id 不撞号
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length)
  })
})

describe("参数没解成 JSON 对象的调用（Onkeep 建议 6，机制在 core 的 malformed-arguments.test.ts）", () => {
  const CUT = '{"env":{"name":"pr'

  it("approval() 要问人的工具：不拿半截参数问人，直接回执，run 走到 done", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("d1", "deploy", CUT)] },
      { drafts: [say("我重发")] },
    ])
    const { result } = await drain(
      runLoop(config(lowering, log, { input: "上线", sockets: [approval({ ask: ["deploy"] })] })),
    )
    expect(result.status).toBe("done")
    const events = await all(log)
    expect(textOf(resultOf(events, "d1"))).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
    expect(events.some((e) => e.type === "core.approval_request")).toBe(false)
  })

  it("haltOnFailure 把它当一条失败：同批后面的调用被拦下，没有执行", async () => {
    const log = new InMemoryEventLog()
    const ran: string[] = []
    const lowering = new ScriptedLowering([
      { drafts: [callTool("d1", "deploy", CUT), callTool("d2", "deploy", { env: { name: "prod" } })] },
      { drafts: [say("我重发")] },
    ])
    const deploy = tool("deploy", {
      risk: "high",
      execute: () => {
        ran.push("deploy")
        return "ok"
      },
    })
    await drain(
      runLoop(config(lowering, log, { input: "上线", tools: [deploy], sockets: [haltOnFailure()] })),
    )
    const events = await all(log)
    expect(ran).toEqual([])
    expect(textOf(resultOf(events, "d1"))).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
    expect(textOf(resultOf(events, "d2"))).toContain("Tool call blocked")
  })
})

describe("事件对象一次运行内共用（Onkeep 建议 7，机制在 core 的 incremental-read.test.ts）", () => {
  const deepFreeze = <T>(value: T): T => {
    if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
      Object.freeze(value)
      for (const v of Object.values(value)) deepFreeze(v)
    }
    return value
  }
  class FrozenLog extends InMemoryEventLog {
    override async *read(sessionId: string, opts?: ReadOptions) {
      for await (const e of super.read(sessionId, opts)) yield deepFreeze(e)
    }
  }

  it("推荐默认的模块都不就地改事件：读出的事件深度冻结，跑完一段含钉住、折叠、外溢的会话", async () => {
    const log = new FrozenLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("g1", "greet", {}), callTool("p1", "pin", { text: "先跑预发" })] },
      { drafts: [callTool("b1", "big", {})] },
      { drafts: [callTool("k1", "compact", { summary: "打过招呼、看过大表。", keep: [] })] },
      { drafts: [callTool("g2", "greet", {})] },
      { drafts: [say("好了")] },
    ])
    const { result } = await drain(
      runLoop(
        config(lowering, log, {
          input: "开始",
          blobs: new InMemoryBlobStore(),
          tools: [...tools(), tool("big", { risk: "low", execute: () => "x".repeat(200_000) })],
          sockets: [
            perception(),
            compact(),
            pins({ pins: ["上线前先问我"] }),
            spill(),
            budget({ limits: { turns: 30 } }),
            approval({ ask: ["deploy"] }),
          ],
        }),
      ),
    )
    expect(result.status).toBe("done")
    const events = await all(log)
    // 三种机制都真的发生过，否则这条什么也没证明；冻结后的写入在严格模式下抛错，会落成 core.error 或失败的结果
    expect(events.some((e) => e.type === "core.compaction")).toBe(true)
    expect(
      events.some((e) => e.type === "core.system_note" && e.payload.kind === "pin" && e.actor === "model"),
    ).toBe(true)
    expect(textOf(resultOf(events, "b1")).length).toBeLessThan(200_000)
    expect(events.filter((e) => e.type === "core.error")).toEqual([])
    expect(events.filter((e) => e.type === "core.tool_result" && e.payload.isError === true)).toEqual([])
  })
})
