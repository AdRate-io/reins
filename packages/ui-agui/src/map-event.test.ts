import { EventSchemas, mergeMetadata } from "@ag-ui/core"
import {
  CORE_SCHEMAS,
  type CoreEventPayloads,
  type CoreEventType,
  createCoreEvent,
  createCoreRegistry,
  createEvent,
  decodeToolArgumentsText,
  type Event,
} from "@reinsjs/core"
import { describe, expect, it } from "vitest"
import { AGUI_MAPPING, displayPartsOf, mapEvent, partsToText } from "./map-event.js"
import type { AguiEvent } from "./types.js"

const registry = createCoreRegistry()
const SESSION = "s1"

function ev<T extends CoreEventType>(type: T, payload: CoreEventPayloads[T], seq = 1): Event {
  const actor = type.startsWith("core.model") ? "model" : type === "core.user_message" ? "user" : "system"
  return createCoreEvent(registry, {
    type,
    payload,
    actor,
    sessionId: SESSION,
    seq,
    at: 1_800_000_000_000,
    id: `e${seq}`,
  })
}

/** 每种内置事件一个代表样本（正文非空，走映射表的完整形态） */
const SAMPLES: { [T in CoreEventType]: CoreEventPayloads[T] } = {
  "core.user_message": { content: [{ type: "text", text: "你好" }] },
  "core.model_text": { text: "你好，有什么可以帮你" },
  "core.model_thinking": { text: "用户在打招呼" },
  "core.tool_call": { toolCallId: "c1", name: "add", args: { a: 1, b: 2 } },
  "core.tool_result": {
    toolCallId: "c1",
    name: "add",
    content: [{ type: "text", text: "3" }],
    isError: false,
  },
  "core.system_note": { kind: "perception", text: "上下文用了 12%" },
  "core.approval_request": { toolCallId: "c2", policyId: "tool.needsApproval", summary: "上线 prod" },
  "core.approval_decision": { toolCallId: "c2", approved: true, by: "boss" },
  "core.compaction": { coversSeq: [1, 8], summary: "前面聊了天气", decidedBy: "model", pinsKept: [] },
  "core.handoff": { toSessionId: "s2", summary: "接着做", reason: "上下文太长" },
  "core.memory_op": { op: "create", path: "/memories/a.md", bytes: 12 },
  "core.budget_usage": { tokens: { input: 10, output: 5 }, toolCalls: 1, wallMs: 20 },
  "core.run_paused": { reason: "approval" },
  "core.run_resumed": { by: "boss" },
  "core.tools_bound": { toolNames: ["add", "compact"], configHash: "abc" },
  "core.tool_started": { toolCallId: "c1" },
  "core.run_ended": { status: "done" },
  "core.media_omitted": { reason: "media_limit", stage: "oldest", parts: [{ seq: 1, indexes: [0] }] },
  "core.error": { category: "provider", message: "超时", retryable: true },
}

/** 官方 schema 逐条校验：我们手抄的形状若与 @ag-ui/core 不一致，这里会红 */
function assertValidAgui(events: readonly AguiEvent[]) {
  for (const e of events) {
    const parsed = EventSchemas.safeParse(e)
    expect(
      parsed.success,
      `${e.type} 不符合 AG-UI schema：${JSON.stringify(parsed.success ? "" : parsed.error.issues)}`,
    ).toBe(true)
  }
}

