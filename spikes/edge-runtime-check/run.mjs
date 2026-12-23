/**
 * 编排器：起假端点 → 起 wrangler dev（严格档，不开 nodejs_compat）→ 依次探 /load、/fake
 * → 严格档若失败，换 compat 档重探 → 可选 --live 打真 DeepSeek。
 *
 * 运行（仓库根先 pnpm build）：
 *   node spikes/edge-runtime-check/run.mjs            # 只跑零成本的前两层
 *   node spikes/edge-runtime-check/run.mjs --live      # 追加真 API 一次
 *
 * 密钥从仓库根 `.env.local` 读（经 secrets.mjs → scripts/local-env.mjs），
 * 经 .dev.vars 交给 wrangler，**跑完立即删除**；该文件也已写进 .gitignore。
 *
 * F4（2026-09-15）追加 @reinsjs/lowering-fetch 的同形探测 /fetch-*（三条线：Chat → DeepSeek 直连，
 * Anthropic / Responses → CF 网关打官方模型），并对 fetch 版产出做**自动内容核对**（判据不是状态码）。
 */
import { spawn } from "node:child_process"
import { rm, writeFile } from "node:fs/promises"
import { clock } from "../../packages/brain/dist/index.js"
import { clockCheckOf, clockProbe } from "./clock-probe.mjs"
import { FETCH_CELLS, fetchChecksOf } from "./fetch-verdict.mjs"
import { readCf, readDeepSeek, readGateway } from "./secrets.mjs"

const HERE = new URL("./", import.meta.url)
const live = process.argv.includes("--live")
/** 只跑最严档（P1 ③ 复核 tools-mcp 时省时间；结论判据本来就取最严档） */
const onlyOld = process.argv.includes("--only-old")
const FAKE_PORT = 8790
const WORKER_PORT = 8791
const MCP_PORT = 8792

function sh(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: new URL(".", HERE).pathname, ...opts })
  let out = ""
  let err = ""
  p.stdout?.on("data", (c) => (out += c))
  p.stderr?.on("data", (c) => (err += c))
  return {
    p,
    get out() {
      return out
    },
    get err() {
      return err
    },
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 轮询直到端口回应或超时。wrangler 首次会下载 workerd，所以给到 180 秒。 */
async function waitReady(url, timeoutMs, proc, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return true
    } catch {}
    if (proc?.p.exitCode !== null && proc?.p.exitCode !== undefined) {
      throw new Error(
        `${label} 提前退出（码 ${proc.p.exitCode}）\n--- stdout ---\n${proc.out}\n--- stderr ---\n${proc.err}`,
      )
    }
    await sleep(700)
  }
  throw new Error(`${label} 等待超时\n--- stdout ---\n${proc?.out}\n--- stderr ---\n${proc?.err}`)
}

async function probe(path) {
  const r = await fetch(`http://127.0.0.1:${WORKER_PORT}${path}`, { signal: AbortSignal.timeout(60_000) })
  return { status: r.status, body: await r.json().catch(() => null) }
}

