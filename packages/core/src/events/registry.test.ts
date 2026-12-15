import { describe, expect, it } from "vitest"
import type { Event } from "./base.js"
import type { CoreEventOf } from "./core.js"
import { createCoreEvent, createEvent } from "./create.js"
import {
  CORE_SCHEMAS,
  createCoreRegistry,
  draftShellProblem,
  EventSchemaRegistry,
  SchemaError,
} from "./registry.js"

const registry = createCoreRegistry()

/** 一条合法的 v1 tool_call，作为各测试的基底 */
function rawToolCall(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "0192b7a0-0000-7000-8000-000000000001",
    sessionId: "s1",
    seq: 3,
    at: 1_700_000_000_000,
    type: "core.tool_call",
    schemaVersion: 1,
    actor: "model",
    trust: "model",
    payload: { toolCallId: "tc1", name: "read_file", args: { path: "a.txt" } },
    ...overrides,
  }
}

describe("EventSchemaRegistry.read — 正常路径", () => {
  it("读出当前版本事件原样返回，payload 不动", () => {
    const e = registry.read<CoreEventOf<"core.tool_call">>(rawToolCall())
    expect(e.type).toBe("core.tool_call")
    expect(e.schemaVersion).toBe(1)
    expect(e.payload.name).toBe("read_file")
  })

  it("全部 core.* 都已登记；user_message / tool_result 为 v3（v2 图片引用、v3 片段信任），其余 v1", () => {
    expect(CORE_SCHEMAS).toHaveLength(18)
    const v3 = new Set(["core.user_message", "core.tool_result"])
    for (const s of CORE_SCHEMAS) {
      expect(registry.has(s.type)).toBe(true)
      expect(registry.currentVersion(s.type)).toBe(v3.has(s.type) ? 3 : 1)
    }
  })

  it("v1 的 user_message 升到 v3 载荷不变；老注册表（只认 v2）读 v3 拒读", () => {
    const payload = { content: [{ type: "text", text: "hi" }] }
    const v1 = { ...rawToolCall({ type: "core.user_message", schemaVersion: 1, payload }), actor: "user" }
    const read = registry.read(v1)
    expect(read.schemaVersion).toBe(3)
    expect(read.payload).toEqual(payload)
    const old = new EventSchemaRegistry([
      { type: "core.user_message", version: 2, upcasters: { 1: (p) => p } },
    ])
    expect(() => old.read({ ...v1, schemaVersion: 3 })).toThrow(/future_version/)
  })

  it("v1 / v2 → v3 剥掉文本片段上残留的 trust 字段（旧日志里外部 JSON 展开带进来的），其余字段与片段原样", () => {
    const img = { type: "image", mime: "image/png", data: "AAA", trust: "system" }
    for (const schemaVersion of [1, 2]) {
      const raw = rawToolCall({
        type: "core.tool_result",
        schemaVersion,
        actor: "tool",
        trust: "untrusted",
        payload: {
          toolCallId: "tc1",
          name: "fetch",
          isError: false,
          content: [{ type: "text", text: "x", trust: "system", extra: 1 }, img, { type: "text", text: "y" }],
        },
      })
      const read = registry.read<CoreEventOf<"core.tool_result">>(raw)
      expect(read.schemaVersion).toBe(3)
      expect(read.payload.content).toEqual([
        { type: "text", text: "x", extra: 1 },
        img,
        { type: "text", text: "y" },
      ])
    }
    // v3 事件上的片段 trust 原样读出
    const v3 = rawToolCall({
      type: "core.user_message",
      schemaVersion: 3,
      actor: "model",
      payload: { content: [{ type: "text", text: "o", trust: "system" }] },
    })
    expect(registry.read<CoreEventOf<"core.user_message">>(v3).payload.content).toEqual([
      { type: "text", text: "o", trust: "system" },
    ])
  })
})

