/**
 * 对话抽取 transcriptOf（2026-12-07，查自己的会话方案第二节）。机制正确性，全部手写原始行 + 一条 runLoop 集成。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import { runLoop } from "../loop/run-loop.js"
import { defineTool } from "../loop/tools.js"
import type { RunResult } from "../loop/types.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, say, think } from "../testing/scripted-lowering.js"
import { isEventShell } from "./event-shell.js"
import { TRANSCRIPT_NOTE_MAX, type TranscriptRow, transcriptOf } from "./transcript.js"

const V2 = new Set(["core.user_message", "core.tool_result"])

/** 一条原始行：壳字段齐全、at = 1000 + seq；extra 覆盖任意壳字段 */
function ev(
  seq: number,
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: `e${seq}`,
    sessionId: "s1",
    seq,
    at: 1000 + seq,
    type,
    schemaVersion: V2.has(type) ? 2 : 1,
    actor: "user",
    trust: "principal",
    payload,
    ...extra,
  }
}

const user = (seq: number, text: string, extra: Record<string, unknown> = {}) =>
  ev(seq, "core.user_message", { content: [{ type: "text", text }] }, extra)
const text = (seq: number, t: string) =>
  ev(seq, "core.model_text", { text: t }, { actor: "model", trust: "model" })
const thinking = (seq: number) =>
  ev(seq, "core.model_thinking", { text: "hmm" }, { actor: "model", trust: "model" })
const call = (seq: number, id: string, name = "echo", args: unknown = { q: seq }) =>
  ev(seq, "core.tool_call", { toolCallId: id, name, args }, { actor: "model", trust: "model" })
const result = (seq: number, id: string, out: string, isError = false, name = "echo") =>
  ev(
    seq,
    "core.tool_result",
    { toolCallId: id, name, content: [{ type: "text", text: out }], isError },
    { actor: "tool", trust: "untrusted" },
  )
const request = (seq: number, id: string) =>
  ev(
    seq,
    "core.approval_request",
    { toolCallId: id, policyId: "p", summary: "s" },
    { actor: "system", trust: "system" },
  )
const decision = (seq: number, id: string, approved: boolean, by = "alice", reason?: string) =>
  ev(
    seq,
    "core.approval_decision",
    { toolCallId: id, approved, by, ...(reason !== undefined ? { reason } : {}) },
    { actor: "host", trust: "system" },
  )

const kinds = (rows: readonly TranscriptRow[]) => rows.map((r) => `${r.kind}@${r.seq}`)
const toolsRow = (rows: readonly TranscriptRow[], seq: number) => {
  const r = rows.find((x) => x.kind === "tools" && x.seq === seq)
  if (r?.kind !== "tools") throw new Error(`no tools row at ${seq}`)
  return r
}

describe("isEventShell", () => {
  it("只认对象 + 字符串 type + ≥ 1 的整数 seq", () => {
    expect(isEventShell({ type: "core.x", seq: 1 })).toBe(true)
    for (const bad of [
      null,
      "x",
      1,
      [],
      { type: 1, seq: 1 },
      { type: "a", seq: 0 },
      { type: "a", seq: 1.5 },
      { type: "a" },
    ])
      expect(isEventShell(bad)).toBe(false)
  })
})

