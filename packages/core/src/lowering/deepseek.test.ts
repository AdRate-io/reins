import { describe, expect, it } from "vitest"
import { isDeepSeekOfficialBase, requiresThinkingInHistory } from "./deepseek.js"

describe("DeepSeek 官方端口的判据", () => {
  it.each([
    ["https://api.deepseek.com", true],
    ["https://api.deepseek.com/anthropic", true],
    ["https://api.deepseek.com.evil.example/anthropic", false],
    ["https://relay.example.com/anthropic", false],
    ["https://api.anthropic.com/v1", false],
  ])("%s → %s", (base, expected) => {
    expect(isDeepSeekOfficialBase(base)).toBe(expected)
    expect(requiresThinkingInHistory(base)).toBe(expected)
  })
})
