/**
 * lazy-tools 按组折叠（AdRate 建议 20，方案 docs/implementation-plans/2026-11-30-懒加载工具按组折叠.md）的机制用例。
 *
 * 第一组用例是"没有折叠组时逐字不变"的快照：字面值取自改动前的实现（brain 0.11.0），不引用模块里的常量——
 * 引用常量的话，常量被改了用例照样绿。
 */
import {
  type CoreEvent,
  type Event,
  InMemoryBlobStore,
  InMemoryEventLog,
  type LoopConfig,
  type Principal,
  type RunResult,
  resolveSocketContributions,
  runLoop,
  type Socket,
  type Tool,
  type ToolResult,
  type ToolResultEvent,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { approval } from "../approval/index.js"
import { spill } from "../spill/index.js"
import {
  expandedLazyGroups,
  LAZY_GROUP_RE,
  type LazyToolsOptions,
  lazyMenuOf,
  lazyTools,
  revealedLazyTools,
} from "./lazy-tools.js"
import { LAZY_TOOL_RULES, renderLazyToolMenu, TOOL_FIND_TOOL_NAME } from "./rules.js"

const MODEL = { provider: "scripted", id: "scripted" }
const SESSION = "s1"

function deterministic() {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `id${++n}` }
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<{ events: Event[]; result: RunResult }> {
  const events: Event[] = []
  while (true) {
    const step = await gen.next()
    if (step.done) return { events, result: step.value }
    events.push(step.value)
  }
}

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

const textOf = (content: ToolResult["content"]) =>
  content
    .filter((p) => p.type === "text")
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n\n")
const resultOf = (events: readonly CoreEvent[], toolCallId: string) =>
  events.find(
    (e): e is ToolResultEvent => e.type === "core.tool_result" && e.payload.toolCallId === toolCallId,
  ) as ToolResultEvent
const names = (tools: readonly { name: string }[] | undefined) => (tools ?? []).map((t) => t.name)

function tool(name: string, extra: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `Tool ${name}.\nSecond line with details.`,
    inputSchema: { type: "object", properties: { x: { type: "string" } } },
    execute: (input) => `${name}:${JSON.stringify(input)}`,
    ...extra,
  }
}

const GROUPS = {
  ads: "Manual ads and Smart+ campaigns.",
  gmv_max: "GMV Max   campaigns\n for e-commerce.",
  solo: "One-off tool.",
}
const groupOf = (t: Tool) =>
  t.name.startsWith("ads_")
    ? "ads"
    : t.name.startsWith("gmv_")
      ? "gmv_max"
      : t.name.startsWith("solo_")
        ? "solo"
        : undefined

/** 一件常驻 + 一件不分组的 lazy + ads 两件 + gmv_max 两件 + solo 一件 */
const worldTools = () => [
  tool("greet"),
  tool("report_get", { lazy: true }),
  tool("ads_list", { lazy: true }),
  tool("ads_disable", { lazy: true }),
  tool("gmv_get", { lazy: true }),
  tool("gmv_set", { lazy: true }),
  tool("solo_x", { lazy: true }),
]

const grouped = (extra: Partial<LazyToolsOptions> = {}) =>
  lazyTools({ groups: GROUPS, groupOf, collapsed: ["gmv_max", "solo"], warn: () => {}, ...extra })

async function contributions(tools: readonly Tool[], sockets: Socket[], principal?: Principal) {
  return resolveSocketContributions({
    log: new InMemoryEventLog(),
    model: MODEL,
    tools,
    sockets,
    ...(principal ? { principal } : {}),
  })
}

async function findOf(tools: readonly Tool[], socket: Socket): Promise<Tool> {
  const r = await contributions(tools, [socket])
  return r.tools.find((t) => t.name === TOOL_FIND_TOOL_NAME) as Tool
}

/** 直接跑 tool_find：先 validate 再 execute（与循环同一顺序） */
async function find(t: Tool, raw: unknown): Promise<{ text: string; isError: boolean; parts: string[] }> {
  const input = (t.validate as (raw: unknown) => unknown)(raw)
  const out = (await t.execute?.(input as never, {} as never)) as ToolResult
  return { text: textOf(out.content), isError: out.isError === true, parts: out.content.map((p) => p.type) }
}

// ---- 改动前（brain 0.11.0）的字面快照 ----
const OLD_RULES = `## Tools available on request
The tools listed below are bound to this session but not loaded yet: only a name and a one-line summary are shown, and they cannot be called until loaded.
- Before starting work that needs one of them, call \`tool_find({ names: [...] })\` with every listed tool the task will need, in one call where possible. Each loaded tool then appears in your tool list from the next turn on, with its full input schema.
- Load only what the task needs. A tool loaded earlier in this conversation stays loaded; do not load it again.
- Do not guess a listed tool's parameters from its summary; load it first.`
const OLD_DESCRIPTION =
  'Load tools from the on-request list so you can call them. `names` are tool names exactly as listed under "Tools available on request". The result gives each tool\'s full description and input schema, and the tools appear in your tool list from your next turn on. Ask for every listed tool the task will need in one call.'
