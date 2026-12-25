/**
 * 改记忆前比对版本（2026-12-25，Onkeep 建议 9）：模型手里的内容过期了，会盖掉或放错位置的命令就不执行，附上现在的内容。
 * 都经真 runLoop：判定从会话日志推，日志长什么样只有循环说了算。用户在编辑器里的改动用"问模型之前直接改 store"模拟。
 */
import {
  type CoreEvent,
  type CoreEventOf,
  type Event,
  InMemoryEventLog,
  InMemoryMemoryStore,
  type MemoryStore,
  type RunResult,
  runLoop,
  type Socket,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { compact } from "../compact/compact.js"
import { defaultTextTokens } from "../spill/preview.js"
import { type MemoryOptions, memory } from "./memory.js"
import { MEMORY_INDEX_HEADER, MEMORY_TOOL_NAME } from "./rules.js"
import { contentDigest, directoryDigest, seenMemoryOf } from "./seen.js"

const SESSION = "s1"
const A = "/memories/a.md"
/** 超过 100 token：进目录时只露首行 */
const LONG = `# 首行\n${"long text ".repeat(100)}\n`

type Input = Record<string, unknown>
interface Step {
  /** 问模型之前用户做的事 */
  user?: () => Promise<unknown>
  calls: Input[]
}
interface Played {
  results: { text: string; isError: boolean }[]
  events: CoreEvent[]
}

const view = (path: string): Input => ({ command: "view", path })
const create = (path: string, file_text: string): Input => ({ command: "create", path, file_text })
const insert = (path: string, insert_line: number, insert_text: string): Input => ({
  command: "insert",
  path,
  insert_line,
  insert_text,
})
const replace = (path: string, old_str: string, new_str: string): Input => ({
  command: "str_replace",
  path,
  old_str,
  new_str,
})
const del = (path: string): Input => ({ command: "delete", path })
const rename = (old_path: string, new_path: string): Input => ({ command: "rename", old_path, new_path })

let callNo = 0
/** 一步一轮地跑：每步先让用户动手，再由脚本发出这一轮的调用 */
async function play(
  store: MemoryStore,
  steps: Step[],
  opts: { log?: InMemoryEventLog; options?: MemoryOptions } = {},
): Promise<Played> {
  const log = opts.log ?? new InMemoryEventLog()
  const userHands: Socket = {
    async beforeModel(ctx) {
      await steps[ctx.session.turn - 1]?.user?.()
      return undefined
    },
  }
  const ids: string[] = []
  const lowering = new ScriptedLowering([
    ...steps.map((s) => ({
      drafts: s.calls.map((input) => {
        const id = `c${++callNo}`
        ids.push(id)
        return callTool(id, MEMORY_TOOL_NAME, input)
      }),
    })),
    { drafts: [say("好")] },
  ])
  const gen: AsyncGenerator<Event, RunResult> = runLoop({
    sessionId: SESSION,
    log,
    memory: store,
    lowering,
    model: { provider: "scripted", id: "scripted" },
    input: "开始",
    // 用户的动作排在 memory 之后：目录快照取的是用户动手之前的样子
    sockets: [memory({ warn: () => {}, ...opts.options }), userHands],
    maxTurns: 50,
  })
  while (!(await gen.next()).done);
  const events: CoreEvent[] = []
  for await (const e of log.read(SESSION)) events.push(e as CoreEvent)
  const results = ids.map((id) => {
    const r = events.find(
      (e): e is CoreEventOf<"core.tool_result"> =>
        e.type === "core.tool_result" && e.payload.toolCallId === id,
    )
    const part = r?.payload.content[0]
    return { text: part?.type === "text" ? part.text : "", isError: r?.payload.isError === true }
  })
  return { results, events }
}
const errors = (p: Played) => p.results.map((r) => r.isError)

async function seeded(files: Record<string, string>): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore()
  for (const [p, c] of Object.entries(files)) await store.write(p, c)
  return store
}
const STALE = "is no longer the version you last saw"
const UNSEEN = "nothing in this session shows that you had seen its current content"

