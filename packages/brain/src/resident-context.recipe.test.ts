/**
 * 常驻上下文配方（brain README "Resident context that survives compaction"）的可执行版本：README 里的代码就是下面的
 * `currentTicket` 与 `residentContext`，这里用真循环证明 Boss 认可的口径（2026-10-31）：
 * 开场取一份；段内数据变了不刷新（模型自己改的过程就在上下文里）；整理后按当前实际再取一份，视图里只有一份。
 *
 * 2026-12-04 起配方的例子从"记忆索引"换成"当前工单"：记忆索引已由 `memory({ index })` 内置（快照名 `memory-index`），
 * 照抄旧配方会与内置索引同名、两份并存。
 */
import {
  type CoreEvent,
  type CoreEventOf,
  defineTool,
  type Event,
  InMemoryEventLog,
  type RunResult,
  runLoop,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { compact } from "./compact/index.js"
import { pins } from "./pins/index.js"

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----

interface Ticket {
  id: string
  title: string
  status: string
}

/** The ticket the agent is working on, in one line. The model reads the thread with its own tools. */
function currentTicket(lookup: () => Promise<Ticket | undefined>) {
  return async (): Promise<string | undefined> => {
    const t = await lookup()
    return t && `Current ticket ${t.id}: ${t.title} (status: ${t.status}).`
  }
}

const residentContext = (lookup: () => Promise<Ticket | undefined>) =>
  pins({ pins: [{ name: "current-ticket", snapshot: currentTicket(lookup) }], tool: false })

// ---- 配方本体结束 ----

type Note = CoreEventOf<"core.system_note">
const SESSION = "s1"

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

const ticketNotes = (events: readonly Event[]) =>
  events.filter(
    (e): e is Note => e.type === "core.system_note" && (e as Note).payload.meta?.pin !== undefined,
  )

describe("README 配方：常驻的当前工单按段刷新", () => {
  it("开场一份；段内工单变了不刷新；整理后刷新成当前的，视图里只有一份", async () => {
    const ticket: Ticket = { id: "T-42", title: "Refund for order 1001", status: "open" }
    const setStatus = defineTool<{ status: string }>({
      name: "set_status",
      description: "Set the status of the current ticket",
      inputSchema: { type: "object", properties: { status: { type: "string" } } },
      risk: "low",
      execute: ({ status }) => {
        ticket.status = status
        return "ok"
      },
    })
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("s1", "set_status", { status: "waiting on customer" })] },
      { drafts: [callTool("k1", "compact", { summary: "Asked the customer for the receipt.", keep: [] })] },
      { drafts: [say("Done.")] },
    ])
    const result = await drain(
      runLoop({
        sessionId: SESSION,
        log,
        lowering,
        model: { provider: "scripted", id: "scripted" },
        tools: [setStatus],
        systemPrompt: "You are a support agent.",
        input: "Handle the refund request.",
        sockets: [residentContext(async () => ticket), compact()],
      }),
    )
    expect(result.status).toBe("done")

    // 段内：模型改了状态，眼前的还是开场那份（改的过程就在上下文里）
    expect(ticketNotes(lowering.requests[1]?.events ?? []).map((n) => n.payload.text)).toEqual([
      "Current ticket T-42: Refund for order 1001 (status: open).",
    ])
    // 整理后：改状态的那段被折走了，按当前实际刷新，视图里只有新的一份
    expect(ticketNotes(lowering.requests[2]?.events ?? []).map((n) => n.payload.text)).toEqual([
      "Current ticket T-42: Refund for order 1001 (status: waiting on customer).",
    ])

    const logged: CoreEvent[] = []
    for await (const e of log.read(SESSION)) logged.push(e as CoreEvent)
    expect(ticketNotes(logged)).toHaveLength(2)
  })
})
