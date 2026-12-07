/**
 * 名额信箱（2026-12-07 handler 进程内投递方案第三节）的单测：HTTP 部分与改造前等价、submit 部分的落定语义、
 * 认领键与时间线查重、认领包装。纯内存，不起 run。
 */
import { createCoreEvent, createCoreRegistry, type Event, type EventDraft } from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import {
  claiming,
  claimKeyOf,
  deliveredKeysOf,
  MAILBOX_LIMIT,
  Mailbox,
  USER_DELIVERY_SOURCE,
} from "./mailbox.js"

const registry = createCoreRegistry()

/** 宿主 submit 的用户消息草稿 */
function userDraft(ref: string, text = `msg ${ref}`, source = "app:x"): EventDraft {
  return {
    type: "core.user_message",
    actor: "host",
    provenance: { source, ref },
    payload: { content: [{ type: "text", text }] },
  }
}

/** 宿主 submit 的 ext.* 草稿（模型看不见） */
function extDraft(ref: string, source = "app:x"): EventDraft {
  return { type: "ext.note", actor: "host", provenance: { source, ref }, payload: { ref } }
}

/** HTTP 投递草稿：与 userMessageDraft 重建出的同形（来源 USER_DELIVERY_SOURCE、ref 是 deliveryId） */
function httpDraft(deliveryId: string, text = `http ${deliveryId}`): EventDraft {
  return {
    type: "core.user_message",
    actor: "user",
    provenance: { source: USER_DELIVERY_SOURCE, ref: deliveryId },
    payload: { content: [{ type: "text", text }] },
  }
}

const keyOf = (d: EventDraft): string => {
  const k = claimKeyOf(d)
  if (k === undefined) throw new Error("draft has no claim key")
  return k
}

/** 跟踪一个 promise 是否已落定、落成什么；读之前先 flush */
function track(p: Promise<boolean>) {
  const t: { settled: boolean; value: boolean | undefined } = { settled: false, value: undefined }
  void p.then((v) => {
    t.settled = true
    t.value = v
  })
  return t
}

/** 让出到微任务清空 */
const flush = () => new Promise<void>((r) => setImmediate(r))

describe("HTTP 部分（与改造前等价）", () => {
  it("同一 deliveryId 再交 → duplicate，信箱里只有一条", () => {
    const box = new Mailbox()
    expect(box.offer("d1", httpDraft("d1"))).toBe("queued")
    expect(box.offer("d1", httpDraft("d1", "另一句"))).toBe("duplicate")
    expect(box.snapshot()).toEqual([httpDraft("d1")])
  })

  it(`HTTP 条数到 ${MAILBOX_LIMIT} → full；submit 草稿不占这些名额`, async () => {
    const box = new Mailbox()
    // 先放 20 条 submit 草稿：不计入 HTTP 上限
    void box.offerSubmit(
      Array.from({ length: 20 }, (_, i) => userDraft(`s${i}`)),
      "auto",
    )
    for (let i = 0; i < MAILBOX_LIMIT; i++) expect(box.offer(`d${i}`, httpDraft(`d${i}`))).toBe("queued")
    expect(box.offer("over", httpDraft("over"))).toBe("full")
    // full 不记进 seen：腾出一格后同一 deliveryId 能进
    box.claim(keyOf(httpDraft("d0")))
    expect(box.offer("over", httpDraft("over"))).toBe("queued")
    expect(box.snapshot()).toHaveLength(20 + MAILBOX_LIMIT)
  })

  it("configureHttp 的起步 deliveryId 进 seen：之后同一 id 的投递 → duplicate", () => {
    const box = new Mailbox()
    box.configureHttp({ acceptsHttp: true, starterId: "u1", startDeliveryId: "start" })
    expect(box.acceptsHttp).toBe(true)
    expect(box.starterId).toBe("u1")
    expect(box.offer("start", httpDraft("start"))).toBe("duplicate")
    expect(box.snapshot()).toEqual([])
  })

  it("HTTP 草稿按 claimKeyOf 认领：认领后不在快照里，同一 deliveryId 再交仍是 duplicate", () => {
    const box = new Mailbox()
    box.offer("d1", httpDraft("d1"))
    box.offer("d2", httpDraft("d2"))
    box.claim(`${USER_DELIVERY_SOURCE}\u0000d1`)
    expect(box.snapshot()).toEqual([httpDraft("d2")])
    expect(box.offer("d1", httpDraft("d1"))).toBe("duplicate")
  })

  it("offer 本身不判 acceptsHttp（由 deliver 判）：acceptsHttp 为 false 照样 queued", () => {
    const box = new Mailbox()
    expect(box.acceptsHttp).toBe(false)
    expect(box.offer("d1", httpDraft("d1"))).toBe("queued")
    expect(box.snapshot()).toHaveLength(1)
  })
})

