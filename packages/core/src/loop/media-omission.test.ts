/**
 * 媒体被厂商拒收后缩减重试（2026-12-23，Onkeep 建议 3，docs/implementation-plans/2026-12-23-媒体被拒后缩减重试.md §6）。
 * 机制正确性用假模型：断言每次请求里有几张图、几个占位，以及日志形状。
 */
import { describe, expect, it } from "vitest"
import type { ContentPart, Event } from "../events/base.js"
import type { CoreEvent, CoreEventOf } from "../events/core.js"
import type { EventDraft } from "../events/create.js"
import { LoweringError } from "../lowering/errors.js"
import type { ToRequestInput } from "../lowering/types.js"
import { estimateTotal, roughTokenEstimate } from "../projection/estimate.js"
import {
  omissionAwareEstimate,
  omitMedia,
  omittedMediaOf,
  planOmission,
} from "../projection/media-omission.js"
import { project } from "../projection/project.js"
import { replayTurns } from "../replay/replay.js"
import { InMemoryBlobStore, InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "../testing/scripted-lowering.js"
import { forkSession } from "./fork.js"
import { type ModelCallFailure, mediaRejectionOf } from "./retry.js"
import { runLoop } from "./run-loop.js"
import { RunStop } from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult } from "./types.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

const clock = deterministic()

async function run(
  log: InMemoryEventLog,
  lowering: ScriptedLowering,
  extra: Partial<LoopConfig> = {},
  onEvent?: (e: Event) => void,
): Promise<{ events: CoreEvent[]; result: RunResult }> {
  const gen = runLoop({ sessionId: SESSION, log, lowering, model: MODEL, tools: [], ...clock, ...extra })
  const events: CoreEvent[] = []
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value }
    events.push(step.value as CoreEvent)
    onEvent?.(step.value)
  }
}

async function all(log: InMemoryEventLog, sessionId = SESSION): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(sessionId)) out.push(e as CoreEvent)
  return out
}

const img = (n: number): ContentPart => ({ type: "image", mime: "image/png", data: `img${n}` })
const imgs = (n: number, from = 0) => Array.from({ length: n }, (_, i) => img(from + i))
const ask = (...parts: ContentPart[]): ContentPart[] => [{ type: "text", text: "看图" }, ...parts]

const REJECT: ScriptedTurn = {
  drafts: [],
  outcome: { stopReason: "error", errorMessage: "too many", retryable: false, rejected: "media_limit" },
}
const TRANSIENT: ScriptedTurn = {
  drafts: [],
  outcome: { stopReason: "error", errorMessage: "busy", retryable: true },
}
const OK: ScriptedTurn = { drafts: [say("好")] }
const noWait = { sleep: async () => {} }

const contentOf = (e: Event) => ((e.payload as { content?: ContentPart[] }).content ?? []) as ContentPart[]
/** 一次请求里的图（data）与占位文字 */
function seen(req: ToRequestInput | undefined): { images: string[]; placeholders: string[] } {
  const parts = (req?.events ?? []).flatMap(contentOf)
  return {
    images: parts.flatMap((p) => (p.type === "image" && "data" in p ? [p.data as string] : [])),
    placeholders: parts.flatMap((p) => (p.type === "text" && p.text.includes(" omitted: ") ? [p.text] : [])),
  }
}
const omissionsIn = (events: readonly CoreEvent[]) =>
  events.filter((e): e is CoreEventOf<"core.media_omitted"> => e.type === "core.media_omitted")
const errorsIn = (events: readonly CoreEvent[]) =>
  events.filter((e): e is CoreEventOf<"core.error"> => e.type === "core.error")

/** 数 append 批次：断言"同批落盘"用；可在某一批落盘之后做点什么 */
class BatchLog extends InMemoryEventLog {
  readonly batches: string[][] = []
  onBatch?: (types: string[]) => void
  override async append(events: Parameters<InMemoryEventLog["append"]>[0]): Promise<void> {
    const types = events.map((e) => e.type)
    this.batches.push(types)
    await super.append(events)
    this.onBatch?.(types)
  }
}

