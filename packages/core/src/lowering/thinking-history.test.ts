import { describe, expect, it } from "vitest"
import { bindsThinkingToHistory, checkThinkingHistory, type HistoryItem } from "./thinking-history.js"

const c = (value: unknown): HistoryItem<string> => ({ kind: "content", value })
const reply: HistoryItem<string> = { kind: "reply" }
const t = (key: string, boundTo?: string): HistoryItem<string> => ({ kind: "thinking", key, boundTo })
const digestOf = (...items: HistoryItem<string>[]) => checkThinkingHistory(items).digest

describe("checkThinkingHistory", () => {
  const d1 = digestOf(c("sys"), c("u1"))
  const d2 = digestOf(c("sys"), c("u1"), reply, c("a1"), c("u2"))

  it("只追加：每块都对得上，一块不丢", () => {
    const items = [c("sys"), c("u1"), reply, t("t1", d1), c("a1"), c("u2"), reply, t("t2", d2), c("a2")]
    expect(checkThinkingHistory(items).stale).toEqual([])
  })

  it("前文变了：之后的都丢；改动之后新产生的照常留", () => {
    const d3 = digestOf(c("sys2"), c("u1"), reply, c("a1"), c("u2"), reply, c("a2"), c("u3"))
    const items = [
      c("sys2"),
      c("u1"),
      reply,
      t("t1", d1),
      c("a1"),
      c("u2"),
      reply,
      t("t2", d2),
      c("a2"),
      c("u3"),
      reply,
      t("t3", d3),
    ]
    expect(checkThinkingHistory(items).stale).toEqual(["t1", "t2"])
  })

  it("只许从最前面去掉：后面有一块对不上时，前面对得上的也一起丢，不从中间挖", () => {
    const items = [c("sys"), c("u1"), reply, t("t1", d1), c("a1"), c("u2 改过"), reply, t("t2", d2), c("a2")]
    expect(checkThinkingHistory(items).stale).toEqual(["t1", "t2"])
  })

  it("没记过指纹的旧日志按对不上算", () => {
    expect(checkThinkingHistory([c("sys"), c("u1"), reply, t("t1")]).stale).toEqual(["t1"])
  })

  it("同一次回答里正文夹着几块思考：都记着那次请求的指纹，全部对得上；前一段回答开始之前的位置不算", () => {
    const items = [c("sys"), c("u1"), reply, t("a", d1), c("a1"), t("b", d1), c("a2")]
    expect(checkThinkingHistory(items).stale).toEqual([])
    expect(checkThinkingHistory([...items, c("u2"), reply, t("late", d1)]).stale).toEqual(["a", "b", "late"])
  })

  it("键序不影响指纹，内容、顺序、角色影响", () => {
    expect(digestOf(c({ a: 1, b: { x: 1, y: 2 } }))).toBe(digestOf(c({ b: { y: 2, x: 1 }, a: 1 })))
    expect(digestOf(c("a"), c("b"))).not.toBe(digestOf(c("b"), c("a")))
    expect(digestOf(c(["user", "a"]))).not.toBe(digestOf(c(["system", "a"])))
  })
})

describe("bindsThinkingToHistory", () => {
  it.each([
    "claude-opus-5-6",
    "claude-sonnet-5-6",
    "claude-sonnet-5-5-20260929",
    "claude-haiku-5-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
    "claude-mythos-5-2",
    "anthropic/claude-opus-5.6",
    "us.anthropic.claude-sonnet-5-6",
    "claude-opus-6",
  ])("%s 会核对", (id) => expect(bindsThinkingToHistory(id)).toBe(true))
  it.each([
    "claude-opus-5",
    "claude-opus-5-20260101",
    "claude-sonnet-5",
    "claude-fable-5",
    "claude-opus-4-8",
    "claude-sonnet-4-6",
    "claude-haiku-4-5-20251001",
    "claude-3-7-sonnet-latest",
    "deepseek-chat",
    "gpt-5.5",
  ])("%s 不核对", (id) => expect(bindsThinkingToHistory(id)).toBe(false))
})
