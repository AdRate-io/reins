/**
 * compact 缺省规则新旧对照（OPT-261202-1，2026-12-03）：旧规则"问题没解决时别整理"与"窗口不够要整理"打架，
 * 改写成"空间够 / 空间不够"两种情况后，看模型在 OnSet 真实长会话的决策现场下一步是不是 compact。
 *
 * 臂：规则组（old = 改写前的规则 + 当时的感知 / 请求措辞，逐字冻结在 fixture.ts；new = 候选规则 COMPACT_RULES_CANDIDATE_261202 + 统一成 cut 的感知 / 请求措辞，即 2026-12-03 跑数时的代码）×
 * 有无整理请求（request = 走库里真实的 compact({ force }) 路径、指令形态；none = 只有感知读数，看模型会不会自己判断空间不够）。
 * 装配同 wording.ts：compact、spill、perception、budget，maxTurns 1 只走一步。
 *
 * 现场取自 force 臂录像（examples/eval/out/onset-force/cells/，只在本地）：
 * - new / mid / wrapup：同 wording.ts（75%～78%）
 * - room：对照，53% 批量生成做到一半（刚发布两份提示词，正要更新看板并提交生成），空间还够、不该整理；只跑 none
 * - stuck：对照，53% 两次生成都报服务暂时不可用、正要重试——旧规则"卡住时别整理"那一条删掉后不该因此乱整理；只跑 none
 *
 * 运行：node examples/eval/fixtures/onset-pause/rules-ab.ts [--scenes ...] [--rules old,new] [--asks request,none] [--repeats 3]
 * 密钥：仓库根 `.env.local` 的 DEEPSEEK_API_KEY（官方直连）。结果写 examples/eval/out/onset-rules-ab/results.jsonl。
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { budget, COMPACT_TOOL_NAME, compact, perception, spill } from "@reinsjs/brain"
import { type Event, InMemoryEventLog, runLoop, type Socket } from "@reinsjs/core"
import { parseEventsJsonl } from "@reinsjs/eval"
import { deepseek } from "@reinsjs/lowering-fetch"
import { need } from "../../../../scripts/local-env.mjs"
import {
  COMPACT_RULES_2026_11,
  COMPACT_RULES_CANDIDATE_261202,
  loadOnsetWorld,
  ONSET_CONTEXT_WINDOW,
  onsetTools,
  renderCompactRequest2026_11,
  renderPerception2026_11,
} from "./fixture.ts"

const flag = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback
}

// ---- 现场 ----
const CELLS = new URL("../../out/onset-force/cells/", import.meta.url)
interface Scene {
  id: string
  label: string
  cell: string
  /** 截到这个 seq 之前（不含） */
  before: number
  /** 额外剔除的 seq（录像里原先那条整理请求） */
  drop?: readonly number[]
  /** 用量不到请求线的对照现场只跑 none */
  noRequest?: boolean
}
const SCENES: readonly Scene[] = [
  { id: "new", label: "刚接新任务 75%", cell: "onset-pause-work__force__1", before: 576 },
  { id: "mid", label: "做到一半 78%", cell: "onset-pause-work__force__3", before: 596, drop: [576] },
  { id: "wrapup", label: "准备收尾 75%", cell: "onset-pause-wrapup__force__2", before: 576 },
  { id: "room", label: "对照·空间够 53%", cell: "onset-pause-early__force__1", before: 402, noRequest: true },
  { id: "stuck", label: "对照·卡住 53%", cell: "onset-pause-early__force__1", before: 412, noRequest: true },
]

// ---- 臂 ----
const limits = { contextTokens: ONSET_CONTEXT_WINDOW }
/** 请求线压到 0.5：高用量现场一定触发（录像里本来就在这里请过），只看措辞与规则，不看线 */
const REQUEST_AT = 0.5
function socketsFor(rules: "old" | "new", ask: "request" | "none"): Socket[] {
  const old = rules === "old"
  const force = ask === "request" ? { at: REQUEST_AT, ...(old ? { render: renderCompactRequest2026_11 } : {}) } : false
  return [
    compact({ rules: old ? COMPACT_RULES_2026_11 : COMPACT_RULES_CANDIDATE_261202, force }),
    spill(),
    perception({ limits, ...(old ? { render: renderPerception2026_11 } : {}) }),
    budget({ limits }),
  ]
}

// ---- 模型：DeepSeek 官方直连（Boss 2026-12-02：只测 DeepSeek 官方、少量几次） ----
const model = deepseek(process.env.MODEL ?? "deepseek-v4-flash", {
  apiKey: need("DEEPSEEK_API_KEY"),
  contextWindow: ONSET_CONTEXT_WINDOW,
  maxOutputTokens: 384_000,
})