describe("被拒后缩减重试：两级", () => {
  it("12 张图第一次被拒：移出最旧 2 张、留最近 10 张再问；错误与缩减记录同批落盘；run 正常结束", async () => {
    const log = new BatchLog()
    const lowering = new ScriptedLowering([REJECT, OK])
    const { result } = await run(log, lowering, { input: ask(...imgs(12)) })
    expect(result.status).toBe("done")
    expect(lowering.requests).toHaveLength(2)
    expect(seen(lowering.requests[0]).images).toHaveLength(12)
    const second = seen(lowering.requests[1])
    expect(second.images).toEqual(
      imgs(12)
        .slice(2)
        .map((p) => (p as { data: string }).data),
    )
    // 用户消息在 seq 2（tools_bound 之后）；文字在下标 0，所以图从下标 1 起
    expect(second.placeholders).toEqual(
      [1, 2].map(
        (n) =>
          `[image omitted: the provider rejected a request with this conversation's media in it. The original is in the session log at seq 2, media item ${n} of 12.]`,
      ),
    )
    const events = await all(log)
    expect(omissionsIn(events).map((e) => [e.actor, e.payload])).toEqual([
      ["system", { reason: "media_limit", stage: "oldest", parts: [{ seq: 2, indexes: [1, 2] }] }],
    ])
    expect(log.batches).toContainEqual(["core.error", "core.media_omitted"])
    const [error] = errorsIn(events)
    expect(error?.payload).toMatchObject({
      category: "provider",
      retryable: true,
      detail: { willRetry: true, mediaOmitted: 2, attempts: 1 },
    })
    expect(error?.payload.detail).not.toHaveProperty("delayMs")
  })

  it("仍被拒：第三次请求 0 张图，占位多一句别原样取回；两条记录不重叠", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([REJECT, REJECT, OK])
    const { result } = await run(log, lowering, { input: ask(...imgs(12)) })
    expect(result.status).toBe("done")
    const third = seen(lowering.requests[2])
    expect(third.images).toEqual([])
    expect(third.placeholders).toHaveLength(12)
    expect(third.placeholders.filter((t) => t.includes("can be rejected again.]"))).toHaveLength(10)
    const omissions = omissionsIn(await all(log))
    expect(omissions.map((e) => e.payload.stage)).toEqual(["oldest", "all"])
    expect(omissions.flatMap((e) => e.payload.parts.flatMap((p) => p.indexes))).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1),
    )
  })

  it("三次都被拒：error 结局，detail.mediaOmitted 是累计数，没有第四次请求", async () => {
    const lowering = new ScriptedLowering([REJECT, REJECT, REJECT])
    const { result } = await run(new InMemoryEventLog(), lowering, { input: ask(...imgs(12)) })
    expect(lowering.requests).toHaveLength(3)
    expect(result).toMatchObject({ status: "error", error: { payload: { detail: { mediaOmitted: 12 } } } })
  })

  it("3 张图被拒：直接全部移出", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([REJECT, OK])
    await run(log, lowering, { input: ask(...imgs(3)) })
    expect(seen(lowering.requests[1]).images).toEqual([])
    expect(omissionsIn(await all(log)).map((e) => e.payload.stage)).toEqual(["all"])
  })

  it("新旧按 (seq, 下标) 定，不按视图顺序；不收的媒体类型不算", async () => {
    const log = new InMemoryEventLog()
    await run(log, new ScriptedLowering([OK]), { input: ask(...imgs(6)) })
    await run(log, new ScriptedLowering([OK]), {
      input: ask(...imgs(6, 6), { type: "video", mime: "video/mp4", data: "v" }),
    })
    const timeline = await all(log)
    const reversed = [...timeline].reverse()
    const planned = planOmission({
      visible: reversed,
      omitted: omittedMediaOf(timeline),
      accepted: new Set(["image"]),
      reason: "media_limit",
      rejectedMedia: undefined,
      timeline,
    })
    expect(planned).toEqual({ stage: "oldest", parts: [{ seq: 2, indexes: [1, 2] }], count: 2 })
  })
})

