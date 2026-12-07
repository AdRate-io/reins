/**
 * 名额的内存信箱：HTTP 进行中投递（AdRate 建议 6，2026-11-06 方案）与宿主 `submit`（2026-12-07 handler 进程内投递方案）共用。
 *
 * 每个名额（`RunRegistry` 里一个会话的登记项）一个信箱，按需创建（handler.ts `mailboxFor`），与名额同生同灭：
 * - 进行中的 HTTP POST 把用户消息草稿放进来（`offer`，要名额发起方开了 `midRunInput`），回 202；
 * - 宿主 `submit` 把自己的草稿放进来（`offerSubmit`），并留一个叫醒请求；
 * - 名额里的 run 每次调模型前经 `pullInput` 拿走**快照**（不删）；
 * - 只有看到 run 真把它写进时间线（yield 出同一认领键的事件）才认领删除（`claim`）。
 *
 * 为什么取出不删：core 拉完若发现已中止就不写，取出即删会让被停止那一刻的消息凭空消失；
 * 送达判据只有一条——时间线里出现这条消息（宪法二）。名额收尾时 HTTP 投递随信箱丢弃，客户端按时间线判；
 * submit 草稿由名额续跑一段或落盘（handler.ts `slotEvents`），不随名额丢弃（刻意不对称，方案第一节）。
 */
import type { Event, EventDraft, EventSchemaRegistry } from "@reinsjs/core"
import type { SlotOrigin, WakePolicy } from "./types.js"
import type { WakeRequest } from "./wake.js"

/** 带 deliveryId 的用户消息的 `provenance.source`；`provenance.ref` 就是 deliveryId。submit 禁用这个来源 */
export const USER_DELIVERY_SOURCE = "reins.delivery"

/**
 * 每个名额未写入的 HTTP 投递条数上限：远高于真人打字速度，挡的是已授权客户端在长工具批期间无界塞消息。
 * 宿主 submit 的草稿不占这 16 个名额
 */
export const MAILBOX_LIMIT = 16

export type OfferOutcome = "queued" | "duplicate" | "full"

/** 拉取白名单里的 core 类型（与 core `checkPulledDrafts` 同一组，另加 ext.*） */
const PULLED_CORE_TYPES: ReadonlySet<string> = new Set(["core.user_message", "core.system_note"])

/**
 * 认领键（真源索引：信箱认领与 submit 查重同一键）：拉取白名单类型（core.user_message / core.system_note / ext.*）
 * 且 provenance.source、ref 都是非空字符串才有；= source + "\u0000" + ref
 */
export function claimKeyOf(x: {
  type: string
  provenance?: { source?: unknown; ref?: unknown } | undefined
}): string | undefined {
  if (typeof x.type !== "string" || (!PULLED_CORE_TYPES.has(x.type) && !x.type.startsWith("ext.")))
    return undefined
  const source = x.provenance?.source
  const ref = x.provenance?.ref
  if (typeof source !== "string" || source === "" || typeof ref !== "string" || ref === "") return undefined
  return `${source}\u0000${ref}`
}

/** 时间线里已有的认领键 → 该事件的 seq（同键多条取最大）。查重与"未回应"判定用 */
export function deliveredKeysOf(timeline: readonly Event[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of timeline) {
    const key = claimKeyOf(e)
    if (key === undefined) continue
    const prev = out.get(key)
    if (prev === undefined || e.seq > prev) out.set(key, e.seq)
  }
  return out
}

/** 占名额的一方 */
export interface MailboxOwner {
  origin: SlotOrigin
  registry: EventSchemaRegistry
}

/** 一次非空 submit 的等待者：剩余未写入的键清空即 true，任一键失败即 false */
interface DraftWaiter {
  remaining: Set<string>
  resolve: (ok: boolean) => void
}

/** 一个叫醒请求与它（只叫醒时）的等待者 */
interface QueuedWake {
  request: WakeRequest
  resolve?: (ok: boolean) => void
}

