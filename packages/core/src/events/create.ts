/**
 * 事件工厂：补齐 id / at / schemaVersion / trust，调用方只关心"谁、在哪个会话、第几条、说了什么"。
 * seq 由 EventLog 的 append 方决定（T4），这里要求显式传入，不替存储层做主。
 */
import { type Actor, DEFAULT_TRUST, type Event, type EventBase, type Provenance, type Trust } from "./base.js"
import type { CoreEventOf, CoreEventPayloads, CoreEventType } from "./core.js"
import { uuidv7 } from "./id.js"
import type { EventSchemaRegistry } from "./registry.js"
import { normalizeTrust } from "./trust.js"

/**
 * 事件草稿：还没进日志的事件，缺 id / seq / at / sessionId / schemaVersion。
 * 降级层（模型输出）与脑子模块（注入的 system_note）都只产出草稿，由循环补齐后 append ——
 * 谁分配 seq 只有循环知道，草稿不替它做主。
 */
export interface EventDraft<T extends string = string, P = unknown> {
  type: T
  payload: P
  actor: Actor
  /** 缺省按 DEFAULT_TRUST[actor] */
  trust?: Trust
  parentId?: string
  provenance?: Provenance
  replay?: Record<string, unknown>
}

/** 内置事件的草稿联合，type 与 payload 联动 */
export type CoreEventDraft = { [T in CoreEventType]: EventDraft<T, CoreEventPayloads[T]> }[CoreEventType]

export interface CreateEventInput<T extends string, P> extends EventDraft<T, P> {
  sessionId: string
  seq: number
  /** 测试注入用；缺省 Date.now() */
  at?: number
  id?: string
}

/**
 * 通用工厂。schemaVersion 从注册表取当前版本，所以未登记的 type 会在这里就被拒绝，
 * 而不是写进日志后读不出来。
 */
export function createEvent<T extends string, P>(
  registry: EventSchemaRegistry,
  input: CreateEventInput<T, P>,
): Event<T, P> {
  const at = input.at ?? Date.now()
  const base: EventBase = {
    id: input.id ?? uuidv7(at),
    sessionId: input.sessionId,
    seq: input.seq,
    at,
    type: input.type,
    schemaVersion: registry.currentVersion(input.type),
    actor: input.actor,
    trust: input.trust ?? DEFAULT_TRUST[input.actor],
  }
  // 可选字段只在有值时写入，避免日志里出现一堆 undefined（exactOptionalPropertyTypes 也不允许）
  if (input.parentId !== undefined) base.parentId = input.parentId
  if (input.provenance !== undefined) base.provenance = input.provenance
  if (input.replay !== undefined) base.replay = input.replay
  const payload = settledPayload(input.type, base, input.payload)
  return { ...base, type: input.type, payload }
}

/** 带内容片段、落盘前要整理成片段信任落盘形状的两种事件 */
const CONTENT_TYPES: ReadonlySet<string> = new Set(["core.user_message", "core.tool_result"])

/**
 * user_message / tool_result 的内容整理成落盘形状（可信通道 §3.1）：事件 trust 取写入方 trust 与各文本段里最低的一档，
 * 标高的段显式写 `trust`。只整理、不截断（`normalizeTrust`），已标高的片段不被压回；会改写 `base.trust`。
 * 载荷形状不对（没有 content 数组）的原样返回——形状校验是写入方的事
 */
function settledPayload<P>(type: string, base: EventBase, payload: P): P {
  if (!CONTENT_TYPES.has(type)) return payload
  const content = (payload as { content?: unknown } | null)?.content
  if (!Array.isArray(content)) return payload
  const settled = normalizeTrust(base.trust, content)
  base.trust = settled.trust
  // 片段都没变就原样返回同一个载荷（调用方可能按引用比对）
  if (settled.parts.every((p, i) => p === content[i])) return payload
  return { ...payload, content: settled.parts }
}

/** 内置事件的强类型版本：type 与 payload 联动校验。 */
export function createCoreEvent<T extends CoreEventType>(
  registry: EventSchemaRegistry,
  input: CreateEventInput<T, CoreEventPayloads[T]>,
): CoreEventOf<T> {
  return createEvent(registry, input) as CoreEventOf<T>
}
