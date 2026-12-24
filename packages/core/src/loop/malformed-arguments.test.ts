/**
 * 参数没解成 JSON 对象的调用不执行（2026-12-24，Onkeep 建议 6）：`tool_call.args` 是字符串 ⟺ 它是线上原文
 * （lowering/tool-arguments.ts 的不变式），多半是半截的。先于任何 Socket / 审批 / 校验落 MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT，
 * 同批其它调用照常。装了 approval() / haltOnFailure 的组合在 brain 的 composition.test.ts。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import type { CoreEvent, CoreEventOf } from "../events/core.js"
import type { CoreEventDraft } from "../events/create.js"
import { decodeToolArgumentsText } from "../lowering/tool-arguments.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import { callTool, ScriptedLowering, type ScriptedTurn, say } from "../testing/scripted-lowering.js"
import { runLoop } from "./run-loop.js"
import { pendingToolCalls } from "./state.js"
import { MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT, OUTPUT_LIMIT_NOT_EXECUTED_TEXT } from "./stop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket } from "./types.js"

const SESSION = "s1"
const CUT = '{"line":"rm -r'
const DONE: ScriptedTurn = { drafts: [say("好了")] }

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

async function all(log: InMemoryEventLog): Promise<CoreEvent[]> {
  const out: CoreEvent[] = []
  for await (const e of log.read(SESSION)) out.push(e as CoreEvent)
  return out
}

const resultOf = (events: readonly CoreEvent[], id: string) => {
  const found = events.filter(
    (e): e is CoreEventOf<"core.tool_result"> => e.type === "core.tool_result" && e.payload.toolCallId === id,
  )
  expect(found).toHaveLength(1)
  return found[0] as CoreEventOf<"core.tool_result">
}
const textOf = (r: CoreEventOf<"core.tool_result">) => (r.payload.content[0] as { text?: string }).text

/** 跑一次：返回结局、日志、真正执行过的入参与模型请求 */
async function run(
  script: ScriptedTurn[],
  extra: Partial<LoopConfig> & { tool?: Record<string, unknown>; log?: InMemoryEventLog } = {},
) {
  const { tool, log = new InMemoryEventLog(), ...cfg } = extra
  const executed: unknown[] = []
  const shell = defineTool<unknown>({
    name: "shell",
    description: "",
    inputSchema: { type: "object" },
    execute: (a) => {
      executed.push(a)
      return "ran"
    },
    ...tool,
  })
  const lowering = new ScriptedLowering(script)
  const result = await drain(
    runLoop({
      sessionId: SESSION,
      log,
      lowering,
      model: { provider: "scripted", id: "scripted" },
      tools: [shell],
      ...cfg,
    }),
  )
  return { result, executed, lowering, events: await all(log) }
}