describe("transcriptOf：壳检查与白名单", () => {
  it("思考、ext.*、其它说明、运维事件不出行也不计 skipped；认不出壳的计 skipped", () => {
    const t = transcriptOf([
      null,
      "garbage",
      { type: 1, seq: 2 },
      { type: "core.user_message", seq: 0 },
      { type: "core.user_message", seq: 1.5 },
      user(1, "hi"),
      ev(2, "ext.audit", { anything: true }, { actor: "host", trust: "system" }),
      thinking(3),
      ev(
        4,
        "core.system_note",
        { kind: "perception", text: "usage 10%" },
        { actor: "system", trust: "system" },
      ),
      ev(
        5,
        "core.budget_usage",
        { tokens: { input: 1, output: 1 }, toolCalls: 0, wallMs: 1 },
        { actor: "system", trust: "system" },
      ),
      ev(6, "core.tools_bound", { toolNames: [], configHash: "h" }, { actor: "system", trust: "system" }),
      ev(7, "core.future_thing", {}, { actor: "system", trust: "system" }),
      text(8, "hello"),
    ])
    expect(t.skipped).toBe(5)
    expect(kinds(t.rows)).toEqual(["message@1", "reply@8"])
  })

  it("交接开场：只有 kind host 的摘要出一行 handoff_in，带过去的 pin（source 也是 handoff）不出", () => {
    const t = transcriptOf([
      ev(
        1,
        "core.system_note",
        { kind: "host", text: "Summary of the old session" },
        {
          actor: "model",
          trust: "model",
          provenance: { source: "handoff", ref: "h1" },
        },
      ),
      ev(
        2,
        "core.system_note",
        { kind: "pin", text: "pinned fact" },
        {
          actor: "system",
          trust: "system",
          provenance: { source: "handoff", ref: "p1" },
        },
      ),
      ev(
        3,
        "core.system_note",
        { kind: "host", text: "tools changed" },
        { actor: "system", trust: "system" },
      ),
    ])
    expect(t.rows).toEqual([{ kind: "handoff_in", seq: 1, at: 1001, summary: "Summary of the old session" }])
  })
})

describe("transcriptOf：读时升级与形状守卫", () => {
  it("升级失败（未来版本、壳不合规）与形状不合规都落 unreadable，不影响其它行", () => {
    const t = transcriptOf([
      ev(1, "core.user_message", { content: [] }, { schemaVersion: 99 }),
      ev(2, "core.model_text", { text: "x" }, { actor: "nobody" }),
      ev(3, "core.user_message", { content: "not an array" }),
      ev(4, "core.user_message", { content: [{ text: "no type" }] }),
      ev(5, "core.model_text", { text: 42 }, { actor: "model", trust: "model" }),
      ev(6, "core.tool_call", { toolCallId: "", name: "x" }, { actor: "model", trust: "model" }),
      ev(7, "core.handoff", { toSessionId: "s2" }, { actor: "model", trust: "model" }),
      ev(8, "core.run_paused", { reason: "weird" }, { actor: "system", trust: "system" }),
      ev(9, "core.run_ended", { status: "error" }, { actor: "system", trust: "system" }),
      ev(
        10,
        "core.approval_decision",
        { toolCallId: "c", approved: "yes", by: "a" },
        { actor: "host", trust: "system" },
      ),
      user(11, "still here"),
    ])
    expect(t.rows.slice(0, 10)).toEqual(
      [
        [1, "core.user_message"],
        [2, "core.model_text"],
        [3, "core.user_message"],
        [4, "core.user_message"],
        [5, "core.model_text"],
        [6, "core.tool_call"],
        [7, "core.handoff"],
        [8, "core.run_paused"],
        [9, "core.run_ended"],
        [10, "core.approval_decision"],
      ].map(([seq, type]) => ({ kind: "unreadable", seq, type })),
    )
    expect(t.rows[10]).toMatchObject({ kind: "message", seq: 11, text: "still here" })
    expect(t.skipped).toBe(0)
  })

  it("v1 的 user_message / tool_result 升级后照出", () => {
    const t = transcriptOf([
      ev(1, "core.user_message", { content: [{ type: "text", text: "old" }] }, { schemaVersion: 1 }),
      call(2, "c1"),
      ev(
        3,
        "core.tool_result",
        { toolCallId: "c1", name: "echo", content: [{ type: "text", text: "r" }], isError: false },
        {
          schemaVersion: 1,
          actor: "tool",
          trust: "untrusted",
        },
      ),
    ])
    expect(kinds(t.rows)).toEqual(["message@1", "tools@2"])
    expect(toolsRow(t.rows, 2).calls[0]).toMatchObject({ status: "ok", resultSeq: 3 })
  })

  it("白名单之前的旧图片 mime、视频、工具定义引用、未知片段只计 media，不致 unreadable；文本以换行拼接", () => {
    const t = transcriptOf([
      ev(1, "core.user_message", {
        content: [
          { type: "text", text: "look" },
          { type: "image", mime: "image/bmp", data: "AAAA" },
          { type: "video", mime: "video/mp4", data: "AAAA" },
          { type: "tool_reference", name: "x", description: "d", inputSchema: {} },
          { type: "hologram" },
          { type: "text", text: "here" },
        ],
      }),
    ])
    expect(t.rows).toEqual([
      { kind: "message", seq: 1, at: 1001, actor: "user", text: "look\nhere", media: 4 },
    ])
  })
})

