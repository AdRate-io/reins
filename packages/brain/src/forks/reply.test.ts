/**
 * 分支回复（异步分支 fork 方案第二节「回复怎么回去」）：branchReplyOf 的结局映射与取文范围、branchReplyDraft 的正文与壳字段。
 */
import { type Event, STOPPED_NOTE, stopTextsOf } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { type BranchReply, branchReplyDraft, branchReplyOf } from "./reply.js"
import { FORK_REPLY_SOURCE, FORK_TASK_SOURCE, forkReplyTruncatedText } from "./rules.js"

type Row = [type: string, payload?: unknown, extra?: Record<string, unknown>]

function build(rows: readonly Row[]): Event[] {
  return rows.map(
    ([type, payload = {}, extra = {}], i) =>
      ({
        id: `e${i + 1}`,
        sessionId: "b",
        seq: i + 1,
        at: 1000 + i,
        type,
        schemaVersion: type === "core.user_message" || type === "core.tool_result" ? 2 : 1,
        actor: "model",
        trust: "model",
        payload,
        ...extra,
      }) as Event,
  )
}

const BOUND: Row = ["core.tools_bound", { tools: [], configHash: "h", marksEnd: true }]
const USER = (text: string): Row => ["core.user_message", { content: [{ type: "text", text }] }]
const TASK: Row = [
  "core.user_message",
  { content: [{ type: "text", text: "task" }] },
  { provenance: { source: FORK_TASK_SOURCE, ref: "main" } },
]
const TEXT = (text: string): Row => ["core.model_text", { text }]
const CALL = (id: string): Row => ["core.tool_call", { toolCallId: id, name: "t", args: {} }]
const RESULT = (id: string): Row => [
  "core.tool_result",
  { toolCallId: id, name: "t", content: [], isError: false },
]
const DONE: Row = ["core.run_ended", { status: "done" }]

describe("branchReplyOf：结局映射", () => {
  it("done / handoff / error / paused（code 与 awaiting 有才带）", () => {
    const base: Row[] = [BOUND, TASK, BOUND, TEXT("answer")]
    expect(branchReplyOf(build([...base, DONE]))).toEqual({ status: "done", seq: 5, text: "answer" })
    expect(
      branchReplyOf(build([...base, ["core.run_ended", { status: "handoff", toSessionId: "next" }]])),
    ).toEqual({
      status: "handoff",
      seq: 5,
      toSessionId: "next",
      text: "answer",
    })
    expect(
      branchReplyOf(build([...base, ["core.run_ended", { status: "error", category: "lowering" }]])),
    ).toEqual({
      status: "error",
      seq: 5,
      category: "lowering",
      text: "answer",
    })
    expect(branchReplyOf(build([...base, ["core.run_paused", { reason: "budget" }]]))).toEqual({
      status: "paused",
      seq: 5,
      reason: "budget",
      stopped: false,
      text: "answer",
    })
    // 分支的子代理卡住（core run_paused.subagents）原样带出，与分支自己的预算暂停分得开
    const subagents = [
      { toolCallId: "p1", childSessionId: "b:p1", reason: "budget", code: "reins.compact_stalled" },
    ]
    expect(
      branchReplyOf(build([...base, ["core.run_paused", { reason: "budget", awaiting: [], subagents }]])),
    ).toEqual({
      status: "paused",
      seq: 5,
      reason: "budget",
      stopped: false,
      awaiting: [],
      subagents,
      text: "answer",
    })
    const awaiting = [{ kind: "approval", toolCallId: "c1", name: "t", requestedAt: 1 }]
    expect(
      branchReplyOf(
        build([
          ...base,
          ["core.run_paused", { reason: "approval", awaiting, code: "reins.approval", stopped: true }],
        ]),
      ),
    ).toEqual({
      status: "paused",
      seq: 5,
      reason: "approval",
      stopped: true,
      stoppedBy: "user",
      code: "reins.approval",
      awaiting,
      text: "answer",
    })
  })

  it("谁停的：按 run_paused 的 note 判，宿主收尾那句是 host，其余（含缺 note）一律 user", () => {
    const base: Row[] = [BOUND, TASK, BOUND, TEXT("answer")]
    const paused = (payload: Record<string, unknown>) =>
      branchReplyOf(build([...base, ["core.run_paused", { reason: "host", awaiting: [], ...payload }]]))
    expect(paused({ stopped: true, note: STOPPED_NOTE })).toMatchObject({ stopped: true, stoppedBy: "user" })
    expect(paused({ stopped: true, note: stopTextsOf({ by: "host" }).note })).toMatchObject({
      stopped: true,
      stoppedBy: "host",
    })
    expect(paused({ stopped: true })).toMatchObject({ stopped: true, stoppedBy: "user" })
    // 不是停止的暂停不带 stoppedBy
    expect(paused({})).not.toHaveProperty("stoppedBy")
  })

  it("在跑（只有 tools_bound）、没有任何 run、读不出最后一条标记 → unknown", () => {
    expect(branchReplyOf(build([BOUND, TASK]))).toEqual({ status: "unknown" })
    expect(branchReplyOf(build([USER("hi")]))).toEqual({ status: "unknown" })
    expect(
      branchReplyOf(build([BOUND, TASK, BOUND, TEXT("x"), ["core.run_ended", { status: "weird" }]])),
    ).toEqual({
      status: "unknown",
    })
  })
})

