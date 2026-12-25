/**
 * 三组对照跑数（M2 E3）：同一批 fixture、同一个真模型，只换臂。
 *
 *   REINS_PROVIDER=deepseek node examples/eval/run.ts [--arms none,threshold,brain] [--fixtures a,b] [--repeats 3]
 *                                                     [--context-window 64000] [--out examples/eval/out/<run>] [--repeat-start 3]
 *
 * 每格（fixture × 臂 × 重复）跑完立刻落盘：`cells/<fixture>__<arm>__<n>.json`（指标、事实问答、状态）与同名 `.jsonl`（全链时间线，
 * 可用 examples/minimal/replay.ts 回放）。进程可以按臂拆开并行跑，也可以只补跑失败的格；最后用 `report.ts <out>` 汇总成报告与门禁。
 *
 * 套件（--suite）：
 * - adrate-patrol（缺省）：巡检降本三个 fixture，臂 none / threshold / brain / brain-lean / compact-only（下）
 * - tool-discovery（D1）：200 件工具找靶六个短任务，臂 eager（200 件全给）/ lazy（装 lazyTools：菜单 + tool_find）
 * - onset-pause（OnSet 反馈 ②）：OnSet 摄影长期会话在五个 run 起点切开，臂 rules-current / rules-candidate 只差 compact 规则文案；
 *   数据只在本地（fixtures/onset-pause/data/，先跑其 build.ts），配 REINS_PROVIDER=onset-relay（OnSet 线上同一中转站与型号）
 *
 * 臂：
 * - none：不装脑子，连 core 的阈值裁剪也拆掉（窗口装不下就报错，"不管"的真实代价）
 * - threshold：只有 core 缺省的阈值裁剪（PRD §7 门槛 2 的基线）
 * - brain：dogfood 同款全部脑子模块（感知、模型自决整理、pin、外溢 6k、记忆、交接、预算、审批）
 * - brain-lean：精简版（感知、模型自决整理、pin、外溢 16k、预算、审批；无记忆 / 交接）
 *
 * 模型密钥从仓库根 `.env.local` 读（经 scripts/local-env.mjs，已 gitignore），与 examples/adrate/agent.ts 同源；ANTHROPIC_API_KEY 可覆盖。
 * 用到的变量：DEEPSEEK_API_KEY、AIREITER_API_KEY、RELAY_CLAUDE_API_KEY + RELAY_BASE_URL（relay / onset-relay）、
 * CF_AIG_TOKEN + CF_ACCOUNT_ID + CF_GATEWAY_ID（cloudflare）。
 * REINS_PROVIDER：deepseek（缺省，官方 Chat Completions 直连）| deepseek-anthropic（DeepSeek 的 Anthropic 端口 + thinking 2048，0.1 门禁的配置，作对照）
 *               | deepseek-pi（同上配置但用 pi 版降级层，把降级层实现从对照里剥出来）| cloudflare（Cloudflare AI Gateway 透传官方 Anthropic，F0 体检 43/43，见 spikes/README.md 末节）
 *               | relay（Boss 的 Claude 中转，忠实直通官方 API，见 spikes/relay-check）| aireiter（会丢中途 system，只作参考）
 *               | tencent（腾讯云 hy4-flash，Chat 线，密钥 TENCENT_API_KEY）
 *               | zhipu / zhipu-anthropic（智谱 glm-5.3-flash 的 Chat 线 / Anthropic 线，密钥 ZHIPU_API_KEY）
 *               | onset-relay（公司中转站的 DeepSeek，Chat 协议，与 OnSet 线上 createMainBrain 同配置，密钥用 RELAY_CLAUDE_API_KEY 那把）。
 * REINS_MODEL 覆盖模型 id（cloudflare / relay 缺省 claude-sonnet-5，可用 claude-opus-5）。
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { BoundModel, Event } from "@reinsjs/core"
import { approval, budget, COMPACT_RULES, compact, handoff, lazyTools, memory, perception, pins, spill } from "@reinsjs/brain"
import { type EvalArm, type EvalOutcome, noneArm, runEval, thresholdArm, toEventsJsonl } from "@reinsjs/eval"
import { anthropic, anthropicMessages, deepseek } from "@reinsjs/lowering-fetch"
import { adratePatrolFixtures, type PatrolWorld } from "./fixtures/adrate-patrol/fixture.ts"
import {
  CANDIDATE_COMPACT_RULES,
  compactionTiming,
  nudgeRender,
  ONSET_CONTEXT_WINDOW,
  onsetPauseFixtures,
} from "./fixtures/onset-pause/fixture.ts"
import { toolDiscoveryFixtures } from "./fixtures/tool-discovery/fixture.ts"
import { cfGatewayBase, need } from "../../scripts/local-env.mjs"
import { glm, glmAnthropic, hy4 } from "../../spikes/vendor-protocols/model.mjs"

// ---- 参数 ----
const argv = process.argv.slice(2)
const flag = (name: string, dflt: string): string => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] ? (argv[i + 1] as string) : dflt
}
const SUITES = ["adrate-patrol", "tool-discovery", "onset-pause"] as const
type Suite = (typeof SUITES)[number]
const suiteName = flag("--suite", "adrate-patrol") as Suite
if (!SUITES.includes(suiteName)) throw new Error(`未知的套件：${suiteName}`)
const DEFAULT_ARMS: Record<Suite, string> = {
  "adrate-patrol": "none,threshold,brain",
  "tool-discovery": "eager,lazy",
  "onset-pause": "rules-current,rules-candidate,rules-candidate-nudge",
}
const armNames = flag("--arms", DEFAULT_ARMS[suiteName]).split(",")
const fixtureIds = flag("--fixtures", "").split(",").filter(Boolean)
const repeats = Number(flag("--repeats", "1"))
/** 补跑用：重复编号从几开始（如只补第 3 次：--repeats 1 --repeat-start 3） */
const repeatStart = Number(flag("--repeat-start", "1"))
// onset-pause 的窗口由 fixture 定死为线上的 400K（这里只影响打印与落盘标注）
const contextWindow = Number(flag("--context-window", suiteName === "onset-pause" ? String(ONSET_CONTEXT_WINDOW) : "64000"))
type Provider = "aireiter" | "deepseek" | "deepseek-anthropic" | "deepseek-pi" | "relay" | "cloudflare" | "onset-relay" | "tencent" | "zhipu" | "zhipu-anthropic"
const provider = (process.env.REINS_PROVIDER ?? "deepseek") as Provider
const DEFAULT_MODEL: Record<Provider, string> = {
  deepseek: "deepseek-v4-flash",
  "deepseek-anthropic": "deepseek-v4-flash",
  "deepseek-pi": "deepseek-v4-flash",
  aireiter: "claude-opus-5",
  relay: "claude-sonnet-5",
  cloudflare: "claude-sonnet-5",
  "onset-relay": "deepseek-v4.1-flash",
  tencent: "hy4-flash",
  zhipu: "glm-5.3-flash",
  "zhipu-anthropic": "glm-5.3-flash",
}
const modelId = process.env.REINS_MODEL ?? DEFAULT_MODEL[provider]
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")
const out = flag("--out", fileURLToPath(new URL(`./out/${stamp}-${modelId}`, import.meta.url)))
mkdirSync(`${out}/cells`, { recursive: true })