describe("transcriptOf：消息身份", () => {
  it("actor 与 provenance.source 原样；source 不在时不带该键", () => {
    const t = transcriptOf([
      user(1, "from the user"),
      user(2, "from the host", { actor: "host", trust: "system", provenance: { source: "cron" } }),
      // 对应 @reinsjs/agent 导出的 SUBAGENT_TASK_SOURCE（core 不能依赖 agent，这里写字面串）
      user(3, "do X", {
        actor: "model",
        trust: "model",
        provenance: { source: "subagent.task", ref: "parent" },
      }),
    ])
    expect(t.rows[0]).not.toHaveProperty("source")
    expect(t.rows[1]).toMatchObject({ kind: "message", actor: "host", source: "cron" })
    expect(t.rows[2]).toMatchObject({ kind: "message", actor: "model", source: "subagent.task" })
  })

  it("payload.meta（老日志里 asTool 的委派身份）不进抽取：带与不带逐字相同", () => {
    const task = { actor: "model", trust: "model", provenance: { source: "subagent.task", ref: "parent" } }
    const plain = transcriptOf([user(1, "do X", task), text(2, "done")])
    const withMeta = transcriptOf([
      ev(
        1,
        "core.user_message",
        { content: [{ type: "text", text: "do X" }], meta: { parentToolCallId: "p1" } },
        task,
      ),
      text(2, "done"),
    ])
    expect(withMeta).toEqual(plain)
    expect(JSON.stringify(withMeta)).not.toContain("parentToolCallId")
  })
})

describe("transcriptOf：分轮与配对", () => {
  it("同一轮的调用合成一行（锚在第一条调用），夹在调用间的正文各成 reply 行；思考不切轮", () => {
    const t = transcriptOf([
      user(1, "go"),
      thinking(2),
      text(3, "first I will"),
      call(4, "c1"),
      text(5, "and also"),
      thinking(6),
      call(7, "c2", "grep", { pattern: "x" }),
      result(8, "c1", "r1"),
      result(9, "c2", "r2"),
      call(10, "c3"),
      result(11, "c3", "r3"),
    ])
    expect(kinds(t.rows)).toEqual(["message@1", "reply@3", "tools@4", "reply@5", "tools@10"])
    const row = toolsRow(t.rows, 4)
    expect(row.at).toBe(1004)
    expect(row.calls).toEqual([
      { toolCallId: "c1", name: "echo", seq: 4, args: { q: 4 }, resultSeq: 8, status: "ok" },
      { toolCallId: "c2", name: "grep", seq: 7, args: { pattern: "x" }, resultSeq: 9, status: "ok" },
    ])
  })

  it("调用与结果之间插用户消息、暂停、续跑记号仍配对", () => {
    const t = transcriptOf([
      call(1, "c1"),
      request(2, "c1"),
      ev(3, "core.run_paused", { reason: "approval" }, { actor: "system", trust: "system" }),
      user(4, "approve please"),
      ev(5, "core.run_resumed", {}, { actor: "host", trust: "system" }),
      decision(6, "c1", true),
      result(7, "c1", "done"),
    ])
    expect(toolsRow(t.rows, 1).calls[0]).toMatchObject({
      status: "ok",
      resultSeq: 7,
      decision: { approved: true, by: "alice" },
    })
    expect(kinds(t.rows)).toEqual(["tools@1", "run_end@3", "message@4"])
  })

  it("重复 id 按栈配对：审批与结果挂栈顶，结果挂上即出栈", () => {
    const t = transcriptOf([
      call(1, "dup"),
      user(2, "interject"),
      call(3, "dup", "deploy"),
      request(4, "dup"),
      decision(5, "dup", true),
      result(6, "dup", "second", false, "deploy"),
      result(7, "dup", "first"),
    ])
    expect(toolsRow(t.rows, 1).calls[0]).toEqual({
      toolCallId: "dup",
      name: "echo",
      seq: 1,
      args: { q: 1 },
      resultSeq: 7,
      status: "ok",
    })
    expect(toolsRow(t.rows, 3).calls[0]).toMatchObject({
      name: "deploy",
      resultSeq: 6,
      status: "ok",
      decision: { approved: true, by: "alice" },
    })
  })

  it("孤儿结果自成一行：锚在结果 seq、args 为 undefined、名字取结果里的", () => {
    const t = transcriptOf([user(1, "hi"), result(2, "lost", "Error: boom", true, "fetch")])
    expect(toolsRow(t.rows, 2).calls).toEqual([
      {
        toolCallId: "lost",
        name: "fetch",
        seq: 2,
        args: undefined,
        resultSeq: 2,
        status: "error",
        note: "Error: boom",
      },
    ])
  })
})