export class Mailbox {
  /** 两种来源的未写入草稿，按到达顺序（Map 保插入序），键是认领键 */
  private readonly pending = new Map<string, { origin: SlotOrigin; draft: EventDraft }>()
  /** 本名额见过的 HTTP deliveryId（含起步 input 的、已写入的）：同一名额内幂等 */
  private readonly seen = new Set<string>()
  private readonly draftWaiters = new Set<DraftWaiter>()
  private wakes: QueuedWake[] = []
  private closedFlag = false
  private ownerValue: MailboxOwner | undefined
  private resolveGone!: () => void
  /** `close()` 时 resolve：submit 在已封口的名额上等它让出 */
  readonly gone: Promise<void>

  /** 名额发起方是否收 HTTP 进行中投递（发起方开了 `midRunInput`）；`deliver` 显式判它 */
  acceptsHttp = false
  /** 名额发起人的主事人 id；匿名为 undefined。HTTP 投递者必须与它相同 */
  starterId: string | undefined
  /** 还收不收 submit：名额最后一次判定时同步封口（`stopAcceptingSubmit`），之后的 submit 等 `gone` 再占新名额 */
  acceptingSubmit = true
  /** 有过任一 `offerSubmit` */
  hadSubmitWork = false

  constructor() {
    this.gone = new Promise<void>((resolve) => {
      this.resolveGone = resolve
    })
  }

  get closed(): boolean {
    return this.closedFlag
  }

  get owner(): MailboxOwner | undefined {
    return this.ownerValue
  }

  /** 占名额的一方登记（只设一次；第二次属内部错误） */
  own(owner: MailboxOwner): void {
    if (this.ownerValue !== undefined) throw new Error("mailbox already owned")
    this.ownerValue = owner
  }

  /** 名额发起方配置 HTTP 收件；只改这几个字段，不动 pending */
  configureHttp(c: { acceptsHttp: boolean; starterId: string | undefined; startDeliveryId?: string }): void {
    this.acceptsHttp = c.acceptsHttp
    this.starterId = c.starterId
    if (c.startDeliveryId !== undefined) this.seen.add(c.startDeliveryId)
  }

  // ---- HTTP 部分 ----

  /** 收一条 HTTP 投递。调用方须先确认可收（`deliver`）；同步完成（从 `runs.get` 到这里不能有 await）。本身不判 acceptsHttp */
  offer(deliveryId: string, draft: EventDraft): OfferOutcome {
    if (this.seen.has(deliveryId)) return "duplicate"
    let http = 0
    for (const p of this.pending.values()) if (p.origin === "http") http++
    if (http >= MAILBOX_LIMIT) return "full"
    this.seen.add(deliveryId)
    const key = claimKeyOf(draft)
    // HTTP 投递的草稿由 userMessageDraft 重建，必有认领键；防御：没有就按 deliveryId 拼一个不会撞 submit 的键
    this.pending.set(key ?? `${USER_DELIVERY_SOURCE}\u0000${deliveryId}`, { origin: "http", draft })
    return "queued"
  }

  // ---- submit 部分 ----

  stopAcceptingSubmit(): void {
    this.acceptingSubmit = false
  }

  /**
   * 收一次 submit（前提 `acceptingSubmit`，调用方先判）。按键：pending 已有同键不重复放，否则放入。
   * 推一个叫醒请求，返回本次投递的 written：
   * - 草稿非空：全部键（含 ext.*）都已写入 → true；任一键失败 → false；
   * - 草稿为空（只叫醒）：被一次判定取走时按 `takeWakeRequests(ok)` 的 ok 落定；
   * - 信箱关闭时还没落定 → false
   */
  offerSubmit(drafts: readonly EventDraft[], wake: WakePolicy): Promise<boolean> {
    this.hadSubmitWork = true
    const keys: string[] = []
    const visible: string[] = []
    for (const draft of drafts) {
      const key = claimKeyOf(draft)
      // submit 入口已校验每条都有认领键；防御
      if (key === undefined) continue
      keys.push(key)
      if (!draft.type.startsWith("ext.")) visible.push(key)
      if (!this.pending.has(key)) this.pending.set(key, { origin: "submit", draft })
    }
    const request: WakeRequest = { wake, wakeOnly: drafts.length === 0, keys: visible }
    return new Promise<boolean>((resolve) => {
      if (drafts.length === 0) {
        this.wakes.push({ request, resolve })
        return
      }
      this.wakes.push({ request })
      this.draftWaiters.add({ remaining: new Set(keys), resolve })
    })
  }

