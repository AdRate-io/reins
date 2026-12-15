/**
 * 片段级信任的结算（可信通道，2026-12-15 方案 §3.1）。
 *
 * 一条事件里可能混着几位作者的话：分支回报里框架的通知与分支的原话、`branch_stop` 的通知与遗言。
 * 文本片段可以带自己的 `trust`，读侧 `partTrustOf` 取"片段合法的 trust，否则事件 trust"。
 *
 * **落盘形状（唯一的一种）**：事件 `trust` 恒等于"写入方给的 trust"与"所有文本片段有效信任"里最低的一档；
 * 比事件可信的片段显式写 `trust`，其余片段不带该字段。所以只看事件 trust 的消费方（拼接文字的 spill 预览、
 * 旧版降级层、宿主自己的读取代码、Anthropic 原生 `tool_reference` 落点闸）拿到的永远是最保守的一档。
 *
 * 两个函数分工不重叠：
 * - `normalizeTrust`：幂等、**不截断**，只维持上面的不变式。`createEvent` 对 user_message / tool_result 调它；
 * - `capTrust`：只在不可信内容进来的边界（工具输出）调一次，把片段截到写入方资格以下——工具自报的 system 在这里被截掉。
 * 分成两个是因为截断只能做一次：落盘前再按下限截一遍，会把框架那段显式标高的 system 压回下限（第二轮评估三方意见）。
 */
import type { ContentPart, Trust } from "./base.js"

/** 信任强弱：untrusted < model < principal < system。比较信任一律经它（真源索引） */
export const TRUST_RANK: Readonly<Record<Trust, number>> = {
  untrusted: 0,
  model: 1,
  principal: 2,
  system: 3,
}

/** 是不是四档之一；片段上的非法值按"没写"处理（继承事件 trust） */
export function isTrust(x: unknown): x is Trust {
  return typeof x === "string" && Object.hasOwn(TRUST_RANK, x)
}

/** 两档里较弱（更不可信）的一档 */
export function weakerTrust(a: Trust, b: Trust): Trust {
  return TRUST_RANK[a] <= TRUST_RANK[b] ? a : b
}

/** 片段自己写的合法 trust；非文本片段与没写 / 写错的都是 undefined */
function ownTrustOf(p: ContentPart): Trust | undefined {
  if (p.type !== "text") return undefined
  const t = (p as { trust?: unknown }).trust
  return isTrust(t) ? t : undefined
}

/**
 * 片段的有效信任：文本片段带合法 `trust` 时取它，否则（含图片等非文本片段）取事件 trust。
 * 非文本片段随事件——落盘形状下事件 trust 是最低一档，所以图片永远按整条里最不可信的一档呈现
 */
export function partTrustOf(e: { trust: Trust }, p: ContentPart): Trust {
  return ownTrustOf(p) ?? e.trust
}

/** 文本片段去掉 `trust` 字段（没有该字段时原样返回同一对象） */
function withoutTrust(p: ContentPart): ContentPart {
  if (p.type !== "text" || !Object.hasOwn(p, "trust")) return p
  const { trust: _trust, ...rest } = p as ContentPart & { trust?: unknown }
  return rest as ContentPart
}

/** 文本片段写上显式 trust（已是该值时原样返回同一对象） */
function withTrust(p: ContentPart, trust: Trust): ContentPart {
  if (p.type !== "text" || (p as { trust?: unknown }).trust === trust) return p
  return { ...p, trust }
}

/**
 * 整理成落盘形状：每段有效信任 = 合法的 `p.trust` ?? `trust`（非法值剥掉、按继承），事件 trust = min(`trust`, 各文本段)，
 * 等于事件 trust 的段去掉 `trust`、高于的显式写上。**幂等、不截断**：已标高的片段原样保留，对落盘形状的输入原样不变。
 * 没有文本片段（纯图片、纯 `tool_reference`、空数组）时事件 trust 就是写入方给的 `trust`。不改动入参
 */
export function normalizeTrust(
  trust: Trust,
  parts: readonly ContentPart[],
): { trust: Trust; parts: ContentPart[] } {
  let floor = trust
  for (const p of parts) if (p.type === "text") floor = weakerTrust(floor, ownTrustOf(p) ?? trust)
  const out = parts.map((p) => {
    if (p.type !== "text") return p
    const eff = ownTrustOf(p) ?? trust
    return eff === floor ? withoutTrust(p) : withTrust(p, eff)
  })
  return { trust: floor, parts: out }
}

/**
 * 按写入方资格截断：每段 `trust` = min(合法的 `p.trust` ?? `ceiling`, `ceiling`)。**只在不可信内容进来的边界调一次**
 * （工具输出归一成结果草稿的那一刻，`ceiling` 是 `toolResultTrust(...) ?? "untrusted"`）。
 * 注意不写 `trust` 的段继承的是上限、不是下限：资格为 system 的工具凡要标低的段必须显式写 `trust`。
 * 输出里每个文本段都带显式 trust（之后交 `normalizeTrust` 整理）；不改动入参
 */
export function capTrust(ceiling: Trust, parts: readonly ContentPart[]): ContentPart[] {
  return parts.map((p) =>
    p.type === "text" ? withTrust(p, weakerTrust(ownTrustOf(p) ?? ceiling, ceiling)) : p,
  )
}

/**
 * 多段文字拼成一段的唯一口径（真源索引）：只取文本片段、段间 `"\n"`。
 * 拼接会抹掉片段信任——拼出的字符串只能按事件 trust（下限）对待
 */
export function textOfParts(parts: readonly ContentPart[]): string {
  const texts: string[] = []
  for (const p of parts) if (p.type === "text") texts.push(p.text)
  return texts.join("\n")
}