/** 坏图被拒；names = 厂商点名的 base64 原文，不给 = 没报位置 */
const INVALID = (...names: string[]): ScriptedTurn => ({
  drafts: [],
  outcome: {
    stopReason: "error",
    errorMessage: "400 bad image",
    retryable: false,
    rejected: "media_invalid",
    ...(names.length > 0 ? { rejectedMedia: names } : {}),
  },
})
const DAMAGED = (seq: number, which = "") =>
  `[image omitted: the provider could not read it; it is damaged or not a supported format. The original is in the session log at seq ${seq}${which}. The original is that same file, so bringing it back will not help.]`

describe("坏图（media_invalid）", () => {
  it("点名的只移那一张：同一张出现两次一起认出，好图仍发；下一个 run 不再被拒", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([INVALID("img1"), OK])
    const { result } = await run(log, lowering, { input: ask(img(0), img(1), img(2), img(1)) })
    expect(result.status).toBe("done")
    expect(seen(lowering.requests[1])).toEqual({
      images: ["img0", "img2"],
      placeholders: [DAMAGED(2, ", media item 2 of 4"), DAMAGED(2, ", media item 4 of 4")],
    })
    expect(omissionsIn(await all(log)).map((e) => e.payload)).toEqual([
      { reason: "media_invalid", stage: "named", parts: [{ seq: 2, indexes: [2, 4] }] },
    ])
    const next = new ScriptedLowering([OK])
    await run(log, next, { input: ask(img(3)) })
    expect(next.requests).toHaveLength(1)
    expect(seen(next.requests[0]).images).toEqual(["img0", "img2", "img3"])
  })

  it("一次只报一张（DeepSeek）：几张坏的就重试几次，不受 maxAttempts 与两级之限", async () => {
    const lowering = new ScriptedLowering([INVALID("img0"), INVALID("img2"), INVALID("img3"), OK])
    const { result } = await run(new InMemoryEventLog(), lowering, {
      input: ask(...imgs(5)),
      retry: { ...noWait, maxAttempts: 1 },
    })
    expect(result.status).toBe("done")
    expect(lowering.requests.map((r) => seen(r).images.length)).toEqual([5, 4, 3, 2])
  })

  it("空图的原文是空串：照样认得出", async () => {
    const lowering = new ScriptedLowering([INVALID(""), OK])
    await run(new InMemoryEventLog(), lowering, {
      input: ask(img(0), { type: "image", mime: "image/png", data: "" }),
    })
    expect(seen(lowering.requests[1])).toEqual({
      images: ["img0"],
      placeholders: [DAMAGED(2, ", media item 2 of 2")],
    })
  })

  it("引用形态的图：按换回之后的字节比对", async () => {
    const blobs = new InMemoryBlobStore()
    const refs: ContentPart[] = []
    for (let i = 0; i < 2; i++) {
      const { id } = await blobs.put(new Uint8Array([1, 2, i]), { mime: "image/png", sessionId: SESSION })
      refs.push({ type: "image", mime: "image/png", blobId: id })
    }
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([INVALID(btoa("\x01\x02\x01")), OK])
    await run(log, lowering, { input: ask(...refs), blobs })
    expect(omissionsIn(await all(log)).map((e) => e.payload.parts)).toEqual([[{ seq: 2, indexes: [2] }]])
    expect(seen(lowering.requests[1]).images).toEqual([btoa("\x01\x02\x00")])
  })

  it("没报位置（OpenAI），或报的在视图里找不到：只移最后一条模型输出之后新来的，上次收下过的留着", async () => {
    for (const rejection of [INVALID(), INVALID("no-such-image")]) {
      const log = new InMemoryEventLog()
      await run(log, new ScriptedLowering([OK]), { input: ask(...imgs(2)) })
      const lowering = new ScriptedLowering([rejection, OK])
      const { result } = await run(log, lowering, { input: ask(...imgs(2, 10)) })
      expect(result.status).toBe("done")
      const after = seen(lowering.requests[1])
      expect(after.images).toEqual(["img0", "img1"])
      expect(after.placeholders).toHaveLength(2)
      expect(after.placeholders[0]).toMatch(
        /^\[image omitted: the provider rejected a request .*media item 1 of 2\. It, or another item removed at the same time, is damaged or not a supported format\.\]$/,
      )
      expect(omissionsIn(await all(log)).map((e) => e.payload.stage)).toEqual(["recent"])
    }
  })

  it("工具刚返回的坏图也算新来的", async () => {
    const shot = defineTool({
      name: "shot",
      risk: "low",
      description: "截图",
      inputSchema: { type: "object" },
      execute: () => "ok",
      toModelOutput: () => [img(9)],
    })
    const lowering = new ScriptedLowering([{ drafts: [callTool("c1", "shot", {})] }, INVALID(), OK])
    await run(new InMemoryEventLog(), lowering, { input: ask(img(0)), tools: [shot] })
    expect(lowering.requests.map((r) => seen(r).images)).toEqual([["img0"], ["img0", "img9"], ["img0"]])
  })

  it("换过模型、坏的是旧图：没有新来的时落到原有两级，占位说的是损坏而不是超限", async () => {
    const log = new InMemoryEventLog()
    await run(log, new ScriptedLowering([OK]), { input: ask(...imgs(12)) })
    const lowering = new ScriptedLowering([INVALID(), INVALID(), OK])
    const { result } = await run(log, lowering, { input: "再问" })
    expect(result.status).toBe("done")
    expect(lowering.requests.map((r) => seen(r).images.length)).toEqual([12, 10, 0])
    expect(omissionsIn(await all(log)).map((e) => e.payload.stage)).toEqual(["oldest", "all"])
    for (const text of seen(lowering.requests[2]).placeholders)
      expect(text).toMatch(/is damaged or not a supported format\.\]$/)
  })

  it("点名的随抛出的错误（包在 cause 里）也能带到；形状不对的不当真", async () => {
    const cases: [unknown, string[]][] = [
      [["img1"], ["img0"]],
      ["img1", []],
      [[1], []],
    ]
    for (const [rejectedMedia, left] of cases) {
      const inner = Object.assign(new Error("400 bad"), { rejected: "media_invalid", rejectedMedia })
      const lowering = new ScriptedLowering([
        { drafts: [], throws: new Error("outer", { cause: inner }) },
        OK,
      ])
      await run(new InMemoryEventLog(), lowering, { input: ask(...imgs(2)) })
      expect(seen(lowering.requests[1]).images).toEqual(left)
    }
  })

  it("落盘期间宿主中止：暂停、不再发请求", async () => {
    const log = new BatchLog()
    const ac = new AbortController()
    log.onBatch = (types) => {
      if (types.includes("core.media_omitted")) ac.abort()
    }
    const lowering = new ScriptedLowering([INVALID("img0"), OK])
    const { result } = await run(log, lowering, { input: ask(...imgs(2)), signal: ac.signal })
    expect([lowering.requests.length, result.status]).toEqual([1, "paused"])
  })
})

