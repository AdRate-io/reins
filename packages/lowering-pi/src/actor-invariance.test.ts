/**
 * user_message 的写入者（actor）不改变模型看到的内容，信任才改变（2026-12-07 查自己的会话方案第七节；可信通道后长相按信任定）：
 * actor 换了、trust 不变时交给 pi-ai 的 context 逐字相同；model 信任的任务（asTool 子代理老日志与分支任务同形）进 relayed 框。
 */
import { createCoreEvent, createCoreRegistry, type Event, frameSuffixOf } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { PiAiLowering } from "./pi-lowering.js"

const registry = createCoreRegistry()

type Variant = "user" | "host-principal" | "subagent" | "subagent-meta"

function timeline(variant: Variant): Event[] {
  const task =
    variant === "user"
      ? { actor: "user" as const, trust: "principal" as const }
      : variant === "host-principal"
        ? { actor: "host" as const, trust: "principal" as const, provenance: { source: "host.relay" } }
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

describe("pi 版：user_message 的写入者不改变 context，信任才改变", () => {
  for (const model of [
    { provider: "anthropic", id: "claude-opus-5" },
    { provider: "openai", id: "gpt-5.4" },
  ]) {
    it(`${model.provider}：同一信任、不同写入者的 context 逐字相同；model 信任的任务进 relayed 框`, () => {
      const lowering = new PiAiLowering({ apiKey: () => "k" })
      // systemNoteMark 每请求随机，只比 context
      const ctx = (v: Variant) =>
        JSON.stringify(
          (lowering.toRequest({ events: timeline(v), model }).payload as { context: unknown }).context,
        )
      expect(ctx("host-principal")).toBe(ctx("user"))
      expect(ctx("user")).toContain(JSON.stringify("check the Q4 budget"))
      const sfx = frameSuffixOf({ id: "e1" })
      expect(ctx("subagent")).toContain(
        JSON.stringify(`<relayed-${sfx} source="subagent.task">\ncheck the Q4 budget\n</relayed-${sfx}>`),
      )
      // 任务带 payload.meta（委派身份）时 context 逐字不变：meta 不进模型上下文
      expect(ctx("subagent-meta")).toBe(ctx("subagent"))
    })
  }
})