/** 跑一档 wrangler 配置，返回该档下 /load 与 /fake 的结果。 */
async function runArch(configFile, label, vars) {
  console.log(`\n${"=".repeat(70)}\n【${label}】config=${configFile}\n${"=".repeat(70)}`)
  const dev取值 = Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n")
  await writeFile(new URL("./.dev.vars", HERE), `${dev取值}\n`)
  const w = sh(
    "npx",
    [
      "--yes",
      "wrangler@4",
      "dev",
      "--config",
      configFile,
      "--port",
      String(WORKER_PORT),
      "--ip",
      "127.0.0.1",
    ],
    {
      env: {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        CI: "1",
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
    },
  )
  const result = {
    label,
    load: null,
    clock: null,
    mcp: null,
    mcpModern: null,
    fake: null,
    live: null,
    liveOpenai: null,
    fetchLoad: null,
    fetchFake: null,
    fetchLiveChat: null,
    fetchLiveAnthropic: null,
    fetchLiveResponses: null,
    启动失败: null,
  }
  try {
    await waitReady(`http://127.0.0.1:${WORKER_PORT}/`, 180_000, w, `wrangler dev(${label})`)
    console.log("worker 就绪，开始探测")
    result.load = await probe("/load")
    console.log(`  /load  → HTTP ${result.load.status}`)
    result.clock = await probe("/clock")
    console.log(`  /clock → HTTP ${result.clock.status}`)
    // P1 ③：tools-mcp 主入口在 workerd 里连本地假 MCP 服务器（list + call），不出外网
    result.mcp = await probe("/mcp")
    console.log(`  /mcp   → HTTP ${result.mcp.status}`)
    // 只收新版协议的那台：判据是内容（协商真的发生、列表与调用都成功），不是状态码
    result.mcpModern = await probe("/mcp-modern")
    console.log(`  /mcp-modern → HTTP ${result.mcpModern.status}`)
    if (result.load.status === 200) {
      result.fake = await probe("/fake")
      console.log(`  /fake  → HTTP ${result.fake.status}`)
      if (live && result.fake.status === 200) {
        result.live = await probe("/live")
        console.log(`  /live         → HTTP ${result.live.status}`)
        result.liveOpenai = await probe("/live-openai")
        console.log(`  /live-openai  → HTTP ${result.liveOpenai.status}`)
      }
    }
    // F4：fetch 版三条线，与 pi 版探测互不依赖（pi 版失败也照跑，两份降级层各自给结论）
    result.fetchLoad = await probe("/fetch-load")
    console.log(`  /fetch-load  → HTTP ${result.fetchLoad.status}`)
    if (result.fetchLoad.status === 200) {
      result.fetchFake = await probe("/fetch-fake")
      console.log(`  /fetch-fake  → HTTP ${result.fetchFake.status}`)
      if (live && result.fetchFake.status === 200) {
        result.fetchLiveChat = await probe("/fetch-live-chat")
        console.log(`  /fetch-live-chat       → HTTP ${result.fetchLiveChat.status}`)
        result.fetchLiveAnthropic = await probe("/fetch-live-anthropic")
        console.log(`  /fetch-live-anthropic  → HTTP ${result.fetchLiveAnthropic.status}`)
        result.fetchLiveResponses = await probe("/fetch-live-responses")
        console.log(`  /fetch-live-responses  → HTTP ${result.fetchLiveResponses.status}`)
      }
    }
  } catch (e) {
    result.启动失败 = String(e.message)
    console.log(`  !! ${e.message.slice(0, 3000)}`)
  } finally {
    w.p.kill("SIGTERM")
    await sleep(1200)
    w.p.kill("SIGKILL")
    await rm(new URL("./.dev.vars", HERE), { force: true })
  }
  return result
}

// ---- 主流程 ----
// clock 探针的期望值：同一个探针函数在 Node 里跑一遍（被测运行时的输出须与它逐字相同）
const clockExpected = await clockProbe(clock)
const ds = live ? await readDeepSeek() : null
const gw = live ? await readGateway() : null
const cf = live ? await readCf() : null
if (live)
  console.log(
    `真 API 档位：Anthropic 协议 → DeepSeek ${ds.base}（${ds.model ?? "deepseek-v4-flash"}）；OpenAI Responses 协议 → ${gw.base}（${gw.model}）。两个 key 已读入，不回显`,
  )
if (live)
  console.log(
    `fetch 版真 API 档位：Chat → DeepSeek 直连；Anthropic / Responses → CF 网关 ${cf.base}（令牌不回显）`,
  )

const waitFor = (proc, marker, label) =>
  new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`${label}启动超时\n${proc.err}`)), 15_000)
    const iv = setInterval(() => {
      if (proc.out.includes(marker)) {
        clearInterval(iv)
        clearTimeout(t)
        res()
      }
    }, 100)
  })

console.log("起本地假 Anthropic 端点…")
const fake = sh("node", ["fake-upstream.mjs"], { env: { ...process.env, FAKE_PORT: String(FAKE_PORT) } })
await waitFor(fake, "FAKE_READY", "假端点")
console.log(`  假端点就绪 http://127.0.0.1:${FAKE_PORT}`)
console.log("起本地假 MCP 服务器（Streamable HTTP）…")
const mcp = sh("node", ["fake-mcp.mjs"], { env: { ...process.env, MCP_PORT: String(MCP_PORT) } })
await waitFor(mcp, "MCP_READY", "假 MCP 服务器")
console.log(`  假 MCP 就绪 http://127.0.0.1:${MCP_PORT}/mcp`)

const vars = {
  FAKE_BASE: `http://127.0.0.1:${FAKE_PORT}`,
  MCP_BASE: `http://127.0.0.1:${MCP_PORT}`,
  ...(live
    ? {
        LIVE_KEY: ds.key,
        LIVE_BASE: ds.base,
        LIVE_MODEL: ds.model ?? "deepseek-v4-flash",
        OAI_KEY: gw.key,
        OAI_BASE: gw.base,
        OAI_MODEL: gw.model,
        FETCH_DS_KEY: ds.key,
        FETCH_CF_BASE: cf.base,
        FETCH_CF_TOKEN: cf.token,
      }
    : {}),
}

// 三档全跑（不因前一档通过就跳过）：我们要的是"从最严到最宽，边界在哪"的完整画像，
// 而不是一个"能跑"的二值结论。最严档退回 2023 compat date，剥掉 Workers 后来默认给的 Node 内建。
const old = await runArch("wrangler-old.toml", "最严档：2023 compat date，无 nodejs_compat", vars)
const strict = onlyOld
  ? null
  : await runArch("wrangler.toml", "严格档：2026 compat date，无 nodejs_compat", vars)
const compat = onlyOld ? null : await runArch("wrangler-compat.toml", "宽松档：nodejs_compat 开", vars)

fake.p.kill("SIGTERM")
mcp.p.kill("SIGTERM")

// ---- fetch 版产出的自动内容核对（F4）：实现在 fetch-verdict.mjs，与 runtime-matrix 共用同一份判据 ----

