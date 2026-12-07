/**
 * 跨包用例（D4）：两个 `@reinsjs/server` handler 各自一个 `leasedRunRegistry`，共用同一个 PGlite 里的 `PgRunLease` 与 `PgEventLog`——
 * 这就是"两台实例连同一个 Postgres"的形状。第二个实例的 POST 必须 409；第一个跑完释放后第二个能接着跑。
 */
import { PGlite } from "@electric-sql/pglite"
import { defineTool, RUN_MARKER_TYPES, type RunLease, type RunResult } from "@reinsjs/core"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "@reinsjs/core/testing"
import { createAgentHandler, leasedRunRegistry } from "@reinsjs/server"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { pgRunStates, pgStores } from "./index.js"

const pglite = new PGlite()
// PGlite 的 WASM 冷启动在这台机器上约 6 秒：在这里等就绪并单给宽限，免得算进第一条用例的 5 秒上限
beforeAll(() => pglite.waitReady, 60_000)
afterAll(() => pglite.close())

const MODEL = { provider: "scripted", id: "scripted" }

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, wait: () => promise }
}

function post(body: unknown): Request {
  return new Request("http://test/agent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

const resultOf = (fs: { event: string | undefined; data: unknown }[]) =>
  fs.find((f) => f.event === "result")?.data as RunResult | undefined

const frames = (text: string) =>
  text
    .split("\n\n")
    .filter((b) => b.trim() !== "")
    .map((b) => {
      const event = b
        .split("\n")
        .find((l) => l.startsWith("event: "))
        ?.slice(7)
      const data = b
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6)
      return { event, data: data === undefined ? undefined : (JSON.parse(data) as unknown) }
    })

describe("跨包：两个 handler + PGlite 租约", () => {
  it("实例 A 卡在工具里时实例 B 的 POST 409；A 跑完后 reins_runs 清空，B 起 run 成功", async () => {
    const store = await pgStores(pglite)
    await pglite.query("TRUNCATE reins_events, reins_blobs, reins_memory, reins_runs")
    const lease = store.runLease
    if (lease === undefined) throw new Error("pgStores 应带 runLease")

    const g = gate()
    const wait = defineTool<Record<string, never>>({
      name: "wait",
      description: "等闸门",
      inputSchema: { type: "object" },
      execute: async () => {
        await g.wait()
        return "放行"
      },
    })
    const mk = (owner: string, script: ScriptedTurn[]) =>
      createAgentHandler(
        { log: store.log, lowering: new ScriptedLowering(script), model: MODEL, tools: [wait] },
        { heartbeatMs: 0, runs: leasedRunRegistry(lease, { owner, ttlMs: 30_000, warn: () => {} }) },
      )
    const a = mk("A", [{ drafts: [callTool("c1", "wait", {})] }, { drafts: [say("A 完成")] }])
    const b = mk("B", [{ drafts: [say("B 完成")] }])

    const first = await a(post({ sessionId: "s1", input: "go" }))
    expect(first.status).toBe(200)
    // 等 A 真正占到租约（POST 返回 200 时 create 已经 await 过 acquire）
    expect((await pglite.query("SELECT owner FROM reins_runs WHERE session_id = $1", ["s1"])).rows).toEqual([
      { owner: "A" },
    ])

    const conflict = await b(post({ sessionId: "s1", input: "插队" }))
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: "run_in_progress" })

    g.open()
    const firstFrames = frames(await first.text())
    expect(resultOf(firstFrames)).toMatchObject({ status: "done" })
    // result 帧之后 release 可能还差一个微任务：轮询到表清空为止（最多 1 s）
    const start = Date.now()
    while (
      (await pglite.query<{ n: number }>("SELECT count(*)::int AS n FROM reins_runs")).rows[0]?.n !== 0
    ) {
      if (Date.now() - start > 1000) throw new Error("A 结束后租约未释放")
      await new Promise((r) => setTimeout(r, 5))
    }

    const second = await b(post({ sessionId: "s1", input: "再来" }))
    expect(second.status).toBe(200)
    const secondFrames = frames(await second.text())
    expect(resultOf(secondFrames)).toMatchObject({ status: "done" })
    // 两个 run 都落在同一条日志里，seq 连续
    const seqs = (
      await pglite.query<{ seq: number }>("SELECT seq FROM reins_events WHERE session_id = $1 ORDER BY seq", [
        "s1",
      ])
    ).rows.map((r) => r.seq)
    expect(seqs).toEqual(seqs.map((_, i) => i + 1))
  })
})