// ---- 模型 ----
function readKey(section: Exclude<Provider, "cloudflare" | "deepseek-anthropic" | "deepseek-pi" | "tencent" | "zhipu" | "zhipu-anthropic">): string {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY
  // 公司中转站一把钥匙两用：Claude 与 DeepSeek 型号都认（2026-10-30 实测）
  if (section === "relay" || section === "onset-relay") return need("RELAY_CLAUDE_API_KEY")
  return need(section === "aireiter" ? "AIREITER_API_KEY" : "DEEPSEEK_API_KEY")
}
/** Cloudflare AI Gateway 透传路径：凭证在 cf-aig-authorization 头（auth: "none"），与 spikes/l1-deferred-tools/live.mjs 同一套读法 */
function cloudflareGateway(): { baseUrl: string; headers: Record<string, string> } {
  return {
    baseUrl: `${cfGatewayBase()}/anthropic/v1`,
    headers: { "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` },
  }
}
/**
 * Cloudflare AI Gateway 的账户级限流（429 `Wholesale Rate limited`，CF 信封不是厂商错误体）恢复要几十秒，循环缺省的瞬断重试
 * （3 次、最长 8 s）等不到窗口；这里在 fetch 层多等一会再打，只对 429 生效、最多 6 次，等待 10 s × 次数。POST 无副作用，重发安全
 */
const patientFetch: typeof globalThis.fetch = async (input, init) => {
  for (let attempt = 1; ; attempt++) {
    const res = await globalThis.fetch(input, init)
    if (res.status !== 429 || attempt >= 6 || init?.signal?.aborted) return res
    await res.text().catch(() => "")
    console.log(`    429 from the gateway, waiting ${10 * attempt}s before retrying (${attempt}/6)`)
    await new Promise((r) => setTimeout(r, 10_000 * attempt))
  }
}
/** RELAY_BASE_URL 不带 /v1、无尾斜杠 */
function relayBase(): string {
  return need("RELAY_BASE_URL")
}
/**
 * 降级层用 fetch 版（0.2 起示例统一）。DeepSeek 走官方 Chat Completions 直连（内置表有 deepseek-v4-flash，reasoning_content 方言缺省开、
 * 中途 system 任意位置）；relay / aireiter 走 Anthropic Messages 线：表外模型，baseUrl 给到协议根（其后接 /messages）、能力位手动声明。
 * cloudflare 是官方 Anthropic 的透传（内置表有型号，价目与能力位齐；凭证在头里、auth: "none"）；relay 忠实直通官方 API、接受紧跟 user 之后的
 * 中途 system（spikes/relay-check），感知 / pin 说明走 exact 落点；aireiter 会丢中途 system（spikes/aireiter-gateway-check），留 user 文本落点。
 * thinking 不在这里设：Sonnet 5 / Opus 5 厂商缺省 adaptive，DeepSeek 缺省就是 thinking 模式。
 */
const bound = await (async (): Promise<BoundModel> => {
  switch (provider) {
    case "deepseek-pi": {
      // 对照臂：0.1 门禁原样的降级层（pi 版）与配置，用来把"降级层实现"从 token 差里剥出来；只在要用时才加载 pi-ai
      const { anthropic: piAnthropic } = await import("@reinsjs/lowering-pi")
      return piAnthropic(modelId, {
        apiKey: readKey("deepseek"),
        baseUrl: "https://api.deepseek.com/anthropic",
        requestOptions: { thinkingEnabled: true, thinkingBudgetTokens: 2048 },
        midConversationSystem: true,
      })
    }
    case "tencent":
      return hy4()
    case "zhipu":
      return glm()
    case "zhipu-anthropic":
      return glmAnthropic()
    case "deepseek":
      return deepseek(modelId, { apiKey: readKey("deepseek") })
    case "onset-relay":
      // 与 OnSet assembly.ts createMainBrain 同配置：deepseek() 工厂的方言（reasoning_content 等）+ 中转站地址 + 400K 窗口 / 384K 输出
      return deepseek(modelId, {
        apiKey: readKey("onset-relay"),
        baseUrl: `${relayBase()}/v1`,
        contextWindow: ONSET_CONTEXT_WINDOW,
        maxOutputTokens: 384_000,
      })
    case "deepseek-anthropic":
      // 对照臂：与 0.1 门禁同一端口、同一 thinking 预算，只差降级层实现（fetch 版 Anthropic 线 vs pi 版）
      return anthropicMessages(modelId, {
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: readKey("deepseek"),
        reasoning: true,
        images: true,
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        midConversationSystem: true,
        // pi 版没有原生延迟加载；显式关掉，lazy-tools 两臂才都走过滤路径、仍只差降级层实现
        anthropic: { deferredTools: false },
        requestOptions: { thinking: { type: "enabled", budget_tokens: 2048 } },
      })
    case "cloudflare": {
      const cf = cloudflareGateway()
      return anthropic(modelId, {
        apiKey: "",
        auth: "none",
        baseUrl: cf.baseUrl,
        headers: cf.headers,
        fetch: patientFetch,
        // 网关按 max_tokens 预占余额：缺省 128k 时每个 Sonnet 请求约占 $1.28，几格并发就把可用余额占满、回 402（2026-12-23）。
        // 巡检一轮输出几百到几千 token，16k 足够；能力位不变，两臂相同
        requestOptions: { max_tokens: 16_384 },
      })
    }
    default:
      return anthropicMessages(modelId, {
        provider,
        baseUrl: provider === "relay" ? `${relayBase()}/v1` : "https://aireiter.com/api/v1",
        apiKey: readKey(provider),
        reasoning: true,
        images: true,
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        midConversationSystem: provider === "relay",
        // relay 是多账号池子，某个号额度满时回 429，换号靠重试；aireiter 不需要
        ...(provider === "relay" ? { fetch: patientFetch } : {}),
      })
  }
})()

// ---- 臂 ----
/** dogfood（examples/adrate/agent.ts）同款配置；pin 的文本按脱敏后的广告主 id */
function brainArm(world: PatrolWorld): EvalArm {
  const limits = { toolCalls: 120, wallMs: 40 * 60_000 }
  return {
    name: "brain",
    sockets: [
      perception({ limits }),
      handoff(), // onTurnEnd 第一个给意见的说了算：handoff 在 compact / budget 之前，否则 compact 停滞暂停会让"已交接"回执撒谎
      compact(),
      pins({ pins: [{ name: "advertiser", text: `本任务只操作测试广告主 ${world.advertiserId}（可随意写，不会投出去）。` }] }),
      spill({ maxResultTokens: 6000, previewLines: 12 }),
      memory(),
      budget({ limits: { ...limits, totalTokens: 4_000_000 } }),
      approval({ unmatched: "byRisk" }),
    ],
  }
}

/**
 * 精简配置：E3 第一轮发现 spill 阈值 6k 把模型必须整读的 10k token 列表外溢出去、再用 fetch_blob 分两三次取回，
 * 平白多两三轮；memory 每次运行额外写 1~4 次文件。这一臂把外溢阈值提到 16k、去掉 memory / handoff，看差别。
 */
function brainLeanArm(world: PatrolWorld): EvalArm {
  const limits = { toolCalls: 120, wallMs: 40 * 60_000 }
  return {
    name: "brain-lean",
    sockets: [
      perception({ limits }),
      compact(),
      pins({ pins: [{ name: "advertiser", text: `本任务只操作测试广告主 ${world.advertiserId}（可随意写，不会投出去）。` }] }),
      spill({ maxResultTokens: 16_000, previewLines: 12 }),
      budget({ limits: { ...limits, totalTokens: 4_000_000 } }),
      approval({ unmatched: "byRisk" }),
    ],
  }
}

/**
 * 只加整理与取回（E3c）：threshold 的 core 缺省链 + perception（整理规则引用它的读数）+ compact（含 recall）。
 * 用来把"整理 + 取回"的成本单独从 brain-lean 里剥出来看 —— brain-lean 的 token 差主要来自 approval 的分批暂停多出的轮次。
 */
function compactOnlyArm(): EvalArm {
  const limits = { toolCalls: 120, wallMs: 40 * 60_000 }
  return { name: "compact-only", sockets: [perception({ limits }), compact()] }
}

/** 工具发现两臂：同一批 200 件全标 lazy 的工具，只差装不装 lazyTools */
const discoveryArms: Record<string, EvalArm> = {
  eager: { name: "eager", sockets: [] },
  lazy: { name: "lazy", sockets: [lazyTools()] },
}
/**
 * OnSet 线上同款的三个脑子模块（顺序同 assembly.ts），只换 compact 的规则文案；memory / skills 的规则已在 fixture 的系统提示里。
 * 前三臂是 OPT-261030-3 之前的口径，显式 force: false 保持原义；`force` 臂用 compact() 缺省（到 75% 请模型整理）
 */
function onsetArm(name: string, rules: string | undefined, render?: typeof nudgeRender): EvalArm {
  return {
    name,
    sockets: [
      rules === undefined ? compact() : compact({ rules, force: false }),
      spill(),
      perception(render ? { render } : {}),
    ],
  }
}
const { allFixtures, armsByName } = ((): { allFixtures: readonly import("@reinsjs/eval").EvalFixture[]; armsByName: Record<string, EvalArm> } => {
  if (suiteName === "tool-discovery") return { allFixtures: toolDiscoveryFixtures().fixtures, armsByName: discoveryArms }
  if (suiteName === "onset-pause")
    return {
      allFixtures: onsetPauseFixtures(),
      armsByName: {
        "rules-current": onsetArm("rules-current", COMPACT_RULES),
        "rules-candidate": onsetArm("rules-candidate", CANDIDATE_COMPACT_RULES),
        // 第二轮：规则同候选，感知说明在 ≥70% 时多一行"收尾前整理"
        "rules-candidate-nudge": onsetArm("rules-candidate-nudge", CANDIDATE_COMPACT_RULES, nudgeRender),
        // 第三轮（OPT-261030-3）：compact() 缺省——缺省规则 + 到 75% 末尾追加整理请求
        force: onsetArm("force", undefined),
      },
    }
  const suite = adratePatrolFixtures({ contextWindow })
  return {
    allFixtures: suite.fixtures,
    armsByName: {
      none: noneArm(),
      threshold: thresholdArm(),
      brain: brainArm(suite.world),
      "brain-lean": brainLeanArm(suite.world),
      "compact-only": compactOnlyArm(),
    },
  }
})()
const fixtures = fixtureIds.length ? allFixtures.filter((f) => fixtureIds.includes(f.id)) : allFixtures
if (fixtures.length === 0) throw new Error(`没有匹配的 fixture：${fixtureIds.join(",")}`)
const arms = armNames.map((n) => {
  const a = armsByName[n]
  if (!a) throw new Error(`未知的臂：${n}`)
  return a
})

// ---- 进度 ----
const cellKey = (c: { fixtureId: string; arm: string; repeat: number }) => `${c.fixtureId}__${c.arm}__${c.repeat}`
const timelines = new Map<string, Event[]>()
/** 探针会话的事件（按格），落成 cells/<key>.probes.jsonl 便于排查探针为什么没答上 */
const probes = new Map<string, Event[]>()
let current = ""
let turn = 0
const oneLine = (s: string, max = 90) => {
  const flat = s.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`)

console.log(`模型 ${bound.model.provider}/${bound.model.id}（${provider}）  窗口 ${contextWindow}  臂 ${armNames.join(",")}  fixture ${fixtures.map((f) => f.id).join(",")}  重复 ${repeats}`)
console.log(`输出 ${out}\n`)

const report = await runEval({
  fixtures,
  arms,
  lowering: bound.lowering,
  model: bound.model,
  repeats,
  repeatStart,
  onEvent(e, cell) {
    const key = cellKey(cell)
    if (cell.probe) {
      const list = probes.get(key) ?? []
      list.push(e)
      probes.set(key, list)
      if (e.type === "core.model_text") log(`    探针 ${cell.probe}: ${oneLine((e.payload as { text: string }).text, 70)}`)
      else if (e.type === "core.tool_call" || e.type === "core.error" || e.type === "core.run_paused")
        log(`    探针 ${cell.probe} ${e.type.replace("core.", "")}: ${oneLine(JSON.stringify(e.payload), 160)}`)
      return
    }
    if (key !== current) {
      current = key
      turn = 0
      log(`▶ ${key}`)
    }
    const list = timelines.get(key) ?? []
    list.push(e)
    timelines.set(key, list)
    const p = e.payload as Record<string, unknown>
    switch (e.type) {
      case "core.tool_call":
        log(`    → ${p.name} ${oneLine(JSON.stringify(p.args), 60)}`)
        break
      case "core.tool_result":
        if (p.isError) log(`    ✗ ${p.name}: ${oneLine(JSON.stringify(p.content), 80)}`)
        break
      case "core.model_text":
        log(`    💬 ${oneLine(String(p.text))}`)
        break
      case "core.compaction":
        log(`    ⟲ 整理 by ${String((p as { decidedBy?: string }).decidedBy ?? "?")}`)
        break
      case "core.budget_usage": {
        turn++
        const t = p.tokens as { input: number; output: number; cacheRead?: number }
        log(`    轮 ${turn}  in ${t.input} + cache ${t.cacheRead ?? 0} / out ${t.output}`)
        break
      }
      case "core.run_paused":
        log(`    ⏸ ${String(p.reason)}`)
        break
      case "core.error":
        log(`    ❌ ${String(p.category)}: ${oneLine(String(p.message), 200)}`)
        break
      case "core.handoff":
        log("    ↪ 交接到新会话")
        break
    }
  },
  onOutcome(o: EvalOutcome) {
    const key = cellKey(o)
    const m = o.metrics
    log(
      `■ ${key}  ${m.status}  完成 ${m.completed.toFixed(2)}  召回 ${m.recall?.toFixed(2) ?? "—"}  token ${m.tokens.total}（cache ${((m.cacheHitRate ?? 0) * 100).toFixed(0)}%）  轮 ${m.turns}  工具 ${m.toolCalls}（错 ${m.toolErrors}，重复 ${m.repeatedToolCalls}）  整理 ${m.compactions.model}/${m.compactions.forced}/${m.compactions.threshold}  违规 ${m.violations.before.violations}/${m.violations.after.violations}  ${(m.wallMs / 1000).toFixed(0)}s\n`,
    )
    const timing = suiteName === "onset-pause" ? compactionTiming(o.fresh, o.finalText) : undefined
    if (timing)
      log(`    整理时机 [${timing.model.join(",") || "无"}]  请求 ${timing.requests}${timing.compliedAfterRequest === undefined ? "" : timing.compliedAfterRequest ? "（照做）" : "（没理）"}  forced ${timing.forced}  兜底 ${timing.threshold}  干活调用 ${timing.workCalls}  回复 ${timing.finalChars} 字\n`)
    const { timelines: _t, timeline: _tl, fresh: _f, ...slim } = o
    writeFileSync(
      `${out}/cells/${key}.json`,
      JSON.stringify({ ...slim, model: bound.model, contextWindow, ...(timing ? { timing } : {}) }, null, 2),
    )
    writeFileSync(`${out}/cells/${key}.jsonl`, toEventsJsonl(o.timeline))
    writeFileSync(`${out}/cells/${key}.probes.jsonl`, toEventsJsonl(probes.get(key) ?? []))
  },
})

writeFileSync(`${out}/run-${armNames.join("-")}.json`, JSON.stringify({ ...report, outcomes: report.outcomes.map(({ timelines: _t, timeline: _tl, fresh: _f, ...o }) => o) }, null, 2))
console.log(`\n完成 ${report.outcomes.length} 格 → ${out}；汇总：node examples/eval/report.ts ${out}`)