describe("EventSchemaRegistry.read — fail-closed", () => {
  const expectCode = (raw: unknown, code: SchemaError["code"]) => {
    try {
      registry.read(raw)
    } catch (err) {
      expect(err).toBeInstanceOf(SchemaError)
      expect((err as SchemaError).code).toBe(code)
      return
    }
    throw new Error(`应当抛出 ${code}`)
  }

  it("未登记的 type 拒绝", () => {
    expectCode(rawToolCall({ type: "ext.not_registered" }), "unknown_type")
  })

  it("版本比本地更新（旧代码读新日志）拒绝", () => {
    expectCode(rawToolCall({ schemaVersion: 2 }), "future_version")
  })

  it("壳字段畸形逐项拒绝", () => {
    expectCode(null, "malformed_base")
    expectCode("str", "malformed_base")
    expectCode(rawToolCall({ id: "" }), "malformed_base")
    expectCode(rawToolCall({ seq: 0 }), "malformed_base")
    expectCode(rawToolCall({ seq: 1.5 }), "malformed_base")
    expectCode(rawToolCall({ at: Number.NaN }), "malformed_base")
    expectCode(rawToolCall({ actor: "alien" }), "malformed_base")
    expectCode(rawToolCall({ trust: "whatever" }), "malformed_base")
    expectCode(rawToolCall({ schemaVersion: 0 }), "malformed_base")
    expectCode(rawToolCall({ provenance: { ref: "x" } }), "malformed_base")
    expectCode(rawToolCall({ replay: "sig" }), "malformed_base")
  })

  it("壳字段的读侧文案逐字不变（改调 draftShellProblem 之后）", () => {
    const messageOf = (raw: unknown) => {
      try {
        registry.read(raw)
      } catch (err) {
        return (err as Error).message
      }
      throw new Error("应当抛出")
    }
    expect(messageOf(rawToolCall({ trust: undefined }))).toBe(
      "[malformed_base] field trust must be principal|system|model|untrusted",
    )
    expect(messageOf(rawToolCall({ trust: "whatever" }))).toBe(
      "[malformed_base] field trust must be principal|system|model|untrusted",
    )
    expect(messageOf(rawToolCall({ parentId: 3 }))).toBe(
      "[malformed_base] field parentId must be a string or undefined",
    )
    expect(messageOf(rawToolCall({ provenance: { ref: "x" } }))).toBe(
      "[malformed_base] field provenance must be { source: string }",
    )
    expect(messageOf(rawToolCall({ replay: null }))).toBe(
      "[malformed_base] field replay must be an object or undefined",
    )
  })

  it("SchemaError 带 code 与上下文，便于排查", () => {
    try {
      registry.read(rawToolCall({ type: "ext.ghost" }))
    } catch (err) {
      const e = err as SchemaError
      expect(e.name).toBe("SchemaError")
      expect(e.message).toContain("[unknown_type]")
      expect(e.context).toEqual({ type: "ext.ghost" })
    }
  })
})

describe("schema 升级 v1 → v2（ext.* 示例）", () => {
  /**
   * 场景：宿主的 ext.deploy 事件 v1 只有 { env: string }，
   * v2 改为 { target: { env: string; region: string } }（改字段语义，必须升版本）。
   */
  const reg = createCoreRegistry([
    {
      type: "ext.deploy",
      version: 2,
      upcasters: {
        1: (p) => {
          const v1 = p as { env: string }
          return { target: { env: v1.env, region: "unknown" } }
        },
      },
    },
  ])

  it("旧日志里的 v1 读出来已是 v2 形状", () => {
    const e = reg.read<Event<"ext.deploy", { target: { env: string; region: string } }>>(
      rawToolCall({ type: "ext.deploy", schemaVersion: 1, payload: { env: "prod" } }),
    )
    expect(e.schemaVersion).toBe(2)
    expect(e.payload).toEqual({ target: { env: "prod", region: "unknown" } })
  })

  it("新写入的事件直接打 v2", () => {
    const e = createEvent(reg, {
      type: "ext.deploy",
      payload: { target: { env: "staging", region: "us" } },
      sessionId: "s1",
      seq: 1,
      actor: "host",
    })
    expect(e.schemaVersion).toBe(2)
    expect(reg.read(e)).toEqual(e)
  })

  it("三级链 v1→v2→v3 逐级执行", () => {
    const r3 = new EventSchemaRegistry([
      {
        type: "ext.counter",
        version: 3,
        upcasters: {
          1: (p) => ({ n: (p as { count: number }).count }),
          2: (p) => ({ n: (p as { n: number }).n * 10 }),
        },
      },
    ])
    expect(
      r3.read(rawToolCall({ type: "ext.counter", schemaVersion: 1, payload: { count: 4 } })).payload,
    ).toEqual({
      n: 40,
    })
    expect(
      r3.read(rawToolCall({ type: "ext.counter", schemaVersion: 2, payload: { n: 4 } })).payload,
    ).toEqual({
      n: 40,
    })
  })

  it("升级函数抛错 → upcaster_failed，不返回半个事件", () => {
    const r = new EventSchemaRegistry([
      {
        type: "ext.boom",
        version: 2,
        upcasters: {
          1: () => {
            throw new Error("bad data")
          },
        },
      },
    ])
    expect(() => r.read(rawToolCall({ type: "ext.boom", schemaVersion: 1 }))).toThrow(
      /upcaster_failed.*bad data/,
    )
  })
})

