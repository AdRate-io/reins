/**
 * 分支回复（异步分支 fork 方案第二节「回复怎么回去」）：branchReplyOf 的结局映射与取文范围、branchReplyDraft 的正文与壳字段。
 */
import { type Event, STOPPED_NOTE, stopTextsOf } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import {
  approvalCommentDraft,
  type BranchReply,
  branchApprovalCommentsOf,
  branchMessagesOf,
  branchReplyDraft,
  branchReplyOf,
  stoppedNoticeBodyOf,
  stoppedNoticeOf,
} from "./reply.js"
import {
  BRANCH_APPROVAL_COMMENT_SOURCE,
  BRANCH_MESSAGE_OPENING,
  BRANCH_MESSAGE_SOURCE,
  BRANCH_REPLY_SOURCE,
  BRANCH_TASK_SOURCE,
  branchReplyTruncatedText,
} from "./rules.js"
import { branchTaskOf, openedBranchOf } from "./task.js"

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
  { provenance: { source: BRANCH_TASK_SOURCE, ref: "main" } },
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

  it("budgetPauses：数分支任务之后的单次运行触顶（含这一次）；上下文触顶、整理卡住、停止都不给，主会话复制来的历史不计", () => {
    const perRun: Row = ["core.run_paused", { reason: "budget", code: "reins.budget", note: "turns 30/30" }]
    // 任务之前（从主会话复制来的历史）也有一次单次运行触顶：不计
    const base: Row[] = [BOUND, perRun, BOUND, TASK, BOUND, TEXT("a")]
    expect(branchReplyOf(build([...base, perRun]))).toMatchObject({ code: "reins.budget", budgetPauses: 1 })
    const third: Row[] = [...base, perRun, BOUND, TEXT("b"), perRun, BOUND, TEXT("c"), perRun]
    expect(branchReplyOf(build(third))).toMatchObject({ budgetPauses: 3 })
    // 中间夹一次上下文触顶：不计入，但这一次是单次运行触顶照数
    const mixed: Row[] = [
      ...base,
      perRun,
      BOUND,
      ["core.run_paused", { reason: "budget", code: "reins.budget_context" }],
      BOUND,
      perRun,
    ]
    expect(branchReplyOf(build(mixed))).toMatchObject({ budgetPauses: 2 })
    for (const payload of [
      { reason: "budget", code: "reins.budget_context" },
      { reason: "budget", code: "reins.compact_stalled" },
      { reason: "budget", code: "reins.budget", stopped: true },
      { reason: "budget" },
    ])
      expect(branchReplyOf(build([...base, ["core.run_paused", payload]]))).not.toHaveProperty("budgetPauses")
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
    // 新事件读结构化的 stoppedBy（2026-12-15），四种原样
    for (const by of ["user", "host", "parent", "cascade"])
      expect(paused({ stopped: true, stoppedBy: by })).toMatchObject({ stopped: true, stoppedBy: by })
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
      `[Branch "${id}" was stopped by the user before finishing. It did not fail; the user chose to stop it. The user's intent may have changed; confirm it with the user before continuing.]`,
    )
    expect(
      body({ status: "paused", seq: 9, reason: "host", stopped: true, stoppedBy: "user", text: "z" }),
    ).toBe(
      `[Branch "${id}" was stopped by the user before finishing. It did not fail; the user chose to stop it. The user's intent may have changed; confirm it with the user before continuing.]\nIts last words:\nz`,
    )
    // 宿主收尾遗留调用：不说"用户"
    expect(
      body({ status: "paused", seq: 9, reason: "host", stopped: true, stoppedBy: "host", text: "" }),
    ).toBe(`[Branch "${id}" was stopped before finishing.]`)
    // 主会话经 branch_stop 停的（只出现在 afterLate 补投里）与随主会话连带停的：提可唤醒（刻意不对称）
    expect(
      body({ status: "paused", seq: 9, reason: "host", stopped: true, stoppedBy: "parent", text: "w" }),
    ).toBe(`[Branch "${id}" was stopped at your request (branch_stop) before finishing.]\nIts last words:\nw`)
    expect(
      body({ status: "paused", seq: 9, reason: "host", stopped: true, stoppedBy: "cascade", text: "" }),
    ).toBe(
      `[Branch "${id}" was stopped together with this session when the user stopped the session. It did not fail. branch_send wakes it to continue from where it stopped.]`,
    )
    // 用户停的那句绝不提可唤醒（2026-12-14 先问用户）
    expect(
      body({ status: "paused", seq: 9, reason: "host", stopped: true, stoppedBy: "user", text: "" }),
    ).not.toMatch(/branch_send|wake/)
    expect(body({ status: "paused", seq: 9, reason: "budget", stopped: false, text: "y" })).toBe(
      `[Branch "${id}" is paused (budget).]\nIts last words:\ny`,
    )
  })

  it("单次运行触顶（reins.budget）讲准事实与第几次，n = 1 / 2 / 3 / 11 逐字；其余原因码仍是现行措辞", () => {
    const perRun = (n?: number, text = "") =>
      body({
        status: "paused",
        seq: 9,
        reason: "budget",
        stopped: false,
        code: "reins.budget",
        ...(n !== undefined ? { budgetPauses: n } : {}),
        text,
      })
    const head = `[Branch "${id}" paused before finishing: its run reached the per-run limit the host set.`
    const tail =
      " It did not fail; the limit only caps each run so a branch cannot run away. branch_send continues it from where it stopped with a fresh run budget. Continuing spends more; if you continue it, cc the user (an FYI, not a request for approval).]"
    expect(perRun(1)).toBe(`${head}${tail}`)
    expect(perRun(undefined, "y")).toBe(`${head}${tail}\nIts last words:\ny`)
    expect(perRun(2)).toBe(`${head} This is the 2nd time it has reached the limit on this task.${tail}`)
    expect(perRun(3)).toBe(`${head} This is the 3rd time it has reached the limit on this task.${tail}`)
    expect(perRun(11)).toBe(`${head} This is the 11th time it has reached the limit on this task.${tail}`)
    for (const code of ["reins.budget_context", "reins.compact_stalled", "acme.credits"])
      expect(body({ status: "paused", seq: 9, reason: "budget", stopped: false, code, text: "" }), code).toBe(
        `[Branch "${id}" is paused (budget).]`,
      )
    expect(body({ status: "paused", seq: 9, reason: "host", stopped: false, text: "" })).toBe(
      `[Branch "${id}" is paused (host).]`,
    )
  })

  it("壳字段：user_message、actor host、untrusted、ref 带 seq", () => {
    expect(branchReplyDraft(id, { status: "done", seq: 42, text: "a" })).toEqual({
      type: "core.user_message",
      actor: "host",
      trust: "untrusted",
      provenance: { source: BRANCH_REPLY_SOURCE, ref: `${id}#42` },
      payload: { content: [{ type: "text", text: `[Reply from branch "${id}"]\na` }] },
    })
  })

  it("超过 maxChars：截到 maxChars，正文末尾接截断说明", () => {
    const long = "a".repeat(1500)
    expect(body({ status: "done", seq: 1, text: long }, 1000)).toBe(
      `[Reply from branch "${id}"]\n${"a".repeat(1000)}\n${branchReplyTruncatedText(id, 1000)}`,
    )
    expect(body({ status: "error", seq: 1, category: "c", text: long }, 1000)).toBe(
      `[Branch "${id}" stopped with an error (c).]\nIts last words:\n${"a".repeat(1000)}\n${branchReplyTruncatedText(id, 1000)}`,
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

describe("branchTaskOf / openedBranchOf / branchMessagesOf：子代理类名与老工具名", () => {
  it("branchTaskOf：delegate 写的任务带合规 delegateKind 时给出 agentKind；不合规或 fork 任务不给", () => {
    const task = (meta?: unknown): Row => [
      "core.user_message",
      { content: [{ type: "text", text: "t" }], ...(meta !== undefined ? { meta } : {}) },
      { provenance: { source: BRANCH_TASK_SOURCE, ref: "main" } },
    ]
    expect(branchTaskOf(build([task({ delegateKind: "reviewer" })]))).toEqual({
      seq: 1,
      parentSessionId: "main",
      agentKind: "reviewer",
    })
    expect(branchTaskOf(build([task({ delegateKind: "Bad Kind" })]))).toEqual({
      seq: 1,
      parentSessionId: "main",
    })
    expect(branchTaskOf(build([task()]))).toEqual({ seq: 1, parentSessionId: "main" })
  })

  const call = (id: string, name: string, args: unknown): Row => [
    "core.tool_call",
    { toolCallId: id, name, args },
  ]
  const result = (id: string, name: string, isError = false): Row => [
    "core.tool_result",
    { toolCallId: id, name, content: [], isError },
  ]
  const derive = (id: string) => `main/fork/${id}`

  it("openedBranchOf：认成功的 fork / delegate（带 to），不认失败的、别的工具与推不出的", () => {
    const rows = build([
      BOUND,
      call("f1", "fork", { task: "a" }),
      call("d1", "delegate", { task: "b", to: "reviewer" }),
      call("d2", "delegate", { task: "c", to: "reviewer" }),
      call("x1", "other", {}),
      result("f1", "fork"),
      result("d1", "delegate"),
      result("d2", "delegate", true),
      result("x1", "other"),
    ])
    expect(openedBranchOf(rows, "main/fork/f1", derive)).toEqual({ toolCallId: "f1", name: "fork" })
    expect(openedBranchOf(rows, "main/fork/d1", derive)).toEqual({
      toolCallId: "d1",
      name: "delegate",
      agentKind: "reviewer",
    })
    expect(openedBranchOf(rows, "main/fork/d2", derive)).toBeUndefined()
    expect(openedBranchOf(rows, "main/fork/x1", derive)).toBeUndefined()
    expect(openedBranchOf(rows, "main/fork/f1", () => undefined)).toBeUndefined()
  })

  it("老会话（改名前）：fork + fork_send 的组合照样认出分支、重建追加消息，与新名逐字同形", () => {
    const rows = build([
      BOUND,
      call("f1", "fork", { task: "a" }),
      result("f1", "fork"),
      call("s1", "fork_send", { branch: "main/fork/f1", message: " old " }),
      result("s1", "fork_send"),
      call("s2", "branch_send", { branch: "main/fork/f1", message: "new" }),
      result("s2", "branch_send"),
    ]).map((e) => ({ ...e, sessionId: "main" }))
    expect(openedBranchOf(rows, "main/fork/f1", derive)).toEqual({ toolCallId: "f1", name: "fork" })
    expect(branchMessagesOf(rows, "main/fork/f1")).toEqual([
      {
        type: "core.user_message",
        actor: "model",
        provenance: { source: BRANCH_MESSAGE_SOURCE, ref: "main/s1" },
        payload: { content: [{ type: "text", text: `${BRANCH_MESSAGE_OPENING}\n\nold` }] },
      },
      {
        type: "core.user_message",
        actor: "model",
        provenance: { source: BRANCH_MESSAGE_SOURCE, ref: "main/s2" },
        payload: { content: [{ type: "text", text: `${BRANCH_MESSAGE_OPENING}\n\nnew` }] },
      },
    ])
  })
})

describe("审批意见：branchApprovalCommentsOf / approvalCommentDraft", () => {
  const decision = (toolCallId: string, payload: Record<string, unknown>, actor = "host"): Row => [
    "core.approval_decision",
    { toolCallId, ...payload },
    { actor, trust: actor === "host" ? "principal" : "system" },
  ]
  const call = (id: string, name: string): Row => ["core.tool_call", { toolCallId: id, name, args: {} }]

  it("只取任务之后、actor host、意见非空的结论；策略拒绝（system）与复制来的主会话结论不算；工具名查找", () => {
    const rows = build([
      BOUND,
      call("m1", "deploy"),
      // 复制来的主会话自己的结论（seq 在任务之前）
      decision("m1", { approved: false, by: "alice", reason: "not now" }),
      TASK,
      BOUND,
      call("c1", "send_email"),
      decision("c1", { approved: false, by: "alice", reason: "  以后别群发  " }),
      call("c2", "deploy"),
      decision("c2", { approved: true, by: "alice", reason: "ok, but tag it" }),
      call("c3", "deploy"),
      decision("c3", { approved: false, by: "policy:p1", reason: "blocked" }, "system"),
      decision("c4", { approved: false, by: "alice", reason: "   " }),
      decision("c5", { approved: false, by: "timer", reason: "timed out" }),
    ])
    expect(branchApprovalCommentsOf(rows)).toEqual([
      {
        seq: 7,
        toolCallId: "c1",
        toolName: "send_email",
        approved: false,
        by: "alice",
        reason: "以后别群发",
      },
      { seq: 9, toolCallId: "c2", toolName: "deploy", approved: true, by: "alice", reason: "ok, but tag it" },
      { seq: 13, toolCallId: "c5", toolName: "a tool", approved: false, by: "timer", reason: "timed out" },
    ])
    // 不是分支：空
    expect(
      branchApprovalCommentsOf(
        build([BOUND, call("c1", "x"), decision("c1", { approved: false, by: "a", reason: "r" })]),
      ),
    ).toEqual([])
  })

  it("草稿：两种正文逐字、壳字段、who 校验、意见截断到 2000", () => {
    const comment = {
      seq: 7,
      toolCallId: "c1",
      toolName: "send_email",
      approved: false,
      by: "alice",
      reason: "以后别群发",
    }
    expect(approvalCommentDraft("main/fork/f1", comment)).toEqual({
      type: "core.user_message",
      actor: "host",
      trust: "principal",
      provenance: { source: BRANCH_APPROVAL_COMMENT_SOURCE, ref: "main/fork/f1#7" },
      payload: {
        content: [
          {
            type: "text",
            text: '[The user denied branch "main/fork/f1"\'s request to call send_email and commented: "以后别群发" The branch has received this comment and is handling it.]',
          },
        ],
      },
    })
    const textOf = (d: ReturnType<typeof approvalCommentDraft>) =>
      (d.payload as { content: { text: string }[] }).content[0]?.text
    expect(textOf(approvalCommentDraft("b", { ...comment, approved: true }, { who: "Alice" }))).toBe(
      '[Alice approved branch "b"\'s request to call send_email and commented: "以后别群发" The branch has received this comment and is handling it.]',
    )
    expect(BRANCH_APPROVAL_COMMENT_SOURCE).toBe("fork.approval_comment")
    for (const who of ["", "a\nb", "x".repeat(65)])
      expect(() => approvalCommentDraft("b", comment, { who })).toThrow(RangeError)
    const long = textOf(approvalCommentDraft("b", { ...comment, reason: "r".repeat(3000) })) ?? ""
    expect(long).toContain(`"${"r".repeat(2000)}"`)
    expect(long).not.toContain("r".repeat(2001))
  })
})

describe("停止通知逐字快照（有框投回主会话、无框接在 branch_stop 结果里）", () => {
  const SNAPSHOT = {
    user: 'Branch "b" was stopped by the user before finishing. It did not fail; the user chose to stop it. The user\'s intent may have changed; confirm it with the user before continuing.',
    cascade:
      'Branch "b" was stopped together with this session when the user stopped the session. It did not fail. branch_send wakes it to continue from where it stopped.',
    host: 'Branch "b" was stopped before finishing.',
  } as const

  it("user / cascade / host × 有框 / 无框 逐字不变；缺省来源按 user", () => {
    for (const by of ["user", "cascade", "host"] as const) {
      expect(stoppedNoticeOf("b", by), by).toBe(`[${SNAPSHOT[by]}]`)
      expect(stoppedNoticeBodyOf("b", by), by).toBe(SNAPSHOT[by])
    }
    expect(stoppedNoticeOf("b", undefined)).toBe(`[${SNAPSHOT.user}]`)
    expect(stoppedNoticeBodyOf("b", undefined)).toBe(SNAPSHOT.user)
  })
})