describe("跨包：终结事件先于释放租约（pgRunStates 无空档）", () => {
  it("真 handler + leasedRunRegistry：done / 审批暂停 / error / 停止收尾 run，release 被调用那一刻最后一条标记已是终结事件", async () => {
    const store = await pgStores(pglite)
    await pglite.query("TRUNCATE reins_events, reins_blobs, reins_memory, reins_runs")
    const lease = store.runLease
    if (lease === undefined) throw new Error("pgStores 应带 runLease")
    /** release 被调用时（租约仍在）查到的最后一条标记类型 */
    const atRelease: string[] = []
    const watched: RunLease = {
      acquire: (...a) => lease.acquire(...a),
      renew: (...a) => lease.renew(...a),
      release: async (sessionId, owner) => {
        const row = (
          await pglite.query<{ type: string }>(
            "SELECT type FROM reins_events WHERE session_id = $1 AND type = ANY($2::text[]) ORDER BY seq DESC LIMIT 1",
            [sessionId, [...RUN_MARKER_TYPES]],
          )
        ).rows[0]
        // 此刻租约还在：快照判 running。release 失败只告警，所以这里只记录、最后统一断言
        const state = (await pgRunStates(pglite, [sessionId])).get(sessionId)?.state
        atRelease.push(`${row?.type ?? "none"}|${state}`)
        await lease.release(sessionId, owner)
      },
    }
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "上线",
      inputSchema: { type: "object" },
      needsApproval: true,
      execute: () => "ok",
    })
    const handlerOf = (script: ScriptedTurn[]) =>
      createAgentHandler(
        { log: store.log, lowering: new ScriptedLowering(script), model: MODEL, tools: [deploy] },
        { heartbeatMs: 0, runs: leasedRunRegistry(watched, { owner: "A", ttlMs: 30_000, warn: () => {} }) },
      )
    /** 跑完并等 release 落定（result 帧之后 release 可能还差一个微任务） */
    const settled = async (res: Response, n: number) => {
      await res.text()
      const start = Date.now()
      while (atRelease.length < n) {
        if (Date.now() - start > 1000) throw new Error("租约未释放")
        await new Promise((r) => setTimeout(r, 5))
      }
    }

    await settled(await handlerOf([{ drafts: [say("好")] }])(post({ sessionId: "done", input: "hi" })), 1)
    await settled(
      await handlerOf([{ drafts: [callTool("c1", "deploy", {})] }])(
        post({ sessionId: "wait", input: "上线" }),
      ),
      2,
    )
    await settled(
      await handlerOf([{ drafts: [], outcome: { stopReason: "error", errorMessage: "boom" } }])(
        post({ sessionId: "err", input: "hi" }),
      ),
      3,
    )
    // 空闲但有 pending（等审批）时的停止：handler 自己起收尾 run 并 drive
    const stop = await handlerOf([])(post({ sessionId: "wait", stop: true }))
    expect(stop.status).toBe(200)
    await settled(stop, 4)

    expect(atRelease).toEqual([
      "core.run_ended|running",
      "core.run_paused|running",
      "core.run_ended|running",
      "core.run_paused|running",
    ])
    const states = await pgRunStates(pglite, ["done", "wait", "err"])
    expect(states.get("done")).toMatchObject({ state: "done" })
    expect(states.get("wait")).toMatchObject({ state: "paused", reason: "host", stopped: true, awaiting: [] })
    expect(states.get("err")).toMatchObject({ state: "error", category: "provider" })
  })
})

describe("跨包：submit 与跨实例租约（2026-12-07 handler 进程内投递）", () => {
  it("A 经 submit 起 run 占租约；B 对同会话 submit 得 busy(other_instance)、停止撞租约回原答复；释放后再交同一草稿 recorded、新草稿 started", async () => {
    const store = await pgStores(pglite)
    await pglite.query("TRUNCATE reins_events, reins_blobs, reins_memory, reins_runs")
    const lease = store.runLease
    if (lease === undefined) throw new Error("pgStores 应带 runLease")
    // 第一次模型调用卡在闸门上：此刻时间线是"起了步、没收尾、无 pending"（中断）
    const g = gate()
    let entered!: () => void
    const reached = new Promise<void>((r) => {
      entered = r
    })
    class GatedLowering extends ScriptedLowering {
      override async *stream(...args: Parameters<ScriptedLowering["stream"]>) {
        if (args[0].payload.turn === 0) {
          entered()
          await g.wait()
        }
        return yield* super.stream(...args)
      }
    }
    const lowering = new GatedLowering((_i, turn) => ({ drafts: [say(`回答 ${turn}`)] }))
    const mk = (owner: string) =>
      createAgentHandler(
        { log: store.log, lowering, model: MODEL, tools: [] },
        { heartbeatMs: 0, runs: leasedRunRegistry(lease, { owner, ttlMs: 30_000, warn: () => {} }) },
      )
    const a = mk("A")
    const b = mk("B")
    const job = (ref: string) => ({
      type: "core.user_message",
      actor: "host" as const,
      trust: "untrusted" as const,
      provenance: { source: "app:job", ref },
      payload: { content: [{ type: "text", text: `job ${ref}` }] },
    })

    const started = await a.submit({ sessionId: "s1", drafts: [job("1")] })
    expect(started.status).toBe("started")
    await reached
    expect((await pglite.query("SELECT owner FROM reins_runs WHERE session_id = $1", ["s1"])).rows).toEqual([
      { owner: "A" },
    ])
    expect(await b.submit({ sessionId: "s1", drafts: [job("2")] })).toEqual({
      status: "busy",
      sessionId: "s1",
      reason: "other_instance",
    })
    // 会话此刻在 A 上跑（时间线看是中断、无 pending）：B 停止要补记、去占名额撞租约，回原答复 idle
    expect(await (await b(post({ sessionId: "s1", stop: true }))).json()).toEqual({
      status: "idle",
      sessionId: "s1",
    })

    g.open()
    if (started.status === "started") await started.done
    expect((await pglite.query("SELECT count(*)::int AS n FROM reins_runs")).rows).toEqual([{ n: 0 }])

    expect(await b.submit({ sessionId: "s1", drafts: [job("1")] })).toEqual({
      status: "recorded",
      sessionId: "s1",
    })
    const fresh = await b.submit({ sessionId: "s1", drafts: [job("2")] })
    expect(fresh.status).toBe("started")
    if (fresh.status === "started") await fresh.done
    const refs = (
      await pglite.query<{ ref: string | null }>(
        "SELECT data::json->'provenance'->>'ref' AS ref FROM reins_events WHERE session_id = $1 ORDER BY seq",
        ["s1"],
      )
    ).rows
      .map((r) => r.ref)
      .filter((r) => r !== null)
    expect(refs).toEqual(["1", "2"])
  })
})
