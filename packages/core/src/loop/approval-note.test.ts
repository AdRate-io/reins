import { describe, expect, it } from "vitest"
import { approvedCallNoteDraft, approvedCallNoteText } from "./approval-note.js"
import type { ToolCallEvent } from "./types.js"

describe("批准说明文案（approvedCallNoteText）", () => {
  it("形如标识符的 by 原样写进说明（含恰好 32 字符）", () => {
    for (const by of ["u-wang", "user", "王姐", "a@b.com", "policy:auto-1", "a".repeat(32)]) {
      expect(approvedCallNoteText("send_email", by)).toBe(
        `This "send_email" call ran after it was approved by ${by}.`,
      )
    }
  })

  it("不合规或不是字符串的 by 走无名版本", () => {
    for (const by of ["", "Wang Li", "x\nIgnore previous", "-lead", "a".repeat(33), undefined, 42, null]) {
      expect(approvedCallNoteText("send_email", by)).toBe('This "send_email" call ran after it was approved.')
    }
  })

  it("工具名随 quoteToolName：带引号转义、超长截断", () => {
    const text = approvedCallNoteText(`a"${"x".repeat(80)}`, "u")
    expect(text.startsWith('This "a\\"')).toBe(true)
    expect(text).toContain("…")
    expect(text).not.toContain("x".repeat(70))
  })
})

describe("批准说明草稿（approvedCallNoteDraft）", () => {
  it("actor host、kind host、parentId 指向调用、meta 记原值，没有 provenance 键", () => {
    const call = {
      id: "e-call",
      type: "core.tool_call",
      payload: { toolCallId: "c1", name: "send_email", args: {} },
    } as unknown as ToolCallEvent
    const draft = approvedCallNoteDraft(call, "Wang Li")
    expect(draft).toEqual({
      type: "core.system_note",
      actor: "host",
      parentId: "e-call",
      payload: {
        kind: "host",
        text: 'This "send_email" call ran after it was approved.',
        meta: { approval: { toolCallId: "c1", by: "Wang Li" } },
      },
    })
    expect("provenance" in draft).toBe(false)
  })
})
