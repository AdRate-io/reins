/**
 * clock / current_time（方案 2026-12-13-时钟工具）。期望值逐字比对，已在 Node 22.20 / ICU 77.1 实测；
 * 运行时差异另由 spikes/edge-runtime-check 与 spikes/runtime-matrix 的 /clock 臂核对。
 */
import {
  type CoreEvent,
  type Event,
  InMemoryEventLog,
  type RunResult,
  resolveSocketContributions,
  runLoop,
  type Socket,
  type Tool,
  type ToolContext,
  type ToolResultEvent,
} from "@reinsjs/core"
import { callTool, ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"
import { type ClockOptions, CURRENT_TIME_TOOL_NAME, clock, currentTimeToolDescription } from "./index.js"

const MODEL = { provider: "scripted", id: "scripted" }
const T = Date.parse("2026-12-09T03:30:00.123Z")

async function toolOf(socket: Socket, hostTools: Tool[] = []): Promise<Tool | undefined> {
  const r = await resolveSocketContributions({
    log: new InMemoryEventLog(),
    model: MODEL,
    tools: hostTools,
    sockets: [socket],
  })
  return r.tools.find((t) => t.name === CURRENT_TIME_TOOL_NAME && !hostTools.includes(t))
}

/** 按循环的顺序走一遍：先 validate 再 execute */
async function run(args: unknown, opts: ClockOptions = { now: () => T }): Promise<string> {
  const tool = await toolOf(clock(opts))
  if (tool === undefined) throw new Error("not registered")
  const input = tool.validate ? tool.validate(args) : args
  return (await tool.execute?.(input, {} as ToolContext)) as string
}

async function invalid(args: unknown): Promise<string> {
  const tool = await toolOf(clock({ now: () => T }))
  try {
    tool?.validate?.(args)
  } catch (err) {
    expect(err).toBeInstanceOf(RangeError)
    return (err as Error).message
  }
  throw new Error("validate passed")
}

const at = (iso: string): ClockOptions => ({ now: () => Date.parse(iso) })

describe("current_time 的输出", () => {
  it("不给时区：只有 UTC 一行，毫秒去掉", async () => {
    expect(await run(undefined)).toBe("Now: 2026-12-09T03:30:00Z (UTC)")
    expect(await run({})).toBe("Now: 2026-12-09T03:30:00Z (UTC)")
  })

  it("多个时区按给的顺序逐行；不认识的整行换成提示，不是 isError", async () => {
    expect(await run({ timeZones: ["America/Los_Angeles", "Asia/Shanghai", "Pacific/Nowhere"] })).toBe(
      [
        "Now: 2026-12-09T03:30:00Z (UTC)",
        "America/Los_Angeles: 2026-12-08 Tuesday 19:30 (GMT-08:00)",
        "Asia/Shanghai: 2026-12-09 Wednesday 11:30 (GMT+08:00)",
        'Unknown time zone "Pacific/Nowhere": use an IANA name such as "Asia/Shanghai" or "UTC".',
      ].join("\n"),
    )
  })

  it("按原文精确去重、保留首次顺序；UTC 的偏移原样是 (GMT+00:00)", async () => {
    expect(await run({ timeZones: ["Asia/Shanghai", "Asia/Shanghai", "UTC"] })).toBe(
      [
        "Now: 2026-12-09T03:30:00Z (UTC)",
        "Asia/Shanghai: 2026-12-09 Wednesday 11:30 (GMT+08:00)",
        "UTC: 2026-12-09 Wednesday 03:30 (GMT+00:00)",
      ].join("\n"),
    )
  })

  it("行首用模型给的原文，不换成解析后的规范名；不 trim", async () => {
    expect(await run({ timeZones: ["US/Pacific", "utc", " Asia/Shanghai"] })).toBe(
      [
        "Now: 2026-12-09T03:30:00Z (UTC)",
        "US/Pacific: 2026-12-08 Tuesday 19:30 (GMT-08:00)",
        "utc: 2026-12-09 Wednesday 03:30 (GMT+00:00)",
        'Unknown time zone " Asia/Shanghai": use an IANA name such as "Asia/Shanghai" or "UTC".',
      ].join("\n"),
    )
  })

  it("defaultTimeZone：不给 / 给 [] 时附上它一行；给了时区就只出给的，不附缺省", async () => {
    const opts = { now: () => T, defaultTimeZone: "Asia/Shanghai" }
    const withDefault =
      "Now: 2026-12-09T03:30:00Z (UTC)\nAsia/Shanghai: 2026-12-09 Wednesday 11:30 (GMT+08:00)"
    expect(await run(undefined, opts)).toBe(withDefault)
    expect(await run({ timeZones: [] }, opts)).toBe(withDefault)
    expect(await run({ timeZones: ["UTC"] }, opts)).toBe(
      "Now: 2026-12-09T03:30:00Z (UTC)\nUTC: 2026-12-09 Wednesday 03:30 (GMT+00:00)",
    )
  })

  it("日界线两侧差两个日历日", async () => {
    expect(
      await run({ timeZones: ["Pacific/Kiritimati", "Pacific/Pago_Pago"] }, at("2026-12-09T10:30:00Z")),
    ).toBe(
      [
        "Now: 2026-12-09T10:30:00Z (UTC)",
        "Pacific/Kiritimati: 2026-12-10 Thursday 00:30 (GMT+14:00)",
        "Pacific/Pago_Pago: 2026-12-08 Tuesday 23:30 (GMT-11:00)",
      ].join("\n"),
    )
  })

  it("夏令时切换前后一分钟，偏移随之变化", async () => {
    const ny = { timeZones: ["America/New_York"] }
    expect((await run(ny, at("2026-03-08T06:59:00Z"))).split("\n")[1]).toBe(
      "America/New_York: 2026-03-08 Sunday 01:59 (GMT-05:00)",
    )
    expect((await run(ny, at("2026-03-08T07:00:00Z"))).split("\n")[1]).toBe(
      "America/New_York: 2026-03-08 Sunday 03:00 (GMT-04:00)",
    )
  })

  it("非整点偏移：+05:30 / +05:45 / -03:30 / -09:30", async () => {
    expect(
      await run({ timeZones: ["Asia/Kolkata", "Asia/Kathmandu", "America/St_Johns", "Pacific/Marquesas"] }),
    ).toBe(
      [
        "Now: 2026-12-09T03:30:00Z (UTC)",
        "Asia/Kolkata: 2026-12-09 Wednesday 09:00 (GMT+05:30)",
        "Asia/Kathmandu: 2026-12-09 Wednesday 09:15 (GMT+05:45)",
        "America/St_Johns: 2026-12-09 Wednesday 00:00 (GMT-03:30)",
        "Pacific/Marquesas: 2026-12-08 Tuesday 18:00 (GMT-09:30)",
      ].join("\n"),
    )
  })

  it("夏令时回拨：01:30 出现两次，偏移分得开", async () => {
    const ny = { timeZones: ["America/New_York"] }
    expect((await run(ny, at("2026-11-01T05:30:00Z"))).split("\n")[1]).toBe(
      "America/New_York: 2026-11-01 Sunday 01:30 (GMT-04:00)",
    )
    expect((await run(ny, at("2026-11-01T06:30:00Z"))).split("\n")[1]).toBe(
      "America/New_York: 2026-11-01 Sunday 01:30 (GMT-05:00)",
    )
  })

  it("1970 年之前与两位数年份：截秒向下取整、年份补足四位", async () => {
    expect(await run({ timeZones: ["Asia/Shanghai"] }, { now: () => -1500 })).toBe(
      "Now: 1969-12-31T23:59:58Z (UTC)\nAsia/Shanghai: 1970-01-01 Thursday 07:59 (GMT+08:00)",
    )
    const y50 = new Date(0)
    y50.setUTCFullYear(50, 5, 1)
    y50.setUTCHours(12)
    expect((await run({ timeZones: ["UTC"] }, { now: () => y50.getTime() })).split("\n")[1]).toBe(
      "UTC: 0050-06-01 Wednesday 12:00 (GMT+00:00)",
    )
  })

  it("零点是 00 不是 24（h23）", async () => {
    expect((await run({ timeZones: ["Asia/Shanghai"] }, at("2026-12-08T16:00:00Z"))).split("\n")[1]).toBe(
      "Asia/Shanghai: 2026-12-09 Wednesday 00:00 (GMT+08:00)",
    )
  })

  it("同一次调用只取一次时刻", async () => {
    let calls = 0
    const out = await run(
      { timeZones: ["UTC", "Asia/Shanghai"] },
      {
        now: () => {
          calls++
          return T + calls * 60_000
        },
      },
    )
    expect(calls).toBe(1)
    expect(out).toContain("UTC: 2026-12-09 Wednesday 03:31 (GMT+00:00)")
    expect(out).toContain("Asia/Shanghai: 2026-12-09 Wednesday 11:31 (GMT+08:00)")
  })
})

describe("current_time 的入参校验", () => {
  it("undefined / null / {} / timeZones: [] 合法", async () => {
    for (const a of [undefined, null, {}, { timeZones: [] }, { timeZones: null }])
      expect(await run(a)).toBe("Now: 2026-12-09T03:30:00Z (UTC)")
  })

  it("不合规的各自的文案", async () => {
    expect(await invalid("x")).toBe("`current_time` arguments must be an object")
    expect(await invalid([])).toBe("`current_time` arguments must be an object")
    expect(await invalid({ tz: [] })).toBe("Unknown argument `tz`")
    expect(await invalid({ timeZones: "UTC" })).toBe("`timeZones` must be an array of strings")
    expect(await invalid({ timeZones: Array.from({ length: 11 }, () => "UTC") })).toBe(
      "`timeZones` must have at most 10 items",
    )
    const items = "`timeZones` items must be strings of 1 to 64 characters"
    expect(await invalid({ timeZones: [""] })).toBe(items)
    expect(await invalid({ timeZones: ["a".repeat(65)] })).toBe(items)
    expect(await invalid({ timeZones: [8] })).toBe(items)
  })

  it("长度按码点算：64 个码点的非 BMP 字符串过 validate（只是时区不认识）", async () => {
    const out = await run({ timeZones: ["😀".repeat(64)] })
    expect(out.split("\n")[1]).toMatch(/^Unknown time zone /)
  })
})

describe("clock 的构造与注册", () => {
  it("宿主时钟返回非有限数：一句说清的错误，不是裸的 Invalid time value", async () => {
    await expect(run({}, { now: () => Number.NaN })).rejects.toThrow(
      "clock.now returned NaN, not a finite timestamp",
    )
  })

  it("构造期校验", () => {
    expect(() => clock({ defaultTimeZone: 3 as unknown as string })).toThrow(
      "clock.defaultTimeZone must be a valid IANA time zone, got 3",
    )
    expect(() => clock({ defaultTimeZone: "" })).toThrow(
      'clock.defaultTimeZone must be a valid IANA time zone, got ""',
    )
    expect(() => clock({ defaultTimeZone: "Pacific/Nowhere" })).toThrow(
      'clock.defaultTimeZone must be a valid IANA time zone, got "Pacific/Nowhere"',
    )
    expect(() => clock({ now: 1 as unknown as () => number })).toThrow("clock.now must be a function, got 1")
    expect(() => clock({ warn: "x" as unknown as () => void })).toThrow(
      'clock.warn must be a function, got "x"',
    )
  })

  it("工具形状：low、可重放、缺省 trust；说明按 defaultTimeZone 二选一", async () => {
    const tool = await toolOf(clock())
    expect(tool).toMatchObject({ risk: "low", replayable: true, description: currentTimeToolDescription() })
    expect(tool?.resultTrust).toBeUndefined()
    expect(tool?.resultPolicy).toBeUndefined()
    expect(currentTimeToolDescription()).toMatch(/; with none you get UTC\.$/)
    const withDefault = await toolOf(clock({ defaultTimeZone: "Asia/Shanghai" }))
    expect(withDefault?.description).toMatch(/; with none you get UTC and Asia\/Shanghai\.$/)
  })

  it("不贡献系统提示：装不装，系统提示逐字相同", async () => {
    const r = await resolveSocketContributions({
      log: new InMemoryEventLog(),
      model: MODEL,
      systemPrompt: "host",
      sockets: [clock()],
    })
    expect(r.systemPrompt).toBe("host")
    expect(r.tools.map((t) => t.name)).toEqual([CURRENT_TIME_TOOL_NAME])
  })

  it("宿主工具表已有别的 current_time：不注册、告警一次", async () => {
    const host: Tool = { name: CURRENT_TIME_TOOL_NAME, description: "host", inputSchema: { type: "object" } }
    const warnings: string[] = []
    const socket = clock({ warn: (m) => warnings.push(m) })
    for (let i = 0; i < 2; i++) {
      const r = await resolveSocketContributions({
        log: new InMemoryEventLog(),
        model: MODEL,
        tools: [host],
        sockets: [socket],
      })
      expect(r.tools).toEqual([host])
    }
    expect(warnings).toEqual([expect.stringContaining(`already has a tool named ${CURRENT_TIME_TOOL_NAME} `)])
    expect(warnings[0]).toContain("clock()")
  })
})

describe("与 runLoop 集成", () => {
  async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
    while (true) {
      const step = await gen.next()
      if (step.done) return step.value
    }
  }

  it("调用落 tool_result（untrusted），不写 core.tool_started；入参不合规落 Invalid arguments", async () => {
    const log = new InMemoryEventLog()
    const result = await drain(
      runLoop({
        sessionId: "s1",
        log,
        lowering: new ScriptedLowering([
          { drafts: [callTool("c1", CURRENT_TIME_TOOL_NAME, { timeZones: ["Asia/Shanghai"] })] },
          { drafts: [callTool("c2", CURRENT_TIME_TOOL_NAME, { tz: "UTC" })] },
          { drafts: [say("ok")] },
        ]),
        model: MODEL,
        input: "what day is it",
        sockets: [clock({ now: () => T })],
      }),
    )
    expect(result.status).toBe("done")
    const events: CoreEvent[] = []
    for await (const e of log.read("s1")) events.push(e as CoreEvent)
    expect(events.some((e) => e.type === "core.tool_started")).toBe(false)
    const results = events.filter((e): e is ToolResultEvent => e.type === "core.tool_result")
    expect(results[0]?.payload).toMatchObject({
      toolCallId: "c1",
      content: [
        {
          type: "text",
          text: "Now: 2026-12-09T03:30:00Z (UTC)\nAsia/Shanghai: 2026-12-09 Wednesday 11:30 (GMT+08:00)",
        },
      ],
    })
    expect(results[0]?.payload.isError).toBeFalsy()
    expect(results[0]?.trust).toBe("untrusted")
    expect(results[1]?.payload).toMatchObject({
      toolCallId: "c2",
      isError: true,
      content: [{ type: "text", text: "Invalid arguments: Unknown argument `tz`" }],
    })
  })
})