const OLD_SCHEMA = {
  type: "object",
  properties: {
    names: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description: 'Tool names to load, exactly as listed under "Tools available on request".',
    },
  },
  required: ["names"],
  additionalProperties: false,
}
const OLD_PROMPT = `host\n\n${OLD_RULES}\n\nAvailable on request:\n- ads_disable: Tool ads_disable.\n- ads_list: Tool ads_list.`

describe("没有折叠组时与改动前逐字相同", () => {
  const plainTools = () => [
    tool("greet"),
    tool("ads_list", { lazy: true }),
    tool("ads_disable", { lazy: true }),
  ]
  const variants: [string, () => Socket][] = [
    ["不配 groups", () => lazyTools({ warn: () => {} })],
    ["配了 groups 但 collapsed: []", () => grouped({ collapsed: [] })],
    ["折叠的组本 run 一件工具都没有", () => grouped({ collapsed: ["gmv_max"] })],
    ["collapsed 函数返回空数组", () => grouped({ collapsed: async () => [] })],
  ]

  it("LAZY_TOOL_RULES 一字不改", () => {
    expect(LAZY_TOOL_RULES).toBe(OLD_RULES)
  })

  for (const [label, make] of variants) {
    it(`${label}：系统提示、tool_find 的说明 / schema / 报错 / 结果文案、工具表（configHash 的输入）都不变`, async () => {
      const r = await resolveSocketContributions({
        log: new InMemoryEventLog(),
        model: MODEL,
        tools: plainTools(),
        sockets: [make()],
        systemPrompt: "host",
      })
      // configHash = sha256(model + 排序后的工具名 + systemPrompt)：两者逐字相同即 configHash 相同
      expect(r.systemPrompt).toBe(OLD_PROMPT)
      expect(names(r.tools)).toEqual(["greet", "ads_list", "ads_disable", TOOL_FIND_TOOL_NAME])
      const t = r.tools.find((x) => x.name === TOOL_FIND_TOOL_NAME) as Tool
      expect(t.description).toBe(OLD_DESCRIPTION)
      expect(t.inputSchema).toEqual(OLD_SCHEMA)
      const validate = t.validate as (raw: unknown) => unknown
      expect(() => validate(null)).toThrow(/^tool_find expects \{ names: string\[\] \}$/)
      // 此时 groups 不在 schema 里，入参按现口径报错
      expect(() => validate({ groups: ["ads"] })).toThrow(/^tool_find expects \{ names: string\[\] \}$/)
      expect(() => validate({ names: null })).toThrow(/^tool_find expects \{ names: string\[\] \}$/)
      expect(() => validate({ names: [] })).toThrow(/^`names` must list at least one tool$/)
      expect(() => validate({ names: ["a", 1] })).toThrow(/^`names` must be non-empty strings$/)
      expect(() => validate({ names: Array.from({ length: 21 }, (_, i) => `t${i}`) })).toThrow(
        /^`names` lists 21 tools; load at most 20 per call$/,
      )
      const hit = await find(t, { names: ["ads_list", "nope"] })
      expect(hit.isError).toBe(false)
      expect(hit.parts).toEqual(["text", "tool_reference", "text"])
      expect(hit.text).toBe(
        "Loaded 1 tool (ads_list); callable from your next turn on.\n\nNot on the on-request list: nope. Check the spelling against the list; if a name is already in your tool list, call it directly.",
      )
      const miss = await find(t, { names: ["ads"] })
      expect(miss.isError).toBe(true)
      expect(miss.text).toBe(
        "Nothing loaded.\n\nNot on the on-request list: ads. Check the spelling against the list; if a name is already in your tool list, call it directly.",
      )
      // 上界与不用组时相同
      const base = await findOf(plainTools(), lazyTools({ warn: () => {} }))
      expect(t.resultPolicy).toEqual(base.resultPolicy)
    })
  }
})