describe("own", () => {
  it("只能登记一次：第二次抛 mailbox already owned，owner 不变", () => {
    const box = new Mailbox()
    expect(box.owner).toBeUndefined()
    const owner = { origin: "submit" as const, registry }
    box.own(owner)
    expect(box.owner).toBe(owner)
    expect(() => box.own({ origin: "http", registry })).toThrow("mailbox already owned")
    expect(box.owner).toBe(owner)
  })
})

describe("offerSubmit", () => {
  it("同键已在信箱里不重复放：先入箱的那份生效", () => {
    const box = new Mailbox()
    void box.offerSubmit([userDraft("1", "第一版")], "auto")
    void box.offerSubmit([userDraft("1", "第二版")], "auto")
    expect(box.pendingSubmit()).toEqual([{ key: keyOf(userDraft("1")), draft: userDraft("1", "第一版") }])
    expect(box.snapshot()).toEqual([userDraft("1", "第一版")])
  })

  it("两次交同一条：认领那一个键后两个 promise 一起 resolve true", async () => {
    const box = new Mailbox()
    const a = track(box.offerSubmit([userDraft("1")], "auto"))
    const b = track(box.offerSubmit([userDraft("1")], "always"))
    await flush()
    expect(a.settled || b.settled).toBe(false)
    box.claim(keyOf(userDraft("1")))
    await flush()
    expect(a).toEqual({ settled: true, value: true })
    expect(b).toEqual({ settled: true, value: true })
  })

  it("部分重叠：各自的全部键写入才 resolve，共有的键只放一次", async () => {
    const box = new Mailbox()
    const a = track(box.offerSubmit([userDraft("1"), userDraft("2")], "auto"))
    const b = track(box.offerSubmit([userDraft("2"), userDraft("3")], "auto"))
    expect(box.pendingSubmit().map((p) => p.draft)).toEqual([userDraft("1"), userDraft("2"), userDraft("3")])

    box.claim(keyOf(userDraft("2")))
    await flush()
    expect(a.settled).toBe(false)
    expect(b.settled).toBe(false)

    box.claim(keyOf(userDraft("1")))
    await flush()
    expect(a).toEqual({ settled: true, value: true })
    expect(b.settled).toBe(false)

    box.claim(keyOf(userDraft("3")))
    await flush()
    expect(b).toEqual({ settled: true, value: true })
    expect(box.pendingSubmit()).toEqual([])
  })

  it("hadSubmitWork：初值 false，有过任一 offerSubmit（含只叫醒）即 true；hasSubmitWork 随草稿与叫醒请求变", () => {
    const box = new Mailbox()
    expect(box.hadSubmitWork).toBe(false)
    expect(box.hasSubmitWork()).toBe(false)
    void box.offerSubmit([], "auto")
    expect(box.hadSubmitWork).toBe(true)
    expect(box.hasSubmitWork()).toBe(true)
    box.takeWakeRequests(true)
    expect(box.hasSubmitWork()).toBe(false)
    expect(box.hadSubmitWork).toBe(true)
  })

  it("HTTP 投递不算 submit 工作", () => {
    const box = new Mailbox()
    box.offer("d1", httpDraft("d1"))
    expect(box.hadSubmitWork).toBe(false)
    expect(box.hasSubmitWork()).toBe(false)
  })

  it("叫醒请求的 keys 只含模型看得见的键（不含 ext.*）；ext.* 的键照样入箱、等它写入才算 written", async () => {
    const box = new Mailbox()
    const note = {
      type: "core.system_note",
      actor: "host",
      provenance: { source: "app:x", ref: "n" },
      payload: { kind: "host", text: "注意" },
    } satisfies EventDraft
    const w = track(box.offerSubmit([userDraft("1"), extDraft("e"), note], "never"))
    expect(box.takeWakeRequests(true)).toEqual([
      { wake: "never", wakeOnly: false, keys: [keyOf(userDraft("1")), keyOf(note)] },
    ])
    expect(box.pendingSubmit().map((p) => p.key)).toEqual([
      keyOf(userDraft("1")),
      keyOf(extDraft("e")),
      keyOf(note),
    ])

    box.claim(keyOf(userDraft("1")))
    box.claim(keyOf(note))
    await flush()
    expect(w.settled).toBe(false)
    box.claim(keyOf(extDraft("e")))
    await flush()
    expect(w).toEqual({ settled: true, value: true })
  })

  it("wakeOnly 只在草稿为空时为真：只带 ext.* 的投递 wakeOnly false、keys 为空", () => {
    const box = new Mailbox()
    void box.offerSubmit([], "auto")
    void box.offerSubmit([extDraft("e")], "always")
    void box.offerSubmit([userDraft("1")], "never")
    expect(box.takeWakeRequests(true)).toEqual([
      { wake: "auto", wakeOnly: true, keys: [] },
      { wake: "always", wakeOnly: false, keys: [] },
      { wake: "never", wakeOnly: false, keys: [keyOf(userDraft("1"))] },
    ])
  })
})

