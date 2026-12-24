/**
 * DeepSeek 官方 Anthropic 端口：历史里的工具调用没有思考块时收不收（2026-12-24，BUG-261224-1）。裸 HTTP。
 * probe.mjs 的 T3 去掉思考块仍回 200，但它沿用了端口自己刚发的 tool_use id；这里把"id 是不是端口发的"与"思考块怎么补"拆开。
 *
 * 运行：`node spikes/deepseek-anthropic-port/missing-thinking.mjs [--model deepseek-flash] [--repeats 2]`，密钥从 `.env.local` 读。
 * 工具结果里写随机码，200 的格子还看答没答出码。400 不计费，全跑约 $0.01。
 */
import { need } from "../../scripts/local-env.mjs"

const opt = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : dflt
}
const key = need("DEEPSEEK_API_KEY")
const MODEL = opt("--model", "deepseek-flash")
const REPEATS = Number(opt("--repeats", "2"))
const PRICE = MODEL.includes("pro") ? [1.32, 3.96] : [0.3, 1.2]
const tools = [
  {
    name: "read_file",
    description: "Read a file from the project and return its contents",
    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
]
let usd = 0
async function ask(messages, extra = {}) {
  const res = await fetch("https://api.deepseek.com/anthropic/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1024,
      system: "Answer briefly.",
      tools,
      messages,
      ...extra,
    }),
  })
  const raw = await res.text()
  if (!res.ok) return { status: res.status, error: raw.slice(0, 220), content: [] }
  const j = JSON.parse(raw)
  usd += (j.usage.input_tokens * PRICE[0] + j.usage.output_tokens * PRICE[1]) / 1e6
  return { status: 200, content: j.content }
}
const rand = () => Math.random().toString(36).slice(2, 8).toUpperCase()
const Q = "Read notes.txt with the tool, then tell me the code in it."
const FOREIGN = () => `toolu_01${rand()}${rand()}${rand()}`

/** 一次工具往返；think 是放在 tool_use 之前的块 */
const trip = (id, code, think = []) => [
  { role: "user", content: Q },
  {
    role: "assistant",
    content: [...think, { type: "tool_use", id, name: "read_file", input: { path: "notes.txt" } }],
  },
  { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `code: ${code}` }] },
]
const EMPTY = { type: "thinking", thinking: "", signature: "" }
const old = (code, think) => [
  ...trip(FOREIGN(), code, think),
  { role: "assistant", content: [{ type: "text", text: "Done." }] },
  { role: "user", content: "Repeat the code from the file." },
]

/** 调用前另有一条只有正文的 assistant（来源不同的内容会拆成两条） */
const split = (code, before, think) => {
  const [q, call, result] = trip(FOREIGN(), code, think)
  return [
    q,
    { role: "assistant", content: [...before, { type: "text", text: "Let me look." }] },
    call,
    result,
  ]
}

/** 真跑一轮，拿端口自己发的 id 与思考块 */
async function realTurn() {
  const r = await ask([{ role: "user", content: Q }])
  const use = r.content.find((b) => b.type === "tool_use")
  if (use === undefined) throw new Error(`no tool call: ${JSON.stringify(r).slice(0, 300)}`)
  return { id: use.id, think: r.content.filter((b) => b.type === "thinking") }
}

const CELLS = {
  "端口的 id，思考块在": async (c) => {
    const t = await realTurn()
    return ask(trip(t.id, c, t.think))
  },
  "端口的 id，去掉思考块": async (c) => ask(trip((await realTurn()).id, c)),
  "端口的 id，换成空思考块": async (c) => ask(trip((await realTurn()).id, c, [EMPTY])),
  "换成外来 id，思考块在": async (c) => ask(trip(FOREIGN(), c, (await realTurn()).think)),
  "外来 id，无思考块": (c) => ask(trip(FOREIGN(), c)),
  "外来 id，无思考块，关思考": (c) => ask(trip(FOREIGN(), c), { thinking: { type: "disabled" } }),
  "外来 id，无思考块，不带 tools": (c) => ask(trip(FOREIGN(), c), { tools: undefined }),
  "外来 id，空思考块 + 空签名": (c) =>
    ask(trip(FOREIGN(), c, [{ type: "thinking", thinking: "", signature: "" }])),
  "外来 id，空思考块，不带签名": (c) => ask(trip(FOREIGN(), c, [{ type: "thinking", thinking: "" }])),
  "外来 id，redacted_thinking": (c) => ask(trip(FOREIGN(), c, [{ type: "redacted_thinking", data: "x" }])),
  "外来 id 在更早一问，无思考块": (c) => ask(old(c)),
  // 上一家模型没答就断了，用户换模型后接着说：新的话与工具结果并在同一条 user 里
  "外来 id，结果后面跟用户新的话，无思考块": (c) => {
    const m = trip(FOREIGN(), c)
    m[2].content.push({ type: "text", text: "Go on, what is the code?" })
    return ask(m)
  },
  "同上，补空思考块": (c) => {
    const m = trip(FOREIGN(), c, [EMPTY])
    m[2].content.push({ type: "text", text: "Go on, what is the code?" })
    return ask(m)
  },
  "补空思考块，关思考": (c) => ask(trip(FOREIGN(), c, [EMPTY]), { thinking: { type: "disabled" } }),
  更早一问也补空思考块: (c) => ask(old(c, [EMPTY])),
  "两次往返，前一次补空块、后一次没补": (c) =>
    ask([...trip(FOREIGN(), "?", [EMPTY]), ...trip(FOREIGN(), c).slice(1)]),
  "两次往返，都补空块": (c) =>
    ask([...trip(FOREIGN(), "?", [EMPTY]), ...trip(FOREIGN(), c, [EMPTY]).slice(1)]),
  "调用前单独一条正文没补，调用补了": (c) => ask(split(c, [], [EMPTY])),
  "调用前单独一条正文补了，调用没补": (c) => ask(split(c, [EMPTY], [])),
  两条都补: (c) => ask(split(c, [EMPTY], [EMPTY])),
}

const jobs = Object.entries(CELLS).flatMap(([name, run]) =>
  Array.from({ length: REPEATS }, async () => {
    const code = rand()
    const r = await run(code).catch((e) => ({ status: "ERR", error: String(e), content: [] }))
    const answered = r.content.some((b) => b.type === "text" && b.text.includes(code))
    return { name, status: r.status, answered, error: r.error }
  }),
)
const rows = await Promise.all(jobs)
for (const name of Object.keys(CELLS)) {
  const g = rows.filter((r) => r.name === name)
  const err = g.find((r) => r.error)?.error
  console.log(
    `${name}: ${g.map((r) => `${r.status}${r.status === 200 ? (r.answered ? "✓" : "（没答出码）") : ""}`).join(" ")}${err ? `  ${err}` : ""}`,
  )
}
console.log(`实花 ≈ $${usd.toFixed(4)}`)