describe("不该缩减的照原样", () => {
  const shapes = async (
    script: ScriptedTurn[],
    input: ContentPart[],
    opts: ConstructorParameters<typeof ScriptedLowering>[1] = {},
  ) => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering(script, opts)
    const { result } = await run(log, lowering, { input, retry: noWait })
    const events = await all(log)
    return { requests: lowering.requests.length, result, omissions: omissionsIn(events), events }
  }

  it("视图里没有图 + 413：不重试", async () => {
    const r = await shapes([{ drafts: [], throws: new Error("413 too large") }], ask())
    expect([r.requests, r.result.status, r.omissions.length]).toEqual([1, "error", 0])
    expect(errorsIn(r.events)[0]?.payload.detail).not.toHaveProperty("mediaOmitted")
  })

  it("认不出的 400：请求数与日志形状同以前", async () => {
    const r = await shapes([{ drafts: [], throws: new Error("400 bad image schema") }], ask(img(1)))
    expect([r.requests, r.result.status]).toEqual([1, "error"])
    expect(r.events.map((e) => e.type)).toEqual([
      "core.tools_bound",
      "core.user_message",
      "core.error",
      "core.run_ended",
    ])
  })

  it("已有半截输出后失败（正文、或压着的工具调用）：不缩减", async () => {
    for (const draft of [say("半"), callTool("c", "x", {})]) {
      const r = await shapes([{ ...REJECT, drafts: [draft] }], ask(...imgs(12)))
      expect([r.requests, r.result.status, r.omissions.length]).toEqual([1, "error", 0])
    }
  })

  it("模型不收媒体：不缩减；降级层配置错不算媒体拒收", async () => {
    const blind = await shapes([REJECT], ask(...imgs(12)), { capabilities: { images: false } })
    expect([blind.requests, blind.omissions.length]).toEqual([1, 0])
    const misconfigured = await shapes(
      [{ drafts: [], throws: new LoweringError("missing_api_key", "413 no key") }],
      ask(img(1)),
    )
    expect([misconfigured.requests, misconfigured.omissions.length]).toEqual([1, 0])
  })
})