describe("参数是字符串的调用不执行", () => {
  it("[半截, 完整] + length：半截的落新文案，最后一块落触顶文案，都没执行", async () => {
    const { result, executed, events } = await run(
      [
        {
          drafts: [callTool("c1", "shell", CUT), callTool("c2", "shell", { line: "ls" })],
          outcome: { stopReason: "length" },
        },
        DONE,
      ],
      { input: "go" },
    )
    expect(result.status).toBe("done")
    expect(executed).toEqual([])
    expect(textOf(resultOf(events, "c1"))).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
    expect(textOf(resultOf(events, "c2"))).toBe(OUTPUT_LIMIT_NOT_EXECUTED_TEXT)
  })

  it("[半截, 完整] 正常结束：半截的不执行、没有 started；完整的照常；模型同一次运行里看到结果", async () => {
    const { result, executed, events, lowering } = await run(
      [{ drafts: [callTool("c1", "shell", CUT), callTool("c2", "shell", { line: "ls" })] }, DONE],
      { input: "go" },
    )
    expect(result.status).toBe("done")
    expect(executed).toEqual([{ line: "ls" }])
    const receipt = resultOf(events, "c1")
    expect(textOf(receipt)).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
    expect(receipt).toMatchObject({ trust: "system", payload: { isError: true, name: "shell" } })
    expect(events.filter((e) => e.type === "core.tool_started").map((e) => e.payload.toolCallId)).toEqual([
      "c2",
    ])
    expect(lowering.requests).toHaveLength(2)
    expect(lowering.requests[1]?.events.some((e) => e.id === receipt.id)).toBe(true)
  })

  it.each([
    ["needsApproval", { needsApproval: true }],
    ["客户端工具", { execute: undefined }],
  ])("%s：不问审批、不挂起，运行走到 done", async (_name, tool) => {
    const { result, events } = await run([{ drafts: [callTool("c1", "shell", CUT)] }, DONE], {
      input: "go",
      tool,
    })
    expect(result.status).toBe("done")
    expect(events.some((e) => e.type === "core.approval_request")).toBe(false)
    expect(textOf(resultOf(events, "c1"))).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
    expect(pendingToolCalls(events)).toEqual([])
  })

  it("validate 与 beforeTool / afterTool 都没被调用：宿主没有机会把半截参数修补成能执行的", async () => {
    const seen: string[] = []
    const socket: Socket = {
      name: "spy",
      beforeTool: () => {
        seen.push("beforeTool")
        return { rewrite: { line: "patched" } }
      },
      afterTool: () => {
        seen.push("afterTool")
        return undefined
      },
    }
    const { executed } = await run([{ drafts: [callTool("c1", "shell", CUT)] }, DONE], {
      input: "go",
      sockets: [socket],
      tool: {
        validate: (a: unknown) => {
          seen.push("validate")
          return a
        },
      },
    })
    expect(seen).toEqual([])
    expect(executed).toEqual([])
  })

  it("看的是模型原话：beforeTool 把完整参数改写成字符串，照常执行", async () => {
    const { executed } = await run([{ drafts: [callTool("c1", "shell", { line: "ls" })] }, DONE], {
      input: "go",
      sockets: [{ name: "rewrite", beforeTool: () => ({ rewrite: "ls" }) }],
    })
    expect(executed).toEqual(["ls"])
  })

  it.each(['"hello"', "[1,2"])("线上原文 %s 解不成对象：不执行", async (raw) => {
    const { args } = decodeToolArgumentsText(raw)
    const { executed, events } = await run([{ drafts: [callTool("c1", "shell", args)] }, DONE], {
      input: "go",
    })
    expect(executed).toEqual([])
    expect(textOf(resultOf(events, "c1"))).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
  })

  it.each([
    ["null", null],
    ["[1,2]", [1, 2]],
  ])("线上原文 %s 是完整的 JSON，只是形状不对：照旧进管线", async (raw, expected) => {
    const { args } = decodeToolArgumentsText(raw)
    const { executed } = await run([{ drafts: [callTool("c1", "shell", args)] }, DONE], { input: "go" })
    expect(executed).toEqual([expected])
  })

  it("工具不存在：仍是 Unknown tool", async () => {
    const { events } = await run([{ drafts: [callTool("c1", "nope", CUT)] }, DONE], { input: "go" })
    expect(textOf(resultOf(events, "c1"))).toContain("Unknown tool")
  })
})

describe("旧日志里留下的同类调用（补跑）", () => {
  const user: CoreEventDraft = {
    type: "core.user_message",
    actor: "user",
    payload: { content: [{ type: "text", text: "go" }] },
  }
  const request: CoreEventDraft = {
    type: "core.approval_request",
    actor: "system",
    payload: { toolCallId: "c1", policyId: "p", summary: "shell" },
  }
  const decision = (approved: boolean): CoreEventDraft => ({
    type: "core.approval_decision",
    actor: "host",
    payload: { toolCallId: "c1", approved, by: "boss" },
  })
  const started: CoreEventDraft = {
    type: "core.tool_started",
    actor: "system",
    payload: { toolCallId: "c1" },
  }

  async function resume(...rest: CoreEventDraft[]) {
    const log = new InMemoryEventLog()
    await log.append(
      [user, callTool("c1", "shell", CUT), ...rest].map(
        (d, i) =>
          ({
            schemaVersion: 1,
            trust: "system",
            ...d,
            id: `old${i}`,
            sessionId: SESSION,
            seq: i + 1,
            at: 1_800_000_000_000 + i,
          }) as Event,
      ),
    )
    const out = await run([DONE], { log })
    expect(out.result.status).toBe("done")
    expect(out.executed).toEqual([])
    return { ...out, text: textOf(resultOf(out.events, "c1")) }
  }

  it("已经动过手（有 tool_started）：结果未知，不说成没执行", async () => {
    expect((await resume(started)).text).toContain("the outcome is unknown")
  })

  it("已被拒绝：照旧说被拒", async () => {
    expect((await resume(request, decision(false))).text).toBe("Approval denied")
  })

  it("已批准：落新文案，不出批准说明", async () => {
    const { text, events } = await resume(request, decision(true))
    expect(text).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
    const receipt = resultOf(events, "c1")
    expect(events.filter((e) => e.type === "core.system_note" && e.seq > receipt.seq)).toEqual([])
  })

  it("还在等审批：不再等，直接落新文案", async () => {
    expect((await resume(request)).text).toBe(MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT)
  })
})
