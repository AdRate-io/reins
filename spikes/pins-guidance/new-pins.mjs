/**
 * 新钉住机制的模拟（库代码没动）：编号从 1 数、按编号换与撤。编号要出现在外框上，那是 core 降级层的事，
 * 这里在请求体生成之后按笔记正文补上 `id`。只够对照用：不处理撤掉的笔记穿越整理。
 */
import { NEW_PIN_DESCRIPTION, NEW_PIN_RULES, NEW_PIN_SCHEMA, RECEIPT } from "./texts.mjs"

const ownPins = (events) =>
  events.filter((e) => e.type === "core.system_note" && e.payload.meta?.pin?.source === "model")

export function newPins() {
  const tool = {
    name: "pin",
    description: NEW_PIN_DESCRIPTION,
    inputSchema: NEW_PIN_SCHEMA,
    risk: "low",
    validate(raw) {
      const { text, replaces, remove } = raw ?? {}
      if (remove !== undefined && (text !== undefined || replaces !== undefined))
        throw new RangeError("Give `remove` alone.")
      if (remove === undefined && (typeof text !== "string" || !text.trim()))
        throw new RangeError("Give `text`, or `remove` alone.")
      if (text && text.length > 600) throw new RangeError(RECEIPT.tooLong(text.length))
      return raw
    },
    async execute({ text, replaces, remove }, ctx) {
      const all = []
      for await (const e of ctx.log.read(ctx.sessionId)) all.push(e)
      const pins = ownPins(all)
      // 撤掉没有笔记可落，从日志里成功的回执认
      const removed = new Set(
        all
          .filter((e) => e.type === "core.tool_result" && e.payload.name === "pin" && !e.payload.isError)
          .map((e) => /^Removed\. Id (\d+)/.exec(e.payload.content?.[0]?.text ?? "")?.[1])
          .filter(Boolean)
          .map(Number),
      )
      const gone = new Set(pins.flatMap((e) => e.payload.supersedes ?? []))
      const find = (id) =>
        pins.find((e) => e.payload.meta.pin.id === id && !gone.has(e.id) && !removed.has(id))
      const target = remove ?? replaces
      const old = target === undefined ? undefined : find(target)
      if (target !== undefined && !old) throw new Error(RECEIPT.unknown(target))
      if (remove !== undefined) return RECEIPT.removed(remove)
      const id = Math.max(0, ...pins.map((e) => e.payload.meta.pin.id)) + 1
      ctx.emit({
        type: "core.system_note",
        actor: "model",
        provenance: { source: "pins", ref: ctx.toolCallId },
        payload: {
          kind: "pin",
          text: text.trim(),
          meta: { pin: { source: "model", id } },
          ...(old ? { supersedes: [old.id] } : {}),
        },
      })
      return old ? RECEIPT.replaced(id, replaces) : RECEIPT.pinned(id)
    },
  }
  return { name: "pins-new", tools: [tool], systemPrompt: NEW_PIN_RULES }
}

/** 就地给请求体里模型自己钉的笔记外框补 id；返回补了几处，供核对 */
export function addPinIds(body, events) {
  const ids = new Map(ownPins(events).map((e) => [e.payload.text, e.payload.meta.pin.id]))
  let n = 0
  const fix = (s) =>
    s.replace(
      /<system_note kind="pin">\n(<relayed-[0-9a-f]{8} source="you">\n([\s\S]*?)\n<\/relayed-[0-9a-f]{8}>)/g,
      (whole, _inner, text) => {
        if (!ids.has(text)) throw new Error(`pin without id: ${text}`)
        n++
        return whole.replace('kind="pin"', `kind="pin" id="${ids.get(text)}"`)
      },
    )
  const walk = (o) => {
    for (const k of Object.keys(o)) {
      if (typeof o[k] === "string") o[k] = fix(o[k])
      else if (o[k] && typeof o[k] === "object") walk(o[k])
    }
  }
  walk(body.messages)
  return { patched: n, expected: ids.size === 0 ? 0 : ownPins(events).length }
}
