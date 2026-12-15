import { describe, expect, it } from "vitest"
import type { ContentPart } from "./base.js"
import { createEvent } from "./create.js"
import { createCoreRegistry } from "./registry.js"
import { capTrust, normalizeTrust, partTrustOf, TRUST_RANK, textOfParts, weakerTrust } from "./trust.js"

const t = (text: string, trust?: string): ContentPart =>
  (trust === undefined ? { type: "text", text } : { type: "text", text, trust }) as ContentPart
const img: ContentPart = { type: "image", mime: "image/png", data: "AAA" }
const ref: ContentPart = { type: "tool_reference", name: "x", description: "d", inputSchema: {} }

describe("片段信任结算（events/trust.ts）", () => {
  it("信任强弱的序：untrusted < model < principal < system", () => {
    expect(TRUST_RANK.untrusted).toBeLessThan(TRUST_RANK.model)
    expect(TRUST_RANK.model).toBeLessThan(TRUST_RANK.principal)
    expect(TRUST_RANK.principal).toBeLessThan(TRUST_RANK.system)
    expect(weakerTrust("system", "model")).toBe("model")
    expect(weakerTrust("untrusted", "principal")).toBe("untrusted")
  })

  it("normalizeTrust：事件 trust 取写入方与各文本段的最低档，标高的段显式写、等于下限的去掉", () => {
    const r = normalizeTrust("untrusted", [t("notice", "system"), t("reply")])
    expect(r).toEqual({ trust: "untrusted", parts: [t("notice", "system"), t("reply")] })
    // 写入方给 system、有一段标低：事件降到 untrusted，其余段显式 system
    const r2 = normalizeTrust("system", [t("a"), t("b", "untrusted"), img])
    expect(r2).toEqual({ trust: "untrusted", parts: [t("a", "system"), t("b"), img] })
  })

  it("normalizeTrust 幂等、不截断：落盘形状过两遍不变，标高片段不被压回", () => {
    const once = normalizeTrust("model", [t("opening", "system"), t("task")])
    const twice = normalizeTrust(once.trust, once.parts)
    expect(twice).toEqual(once)
    expect(once.parts[0]).toEqual(t("opening", "system"))
  })

  it("normalizeTrust：没有文本片段时事件 trust 等于写入方给的 trust（untrusted 资格不会变成 system）", () => {
    expect(normalizeTrust("untrusted", [ref]).trust).toBe("untrusted")
    expect(normalizeTrust("untrusted", [img]).trust).toBe("untrusted")
    expect(normalizeTrust("system", []).trust).toBe("system")
  })

  it("normalizeTrust：非法 trust 剥掉、按继承", () => {
    const r = normalizeTrust("principal", [t("a", "root"), t("b", "system")])
    expect(r).toEqual({ trust: "principal", parts: [t("a"), t("b", "system")] })
  })

  it("capTrust：截到资格以下；不写 trust 的段继承上限，标低的段保留", () => {
    expect(capTrust("untrusted", [t("a", "system"), t("b")])).toEqual([
      t("a", "untrusted"),
      t("b", "untrusted"),
    ])
    expect(capTrust("system", [t("a"), t("b", "untrusted"), img])).toEqual([
      t("a", "system"),
      t("b", "untrusted"),
      img,
    ])
    // 截断后交 normalizeTrust：事件 untrusted、第 0 段仍显式 system
    expect(normalizeTrust("system", capTrust("system", [t("a"), t("b", "untrusted")]))).toEqual({
      trust: "untrusted",
      parts: [t("a", "system"), t("b")],
    })
  })

  it("两个函数都不改动入参", () => {
    const parts = [t("a", "system"), t("b", "bogus"), t("c")]
    const snapshot = JSON.parse(JSON.stringify(parts))
    normalizeTrust("untrusted", parts)
    capTrust("model", parts)
    expect(parts).toEqual(snapshot)
  })

  it("partTrustOf：文本段合法的 trust 优先，否则（含图片）随事件", () => {
    const e = { trust: "untrusted" as const }
    expect(partTrustOf(e, t("a", "system"))).toBe("system")
    expect(partTrustOf(e, t("a", "nope"))).toBe("untrusted")
    expect(partTrustOf(e, img)).toBe("untrusted")
  })

  it("textOfParts：只取文本、段间换行", () => {
    expect(textOfParts([t("a"), img, t("b", "system")])).toBe("a\nb")
    expect(textOfParts([])).toBe("")
  })
})

describe("createEvent 对内容事件整理落盘形状", () => {
  const registry = createCoreRegistry()

  it("user_message / tool_result 的事件 trust 落到最低一档，标高片段保留", () => {
    const e = createEvent(registry, {
      sessionId: "s",
      seq: 1,
      type: "core.user_message",
      actor: "model",
      payload: { content: [t("Opening", "system"), t("do the task")] },
    })
    expect(e.trust).toBe("model")
    expect(e.payload).toEqual({ content: [t("Opening", "system"), t("do the task")] })
    const r = createEvent(registry, {
      sessionId: "s",
      seq: 2,
      type: "core.tool_result",
      actor: "tool",
      trust: "system",
      payload: {
        toolCallId: "c",
        name: "n",
        content: [t("ok"), t("last words", "untrusted")],
        isError: false,
      },
    })
    expect(r.trust).toBe("untrusted")
    expect((r.payload as { content: ContentPart[] }).content).toEqual([t("ok", "system"), t("last words")])
  })

  it("片段没变时载荷原样（同一对象）；别的事件类型不碰", () => {
    const payload = { content: [t("hi")] }
    const e = createEvent(registry, {
      sessionId: "s",
      seq: 1,
      type: "core.user_message",
      actor: "user",
      payload,
    })
    expect(e.payload).toBe(payload)
    expect(e.trust).toBe("principal")
    const note = createEvent(registry, {
      sessionId: "s",
      seq: 2,
      type: "core.system_note",
      actor: "model",
      payload: { kind: "pin", text: "x" },
    })
    expect(note.trust).toBe("model")
  })
})