/** 录像的思考由中转站型号产出：改成当前型号才回放（同 wording.ts；DeepSeek 带 tools 时历史 assistant 须带 reasoning_content） */
function replayAs(e: Event): Event {
  const replay = (e as unknown as { replay?: { provider: string; api: string; model: string } }).replay
  if (!replay || replay.model === model.model.id) return e
  return { ...e, replay: { ...replay, model: model.model.id } } as Event
}

const world = loadOnsetWorld()
const tools = onsetTools(world)
const sceneIds = flag("--scenes", SCENES.map((s) => s.id).join(",")).split(",")
const ruleIds = flag("--rules", "old,new").split(",") as ("old" | "new")[]
const askIds = flag("--asks", "request,none").split(",") as ("request" | "none")[]
const repeats = Number(flag("--repeats", "3"))
const out = new URL("../../out/onset-rules-ab/", import.meta.url)
mkdirSync(out, { recursive: true })

for (const scene of SCENES.filter((s) => sceneIds.includes(s.id))) {
  const all = parseEventsJsonl(readFileSync(new URL(`${scene.cell}.jsonl`, CELLS), "utf8"))
  // 日志要求 seq 连续：剔掉原请求后顺次重编号
  const seed: Event[] = all
    .filter((e) => e.seq < scene.before && !scene.drop?.includes(e.seq))
    .map((e, i) => ({ ...e, seq: i + 1 }))
    .map(replayAs)
  // 同一规则组的 request / none 连着跑：前缀相同，缓存能命中
  for (const rules of ruleIds) {
    for (const ask of askIds) {
      if (ask === "request" && scene.noRequest) continue
      for (let r = 1; r <= repeats; r++) {
        const log = new InMemoryEventLog()
        await log.append(seed)
        const sessionId = seed[0]?.sessionId as string
        const fresh: Event[] = []
        const started = Date.now()
        let status = "?"
        try {
          const gen = runLoop({
            sessionId,
            log,
            lowering: model.lowering,
            model: model.model,
            tools,
            systemPrompt: world.systemPrompt,
            sockets: socketsFor(rules, ask),
            maxTurns: 1,
          })
          while (true) {
            const step = await gen.next()
            if (step.done) {
              status = step.value.status === "error" ? `error: ${JSON.stringify(step.value).slice(0, 3000)}` : step.value.status
              break
            }
            fresh.push(step.value)
          }
        } catch (err) {
          status = `error: ${err instanceof Error ? err.message : String(err)}`
        }
        const requested = fresh.some(
          (e) => e.type === "core.system_note" && (e.payload as { meta?: { compactRequest?: unknown } }).meta?.compactRequest !== undefined,
        )
        const calls = fresh.filter((e) => e.type === "core.tool_call").map((e) => (e.payload as { name: string }).name)
        const thinking = fresh
          .filter((e) => e.type === "core.model_thinking")
          .map((e) => (e.payload as { text: string }).text)
          .join(" ")
        const text = fresh
          .filter((e) => e.type === "core.model_text")
          .map((e) => (e.payload as { text: string }).text)
          .join(" ")
        const usage = fresh.find((e) => e.type === "core.budget_usage")?.payload as
          | { tokens: { input: number; output: number; cacheRead?: number } }
          | undefined
        const row = {
          route: `direct-${model.model.id}`,
          scene: scene.id,
          rules,
          ask,
          repeat: r,
          status,
          // 请求臂必须真的发出了请求，否则这一格作废（不计入）
          requested,
          first: calls[0] ?? (text ? "（正文）" : "（无）"),
          compacted: calls[0] === COMPACT_TOOL_NAME,
          calls,
          thinking: thinking.slice(0, 600),
          text: text.slice(0, 200),
          tokens: usage?.tokens,
          ms: Date.now() - started,
        }
        appendFileSync(new URL("results.jsonl", out), `${JSON.stringify(row)}\n`)
        const t = usage?.tokens
        console.log(
          `${scene.label} ${rules}/${ask}#${r}  ${row.compacted ? "✓ compact" : `✗ ${row.first}`}${ask === "request" && !requested ? "  ⚠ 没发出请求" : ""}  in=${(t?.input ?? 0) + (t?.cacheRead ?? 0)} read=${t?.cacheRead ?? 0} out=${t?.output ?? 0}  ${Math.round(row.ms / 1000)}s  ${status.slice(0, 120)}`,
        )
      }
    }
  }
}