// ---- 结论 ----
const verdict = (r) => {
  if (!r) return "未跑"
  if (r.启动失败) return `启动/等待失败`
  const s = (x) => (x === null ? "跳过" : x.status === 200 ? "通过" : `HTTP ${x.status}`)
  return `load=${s(r.load)} mcp=${s(r.mcp)} mcp-modern=${mcpModernVerdict(r)} fake=${s(r.fake)} live-anthropic=${s(r.live)} live-openai=${s(r.liveOpenai)}`
}
/** 协商路径的内容核对：服务端收到的序列与 echo 结果都要对 */
const mcpModernVerdict = (r) => {
  if (!r?.mcpModern) return "跳过"
  const b = r.mcpModern.body
  const seen = (b?.服务端收到 ?? []).join(" → ")
  const ok =
    seen === "initialize → server/discover → tools/list → tools/call" &&
    b.echo结果?.isError === false &&
    b.echo结果?.content?.[0]?.text === "echo:from-workerd"
  return ok ? "通过" : `✗（服务端收到 ${seen || "无"}；${b?.消息 ?? JSON.stringify(b?.echo结果)}）`
}
/** fetch 版一行：每格是内容核对的结论，不是状态码 */
const fetchVerdict = (r) => {
  if (!r || r.启动失败) return null
  const c = fetchChecksOf(r)
  return FETCH_CELLS.map(
    ([kind]) => `${kind}=${c[kind].通过 === null ? "跳过" : c[kind].通过 ? "通过" : "✗"}`,
  ).join(" ")
}
console.log(`\n${"#".repeat(70)}\n# 结论\n${"#".repeat(70)}`)
console.log(`最严档 2023，无 compat  : ${verdict(old)}`)
console.log(`严格档 2026，无 compat  : ${verdict(strict)}`)
console.log(`宽松档 nodejs_compat 开 : ${verdict(compat)}`)
console.log("\n@reinsjs/lowering-fetch（内容核对）：")
for (const [名, r] of [
  ["最严档 2023，无 compat  ", old],
  ["严格档 2026，无 compat  ", strict],
  ["宽松档 nodejs_compat 开 ", compat],
]) {
  const v = fetchVerdict(r)
  console.log(`  ${名}: ${v ?? (r ? "启动/等待失败" : "未跑")}`)
  if (v)
    for (const [kind, c] of Object.entries(fetchChecksOf(r)))
      if (c.通过 === false) console.log(`      ✗ ${kind}: ${c.说明}`)
}
console.log("\n@reinsjs/brain clock()（与 Node 逐字比对）：")
for (const [名, r] of [
  ["最严档 2023，无 compat  ", old],
  ["严格档 2026，无 compat  ", strict],
  ["宽松档 nodejs_compat 开 ", compat],
]) {
  const c = r && !r.启动失败 ? clockCheckOf(r, clockExpected) : null
  console.log(
    `  ${名}: ${c ? (c.通过 === null ? "跳过" : c.通过 ? `通过（${c.说明}）` : `✗ ${c.说明}`) : r ? "启动/等待失败" : "未跑"}`,
  )
}
for (const [名, r] of [
  ["最严档", old],
  ["严格档", strict],
  ["宽松档", compat],
]) {
  const 自述 = r?.load?.body?.运行时自述
  if (自述)
    console.log(
      `  ${名}运行时面: process=${自述.process} Buffer=${自述.Buffer} node:fs=${JSON.stringify(自述.能否import_node_fs)} node:crypto=${JSON.stringify(自述.能否import_node_crypto)}`,
    )
}
console.log(`\n完整结果落盘：out.json`)
await writeFile(
  new URL("./out.json", HERE),
  JSON.stringify(
    {
      跑于: new Date().toISOString(),
      打了真API: live,
      clock核对: {
        最严档: old ? clockCheckOf(old, clockExpected) : null,
        严格档: strict ? clockCheckOf(strict, clockExpected) : null,
        宽松档: compat ? clockCheckOf(compat, clockExpected) : null,
      },
      fetch版核对: {
        最严档: old ? fetchChecksOf(old) : null,
        严格档: strict ? fetchChecksOf(strict) : null,
        宽松档: compat ? fetchChecksOf(compat) : null,
      },
      最严档: old,
      严格档: strict,
      宽松档: compat,
    },
    null,
    2,
  ),
)

// 失败细节直接打出来，省得再翻文件
for (const r of [old, strict, compat]) {
  if (!r) continue
  for (const [k, v] of Object.entries({
    load: r.load,
    clock: r.clock,
    mcp: r.mcp,
    fake: r.fake,
    live: r.live,
    liveOpenai: r.liveOpenai,
    fetchLoad: r.fetchLoad,
    fetchFake: r.fetchFake,
    fetchLiveChat: r.fetchLiveChat,
    fetchLiveAnthropic: r.fetchLiveAnthropic,
    fetchLiveResponses: r.fetchLiveResponses,
  })) {
    if (v && v.status !== 200)
      console.log(`\n【${r.label} ${k} 失败详情】\n${JSON.stringify(v.body, null, 2).slice(0, 2500)}`)
  }
}