  /** pending 里有 submit 草稿，或还有没取走的叫醒请求 */
  hasSubmitWork(): boolean {
    if (this.wakes.length > 0) return true
    for (const p of this.pending.values()) if (p.origin === "submit") return true
    return false
  }

  /** pending 里键在 delivered 中的 submit 草稿：删除、标记已写入。不碰 HTTP 草稿 */
  settleDelivered(delivered: ReadonlyMap<string, number>): void {
    for (const [key, p] of [...this.pending]) {
      if (p.origin !== "submit" || !delivered.has(key)) continue
      this.pending.delete(key)
      this.markWritten(key)
    }
  }

  /** 信箱里的 submit 草稿（到达顺序） */
  pendingSubmit(): { key: string; draft: EventDraft }[] {
    const out: { key: string; draft: EventDraft }[] = []
    for (const [key, p] of this.pending) if (p.origin === "submit") out.push({ key, draft: p.draft })
    return out
  }

  /** 取走并清空全部叫醒请求；其中只叫醒的那些的等待者按 ok 落定 */
  takeWakeRequests(ok: boolean): WakeRequest[] {
    const taken = this.wakes
    this.wakes = []
    for (const w of taken) w.resolve?.(ok)
    return taken.map((w) => w.request)
  }

  /** 这些 submit 键没能写入：从 pending 删，含它们的等待者落 false */
  settleFailed(keys: readonly string[]): void {
    const failed = new Set(keys)
    for (const key of failed) {
      if (this.pending.get(key)?.origin === "submit") this.pending.delete(key)
    }
    for (const w of [...this.draftWaiters]) {
      if ([...w.remaining].some((k) => failed.has(k))) {
        this.draftWaiters.delete(w)
        w.resolve(false)
      }
    }
  }

  // ---- 拉取与认领 ----

  /** `pullInput` 的实现：两种来源全部未写入草稿（到达顺序）的新数组，不删 */
  snapshot(): EventDraft[] {
    return [...this.pending.values()].map((p) => p.draft)
  }

  /** run 已把这条写进时间线：从 pending 删；是 submit 键则标记已写入。找不到就忽略 */
  claim(key: string): void {
    const p = this.pending.get(key)
    if (p === undefined) return
    this.pending.delete(key)
    if (p.origin === "submit") this.markWritten(key)
  }

  /** 名额结束：关闭、丢弃未写入的；没落定的等待者一律 false */
  close(): void {
    this.closedFlag = true
    this.acceptingSubmit = false
    this.pending.clear()
    for (const w of this.wakes) w.resolve?.(false)
    this.wakes = []
    for (const w of this.draftWaiters) w.resolve(false)
    this.draftWaiters.clear()
    this.resolveGone()
  }

  /** 一个键已写入：剩余键因此清空的等待者落 true */
  private markWritten(key: string): void {
    for (const w of [...this.draftWaiters]) {
      if (!w.remaining.delete(key)) continue
      if (w.remaining.size === 0) {
        this.draftWaiters.delete(w)
        w.resolve(true)
      }
    }
  }
}

/**
 * 认领包装：run 每 yield 一条带认领键的事件（`claimKeyOf`）就认领。
 * 认领在转交给下游之前完成；core 在 append 后逐条 yield 写入的事件、中间不查中止，
 * 下一次 `pullInput` 只会在下游拉下一条之后发生，所以一批写入必然全部认领、下次快照不会重复给。
 * 循环与脑子模块自己写的、带 provenance 的白名单类型事件（compact 的 system_note、handoff 带过去的 pin）source 是模块名，
 * 宿主 source 用自己的命名空间就碰不上
 */
export async function* claiming<R>(
  gen: AsyncGenerator<Event, R>,
  mailbox: Mailbox,
): AsyncGenerator<Event, R> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
    const event = step.value
    const key = claimKeyOf(event)
    if (key !== undefined) mailbox.claim(key)
    yield event
  }
}
