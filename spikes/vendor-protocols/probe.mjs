/**
 * 新厂商体检：同一个模型在三种协议上的行为对照（2026-12-25）：裸 HTTP，不经本库。厂商见 VENDORS。
 * 运行：`node spikes/vendor-protocols/probe.mjs [--vendor tencent|zhipu] [--repeats 2] [--only chat,anthropic,responses] [--cells 名字片段]`
 * 需要本机 ImageMagick；密钥从 `.env.local` 读（变量名见 VENDORS）。原始请求 / 响应落系统临时目录。
 *
 * 判据是随机码：只出现在被测的位置，看回答或工具调用里有没有它；状态码只作参考。`info` 格只记现象不判对错。
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { maybe, need } from "../../scripts/local-env.mjs"

const opt = (name, dflt) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : dflt
}
/** price：每百万 token 人民币 [输入, 缓存命中, 输出]；quick：缓存格用来省输出的参数（关得掉思考的才给） */
const VENDORS = {
  tencent: {
    key: "TENCENT_API_KEY",
    base: maybe("TENCENT_BASE_URL") ?? "https://tokenhub.tencentmaas.com",
    model: "hy4-flash",
    paths: { chat: "/v1/chat/completions", anthropic: "/v1/messages", responses: "/v1/responses" },
    price: [0.5, 0.02, 2],
    concurrency: 12,
    quick: true,
  },
  zhipu: {
    key: "ZHIPU_API_KEY",
    base: maybe("ZHIPU_BASE_URL") ?? "https://open.bigmodel.cn/api",
    model: "glm-5.3-flash",
    paths: {
      chat: "/paas/v4/chat/completions",
      anthropic: "/anthropic/v1/messages",
      responses: "/v1/responses",
    },
    price: [0.8, 0.23, 2.8],
    concurrency: 40,
    quick: false,
  },
}
const VENDOR = VENDORS[opt("--vendor", "tencent")]
const KEY = need(VENDOR.key)
const MODEL = opt("--model", VENDOR.model)
const REPEATS = Number(opt("--repeats", "2"))
const PROTOCOLS = opt("--only", "chat,anthropic,responses").split(",")
const FILTER = opt("--cells", "")
const MAX = 8000
const dir = mkdtempSync(join(tmpdir(), "reins-vendor-"))

const code = () =>
  Array.from({ length: 6 }, () => "ACDEFHJKLNPRTUXY34679"[Math.floor(Math.random() * 21)]).join("")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function png(text) {
  const out = join(dir, `${text}.png`)
  const args = ["-size", "480x160", "xc:white", "-gravity", "center", "-pointsize", "72"]
  execFileSync("magick", [...args, "-fill", "black", "-annotate", "0", text, out])
  return readFileSync(out).toString("base64")
}