describe("映射表：每种时间线事件 → AG-UI 事件", () => {
  for (const type of Object.keys(SAMPLES) as CoreEventType[]) {
    it(`${type} → ${AGUI_MAPPING[type].join(" → ")}`, () => {
      const out = mapEvent(ev(type, SAMPLES[type]))
      expect(out.map((e) => e.type)).toEqual(AGUI_MAPPING[type])
      assertValidAgui(out)
      // 每条翻出来的事件都标了来源 seq / id / type，前端能对回时间线
      for (const e of out) {
        expect(e.metadata?.reins).toMatchObject({ seq: 1, eventId: "e1", type })
        expect(e.timestamp).toBe(1_800_000_000_000)
      }
    })
  }

  it("ext.* → CUSTOM，name 就是事件 type，value 是事件本身", () => {
    const reg = createCoreRegistry([{ type: "ext.metric", version: 1 }])
    const e = createEvent(reg, {
      type: "ext.metric",
      payload: { n: 1 },
      actor: "host",
      sessionId: SESSION,
      seq: 3,
      at: 1,
      id: "x",
    })
    const out = mapEvent(e)
    expect(out.map((o) => o.type)).toEqual(AGUI_MAPPING["ext.*"])
    expect(out[0]).toMatchObject({ type: "CUSTOM", name: "ext.metric", value: e })
    assertValidAgui(out)
  })

  it("映射表没有死条目：每个键都是内置事件类型或 ext.*", () => {
    const known = new Set<string>([...CORE_SCHEMAS.map((s) => s.type), "ext.*"])
    for (const key of Object.keys(AGUI_MAPPING)) expect(known.has(key), key).toBe(true)
    expect(Object.keys(AGUI_MAPPING).length).toBe(CORE_SCHEMAS.length + 1)
  })
})