describe("折叠组的菜单", () => {
  const PROMPT_TAIL =
    'Collapsed groups (each line stands for many tools; call tool_find({ groups: ["<group>"] }) to list a group\'s tools, then load the ones you need by name):\n- gmv_max (2 tools): GMV Max campaigns for e-commerce.\n- solo (1 tool): One-off tool.'

  it("折叠组每组一行（件数、规整过的摘要、按组名排序），排在逐行菜单之后；未折叠组与不分组的照常逐行、不带组标记", async () => {
    const r = await contributions(worldTools(), [grouped()])
    expect(r.systemPrompt).toBe(
      `${LAZY_TOOL_RULES}\n\nAvailable on request:\n- ads_disable: Tool ads_disable.\n- ads_list: Tool ads_list.\n- report_get: Tool report_get.\n${PROMPT_TAIL}`,
    )
    // 绑定表不变：折叠组的工具照样绑定（tools_bound / configHash 的工具名与不分组时相同）
    expect(names(r.tools)).toEqual([...names(worldTools()), TOOL_FIND_TOOL_NAME])
  })

  it("所有菜单工具都在折叠组里：省掉 Available on request 一节", async () => {
    const r = await contributions(
      [tool("greet"), tool("gmv_get", { lazy: true }), tool("solo_x", { lazy: true })],
      [grouped()],
    )
    expect(r.systemPrompt).toBe(
      `${LAZY_TOOL_RULES}\n\n${PROMPT_TAIL.replace("gmv_max (2 tools)", "gmv_max (1 tool)")}`,
    )
  })

  it("宿主自定义 rules 字符串：折叠组一节照样跟着菜单走", async () => {
    const r = await contributions(worldTools(), [grouped({ rules: "RULES" })])
    expect(r.systemPrompt?.startsWith("RULES\n\nAvailable on request:\n")).toBe(true)
    expect(r.systemPrompt?.endsWith(PROMPT_TAIL)).toBe(true)
  })

  it("renderLazyToolMenu(entries, groups) 与模块贡献的菜单逐字一致（rules: false 的宿主自己排菜单用）", async () => {
    const menu = lazyMenuOf(worldTools(), undefined, {
      groups: { ...GROUPS, gmv_max: "GMV Max campaigns for e-commerce." },
      groupOf,
      collapsed: new Set(["gmv_max", "solo"]),
    })
    const r = await contributions(worldTools(), [grouped()])
    expect(`${LAZY_TOOL_RULES}\n\n${renderLazyToolMenu(menu.entries, menu.groups)}`).toBe(r.systemPrompt)
    // byName 仍是全部菜单工具；groups 含未折叠的 ads
    expect([...menu.byName.keys()].sort()).toEqual(
      ["ads_disable", "ads_list", "gmv_get", "gmv_set", "report_get", "solo_x"].sort(),
    )
    expect(menu.groups.map((g) => [g.name, g.collapsed, g.entries.length])).toEqual([
      ["ads", false, 2],
      ["gmv_max", true, 2],
      ["solo", true, 1],
    ])
    // 不传分组参数：groups 为空数组，其余与现在相同
    expect(lazyMenuOf(worldTools()).groups).toEqual([])
    // rules: false：系统提示不碰，tool_find 仍按分组形态
    const off = await contributions(worldTools(), [grouped({ rules: false })])
    expect(off.systemPrompt).toBeUndefined()
    const t = off.tools.find((x) => x.name === TOOL_FIND_TOOL_NAME) as Tool
    expect(Object.keys((t.inputSchema as { properties: object }).properties)).toEqual(["names", "groups"])
  })

  it("MCP 形态的 Socket 排在前面：它贡献的 lazy 工具按 groupOf 分组折叠", async () => {
    const mcpLike: Socket = {
      name: "mcp:tiktok",
      tools: async () => [
        tool("gmv_campaign_get", { lazy: true }),
        tool("gmv_report", { lazy: true }),
        tool("tt_meta"),
      ],
    }
    const r = await contributions([tool("greet")], [mcpLike, grouped()])
    expect(r.systemPrompt).toBe(
      `${LAZY_TOOL_RULES}\n\nCollapsed groups (each line stands for many tools; call tool_find({ groups: ["<group>"] }) to list a group's tools, then load the ones you need by name):\n- gmv_max (2 tools): GMV Max campaigns for e-commerce.`,
    )
  })
})