describe("branchReplyOf：本次 run 的正文", () => {
  it("最后一条 tool_call 之后的正文；没有 tool_call 取全部；换行拼接、trim", () => {
    expect(
      branchReplyOf(
        build([
          BOUND,
          TASK,
          BOUND,
          TEXT("plan"),
          CALL("c1"),
          RESULT("c1"),
          TEXT(" final "),
          TEXT("more "),
          DONE,
        ]),
      ),
    ).toMatchObject({ text: "final \nmore" })
    expect(branchReplyOf(build([BOUND, TASK, BOUND, TEXT("a"), TEXT("b"), DONE]))).toMatchObject({
      text: "a\nb",
    })
  })

  it("续跑 run 只取续跑 run 的正文", () => {
    const rows: Row[] = [
      BOUND,
      TASK,
      BOUND,
      TEXT("asking"),
      CALL("c1"),
      ["core.approval_request", { toolCallId: "c1" }],
      ["core.run_paused", { reason: "approval" }],
      BOUND,
      ["core.run_resumed", {}],
      ["core.approval_decision", { toolCallId: "c1", approved: true }],
      RESULT("c1"),
      TEXT("after resume"),
      DONE,
    ]
    expect(branchReplyOf(build(rows))).toMatchObject({ status: "done", text: "after resume" })
  })

  it("起步即中止的 run（上一个 run 正常结束）→ 空串", () => {
    const rows: Row[] = [
      BOUND,
      TASK,
      BOUND,
      TEXT("old"),
      DONE,
      ["core.run_paused", { reason: "host", stopped: true }],
    ]
    expect(branchReplyOf(build(rows))).toMatchObject({ status: "paused", stopped: true, text: "" })
  })

  it("零输出就失败的 run → 空串", () => {
    const rows: Row[] = [
      BOUND,
      TASK,
      BOUND,
      ["core.error", {}],
      ["core.run_ended", { status: "error", category: "lowering" }],
    ]
    expect(branchReplyOf(build(rows))).toMatchObject({ status: "error", text: "" })
  })

  it("分支首个 run 起步即中止：P 是复制来的 tools_bound → 空串，绝不取到主会话的正文", () => {
    const rows: Row[] = [
      BOUND,
      USER("hi"),
      TEXT("main session words"),
      TASK,
      ["core.run_paused", { reason: "host", stopped: true }],
    ]
    expect(branchReplyOf(build(rows))).toMatchObject({ status: "paused", text: "" })
  })

  it("上一个 run 被中断、紧接着起步即中止的停止 run：取被中断 run 最后说的话", () => {
    const rows: Row[] = [
      BOUND,
      TASK,
      BOUND,
      TEXT("halfway there"),
      ["core.run_paused", { reason: "host", stopped: true }],
    ]
    expect(branchReplyOf(build(rows))).toMatchObject({ status: "paused", text: "halfway there" })
  })

  it("ext.*、非壳元素、坏 model_text 不致抛错", () => {
    const rows = [
      ...build([
        BOUND,
        TASK,
        BOUND,
        ["ext.foo.bar", { x: 1 }],
        ["core.model_text", { text: 5 }],
        TEXT("ok"),
        DONE,
      ]),
      null,
      "junk",
      { type: 1 },
    ]
    expect(branchReplyOf(rows)).toMatchObject({ status: "done", text: "ok" })
  })

  it("不是分支的会话（没有任务）：任何 tools_bound 都算范围起点", () => {
    expect(branchReplyOf(build([BOUND, USER("x"), TEXT("hi"), DONE]))).toMatchObject({ text: "hi" })
  })
})