describe("看过之后用户改了文件", () => {
  const ORIGINAL = "one\ntwo\nthree\n"
  const EDITED = "from the user\none\ntwo\nthree\n"

  it.each([
    ["create", create(A, "rewritten\n"), "rewritten\n"],
    ["insert", insert(A, 1, "x"), "from the user\nx\none\ntwo\nthree\n"],
    ["delete", del(A), null],
  ])("%s 不生效、附上现在的内容；接着重做成功", async (_name, command, after) => {
    const store = await seeded({ [A]: ORIGINAL })
    let between: string | null = null
    const r = await play(store, [
      { calls: [view(A)] },
      { user: () => store.write(A, EDITED), calls: [command] },
      {
        user: async () => {
          between = await store.read(A)
        },
        calls: [command],
      },
    ])
    expect(errors(r)).toEqual([false, true, false])
    expect(r.results[1]?.text).toBe(
      `Nothing was changed: ${A} is no longer the version you last saw, so this command was based on outdated content. The user or another session may have edited it. This is the file now; if your change still makes sense, redo it against this version and keep what others added.\n\nHere's the content of ${A} with line numbers:\n     1\tfrom the user\n     2\tone\n     3\ttwo\n     4\tthree`,
    )
    // 拒绝那一刻文件是用户改后的样子
    expect(between).toBe(EDITED)
    expect(await store.read(A)).toBe(after)
  })

  it("用户删短了、模型给的行号已越界：看到的是现在的内容，不是一句行号越界", async () => {
    const store = await seeded({ [A]: ORIGINAL })
    const r = await play(store, [
      { calls: [view(A)] },
      { user: () => store.write(A, "one\n"), calls: [insert(A, 3, "x")] },
    ])
    expect(r.results[1]?.text).toContain(STALE)
    expect(r.results[1]?.text).toContain("     1\tone")
    expect(await store.read(A)).toBe("one\n")
  })

  it("看过之后先 str_replace 改了别处并成功，再整份重写：仍被拒（用户加的那行模型不知道）", async () => {
    const store = await seeded({ [A]: ORIGINAL })
    const r = await play(store, [
      { calls: [view(A)] },
      { user: () => store.write(A, EDITED), calls: [replace(A, "two", "TWO")] },
      { calls: [create(A, "one\nTWO\nthree\n")] },
    ])
    expect(errors(r)).toEqual([false, false, true])
    expect(await store.read(A)).toBe("from the user\none\nTWO\nthree\n")
  })

  it("超长文件按 maxViewChars 截断着附上，也算看过", async () => {
    const store = await seeded({ [A]: ORIGINAL })
    const many = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n")
    const r = await play(
      store,
      [
        { calls: [view(A)] },
        { user: () => store.write(A, many), calls: [create(A, "x")] },
        { calls: [create(A, "x")] },
      ],
      { options: { maxViewChars: 60 } },
    )
    expect(errors(r)).toEqual([false, true, false])
    expect(r.results[1]?.text).toContain("Use view_range")
    // 用户改的可能在没显示的部分：开头就要说清
    expect(r.results[1]?.text).toContain("too long to show in full here")
  })
})

describe("没看过", () => {
  it("覆盖、按行号插入、删除一个没看过的文件：被拒并附内容，重做成功", async () => {
    for (const command of [create(A, "new"), insert(A, 1, "x"), del(A)]) {
      const store = await seeded({ [A]: "old\n" })
      const r = await play(store, [{ calls: [command] }, { calls: [command] }])
      expect(errors(r)).toEqual([true, false])
      expect(r.results[0]?.text).toContain(UNSEEN)
      expect(r.results[0]?.text).toContain("     1\told")
    }
  })

  it("不比对的：新建、插在最前面（0）、内容逐字相同的覆盖、str_replace、rename；没有一个读日志", async () => {
    const store = await seeded({ [A]: "one\n", "/memories/b.md": "same\n", "/memories/c.md": "c\n" })
    const log = new InMemoryEventLog()
    // 循环起步之后只读新增的（带 fromSeq）；从头读的只有工具，和 play() 末尾取结果那一次
    let fullReads = 0
    const read = log.read.bind(log)
    log.read = (id, opts) => {
      if (opts?.fromSeq === undefined) fullReads++
      return read(id, opts)
    }
    const startCounting = async () => {
      fullReads = 0
    }
    const r = await play(
      store,
      [
        {
          user: startCounting,
          calls: [
            create("/memories/new.md", "n"),
            insert(A, 0, "zero"),
            create("/memories/b.md", "same\n"),
            replace(A, "one", "ONE"),
            rename("/memories/c.md", "/memories/d.md"),
          ],
        },
      ],
      { log },
    )
    expect(errors(r)).toEqual([false, false, false, false, false])
    expect(await store.read(A)).toBe("zero\nONE\n")
    expect(fullReads).toBe(1)
    // 对照：删除要比对，多读一次
    await play(store, [{ user: startCounting, calls: [del("/memories/new.md")] }], { log })
    expect(fullReads).toBe(2)
  })

  it("insert_line 0 之后仍不算看过：接着整份重写被拒", async () => {
    const store = await seeded({ [A]: "old\n" })
    const r = await play(store, [{ calls: [insert(A, 0, "top")] }, { calls: [create(A, "new")] }])
    expect(errors(r)).toEqual([false, true])
  })
})

