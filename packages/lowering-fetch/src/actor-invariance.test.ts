/**
 * user_message 的长相只由信任决定，不由 actor 决定（2026-12-07 查自己的会话方案第七节；2026-12-15 可信通道起
 * model 一档进 relayed 框）：同一 trust 的消息换了写入者，三条线的请求体逐字相同；payload.meta 不进模型上下文。
 * asTool 子代理任务（已移除，老日志与分支任务同形）记 actor model + trust model + provenance subagent.task，
 * 模型看到的是带来源的 relayed 框——转述的任务，不是用户本人的话。
 */
import { createCoreEvent, createCoreRegistry, type Event, frameSuffixOf } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { FetchLowering } from "./lowering.js"
import type { FetchApi, FetchModel } from "./models.js"

const registry = createCoreRegistry()
const APIS: FetchApi[] = ["openai-chat", "anthropic-messages", "openai-responses"]

const model = (api: FetchApi): FetchModel => ({
  provider: "acme",
  id: `m-${api}`,
  api,
  baseUrl: "https://acme.invalid/v1",
  contextWindow: 100_000,
  maxOutputTokens: 1000,
  reasoning: false,
  images: true,
})

/** 一段时间线：第一条用户消息的写入者按 variant 不同，其余逐字相同 */
type Variant = "user" | "host-principal" | "subagent" | "subagent-meta"

function timeline(variant: Variant): Event[] {
  const task =
    variant === "user"
      ? { actor: "user" as const, trust: "principal" as const }
      : variant === "host-principal"
        ? { actor: "host" as const, trust: "principal" as const }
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
    createCoreEvent(registry, {
      type: "core.model_text",
      payload: { text: "The budget is 42,000." },
      actor: "model",
      sessionId: "s1",
      seq: 4,
      at: 4,
      id: "e4",
    }),
  ]
}

describe("user_message 的长相只由信任决定", () => {
  for (const api of APIS) {
    it(`${api}：同为 principal 时 actor user 与 actor host 的请求体逐字相同；model 信任的任务进带来源的 relayed 框`, () => {
      const m = model(api)
      const lowering = new FetchLowering({ messageTimes: false, apiKey: () => "k", models: [m] })
      const body = (v: Variant) =>
        JSON.stringify(
          (
            lowering.toRequest({ events: timeline(v), model: { provider: m.provider, id: m.id } })
              .payload as {
              body: unknown
            }
          ).body,
        )
      expect(body("host-principal")).toBe(body("user"))
      expect(body("user")).toContain('"check the Q4 budget"')
      const suffix = frameSuffixOf({ id: "e1" })
      expect(body("subagent")).toContain(
        JSON.stringify(
          `<relayed-${suffix} source="subagent.task">\ncheck the Q4 budget\n</relayed-${suffix}>`,
        ),
      )
      // 任务带 payload.meta（委派身份）时请求体逐字不变：meta 不进模型上下文
      expect(body("subagent-meta")).toBe(body("subagent"))
    })
  }
})