describe("分组形态的 tool_find", () => {
  it("说明多一句、schema 收 names / groups 两个可选数组、不 required", async () => {
    const t = await findOf(worldTools(), grouped())
    expect(t.description).toBe(
      `${OLD_DESCRIPTION} Pass \`groups\` to list the tools in a collapsed group (names and summaries only); then load the ones you need with \`names\`.`,
    )
    expect(t.inputSchema).toEqual({
      type: "object",
      properties: {
        names: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description:
            'Tool names to load, exactly as listed under "Tools available on request" or in a group listing.',
        },
        groups: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: 'Collapsed groups to list, exactly as named under "Collapsed groups".',
        },
      },
      additionalProperties: false,
    })
    expect(t.resultTrust).toBe("system")
    expect(t.risk).toBe("low")
  })

  it("展开结果：标题行 + 逐行菜单（名字与摘要，不带 schema）", async () => {
    const t = await findOf(worldTools(), grouped())
    const r = await find(t, { groups: ["gmv_max"] })
    expect(r.isError).toBe(false)
    expect(r.parts).toEqual(["text"])
    expect(r.text).toBe(
      "Group gmv_max (2 tools). Load the ones you need with tool_find({ names: [...] }):\n- gmv_get: Tool gmv_get.\n- gmv_set: Tool gmv_set.",
    )
    // 未折叠的组也能列（展开不设门槛）；一件的组写 1 tool
    expect((await find(t, { groups: ["ads", "solo"] })).text).toBe(
      "Group ads (2 tools). Load the ones you need with tool_find({ names: [...] }):\n- ads_disable: Tool ads_disable.\n- ads_list: Tool ads_list.\n\nGroup solo (1 tool). Load the ones you need with tool_find({ names: [...] }):\n- solo_x: Tool solo_x.",
    )
  })

  it("isError 真值表：= 一件都没加载 && 一组清单都没出", async () => {
    const t = await findOf(worldTools(), grouped())
    // 只给 names：与现在同（折叠组里的工具不展开也能直接加载）
    const onlyNames = await find(t, { names: ["gmv_get"] })
    expect(onlyNames).toMatchObject({ isError: false, parts: ["text", "tool_reference"] })
    expect(onlyNames.text).toBe("Loaded 1 tool (gmv_get); callable from your next turn on.")
    // 只给 groups：不写 Nothing loaded
    const onlyGroups = await find(t, { groups: ["gmv_max"] })
    expect(onlyGroups.isError).toBe(false)
    expect(onlyGroups.text).not.toContain("Nothing loaded")
    // 名字全错、组有效：不是 error
    const badNames = await find(t, { names: ["nope"], groups: ["gmv_max"] })
    expect(badNames.isError).toBe(false)
    expect(badNames.text.startsWith("Nothing loaded.\n\nNot on the on-request list: nope.")).toBe(true)
    expect(badNames.text).toContain("Group gmv_max (2 tools).")
    // 名字有效、组全错：不是 error
    const badGroups = await find(t, { names: ["ads_list"], groups: ["zzz"] })
    expect(badGroups.isError).toBe(false)
    expect(badGroups.text).toBe(
      "Loaded 1 tool (ads_list); callable from your next turn on.\n\nNot a group: zzz. Groups: ads, gmv_max, solo.",
    )
    // 两者都错：error
    const both = await find(t, { names: ["nope"], groups: ["zzz"] })
    expect(both.isError).toBe(true)
    expect(both.text).toBe(
      "Nothing loaded.\n\nNot on the on-request list: nope. Check the spelling against the list; if a name is already in your tool list, call it directly.\n\nNot a group: zzz. Groups: ads, gmv_max, solo.",
    )
  })

  it("纠错句：组名放进 names、工具名放进 groups、都不是", async () => {
    const t = await findOf(worldTools(), grouped())
    const groupInNames = await find(t, { names: ["gmv_max"] })
    expect(groupInNames.isError).toBe(true)
    expect(groupInNames.text).toBe(
      "Nothing loaded.\n\ngmv_max is a group, not a tool; pass it in `groups` to list its tools.",
    )
    const toolInGroups = await find(t, { groups: ["gmv_get"] })
    expect(toolInGroups.isError).toBe(true)
    expect(toolInGroups.text).toBe("gmv_get is a tool, not a group; pass it in `names` to load it.")
    const neither = await find(t, { groups: ["foo", "bar"] })
    expect(neither.text).toBe("Not a group: foo, bar. Groups: ads, gmv_max, solo.")
    // 已声明、本 run 却没有工具的组当它不存在
    const t2 = await findOf(
      [tool("gmv_get", { lazy: true }), tool("report_get", { lazy: true })],
      grouped({ collapsed: ["gmv_max"] }),
    )
    expect((await find(t2, { groups: ["ads"] })).text).toBe("Not a group: ads. Groups: gmv_max.")
  })

  it("groups 里放了带大写的工具名（MCP 改写后的名字允许大写）：不整批拒，同一调用里有效的 names 照常加载，并给纠错句", async () => {
    const t = await findOf([...worldTools(), tool("GmvReport", { lazy: true })], grouped())
    const r = await find(t, { names: ["gmv_get"], groups: ["GmvReport", "Nope Group"] })
    expect(r.isError).toBe(false)
    expect(r.text).toBe(
      "Loaded 1 tool (gmv_get); callable from your next turn on.\n\nGmvReport is a tool, not a group; pass it in `names` to load it.\n\nNot a group: Nope Group. Groups: ads, gmv_max, solo.",
    )
  })

  it("groups 入参：格式、数量上限（已声明的组数）、null 当没给、两者至少给一个", async () => {
    const t = await findOf(worldTools(), grouped())
    const validate = t.validate as (raw: unknown) => unknown
    expect(() => validate({ groups: ["x".repeat(65)] })).toThrow("at most 64 characters")
    // 不套组名正则：是不是组由 execute 判（见下一条用例）
    expect(validate({ groups: ["Bad Name"] })).toEqual({ names: [], groups: ["Bad Name"] })
    expect(() => validate({ groups: ["a", "b", "c", "d"] })).toThrow(
      "`groups` lists 4 groups; there are only 3",
    )
    // 去重后再数
    expect(validate({ groups: ["ads", " ads", "solo", "gmv_max", "solo"] })).toEqual({
      names: [],
      groups: ["ads", "solo", "gmv_max"],
    })
    expect(validate({ names: null, groups: ["gmv_max"] })).toEqual({ names: [], groups: ["gmv_max"] })
    expect(validate({ names: ["a"], groups: null })).toEqual({ names: ["a"], groups: [] })
    for (const raw of [{}, { names: null, groups: null }, { names: [], groups: [] }, null, []]) {
      expect(() => validate(raw)).toThrow("with at least one of them")
    }
    expect(() => validate({ groups: "gmv_max" })).toThrow("with at least one of them")
    expect(() => validate({ groups: ["ads", 1] })).toThrow("`groups` must be non-empty strings")
    expect(() => validate({ names: [" "], groups: ["ads"] })).toThrow("`names` must be non-empty strings")
    expect(() => validate({ names: Array.from({ length: 21 }, (_, i) => `t${i}`) })).toThrow(
      "load at most 20 per call",
    )
    expect(LAZY_GROUP_RE.test("x".repeat(64))).toBe(true)
    expect(LAZY_GROUP_RE.test("x".repeat(65))).toBe(false)
    expect(LAZY_GROUP_RE.test("_ads")).toBe(false)
  })

  it("上界也覆盖未折叠的大组被列出（展开不设门槛），且对比字符更重的 tokenizer（中文一字 1.5 token）留有余量", async () => {
    const zh = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) =>
        tool(`${prefix}_${String(i).padStart(3, "0")}`, {
          lazy: true,
          description: `${"投放计划说明".repeat(20)} ${i}`,
        }),
      )
    // ads 组 300 件不折叠，gmv_max 只 1 件折叠：上界只算折叠组的话装不下 ads 的清单
    const tools = [...zh("ads", 300), tool("gmv_get", { lazy: true })]
    const t = await findOf(tools, grouped())
    const max = t.resultPolicy?.maxTokens as number
    const heavy = (text: string) =>
      Math.ceil([...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 127 ? 1.5 : 0.25), 0))
    const r = await find(t, {
      names: ["gmv_max", "ads", "solo", ...Array.from({ length: 17 }, (_, i) => `n${i}`)],
      groups: ["ads", "gmv_max", "zzz"],
    })
    expect(r.text).toContain("- ads_299: ")
    expect(heavy(r.text)).toBeLessThanOrEqual(max)
  })

  it("resultPolicy.maxTokens 覆盖全部组清单 + 纠错句（按字符计）；装 spill 且按字符估算时展开结果不外溢", async () => {
    // 一组 300 件、中文摘要：core 粗估一字一 token，精确 tokenizer 也可能更多
    const big = Array.from({ length: 300 }, (_, i) =>
      tool(`gmv_${String(i).padStart(3, "0")}`, {
        lazy: true,
        description: `${"广告系列说明".repeat(20)} ${i}`,
      }),
    )
    const tools = [tool("greet"), tool("ads_list", { lazy: true }), ...big]
    const t = await findOf(tools, grouped())
    const max = t.resultPolicy?.maxTokens as number
    const worst = await find(t, {
      names: ["gmv_max", "ads", "solo", ...Array.from({ length: 17 }, (_, i) => `n${i}`)],
      groups: ["gmv_max", "ads", "zzz"],
    })
    expect(worst.text.length).toBeLessThanOrEqual(max)

    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", TOOL_FIND_TOOL_NAME, { groups: ["gmv_max", "ads"] })] },
      { drafts: [say("done")] },
    ])
    await drain(
      runLoop({
        sessionId: SESSION,
        log,
        blobs: new InMemoryBlobStore(),
        lowering,
        model: MODEL,
        tools,
        sockets: [grouped(), spill({ maxResultTokens: 500, estimate: (text) => text.length })],
        input: "开始",
        ...deterministic(),
      }),
    )
    const r = resultOf(await all(log), "c1")
    expect(r.payload.spilled).toBeUndefined()
    expect(r.trust).toBe("system")
    expect(textOf(r.payload.content)).toContain("- gmv_299: ")
  })
})