describe("与瞬断重试的关系", () => {
  it("maxAttempts: 1 时缩减照做，瞬断重试仍为 0 次", async () => {
    const lowering = new ScriptedLowering([REJECT, TRANSIENT])
    const { result } = await run(new InMemoryEventLog(), lowering, {
      input: ask(...imgs(12)),
      retry: { ...noWait, maxAttempts: 1 },
    })
    expect(lowering.requests).toHaveLength(2)
    expect(result).toMatchObject({ status: "error", error: { payload: { detail: { attempts: 1 } } } })
  })

  it("瞬断 → 缩减 → 瞬断 → 瞬断：缩减不占次数、瞬断累计；瞬断后的重试沿用缩减后的视图", async () => {
    const lowering = new ScriptedLowering([TRANSIENT, REJECT, TRANSIENT, TRANSIENT])
    const { result } = await run(new InMemoryEventLog(), lowering, {
      input: ask(...imgs(12)),
      retry: { ...noWait, maxAttempts: 3 },
    })
    expect(lowering.requests.map((r) => seen(r).images.length)).toEqual([12, 12, 10, 10])
    expect(result).toMatchObject({
      status: "error",
      error: { payload: { detail: { attempts: 3, mediaOmitted: 2 } } },
    })
  })

  it("瞬断判成 5xx 的包装里认得出媒体拒收：先缩减，不原样重试", async () => {
    const wrapped = Object.assign(new Error("502 upstream"), { status: 502, rejected: "media_limit" })
    const lowering = new ScriptedLowering([{ drafts: [], throws: wrapped }, OK])
    await run(new InMemoryEventLog(), lowering, { input: ask(...imgs(12)) })
    expect(lowering.requests.map((r) => seen(r).images.length)).toEqual([12, 10])
  })
})

describe("mediaRejectionOf", () => {
  const thrown = (error: unknown): ModelCallFailure => ({ kind: "thrown", error })
  it("先看降级层给的，再看 cause 链，最后只认 413；给了不认识的值不当真", () => {
    expect(mediaRejectionOf({ kind: "outcome", message: "x", rejected: "media_limit" })).toBe("media_limit")
    expect(mediaRejectionOf({ kind: "outcome", message: "413 big" })).toBe("request_too_large")
    expect(mediaRejectionOf({ kind: "outcome", message: "400 max 5 images" })).toBeUndefined()
    const inner = Object.assign(new Error("inner"), { rejected: "media_limit" })
    expect(mediaRejectionOf(thrown(new Error("outer", { cause: inner })))).toBe("media_limit")
    expect(mediaRejectionOf(thrown(Object.assign(new Error("x"), { status: 413 })))).toBe("request_too_large")
    expect(mediaRejectionOf(thrown(Object.assign(new Error("x"), { rejected: "other" })))).toBeUndefined()
    expect(mediaRejectionOf(thrown(new DOMException("413", "AbortError")))).toBeUndefined()
    expect(mediaRejectionOf(thrown(undefined))).toBeUndefined()
  })
})