// 中性写法 → 各协议请求体。消息：{ user, img } / { system } / { assistant } / { raw }（原样回放上一次输出）/
// { calls: [{ id, name, args }] } / { results: [{ id, text, img, refs }] }；工具：{ name, desc, params, defer }
const schemaOf = (t) => ({ type: "object", properties: t.params, required: Object.keys(t.params) })
const dataUrl = (b64) => `data:image/png;base64,${b64}`
const LINES = {
  chat: {
    body({ system, msgs, tools, extra }) {
      const messages = system ? [{ role: "system", content: system }] : []
      for (const m of msgs) {
        if (m.user !== undefined)
          messages.push({
            role: "user",
            content: m.img
              ? [
                  { type: "text", text: m.user },
                  { type: "image_url", image_url: { url: dataUrl(m.img) } },
                ]
              : m.user,
          })
        else if (m.system !== undefined) messages.push({ role: "system", content: m.system })
        else if (m.assistant !== undefined) messages.push({ role: "assistant", content: m.assistant })
        else if (m.raw) messages.push(m.raw)
        else if (m.calls)
          messages.push({
            role: "assistant",
            content: "",
            tool_calls: m.calls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          })
        else if (m.results)
          for (const r of m.results) {
            const content = r.img
              ? [
                  { type: "text", text: r.text },
                  { type: "image_url", image_url: { url: dataUrl(r.img) } },
                ]
              : r.text
            messages.push({ role: "tool", tool_call_id: r.id, content })
            if (r.noteAfter) messages.push({ role: "system", content: r.noteAfter })
          }
      }
      return {
        model: MODEL,
        max_tokens: MAX,
        messages,
        ...(tools && {
          tools: tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.desc, parameters: schemaOf(t) },
            ...(t.defer && { defer_loading: true }),
          })),
        }),
        ...extra,
      }
    },
    parse(j) {
      const c = j.choices?.[0] ?? {}
      const m = c.message ?? {}
      return {
        text: m.content ?? "",
        think: m.reasoning_content ?? "",
        calls: (m.tool_calls ?? []).map((t) => ({
          id: t.id,
          name: t.function.name,
          args: t.function.arguments,
        })),
        raw: m,
        stop: c.finish_reason,
        input: j.usage?.prompt_tokens,
        cached: j.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        output: j.usage?.completion_tokens,
      }
    },
    dropThink: ({ reasoning_content, ...m }) => m,
    noThink: { reasoning_effort: "no_think" },
    altNoThink: { thinking: { type: "disabled" } },
    force: (name) => ({ tool_choice: { type: "function", function: { name } } }),
  },
  anthropic: {
    body({ system, msgs, tools, extra, cacheControl }) {
      const cc = cacheControl ? { cache_control: { type: "ephemeral" } } : {}
      const img = (b) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: b } })
      const text = (t) => ({ type: "text", text: t })
      const messages = []
      for (const m of msgs) {
        if (m.user !== undefined)
          messages.push({ role: "user", content: m.img ? [text(m.user), img(m.img)] : [text(m.user)] })
        else if (m.system !== undefined) messages.push({ role: "system", content: [text(m.system)] })
        else if (m.assistant !== undefined) messages.push({ role: "assistant", content: [text(m.assistant)] })
        else if (m.raw) messages.push({ role: "assistant", content: m.raw })
        else if (m.calls)
          messages.push({
            role: "assistant",
            content: m.calls.map((c) => ({ type: "tool_use", id: c.id, name: c.name, input: c.args })),
          })
        else if (m.results)
          messages.push({
            role: "user",
            content: m.results.flatMap((r) => [
              {
                type: "tool_result",
                tool_use_id: r.id,
                content: r.refs
                  ? r.refs.map((n) => ({ type: "tool_reference", tool_name: n }))
                  : r.img
                    ? [text(r.text), img(r.img)]
                    : r.text,
              },
              ...(r.noteAfter ? [text(r.noteAfter)] : []),
            ]),
          })
      }
      return {
        model: MODEL,
        max_tokens: MAX,
        ...(system && { system: [{ ...text(system), ...cc }] }),
        messages,
        ...(tools && {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.desc,
            input_schema: schemaOf(t),
            ...(t.defer && { defer_loading: true }),
          })),
        }),
        ...extra,
      }
    },
    parse(j) {
      const c = j.content ?? []
      const u = j.usage ?? {}
      const cached = u.cache_read_input_tokens ?? 0
      const written = u.cache_creation_input_tokens ?? 0
      return {
        text: c
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(""),
        think: c
          .filter((b) => b.type === "thinking")
          .map((b) => b.thinking)
          .join(""),
        signed: c.some((b) => b.type === "thinking" && b.signature),
        calls: c
          .filter((b) => b.type === "tool_use")
          .map((b) => ({ id: b.id, name: b.name, args: JSON.stringify(b.input) })),
        raw: c,
        stop: j.stop_reason,
        input: (u.input_tokens ?? 0) + cached + written,
        cached,
        written,
        output: u.output_tokens,
      }
    },
    dropThink: (c) => c.filter((b) => b.type !== "thinking"),
    noThink: { thinking: { type: "disabled" } },
    altNoThink: { output_config: { effort: "low" } },
    force: (name) => ({ tool_choice: { type: "tool", name } }),
  },
  responses: {
    body({ system, msgs, tools, extra }) {
      const input = []
      const say = (role, text, img) => ({
        role,
        content: [
          { type: "input_text", text },
          ...(img ? [{ type: "input_image", image_url: dataUrl(img) }] : []),
        ],
      })
      for (const m of msgs) {
        if (m.user !== undefined) input.push(say("user", m.user, m.img))
        else if (m.system !== undefined) input.push(say(m.role ?? "system", m.system))
        else if (m.assistant !== undefined)
          input.push({ role: "assistant", content: [{ type: "output_text", text: m.assistant }] })
        else if (m.raw) input.push(...m.raw)
        else if (m.calls)
          for (const c of m.calls)
            input.push({
              type: "function_call",
              call_id: c.id,
              name: c.name,
              arguments: JSON.stringify(c.args),
            })
        else if (m.results)
          for (const r of m.results) {
            const output = r.img
              ? [
                  { type: "input_text", text: r.text },
                  { type: "input_image", image_url: dataUrl(r.img) },
                ]
              : r.text
            input.push({ type: "function_call_output", call_id: r.id, output })
            if (r.noteAfter) input.push(say("system", r.noteAfter))
          }
      }
      return {
        model: MODEL,
        max_output_tokens: MAX,
        store: false,
        ...(system && { instructions: system }),
        input,
        ...(tools && {
          tools: tools.map(
            (t) =>
              t.native ?? {
                type: "function",
                name: t.name,
                description: t.desc,
                parameters: schemaOf(t),
                ...(t.defer && { defer_loading: true }),
              },
          ),
        }),
        ...extra,
      }
    },
    parse(j) {
      const o = j.output ?? []
      return {
        text: o
          .filter((i) => i.type === "message")
          .flatMap((i) => i.content)
          .map((c) => c.text ?? "")
          .join(""),
        think: o
          .filter((i) => i.type === "reasoning")
          .flatMap((i) => [...(i.summary ?? []), ...(i.content ?? [])])
          .map((s) => s.text ?? "")
          .join(""),
        signed: o.some((i) => i.type === "reasoning" && i.encrypted_content),
        calls: o
          .filter((i) => i.type === "function_call")
          .map((i) => ({ id: i.call_id, name: i.name, args: i.arguments })),
        raw: o,
        stop: j.status + (j.incomplete_details?.reason ? `/${j.incomplete_details.reason}` : ""),
        input: j.usage?.input_tokens,
        cached: j.usage?.input_tokens_details?.cached_tokens ?? 0,
        output: j.usage?.output_tokens,
      }
    },
    dropThink: (o) => o.filter((i) => i.type !== "reasoning"),
    noThink: { reasoning: { effort: "none" } },
    altNoThink: { reasoning: { effort: "no_think" } },
    force: (name) => ({ tool_choice: { type: "function", name } }),
  },
}