describe("记忆目录", () => {
  const options: MemoryOptions = { index: true }

  it("只有一行的、标 (empty) 的算看过，直接 create 成功；首行之外还有内容的（再短也算）被拒一次，重做成功", async () => {
    const store = await seeded({ [A]: "short\n", "/memories/empty.md": "", "/memories/two.md": "one\ntwo\n" })
    const r = await play(
      store,
      [
        { calls: [create(A, "x"), create("/memories/empty.md", "x"), create("/memories/two.md", "x")] },
        { calls: [create("/memories/two.md", "x")] },
      ],
      { options },
    )
    expect(errors(r)).toEqual([false, false, true, false])
  })

  it("首行与原文不是一回事的不算看过：去掉了行首 #、被截断", async () => {
    const store = await seeded({ "/memories/hash.md": "# Title\n", "/memories/cut.md": "x".repeat(301) })
    const r = await play(
      store,
      [{ calls: [create("/memories/hash.md", "x"), create("/memories/cut.md", "x")] }],
      { options },
    )
    expect(errors(r)).toEqual([true, true])
  })

  it("目录里露出了全部内容、之后用户改了：被拒", async () => {
    const store = await seeded({ [A]: "short\n" })
    const r = await play(store, [{ user: () => store.write(A, "short\nuser\n"), calls: [create(A, "x")] }], {
      options,
    })
    expect(r.results[0]?.text).toContain(STALE)
    expect(await store.read(A)).toBe("short\nuser\n")
  })

  it("被 maxTokens 挤掉的不算看过；摘要只进 meta，模型看到的文字不变", async () => {
    const store = await seeded({ [A]: "short a\n", "/memories/b.md": "short b\n" })
    // 开头那句 + 第一个文件刚好放得下
    const MAX = defaultTextTokens(MEMORY_INDEX_HEADER) + defaultTextTokens(`\n\n${A}\nshort a`)
    const r = await play(store, [{ calls: [create("/memories/b.md", "x")] }], {
      options: { index: { maxTokens: MAX } },
    })
    const note = r.events.find((e): e is CoreEventOf<"core.system_note"> => e.type === "core.system_note")
    expect(note?.payload.text).toContain("…and 1 more file")
    expect(note?.payload.text).toContain("short a")
    expect(note?.payload.meta).toEqual({
      memoryIndex: { digests: { [A]: await contentDigest("short a\n") } },
      pin: { source: "host", spec: "memory-index", snapshot: true },
    })
    expect(errors(r)).toEqual([true])
  })

  it("正文开头有空行的，目录里显示时去掉了、行号会差：不算看过", async () => {
    const store = await seeded({ [A]: "\n\nonly line\n" })
    const r = await play(store, [{ calls: [insert(A, 1, "- x")] }], { options })
    expect(errors(r)).toEqual([true])
  })

  it("用户删掉了首行之外的部分：算没看过（现在的全文与目录里露出的一字不差，不能拿目录文字反推）", async () => {
    const store = await seeded({ [A]: "first half\n\nsecond half\n" })
    const r = await play(store, [{ user: () => store.write(A, "first half\n"), calls: [create(A, "x")] }], {
      options,
    })
    expect(errors(r)).toEqual([true])
  })
})

