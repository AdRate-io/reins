import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import {
  type BoundModel,
  createAgent,
  defineTool,
  InMemoryRunLease,
  InMemoryRunRegistry,
  memoryStore,
  rawEncoder,
  USER_DELIVERY_SOURCE,
} from "./index.js"

const add = defineTool<{ a: number; b: number }>({
  name: "add",
  description: "两数相加",
  // 纯计算、只读：可重放，不写 tool_started
  risk: "low",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
  execute: ({ a, b }) => a + b,
})

function scripted(): BoundModel {
  return {
    model: { provider: "scripted", id: "scripted" },
    lowering: new ScriptedLowering([
      { drafts: [callTool("c1", "add", { a: 2, b: 3 })] },
      { drafts: [say("答案是 5")] },
    ]),
  }
}

const frames = (text: string) =>
  text
    .split("\n\n")
    .filter(Boolean)
    .map((b) => b.split("\n").find((l) => l.startsWith("data: ")))
    .filter((l): l is string => l !== undefined)
    .map((l) => JSON.parse(l.slice(6)) as { type: string })

describe("createAgent", () => {
  it("handler 缺省 AG-UI 编码：POST 一次拿到 RUN_STARTED … RUN_FINISHED", async () => {
    const agent = createAgent({
      model: scripted(),
      tools: [add],
      store: memoryStore(),
      handler: { heartbeatMs: 0 },
    })
    const res = await agent.handler(
      new Request("http://t/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "2+3" }),
      }),
    )
    expect(res.status).toBe(200)
    const types = frames(await res.text()).map((f) => f.type)
    expect(types[0]).toBe("RUN_STARTED")
    expect(types.at(-1)).toBe("RUN_FINISHED")
    expect(types).toContain("TOOL_CALL_RESULT")
  })

  it("handler 选项可覆盖编码：推原始事件", async () => {
    const agent = createAgent({
      model: scripted(),
      tools: [add],
      store: memoryStore(),
      handler: { heartbeatMs: 0, encode: () => rawEncoder },
    })
    const res = await agent.handler(
      new Request("http://t/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "2+3" }),
      }),
    )
    const text = await res.text()
    expect(text).toContain("event: start")
    expect(text).toContain('"type":"core.tool_call"')
  })

  it("handler.maxBodyBytes 经 createAgent 透传：超限 413（H7）", async () => {
    const agent = createAgent({
      model: scripted(),
      tools: [add],
      store: memoryStore(),
      handler: { heartbeatMs: 0, maxBodyBytes: 64 },
    })
    const res = await agent.handler(
      new Request("http://t/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "x".repeat(100) }),
      }),
    )
    expect(res.status).toBe(413)
    expect(await res.json()).toMatchObject({ error: "payload_too_large" })
  })

  it("handler.onEvent 经 createAgent 透传：HTTP 路径的每条事件都能旁路观测", async () => {
    const seen: string[] = []
    const agent = createAgent({
      model: scripted(),
      tools: [add],
      store: memoryStore(),
      handler: { heartbeatMs: 0, onEvent: (e, input) => void seen.push(`${input.sessionId}:${e.type}`) },
    })
    const res = await agent.handler(
      new Request("http://t/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s1", input: "2+3" }),
      }),
    )
    await res.text()
    expect(seen[0]).toBe("s1:core.tools_bound")
    expect(seen).toContain("s1:core.tool_result")
    expect(seen.at(-1)).toBe("s1:core.run_ended")
  })

  it("handler.midRunInput 经 createAgent 透传：进行中 POST 回 202，缺省 AG-UI 编码下 TEXT_MESSAGE_START 带出 deliveryId", async () => {
    let release!: () => void
    const released = new Promise<void>((r) => {
      release = r
    })
    let entered!: () => void
    const inTool = new Promise<void>((r) => {
      entered = r
    })
    const wait = defineTool<Record<string, never>>({
      name: "wait",
      description: "等闸门",
      risk: "low",
      inputSchema: { type: "object" },
      execute: async () => {
        entered()
        await released
        return "放行"
      },
    })
    const agent = createAgent({
      model: {
        model: { provider: "scripted", id: "scripted" },
        lowering: new ScriptedLowering([{ drafts: [callTool("c1", "wait", {})] }, { drafts: [say("好的")] }]),
      },
      tools: [wait],
      store: memoryStore(),
      handler: { heartbeatMs: 0, midRunInput: true },
    })
    const post = (body: unknown) =>
      agent.handler(
        new Request("http://t/agent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    const starter = await post({ sessionId: "s1", input: "查一下" })
    const text = starter.text()
    await inTool
    const queued = await post({ sessionId: "s1", input: "只看 A", deliveryId: "d1" })
    expect(queued.status).toBe(202)
    expect(await queued.json()).toEqual({ status: "queued", sessionId: "s1", deliveryId: "d1" })
    release()
    const starts = frames(await text).filter((f) => f.type === "TEXT_MESSAGE_START") as unknown as {
      role: string
      metadata: { reins: { provenance?: { source: string; ref?: string } } }
    }[]
    expect(starts.filter((f) => f.role === "user").map((f) => f.metadata.reins.provenance)).toEqual([
      undefined,
      { source: USER_DELIVERY_SOURCE, ref: "d1" },
    ])
  })

  it("run()：不经 HTTP 直接跑，缺省新建会话，事件都落在 store.log 里", async () => {
    const store = memoryStore()
    const agent = createAgent({ model: scripted(), tools: [add], store })
    const gen = agent.run({ input: "2+3" })
    const seen: string[] = []
    let result = await gen.next()
    while (!result.done) {
      seen.push(result.value.type)
      result = await gen.next()
    }
    expect(result.value.status).toBe("done")
    expect(seen).toEqual([
      // 起步先落一条模型不可见的工具表快照（首次 run 无上一条可比，不出变化说明）
      "core.tools_bound",
      "core.user_message",
      "core.tool_call",
      "core.tool_result",
      "core.budget_usage",
      "core.model_text",
      "core.budget_usage",
      "core.run_ended",
    ])
    const logged = await store.log.tail(result.value.sessionId, 10)
    expect(logged.map((e) => e.type)).toEqual(seen)
    // definition 就是 runLoop 的配置：blobs / memory 从 store 拆出来了
    expect(agent.definition.blobs).toBe(store.blobs)
    expect(agent.definition.memory).toBe(store.memory)
  })

  it("run({ pullInput })：透传给 runLoop，第 2 轮调模型前拉到的输入落日志；definition 上不能写", async () => {
    const store = memoryStore()
    const agent = createAgent({ model: scripted(), tools: [add], store })
    const turns: number[] = []
    const gen = agent.run({
      input: "2+3",
      pullInput: ({ turn }) => {
        turns.push(turn)
        return turn === 2
          ? [
              {
                type: "core.user_message",
                actor: "user",
                payload: { content: [{ type: "text", text: "改成 2+4" }] },
              },
            ]
          : []
      },
    })
    let result = await gen.next()
    while (!result.done) result = await gen.next()
    expect(result.value.status).toBe("done")
    expect(turns).toEqual([1, 2])
    const logged = await store.log.tail(result.value.sessionId, 20)
    expect(logged.filter((e) => e.type === "core.user_message")).toHaveLength(2)

    // 每次 run 的字段：不进 definition（否则 HTTP run 与 asTool 子 run 会拿父宿主的回调拉父的队列）
    createAgent({
      model: scripted(),
      store: memoryStore(),
      // @ts-expect-error pullInput 只经 agent.run() 传
      pullInput: () => [],
    })
  })

  it("JS 宿主把 pullInput 塞进 createAgent：运行时摘掉，definition 上没有，run() / handler 都不拉", async () => {
    let pulled = 0
    const options = {
      model: scripted(),
      tools: [add],
      store: memoryStore(),
      pullInput: () => {
        pulled++
        return []
      },
    }
    const agent = createAgent(options as unknown as Parameters<typeof createAgent>[0])
    expect("pullInput" in agent.definition).toBe(false)
    const gen = agent.run({ input: "2+3" })
    let result = await gen.next()
    while (!result.done) result = await gen.next()
    expect(result.value.status).toBe("done")
    expect(pulled).toBe(0)
  })

  it("run() 收草稿数组（as const 也行）：背景说明与任务按序落日志", async () => {
    const store = memoryStore()
    const agent = createAgent({ model: scripted(), tools: [add], store })
    const input = [
      { type: "core.system_note", actor: "host", payload: { kind: "host", text: "背景：只用 add" } },
      { type: "core.user_message", actor: "user", payload: { content: [{ type: "text", text: "2+3" }] } },
    ] as const
    const gen = agent.run({ input })
    let result = await gen.next()
    while (!result.done) result = await gen.next()
    expect(result.value.status).toBe("done")
    const logged = await store.log.tail(result.value.sessionId, 10)
    expect(logged.map((e) => e.type).slice(0, 3)).toEqual([
      "core.tools_bound",
      "core.system_note",
      "core.user_message",
    ])
  })

  it("store 带 runLease 时自动装租约登记表：run 起步占租约、结束释放；宿主自传 handler.runs 则以宿主为准", async () => {
    const runLease = new InMemoryRunLease()
    const post = (sessionId: string) =>
      new Request("http://t/agent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, input: "2+3" }),
      })
    const agent = createAgent({
      model: scripted(),
      tools: [add],
      store: { ...memoryStore(), runLease },
      handler: { heartbeatMs: 0, encode: () => rawEncoder },
    })
    // 先由"别的实例"占住租约：POST 必须 409
    expect(await runLease.acquire("s1", "elsewhere", 60_000)).toBe(true)
    const blocked = await agent.handler(post("s1"))
    expect(blocked.status).toBe(409)
    expect(await blocked.json()).toMatchObject({ error: "run_in_progress" })
    await runLease.release("s1", "elsewhere")

    const res = await agent.handler(post("s1"))
    expect(res.status).toBe(200)
    await res.text()
    // 结束即释放（release 最多差一个微任务）
    await new Promise((r) => setTimeout(r, 0))
    expect(runLease.holderOf("s1")).toBeUndefined()

    // 宿主自己传 runs：不碰租约
    const custom = createAgent({
      model: scripted(),
      tools: [add],
      store: { ...memoryStore(), runLease },
      handler: { heartbeatMs: 0, encode: () => rawEncoder, runs: new InMemoryRunRegistry() },
    })
    await runLease.acquire("s2", "elsewhere", 60_000)
    const ok = await custom.handler(post("s2"))
    expect(ok.status).toBe(200)
    await ok.text()
  })

  it("agent.submit 转调 handler.submit：空闲会话 started、草稿壳字段原样；带 runLease 时 submit 占的名额占租约、结束释放", async () => {
    const runLease = new InMemoryRunLease()
    const store = { ...memoryStore(), runLease }
    const agent = createAgent({
      model: scripted(),
      tools: [add],
      store,
      handler: { heartbeatMs: 0, encode: () => rawEncoder },
    })
    // 先由"别的实例"占住租约：submit 回 busy(other_instance)
    expect(await runLease.acquire("s1", "elsewhere", 60_000)).toBe(true)
    const draft = {
      type: "core.user_message",
      actor: "host",
      trust: "untrusted",
      provenance: { source: "test:job", ref: "j1" },
      payload: { content: [{ type: "text", text: "2+3" }] },
    } as const
    expect(await agent.submit({ sessionId: "s1", drafts: [draft] })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "other_instance",
    })
    await runLease.release("s1", "elsewhere")

    const outcome = await agent.submit({ sessionId: "s1", drafts: [draft] })
    expect(outcome.status).toBe("started")
    if (outcome.status !== "started") throw new Error("unreachable")
    // 名额占着时租约在本实例手里
    expect(runLease.holderOf("s1")).toBeDefined()
    expect(runLease.holderOf("s1")).not.toBe("elsewhere")
    expect(await outcome.written).toBe(true)
    await outcome.done
    expect(runLease.holderOf("s1")).toBeUndefined()
    const user = (await store.log.tail("s1", 20)).find((e) => e.type === "core.user_message")
    expect(user).toMatchObject({
      actor: "host",
      trust: "untrusted",
      provenance: { source: "test:job", ref: "j1" },
    })
  })
  it("agent.stop 转调 handler.stop：已停稳 idle；租约在别的实例手里 busy(other_instance)；有未回应输入的新会话 stopping 并记来源", async () => {
    const runLease = new InMemoryRunLease()
    const store = { ...memoryStore(), runLease }
    const agent = createAgent({
      model: scripted(),
      tools: [add],
      store,
      handler: { heartbeatMs: 0, encode: () => rawEncoder },
    })
    const idle = await agent.stop({ sessionId: "s1", by: "user" })
    expect(idle.status).toBe("idle")
    const draft = {
      type: "core.user_message",
      actor: "model",
      trust: "principal",
      provenance: { source: "test:task", ref: "t1" },
      payload: { content: [{ type: "text", text: "2+3" }] },
    } as const
    expect((await agent.submit({ sessionId: "s2", drafts: [draft], wake: "never" })).status).toBe("recorded")
    // 名额结束即释放租约（release 最多差一个微任务）
    await new Promise((r) => setTimeout(r, 0))
    expect(await runLease.acquire("s2", "elsewhere", 60_000)).toBe(true)
    expect(await agent.stop({ sessionId: "s2", by: "parent" })).toEqual({
      status: "busy",
      sessionId: "s2",
      reason: "other_instance",
    })
    await runLease.release("s2", "elsewhere")
    const out = await agent.stop({ sessionId: "s2", by: "parent" })
    expect(out.status).toBe("stopping")
    if (out.status === "stopping") await out.settled
    const last = (await store.log.tail("s2", 1))[0]
    expect(last?.payload).toMatchObject({ stopped: true, stoppedBy: "parent" })
  })
})