describe("移出之后", () => {
  it("下一轮与下一个 run 首个请求就带占位，不再先被拒；新来的图照常发送", async () => {
    const log = new InMemoryEventLog()
    const look = defineTool({
      name: "look",
      risk: "low",
      description: "截图",
      inputSchema: { type: "object" },
      execute: () => "ok",
      toModelOutput: () => [img(100)],
    })
    const first = new ScriptedLowering([REJECT, { drafts: [callTool("c1", "look", {})] }, OK])
    await run(log, first, { input: ask(...imgs(3)), tools: [look] })
    expect(first.requests.map((r) => seen(r).images)).toEqual([["img0", "img1", "img2"], [], ["img100"]])
    const second = new ScriptedLowering([OK])
    await run(log, second, { input: ask(img(200)), tools: [look] })
    expect(second.requests).toHaveLength(1)
    expect(seen(second.requests[0])).toMatchObject({ images: ["img100", "img200"] })
    expect(seen(second.requests[0]).placeholders).toHaveLength(3)
  })

  it("ctx.events 保持原样：Socket 仍看得到原图（折叠清单要列它们），占位只出现在请求里", async () => {
    const log = new InMemoryEventLog()
    await run(log, new ScriptedLowering([REJECT, OK]), { input: ask(...imgs(3)) })
    const views: number[] = []
    const lowering = new ScriptedLowering([OK])
    await run(log, lowering, {
      input: "再问",
      sockets: [
        {
          beforeModel: (ctx) => {
            views.push(ctx.events.flatMap(contentOf).filter((p) => p.type === "image").length)
            return undefined
          },
        },
      ],
    })
    expect(views).toEqual([3])
    expect(seen(lowering.requests[0]).images).toEqual([])
  })

  it("已移出的图片引用不再读 BlobStore", async () => {
    const blobs = new InMemoryBlobStore()
    const refs: ContentPart[] = []
    for (let i = 0; i < 3; i++) {
      const { id } = await blobs.put(new Uint8Array([0x89, i]), { mime: "image/png", sessionId: SESSION })
      refs.push({ type: "image", mime: "image/png", blobId: id })
    }
    const log = new InMemoryEventLog()
    await run(log, new ScriptedLowering([REJECT, OK]), { input: ask(...refs), blobs })
    const gets: string[] = []
    const counting = {
      put: blobs.put.bind(blobs),
      get: (id: string) => {
        gets.push(id)
        return blobs.get(id)
      },
    }
    await run(log, new ScriptedLowering([OK]), { input: "再问", blobs: counting })
    expect(gets).toEqual([])
  })

  it("估算：缩减后重算，contextEstimate 等于真正送出视图的估算；投影估算同样下降", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([REJECT, OK])
    await run(log, lowering, { input: ask(...imgs(12)) })
    const events = await all(log)
    const usage = events.find((e): e is CoreEventOf<"core.budget_usage"> => e.type === "core.budget_usage")
    const sent = estimateTotal(lowering.requests[1]?.events ?? [], roughTokenEstimate)
    expect(usage?.payload.contextEstimate).toBe(sent)
    expect(sent).toBeLessThan(estimateTotal(lowering.requests[0]?.events ?? [], roughTokenEstimate) - 3000)
    const budget = { contextLimit: 200_000 }
    const before = project({ timeline: events.filter((e) => e.type !== "core.media_omitted"), budget })
    const after = project({ timeline: events, budget })
    expect(before.stats.estimatedTokens - after.stats.estimatedTokens).toBeGreaterThan(3000)
    // 投影产物本身仍是原图
    expect(after.events).toEqual(before.events)
  })

  it("没有移出记录时：估算器原样返回，事件逐个是同一对象", () => {
    const none = omittedMediaOf([])
    expect(omissionAwareEstimate(none, roughTokenEstimate)).toBe(roughTokenEstimate)
    const e = { seq: 1, type: "core.user_message", payload: { content: [img(1)] } } as unknown as Event
    expect(omitMedia([e], none)[0]).toBe(e)
  })

  it("分叉：记录在分支里照样有效；回放 + omitMedia 重算出的视图与当时发出的逐字相同", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([REJECT, OK, OK])
    await run(log, lowering, { input: ask(...imgs(12)) })
    await run(log, lowering, { input: ask(img(50)) })
    const timeline = await all(log)
    const { turns } = replayTurns(timeline, { budget: { contextLimit: 200_000 } })
    expect(turns.map((t) => t.diverged)).toEqual([false, false])
    const replayed = turns.map((t) =>
      omitMedia(t.visible, omittedMediaOf(timeline.filter((e) => e.seq <= t.requestAtSeq))),
    )
    expect(replayed).toEqual([lowering.requests[1]?.events, lowering.requests[2]?.events])

    await forkSession(log, { fromSessionId: SESSION, atSeq: timeline.at(-1)?.seq ?? 0, toSessionId: "fork" })
    const branch = new ScriptedLowering([OK])
    await run(log, branch, { sessionId: "fork", input: "分支里再问" })
    expect(branch.requests).toHaveLength(1)
    expect(seen(branch.requests[0]).placeholders).toHaveLength(2)
  })
})