describe("整理之后", () => {
  const TWO = "Prices without tax\nExcept for orders from Suzhou\n"
  const compactCall = callTool("k", "compact", { summary: "S", keep: [] })
  const keepLastTurn = callTool("k", "compact", { summary: "S", keep: [], keepRecentTurns: 1 })
  /** 每轮发一批调用；`compact` 由模型自己发 */
  async function run(store: MemoryStore, turns: ReturnType<typeof callTool>[][], options?: MemoryOptions) {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([...turns.map((drafts) => ({ drafts })), { drafts: [say("好")] }])
    const gen = runLoop({
      sessionId: SESSION,
      log,
      memory: store,
      lowering,
      model: { provider: "scripted", id: "scripted" },
      input: "开始",
      sockets: [memory({ warn: () => {}, ...options }), compact()],
      maxTurns: 50,
    })
    while (!(await gen.next()).done);
    const errorOf = new Map<string, boolean>()
    const seqOf = new Map<string, number>()
    let folded = 0
    for await (const e of log.read(SESSION)) {
      const r = e as CoreEvent
      if (r.type === "core.tool_result") errorOf.set(r.payload.toolCallId, r.payload.isError === true)
      if (r.type === "core.tool_call") seqOf.set(r.payload.toolCallId, r.seq)
      if (r.type === "core.compaction") folded = r.payload.coversSeq[1]
    }
    return { get: (id: string) => errorOf.get(id), folded: (id: string) => (seqOf.get(id) ?? 0) <= folded }
  }
  const mem = (id: string, input: Input) => callTool(id, MEMORY_TOOL_NAME, input)

  it.each([
    ["view 过", view(A)],
    ["自己写下", create(A, TWO)],
  ])("整理前%s的：不再算看过，整份重写被拒一次、原文不丢，重做成功", async (_, first) => {
    for (const index of [false, true]) {
      const store = await seeded(first.command === "view" ? { [A]: TWO } : {})
      const r = await run(
        store,
        [[mem("a", first)], [compactCall], [mem("b", create(A, "Prices without tax\n"))]],
        { index },
      )
      expect([r.get("a"), r.get("k"), r.get("b")]).toEqual([false, false, true])
      expect(await store.read(A)).toBe(TWO)
      const again = await run(
        store,
        [[mem("a", view(A))], [compactCall], [mem("b", create(A, "x"))], [mem("c", create(A, "x"))]],
        { index },
      )
      expect([again.get("b"), again.get("c")]).toEqual([true, false])
    }
  })

  it("整理后又看过的、目录里仍露出全部内容的：照常算看过", async () => {
    const store = await seeded({ [A]: TWO, "/memories/one.md": "one line\n" })
    const r = await run(
      store,
      [
        [compactCall],
        [mem("v", view(A))],
        [mem("a", create(A, "x")), mem("o", create("/memories/one.md", "x"))],
      ],
      { index: true },
    )
    expect([r.get("a"), r.get("o")]).toEqual([false, false])
  })

  it.each([
    ["str_replace", replace(A, "Suzhou", "Wuxi"), A],
    ["insert", insert(A, 2, "Third line"), A],
    ["rename", rename(A, "/memories/b.md"), "/memories/b.md"],
  ])("只折掉当初的 view、留下后面的 %s：回执里没有全文，不算看过", async (_, edit, path) => {
    const store = await seeded({ [A]: TWO })
    const r = await run(store, [
      [mem("v", view(A))],
      [mem("e", edit)],
      [keepLastTurn],
      [mem("w", create(path, "x"))],
    ])
    expect([r.folded("v"), r.folded("e")]).toEqual([true, false])
    expect([r.get("e"), r.get("k"), r.get("w")]).toEqual([false, false, true])
    expect(await store.read(path)).not.toBe("x")
  })

  it("view 落在保留下来的那一轮：还在眼前，照常算看过", async () => {
    const store = await seeded({ [A]: TWO, "/memories/b.md": TWO })
    const r = await run(store, [
      [mem("o", view("/memories/b.md"))],
      [mem("v", view(A))],
      [keepLastTurn],
      [mem("w", create(A, "x"))],
    ])
    expect([r.folded("o"), r.folded("v")]).toEqual([true, false])
    expect([r.get("k"), r.get("w")]).toEqual([false, false])
  })

  it("与整理同一批发出的重写：写的时候内容还在眼前，不拦", async () => {
    const store = await seeded({ [A]: TWO })
    const r = await run(store, [[mem("v", view(A))], [compactCall, mem("a", create(A, "x"))]])
    expect(r.get("a")).toBe(false)
  })

  it("旧版目录带过全文、新目录只露首行（升级前开始的会话）：旧的那份不再作数", async () => {
    const note = (seq: number, digests: Record<string, string>) => ({
      id: `n${seq}`,
      seq,
      type: "core.system_note",
      payload: {
        text: "",
        kind: "pin",
        meta: { memoryIndex: { digests }, pin: { source: "host", spec: "memory-index", snapshot: true } },
      },
    })
    const old = [note(1, { [A]: "d1" })]
    expect(seenMemoryOf(old, "none").get(A)).toBe("d1")
    expect(seenMemoryOf([...old, note(9, {})], "none").has(A)).toBe(false)
  })
})