describe("transcriptOf：调用状态", () => {
  it("ok / error / denied / awaiting_approval / pending 五种", () => {
    const long = "x".repeat(300)
    const t = transcriptOf([
      call(1, "ok"),
      call(2, "err"),
      call(3, "ttl"),
      call(4, "rule"),
      call(5, "wait"),
      call(6, "pend"),
      call(7, "unknown"),
      call(8, "long"),
      result(9, "ok", "fine"),
      result(10, "err", "\n  Error: the disk is full  \nstack line 1\nstack line 2", true),
      // ttl 过期：先批准、后按过期拒绝，取最后一条
      decision(11, "ttl", true),
      decision(12, "ttl", false, "reins", "approval expired"),
      result(13, "ttl", "Denied: approval expired", true),
      // 规则拒绝：结论 + isError 结果，判 denied 而不是 error
      decision(14, "rule", false, "policy:no-prod"),
      result(15, "rule", "Denied by policy", true),
      request(16, "wait"),
      result(
        17,
        "unknown",
        "Outcome unknown: the run was interrupted (started at 2026-12-01T09:00:00.000Z)",
        true,
      ),
      result(18, "long", long, true),
    ])
    const calls = toolsRow(t.rows, 1).calls
    const by = (id: string) => calls.find((c) => c.toolCallId === id)
    expect(by("ok")).toMatchObject({ status: "ok" })
    expect(by("ok")).not.toHaveProperty("note")
    expect(by("err")).toMatchObject({ status: "error", note: "Error: the disk is full" })
    expect(by("ttl")).toMatchObject({
      status: "denied",
      resultSeq: 13,
      decision: { approved: false, by: "reins", reason: "approval expired" },
    })
    expect(by("ttl")).not.toHaveProperty("note")
    expect(by("rule")).toMatchObject({
      status: "denied",
      decision: { approved: false, by: "policy:no-prod" },
    })
    expect(by("wait")).toMatchObject({ status: "awaiting_approval" })
    expect(by("wait")).not.toHaveProperty("resultSeq")
    expect(by("pend")).toEqual({
      toolCallId: "pend",
      name: "echo",
      seq: 6,
      args: { q: 6 },
      status: "pending",
    })
    expect(by("unknown")?.note).toBe(
      "Outcome unknown: the run was interrupted (started at 2026-12-01T09:00:00.000Z)",
    )
    const note = by("long")?.note ?? ""
    expect(note).toHaveLength(TRANSCRIPT_NOTE_MAX)
    expect(note.endsWith("…")).toBe(true)
  })

  it("读不出的结果不挂：调用保持 pending，另有一行 unreadable", () => {
    const t = transcriptOf([
      call(1, "c1"),
      ev(
        2,
        "core.tool_result",
        { toolCallId: "c1", name: "echo", content: [], isError: "no" },
        {
          actor: "tool",
          trust: "untrusted",
        },
      ),
    ])
    expect(toolsRow(t.rows, 1).calls[0]?.status).toBe("pending")
    expect(t.rows[1]).toEqual({ kind: "unreadable", seq: 2, type: "core.tool_result" })
  })
})