describe("扰动：中止与写库失败", () => {
  it("缩减落盘期间宿主中止：以 paused 收尾、不再发请求；记录保留，下一个 run 直接带占位", async () => {
    for (const reason of [undefined, new RunStop()]) {
      const log = new BatchLog()
      const ac = new AbortController()
      log.onBatch = (types) => {
        if (types.includes("core.media_omitted")) ac.abort(reason)
      }
      const lowering = new ScriptedLowering([REJECT, OK])
      const { result } = await run(log, lowering, { input: ask(...imgs(12)), signal: ac.signal })
      expect(lowering.requests).toHaveLength(1)
      expect(result).toMatchObject({ status: "paused", reason: "host" })
      if (reason === undefined)
        expect(result).toMatchObject({
          interruptions: [{ note: "host aborted before retrying the model request" }],
        })
      expect((await all(log)).at(-1)?.type).toBe("core.run_paused")
      const next = new ScriptedLowering([OK])
      await run(log, next, { input: "接着" })
      expect(seen(next.requests[0]).images).toHaveLength(10)
    }
  })

  it("写缩减记录失败：抛出生成器、两条都没落，下一个 run 重新走一遍缩减", async () => {
    const log = new BatchLog()
    let failed = false
    const append = log.append.bind(log)
    log.append = async (events) => {
      if (!failed && events.some((e) => e.type === "core.media_omitted")) {
        failed = true
        throw new Error("db down")
      }
      return append(events)
    }
    await expect(run(log, new ScriptedLowering([REJECT]), { input: ask(...imgs(12)) })).rejects.toThrow(
      "db down",
    )
    expect(errorsIn(await all(log))).toEqual([])
    const next = new ScriptedLowering([REJECT, OK])
    const { result } = await run(log, next, { input: "接着" })
    expect(result.status).toBe("done")
    expect(seen(next.requests[1]).images).toHaveLength(10)
  })
})

/** 类型层：缩减记录不许从 input 进来（伪造它就能把历史里的图藏起来） */
it("宿主 input 不收 core.media_omitted", async () => {
  const forged: EventDraft = {
    type: "core.media_omitted",
    actor: "system",
    payload: { reason: "media_limit", stage: "all", parts: [{ seq: 2, indexes: [0] }] },
  }
  await expect(
    run(new InMemoryEventLog(), new ScriptedLowering([OK]), { input: [forged] as never }),
  ).rejects.toThrow(RangeError)
})