describe("只叫醒", () => {
  it("被 takeWakeRequests(true) 取走 → true", async () => {
    const box = new Mailbox()
    const w = track(box.offerSubmit([], "auto"))
    await flush()
    expect(w.settled).toBe(false)
    box.takeWakeRequests(true)
    await flush()
    expect(w).toEqual({ settled: true, value: true })
  })

  it("被 takeWakeRequests(false) 取走 → false", async () => {
    const box = new Mailbox()
    const w = track(box.offerSubmit([], "always"))
    box.takeWakeRequests(false)
    await flush()
    expect(w).toEqual({ settled: true, value: false })
  })

  it("没被取走就 close → false", async () => {
    const box = new Mailbox()
    const w = track(box.offerSubmit([], "auto"))
    box.close()
    await flush()
    expect(w).toEqual({ settled: true, value: false })
  })

  it("非空草稿的等待者不随 takeWakeRequests 落定", async () => {
    const box = new Mailbox()
    const w = track(box.offerSubmit([userDraft("1")], "auto"))
    box.takeWakeRequests(true)
    await flush()
    expect(w.settled).toBe(false)
  })
})

describe("snapshot / settleDelivered / claim / settleFailed / close / configureHttp", () => {
  it("snapshot：两种来源按到达顺序、返回新数组、不删", () => {
    const box = new Mailbox()
    box.offer("d1", httpDraft("d1"))
    void box.offerSubmit([userDraft("1")], "auto")
    box.offer("d2", httpDraft("d2"))
    void box.offerSubmit([extDraft("e")], "auto")
    const first = box.snapshot()
    expect(first).toEqual([httpDraft("d1"), userDraft("1"), httpDraft("d2"), extDraft("e")])
    first.length = 0
    expect(box.snapshot()).toHaveLength(4)
  })

  it("settleDelivered 只动 submit 草稿：submit 的删除并落定 true，HTTP 的即使键在 delivered 里也留着", async () => {
    const box = new Mailbox()
    box.offer("d1", httpDraft("d1"))
    const w = track(box.offerSubmit([userDraft("1")], "auto"))
    const other = track(box.offerSubmit([userDraft("2")], "auto"))
    box.settleDelivered(
      new Map([
        [keyOf(httpDraft("d1")), 3],
        [keyOf(userDraft("1")), 4],
      ]),
    )
    await flush()
    expect(w).toEqual({ settled: true, value: true })
    expect(other.settled).toBe(false)
    expect(box.snapshot()).toEqual([httpDraft("d1"), userDraft("2")])
  })

  it("claim：全部键写入后才 resolve 等待者；找不到的键忽略", async () => {
    const box = new Mailbox()
    const w = track(box.offerSubmit([userDraft("1"), userDraft("2")], "auto"))
    box.claim("nope\u0000x")
    box.claim(keyOf(userDraft("1")))
    await flush()
    expect(w.settled).toBe(false)
    expect(box.pendingSubmit().map((p) => p.key)).toEqual([keyOf(userDraft("2"))])
    box.claim(keyOf(userDraft("2")))
    await flush()
    expect(w).toEqual({ settled: true, value: true })
  })

  it("settleFailed：含这些键的等待者 → false，从 pending 删；不含的不受影响、HTTP 草稿不删", async () => {
    const box = new Mailbox()
    box.offer("d1", httpDraft("d1"))
    const a = track(box.offerSubmit([userDraft("1"), userDraft("2")], "auto"))
    const b = track(box.offerSubmit([userDraft("3")], "auto"))
    box.settleFailed([keyOf(userDraft("2")), keyOf(httpDraft("d1"))])
    await flush()
    expect(a).toEqual({ settled: true, value: false })
    expect(b.settled).toBe(false)
    expect(box.snapshot()).toEqual([httpDraft("d1"), userDraft("1"), userDraft("3")])
    // 已落 false 的等待者不会因之后写入再变
    box.claim(keyOf(userDraft("1")))
    await flush()
    expect(a.value).toBe(false)
  })

  it("close：closed 为 true、不再收 submit、pending 与叫醒请求清空、未落定的一律 false、gone resolve", async () => {
    const box = new Mailbox()
    box.offer("d1", httpDraft("d1"))
    const drafts = track(box.offerSubmit([userDraft("1")], "auto"))
    const done = track(box.offerSubmit([userDraft("2")], "auto"))
    box.claim(keyOf(userDraft("2")))
    let gone = false
    void box.gone.then(() => {
      gone = true
    })
    expect(box.closed).toBe(false)
    expect(box.acceptingSubmit).toBe(true)

    box.close()
    await flush()
    expect(box.closed).toBe(true)
    expect(box.acceptingSubmit).toBe(false)
    expect(box.snapshot()).toEqual([])
    expect(box.hasSubmitWork()).toBe(false)
    expect(drafts).toEqual({ settled: true, value: false })
    expect(done).toEqual({ settled: true, value: true })
    expect(gone).toBe(true)
  })

  it("stopAcceptingSubmit 只封口，不关信箱", () => {
    const box = new Mailbox()
    box.stopAcceptingSubmit()
    expect(box.acceptingSubmit).toBe(false)
    expect(box.closed).toBe(false)
  })

  it("configureHttp 只改 HTTP 收件字段，不动 pending", () => {
    const box = new Mailbox()
    box.offer("d1", httpDraft("d1"))
    void box.offerSubmit([userDraft("1")], "auto")
    const before = box.snapshot()
    box.configureHttp({ acceptsHttp: true, starterId: "u1", startDeliveryId: "s" })
    expect(box.snapshot()).toEqual(before)
    expect(box.pendingSubmit()).toEqual([{ key: keyOf(userDraft("1")), draft: userDraft("1") }])
    box.configureHttp({ acceptsHttp: false, starterId: undefined })
    expect(box.acceptsHttp).toBe(false)
    expect(box.starterId).toBeUndefined()
    expect(box.snapshot()).toEqual(before)
  })
})

