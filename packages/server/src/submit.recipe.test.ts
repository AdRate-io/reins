/**
 * 进程内投递配方（server README "In-process delivery"）的可执行版本：后台任务结果投进会话（2026-12-07 handler 进程内投递方案）。
 * 配方本体与 README 逐字一致，由结构守门 scripts/structure/readme-recipes.test.ts 机械比对。
 */
import { createCoreRegistry, createEvent, InMemoryEventLog, type Principal } from "@reinsjs/core"
import { ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it, vi } from "vitest"
import { createAgentHandler } from "./handler.js"
import { RunConflictError, type RunRegistry } from "./runs.js"
import type { AgentHandlerWithSubmit, SubmitOutcome } from "./types.js"

// ---- 配方本体 deliver-report（后台任务结果投进会话）----
async function deliverReport(
  agent: Pick<AgentHandlerWithSubmit, "submit">,
  sessionId: string,
  owner: Principal,
  job: { id: string; summary: string },
  retryLater: (job: { id: string; summary: string }) => void,
): Promise<SubmitOutcome> {
  const outcome = await agent.submit({
    sessionId,
    drafts: [
      {
        type: "core.user_message",
        actor: "host",
        trust: "untrusted",
        provenance: { source: "myapp:report", ref: job.id },
        payload: { content: [{ type: "text", text: `[Report ready]\n\n${job.summary}` }] },
      },
    ],
    principal: owner,
  })
  if (outcome.status === "busy") retryLater(job)
  else if (outcome.status !== "recorded") void outcome.written.then((ok) => ok || retryLater(job))
  return outcome
}
// ---- 配方本体结束 ----

const OWNER: Principal = { id: "alice" }
const JOB = { id: "job-1", summary: "3 campaigns paused" }

function setup(runs?: RunRegistry) {
  const log = new InMemoryEventLog()
  const handler = createAgentHandler(
    {
      log,
      lowering: new ScriptedLowering((_i, turn) => ({ drafts: [say(`回答 ${turn}`)] })),
      model: { provider: "scripted", id: "scripted" },
    },
    { heartbeatMs: 0, ...(runs !== undefined ? { runs } : {}) },
  )
  return { log, handler }
}

async function reports(log: InMemoryEventLog, sessionId: string) {
  const out = []
  for await (const e of log.read(sessionId)) if (e.provenance?.source === "myapp:report") out.push(e)
  return out
}

describe("README 配方：后台任务结果投进会话", () => {
  it("首次 started、written true；同一 job 再交 recorded、日志一条；会话被停止后交新 job 返回 recorded", async () => {
    const { log, handler } = setup()
    const retryLater = vi.fn()
    const first = await deliverReport(handler, "s1", OWNER, JOB, retryLater)
    expect(first.status).toBe("started")
    if (first.status !== "started") return
    expect(await first.written).toBe(true)
    await first.done

    expect(await deliverReport(handler, "s1", OWNER, JOB, retryLater)).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    expect(await reports(log, "s1")).toHaveLength(1)

    // 被用户停止的会话：最后一条 run 标记是 run_paused(stopped)
    const stopped = setup()
    const registry = createCoreRegistry()
    await stopped.log.append(
      (
        [
          ["core.tools_bound", "system", { toolNames: [], configHash: "h", marksEnd: true }],
          ["core.user_message", "user", { content: [{ type: "text", text: "go" }] }],
          ["core.run_paused", "system", { reason: "host", awaiting: [], stopped: true }],
        ] as const
      ).map(([type, actor, payload], i) =>
        createEvent(registry, { type, actor, payload, sessionId: "s2", seq: i + 1, at: i, id: `e${i + 1}` }),
      ),
    )
    const next = await deliverReport(
      stopped.handler,
      "s2",
      OWNER,
      { id: "job-2", summary: "done" },
      retryLater,
    )
    expect(next.status).toBe("recorded")
    expect(retryLater).not.toHaveBeenCalled()
  })

  it("busy 时（别的实例占着）retryLater 被调一次", async () => {
    const elsewhere: RunRegistry = {
      get: () => undefined,
      create: async (id) => {
        throw new RunConflictError(id, "lease")
      },
    }
    const { handler } = setup(elsewhere)
    const retryLater = vi.fn()
    expect(await deliverReport(handler, "s1", OWNER, JOB, retryLater)).toMatchObject({ status: "busy" })
    expect(retryLater).toHaveBeenCalledTimes(1)
    expect(retryLater).toHaveBeenCalledWith(JOB)
  })
})
