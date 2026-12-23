/**
 * 图片本身损坏时各家回什么、能不能定位到是哪一张（2026-12-23，OPT-261223-1）。
 *
 * 坏图放在第二条用户消息里、夹在两张好图中间；之前另有一条带好图的消息与一条回答。tool 位置同样夹在两张好图中间。
 * 正确的定位：用户位置是第 2 条用户消息的第 2 张图（全请求第 3 张）；tool 位置是工具结果的第 2 张图（全请求第 3 张）。
 *
 *   node spikes/media-rejection/broken.mjs [--endpoints claude,openai] [--cells cut,text]
 */
import { readFileSync, writeFileSync } from "node:fs"
import { cfGatewayBase, need } from "../../scripts/local-env.mjs"
import { png, redact } from "./common.mjs"

const argv = process.argv.slice(2)
const pick = (flag, all) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1].split(",") : all)
const good = { mime: "image/png", data: png(64, 64) }
const noisy = Buffer.from(png(64, 64, true), "base64")
const b64 = (x) => Buffer.from(x).toString("base64")

/** 坏法 → 这张图；tool: 放在工具结果里；twice: 同一条里再放一张 */
const CELLS = {
  ok: { img: good },
  okTool: { img: good, tool: true },
  cut: { img: { mime: "image/png", data: noisy.subarray(0, noisy.length >> 1).toString("base64") } },
  cutTail: { img: { mime: "image/png", data: noisy.subarray(0, noisy.length - 12).toString("base64") } },
  text: { img: { mime: "image/png", data: b64("<html><body>404 Not Found</body></html>") } },
  mime: { img: { mime: "image/jpeg", data: good.data } },
  empty: { img: { mime: "image/png", data: "" } },
  notB64: { img: { mime: "image/png", data: "!!!not base64!!!" } },
  tiny: { img: { mime: "image/png", data: png(1, 1) } },
  textTool: { img: { mime: "image/png", data: b64("<html>404</html>") }, tool: true },
  // 真实请求的形状：带系统提示；Chat 另把工具结果里的图上浮到 tool 消息之后的 user，图之间夹标签文本
  textSys: { img: { mime: "image/png", data: b64("<html>404</html>") }, sys: true },
  textLift: { img: { mime: "image/png", data: b64("<html>404</html>") }, sys: true, lift: true },
  textTwice: { img: { mime: "image/png", data: b64("<html>404</html>") }, twice: true },
}

