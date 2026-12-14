/**
 * 名额判定纯函数（2026-12-07 handler 进程内投递方案第一节、4.4）逐格锁住：
 * `wakeAllowed` 的策略表、`stopNeeded` 的补记判定、`decideWake` 的一次判定。时间线手搭，不起 run。
 */
import {
  type AwaitingCall,
  type CoreEventType,
  createCoreEvent,
  createCoreRegistry,
  type Event,
  type RunStatus,
} from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import type { WakePolicy } from "./types.js"
import { decideWake, type SlotSignal, stopNeeded, type WakeRequest, wakeAllowed } from "./wake.js"

const registry = createCoreRegistry()

/** 手搭时间线：按调用顺序分配 seq，从 1 起 */
function timeline() {
  const events: Event[] = []
  const push = (
    type: CoreEventType,
    payload: unknown,
    extra: { provenance?: { source: string; ref: string } } = {},
  ) => {
    const seq = events.length + 1
    const actor =
      type === "core.user_message"
        ? "host"
        : type === "core.tool_call" || type === "core.model_text" || type === "core.model_thinking"
          ? "model"
          : type === "core.tool_result"
            ? "tool"
            : "system"
    events.push(
      createCoreEvent(registry, {
        type,
        actor,
        payload,
        ...extra,
        sessionId: "s1",
        seq,
        at: 1000 + seq,
        id: `e${seq}`,
      } as Parameters<typeof createCoreEvent>[1]),
    )
    return seq
  }
  const b = {
    events,
    toolsBound(marksEnd = true) {
      push("core.tools_bound", { toolNames: [], configHash: "h", ...(marksEnd ? { marksEnd: true } : {}) })
      return b
    },
    user(ref?: string) {
      push(
        "core.user_message",
        { content: [{ type: "text", text: `u${events.length + 1}` }] },
        ref !== undefined ? { provenance: { source: "app:x", ref } } : {},
      )
      return b
    },
    note(ref?: string) {
      push(
        "core.system_note",
        { kind: "host", text: "n" },
        ref !== undefined ? { provenance: { source: "app:x", ref } } : {},
      )
      return b
    },
    ext(ref: string) {
      const seq = events.length + 1
      events.push({
        id: `e${seq}`,
        sessionId: "s1",
        seq,
        at: 1000 + seq,
        type: "ext.note",
        schemaVersion: 1,
        actor: "host",
        trust: "untrusted",
        provenance: { source: "app:x", ref },
        payload: {},
      })
      return b
    },
    text() {
      push("core.model_text", { text: "好的" })
      return b
    },
    thinking() {
      push("core.model_thinking", { text: "想想" })
      return b
    },
    call(id: string) {
      push("core.tool_call", { toolCallId: id, name: "deploy", args: {} })
      return b
    },
    paused(p: { reason?: "approval" | "budget" | "host"; awaiting?: AwaitingCall[]; stopped?: true } = {}) {
      push("core.run_paused", {
        reason: p.reason ?? "host",
        ...(p.awaiting !== undefined ? { awaiting: p.awaiting } : {}),
        ...(p.stopped ? { stopped: true } : {}),
      })
      return b
    },
    stoppedPause() {
      return b.paused({ reason: "host", awaiting: [], stopped: true })
    },
    done() {
      push("core.run_ended", { status: "done" })
      return b
    },
    handoff() {
      push("core.run_ended", { status: "handoff", toSessionId: "s2" })
      return b
    },
    error() {
      push("core.run_ended", { status: "error", category: "provider" })
      return b
    },
  }
  return b
}

const key = (ref: string) => `app:x\u0000${ref}`
const APPROVAL: AwaitingCall = { kind: "approval", toolCallId: "c1", name: "deploy", requestedAt: 1 }