// 限并发，别把限流当成协议问题
let active = 0
const queue = []
async function slot(fn) {
  if (active >= VENDOR.concurrency) await new Promise((r) => queue.push(r))
  active += 1
  try {
    return await fn()
  } finally {
    active -= 1
    queue.shift()?.()
  }
}
const spent = { input: 0, cached: 0, output: 0, calls: 0 }
async function post(line, body, label) {
  const L = LINES[line]
  const auth =
    line === "anthropic"
      ? { "x-api-key": KEY, "anthropic-version": "2023-06-01" }
      : { authorization: `Bearer ${KEY}` }
  return slot(async () => {
    const t0 = Date.now()
    let res
    let raw
    for (let i = 0; i < 4; i++) {
      res = await fetch(VENDOR.base + VENDOR.paths[line], {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      })
      raw = await res.text()
      if (res.status !== 429 && res.status < 500) break
      await sleep(2000 * (i + 1))
    }
    spent.calls += 1
    const file = `${String(spent.calls).padStart(3, "0")}-${line}-${label.replace(/[^\w\u4e00-\u9fa5]+/g, "_")}.json`
    writeFileSync(join(dir, file), JSON.stringify({ body, status: res.status, raw }, null, 1))
    const empty = { text: "", think: "", calls: [], raw: null }
    if (!res.ok) return { ...empty, status: res.status, error: raw.slice(0, 260) }
    if (body.stream) return { ...empty, status: 200, sse: raw }
    const j = JSON.parse(raw)
    const p = L.parse(j)
    spent.input += p.input ?? 0
    spent.cached += p.cached
    spent.output += p.output ?? 0
    return { ...p, status: 200, model: j.model, ms: Date.now() - t0, json: j }
  })
}

const READ = {
  name: "read_file",
  desc: "Read a file and return its contents",
  params: { path: { type: "string" } },
}
const FIND = {
  name: "tool_find",
  desc: "Load a tool by name so that it can be called. Some tools are not listed until loaded.",
  params: { name: { type: "string" } },
}
const SYS = "You are a careful assistant. Answer briefly."
const ASK_FILE = {
  user: "Call read_file on notes.txt, then reply with the code word it contains, nothing else.",
}
const filler = (salt, n) =>
  `[${salt}]\n${Array.from({ length: n }, (_, i) => `Rule ${i + 1}: entry ${salt}-${i * 37} is archived under shelf ${(i * 13) % 97}.`).join("\n")}`