const ASK = "Reply with the single word ok."
const url = (i) => `data:${i.mime};base64,${i.data}`
const three = (c) => [good, c.img, good, ...(c.twice ? [c.img] : [])]
const chat = (model) => (c) => {
  const img = (i) => ({ type: "image_url", image_url: { url: url(i) } })
  const text = (t) => ({ type: "text", text: t })
  const sys = c.sys ? [{ role: "system", content: "Be brief." }] : []
  if (c.lift)
    return {
      model,
      max_tokens: 16,
      thinking: { type: "disabled" },
      messages: [
        ...sys,
        { role: "user", content: [text("one"), img(good)] },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "t1", type: "function", function: { name: "shot", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "t1", content: "[3 images attached below]" },
        {
          role: "user",
          content: [...three(c).flatMap((i, n) => [text(`image ${n + 1}`), img(i)]), text(ASK)],
        },
      ],
      tools: [
        { type: "function", function: { name: "shot", parameters: { type: "object", properties: {} } } },
      ],
    }
  return {
    model,
    max_tokens: 16,
    messages: [
      ...sys,
      { role: "user", content: [text("one"), img(good)] },
      { role: "assistant", content: "ok" },
      { role: "user", content: [text("three"), ...three(c).map(img), text(ASK)] },
    ],
  }
}
const messages = (model) => (c) => {
  const img = (i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.data } })
  const text = (t) => ({ type: "text", text: t })
  return {
    model,
    max_tokens: 16,
    ...(c.sys ? { system: "Be brief." } : {}),
    messages: [
      { role: "user", content: [text("one"), img(good)] },
      ...(c.tool
        ? [
            { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "shot", input: {} }] },
            {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "t1", content: three(c).map(img) }, text(ASK)],
            },
          ]
        : [
            { role: "assistant", content: [text("ok")] },
            { role: "user", content: [text("three"), ...three(c).map(img), text(ASK)] },
          ]),
    ],
    ...(c.tool ? { tools: [{ name: "shot", input_schema: { type: "object", properties: {} } }] } : {}),
  }
}
const responses = (model) => (c) => {
  const img = (i) => ({ type: "input_image", image_url: url(i) })
  const text = (t) => ({ type: "input_text", text: t })
  return {
    model,
    max_output_tokens: 16,
    store: false,
    input: [
      { role: "user", content: [text("one"), img(good)] },
      ...(c.tool
        ? [
            { type: "function_call", call_id: "t1", name: "shot", arguments: "{}" },
            { type: "function_call_output", call_id: "t1", output: three(c).map(img) },
            { role: "user", content: [text(ASK)] },
          ]
        : [
            { role: "assistant", content: [{ type: "output_text", text: "ok" }] },
            { role: "user", content: [text("three"), ...three(c).map(img), text(ASK)] },
          ]),
    ],
    ...(c.tool
      ? { tools: [{ type: "function", name: "shot", parameters: { type: "object", properties: {} } }] }
      : {}),
  }
}
const ANT = { "anthropic-version": "2023-06-01" }
const CF = () => ({ "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` })
const ENDPOINTS = {
  // Chat 的工具结果只收文本，没有 tool 格
  dsChat: {
    url: () => "https://api.deepseek.com/chat/completions",
    headers: () => ({ authorization: `Bearer ${need("DEEPSEEK_API_KEY")}` }),
    body: chat("deepseek-flash"),
    noTool: true,
  },
  dsAnt: {
    url: () => "https://api.deepseek.com/anthropic/v1/messages",
    headers: () => ({ ...ANT, "x-api-key": need("DEEPSEEK_API_KEY") }),
    body: messages("deepseek-flash"),
  },
  claude: {
    url: () => `${cfGatewayBase()}/anthropic/v1/messages`,
    headers: () => ({ ...ANT, ...CF() }),
    body: messages("claude-haiku-5-5"),
  },
  openai: {
    url: () => `${cfGatewayBase()}/openai/v1/responses`,
    headers: CF,
    body: responses("gpt-5.4-nano"),
  },
}

const out = {}
await Promise.all(
  pick("--endpoints", Object.keys(ENDPOINTS)).map(async (ep) => {
    const e = ENDPOINTS[ep]
    for (const name of pick("--cells", Object.keys(CELLS))) {
      if (e.noTool ? CELLS[name].tool : CELLS[name].lift) continue
      const res = await fetch(e.url(), {
        method: "POST",
        headers: { "content-type": "application/json", ...e.headers() },
        body: JSON.stringify(e.body(CELLS[name])),
        signal: AbortSignal.timeout(60_000),
      }).catch((err) => ({ status: `抛错 ${err.name}`, text: async () => String(err.message) }))
      const text = redact(await res.text())
      out[`${ep}/${name}`] = {
        status: res.status,
        body: res.status === 200 ? "(accepted)" : text.slice(0, 1500),
      }
    }
  }),
)
const file = new URL("./broken-2026-12-23.json", import.meta.url)
let saved = {}
try {
  saved = JSON.parse(readFileSync(file, "utf8"))
} catch {}
Object.assign(saved, out)
writeFileSync(file, `${JSON.stringify(Object.fromEntries(Object.entries(saved).sort()), null, 2)}\n`)
for (const k of Object.keys(out).sort()) console.log(k.padEnd(18), out[k].status, out[k].body)
