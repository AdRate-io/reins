/**
 * 记忆规则（方案 2026-12-25-MCP握手时限与记忆做法可替换 §B）：机制与做法两半怎么拼、`memory({ guidance })` 的送达与构造期校验。
 * 机制与做法的原文写成字面量：这些句子是真模型对照出来的（数字见 brain 盘点「维护警示」），改字要重跑，不能顺手改。
 */
import {
  InMemoryEventLog,
  InMemoryMemoryStore,
  type MemoryStore,
  type RunResult,
  runLoop,
} from "@reinsjs/core"
import { ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { type MemoryOptions, memory } from "./memory.js"
import {
  MEMORY_GUIDANCE,
  MEMORY_INDEX_READONLY_RULES,
  MEMORY_INDEX_RULES,
  MEMORY_READONLY_RULES,
  MEMORY_RULES,
  memoryRules,
} from "./rules.js"

/** 机制：没开目录 / 开了目录 */
const MECHANICS = {
  plain: [
    "## Memory\nYou have a memory directory, `/memories`, that is kept across sessions. By adding, revising and deleting files in it with the `memory` tool, you can draw on what past sessions learned and carry your work on from one session to the next.",
    "The harness does not show you what is in there. A look at `/memories` as you start on a task tells you whether there is past experience with it, and opening the files that bear on it gives you the details, to do the task better.",
    "What a look at the directory shows is file names, so the name is how a later you first meets a memory, and what it goes by when deciding whether to open it. The best names say what specifically is inside: `quotes-exclude-tax.md` is useful unopened; `notes.md` has to be opened to find out. A memory that covers one thing is easier to name precisely, and easier to find again.",
  ],
  index: [
    "## Memory\nYou have a memory directory, `/memories`, that is kept across sessions. By adding, revising and deleting files in it with the `memory` tool, together with the overview the harness gives you, you can draw on what past sessions learned and carry your work on from one session to the next.",
    "When a session starts and after each summary, the harness lists every memory file by its first line. From that list you can quickly tell whether there is past experience with the task at hand, and open the files that bear on it for the details, to do the task better. If the harness did not give you the list, you can look in `/memories` yourself.",
    "The first line is how a later you first meets a memory, and what it goes by when deciding whether to open it. The best first lines are useful before the file is even opened: they say the thing itself, not that something is recorded here. `Quotes go out without tax; finance adds it at the end` is useful unopened; `Lessons from quoting` has to be opened to find out. When it does not fit in one sentence, name what specifically is inside. A memory that covers one thing is easier to sum up precisely, and easier to find again.",
  ],
}
const GUIDANCE = [
  "What is most worth keeping is what a later you would want to know and could not find anywhere else: the reason behind a choice, a mistake that cost time, how the user likes to work with you.",
  "Code, documents, and the places the user and the project have agreed on are there for a later you as well, and other people read and change them too. With another copy in memory, the two soon stop matching.",
  "Something the user asks for once may show how they like to work with you, or may only be what the moment needs; being there, you are the one who can tell. When you think it will hold and write it down, let them know, so they have a chance to correct it. Keep their words and the situation they came from: that is how a later you knows where it applies.",
  "A session sometimes ends before you are ready. What is worth keeping is safer written down once it is clear to you than left for the end.",
]
const NO_SECRETS =
  "Memory is read back into session after session, which makes it a poor place for secrets and credentials."
const READONLY_INTRO =
  "## Memory\nThe memory directory `/memories` holds what past sessions recorded, such as decisions and the reasons behind them, rules and lessons. In this session it is read-only: you can open its files with the `memory` tool but not change them."

async function systemPromptOf(opts: MemoryOptions, store: MemoryStore = new InMemoryMemoryStore()) {
  const lowering = new ScriptedLowering([{ drafts: [say("ok")] }])
  const gen = runLoop({
    sessionId: "s1",
    log: new InMemoryEventLog(),
    memory: store,
    lowering,
    model: { provider: "scripted", id: "scripted" },
    input: "go",
    sockets: [memory(opts)],
  })
  let step = await gen.next()
  while (!step.done) step = await gen.next()
  expect((step.value as RunResult).status).toBe("done")
  return lowering.requests[0]?.systemPrompt
}

describe("memoryRules", () => {
  it.each([
    ["没开目录", false, MECHANICS.plain],
    ["开了目录", true, MECHANICS.index],
  ] as const)("%s：三种 guidance 的全文", (_, index, mechanics) => {
    const text = (...middle: string[]) => [...mechanics, ...middle, NO_SECRETS].join("\n\n")
    expect(memoryRules({ index })).toBe(text(...GUIDANCE))
    expect(memoryRules({ index, guidance: "- Only record preferences.\n- Nothing else." })).toBe(
      text("- Only record preferences.\n- Nothing else."),
    )
    expect(memoryRules({ index, guidance: false })).toBe(text())
  })

  it("三个常量就是缺省组合；做法不夹带机制", () => {
    expect(MEMORY_GUIDANCE).toBe(GUIDANCE.join("\n\n"))
    expect(MEMORY_RULES).toBe(memoryRules())
    expect(MEMORY_INDEX_RULES).toBe(memoryRules({ index: true }))
  })

  it("只读两版：同一套找记忆的说明，没有做法", () => {
    expect(MEMORY_READONLY_RULES).toBe([READONLY_INTRO, MECHANICS.plain[1]].join("\n\n"))
    expect(MEMORY_INDEX_READONLY_RULES).toBe([READONLY_INTRO, MECHANICS.index[1]].join("\n\n"))
  })
})

describe("memory({ guidance })", () => {
  it("经 runLoop 进系统提示：不给、字符串、false，开与不开目录", async () => {
    for (const index of [false, true]) {
      expect(await systemPromptOf({ index })).toBe(memoryRules({ index }))
      for (const guidance of ["- Only record preferences.", false] as const)
        expect(await systemPromptOf({ index, guidance })).toBe(memoryRules({ index, guidance }))
    }
  })

  it("rules 与只读两版的行为不变", async () => {
    expect(await systemPromptOf({ rules: "HOST RULES" })).toBe("HOST RULES")
    expect(await systemPromptOf({ rules: false })).toBeUndefined()
    expect(await systemPromptOf({ readOnly: true })).toBe(MEMORY_READONLY_RULES)
    expect(await systemPromptOf({ readOnly: true, index: true })).toBe(MEMORY_INDEX_READONLY_RULES)
  })

  it("构造期报错：值不对、与 rules 同给、与只读同给", () => {
    for (const [value, got] of [
      ["", '""'],
      ["  \n", '"  \\n"'],
      [true, "true"],
      [null, "null"],
      [["- x"], '["- x"]'],
    ] as const)
      expect(() => memory({ guidance: value as never })).toThrow(
        `memory.guidance must be a non-empty string or false, got ${got}`,
      )
    for (const guidance of ["- x", false] as const) {
      expect(() => memory({ guidance, rules: "HOST RULES" })).toThrow(/combined with memory\.rules, got both/)
      expect(() => memory({ guidance, rules: false })).toThrow(/combined with memory\.rules, got both/)
      expect(() => memory({ guidance, readOnly: true })).toThrow(/combined with memory\.readOnly, got both/)
      expect(() => memory({ guidance, readOnly: false, index: true })).not.toThrow()
    }
  })
})
