/**
 * `ToRequestInput.rootEventId`：完整日志第一条事件的 id（会话标识方案）。
 * 主会话的每个 run 与它的 fork 分支相同、新会话不同；整理、裁剪、Socket 换视图都不改它。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import { createCoreEvent } from "../events/create.js"
import { createCoreRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, say } from "../testing/scripted-lowering.js"
import { forkSession } from "./fork.js"
import { runLoop } from "./run-loop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const registry = createCoreRegistry()
const add = defineTool<{ a: number; b: number }>({
  name: "add",
  risk: "low",
  description: "两数相加",
  inputSchema: { type: "object" },
  execute: ({ a, b }) => a + b,
})

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}
async function all(log: InMemoryEventLog, sessionId: string): Promise<Event[]> {
  const out: Event[] = []
  for await (const e of log.read(sessionId)) out.push(e)
  return out
}
const reply = (text = "好") => new ScriptedLowering([{ drafts: [say(text)] }])
const run = (log: InMemoryEventLog, sessionId: string, lowering: ScriptedLowering, extra = {}) =>
  drain(runLoop({ log, sessionId, lowering, model: MODEL, input: "你好", ...extra } as LoopConfig))
const roots = (lowering: ScriptedLowering) => lowering.requests.map((r) => r.rootEventId)

describe("rootEventId", () => {
  it("新会话首个请求就有，等于日志 seq 1 的 id；同一 run 的后续轮次与第二个 run 都不变", async () => {
    const log = new InMemoryEventLog()
    const first = new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 1, b: 2 })] },
      { drafts: [say("3")] },
    ])
    await run(log, "s1", first, { tools: [add] })
    const second = reply()
    await run(log, "s1", second, { tools: [add] })
    const root = (await all(log, "s1"))[0]
    expect(root?.seq).toBe(1)
    expect(roots(first)).toEqual([root?.id, root?.id])
    expect(roots(second)).toEqual([root?.id])
  })

  it("阈值整理之后不变：视图第一条已换成摘要，标识仍是 seq 1 的 id", async () => {
    const log = new InMemoryEventLog()
    const filler = "很长的历史。".repeat(50)
    await log.append(
      [1, 2, 3, 4].map((seq) =>
        createCoreEvent(registry, {
          type: seq % 2 === 1 ? "core.user_message" : "core.model_text",
          actor: seq % 2 === 1 ? "user" : "model",
          sessionId: "s1",
          seq,
          payload: seq % 2 === 1 ? { content: [{ type: "text", text: filler }] } : { text: filler },
        } as never),
      ),
    )
    const lowering = new ScriptedLowering([{ drafts: [say("好")] }], { capabilities: { contextWindow: 800 } })
    await run(log, "s1", lowering)
    const root = (await all(log, "s1"))[0]
    expect(lowering.requests[0]?.events[0]?.type).toBe("core.compaction")
    expect(roots(lowering)).toEqual([root?.id])
  })

  it("beforeModel 换掉整个视图时不变", async () => {
    const log = new InMemoryEventLog()
    await run(log, "s1", reply())
    const lowering = reply()
    await run(log, "s1", lowering, { sockets: [{ beforeModel: () => ({ events: [] }) }] })
    expect(lowering.requests[0]?.events).toEqual([])
    expect(roots(lowering)).toEqual([(await all(log, "s1"))[0]?.id])
  })

  it("forkSession 出的分支与主会话相同，新会话不同", async () => {
    const log = new InMemoryEventLog()
    const main = reply()
    await run(log, "main", main)
    const { toSessionId } = await forkSession(log, { fromSessionId: "main", atSeq: 3 })
    const branch = reply()
    await run(log, toSessionId, branch)
    const other = reply()
    await run(log, "other", other)
    expect(roots(main)[0]).toEqual(expect.any(String))
    expect(roots(branch)).toEqual(roots(main))
    expect(roots(other)[0]).toEqual(expect.any(String))
    expect(roots(other)).not.toEqual(roots(main))
  })
})