describe("wakeAllowed（方案第一节的表）", () => {
  const S = (s: RunStatus) => s
  const rows: [string, RunStatus, Record<WakePolicy, boolean>][] = [
    ["idle", S({ state: "idle" }), { auto: true, always: true, never: false }],
    [
      "interrupted",
      S({ state: "interrupted", seq: 1, startedAt: 0 }),
      { auto: true, always: true, never: false },
    ],
    ["done", S({ state: "done", seq: 1, endedAt: 0 }), { auto: true, always: true, never: false }],
    [
      "error",
      S({ state: "error", seq: 1, endedAt: 0, category: "provider" }),
      { auto: true, always: true, never: false },
    ],
    [
      "handoff",
      S({ state: "handoff", seq: 1, endedAt: 0, toSessionId: "s2" }),
      { auto: false, always: true, never: false },
    ],
    [
      "paused、awaiting 空数组（用户停止）",
      S({ state: "paused", seq: 1, endedAt: 0, reason: "host", stopped: true, awaiting: [] }),
      { auto: false, always: true, never: false },
    ],
    [
      "paused、awaiting 空数组（预算）",
      S({ state: "paused", seq: 1, endedAt: 0, reason: "budget", stopped: false, awaiting: [] }),
      { auto: false, always: true, never: false },
    ],
    [
      "paused、awaiting 非空（等审批）",
      S({ state: "paused", seq: 1, endedAt: 0, reason: "approval", stopped: false, awaiting: [APPROVAL] }),
      { auto: false, always: false, never: false },
    ],
    [
      "paused、awaiting 缺失（旧暂停，按在等处理）",
      S({ state: "paused", seq: 1, endedAt: 0, reason: "host", stopped: false, awaiting: undefined }),
      { auto: false, always: false, never: false },
    ],
    ["running", S({ state: "running" }), { auto: false, always: false, never: false }],
    ["unknown", S({ state: "unknown" }), { auto: false, always: false, never: false }],
  ]
  for (const [name, status, expected] of rows) {
    for (const policy of ["auto", "always", "never"] as const) {
      it(`${name} × ${policy} → ${expected[policy] ? "起" : "不起"}`, () => {
        expect(wakeAllowed(policy, status)).toBe(expected[policy])
      })
    }
  }
})

describe("stopNeeded", () => {
  it("最后一条 run 标记已是 stopped 的 run_paused → false（落过盘也一样）", () => {
    const t = timeline().toolsBound().user().stoppedPause().user("1").events
    expect(stopNeeded(t, false)).toBe(false)
    expect(stopNeeded(t, true)).toBe(false)
  })

  it("有 pending 调用 → true", () => {
    const t = timeline()
      .toolsBound()
      .user()
      .call("c1")
      .paused({ reason: "approval", awaiting: [APPROVAL] }).events
    expect(stopNeeded(t, false)).toBe(true)
  })

  it("最后一条标记是带 marksEnd 的 tools_bound（中断）→ true", () => {
    const t = timeline().toolsBound().user().text().events
    expect(stopNeeded(t, false)).toBe(true)
  })

  it("最后一条标记是不带 marksEnd 的 tools_bound → false", () => {
    const t = timeline().toolsBound(false).user().text().events
    expect(stopNeeded(t, false)).toBe(false)
  })

  it("done 且没落过盘 → false", () => {
    expect(stopNeeded(timeline().toolsBound().user().text().done().events, false)).toBe(false)
  })

  it("done 且落过盘 → true", () => {
    expect(stopNeeded(timeline().toolsBound().user().text().done().user("1").events, true)).toBe(true)
  })

  it("handoff 且落过盘 → false（交接结局不被盖掉）", () => {
    expect(stopNeeded(timeline().toolsBound().user().text().handoff().user("1").events, true)).toBe(false)
  })

  it("error 且落过盘 → true", () => {
    expect(stopNeeded(timeline().toolsBound().user().error().user("1").events, true)).toBe(true)
  })

  it("从没跑过 run、只有未回应的任务（子代理分支首跑前）→ true；有 wake: never 落盘的未回应消息同样 true", () => {
    expect(stopNeeded(timeline().user().events, false)).toBe(true)
    expect(stopNeeded(timeline().user("1").user("2").events, false)).toBe(true)
  })

  it("从没跑过 run 也没有输入 → false；只有不叫醒的 ext 事件 → false", () => {
    expect(stopNeeded(timeline().events, false)).toBe(false)
    expect(stopNeeded(timeline().ext("1").events, false)).toBe(false)
  })

  it("已有结局后有未回应消息、没落过盘：handoff / done / error 都 → false（只收窄到没有 run 标记）", () => {
    expect(stopNeeded(timeline().toolsBound().user().text().handoff().user("1").events, false)).toBe(false)
    expect(stopNeeded(timeline().toolsBound().user().text().done().user("1").events, false)).toBe(false)
    expect(stopNeeded(timeline().toolsBound().user().error().user("1").events, false)).toBe(false)
  })
})

