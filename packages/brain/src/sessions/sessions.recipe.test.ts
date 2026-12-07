/**
 * sessions 配方（brain README "Looking back at past sessions"）的可执行版本：README 里的代码就是下面的 `teammateSessions`。
 * 用真循环证明授权依据：由发起读取的会话推出主人再判，审批人以自己的 principal 续跑时能读的会话不变；游标只说"从哪接着列"，
 * 每页仍按主人过滤，伪造游标翻不出别人的会话。
 */
import { type Event, InMemoryEventLog, type RunResult, runLoop, type ToolResultEvent } from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { type SessionPage, type SessionSource, sessions } from "./sessions.js"

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----

interface SessionDb {
  /** Who the session belongs to (the teammate), or undefined if unknown */
  ownerOf(sessionId: string): Promise<string | undefined>
  /** One page of that owner's sessions; `after` is where the previous page stopped */
  sessionsOf(owner: string, after: string | undefined, limit: number): Promise<SessionPage>
}

/**
 * Decide from the session that is asking, not from `principal`: an approver may resume
 * someone else's session under their own principal. The cursor comes back through the model,
 * so it only says where to continue; ownership is checked again on every page.
 */
function teammateSessions(db: SessionDb): SessionSource {
  return {
    async list({ sessionId, cursor, limit }) {
      const owner = await db.ownerOf(sessionId)
      return owner ? db.sessionsOf(owner, cursor, limit) : { sessions: [] }
    },
    async canRead({ sessionId, target }) {
      const owner = await db.ownerOf(sessionId)
      return owner !== undefined && owner === (await db.ownerOf(target))
    },
  }
}

// ---- 配方本体结束 ----

const MODEL = { provider: "scripted", id: "scripted" }

function fakeDb(owners: Record<string, string>): SessionDb {
  return {
    ownerOf: async (id) => owners[id],
    sessionsOf: async (owner, after, limit) => {
      const all = Object.keys(owners)
        .filter((id) => owners[id] === owner)
        .sort()
      const from = after === undefined ? 0 : all.findIndex((id) => id > after)
      const ids = from < 0 ? [] : all.slice(from, from + limit)
      const last = ids.at(-1)
      return {
        sessions: ids.map((id) => ({ id })),
        ...(last !== undefined && all.indexOf(last) < all.length - 1 ? { cursor: last } : {}),
      }
    },
  }
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

describe("README 配方：按会话主人决定能读哪些会话", () => {
  it("审批人以自己的 principal 续跑：列出与读取都按会话主人；伪造游标翻不出别人的会话", async () => {
    const log = new InMemoryEventLog()
    const db = fakeDb({ "alice-now": "alice", "alice-old": "alice", "bob-private": "bob" })
    const now = Date.UTC(2026, 11, 1)
    await log.append([
      {
        id: "e1",
        sessionId: "alice-old",
        seq: 1,
        at: now,
        type: "core.user_message",
        schemaVersion: 2,
        actor: "user",
        trust: "principal",
        payload: { content: [{ type: "text", text: "alice's earlier plan" }] },
      },
    ])
    const lowering = new ScriptedLowering([
      {
        drafts: [
          callTool("t1", "session_list", {}),
          callTool("t2", "session_list", { cursor: "alice-zzz" }),
          callTool("t3", "session_read", { sessionId: "alice-old" }),
          callTool("t4", "session_read", { sessionId: "bob-private" }),
        ],
      },
      { drafts: [say("done")] },
    ])
    await drain(
      runLoop({
        sessionId: "alice-now",
        // bob 是审批人，以自己的身份续跑 alice 的会话
        principal: { id: "bob" },
        log,
        lowering,
        model: MODEL,
        sockets: [sessions({ source: teammateSessions(db), warn: () => {} })],
        input: "what did I plan before?",
      }),
    )
    const results: Record<string, string> = {}
    for await (const e of log.read("alice-now")) {
      if (e.type !== "core.tool_result") continue
      const r = e as ToolResultEvent
      results[r.payload.toolCallId] = r.payload.content.map((p) => (p.type === "text" ? p.text : "")).join("")
    }
    expect(results.t1).toContain('{"id":"alice-now","current":true}')
    expect(results.t1).toContain('{"id":"alice-old"}')
    expect(results.t1).not.toContain("bob-private")
    expect(results.t2).toBe("No sessions.")
    expect(results.t3).toContain("alice's earlier plan")
    expect(results.t4).toBe('No session with id "bob-private".')
  })
})
