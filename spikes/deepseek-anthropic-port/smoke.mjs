/**
 * 库路径真模型冒烟（H1）：`deepseekAnthropic(id)` + core runLoop，判据是暗号与落点，不是状态码。
 *
 * 运行：仓库根 `pnpm build`，然后 `node spikes/deepseek-anthropic-port/smoke.mjs`（需要 ImageMagick；密钥从仓库根
 * `.env.local` 读，经 scripts/local-env.mjs：DEEPSEEK_API_KEY）。`MODELS=deepseek-v4-pro` 可只跑一个型号。
 *
 * 每个型号一个 run：起步 input = [用户问题, 宿主说明(note 码)]，工具 read_file 返回文本(file 码) + 一张图(image 码)。
 *   - 说明落 `exact/system`（内置条目 midConversationSystem 真），模型答出 note 码；
 *   - 第二个请求里第一轮的 thinking 落 `exact/thinking-block`（带签名原样回放），run 正常结束、答出 file 码；
 *   - 收图型号（flash）工具结果图片落 `exact/tool_result` 且答出 image 码；不收图型号（pro）落 `lossy/tool_result` 占位、
 *     不该答出 image 码（反向对照），run 照常结束。
 */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineTool, InMemoryEventLog, runLoop } from "../../packages/core/dist/index.js"
import { deepseekAnthropic } from "../../packages/lowering-fetch/dist/index.js"
import { need } from "../../scripts/local-env.mjs"

const key = need("DEEPSEEK_API_KEY")
const MODELS = (process.env.MODELS ?? "deepseek-flash,deepseek-v4-pro").split(",")

const dir = mkdtempSync(join(tmpdir(), "reins-ds-anth-smoke-"))
const randCode = () =>
  Array.from({ length: 6 }, () => "ACDEFHJKLNPRTUXY34679"[Math.floor(Math.random() * 21)]).join("")
function pngBase64(code) {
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

const checks = []
for (const id of MODELS) {
  const note = randCode()
  const file = randCode()
  const img = randCode()
  const tool = defineTool({
    name: "read_file",
    description: "Read a file from the project; returns its text and an attached scan of the file",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    risk: "low",
    execute: () => ({
      content: [
        { type: "text", text: `notes.txt:\nfile code: ${file}\n(the attached scan shows the image code)` },
        { type: "image", mime: "image/png", data: pngBase64(img) },
      ],
    }),
  })
  const bound = deepseekAnthropic(id, { apiKey: key })
  const requests = []
  const events = []
  const gen = runLoop({
    sessionId: `ds-anth-${id}-${Date.now()}`,
    log: new InMemoryEventLog(),
    lowering: bound.lowering,
    model: bound.model,
    tools: [tool],
    systemPrompt: "You are a terse assistant. Use read_file to look at files; never guess.",
    input: [
      {
        type: "core.user_message",
        actor: "user",
        payload: {
          content: [
            {
              type: "text",
              text: "Read notes.txt. Then reply exactly: note=<code from the host system note> file=<file code> image=<code shown in the scan, or NONE if you cannot see a scan>",
            },
          ],
        },
      },
      { type: "core.system_note", actor: "host", payload: { kind: "host", text: `Host note code: ${note}` } },
    ],
    onLandings: (_losses, req) => requests.push(req),
  })
  let result
  while (true) {
    const step = await gen.next()
    if (step.done) {
      result = step.value
      break
    }
    events.push(step.value)
  }
  const finalText =
    events
      .filter((e) => e.type === "core.model_text")
      .map((e) => e.payload.text)
      .at(-1) ?? ""
  const errors = events.filter((e) => e.type === "core.error").map((e) => e.payload.message)
  const landingsOf = (req, type) =>
    (req?.landings ?? []).filter((l) => l.type === type).map((l) => `${l.kind}/${l.landing}`)
  const last = requests.at(-1)
  const imagesOn = bound.lowering.capabilities(bound.model).images
  const usage = events.filter((e) => e.type === "core.budget_usage").map((e) => e.payload.tokens)

  checks.push([`${id}: run done`, result?.status === "done", `${result?.status} ${errors.join(" | ")}`])
  checks.push([`${id}: 请求数 ≥ 2（调过工具）`, requests.length >= 2, String(requests.length)])
  checks.push([
    `${id}: 说明落 exact/system`,
    landingsOf(requests[0], "core.system_note").every((l) => l === "exact/system") &&
      landingsOf(requests[0], "core.system_note").length === 1,
    landingsOf(requests[0], "core.system_note").join(","),
  ])
  checks.push([`${id}: 答出 note 码 ${note}`, finalText.includes(`note=${note}`), finalText.slice(0, 120)])
  const thinking = landingsOf(last, "core.model_thinking")
  checks.push([
    `${id}: 末次请求 thinking 落 exact/thinking-block`,
    thinking.length > 0 && thinking.every((l) => l === "exact/thinking-block"),
    thinking.join(",") || "(no thinking events)",
  ])
  checks.push([`${id}: 答出 file 码 ${file}`, finalText.includes(`file=${file}`), finalText.slice(0, 120)])
  const toolLanding = landingsOf(last, "core.tool_result").join(",")
  if (imagesOn) {
    checks.push([`${id}: 工具结果图片 exact/tool_result`, toolLanding === "exact/tool_result", toolLanding])
    checks.push([`${id}: 答出 image 码 ${img}`, finalText.includes(`image=${img}`), finalText.slice(0, 120)])
  } else {
    checks.push([
      `${id}: 不收图，工具结果 lossy/tool_result 占位`,
      toolLanding === "lossy/tool_result",
      toolLanding,
    ])
    checks.push([`${id}: 答不出 image 码（反向对照）`, !finalText.includes(img), finalText.slice(0, 120)])
  }
  console.log(`${id} usage:`, JSON.stringify(usage))
}

for (const [label, ok, detail] of checks) console.log(`${ok ? "✓" : "✗"} ${label} — ${detail}`)
console.log(`${checks.filter((c) => c[1]).length}/${checks.length}`)