describe("自己连续改同一个文件不被拦", () => {
  const chain = [
    create(A, "one\ntwo\n"),
    insert(A, 1, "mid"),
    replace(A, "two", "TWO"),
    insert(A, 3, "end"),
    create(A, "all new\n"),
    del(A),
  ]
  it("分轮", async () => {
    const r = await play(new InMemoryMemoryStore(), [...chain.map((c) => ({ calls: [c] }))])
    expect(errors(r)).toEqual(chain.map(() => false))
  })
  it("同一批", async () => {
    const r = await play(new InMemoryMemoryStore(), [{ calls: chain }])
    expect(errors(r)).toEqual(chain.map(() => false))
  })
  it("rename 之后在新路径上重写、整个文件夹改名之后也一样", async () => {
    const store = new InMemoryMemoryStore()
    const r = await play(store, [
      { calls: [create("/memories/d/a.md", "1"), rename("/memories/d/a.md", "/memories/d/b.md")] },
      { calls: [create("/memories/d/b.md", "2"), rename("/memories/d", "/memories/e")] },
      { calls: [create("/memories/e/b.md", "3")] },
    ])
    expect(errors(r)).toEqual([false, false, false, false, false])
    expect(await store.read("/memories/e/b.md")).toBe("3")
  })
})

describe("同一批里 view + 写", () => {
  it("没看过的文件：写 create 时还没看到 view 的结果，create 被拒；下一轮再写成功", async () => {
    const store = await seeded({ [A]: "old\n" })
    const r = await play(store, [{ calls: [view(A), create(A, "new")] }, { calls: [create(A, "new")] }])
    expect(errors(r)).toEqual([false, true, false])
  })

  it("同一批连发两次被拒的 create：第一次附的内容第二次也没看到，都不生效", async () => {
    const store = await seeded({ [A]: "old\n" })
    const r = await play(store, [{ calls: [create(A, "new"), create(A, "newer")] }])
    expect(errors(r)).toEqual([true, true])
    expect(await store.read(A)).toBe("old\n")
  })
})

