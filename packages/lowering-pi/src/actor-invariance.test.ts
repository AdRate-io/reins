/**
 * user_message 的写入者不改变模型看到的内容（2026-12-07，查自己的会话方案第七节）：pi 版只看 trust === "untrusted"
 * 决定包不包标记，asTool 子代理任务（已移除，老日志与分支任务同形）改记 actor model + trust model + provenance 后，交给 pi-ai 的 context 逐字相同。
 */
import { createCoreEvent, createCoreRegistry, type Event } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { PiAiLowering } from "./pi-lowering.js"

const registry = createCoreRegistry()

function timeline(variant: "user" | "subagent" | "subagent-meta"): Event[] {
  const task =
    variant === "user"
      ? { actor: "user" as const, trust: "principal" as const }
      : {
          actor: "model" as const,
          trust: "model" as const,
          provenance: { source: "subagent.task", ref: "parent-1" },
        }
  return [
    createCoreEvent(registry, {
      type: "core.user_message",
      payload: {
        content: [{ type: "text", text: "check the Q4 budget" }],
        // asTool 委派身份（2026-12-12）：读侧记录，不进模型上下文
        ...(variant === "subagent-meta" ? { meta: { parentToolCallId: "p1" } } : {}),
      },
      sessionId: "s1",
      seq: 1,
      at: 1,
      id: "e1",
      ...task,
    }),
    createCoreEvent(registry, {
      type: "core.tool_call",
      payload: { toolCallId: "c1", name: "lookup", args: { q: "Q4" } },
      actor: "model",
      sessionId: "s1",
      seq: 2,
      at: 2,
      id: "e2",
    }),
    createCoreEvent(registry, {
      type: "core.tool_result",
      payload: {
        toolCallId: "c1",
        name: "lookup",
        content: [{ type: "text", text: "42,000" }],
        isError: false,
      },
      actor: "tool",
      sessionId: "s1",
      seq: 3,
      at: 3,
      id: "e3",
    }),
  ]
}

describe("pi 版：user_message 的写入者不改变 context", () => {
  for (const model of [
    { provider: "anthropic", id: "claude-opus-5" },
    { provider: "openai", id: "gpt-5.4" },
  ]) {
    it(`${model.provider}：两种写入者的 context 逐字相同`, () => {
      const lowering = new PiAiLowering({ apiKey: () => "k" })
      // systemNoteMark 每请求随机，只比 context
      const ctx = (v: "user" | "subagent" | "subagent-meta") =>
        JSON.stringify(
          (lowering.toRequest({ events: timeline(v), model }).payload as { context: unknown }).context,
        )
      expect(ctx("subagent")).toBe(ctx("user"))
      expect(ctx("user")).toContain("check the Q4 budget")
      // 任务带 payload.meta（委派身份）时 context 逐字不变：meta 不进模型上下文
      expect(ctx("subagent-meta")).toBe(ctx("subagent"))
    })
  }
})
