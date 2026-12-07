/**
 * 只读 handler（OPT-261124-3）：只做 GET 补发与实时推的宿主不必为凑 `AgentDefinition` 造占位模型。
 *
 * 锁住四件事：GET 与完整 handler 逐字一致（同一个补发器，含 end 帧的续跑状态）；共用 `runs` 时接得上实时推；
 * 非 GET 一律 405（类型上就不能起 run）；鉴权两层与完整 handler 同口径（method 恒为 GET、decisions 恒空）。
 */
import {
  createCoreEvent,
  createCoreRegistry,
  createEvent,
  defineTool,
  type Event,
  InMemoryEventLog,
  type RunResult,
  type SerializedRunState,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { createAgentHandler, createReadHandler } from "./handler.js"
import { InMemoryRunRegistry } from "./runs.js"
import { type Frame, gate, getRequest, openReader, parseFrames, postRequest } from "./test-utils.js"
import type { AgentDefinition, SessionAuthzInput } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }

const resultOf = (frames: Frame[]) => frames.find((f) => f.event === "result")?.data as RunResult | undefined
const endOf = (frames: Frame[]) =>
  frames.find((f) => f.event === "end")?.data as
    | { sessionId: string; lastSeq: number; state?: SerializedRunState }
    | undefined

/** 要审批的写工具：第一轮调它、暂停等审批（end 帧会带续跑状态）；execute 可挂在闸门上 */
function deployTool(wait?: () => Promise<void>) {
  return defineTool<{ env: string }>({
    name: "deploy",
    description: "上线",
    inputSchema: { type: "object" },
    needsApproval: true,
    execute: async ({ env }) => {
      await wait?.()
      return `已上线 ${env}`
    },
  })
}

const SCRIPT: ScriptedTurn[] = [
  { drafts: [callTool("c1", "deploy", { env: "prod" })] },
  { drafts: [say("上线完成")] },
]

function setup(wait?: () => Promise<void>) {
  const log = new InMemoryEventLog()
  const runs = new InMemoryRunRegistry()
  const agent: AgentDefinition = {
    log,
    lowering: new ScriptedLowering(SCRIPT),
    model: MODEL,
    tools: [deployTool(wait)],
    secret: "k",
  }
  const full = createAgentHandler(agent, { heartbeatMs: 0, runs })
  const reader = createReadHandler({ log, runs, heartbeatMs: 0 })
  return { log, runs, full, reader }
}