describe("字段细节", () => {
  it("user_message：role user、messageId = 事件 id、正文合并；图片以占位符代替并在 dropped 声明", () => {
    const out = mapEvent(
      ev("core.user_message", {
        content: [
          { type: "text", text: "看图" },
          { type: "image", mime: "image/png", data: "AAAA" },
        ],
      }),
    )
    expect(out[0]).toMatchObject({ type: "TEXT_MESSAGE_START", messageId: "e1", role: "user" })
    expect(out[1]).toMatchObject({ type: "TEXT_MESSAGE_CONTENT", delta: "看图\n[image image/png]" })
    expect(out[0]?.metadata?.reins).toMatchObject({ dropped: ["image:image/png"] })
    expect(partsToText([])).toEqual({ text: "", dropped: [] })
  })

  it("视频 / 音频同样以占位符代替、按类型记 dropped（2026-11-05）", () => {
    expect(
      partsToText([
        { type: "video", mime: "video/mp4", data: "V", durationSec: 3 },
        { type: "audio", mime: "audio/mpeg", data: "A" },
      ]),
    ).toEqual({
      text: "[video video/mp4]\n[audio audio/mpeg]",
      dropped: ["video:video/mp4", "audio:audio/mpeg"],
    })
  })

  it("model_text 空正文：没有 CONTENT（AG-UI 不允许空 delta），只有 START / END", () => {
    const out = mapEvent(ev("core.model_text", { text: "" }))
    expect(out.map((e) => e.type)).toEqual(["TEXT_MESSAGE_START", "TEXT_MESSAGE_END"])
    assertValidAgui(out)
  })

  it("model_thinking 只有 replay 没正文（加密 reasoning）：只有 REASONING_START / END", () => {
    const out = mapEvent(ev("core.model_thinking", { text: "" }))
    expect(out.map((e) => e.type)).toEqual(["REASONING_START", "REASONING_END"])
    assertValidAgui(out)
  })

  it("tool_call：入参整段 JSON 放 ARGS；给了 parentMessageId 就挂上", () => {
    const out = mapEvent(ev("core.tool_call", SAMPLES["core.tool_call"]), { parentMessageId: "m1" })
    expect(out[0]).toMatchObject({
      type: "TOOL_CALL_START",
      toolCallId: "c1",
      toolCallName: "add",
      parentMessageId: "m1",
    })
    expect(out[1]).toMatchObject({ type: "TOOL_CALL_ARGS", delta: '{"a":1,"b":2}' })
    expect(out[2]).toMatchObject({ type: "TOOL_CALL_END", toolCallId: "c1" })
    const bare = mapEvent(ev("core.tool_call", SAMPLES["core.tool_call"]))
    expect("parentMessageId" in (bare[0] as object)).toBe(false)
  })

  it("tool_call：入参是字符串（解析失败存的线上原文）时 ARGS 原样给原文，不再套一层 JSON 字符串", () => {
    const raw = '{"a":1'
    expect(decodeToolArgumentsText(raw).args).toBe(raw)
    const out = mapEvent(ev("core.tool_call", { toolCallId: "c1", name: "add", args: raw }))
    expect(out[1]).toMatchObject({ type: "TOOL_CALL_ARGS", delta: raw })
    // 入参缺省（undefined）仍是 {}
    const empty = mapEvent(ev("core.tool_call", { toolCallId: "c2", name: "add", args: undefined }))
    expect(empty[1]).toMatchObject({ type: "TOOL_CALL_ARGS", delta: "{}" })
    assertValidAgui(out)
  })

  it("tool_result：role tool、isError 与 spilled 进 metadata.reins", () => {
    const out = mapEvent(
      ev("core.tool_result", {
        toolCallId: "c1",
        name: "fetch",
        content: [{ type: "text", text: "太大，已外溢" }],
        isError: true,
        spilled: { blobId: "b1", summary: "12MB HTML" },
      }),
    )
    expect(out[0]).toMatchObject({
      type: "TOOL_CALL_RESULT",
      messageId: "e1",
      toolCallId: "c1",
      content: "太大，已外溢",
      role: "tool",
      metadata: { reins: { isError: true, spilled: { blobId: "b1", summary: "12MB HTML" } } },
    })
    assertValidAgui(out)
  })

  it("user_message 带 provenance：START 与 END 的 metadata.reins 原样带出（server 进行中投递的对账键）", () => {
    const plain = ev("core.user_message", SAMPLES["core.user_message"])
    const delivered: Event = { ...plain, provenance: { source: "reins.delivery", ref: "d1" } }
    const out = mapEvent(delivered)
    expect(out.map((e) => e.type)).toEqual(["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"])
    const base = { seq: 1, eventId: "e1", type: "core.user_message" }
    const full = { ...base, provenance: { source: "reins.delivery", ref: "d1" } }
    // START / END 同带（AG-UI 客户端合并 metadata 时 END 会整个替换 reins 键），CONTENT 只带基础字段
    expect(out[0]).toMatchObject({ role: "user", metadata: { reins: full } })
    expect(out[1]?.metadata?.reins).toStrictEqual(base)
    expect(out[2]?.metadata?.reins).toStrictEqual(full)
    // 两帧不共用对象
    expect(out[0]?.metadata?.reins).not.toBe(out[2]?.metadata?.reins)
    // 不带 provenance、无媒体的 user_message 三帧都只有基础字段，与此前逐字相同
    for (const e of mapEvent(plain)) expect(e.metadata?.reins).toStrictEqual(base)
    assertValidAgui(out)
  })

  it("user_message 的写入者不是用户本人：START 与 END 带 metadata.reins.actor，CONTENT 不带；actor user 三帧不变", () => {
    const plain = ev("core.user_message", SAMPLES["core.user_message"])
    expect(plain.actor).toBe("user")
    const base = { seq: 1, eventId: "e1", type: "core.user_message" }
    for (const actor of ["host", "model", "system"] as const) {
      const out = mapEvent({ ...plain, actor })
      expect(out[0]?.metadata?.reins).toStrictEqual({ ...base, actor })
      expect(out[1]?.metadata?.reins).toStrictEqual(base)
      expect(out[2]?.metadata?.reins).toStrictEqual({ ...base, actor })
      assertValidAgui(out)
    }
    // 老日志里的 asTool 子代理任务（已移除，读侧照常）：actor 与 provenance 同带
    const task = mapEvent({
      ...plain,
      actor: "model",
      trust: "model",
      provenance: { source: "subagent.task", ref: "p" },
    })
    expect(task[0]?.metadata?.reins).toStrictEqual({
      ...base,
      provenance: { source: "subagent.task", ref: "p" },
      actor: "model",
    })
    for (const e of mapEvent(plain)) expect(e.metadata?.reins).toStrictEqual(base)
  })

  it("其余事件不带 actor（model_text 的 actor 是 model 也不带）", () => {
    for (const type of ["core.model_text", "core.tool_call", "core.tool_result"] as const) {
      for (const e of mapEvent(ev(type, SAMPLES[type] as never)))
        expect(e.metadata?.reins).not.toHaveProperty("actor")
    }
  })

  it("带 provenance 的 tool_result 等其余事件：输出与不带时逐字相同（只有 user_message 带出）", () => {
    // CUSTOM 帧的 value 本就是整条事件（含 provenance），不在此列
    for (const type of ["core.tool_result", "core.model_text", "core.tool_call"] as const) {
      const plain = ev(type, SAMPLES[type] as never)
      const withSource: Event = { ...plain, provenance: { source: "add", ref: "client" } }
      expect(mapEvent(withSource)).toEqual(mapEvent(plain))
    }
  })

  it("approval_request → CUSTOM 带完整事件，前端据此弹窗", () => {
    const e = ev("core.approval_request", SAMPLES["core.approval_request"], 7)
    const out = mapEvent(e)
    expect(out[0]).toMatchObject({ type: "CUSTOM", name: "core.approval_request", value: e })
  })
})