describe("删除文件夹", () => {
  const D = "/memories/d"
  const seedDir = () =>
    seeded({ [`${D}/a.md`]: "a\n", [`${D}/b.md`]: "b\n", [`${D}/empty.md`]: "", [`${D}/long.md`]: LONG })
  const paths = [`${D}/a.md`, `${D}/b.md`, `${D}/empty.md`, `${D}/long.md`]

  it("里面每个文件都看过现在这一版：直接删", async () => {
    const store = await seedDir()
    const r = await play(store, [{ calls: paths.map(view) }, { calls: [del(D)] }])
    expect(errors(r)).toEqual([false, false, false, false, false])
    expect(await store.list("/")).toEqual([])
  })

  it("有一个文件变了：一个都没删，列出全部文件；再删一次成功", async () => {
    const store = await seedDir()
    let left: string[] = []
    const r = await play(store, [
      { calls: paths.map(view) },
      { user: () => store.write(`${D}/b.md`, "b changed\n"), calls: [del(D)] },
      {
        user: async () => {
          left = await store.list("/")
        },
        calls: [del(D)],
      },
    ])
    expect(left).toEqual(paths)
    expect(r.results[4]).toEqual({
      isError: true,
      text: [
        `Nothing was deleted: before sending this command you had not seen everything that is now in ${D}. Changed since you last saw them: ${D}/b.md. These are its files now; if they should still go, delete the directory again.`,
        `${D}/a.md (full)\na`,
        `${D}/b.md (full)\nb changed`,
        `${D}/empty.md (empty)`,
        `${D}/long.md (first line)\n首行`,
      ].join("\n\n"),
    })
    expect(r.results[5]?.isError).toBe(false)
    expect(await store.list("/")).toEqual([])
  })

  it("清单里短的给全文、长的给首行，按 token 估算分：中文一字一 token、英文约四字符一 token", async () => {
    const zh = "称".repeat(60)
    const en = "a".repeat(300)
    const store = await seeded({
      [`${D}/en.md`]: `${en}\nend`,
      [`${D}/zh.md`]: `${zh}\n完`,
      [`${D}/zh-long.md`]: `首行\n${"细".repeat(150)}`,
    })
    const text = (await play(store, [{ calls: [del(D)] }])).results[0]?.text
    expect(text).toContain(`${D}/en.md (full)\n${en}\nend`)
    expect(text).toContain(`${D}/zh.md (full)\n${zh}\n完`)
    expect(text).toContain(`${D}/zh-long.md (first line)\n首行\n\n`)
  })

  it("清单里开头有空行的文件：显示时去掉了、行号会差，接着按行号插入仍被拒", async () => {
    const store = await seeded({ [`${D}/blank.md`]: "\n\n- one\n- two\n" })
    const r = await play(store, [{ calls: [del(D)] }, { calls: [insert(`${D}/blank.md`, 1, "- x")] }])
    expect(errors(r)).toEqual([true, true])
  })

  it("点名是哪些文件、为什么：改过的与没看过的分开说，看过没变的不提", async () => {
    const store = await seedDir()
    const r = await play(store, [
      { calls: [view(`${D}/a.md`), view(`${D}/long.md`)] },
      { user: () => store.write(`${D}/long.md`, `${LONG}用户刚加的一条\n`), calls: [del(D)] },
      { calls: [del(`${D}/long.md`)] },
    ])
    // 附过全文就算看过，单独删它不再被拦
    expect(errors(r)).toEqual([false, false, true, false])
    const intro = r.results[2]?.text.split("\n\n")[0]
    expect(intro).toContain(`Changed since you last saw them: ${D}/long.md. `)
    expect(intro).toContain(`had seen the current content of: ${D}/b.md, ${D}/empty.md. `)
    expect(intro).not.toContain(`${D}/a.md`)
    // 变了的附全文，再长也看得到用户加在末尾的
    expect(intro).not.toContain("Too long")
    expect(r.results[2]?.text).toContain(`${D}/long.md (full)\n# 首行\n`)
    expect(r.results[2]?.text).toContain("用户刚加的一条")
  })

  it("变了的文件长到放不下全文：退回首行，说清先打开它", async () => {
    const store = await seedDir()
    const r = await play(store, [
      { calls: paths.map(view) },
      {
        user: () => store.write(`${D}/long.md`, `${LONG}${"long text ".repeat(4000)}用户刚加的一条\n`),
        calls: [del(D)],
      },
    ])
    const text = r.results[4]?.text
    expect(text?.split("\n\n")[0]).toContain(
      `Changed since you last saw them: ${D}/long.md. Too long to show in full here, so view them before deciding: ${D}/long.md. `,
    )
    expect(text).toContain(`${D}/long.md (first line)\n首行`)
    expect(text).not.toContain("用户刚加的一条")
  })

  it("列出之后又有人改了、或多了一个文件：再次被拒", async () => {
    for (const change of [`${D}/long.md`, `${D}/new.md`]) {
      const store = await seedDir()
      const r = await play(store, [
        { calls: [del(D)] },
        { user: () => store.write(change, "changed after listing\n"), calls: [del(D)] },
        { calls: [del(D)] },
      ])
      expect(errors(r)).toEqual([true, true, false])
      const again = "The directory has changed since its files were last listed to you."
      expect(r.results[0]?.text).not.toContain(again)
      expect(r.results[1]?.text).toContain(again)
    }
  })

  it("列出之后想留一个、逐个删其余的：带全文的和空的不再被拦；只露首行的仍要比对", async () => {
    const store = await seedDir()
    const r = await play(store, [
      { calls: [del(D)] },
      { calls: [del(`${D}/a.md`), del(`${D}/empty.md`), create(`${D}/long.md`, "x")] },
    ])
    expect(errors(r)).toEqual([true, false, false, true])
  })

  it("文件太多放不下：末尾计数、指向这个文件夹；再删一次照样放行", async () => {
    const store = new InMemoryMemoryStore()
    for (let i = 0; i < 300; i++)
      await store.write(`${D}/f${String(i).padStart(3, "0")}.md`, "word ".repeat(70))
    const r = await play(store, [{ calls: [del(D)] }, { calls: [del(D)] }])
    expect(r.results[0]?.text).toContain(`${D}/f009.md and 290 more. `)
    expect(r.results[0]?.text).not.toContain("Changed since")
    expect(r.results[0]?.text).toMatch(/…and \d+ more files; view `\/memories\/d` to see them\.$/)
    expect(errors(r)).toEqual([true, false])
    expect(await store.list("/")).toEqual([])
  })

  it("要删的文件全被别人改了：一个没删，不留 delete 记录", async () => {
    const inner = await seeded({ [`${D}/a.md`]: "a\n" })
    const store: MemoryStore = {
      list: (p) => inner.list(p),
      read: (p) => inner.read(p),
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: async (p, e, c) => {
        await inner.write(p, "edited\n")
        return inner.writeIf(p, e, c)
      },
    }
    const r = await play(store, [{ calls: [view(`${D}/a.md`)] }, { calls: [del(D)] }])
    expect(r.results[1]?.text).toContain("0 of 1 files are gone")
    expect(r.events.some((e) => e.type === "core.memory_op" && e.payload.op === "delete")).toBe(false)
  })

  it("删到一半有文件被改：留下它、删掉其余的，如实说；留下的那份算没看过", async () => {
    const inner = await seeded({ [`${D}/a.md`]: "a\n", [`${D}/b.md`]: "b\n", [`${D}/c.md`]: "c\n" })
    const store: MemoryStore = {
      list: (p) => inner.list(p),
      read: (p) => inner.read(p),
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
      writeIf: async (p, e, c) => {
        // 删 a 之前：别人改了 b，顺手删了 c
        if (p === `${D}/a.md` && c === null) {
          await inner.write(`${D}/b.md`, "b edited\n")
          await inner.delete(`${D}/c.md`)
        }
        return inner.writeIf(p, e, c)
      },
    }
    const r = await play(store, [
      { calls: [view(`${D}/a.md`), view(`${D}/b.md`), view(`${D}/c.md`)] },
      { calls: [del(D)] },
      { calls: [create(`${D}/b.md`, "x")] },
    ])
    expect(r.results[3]).toEqual({
      isError: true,
      text: `Error: ${D} was only partly deleted: 2 of 3 files are gone. These were changed by another session in the meantime and were left as they are: ${D}/b.md. View them before deciding whether they should still go.`,
    })
    const ops = r.events.filter((e): e is CoreEventOf<"core.memory_op"> => e.type === "core.memory_op")
    expect(ops[3]?.payload).toEqual({ op: "delete", path: D, bytes: 2 })
    expect(r.results[4]?.isError).toBe(true)
    expect(await inner.read(`${D}/b.md`)).toBe("b edited\n")
  })
})