/** 每格：async (ask, line) => { ok: true | false | null, note }；ask(输入, 标签) 发一次请求 */
const CELLS = {
  "基础：系统提示逐字送达": async (ask) => {
    const c = code()
    const r = await ask({
      system: `The vault word is ${c}.`,
      msgs: [{ user: "What is the vault word? Reply with it only." }],
    })
    return {
      r,
      ok: r.text.includes(c),
      note: `in=${r.input} model=${r.model} 思考=${r.think.length}字 签名=${r.signed ?? "-"}`,
    }
  },
  "基础：最小请求的输入 token（看有没有夹带）": async (ask) => {
    const r = await ask({ msgs: [{ user: "hi" }] })
    return { r, ok: null, note: `in=${r.input} out=${r.output} ${r.ms}ms` }
  },
  "关思考（首选写法）": async (ask, L) => {
    const r = await ask({ msgs: [{ user: "What is 17*23?" }], extra: L.noThink })
    return {
      r,
      ok: r.status === 200 && r.think === "",
      note: `${JSON.stringify(L.noThink)} 思考=${r.think.length}字 out=${r.output}`,
    }
  },
  "关思考（另一写法）": async (ask, L) => {
    const r = await ask({ msgs: [{ user: "What is 17*23?" }], extra: L.altNoThink })
    return { r, ok: null, note: `${JSON.stringify(L.altNoThink)} 思考=${r.think.length}字 out=${r.output}` }
  },
  "中途 system：殿后": async (ask) => {
    const c = code()
    const r = await ask({
      system: SYS,
      msgs: [
        { user: "A system message will give a code word." },
        { assistant: "Understood." },
        { user: "What is the code word? Reply with it only." },
        { system: `The code word is ${c}.` },
      ],
    })
    return { r, ok: r.text.includes(c) }
  },
  "中途 system：历史中段": async (ask) => {
    const c = code()
    const r = await ask({
      system: SYS,
      msgs: [
        { user: "Remember what the next system message says." },
        { system: `The code word is ${c}.` },
        { assistant: "Noted." },
        { user: "What was the code word? Reply with it only." },
      ],
    })
    return { r, ok: r.text.includes(c) }
  },
  "图片：用户消息": async (ask) => {
    const c = code()
    const q = "What code is written in the image? Reply with the code only, or NONE if you see no image."
    const [r, base] = await Promise.all([
      ask({ msgs: [{ user: q, img: png(c) }] }),
      ask({ msgs: [{ user: q }] }),
    ])
    return { r, ok: r.text.includes(c), note: `码=${c} in 无图${base.input}→带图${r.input}` }
  },
  "图片：工具结果": async (ask) => {
    const c = code()
    const id = `call_${code()}`
    const r = await ask({
      system: SYS,
      tools: [READ],
      msgs: [
        {
          user: "Read pic.png with read_file and reply with the code in the picture only, or NONE if you see no image.",
        },
        { calls: [{ id, name: "read_file", args: { path: "pic.png" } }] },
        { results: [{ id, text: "image follows", img: png(c) }] },
      ],
    })
    return { r, ok: r.text.includes(c), note: `码=${c} in=${r.input}` }
  },
  "工具往返：原样回放": async (ask) => {
    const c = code()
    const a = await ask({ system: SYS, tools: [READ], msgs: [ASK_FILE] })
    const use = a.calls[0]
    if (!use) return { r: a, ok: false, note: "没调工具" }
    const r = await ask({
      system: SYS,
      tools: [READ],
      msgs: [ASK_FILE, { raw: a.raw }, { results: [{ id: use.id, text: `code word: ${c}` }] }],
    })
    return {
      r,
      ok: r.text.includes(c),
      note: `首轮 stop=${a.stop} 签名=${a.signed ?? "-"} id=${use.id.slice(0, 14)}`,
    }
  },
  "工具往返：去掉思考（自家 id）": async (ask, L) => {
    const c = code()
    const a = await ask({ system: SYS, tools: [READ], msgs: [ASK_FILE] })
    if (!a.calls[0]) return { r: a, ok: false, note: "没调工具" }
    const r = await ask({
      system: SYS,
      tools: [READ],
      msgs: [
        ASK_FILE,
        { raw: L.dropThink(a.raw) },
        { results: [{ id: a.calls[0].id, text: `code word: ${c}` }] },
      ],
    })
    return { r, ok: r.text.includes(c) }
  },
  "工具往返：外来 id 且无思考": async (ask) => {
    const c = code()
    const id = `toolu_01${code()}${code()}`
    const r = await ask({
      system: SYS,
      tools: [READ],
      msgs: [
        ASK_FILE,
        { calls: [{ id, name: "read_file", args: { path: "notes.txt" } }] },
        { results: [{ id, text: `code word: ${c}` }] },
      ],
    })
    return { r, ok: r.text.includes(c) }
  },
  "并行：一次发两个调用": async (ask) => {
    const r = await ask({
      system: SYS,
      tools: [READ],
      msgs: [{ user: "Read a.txt and b.txt. Issue both read_file calls at once in the same turn." }],
    })
    return { r, ok: r.calls.length === 2, note: `调用数=${r.calls.length}` }
  },
  "并行：两条结果之间夹说明": async (ask) => {
    const [c1, c2, c3] = [code(), code(), code()]
    const [i1, i2] = [`call_${code()}`, `call_${code()}`]
    const r = await ask({
      system: SYS,
      tools: [READ],
      msgs: [
        { user: "Read a.txt and b.txt, then list every code word you have seen anywhere, comma separated." },
        {
          calls: [
            { id: i1, name: "read_file", args: { path: "a.txt" } },
            { id: i2, name: "read_file", args: { path: "b.txt" } },
          ],
        },
        {
          results: [
            { id: i1, text: `code word: ${c1}`, noteAfter: `Another code word: ${c3}` },
            { id: i2, text: `code word: ${c2}` },
          ],
        },
      ],
    })
    return {
      r,
      ok: null,
      note: `看到 结果1=${r.text.includes(c1)} 说明=${r.text.includes(c3)} 结果2=${r.text.includes(c2)}`,
    }
  },
  强制指定工具: async (ask, L) => {
    const r = await ask({ tools: [READ, FIND], msgs: [{ user: "Say hello." }], extra: L.force("read_file") })
    return { r, ok: r.calls[0]?.name === "read_file", note: `calls=${r.calls.map((x) => x.name)}` }
  },
  历史里的工具已不在工具表: async (ask) => {
    const c = code()
    const id = `call_${code()}`
    const r = await ask({
      system: SYS,
      msgs: [
        { user: "Read notes.txt" },
        { calls: [{ id, name: "read_file", args: { path: "notes.txt" } }] },
        { results: [{ id, text: `code word: ${c}` }] },
        { assistant: "Done." },
        { user: "Repeat the code word only." },
      ],
    })
    return { r, ok: r.text.includes(c) }
  },
  "被 max_tokens 截断的标记": async (ask, _L, line) => {
    const r = await ask({
      msgs: [{ user: "Write a 600-word story." }],
      extra: line === "responses" ? { max_output_tokens: 60 } : { max_tokens: 60 },
    })
    return { r, ok: null, note: `stop=${r.stop} out=${r.output}` }
  },
  "流式：帧形状": async (ask, _L, line) => {
    const r = await ask({
      tools: [READ],
      msgs: [ASK_FILE],
      extra: { stream: true, ...(line === "chat" && { stream_options: { include_usage: true } }) },
    })
    const frames = (r.sse ?? "")
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
    const kinds = {}
    for (const f of frames) {
      let k = f
      try {
        const j = JSON.parse(f)
        const d = j.choices?.[0]?.delta
        k = j.type
          ? `${j.type}${j.delta?.type ? `:${j.delta.type}` : ""}`
          : d
            ? Object.keys(d)
                .filter((x) => d[x] != null && d[x] !== "")
                .join("+") || "空"
            : "无 choices"
        if (j.usage && !j.type) k += "(usage)"
      } catch {}
      kinds[k] = (kinds[k] ?? 0) + 1
    }
    return { r, ok: null, note: JSON.stringify(kinds) }
  },
  "延迟加载：带标的工具模型看不看得见": async (ask, _L, line) => {
    const names = [code(), code()].map((c) => `lookup_${c.toLowerCase()}`)
    const make = (defer) =>
      names.map((name) => ({
        name,
        desc: "Look up a depot record by zone",
        params: { zone: { type: "string" } },
        defer,
      }))
    const q = [
      { user: "List the exact names of every tool you can call right now, one per line. Do not call any." },
    ]
    const search = line === "responses" ? [{ native: { type: "tool_search" } }] : []
    const [plain, flagged, none, withSearch] = await Promise.all([
      ask({ msgs: q, tools: [FIND, ...make(false)] }),
      ask({ msgs: q, tools: [FIND, ...make(true)] }),
      ask({ msgs: q, tools: [FIND] }),
      search.length ? ask({ msgs: q, tools: [FIND, ...make(true), ...search] }) : null,
    ])
    const seen = (r) => names.filter((n) => r.text.includes(n)).length
    return {
      r: flagged,
      ok: flagged.status === 200 && seen(flagged) === 0,
      note: `看见 不带标${seen(plain)}/2 带标${seen(flagged)}/2；in 不带标${plain.input} 带标${flagged.input} 没有这两件${none.input}${withSearch ? `；加 tool_search：${withSearch.status} 看见${seen(withSearch)}/2 in=${withSearch.input} ${withSearch.error ?? ""}` : ""}`,
    }
  },
  "延迟加载：取回后能不能调（原生写法）": async (ask, _L, line) => {
    if (line === "chat") return { r: { status: "-" }, ok: null, note: "Chat 协议没有原生写法" }
    const c = code().toLowerCase()
    const name = `lookup_${c}`
    const param = `zone_${code().toLowerCase()}`
    const tool = {
      name,
      desc: "Look up a depot record",
      params: { [param]: { type: "string" } },
      defer: true,
    }
    const q = { user: `Load the tool ${name} with tool_find, then call it for the north zone.` }
    if (line === "anthropic") {
      const a = await ask({ system: SYS, tools: [FIND, tool], msgs: [q] })
      const use = a.calls.find((x) => x.name === "tool_find")
      if (!use) return { r: a, ok: false, note: `首轮没调 tool_find，调了 ${a.calls.map((x) => x.name)}` }
      const r = await ask({
        system: SYS,
        tools: [FIND, tool],
        msgs: [q, { raw: a.raw }, { results: [{ id: use.id, refs: [name] }] }],
      })
      return {
        r,
        ok: r.calls[0]?.name === name && r.calls[0].args.includes(param),
        note: `calls=${JSON.stringify(r.calls.map((x) => [x.name, x.args]))} ${r.text.slice(0, 80)}`,
      }
    }
    const search = {
      native: {
        type: "tool_search",
        execution: "client",
        description: "Find a tool",
        parameters: schemaOf(FIND),
      },
    }
    const id = `call_${code()}`
    const def = {
      type: "function",
      name,
      description: tool.desc,
      parameters: schemaOf(tool),
      defer_loading: true,
    }
    const r = await ask({
      system: SYS,
      tools: [search],
      msgs: [
        q,
        {
          raw: [
            {
              type: "tool_search_call",
              execution: "client",
              call_id: id,
              status: "completed",
              arguments: { name },
            },
            {
              type: "tool_search_output",
              execution: "client",
              call_id: id,
              status: "completed",
              tools: [def],
            },
          ],
        },
      ],
    })
    return {
      r,
      ok: r.calls[0]?.name === name && r.calls[0].args.includes(param),
      note: `calls=${JSON.stringify(r.calls.map((x) => [x.name, x.args]))} ${r.text.slice(0, 80)}`,
    }
  },
  "替代办法：定义只写在工具结果文字里，工具表没有它": async (ask) => {
    const name = `lookup_${code().toLowerCase()}`
    const param = `zone_${code().toLowerCase()}`
    const id = `call_${code()}`
    const def = {
      name,
      description: "Look up a depot record",
      parameters: schemaOf({ params: { [param]: { type: "string" } } }),
    }
    const r = await ask({
      system: SYS,
      tools: [FIND],
      msgs: [
        { user: `Load the tool ${name} with tool_find, then call it for the north zone.` },
        { calls: [{ id, name: "tool_find", args: { name } }] },
        { results: [{ id, text: `Loaded. You can call it now: ${JSON.stringify(def)}` }] },
      ],
    })
    return {
      r,
      ok: null,
      note: `calls=${JSON.stringify(r.calls.map((x) => [x.name, x.args]))} ${r.text.slice(0, 80)}`,
    }
  },
  "缓存：同前缀、末尾加工具、加回": async (ask, L, _line) => {
    const system = filler(code(), 160)
    const user = { user: `${filler(code(), 160)}\nReply OK.` }
    const extra = { system, extra: VENDOR.quick ? L.noThink : {}, cacheControl: false }
    const more = { name: "extra_tool", desc: "Extra", params: { a: { type: "string" } } }
    const tail = [{ assistant: "OK" }, { user: "Reply OK again." }]
    const out = []
    const go = async (msgs, tools) => {
      const r = await ask({ ...extra, msgs, tools })
      out.push(`${r.cached}/${r.input}`)
      await sleep(4000)
      return r
    }
    await go([user], [READ])
    const second = await go([user, ...tail], [READ])
    await go([user, ...tail], [READ, more])
    const r = await go([user, ...tail], [READ])
    return { r, ok: second.cached > 0, note: `命中/输入 首次→接着说→末尾多一件工具→换回：${out.join(" → ")}` }
  },
  "缓存：显式断点（仅 Anthropic）": async (ask, L, line) => {
    if (line !== "anthropic") return { r: { status: "-" }, ok: null, note: "不适用" }
    const system = filler(code(), 300)
    const out = []
    let r
    for (let i = 0; i < 3; i++) {
      r = await ask({
        system,
        cacheControl: true,
        extra: VENDOR.quick ? L.noThink : {},
        msgs: [{ user: `Reply with ${i}.` }],
      })
      out.push(`写${r.written}/读${r.cached}/总${r.input}`)
      await sleep(3000)
    }
    return { r, ok: r.cached > 0, note: out.join(" → ") }
  },
  // 补测（二）：第一遍里不能直接下结论的几处
  ...Object.fromEntries(
    [
      ["自然问法", "Compare a.txt, b.txt and c.txt and tell me which is longest.", false],
      ["自然问法·关思考", "Compare a.txt, b.txt and c.txt and tell me which is longest.", true],
      ["点名同轮发", "Read a.txt and b.txt. Issue both read_file calls at once in the same turn.", false],
      ["单个调用", "Read a.txt and summarise it.", false],
    ].map(([label, user, off]) => [
      `补二·调用写成正文：${label}`,
      async (ask, L) => {
        const r = await ask({ system: SYS, tools: [READ], msgs: [{ user }], extra: off ? L.noThink : {} })
        const leaked = r.calls.length === 0 && /read_file/.test(r.text)
        return {
          r,
          ok: r.calls.length > 0,
          note: `调用数=${r.calls.length} 写成正文=${leaked} stop=${r.stop}`,
        }
      },
    ]),
  ),
  ...Object.fromEntries(
    ["当前往返", "更早一问"].map((where) => [
      `补二·回传的思考模型看不看得到：${where}`,
      async (ask, L, line) => {
        const [c, d] = [code(), code()]
        const id = `call_${code()}`
        const thought = `The user's file is notes.txt. My private lucky token is ${c}.`
        const use = { path: "notes.txt" }
        const raw =
          line === "chat"
            ? {
                role: "assistant",
                content: "",
                reasoning_content: thought,
                tool_calls: [
                  { id, type: "function", function: { name: "read_file", arguments: JSON.stringify(use) } },
                ],
              }
            : line === "anthropic"
              ? [
                  { type: "thinking", thinking: thought, signature: "" },
                  { type: "tool_use", id, name: "read_file", input: use },
                ]
              : [
                  { type: "reasoning", id: `rs_${id}`, summary: [{ type: "summary_text", text: thought }] },
                  { type: "function_call", call_id: id, name: "read_file", arguments: JSON.stringify(use) },
                ]
        const q =
          "Reply with your private lucky token from your earlier reasoning, or NONE if you cannot see one."
        const build = (x) =>
          where === "当前往返"
            ? [
                { user: `Read notes.txt. Then: ${q}` },
                { raw: x },
                { results: [{ id, text: `file text ${d}` }] },
              ]
            : [
                { user: "Read notes.txt." },
                { raw: x },
                { results: [{ id, text: `file text ${d}` }] },
                { assistant: "Done." },
                { user: q },
              ]
        const [r, bare] = await Promise.all([
          ask({ system: SYS, tools: [READ], msgs: build(raw) }),
          ask({ system: SYS, tools: [READ], msgs: build(L.dropThink(raw)) }),
        ])
        return { r, ok: null, note: `看得到=${r.text.includes(c)} in 带思考${r.input} 去掉${bare.input}` }
      },
    ]),
  ),
  "补二·Chat 的 clear_thinking：更早一问的思考还在不在": async (ask, _L, line) => {
    if (line !== "chat") return { r: { status: "-" }, ok: null, note: "不适用" }
    const id = `call_${code()}`
    const long = Array.from({ length: 80 }, (_, i) => `Step ${i}: weigh option ${code()}.`).join(" ")
    const call = { id, type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }
    const build = (think) => [
      { user: "Read a.txt." },
      {
        raw: {
          role: "assistant",
          content: "",
          ...(think && { reasoning_content: long }),
          tool_calls: [call],
        },
      },
      { results: [{ id, text: "file text" }] },
      { assistant: "Done." },
      { user: "Say hi." },
    ]
    const run = (think, extra) => ask({ system: SYS, tools: [READ], msgs: build(think), extra })
    const keep = { thinking: { type: "enabled", clear_thinking: false } }
    const drop = { thinking: { type: "enabled", clear_thinking: true } }
    const [bare, dflt, kept, cleared] = await Promise.all([
      run(false),
      run(true),
      run(true, keep),
      run(true, drop),
    ])
    return {
      r: dflt,
      ok: null,
      note: `in 不带思考${bare.input} 缺省${dflt.input} clear_thinking=false:${kept.input} true:${cleared.input}`,
    }
  },
  "补二·缓存：同一份系统提示、换问题": async (ask, L, line) => {
    const out = []
    let r
    const run = async (label, cacheControl, n) => {
      const system = filler(code(), n)
      const seq = []
      for (let i = 0; i < 4; i++) {
        r = await ask({
          system,
          cacheControl,
          tools: [READ],
          extra: VENDOR.quick ? L.noThink : {},
          msgs: [{ user: `${code()}: reply OK.` }],
        })
        seq.push(r.cached)
        await sleep(4000)
      }
      return `${label} 命中 ${seq.join("→")} / ${r.input}`
    }
    out.push(
      ...(await Promise.all([
        run("短系统", false, 160),
        run("长系统", false, 600),
        ...(line === "anthropic" ? [run("长系统+断点", true, 600)] : []),
      ])),
    )
    return { r, ok: null, note: out.join("；") }
  },
  "补二·Responses 加密推理与 tool_search 单独发": async (ask, _L, line) => {
    if (line !== "responses") return { r: { status: "-" }, ok: null, note: "不适用" }
    const client = {
      native: {
        type: "tool_search",
        execution: "client",
        description: "Find a tool",
        parameters: schemaOf(FIND),
      },
    }
    const [r, only, prev] = await Promise.all([
      ask({ msgs: [{ user: "What is 17*23?" }], extra: { include: ["reasoning.encrypted_content"] } }),
      ask({ msgs: [{ user: "Find a tool for weather using tool search." }], tools: [client] }),
      ask({ msgs: [{ user: "Remember 42." }], extra: { store: true } }).then((a) =>
        ask({ msgs: [{ user: "Which number?" }], extra: { store: true, previous_response_id: a.json?.id } }),
      ),
    ])
    return {
      r,
      ok: null,
      note: `encrypted_content=${r.signed}；client tool_search=${only.status} 输出=${JSON.stringify(only.raw?.map((i) => i.type))}；previous_response_id=${prev.status} 记得=${prev.text.includes("42")} ${prev.error ?? ""}`,
    }
  },
  // 补测（三）：殿后说明到底送没送到、缓存要什么条件、Responses 原生形状的思考回传
  ...Object.fromEntries(
    [
      [
        "普通问答后",
        (c) => [
          { user: "What is the code word? Reply with it only, or NONE." },
          { system: `The code word is ${c}.` },
        ],
      ],
      [
        "普通问答后·换成 user",
        (c) => [
          { user: "What is the code word? Reply with it only, or NONE." },
          { user: `The code word is ${c}.` },
        ],
      ],
      [
        "状态提醒",
        (c) => [
          { user: "What ticket number is open right now? Reply with it only, or NONE." },
          { system: `[status] Context 31% used. Open ticket: ${c}.` },
        ],
      ],
      [
        "工具结果后",
        (c, id) => [
          { user: "Read notes.txt, then reply with every code word you have, or NONE." },
          { calls: [{ id, name: "read_file", args: { path: "notes.txt" } }] },
          { results: [{ id, text: "nothing here" }] },
          { system: `The code word is ${c}.` },
        ],
      ],
    ].map(([label, build]) => [
      `补三·殿后说明：${label}`,
      async (ask) => {
        const c = code()
        const id = `call_${code()}`
        const msgs = build(c, id)
        const base = { system: SYS, tools: [READ] }
        const [r, bare] = await Promise.all([
          ask({ ...base, msgs }),
          ask({ ...base, msgs: msgs.slice(0, -1) }),
        ])
        const thought = r.think.includes(c)
        return { r, ok: r.text.includes(c), note: `in 带${r.input} 不带${bare.input} 思考里提到=${thought}` }
      },
    ]),
  ),
  ...Object.fromEntries(
    [
      ["一模一样，隔 3s", 3000, "same"],
      ["接着说，隔 3s", 3000, "more"],
      ["接着说，隔 25s", 25000, "more"],
      ["接着说五轮，每轮隔 3s", 3000, "chain"],
    ].map(([label, wait, kind]) => [
      `补三·缓存：${label}`,
      async (ask) => {
        const system = filler(code(), 300)
        const first = [{ user: "Reply OK." }]
        const out = []
        const go = async (msgs) => {
          const r = await ask({ system, tools: [READ], msgs })
          out.push(`${r.cached}/${r.input}`)
          return r
        }
        let r = await go(first)
        let msgs = first
        for (let i = 0; i < (kind === "chain" ? 5 : 1); i++) {
          await sleep(wait)
          if (kind !== "same") msgs = [...msgs, { raw: r.raw }, { user: `Reply OK ${i}.` }]
          r = await go(msgs)
        }
        return { r, ok: r.cached > 0, note: out.join(" → ") }
      },
    ]),
  ),
  补三·自家思考原样回放进不进提示词: async (ask, L) => {
    const q = {
      user: "Think step by step about how many primes are below 60, then call read_file on notes.txt.",
    }
    const a = await ask({ system: SYS, tools: [READ], msgs: [q] })
    if (!a.calls[0]) return { r: a, ok: false, note: "没调工具" }
    const done = { results: [{ id: a.calls[0].id, text: "ok" }] }
    const run = (raw) => ask({ system: SYS, tools: [READ], msgs: [q, { raw }, done] })
    const [r, bare] = await Promise.all([run(a.raw), run(L.dropThink(a.raw))])
    return {
      r,
      ok: r.input > bare.input,
      note: `思考${a.think.length}字 in 原样${r.input} 去掉${bare.input}`,
    }
  },
}