describe("工具定义引用段（L1）", () => {
  it("partsToText 把引用段展开成文本，不算 dropped", () => {
    const out = partsToText([
      { type: "tool_reference", name: "g", description: "dg", inputSchema: { type: "object" } },
    ])
    expect(out).toEqual({ text: '### g\ndg\nInput schema: {"type":"object"}', dropped: [] })
  })
})

describe("展示片段 metadata.reins.parts（AdRate 建议 19）", () => {
  const MARK = "BYTES_MARKER_9f3c"
  const TOOL_REF = {
    type: "tool_reference",
    name: "g",
    description: "dg",
    inputSchema: { type: "object" },
  } as const
  const mixed = [
    { type: "text", text: "看这两张" },
    { type: "image", mime: "image/png", blobId: "blob-1" },
    { type: "image", mime: "image/jpeg", data: MARK },
    TOOL_REF,
    { type: "text", text: "然后呢" },
  ] as const
  const expectedParts = [
    { type: "text", text: "看这两张" },
    { type: "image", mime: "image/png", blobId: "blob-1" },
    { type: "image", mime: "image/jpeg" },
    { type: "text", text: '### g\ndg\nInput schema: {"type":"object"}' },
    { type: "text", text: "然后呢" },
  ]

  it("user_message 混排：START / END 带同一份 parts（顺序一致、不合并文本），CONTENT 与 dropped 不变", () => {
    const out = mapEvent(ev("core.user_message", { content: [...mixed] }))
    expect(out.map((e) => e.type)).toEqual(["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"])
    const reins = {
      seq: 1,
      eventId: "e1",
      type: "core.user_message",
      dropped: ["image:image/png", "image:image/jpeg"],
      parts: expectedParts,
    }
    expect(out[0]?.metadata?.reins).toStrictEqual(reins)
    expect(out[2]?.metadata?.reins).toStrictEqual(reins)
    expect(out[1]).toMatchObject({
      delta: partsToText([...mixed]).text,
      metadata: { reins: { seq: 1, eventId: "e1", type: "core.user_message" } },
    })
    expect(out[1]?.metadata?.reins).not.toHaveProperty("parts")
    assertValidAgui(out)
  })

  it("纯文本 / 只含 tool_reference：不带 parts 键，帧与此前相同", () => {
    for (const e of mapEvent(ev("core.user_message", SAMPLES["core.user_message"]))) {
      expect(e.metadata?.reins).not.toHaveProperty("parts")
    }
    const onlyRef = mapEvent(
      ev("core.tool_result", { toolCallId: "c1", name: "tool_find", content: [TOOL_REF], isError: false }),
    )
    expect(onlyRef[0]?.metadata?.reins).toStrictEqual({
      seq: 1,
      eventId: "e1",
      type: "core.tool_result",
      isError: false,
    })
    const textResult = mapEvent(ev("core.tool_result", SAMPLES["core.tool_result"]))
    expect(textResult[0]?.metadata?.reins).not.toHaveProperty("parts")
  })

  it("永不输出字节：内联图片 / 视频 / 音频（用户消息与工具结果），视频不带 durationSec", () => {
    const media = [
      { type: "image", mime: "image/png", data: `${MARK}-img` },
      { type: "video", mime: "video/mp4", data: `${MARK}-vid`, durationSec: 12 },
      { type: "audio", mime: "audio/mpeg", data: `${MARK}-aud` },
    ] as const
    const user = mapEvent(ev("core.user_message", { content: [...media] }))
    const tool = mapEvent(
      ev("core.tool_result", { toolCallId: "c1", name: "shot", content: [...media], isError: false }),
    )
    const parts = [
      { type: "image", mime: "image/png" },
      { type: "video", mime: "video/mp4" },
      { type: "audio", mime: "audio/mpeg" },
    ]
    // 严格相等：视频的 durationSec 等原片段字段一个都不能带出
    const partsOf = (e: AguiEvent | undefined) =>
      (e?.metadata?.reins as { parts?: unknown } | undefined)?.parts
    expect(partsOf(user[0])).toStrictEqual(parts)
    expect(partsOf(tool[0])).toStrictEqual(parts)
    expect(JSON.stringify([...user, ...tool])).not.toContain(MARK)
    assertValidAgui([...user, ...tool])
  })

  it("畸形片段：只按白名单挑字段，不出字节、不出空 blobId、不带多余键", () => {
    const odd = [
      { type: "image", mime: "image/png", data: MARK, blobId: "" },
      { type: "text", text: "hi", trust: "system", extra: MARK },
    ] as never
    expect(displayPartsOf(odd)).toStrictEqual([
      { type: "image", mime: "image/png" },
      { type: "text", text: "hi" },
    ])
  })

  it("tool_result 带图片引用：parts 与 isError / spilled 并存", () => {
    const out = mapEvent(
      ev("core.tool_result", {
        toolCallId: "c1",
        name: "screenshot",
        content: [
          { type: "text", text: "截图如下" },
          { type: "image", mime: "image/webp", blobId: "shot-7" },
        ],
        isError: true,
        spilled: { blobId: "b9", summary: "页面 HTML" },
      }),
    )
    expect(out[0]).toMatchObject({ type: "TOOL_CALL_RESULT", content: "截图如下\n[image image/webp]" })
    expect(out[0]?.metadata?.reins).toStrictEqual({
      seq: 1,
      eventId: "e1",
      type: "core.tool_result",
      dropped: ["image:image/webp"],
      isError: true,
      spilled: { blobId: "b9", summary: "页面 HTML" },
      parts: [
        { type: "text", text: "截图如下" },
        { type: "image", mime: "image/webp", blobId: "shot-7" },
      ],
    })
    assertValidAgui(out)
  })

  it("官方 mergeMetadata 依次折叠三帧：parts / provenance / dropped 都留在拼好的消息上", () => {
    const e: Event = {
      ...ev("core.user_message", { content: [...mixed] }),
      provenance: { source: "reins.delivery", ref: "d7" },
    }
    const out = mapEvent(e)
    // 单帧也要完整：START 与 END 各自都带 provenance 与 parts
    expect(out[0]?.metadata?.reins).toStrictEqual(out[2]?.metadata?.reins)
    expect(out[0]?.metadata?.reins).toMatchObject({ provenance: { ref: "d7" }, parts: expectedParts })
    let merged: Record<string, unknown> | undefined
    for (const f of out) merged = mergeMetadata(merged, f.metadata)
    expect(merged?.reins).toMatchObject({
      provenance: { source: "reins.delivery", ref: "d7" },
      dropped: ["image:image/png", "image:image/jpeg"],
      parts: expectedParts,
    })
  })
})