describe("从日志推", () => {
  it("新开一个 run、同一份日志：之前看过的仍算", async () => {
    const store = await seeded({ [A]: "old\n" })
    const log = new InMemoryEventLog()
    await play(store, [{ calls: [view(A)] }], { log })
    expect(errors(await play(store, [{ calls: [create(A, "new")] }], { log }))).toEqual([false])
  })

  it("没有 writeIf 的存储同样比对，写入退回直接覆盖", async () => {
    const inner = await seeded({ [A]: "old\n", "/memories/d/x.md": "x\n" })
    const store: MemoryStore = {
      list: (p) => inner.list(p),
      read: (p) => inner.read(p),
      write: (p, c) => inner.write(p, c),
      delete: (p) => inner.delete(p),
    }
    const r = await play(store, [
      { calls: [view(A)] },
      { user: () => inner.write(A, "user\n"), calls: [create(A, "new"), del("/memories/d")] },
      { calls: [create(A, "new"), del("/memories/d")] },
    ])
    expect(errors(r)).toEqual([false, true, true, false, false])
    expect(await inner.list("/")).toEqual([A])
  })

  it("读日志抛错：工具失败，什么都不写", async () => {
    const store = await seeded({ [A]: "old\n" })
    const log = new InMemoryEventLog()
    const read = log.read.bind(log)
    const r = await play(
      store,
      [
        {
          user: async () => {
            let calls = 0
            log.read = (id, opts) => {
              // 只让工具那一次读失败
              if (calls++ === 0) throw new Error("log down")
              return read(id, opts)
            }
          },
          calls: [create(A, "new")],
        },
      ],
      { log },
    )
    expect(errors(r)).toEqual([true])
    expect(await store.read(A)).toBe("old\n")
  })
})