describe("分组与 runLoop 集成", () => {
  it("过滤路径：折叠组里的工具不展开也能按名加载、加载后进请求；没加载就调用，拦截文案与现在相同", async () => {
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c0", "gmv_set", { x: "0" })] },
      { drafts: [callTool("c1", TOOL_FIND_TOOL_NAME, { names: ["gmv_get"] })] },
      { drafts: [callTool("c2", "gmv_get", { x: "1" })] },
      { drafts: [say("done")] },
    ])
    const { result } = await drain(
      runLoop({
        sessionId: SESSION,
        log,
        lowering,
        model: MODEL,
        tools: worldTools(),
        sockets: [grouped()],
        input: "开始",
        ...deterministic(),
      }),
    )
    expect(result.status).toBe("done")
    expect(names(lowering.requests[0]?.tools)).toEqual(["greet", TOOL_FIND_TOOL_NAME])
    expect(names(lowering.requests[2]?.tools)).toEqual(["greet", "gmv_get", TOOL_FIND_TOOL_NAME])
    const events = await all(log)
    expect(textOf(resultOf(events, "c0").payload.content)).toBe(
      'Tool call blocked: Tool "gmv_set" is on the on-request list but not loaded yet. Call tool_find({ names: ["gmv_set"] }) first; it becomes callable from your next turn.',
    )
    expect(textOf(resultOf(events, "c2").payload.content)).toBe('gmv_get:{"x":"1"}')
    // 展开不改系统提示
    expect(new Set(lowering.requests.map((r) => r.systemPrompt)).size).toBe(1)
  })

  it("原生路径：全部菜单工具（含折叠组的）标 deferLoading，与不分组同口径", async () => {
    const lowering = new ScriptedLowering(
      [{ drafts: [callTool("c1", TOOL_FIND_TOOL_NAME, { names: ["gmv_get"] })] }, { drafts: [say("done")] }],
      { capabilities: { deferredTools: true } },
    )
    await drain(
      runLoop({
        sessionId: SESSION,
        log: new InMemoryEventLog(),
        lowering,
        model: MODEL,
        tools: worldTools(),
        sockets: [grouped()],
        input: "开始",
        ...deterministic(),
      }),
    )
    for (const req of lowering.requests) {
      const deferred = (req.tools ?? []).filter((t) => t.deferLoading === true).map((t) => t.name)
      expect(deferred.sort()).toEqual([
        "ads_disable",
        "ads_list",
        "gmv_get",
        "gmv_set",
        "report_get",
        "solo_x",
      ])
    }
  })

  it("collapsed 按 setup.principal 决定：两个用户的 run 菜单不同；collapsed 可异步", async () => {
    const byUser: Record<string, string[]> = { u1: ["gmv_max"], u2: [] }
    const socket = grouped({
      collapsed: async (setup) => {
        await Promise.resolve()
        return byUser[setup.principal?.id ?? ""] ?? []
      },
    })
    const p1 = (await contributions(worldTools(), [socket], { id: "u1" })).systemPrompt ?? ""
    const p2 = (await contributions(worldTools(), [socket], { id: "u2" })).systemPrompt ?? ""
    expect(p1).toContain("- gmv_max (2 tools):")
    expect(p1).not.toContain("- gmv_get:")
    expect(p2).not.toContain("Collapsed groups")
    expect(p2).toContain("- gmv_get: Tool gmv_get.")
  })

  it("expandedLazyGroups：被 compact 一类的折叠摘出视图后，从完整时间线照样推出；下一个 run 仍在，菜单不变", async () => {
    const log = new InMemoryEventLog()
    /** 排在前面、把 tool_find 那轮从视图里摘掉——模拟 compact 折叠 */
    const fold: Socket = {
      name: "fold",
      beforeModel: (ctx) => ({
        events: ctx.events.filter(
          (e) =>
            (e.type !== "core.tool_call" && e.type !== "core.tool_result") ||
            (e.payload as { name: string }).name !== TOOL_FIND_TOOL_NAME,
        ),
      }),
    }
    const first = new ScriptedLowering([
      { drafts: [callTool("c1", TOOL_FIND_TOOL_NAME, { groups: ["gmv_max"] })] },
      { drafts: [say("ok")] },
    ])
    const base = { sessionId: SESSION, log, model: MODEL, tools: worldTools() }
    await drain(
      runLoop({ ...base, lowering: first, sockets: [fold, grouped()], input: "一", ...deterministic() }),
    )
    const groupNames = new Set(Object.keys(GROUPS))
    expect([...expandedLazyGroups(await all(log), groupNames)]).toEqual(["gmv_max"])

    const second = new ScriptedLowering([{ drafts: [say("ok")] }])
    const ids = deterministic()
    await drain(
      runLoop({
        ...base,
        lowering: second,
        sockets: [fold, grouped()],
        input: "二",
        now: ids.now,
        newId: (at) => `r2-${ids.newId()}-${at}`,
      }),
    )
    expect([...expandedLazyGroups(await all(log), groupNames)]).toEqual(["gmv_max"])
    // 折叠集合只看本 run 的 setup：展开过也照样折叠
    expect(second.requests[0]?.systemPrompt).toBe(first.requests[0]?.systemPrompt)
  })

  it("暂停后改变折叠集合再续跑：放行，新菜单从这个 run 起生效", async () => {
    const log = new InMemoryEventLog()
    const deploy = tool("deploy", { risk: "high" })
    const first = new ScriptedLowering([{ drafts: [callTool("c1", "deploy", { x: "prod" })] }])
    const base = { sessionId: SESSION, log, model: MODEL, tools: [...worldTools(), deploy] }
    const ids = deterministic()
    const paused = await drain(
      runLoop({
        ...base,
        lowering: first,
        sockets: [grouped({ collapsed: ["gmv_max"] }), approval()],
        input: "上线",
        ...ids,
      }),
    )
    if (paused.result.status !== "paused") throw new Error("unreachable")
    expect(first.requests[0]?.systemPrompt).toContain("Collapsed groups")

    const second = new ScriptedLowering([{ drafts: [say("done")] }])
    const resumed = await drain(
      runLoop({
        ...base,
        lowering: second,
        sockets: [grouped({ collapsed: [] }), approval()],
        resume: paused.result.state,
        decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
        ...ids,
      }),
    )
    expect(resumed.result.status).toBe("done")
    expect(second.requests[0]?.systemPrompt).not.toContain("Collapsed groups")
    expect(second.requests[0]?.systemPrompt).toContain("- gmv_get: Tool gmv_get.")
  })

  it("tool_find 本身是 pending 调用、续跑时在有 / 无折叠组两种形态之间切换：按 pendingTools 漂移拒绝；形态不变则放行", async () => {
    /** 把 tool_find 转去问人，让它成为 pending 调用 */
    const gate: Socket = {
      name: "gate",
      beforeTool: (_ctx, call) =>
        call.payload.name === TOOL_FIND_TOOL_NAME
          ? { defer: { policyId: "gate", summary: "find" } }
          : undefined,
    }
    const pauseOnce = async (log: InMemoryEventLog, ids: ReturnType<typeof deterministic>) => {
      const r = await drain(
        runLoop({
          sessionId: SESSION,
          log,
          model: MODEL,
          tools: worldTools(),
          lowering: new ScriptedLowering([
            { drafts: [callTool("c1", TOOL_FIND_TOOL_NAME, { names: ["gmv_get"] })] },
          ]),
          sockets: [grouped({ collapsed: ["gmv_max"] }), gate],
          input: "找",
          ...ids,
        }),
      )
      if (r.result.status !== "paused") throw new Error("unreachable")
      return r.result.state
    }
    const resume = (
      log: InMemoryEventLog,
      ids: ReturnType<typeof deterministic>,
      state: unknown,
      socket: Socket,
    ) =>
      drain(
        runLoop({
          sessionId: SESSION,
          log,
          model: MODEL,
          tools: worldTools(),
          lowering: new ScriptedLowering([{ drafts: [say("done")] }]),
          sockets: [socket, gate],
          resume: state as LoopConfig["resume"] & object,
          decisions: [{ toolCallId: "c1", approved: true, by: "boss" }],
          ...ids,
        }),
      )

    const log1 = new InMemoryEventLog()
    const ids1 = deterministic()
    const state1 = await pauseOnce(log1, ids1)
    const before = (await all(log1)).length
    await expect(resume(log1, ids1, state1, grouped({ collapsed: [] }))).rejects.toThrow(
      /pending tool tool_find differs/,
    )
    expect((await all(log1)).length).toBe(before)

    const log2 = new InMemoryEventLog()
    const ids2 = deterministic()
    const state2 = await pauseOnce(log2, ids2)
    const ok = await resume(log2, ids2, state2, grouped({ collapsed: ["gmv_max", "solo"] }))
    expect(ok.result.status).toBe("done")
    expect(resultOf(await all(log2), "c1").payload.isError).toBe(false)
  })
})

