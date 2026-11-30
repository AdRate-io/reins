/**
 * 按业务线折叠懒加载工具的配方（brain README "Folding tool groups" 的可执行版本，2026-11-30，AdRate 建议 20）。
 *
 * 两段式：run 起步时 `collapsed` 按 `setup.principal` 查宿主记下的"这个用户用过哪几条线"（setup 里没有 sessionId）；
 * run 结束后读 `expandedLazyGroups` 把模型这次展开过的线记下。`groupOf` 写成全函数：按前缀匹配，匹配不上返回 undefined
 * （照常逐行列出），上游 MCP 新加一类工具时不会让会话起不来。
 *
 * 锁住：① 新用户两条线都折叠，模型展开 → 按名加载 → 调用走通；记下之后同一用户的下一个 run 那条线逐行列出、另一条仍折叠，
 * 别的用户不受影响；② 不属于任何线的工具照常逐行列出。
 */
import {
  type CoreEvent,
  type Event,
  type EventLog,
  InMemoryEventLog,
  type RunResult,
  runLoop,
  type Tool,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { expandedLazyGroups, lazyTools } from "./lazy-tools.js"
import { TOOL_FIND_TOOL_NAME } from "./rules.js"

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----

const LINES = {
  ads: "Manual and Smart+ campaigns: create, edit, pause, report.",
  gmv_max: "GMV Max campaigns for e-commerce: stores, products, ROI targets.",
}

/** Which business line a tool belongs to, by name prefix; anything else stays on the menu line by line */
const lineOf = (tool: Tool) =>
  tool.name.startsWith("gmv_max_") ? "gmv_max" : tool.name.startsWith("ads_") ? "ads" : undefined

/** principal id → lines the user has opened (keep this in your own database) */
const usedLines = new Map<string, Set<string>>()

const lazyByLine = lazyTools({
  groups: LINES,
  groupOf: lineOf,
  // Fold the lines this user has not worked with yet
  collapsed: (setup) => {
    const used = usedLines.get(setup.principal?.id ?? "") ?? new Set()
    return Object.keys(LINES).filter((line) => !used.has(line))
  },
})

/** After a run: remember the lines the model opened, so the next run lists them in full */
async function rememberLines(log: EventLog, sessionId: string, principalId: string) {
  const events: Event[] = []
  for await (const e of log.read(sessionId)) events.push(e)
  const used = usedLines.get(principalId) ?? new Set()
  for (const line of expandedLazyGroups(events, new Set(Object.keys(LINES)))) used.add(line)
  usedLines.set(principalId, used)
}

// ---- 配方本体结束 ----

// ---- 用例 ----

const MODEL = { provider: "scripted", id: "scripted" }

function deterministic(prefix: string) {
  let t = 1_800_000_000_000
  let n = 0
  return { now: () => ++t, newId: () => `${prefix}${++n}` }
}

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

const tool = (name: string): Tool => ({
  name,
  description: `Tool ${name}.`,
  inputSchema: { type: "object", properties: {} },
  lazy: true,
  risk: "low",
  execute: () => `${name}:ok`,
})

const TOOLS = [
  tool("ads_campaign_get"),
  tool("ads_campaign_pause"),
  tool("gmv_max_campaign_get"),
  tool("gmv_max_store_list"),
  tool("report_get"),
]

describe("配方：按业务线折叠懒加载工具，用过的线下一个 run 逐行列出", () => {
  it("① 新用户两条线都折叠；展开 → 加载 → 调用走通；记下后同一用户下一个 run 只剩没用过的线折叠，别的用户不受影响", async () => {
    usedLines.clear()
    const log = new InMemoryEventLog()
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", TOOL_FIND_TOOL_NAME, { groups: ["gmv_max"] })] },
      { drafts: [callTool("c2", TOOL_FIND_TOOL_NAME, { names: ["gmv_max_campaign_get"] })] },
      { drafts: [callTool("c3", "gmv_max_campaign_get", {})] },
      { drafts: [say("done")] },
    ])
    const result = await drain(
      runLoop({
        sessionId: "s1",
        log,
        lowering,
        model: MODEL,
        tools: TOOLS,
        principal: { id: "u1" },
        sockets: [lazyByLine],
        input: "看看 GMV Max 的计划",
        ...deterministic("a"),
      }),
    )
    expect(result.status).toBe("done")
    const first = lowering.requests[0]?.systemPrompt ?? ""
    expect(first).toContain("- ads (2 tools): Manual and Smart+ campaigns")
    expect(first).toContain("- gmv_max (2 tools): GMV Max campaigns for e-commerce")
    expect(first).not.toContain("- gmv_max_campaign_get:")
    const events: CoreEvent[] = []
    for await (const e of log.read("s1")) events.push(e as CoreEvent)
    const c3 = events.find((e) => e.type === "core.tool_result" && e.payload.toolCallId === "c3")
    expect(c3?.payload).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "gmv_max_campaign_get:ok" }],
    })

    await rememberLines(log, "s1", "u1")
    expect([...(usedLines.get("u1") ?? [])]).toEqual(["gmv_max"])

    const next = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop({
        sessionId: "s2",
        log,
        lowering: next,
        model: MODEL,
        tools: TOOLS,
        principal: { id: "u1" },
        sockets: [lazyByLine],
        input: "再来",
        ...deterministic("b"),
      }),
    )
    const second = next.requests[0]?.systemPrompt ?? ""
    expect(second).toContain("- gmv_max_campaign_get: Tool gmv_max_campaign_get.")
    expect(second).toContain("- ads (2 tools):")
    expect(second).not.toContain("- gmv_max (2 tools)")

    const other = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop({
        sessionId: "s3",
        log,
        lowering: other,
        model: MODEL,
        tools: TOOLS,
        principal: { id: "u2" },
        sockets: [lazyByLine],
        input: "你好",
        ...deterministic("c"),
      }),
    )
    expect(other.requests[0]?.systemPrompt).toBe(first)
  })

  it("② 不属于任何线的工具照常逐行列出", async () => {
    usedLines.clear()
    const lowering = new ScriptedLowering([{ drafts: [say("ok")] }])
    await drain(
      runLoop({
        sessionId: "s1",
        log: new InMemoryEventLog(),
        lowering,
        model: MODEL,
        tools: TOOLS,
        principal: { id: "u1" },
        sockets: [lazyByLine],
        input: "你好",
        ...deterministic("a"),
      }),
    )
    expect(lowering.requests[0]?.systemPrompt).toContain(
      "Available on request:\n- report_get: Tool report_get.\n",
    )
    expect(lineOf(tool("tt_meta"))).toBeUndefined()
  })
})