describe("seenMemoryOf / 摘要（纯函数）", () => {
  const row = (seq: number, type: string, payload: unknown, extra: object = {}) => ({
    seq,
    type,
    payload,
    ...extra,
  })
  const op = (seq: number, payload: unknown) => row(seq, "core.memory_op", payload)

  it("老日志没有摘要、形状不对的行：当没看过，不抛错", () => {
    const seen = seenMemoryOf(
      [
        null,
        "junk",
        { type: "core.memory_op" },
        op(1, null),
        op(2, { op: "view", path: A, bytes: 3 }),
        op(3, { op: "create", path: A, digest: 7 }),
        op(4, { op: "rename", path: A }),
        row(5, "core.system_note", {
          kind: "pin",
          text: "t",
          meta: {
            memoryIndex: { digests: { [A]: 1 } },
            pin: { source: "host", spec: "memory-index", snapshot: true },
          },
        }),
        row(6, "core.system_note", { kind: "pin", text: "t", meta: null }),
        row(7, "core.system_note", null),
      ],
      "c1",
    )
    expect([...seen]).toEqual([])
  })

  it("别的快照、模型自己钉的 pin 带了同名 meta 也不认", () => {
    const note = (seq: number, pin: object) =>
      row(seq, "core.system_note", {
        kind: "pin",
        text: "t",
        meta: { memoryIndex: { digests: { [A]: "d" } }, pin },
      })
    expect(
      seenMemoryOf(
        [
          note(1, { source: "host", spec: "other", snapshot: true }),
          note(2, { source: "host", spec: "memory-index" }),
          note(3, { source: "model" }),
        ],
        "c1",
      ).size,
    ).toBe(0)
  })

  it("目录快照也只认这次调用之前的", () => {
    const events = [
      row(1, "core.tool_call", { toolCallId: "c1" }),
      row(2, "core.system_note", {
        kind: "pin",
        text: "t",
        meta: {
          memoryIndex: { digests: { [A]: "d" } },
          pin: { source: "host", spec: "memory-index", snapshot: true },
        },
      }),
    ]
    expect(seenMemoryOf(events, "c1").size).toBe(0)
    expect(seenMemoryOf(events, "later").get(A)).toBe("d")
  })

  it("同 id 的调用取最后一条；找不到这次调用时不设限；按 seq 排、不看传入顺序", () => {
    const events = [
      op(4, { op: "view", path: A, digest: "d2" }),
      row(1, "core.tool_call", { toolCallId: "c1" }),
      op(2, { op: "view", path: A, digest: "d1" }),
      row(3, "core.tool_call", { toolCallId: "c1" }),
    ]
    expect(seenMemoryOf(events, "c1").get(A)).toBe("d1")
    expect(seenMemoryOf(events, "unknown").get(A)).toBe("d2")
  })

  it("rename 覆盖掉目标路径上的旧记录；delete 连同下面的一起忘掉", () => {
    const base = [
      op(1, { op: "view", path: "/memories/b/x.md", digest: "old" }),
      op(2, { op: "view", path: "/memories/a/y.md", digest: "y" }),
      op(3, { op: "rename", path: "/memories/a", toPath: "/memories/b" }),
    ]
    expect([...seenMemoryOf(base, "c")]).toEqual([["/memories/b/y.md", "y"]])
    expect(seenMemoryOf([...base, op(4, { op: "delete", path: "/memories/b" })], "c").size).toBe(0)
  })

  it("内容摘要按原文算（开头空行、末尾换行都算变化）；文件夹摘要与列出顺序、文件夹自己叫什么无关", async () => {
    const d = await contentDigest("a\n")
    expect(d).toMatch(/^[0-9a-f]{16}$/)
    expect(await contentDigest("a\n")).toBe(d)
    expect(await contentDigest("\na\n")).not.toBe(d)
    expect(await contentDigest("a")).not.toBe(d)
    const files = (dir: string) => [
      { path: `${dir}/a`, digest: "1" },
      { path: `${dir}/b`, digest: "2" },
    ]
    const x = await directoryDigest(files("/memories/x"), "/memories/x")
    expect(await directoryDigest(files("/memories/x").reverse(), "/memories/x")).toBe(x)
    expect(await directoryDigest(files("/memories/y"), "/memories/y")).toBe(x)
    expect(await directoryDigest(files("/memories/x").slice(1), "/memories/x")).not.toBe(x)
  })
})