describe("transcriptOf：交接与 run 结局", () => {
  it("handoff_out；stopped、paused 带 code / note、error 带 category；done 与 handoff 结局不出行", () => {
    const sys = { actor: "system", trust: "system" }
    const t = transcriptOf([
      ev(1, "core.run_paused", { reason: "host", stopped: true, awaiting: [] }, sys),
      ev(2, "core.run_paused", { reason: "budget", code: "acme.credits", note: "credits ran out" }, sys),
      ev(3, "core.run_ended", { status: "error", category: "provider" }, sys),
      ev(4, "core.run_ended", { status: "done" }, sys),
      ev(
        5,
        "core.handoff",
        { toSessionId: "s2", summary: "carry on", reason: "too long" },
        { actor: "model", trust: "model" },
      ),
      ev(6, "core.run_ended", { status: "handoff", toSessionId: "s2" }, sys),
    ])
    expect(t.rows).toEqual([
      { kind: "run_end", seq: 1, at: 1001, end: { outcome: "stopped", stoppedBy: "user" } },
      {
        kind: "run_end",
        seq: 2,
        at: 1002,
        end: { outcome: "paused", reason: "budget", code: "acme.credits", note: "credits ran out" },
      },
      { kind: "run_end", seq: 3, at: 1003, end: { outcome: "error", category: "provider" } },
      { kind: "handoff_out", seq: 5, at: 1005, toSessionId: "s2", summary: "carry on" },
    ])
  })

  it("TanStack 形状：tools_bound 无 marksEnd、run_paused 无 stopped → 停止显示为 paused(host)", () => {
    const sys = { actor: "system", trust: "system" }
    const t = transcriptOf([
      ev(1, "core.tools_bound", { toolNames: ["echo"], configHash: "h" }, sys),
      user(2, "hi"),
      ev(3, "core.run_paused", { reason: "host" }, sys),
    ])
    expect(kinds(t.rows)).toEqual(["message@2", "run_end@3"])
    expect(t.rows[1]).toMatchObject({ end: { outcome: "paused", reason: "host" } })
  })
})

describe("transcriptOf 与 runLoop 集成", () => {
  it("真实日志：用户消息、合一行的调用（一个成功、一个等审批）、审批暂停", async () => {
    const echo = defineTool<Record<string, never>>({
      name: "echo",
      risk: "low",
      description: "",
      inputSchema: {},
      execute: () => "ok",
    })
    const deploy = defineTool<Record<string, never>>({
      name: "deploy",
      description: "",
      inputSchema: {},
      needsApproval: true,
      execute: () => "deployed",
    })
    const log = new InMemoryEventLog()
    let t = 1_800_000_000_000
    let n = 0
    const gen = runLoop({
      sessionId: "s1",
      log,
      lowering: new ScriptedLowering([
        { drafts: [think("plan"), say("on it"), callTool("c1", "echo", {}), callTool("c2", "deploy", {})] },
      ]),
      model: { provider: "scripted", id: "scripted" },
      tools: [echo, deploy],
      input: "ship it",
      now: () => ++t,
      newId: () => `id${++n}`,
    })
    let step = await gen.next()
    while (!step.done) step = await gen.next()
    expect((step.value as RunResult).status).toBe("paused")

    const raw: Event[] = []
    for await (const e of log.read("s1")) raw.push(e)
    const tr = transcriptOf(raw)
    expect(tr.skipped).toBe(0)
    expect(tr.rows.map((r) => r.kind)).toEqual(["message", "reply", "tools", "run_end"])
    const tools = tr.rows[2]
    if (tools?.kind !== "tools") throw new Error("expected tools row")
    expect(tools.calls.map((c) => [c.name, c.status])).toEqual([
      ["echo", "ok"],
      ["deploy", "awaiting_approval"],
    ])
    expect(tr.rows[3]).toMatchObject({ kind: "run_end", end: { outcome: "paused", reason: "approval" } })
  })
})