describe("expandedLazyGroups / revealedLazyTools（共用配对口径）", () => {
  const ev = (type: string, payload: unknown, seq: number): Event =>
    ({
      id: `e${seq}`,
      seq,
      at: seq,
      sessionId: SESSION,
      type,
      schemaVersion: 1,
      actor: "model",
      payload,
    }) as Event
  const call = (id: string, args: unknown, seq: number, name = TOOL_FIND_TOOL_NAME) =>
    ev("core.tool_call", { toolCallId: id, name, args }, seq)
  const done = (id: string, isError: boolean, seq: number, name = TOOL_FIND_TOOL_NAME) =>
    ev("core.tool_result", { toolCallId: id, name, content: [], isError }, seq)

  it("成功的算、isError 的不算、与 groupNames 取交集、坏形状跳过、null 当没给", () => {
    const groupNames = new Set(["ads", "gmv_max"])
    const timeline: Event[] = [
      call("ok", { names: null, groups: [" gmv_max ", "nope"] }, 1),
      done("ok", false, 2),
      call("bad", { groups: ["ads"] }, 3),
      done("bad", true, 4),
      call("other", { groups: ["ads"] }, 5, "greet"),
      done("other", false, 6, "greet"),
      call("weird", { groups: "ads", names: [1, "ads_list"] }, 7),
      done("weird", false, 8),
      call("pending", { groups: ["ads"] }, 9),
      call("nullargs", null, 10),
      done("nullargs", false, 11),
    ]
    expect([...expandedLazyGroups(timeline, groupNames)]).toEqual(["gmv_max"])
    expect(expandedLazyGroups([], groupNames).size).toBe(0)
    // 同一口径：坏形状的 groups 不影响同一调用里的 names
    expect([...revealedLazyTools(timeline, new Set(["ads_list"]))]).toEqual(["ads_list"])
  })
})