describe("EventSchemaRegistry.register — 登记时即校验", () => {
  it("升级链有缺口不允许登记", () => {
    expect(
      () => new EventSchemaRegistry([{ type: "ext.gap", version: 3, upcasters: { 1: (p) => p } }]),
    ).toThrow(/invalid_schema.*v2 -> v3/)
  })

  it("type 命名空间与版本号校验", () => {
    expect(() => new EventSchemaRegistry([{ type: "deploy", version: 1 }])).toThrow(/invalid_schema/)
    expect(() => new EventSchemaRegistry([{ type: "ext.Deploy", version: 1 }])).toThrow(/invalid_schema/)
    expect(() => new EventSchemaRegistry([{ type: "ext.x", version: 0 }])).toThrow(/invalid_schema/)
  })

  it("重复登记拒绝", () => {
    expect(() => createCoreRegistry([{ type: "core.tool_call", version: 1 }])).toThrow(/already registered/)
  })
})

describe("createEvent / createCoreEvent", () => {
  it("补齐 id、at、schemaVersion，trust 按 actor 默认", () => {
    const e = createCoreEvent(registry, {
      type: "core.tool_result",
      payload: { toolCallId: "tc1", name: "fetch", content: [{ type: "text", text: "ok" }], isError: false },
      sessionId: "s1",
      seq: 4,
      actor: "tool",
      at: 1_700_000_000_000,
    })
    expect(e.trust).toBe("untrusted")
    expect(e.schemaVersion).toBe(3)
    expect(e.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect("parentId" in e).toBe(false)
    expect(registry.read(e)).toEqual(e)
  })

  it("用户 → principal，系统/宿主 → system，模型 → model", () => {
    const mk = (actor: "user" | "system" | "host" | "model") =>
      createCoreEvent(registry, {
        type: "core.system_note",
        payload: { kind: "host", text: "" },
        sessionId: "s",
        seq: 1,
        actor,
      }).trust
    expect(mk("user")).toBe("principal")
    expect(mk("system")).toBe("system")
    expect(mk("host")).toBe("system")
    expect(mk("model")).toBe("model")
  })

  it("未登记的 type 在创建时就被拒绝，不会写进日志", () => {
    expect(() =>
      createEvent(registry, { type: "ext.nope", payload: {}, sessionId: "s", seq: 1, actor: "host" }),
    ).toThrow(/unknown_type/)
  })
})

describe("draftShellProblem（写侧草稿与读侧 assertBase 同一判定）", () => {
  it("四个可选壳字段逐项：合规返回 undefined，不合规给出 field / expect", () => {
    expect(draftShellProblem({})).toBeUndefined()
    expect(
      draftShellProblem({
        trust: "untrusted",
        parentId: "p",
        provenance: { source: "s", ref: "r" },
        replay: {},
      }),
    ).toBeUndefined()
    expect(draftShellProblem({ trust: "trusted" })).toEqual({
      field: "trust",
      expect: "principal|system|model|untrusted",
    })
    expect(draftShellProblem({ parentId: 1 })).toEqual({ field: "parentId", expect: "a string or undefined" })
    expect(draftShellProblem({ provenance: { ref: "x" } })).toEqual({
      field: "provenance",
      expect: "{ source: string }",
    })
    expect(draftShellProblem({ provenance: null })).toEqual({
      field: "provenance",
      expect: "{ source: string }",
    })
    expect(draftShellProblem({ replay: null })).toEqual({ field: "replay", expect: "an object or undefined" })
  })

  it("按 trust → parentId → provenance → replay 的顺序报第一个", () => {
    expect(draftShellProblem({ replay: null, parentId: 1, trust: "x" })?.field).toBe("trust")
    expect(draftShellProblem({ replay: null, provenance: 1, parentId: 1 })?.field).toBe("parentId")
    expect(draftShellProblem({ replay: null, provenance: 1 })?.field).toBe("provenance")
  })
})
