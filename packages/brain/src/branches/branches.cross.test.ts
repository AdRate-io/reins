/**
 * 跨包用例（异步分支 fork 方案第五节「跨包」，投递方案第八节）：分支回复草稿的壳字段只在进程内入口原样保留。
 * - 经 `createAgentHandler(def)` 的 HTTP POST：服务端重建成 actor user、principal 信任——锁住"只能进程内写入"的警示；
 * - 经 core `runLoop({ input })`、经同一 handler 的 `.submit`（会话空闲起 run、会话在跑入信箱）：untrusted、provenance 原样。
 * brain 只为测试依赖 server（devDependencies），不依赖 agent 包。
 */
import {
  type Event,
  type EventLog,
  InMemoryEventLog,
  type RunResult,
  runLoop,
  type Tool,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { createAgentHandler } from "@reinsjs/server"
import { describe, expect, it } from "vitest"
import { branchReplyDraft } from "./reply.js"
import { BRANCH_REPLY_SOURCE } from "./rules.js"

const MODEL = { provider: "scripted", id: "scripted" }
const DRAFT = branchReplyDraft("main/fork/f1", { status: "done", seq: 7, text: "the answer" })
const REF = "main/fork/f1#7"

async function all(log: EventLog, sessionId: string): Promise<Event[]> {
  const out: Event[] = []
  for await (const e of log.read(sessionId)) out.push(e)
  return out
}
const userMessages = async (log: EventLog, sessionId: string) =>
  (await all(log, sessionId)).filter((e) => e.type === "core.user_message")

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

async function readAll(res: Response): Promise<void> {
  await res.text()
}

describe("分支回复草稿：进程内原样，HTTP 被重建", () => {
  it("HTTP POST 的草稿被重建成 actor user、principal 信任，fork.reply 来源丢失", async () => {
    const log = new InMemoryEventLog()
    const handler = createAgentHandler(
      { log, lowering: new ScriptedLowering([{ drafts: [say("ok")] }]), model: MODEL },
      { heartbeatMs: 0 },
    )
    await readAll(
      await handler(
        new Request("http://test/agent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "s1", input: DRAFT }),
        }),
      ),
    )
    const [msg] = await userMessages(log, "s1")
    expect(msg).toMatchObject({ actor: "user", trust: "principal" })
    expect(msg?.provenance?.source).not.toBe(BRANCH_REPLY_SOURCE)
  })

  it("core runLoop({ input })：untrusted、provenance 原样", async () => {
    const log = new InMemoryEventLog()
    await drain(
      runLoop({
        sessionId: "s1",
        log,
        model: MODEL,
        lowering: new ScriptedLowering([{ drafts: [say("ok")] }]),
        input: [DRAFT],
      }),
    )
    const [msg] = await userMessages(log, "s1")
    expect(msg).toMatchObject({
      actor: "host",
      trust: "untrusted",
      provenance: { source: BRANCH_REPLY_SOURCE, ref: REF },
    })
  })

  it("handler.submit，会话空闲 → started：untrusted、provenance 原样", async () => {
    const log = new InMemoryEventLog()
    const handler = createAgentHandler(
      { log, lowering: new ScriptedLowering([{ drafts: [say("ok")] }]), model: MODEL },
      { heartbeatMs: 0 },
    )
    const outcome = await handler.submit({ sessionId: "s1", drafts: [DRAFT] })
    expect(outcome.status).toBe("started")
    if (outcome.status === "started") await outcome.done
    const [msg] = await userMessages(log, "s1")
    expect(msg).toMatchObject({
      actor: "host",
      trust: "untrusted",
      provenance: { source: BRANCH_REPLY_SOURCE, ref: REF },
    })
  })

  it("handler.submit，会话在跑 → queued 入信箱：下一次模型请求里原样可见", async () => {
    const log = new InMemoryEventLog()
    let entered!: () => void
    const inTool = new Promise<void>((r) => {
      entered = r
    })
    let release!: () => void
    const released = new Promise<void>((r) => {
      release = r
    })
    const wait: Tool = {
      name: "wait",
      description: "",
      inputSchema: { type: "object" },
      risk: "low",
      execute: async () => {
        entered()
        await released
        return "done"
      },
    }
    const lowering = new ScriptedLowering(
      (_i, turn) => [{ drafts: [callTool("w1", "wait", {})] }, { drafts: [say("ok")] }][turn] as ScriptedTurn,
    )
    const handler = createAgentHandler({ log, lowering, model: MODEL, tools: [wait] }, { heartbeatMs: 0 })
    const first = await handler.submit({
      sessionId: "s1",
      drafts: [
        {
          type: "core.user_message",
          actor: "host",
          provenance: { source: "app:kick", ref: "1" },
          payload: { content: [{ type: "text", text: "go" }] },
        },
      ],
    })
    await inTool
    const outcome = await handler.submit({ sessionId: "s1", drafts: [DRAFT] })
    expect(outcome.status).toBe("queued")
    release()
    if (outcome.status === "queued") expect(await outcome.written).toBe(true)
    if (first.status === "started") await first.done
    const second = lowering.requests[1]?.events.at(-1)
    expect(second).toMatchObject({
      type: "core.user_message",
      actor: "host",
      trust: "untrusted",
      provenance: { source: BRANCH_REPLY_SOURCE, ref: REF },
    })
  })
})
