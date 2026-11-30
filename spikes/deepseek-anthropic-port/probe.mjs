/**
 * DeepSeek 官方 Anthropic 兼容端口的能力位核实（2026-11-30，全量开放前加固 H1）：裸 HTTP 打
 * `https://api.deepseek.com/anthropic/messages`（与 lowering-fetch `endpointOf` 拼出的地址一致），定内置表
 * `anthropic-messages` 条目的 `midConversationSystem` 与 `images`，并核实 thinking 回放。
 *
 * 运行：`node spikes/deepseek-anthropic-port/probe.mjs`（需要本机 ImageMagick `magick`；密钥从仓库根 `.env.local`
 * 读，经 scripts/local-env.mjs：DEEPSEEK_API_KEY）。`MODELS=deepseek-v4-pro` 可只跑一个型号。
 * 原始请求 / 响应落系统临时目录，结尾打印路径。
 *
 * 暗号法：每格现做一个随机码，只出现在被测的那个位置（system 消息 / 图片 / 工具结果），判据是回答里有没有这个码，
 * 不是状态码；同时记 stop_reason、usage 与是否带 thinking 块。
 *   M1 中途 system 殿后：user → assistant → user(问) → system(码)，即 reins 感知说明殿后的形状
 *   M2 中途 system 在历史中段：user → system(码) → assistant → user(问)，即说明归位到下一条 assistant 之前
 *   I1 user 带图：image 块（base64 PNG）里写码
 *   I0 无图基线：同一句问话不带图，只为对照 input_tokens（图被静默丢掉时 I1 的 input_tokens 会与它几乎相同）
 *   T1 带工具第一轮：要模型调 read_file，期望 tool_use + 带 signature 的 thinking 块
 *   T2 原样回放 T1 的 assistant 内容（thinking + tool_use）+ tool_result(文本里写码)：回放被接受且答出码
 *   T3 同 T2 但去掉 thinking 块（跨协议续聊时 reins 会丢掉别家 / 无签名的思考）：记状态与回答，信息项
 *   T4 同 T2 但篡改 signature：记状态，信息项（端口是否校验签名）
 *   I2 同 T2 但 tool_result 里放图片写码（Anthropic 线工具结果图片的落点）
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { need } from "../../scripts/local-env.mjs"

const key = need("DEEPSEEK_API_KEY")
const ENDPOINT = "https://api.deepseek.com/anthropic/messages"
const MODELS = (process.env.MODELS ?? "deepseek-v4-flash,deepseek-v4-pro").split(",")
const MAX_TOKENS = 2048

const dir = mkdtempSync(join(tmpdir(), "reins-ds-anth-"))
const randCode = () =>
  Array.from({ length: 6 }, () => "ACDEFHJKLNPRTUXY34679"[Math.floor(Math.random() * 21)]).join("")
function png(code) {
  const out = join(dir, `${code}.png`)
  execFileSync("magick", [
    "-size",
    "480x160",
    "xc:white",
    "-gravity",
    "center",
    "-pointsize",
    "72",
    "-fill",
    "black",
    "-annotate",
    "0",
    code,
    out,
  ])
  return readFileSync(out).toString("base64")
}
const image = (code) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data: png(code) },
})
const text = (t) => ({ type: "text", text: t })

const tools = [
  {
    name: "read_file",
    description: "Read a file from the project and return its contents",
    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
]
const SYSTEM = [text("You are a careful assistant. Answer briefly.")]

let n = 0
async function ask(model, label, body) {
  const req = { model, max_tokens: MAX_TOKENS, system: SYSTEM, ...body }
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(req),
  })
  const raw = await res.text()
  n += 1
  writeFileSync(
    join(dir, `${String(n).padStart(2, "0")}-${model}-${label}.json`),
    JSON.stringify({ req, status: res.status, raw }, null, 2),
  )
  if (!res.ok) return { status: res.status, error: raw.slice(0, 300), content: [], usage: {} }
  const j = JSON.parse(raw)
  return { status: res.status, content: j.content ?? [], stop: j.stop_reason, usage: j.usage ?? {} }
}
const answerOf = (r) =>
  r.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
const thinkingOf = (r) => r.content.filter((b) => b.type === "thinking" || b.type === "redacted_thinking")

const rows = []
let costUsd = 0
const PRICE = {
  "deepseek-flash": [0.3, 1.2],
  "deepseek-v4-flash": [0.3, 1.2],
  "deepseek-v4-pro": [1.32, 3.96],
}
function record(model, cell, r, ok, extra = "") {
  const u = r.usage
  const [pin, pout] = PRICE[model] ?? [0, 0]
  costUsd += ((u.input_tokens ?? 0) * pin + (u.output_tokens ?? 0) * pout) / 1e6
  rows.push({
    model,
    cell,
    pass: ok === null ? "info" : ok ? "PASS" : "FAIL",
    status: r.status,
    stop: r.stop ?? "-",
    in: u.input_tokens ?? "-",
    cacheRead: u.cache_read_input_tokens ?? "-",
    out: u.output_tokens ?? "-",
    thinking: thinkingOf(r).length,
    answer: (r.error ?? answerOf(r)).replace(/\s+/g, " ").slice(0, 80),
    extra,
  })
}

for (const model of MODELS) {
  // ① 中途 system
  {
    const code = randCode()
    const r = await ask(model, "M1", {
      messages: [
        {
          role: "user",
          content: [
            text("A system message will tell you a code word. When I ask, reply with the code word only."),
          ],
        },
        { role: "assistant", content: [text("Understood.")] },
        { role: "user", content: [text("What is the code word? Reply with the code word only.")] },
        { role: "system", content: [text(`The code word is ${code}.`)] },
      ],
    })
    record(model, "M1 中途 system 殿后", r, r.status === 200 && answerOf(r).includes(code), `code=${code}`)
  }
  {
    const code = randCode()
    const r = await ask(model, "M2", {
      messages: [
        { role: "user", content: [text("Please remember what the next system message says.")] },
        { role: "system", content: [text(`The code word is ${code}.`)] },
        { role: "assistant", content: [text("Noted.")] },
        { role: "user", content: [text("What was the code word? Reply with the code word only.")] },
      ],
    })
    record(model, "M2 中途 system 在中段", r, r.status === 200 && answerOf(r).includes(code), `code=${code}`)
  }

  // ② 图片
  const ask_img = "What code is written in this image? Reply with the code only."
  {
    const r = await ask(model, "I0", { messages: [{ role: "user", content: [text(ask_img)] }] })
    record(model, "I0 无图基线（对照 tokens）", r, null)
  }
  {
    const code = randCode()
    const r = await ask(model, "I1", { messages: [{ role: "user", content: [text(ask_img), image(code)] }] })
    record(model, "I1 user 带图", r, r.status === 200 && answerOf(r).includes(code), `code=${code}`)
  }

  // ③ 带工具时 thinking 回放
  const first = [
    {
      role: "user",
      content: [
        text(
          "Call read_file on notes.txt, then tell me the code word it contains. Reply with the code word only.",
        ),
      ],
    },
  ]
  const t1 = await ask(model, "T1", { tools, messages: first })
  const use = t1.content.find((b) => b.type === "tool_use")
  const think = thinkingOf(t1)
  const signed =
    think.length > 0 && think.every((b) => typeof b.signature === "string" && b.signature.length > 0)
  record(
    model,
    "T1 带工具首轮",
    t1,
    t1.status === 200 && t1.stop === "tool_use" && !!use,
    `thinking 带签名=${signed}`,
  )
  if (!use) continue
  const withResult = (assistantContent, resultContent) => [
    ...first,
    { role: "assistant", content: assistantContent },
    { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: resultContent }] },
  ]
  {
    const code = randCode()
    const r = await ask(model, "T2", {
      tools,
      messages: withResult(t1.content, [text(`notes.txt:\ncode word: ${code}`)]),
    })
    record(model, "T2 原样回放 thinking", r, r.status === 200 && answerOf(r).includes(code), `code=${code}`)
  }
  {
    const code = randCode()
    const noThinking = t1.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking")
    const r = await ask(model, "T3", {
      tools,
      messages: withResult(noThinking, [text(`notes.txt:\ncode word: ${code}`)]),
    })
    record(model, "T3 去掉 thinking（信息）", r, null, `答出码=${answerOf(r).includes(code)}`)
  }
  if (signed) {
    const code = randCode()
    const forged = t1.content.map((b) =>
      b.type === "thinking" ? { ...b, signature: `${b.signature.slice(0, -8)}AAAAAAAA` } : b,
    )
    const r = await ask(model, "T4", {
      tools,
      messages: withResult(forged, [text(`notes.txt:\ncode word: ${code}`)]),
    })
    record(model, "T4 篡改签名（信息）", r, null, `答出码=${answerOf(r).includes(code)}`)
  }
  {
    const code = randCode()
    const r = await ask(model, "I2", {
      tools,
      messages: withResult(t1.content, [
        text("notes.txt is an image; the code word is written in it:"),
        image(code),
      ]),
    })
    record(model, "I2 tool_result 带图", r, r.status === 200 && answerOf(r).includes(code), `code=${code}`)
  }
}

console.table(rows)
console.log(`估算花费（峰值价）：$${costUsd.toFixed(4)}；原始请求 / 响应：${dir}`)