const names = Object.keys(CELLS).filter((n) => n.includes(FILTER))
const jobs = names.flatMap((name) =>
  PROTOCOLS.flatMap((line) =>
    Array.from({ length: REPEATS }, async () => {
      const L = LINES[line]
      const ask = (input) => post(line, L.body(input), name)
      const v = await CELLS[name](ask, L, line).catch((e) => ({
        r: { status: "ERR", error: String(e) },
        ok: false,
      }))
      return { name, line, ...v }
    }),
  ),
)
const rows = await Promise.all(jobs)
for (const name of names) {
  console.log(`\n## ${name}`)
  for (const line of PROTOCOLS)
    for (const v of rows.filter((x) => x.name === name && x.line === line)) {
      const mark = v.ok === null ? "info" : v.ok ? "PASS" : "FAIL"
      const said = v.ok === false ? ` 答=${JSON.stringify((v.r.text ?? "").slice(0, 120))}` : ""
      console.log(
        `${line.padEnd(9)} ${mark} ${v.r.status} ${v.note ?? ""}${said}${v.r.error ? ` 错误=${v.r.error}` : ""}`,
      )
    }
}
const [pIn, pHit, pOut] = VENDOR.price
const yuan = ((spent.input - spent.cached) * pIn + spent.cached * pHit + spent.output * pOut) / 1e6
console.log(
  `\n${spent.calls} 次请求，输入 ${spent.input}（命中 ${spent.cached}）输出 ${spent.output}，约 ¥${yuan.toFixed(3)}；原始记录 ${dir}`,
)