describe("branchReplyDraft", () => {
  const id = "main/fork/f1"
  const body = (r: Exclude<BranchReply, { status: "unknown" }>, maxChars?: number) => {
    const d = branchReplyDraft(id, r, maxChars !== undefined ? { maxChars } : {})
    return (d.payload as { content: { text: string }[] }).content[0]?.text
  }

  it("各结局正文逐字", () => {
    expect(body({ status: "done", seq: 9, text: "hello" })).toBe(`[Reply from branch "${id}"]\nhello`)
    expect(body({ status: "done", seq: 9, text: "" })).toBe(
      `[Branch "${id}" finished without a final reply.]`,
    )
    expect(body({ status: "handoff", seq: 9, toSessionId: "n", text: "bye" })).toBe(
      `[Branch "${id}" handed off to session "n".]\nIts last words:\nbye`,
    )
    expect(body({ status: "handoff", seq: 9, toSessionId: "n", text: "" })).toBe(
      `[Branch "${id}" handed off to session "n".]`,
    )
    expect(body({ status: "error", seq: 9, category: "lowering", text: "x" })).toBe(
      `[Branch "${id}" stopped with an error (lowering).]\nIts last words:\nx`,
    )
    // 用户停止：写明是用户的决定、不是故障（不带 stoppedBy 也按用户）
    expect(body({ status: "paused", seq: 9, reason: "host", stopped: true, text: "" })).toBe(
      `[Branch "${id}" was stopped by the user before finishing. It did not fail; the user chose to stop it.]`,
    )
    expect(
      body({ status: "paused", seq: 9, reason: "host", stopped: true, stoppedBy: "user", text: "z" }),
    ).toBe(
      `[Branch "${id}" was stopped by the user before finishing. It did not fail; the user chose to stop it.]\nIts last words:\nz`,
    )
    // 宿主收尾遗留调用：不说"用户"
    expect(
      body({ status: "paused", seq: 9, reason: "host", stopped: true, stoppedBy: "host", text: "" }),
    ).toBe(`[Branch "${id}" was stopped before finishing.]`)
    expect(body({ status: "paused", seq: 9, reason: "budget", stopped: false, text: "y" })).toBe(
      `[Branch "${id}" is paused (budget).]\nIts last words:\ny`,
    )
  })

  it("壳字段：user_message、actor host、untrusted、ref 带 seq", () => {
    expect(branchReplyDraft(id, { status: "done", seq: 42, text: "a" })).toEqual({
      type: "core.user_message",
      actor: "host",
      trust: "untrusted",
      provenance: { source: FORK_REPLY_SOURCE, ref: `${id}#42` },
      payload: { content: [{ type: "text", text: `[Reply from branch "${id}"]\na` }] },
    })
  })

  it("超过 maxChars：截到 maxChars，正文末尾接截断说明", () => {
    const long = "a".repeat(1500)
    expect(body({ status: "done", seq: 1, text: long }, 1000)).toBe(
      `[Reply from branch "${id}"]\n${"a".repeat(1000)}\n${forkReplyTruncatedText(id, 1000)}`,
    )
    expect(body({ status: "error", seq: 1, category: "c", text: long }, 1000)).toBe(
      `[Branch "${id}" stopped with an error (c).]\nIts last words:\n${"a".repeat(1000)}\n${forkReplyTruncatedText(id, 1000)}`,
    )
    expect(body({ status: "done", seq: 1, text: "a".repeat(20000) })).toBe(
      `[Reply from branch "${id}"]\n${"a".repeat(20000)}`,
    )
  })

  it("unknown 抛错；maxChars 须是 ≥ 1000 的整数", () => {
    expect(() => branchReplyDraft(id, { status: "unknown" } as never)).toThrow(
      "branchReplyDraft needs a finished branch reply, got status unknown",
    )
    for (const bad of [999, 1000.5, Number.NaN])
      expect(() => branchReplyDraft(id, { status: "done", seq: 1, text: "" }, { maxChars: bad })).toThrow(
        "branchReplyDraft maxChars must be an integer >= 1000, got",
      )
  })
})