describe("claimKeyOf", () => {
  it("拉取白名单类型（core.user_message / core.system_note / ext.*）有键 = source + \\u0000 + ref", () => {
    for (const type of ["core.user_message", "core.system_note", "ext.anything"]) {
      expect(claimKeyOf({ type, provenance: { source: "app:x", ref: "1" } })).toBe("app:x\u00001")
    }
  })

  it("白名单之外的类型没有键", () => {
    for (const type of [
      "core.model_text",
      "core.tool_result",
      "core.tool_call",
      "core.run_paused",
      "extx.note",
    ]) {
      expect(claimKeyOf({ type, provenance: { source: "app:x", ref: "1" } })).toBeUndefined()
    }
  })

  it("source / ref 须是非空字符串", () => {
    const type = "core.user_message"
    expect(claimKeyOf({ type })).toBeUndefined()
    expect(claimKeyOf({ type, provenance: { source: "app:x" } })).toBeUndefined()
    expect(claimKeyOf({ type, provenance: { source: "", ref: "1" } })).toBeUndefined()
    expect(claimKeyOf({ type, provenance: { source: "app:x", ref: "" } })).toBeUndefined()
    expect(claimKeyOf({ type, provenance: { source: 1, ref: "1" } })).toBeUndefined()
    expect(claimKeyOf({ type, provenance: { source: "app:x", ref: 1 } })).toBeUndefined()
  })
})