describe("decideWake", () => {
  const decide = (p: {
    timeline: Event[]
    pending?: string[]
    requests?: WakeRequest[]
    signal?: SlotSignal
    stopSettled?: boolean
    flushedUnderStop?: boolean
    delivered?: Map<string, number>
  }) =>
    decideWake({
      timeline: p.timeline,
      registry,
      pending: new Set(p.pending ?? []),
      delivered: p.delivered ?? deliveredOf(p.timeline),
      requests: p.requests ?? [],
      signal: p.signal ?? "live",
      stopSettled: p.stopSettled ?? false,
      flushedUnderStop: p.flushedUnderStop ?? false,
    })
  /** 与 handler 一致：deliveredKeysOf 的口径（这里只用到 app:x 来源） */
  const deliveredOf = (t: Event[]) => {
    const m = new Map<string, number>()
    for (const e of t) {
      const ref = e.provenance?.ref
      if (e.provenance?.source === "app:x" && ref !== undefined)
        m.set(key(ref), Math.max(m.get(key(ref)) ?? 0, e.seq))
    }
    return m
  }
  const req = (wake: WakePolicy, ...refs: string[]): WakeRequest => ({
    wake,
    wakeOnly: false,
    keys: refs.map(key),
  })
  const wakeOnly = (wake: WakePolicy): WakeRequest => ({ wake, wakeOnly: true, keys: [] })
  const doneSession = () => timeline().toolsBound().user().text().done()

  describe("aborted", () => {
    it("信箱里有草稿 → fail", () => {
      expect(
        decide({
          timeline: doneSession().events,
          pending: [key("1")],
          requests: [req("always", "1")],
          signal: "aborted",
        }),
      ).toBe("fail")
    })
    it("信箱空 → done（即使有有效请求）", () => {
      expect(
        decide({ timeline: doneSession().user().events, requests: [wakeOnly("always")], signal: "aborted" }),
      ).toBe("done")
    })
  })

  describe("stopped", () => {
    it("有 pending 先 flush（会话需要补记也一样）", () => {
      const t = timeline().toolsBound().user().call("c1").events
      expect(
        decide({ timeline: t, pending: [key("1")], requests: [req("always", "1")], signal: "stopped" }),
      ).toBe("flush")
    })
    it("无 pending、stopNeeded 为真（有 pending 调用）→ stop", () => {
      const t = timeline()
        .toolsBound()
        .user()
        .call("c1")
        .paused({ reason: "approval", awaiting: [APPROVAL] }).events
      expect(decide({ timeline: t, signal: "stopped" })).toBe("stop")
    })
    it("无 pending、stopNeeded 为真（done 后停止时落过盘）→ stop", () => {
      const t = doneSession().user("1").events
      expect(decide({ timeline: t, signal: "stopped", flushedUnderStop: true })).toBe("stop")
    })
    it("无 pending、stopNeeded 为假（done、没落过盘）→ done", () => {
      expect(
        decide({ timeline: doneSession().events, signal: "stopped", requests: [wakeOnly("always")] }),
      ).toBe("done")
    })
    it("stopSettled → done（即使 stopNeeded 为真）", () => {
      const t = timeline().toolsBound().user().text().events
      expect(decide({ timeline: t, signal: "stopped", stopSettled: true })).toBe("done")
    })
  })

  describe("live", () => {
    it("只叫醒看 needsTurn：done 后有未回应的 user_message → run", () => {
      expect(decide({ timeline: doneSession().user().events, requests: [wakeOnly("auto")] })).toBe("run")
    })
    it("只叫醒看 needsTurn：done 后都已回应 → done", () => {
      expect(decide({ timeline: doneSession().events, requests: [wakeOnly("auto")] })).toBe("done")
    })
    it("只叫醒看 needsTurn：中断（带 marksEnd 的 tools_bound 收尾）→ run", () => {
      expect(decide({ timeline: timeline().toolsBound().events, requests: [wakeOnly("auto")] })).toBe("run")
    })
    it("只叫醒看 needsTurn：done 后只有 system_note / ext.* → done", () => {
      const t = doneSession().note("n").ext("e").events
      expect(decide({ timeline: t, requests: [wakeOnly("always")] })).toBe("done")
    })

    it("非空请求、键还在信箱里 → run", () => {
      expect(
        decide({ timeline: doneSession().events, pending: [key("1")], requests: [req("auto", "1")] }),
      ).toBe("run")
    })
    it("非空请求、键已写入且未回应 → run", () => {
      expect(decide({ timeline: doneSession().user("1").events, requests: [req("auto", "1")] })).toBe("run")
    })
    it("非空请求、键已写入且只被思考回应过 → 不 run", () => {
      const t = timeline().toolsBound().user("1").thinking().done().events
      expect(decide({ timeline: t, requests: [req("auto", "1")] })).toBe("done")
    })
    it("非空请求、键已回应 + 会话里另有未回应消息 → 不 run（已回应过的再交不构成叫醒理由）", () => {
      // 1 早已被回应；之后有一条 never 落盘、没人回应的消息 2
      const t = timeline().toolsBound().user("1").text().done().user("2").events
      expect(decide({ timeline: t, requests: [req("auto", "1")] })).toBe("done")
      // 对照：同一时间线上只叫醒是有效的
      expect(decide({ timeline: t, requests: [wakeOnly("auto")] })).toBe("run")
    })
    it("只带 ext.* 的请求（keys 为空、wakeOnly false）对 done 会话 → 不 run", () => {
      const t = doneSession().events
      expect(decide({ timeline: t, pending: [key("e")], requests: [req("always")] })).toBe("flush")
      expect(decide({ timeline: doneSession().ext("e").user().events, requests: [req("auto")] })).toBe("done")
    })
    it("多个请求任一有效且允许即 run", () => {
      const t = timeline().toolsBound().user("1").text().done().events
      expect(
        decide({
          timeline: t,
          pending: [key("2"), key("3")],
          requests: [req("auto", "1"), req("never", "2"), req("auto", "3")],
        }),
      ).toBe("run")
    })
    it("有效但策略不允许 → flush", () => {
      // never 对 done
      expect(
        decide({ timeline: doneSession().events, pending: [key("1")], requests: [req("never", "1")] }),
      ).toBe("flush")
      // auto 对停止的会话
      const stopped = timeline().toolsBound().user().stoppedPause().events
      expect(decide({ timeline: stopped, pending: [key("1")], requests: [req("auto", "1")] })).toBe("flush")
      // always 对等审批的会话
      const approval = timeline()
        .toolsBound()
        .user()
        .call("c1")
        .paused({ reason: "approval", awaiting: [APPROVAL] }).events
      expect(decide({ timeline: approval, pending: [key("1")], requests: [req("always", "1")] })).toBe(
        "flush",
      )
    })
    it("没有请求 → 信箱有草稿 flush、没有 done", () => {
      expect(decide({ timeline: doneSession().user().events, pending: [key("1")] })).toBe("flush")
      expect(decide({ timeline: doneSession().user().events })).toBe("done")
    })
  })

  describe("always 的生效策略", () => {
    const stopped = () => timeline().toolsBound().user().text().stoppedPause()
    it("键在信箱里 + paused(stopped) → run", () => {
      expect(
        decide({ timeline: stopped().events, pending: [key("1")], requests: [req("always", "1")] }),
      ).toBe("run")
    })
    it("键已写入未回应 + paused(stopped) → 不 run（按 auto 判）", () => {
      const t = stopped().user("1").events
      expect(decide({ timeline: t, requests: [req("always", "1")] })).toBe("done")
    })
    it("只叫醒 always + paused(stopped) 且 needsTurn → 不 run（按 auto 判）", () => {
      const t = stopped().user("1").events
      expect(decide({ timeline: t, requests: [wakeOnly("always")] })).toBe("done")
    })
  })
})
