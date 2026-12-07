import { describe, expect, it } from "vitest"
import { isAddressableSessionId, SESSION_ID_MAX, SESSION_ID_RE } from "./session-id.js"

describe("会话 id 口径", () => {
  it("SESSION_ID_RE：可见 ASCII，不含空格与控制字符", () => {
    for (const ok of ["a", "0190f3c2-7b1e-7cc3-9a1e-2f9b1c3d4e5f", "user:1/sess-2", "!~"])
      expect(SESSION_ID_RE.test(ok)).toBe(true)
    for (const bad of ["", " ", "a b", "会话", "é", "a\nb", "a\u0000", "\u007f"])
      expect(SESSION_ID_RE.test(bad)).toBe(false)
  })

  it("isAddressableSessionId：过正则且不超过 256 字符；非字符串一律否", () => {
    expect(SESSION_ID_MAX).toBe(256)
    expect(isAddressableSessionId("a".repeat(256))).toBe(true)
    expect(isAddressableSessionId("a".repeat(257))).toBe(false)
    expect(isAddressableSessionId("会话-1")).toBe(false)
    for (const x of [undefined, null, 1, {}, ["a"]]) expect(isAddressableSessionId(x)).toBe(false)
  })
})