describe("deliveredKeysOf", () => {
  it("同键多条取最大 seq；没有键的事件不计", () => {
    let seq = 0
    const user = (ref: string | undefined, s: number): Event =>
      createCoreEvent(registry, {
        type: "core.user_message",
        actor: "host",
        payload: { content: [{ type: "text", text: "x" }] },
        ...(ref !== undefined ? { provenance: { source: "app:x", ref } } : {}),
        sessionId: "s1",
        seq: s,
        at: 0,
        id: `e${++seq}`,
      })
    const timeline: Event[] = [
      user("a", 2),
      user("b", 3),
      user("a", 7),
      user("a", 5),
      user(undefined, 8),
      createCoreEvent(registry, {
        type: "core.model_text",
        actor: "model",
        payload: { text: "y" },
        provenance: { source: "app:x", ref: "c" },
        sessionId: "s1",
        seq: 9,
        at: 0,
        id: "t",
      }),
    ]
    expect(deliveredKeysOf(timeline)).toEqual(
      new Map([
        ["app:x\u0000a", 7],
        ["app:x\u0000b", 3],
      ]),
    )
  })
})

describe("claiming", () => {
  /** 把一组事件当作 run 逐条 yield，最后返回 ret */
  async function* run(events: Event[], ret: string): AsyncGenerator<Event, string> {
    for (const e of events) yield e
    return ret
  }

  it("不认领 compact 的 system_note 与 handoff 带过去的 pin：信箱里的同 ref 宿主草稿不受影响；宿主键照常认领、返回值透传", async () => {
    const box = new Mailbox()
    // 宿主用自己的命名空间：ref 与模块事件撞了也碰不上
    const waiter = track(box.offerSubmit([userDraft("call_1"), userDraft("evt_1")], "auto"))
    const compactNote = createCoreEvent(registry, {
      type: "core.system_note",
      actor: "system",
      payload: { kind: "host", text: "please compact", directive: true },
      provenance: { source: "compact", ref: "call_1" },
      sessionId: "s1",
      seq: 1,
      at: 0,
      id: "n1",
    })
    const carriedPin = createCoreEvent(registry, {
      type: "core.system_note",
      actor: "host",
      payload: { kind: "pin", text: "记住这个" },
      provenance: { source: "handoff", ref: "evt_1" },
      sessionId: "s1",
      seq: 2,
      at: 0,
      id: "n2",
    })
    const gen = claiming(run([compactNote, carriedPin], "R"), box)
    const seen: Event[] = []
    let step = await gen.next()
    while (!step.done) {
      seen.push(step.value)
      // 认领在转交下游之前完成：此刻信箱仍完整
      expect(box.pendingSubmit()).toHaveLength(2)
      step = await gen.next()
    }
    expect(step.value).toBe("R")
    expect(seen).toEqual([compactNote, carriedPin])
    await flush()
    expect(waiter.settled).toBe(false)
    expect(box.snapshot()).toEqual([userDraft("call_1"), userDraft("evt_1")])
  })

  it("带宿主键的事件在转交下游之前认领", async () => {
    const box = new Mailbox()
    const waiter = track(box.offerSubmit([userDraft("1")], "auto"))
    const written = createCoreEvent(registry, {
      type: "core.user_message",
      actor: "host",
      payload: { content: [{ type: "text", text: "msg 1" }] },
      provenance: { source: "app:x", ref: "1" },
      sessionId: "s1",
      seq: 1,
      at: 0,
      id: "u1",
    })
    const gen = claiming(run([written], "R"), box)
    const step = await gen.next()
    expect(step.done).toBe(false)
    expect(box.pendingSubmit()).toEqual([])
    await flush()
    expect(waiter).toEqual({ settled: true, value: true })
    expect(await gen.next()).toEqual({ done: true, value: "R" })
  })
})