describe("createReadHandler：只读用途不要模型与降级层", () => {
  it("GET 补发与完整 handler 逐字一致：等审批的会话 end 帧带同一份续跑状态；从中间补发也一致", async () => {
    const { full, reader } = setup()
    const started = parseFrames(await (await full(postRequest({ sessionId: "s1", input: "上线" }))).text())
    const paused = resultOf(started)
    expect(paused?.status).toBe("paused")
    for (const query of [{ sessionId: "s1" }, { sessionId: "s1", lastSeq: "3" }, { sessionId: "nope" }]) {
      const a = await (await full(getRequest(query))).text()
      const b = await reader(getRequest(query))
      expect(b.status).toBe(200)
      expect(b.headers.get("x-reins-session")).toBe(query.sessionId)
      expect(await b.text()).toBe(a)
    }
    // 只读 handler 交出的状态拿去完整 handler 续跑，照常走到 done
    const state = endOf(parseFrames(await (await reader(getRequest({ sessionId: "s1" }))).text()))?.state
    expect(state).toEqual(paused?.status === "paused" ? paused.state : undefined)
    const resumed = parseFrames(
      await (
        await full(
          postRequest({
            sessionId: "s1",
            resume: state,
            decisions: [{ toolCallId: "c1", approved: true, by: "u" }],
          }),
        )
      ).text(),
    )
    expect(resultOf(resumed)?.status).toBe("done")
  })

  it("与起 run 的 handler 共用 runs：run 跑着时 GET 接上实时推、收到同一个 result；不共用则只补发、以 end 收尾", async () => {
    const g = gate()
    const { log, full, reader } = setup(g.wait)
    const paused = parseFrames(await (await full(postRequest({ sessionId: "s1", input: "上线" }))).text())
    const state = (resultOf(paused) as Extract<RunResult, { status: "paused" }>).state
    const starter = await openReader(
      full(
        postRequest({
          sessionId: "s1",
          resume: state,
          decisions: [{ toolCallId: "c1", approved: true, by: "u" }],
        }),
      ),
    )
    // 等到工具卡在闸门上（批准的结论已落）
    await starter.until((f) => (f.data as Event | undefined)?.type === "core.tool_started")

    const live = await openReader(reader(getRequest({ sessionId: "s1" })))
    const isolated = parseFrames(
      await (await createReadHandler({ log, heartbeatMs: 0 })(getRequest({ sessionId: "s1" }))).text(),
    )
    g.open()
    const liveFrames = await live.rest()
    const starterFrames = [...starter.seen, ...(await starter.rest())]

    expect(liveFrames[0]).toMatchObject({ event: "start", data: { sessionId: "s1", fromSeq: 1, live: true } })
    expect(resultOf(liveFrames)).toEqual(resultOf(starterFrames))
    expect(resultOf(liveFrames)?.status).toBe("done")
    // 另一张登记表看不到这个名额：只补发到当时的末尾
    expect(isolated[0]).toMatchObject({ event: "start", data: { live: false } })
    expect(isolated.at(-1)?.event).toBe("end")
  })

  it("非 GET 一律 405（allow: GET）", async () => {
    const { reader } = setup()
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await reader(
        new Request("http://test/agent", {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "s1", input: "hi" }),
        }),
      )
      expect(res.status).toBe(405)
      expect(res.headers.get("allow")).toBe("GET")
      expect(await res.json()).toEqual({ error: "method_not_allowed", message: "only GET is accepted" })
    }
  })

  it("鉴权与完整 handler 同口径：method 恒为 GET、decisions 为空；只有 true 放行、拒绝回 404；principal 抛 Response 原样返回", async () => {
    const log = new InMemoryEventLog()
    const seen: SessionAuthzInput[] = []
    const reader = createReadHandler({
      log,
      heartbeatMs: 0,
      principal: (req) => {
        const who = req.headers.get("x-user")
        if (who === null) throw new Response("login first", { status: 401 })
        return { id: who }
      },
      authorizeSession: (input) => {
        seen.push(input)
        return input.principal?.id === "owner" ? true : undefined
      },
    })
    expect((await reader(getRequest({ sessionId: "s1" }))).status).toBe(401)
    expect((await reader(getRequest({ sessionId: "s1" }, { "x-user": "other" }))).status).toBe(404)
    const ok = await reader(getRequest({ sessionId: "s1" }, { "x-user": "owner" }))
    expect(ok.status).toBe(200)
    await ok.text()
    expect(seen.map((s) => [s.method, s.isNew, s.decisions, s.principal?.id])).toEqual([
      ["GET", false, [], "other"],
      ["GET", false, [], "owner"],
    ])
    // 会话 id 与 lastSeq 的入口校验同一份
    expect((await reader(getRequest({}, { "x-user": "owner" }))).status).toBe(400)
    expect((await reader(getRequest({ sessionId: "é" }, { "x-user": "owner" }))).status).toBe(400)
    expect((await reader(getRequest({ sessionId: "s1", lastSeq: "-1" }, { "x-user": "owner" }))).status).toBe(
      400,
    )
  })

  it("registry 照完整 handler 的用：会话里有宿主登记的 ext.* 时，不给注册表补发回 error 帧，给了照常补发", async () => {
    const log = new InMemoryEventLog()
    const registry = createCoreRegistry()
    registry.register({ type: "ext.note", version: 1 })
    await log.append([
      createCoreEvent(registry, {
        id: "e1",
        seq: 1,
        at: 1,
        sessionId: "s1",
        type: "core.user_message",
        actor: "user",
        payload: { content: [{ type: "text", text: "hi" }] },
      }),
      createEvent(registry, {
        id: "e2",
        seq: 2,
        at: 2,
        sessionId: "s1",
        type: "ext.note",
        actor: "host",
        payload: {},
      }),
    ])
    const bare = parseFrames(await (await createReadHandler({ log })(getRequest({ sessionId: "s1" }))).text())
    expect(bare.at(-1)?.event).toBe("error")
    const withRegistry = parseFrames(
      await (await createReadHandler({ log, registry })(getRequest({ sessionId: "s1" }))).text(),
    )
    expect(withRegistry.at(-1)).toEqual({ event: "end", data: { sessionId: "s1", lastSeq: 2 } })
  })

  it("构造期校验：没给 log（JS 宿主、as 断言）当场抛，不等每个 GET 都 500", () => {
    expect(() => createReadHandler({} as never)).toThrow("log must be an EventLog, got undefined")
    expect(() => createReadHandler(undefined as never)).toThrow("log must be an EventLog, got undefined")
  })
})