describe("构造期与 setup 期校验", () => {
  it("构造期：X must be …, got …", () => {
    expect(() => lazyTools({ groups: { ads: "x" } })).toThrow(
      "lazyTools.groupOf must be a function when groups is given, got undefined",
    )
    expect(() => lazyTools({ groupOf })).toThrow(
      "lazyTools.groups must be given together with groupOf, got groupOf only",
    )
    expect(() => lazyTools({ collapsed: [] })).toThrow(
      "lazyTools.groups must be given when collapsed is, got collapsed only",
    )
    expect(() => lazyTools({ groups: { Ads: "x" }, groupOf })).toThrow(
      'lazyTools.groups keys must match /^[a-z0-9][a-z0-9_-]{0,63}$/, got "Ads"',
    )
    expect(() => lazyTools({ groups: { ads: "  \n" }, groupOf })).toThrow(
      'lazyTools.groups["ads"] must be a non-empty string, got "  \\n"',
    )
    expect(() => lazyTools({ groups: { ads: 1 as never }, groupOf })).toThrow(
      'lazyTools.groups["ads"] must be a non-empty string, got number',
    )
    expect(() => lazyTools({ groups: ["ads"] as never, groupOf })).toThrow(
      "lazyTools.groups must be an object of group name → summary, got an array",
    )
    expect(() => lazyTools({ groups: { ads: "x" }, groupOf, collapsed: ["nope"] })).toThrow(
      'lazyTools.collapsed must list group names declared in groups, got "nope"',
    )
    expect(() => lazyTools({ groups: { ads: "x" }, groupOf, collapsed: "ads" as never })).toThrow(
      'lazyTools.collapsed must be an array of group names or a function, got "ads"',
    )
  })

  it("collapsed 函数返回的不是字符串数组：起步抛 RangeError，日志一条都没写", async () => {
    for (const bad of ["gmv_max", [1], null]) {
      const log = new InMemoryEventLog()
      await expect(
        drain(
          runLoop({
            sessionId: SESSION,
            log,
            lowering: new ScriptedLowering([{ drafts: [say("x")] }]),
            model: MODEL,
            tools: worldTools(),
            sockets: [grouped({ collapsed: () => bad as never })],
            input: "开始",
            ...deterministic(),
          }),
        ),
      ).rejects.toThrow("lazyTools.collapsed must return an array of group names")
      expect(await all(log)).toEqual([])
    }
  })

  it("groupOf / collapsed 给了未声明的组名：工具按不分组列出 / 名字忽略，每个实例各告警一次", async () => {
    const warnings: string[] = []
    const socket = lazyTools({
      groups: { gmv_max: "GMV Max." },
      groupOf: (t) => (t.name.startsWith("gmv_") ? "gmv_max" : t.name.startsWith("ads_") ? "adz" : undefined),
      collapsed: () => ["gmv_max", "nope"],
      warn: (m) => warnings.push(m),
    })
    for (let i = 0; i < 2; i++) {
      const r = await contributions(worldTools(), [socket])
      expect(r.systemPrompt).toContain("- ads_list: Tool ads_list.")
      expect(r.systemPrompt).toContain("- gmv_max (2 tools): GMV Max.")
    }
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toBe(
      '[reins/lazy-tools] collapsed returned group name(s) not declared in groups, ignored: "nope".',
    )
    expect(warnings[1]).toContain("groupOf returned a group that is not declared in groups for 2 tool(s)")
    expect(warnings[1]).toContain('ads_disable → "adz", ads_list → "adz"')
  })

  it("groupOf 返回 null 当不分组、不告警；返回数字等非字符串按不分组列出并告警", async () => {
    const warnings: string[] = []
    const r = await contributions(worldTools(), [
      grouped({
        // 声明一个叫 "7" 的组：数字 7 经 Object.hasOwn 会被转成 "7"，非字符串必须先挡掉
        groups: { ...GROUPS, "7": "Seven." },
        groupOf: (t) =>
          t.name.startsWith("gmv_") ? "gmv_max" : t.name === "report_get" ? (7 as never) : (null as never),
        warn: (m) => warnings.push(m),
      }),
    ])
    expect(r.systemPrompt).toContain("- ads_list: Tool ads_list.")
    expect(r.systemPrompt).toContain("- report_get: Tool report_get.")
    expect(r.systemPrompt).toContain("- gmv_max (2 tools):")
    expect(warnings).toEqual([
      expect.stringContaining("for 1 tool(s), so they are listed one by one: report_get → 7."),
    ])
  })

  it("collapsed 返回的数组里有非字符串：文案点出元素类型", async () => {
    await expect(
      contributions(worldTools(), [grouped({ collapsed: () => ["gmv_max", 1] as never })]),
    ).rejects.toThrow(
      "lazyTools.collapsed must return an array of group names, got an array containing number",
    )
  })

  it("groupOf / collapsed 自己抛错原样上抛", async () => {
    await expect(
      contributions(worldTools(), [
        grouped({
          groupOf: () => {
            throw new Error("boom groupOf")
          },
        }),
      ]),
    ).rejects.toThrow("boom groupOf")
    await expect(
      contributions(worldTools(), [
        grouped({
          collapsed: async () => {
            throw new Error("boom collapsed")
          },
        }),
      ]),
    ).rejects.toThrow("boom collapsed")
  })
})
