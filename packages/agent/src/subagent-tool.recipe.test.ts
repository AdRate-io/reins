/**
 * 同步专家配方（agent README "Delegating work"）的可执行版本：离线一次性脚本里把一个 agent 包成工具。
 * 库里的同步子代理 asTool 已于 2026-12-15 移除；交出去的活在产品里走 brain 的 `branches()`，这份只给离线脚本照抄。
 * 配方本体与 README 逐字一致，由结构守门 scripts/structure/readme-recipes.test.ts 机械比对。
 */
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import {
  type Agent,
  type CoreEventOf,
  createAgent,
  defineTool,
  type Event,
  memoryStore,
  type RunResult,
  RunStop,
  STOPPED_IN_PROGRESS_TEXT,
  type Tool,
} from "./index.js"

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----
function expertTool(expert: Agent, name: string, description: string): Tool {
  return defineTool<{ task: string }>({
    name,
    description,
    inputSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
    risk: "low",
    async execute({ task }, ctx) {
      const run = expert.run({
        input: task,
        ...(ctx.principal ? { principal: ctx.principal } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}), // the expert stops with the parent
      })
      let answer = ""
      let step = await run.next()
      while (!step.done) {
        if (step.value.type === "core.model_text") answer = (step.value.payload as { text: string }).text
        step = await run.next()
      }
      // aborted: let the loop record it (a stop as stopped, a dropped connection as a call to replay)
      if (step.value.status === "paused") ctx.signal?.throwIfAborted()
      const outcome = { childSessionId: step.value.sessionId, status: step.value.status, answer }
      return {
        content: [{ type: "text", text: JSON.stringify(outcome) }],
        isError: step.value.status !== "done",
      }
    },
  })
}
// ---- 配方本体结束 ----

const MODEL = { provider: "scripted", id: "scripted" }

function agentOf(script: ScriptedTurn[] | ((turn: number) => ScriptedTurn), tools: Tool[] = []): Agent {
  const lowering = new ScriptedLowering(typeof script === "function" ? (_i, turn) => script(turn) : script)
  return createAgent({ model: { model: MODEL, lowering }, store: memoryStore(), tools })
}

async function drain(agent: Agent, opts: Parameters<Agent["run"]>[0]) {
  const events: Event[] = []
  const gen = agent.run(opts)
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value as RunResult }
    events.push(step.value)
  }
}

const resultOf = (events: readonly Event[]) =>
  (events.find((e) => e.type === "core.tool_result") as CoreEventOf<"core.tool_result">).payload

const textOf = (payload: { content: { type: string; text?: string }[] }) => payload.content[0]?.text ?? ""

describe("README 配方：离线脚本里的同步专家", () => {
  it("专家做完：父结果是带子会话 id 与答案的 JSON；子会话独立", async () => {
    const expert = agentOf([{ drafts: [say("Sell J-201 first.")] }])
    const lead = agentOf(
      [{ drafts: [callTool("p1", "ask_analyst", { task: "Which SKU?" })] }, { drafts: [say("Done.")] }],
      [expertTool(expert, "ask_analyst", "Ask the inventory analyst.")],
    )
    const { events, result } = await drain(lead, { input: "go" })
    expect(result.status).toBe("done")
    const payload = resultOf(events)
    expect(payload.isError).toBe(false)
    const outcome = JSON.parse(textOf(payload)) as { childSessionId: string; status: string; answer: string }
    expect(outcome).toMatchObject({ status: "done", answer: "Sell J-201 first." })
    expect(outcome.childSessionId).not.toBe(result.sessionId)
  })

  it("专家停在审批上：不冒泡，以 isError 结果交还父模型", async () => {
    const risky = defineTool<Record<string, never>>({
      name: "delete_all",
      description: "",
      inputSchema: {},
      needsApproval: true,
      execute: () => "deleted",
    })
    const expert = agentOf([{ drafts: [callTool("c1", "delete_all", {})] }], [risky])
    const lead = agentOf(
      [
        { drafts: [callTool("p1", "ask_analyst", { task: "Clean up" })] },
        { drafts: [say("It needs approval.")] },
      ],
      [expertTool(expert, "ask_analyst", "Ask the inventory analyst.")],
    )
    const { events, result } = await drain(lead, { input: "go" })
    expect(result.status).toBe("done")
    const payload = resultOf(events)
    expect(payload.isError).toBe(true)
    expect(JSON.parse(textOf(payload))).toMatchObject({ status: "paused" })
  })

  it("断线（非停止的中止）：父不落结果、调用留作 pending，恢复后补跑、专家重新作答", async () => {
    const ac = new AbortController()
    const lookup = defineTool<Record<string, never>>({
      name: "lookup",
      description: "",
      inputSchema: {},
      risk: "low",
      execute: () => "data",
    })
    const expert = agentOf(
      (turn) => {
        if (turn === 0) {
          ac.abort(new Error("connection lost"))
          return { drafts: [callTool("k1", "lookup", {})] }
        }
        return { drafts: [say("Sell J-201 first.")] }
      },
      [lookup],
    )
    const lead = agentOf(
      [{ drafts: [callTool("p1", "ask_analyst", { task: "Which SKU?" })] }, { drafts: [say("Done.")] }],
      [expertTool(expert, "ask_analyst", "Ask the inventory analyst.")],
    )
    const first = await drain(lead, { input: "go", signal: ac.signal })
    expect(first.result).toMatchObject({ status: "paused", reason: "host" })
    expect(first.events.some((e) => e.type === "core.tool_result")).toBe(false)

    const second = await drain(lead, { sessionId: first.result.sessionId })
    expect(second.result.status).toBe("done")
    expect(JSON.parse(textOf(resultOf(second.events)))).toMatchObject({
      status: "done",
      answer: "Sell J-201 first.",
    })
  })

  it("父被用户停止：专家随之停下，父的这次调用落停止口径的'做了一半'", async () => {
    const ac = new AbortController()
    const lookup = defineTool<Record<string, never>>({
      name: "lookup",
      description: "",
      inputSchema: {},
      risk: "low",
      execute: () => "data",
    })
    // 专家第一轮刚要查数据时，用户停了父
    const expert = agentOf(
      (turn) => {
        ac.abort(new RunStop())
        return turn === 0 ? { drafts: [callTool("k1", "lookup", {})] } : { drafts: [say("unreachable")] }
      },
      [lookup],
    )
    const lead = agentOf(
      [{ drafts: [callTool("p1", "ask_analyst", { task: "Which SKU?" })] }],
      [expertTool(expert, "ask_analyst", "Ask the inventory analyst.")],
    )
    const { events, result } = await drain(lead, { input: "go", signal: ac.signal })
    expect(result).toMatchObject({ status: "paused", reason: "host" })
    const payload = resultOf(events)
    expect(payload.isError).toBe(true)
    expect(textOf(payload)).toBe(STOPPED_IN_PROGRESS_TEXT)
  })
})
