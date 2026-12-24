/**
 * 一次运行内只读新增的事件（2026-12-24，Onkeep 建议 7）：第一次读整条日志，之后每次从已读到的下一条读起，
 * 而循环、Socket 看到的时间线与每轮全量读时一样。带脑子模块、冻结事件对象的用例在 brain 的 composition.test.ts。
 */
import { describe, expect, it } from "vitest"
import type { Event } from "../events/base.js"
import { CORE_SCHEMAS, EventSchemaRegistry } from "../events/registry.js"
import { InMemoryEventLog } from "../store/in-memory.js"
import type { EventLog, ReadOptions } from "../store/types.js"
import { callTool, ScriptedLowering, say } from "../testing/scripted-lowering.js"
import { runLoop } from "./run-loop.js"
import { defineTool } from "./tools.js"
import type { LoopConfig, RunResult, Socket } from "./types.js"

const SESSION = "s1"
const HISTORY = 5
const TURNS = 4

async function drain(gen: AsyncGenerator<Event, RunResult>): Promise<RunResult> {
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

/** 记下每次读取的起点与读到的 seq；`ignoreFromSeq` 模拟没实现 fromSeq 的自写存储 */
class CountingLog implements EventLog {
  readonly inner = new InMemoryEventLog()
  readonly reads: { fromSeq: number | undefined; seqs: number[]; tail: number }[] = []
  constructor(private readonly ignoreFromSeq = false) {}
  append(events: readonly Event[]) {
    return this.inner.append(events)
  }
  tail(sessionId: string, n: number) {
    return this.inner.tail(sessionId, n)
  }
  fork(from: string, atSeq: number, to: string) {
    return this.inner.fork(from, atSeq, to)
  }
  async *read(sessionId: string, opts: ReadOptions = {}) {
    const [last] = await this.inner.tail(sessionId, 1)
    const entry = { fromSeq: opts.fromSeq, seqs: [] as number[], tail: last?.seq ?? 0 }
    this.reads.push(entry)
    for await (const e of this.inner.read(sessionId, this.ignoreFromSeq ? {} : opts)) {
      entry.seqs.push(e.seq)
      yield e
    }
  }
}

/** 预置历史：空会话的第二次读也不带 fromSeq，测不出增量 */
async function seeded(ignoreFromSeq = false): Promise<CountingLog> {
  const log = new CountingLog(ignoreFromSeq)
  await log.append(
    Array.from(
      { length: HISTORY },
      (_, i): Event => ({
        id: `u${i + 1}`,
        sessionId: SESSION,
        seq: i + 1,
        at: i + 1,
        type: "core.user_message",
        schemaVersion: 1,
        actor: "user",
        trust: "principal",
        payload: { content: [{ type: "text", text: `第 ${i + 1} 句` }] },
      }),
    ),
  )
  return log
}

/** 前几轮各调一次工具，最后一轮说完 */
function config(log: EventLog, extra: Partial<LoopConfig> = {}): LoopConfig {
  return {
    sessionId: SESSION,
    log,
    lowering: new ScriptedLowering((_input, turn) => ({
      drafts: [turn < TURNS - 1 ? callTool(`c${turn}`, "look", { turn }) : say("好了")],
    })),
    model: { provider: "scripted", id: "scripted" },
    tools: [
      defineTool({
        name: "look",
        description: "",
        inputSchema: { type: "object" },
        risk: "low",
        execute: () => "ok",
      }),
    ],
    input: "go",
    ...extra,
  }
}

/** 每轮 beforeModel 时把 ctx.timeline 交给回调 */
const watch = (fn: (timeline: readonly Event[]) => void): Socket => ({
  name: "watch",
  beforeModel: (ctx) => {
    fn(ctx.timeline)
    return undefined
  },
})

const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

describe("一次运行内增量读时间线", () => {
  it("只有第一次读整条；之后都带 fromSeq，读到的 seq 连续不重叠", async () => {
    const log = await seeded()
    expect((await drain(runLoop(config(log)))).status).toBe("done")
    expect(log.reads.length).toBeGreaterThan(TURNS)
    expect(log.reads[0]?.fromSeq).toBeUndefined()
    let next = HISTORY + 1
    for (const read of log.reads.slice(1)) {
      expect(read.fromSeq).toBe(next)
      next += read.seqs.length
    }
    expect(log.reads.flatMap((r) => r.seqs)).toEqual(upTo(log.reads.at(-1)?.tail ?? 0))
  })

  it("ctx.timeline 是轮初快照：运行继续之后，先前拿到的数组不变长", async () => {
    const log = await seeded()
    const kept: { timeline: readonly Event[]; length: number }[] = []
    await drain(
      runLoop(config(log, { sockets: [watch((t) => kept.push({ timeline: t, length: t.length }))] })),
    )
    expect(kept).toHaveLength(TURNS)
    for (const { timeline, length } of kept) expect(timeline).toHaveLength(length)
    expect(new Set(kept.map((k) => k.length)).size).toBe(TURNS)
  })

  it("自写的日志没理会 fromSeq：时间线不重复", async () => {
    const log = await seeded(true)
    const seen: number[][] = []
    await drain(runLoop(config(log, { sockets: [watch((t) => seen.push(t.map((e) => e.seq)))] })))
    expect(seen).toHaveLength(TURNS)
    for (const seqs of seen) expect(seqs).toEqual(upTo(seqs.length))
  })

  it("旧版本事件一次运行只升级一次，各轮看到的都是升级后的形状", async () => {
    const log = await seeded()
    let upcasts = 0
    const registry = new EventSchemaRegistry([
      ...CORE_SCHEMAS.filter((s) => s.type !== "core.user_message"),
      {
        type: "core.user_message",
        version: 2,
        upcasters: {
          1: (p) => {
            upcasts++
            return { ...(p as object), lang: "zh" }
          },
        },
      },
    ])
    const versions: number[][] = []
    await drain(
      runLoop(
        config(log, {
          registry,
          sockets: [watch((t) => versions.push(t.slice(0, HISTORY).map((e) => e.schemaVersion)))],
        }),
      ),
    )
    expect(upcasts).toBe(HISTORY)
    expect(versions).toEqual(Array.from({ length: TURNS }, () => Array(HISTORY).fill(2)))
  })
})

describe("补跑的调用来自共用的时间线：工具就地改入参不能带进去", () => {
  /** validate 就地补默认值（Ajv useDefaults 的写法），要审批 */
  const deploy = (executed: unknown[]) =>
    defineTool<{ env: string; region?: string }>({
      name: "deploy",
      description: "",
      inputSchema: { type: "object" },
      needsApproval: true,
      validate: (raw) => {
        const a = raw as { env: string; region?: string }
        a.region ??= "us"
        return a
      },
      execute: (a) => {
        executed.push({ ...a })
        a.env = "changed by the tool"
        return "ok"
      },
    })
  const approve = (toolCallId: string) => [{ toolCallId, approved: true, by: "boss" }]

  it("同批两个调用先后批准：第二次续跑状态仍对得上，模型看到的历史入参与日志一致", async () => {
    const log = new InMemoryEventLog()
    const executed: unknown[] = []
    const lowering = new ScriptedLowering([
      { drafts: [callTool("c1", "deploy", { env: "a" }), callTool("c2", "deploy", { env: "b" })] },
      { drafts: [say("好了")] },
    ])
    const base = (extra: Partial<LoopConfig>): LoopConfig => ({
      sessionId: SESSION,
      log,
      lowering,
      model: { provider: "scripted", id: "scripted" },
      tools: [deploy(executed)],
      ...extra,
    })
    const first = await drain(runLoop(base({ input: "go" })))
    if (first.status !== "paused") throw new Error(`expected paused, got ${first.status}`)
    const second = await drain(runLoop(base({ resume: first.state, decisions: approve("c1") })))
    if (second.status !== "paused") throw new Error(`expected paused, got ${second.status}`)
    const third = await drain(runLoop(base({ resume: second.state, decisions: approve("c2") })))
    expect(third.status).toBe("done")
    // 执行用的仍是 validate 之后的那份
    expect(executed).toEqual([
      { env: "a", region: "us" },
      { env: "b", region: "us" },
    ])
    const seenArgs = lowering.requests
      .at(-1)
      ?.events.flatMap((e) => (e.type === "core.tool_call" ? [(e.payload as { args: unknown }).args] : []))
    expect(seenArgs).toEqual([{ env: "a" }, { env: "b" }])
  })
})
