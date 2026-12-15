/**
 * 三个角色，一套 Postgres 存储。
 *
 * - `analyst`（数据分析师）：两个只读工具，看库存与周销量；记忆前缀 /roles/analyst/users/<principal>
 * - `writer`（文案）：一个只读工具（品牌语气指南）；记忆前缀 /roles/writer/users/<principal>
 * - `lead`（运营负责人，编排者）：工具表上只有两个专家 —— ask_analyst（父停子停）与 ask_writer（接力，不联停）；
 *   记忆前缀 /roles/lead/users/<principal>；只有它装 approval 模块（信任边界收在这一层）
 *
 * 三个角色共用同一个 EventLog / BlobStore / MemoryStore（同一张表），靠 memory 的 namespace 前缀隔离（技术方案 §9.6 三层里的第二层）；
 * 要按角色分表，把 `pgStores(client, { memoryTable: "analyst_memory" })` 各建一套即可（第一层）。角色不进事件、不进存储 —— 哪个角色
 * 由"哪个 createAgent"决定。
 *
 * 模型：REINS_PROVIDER=deepseek（缺省，deepseek-v4-flash）或 aireiter（claude-opus-5）；密钥从仓库根 `.env.local` 读
 * （经 scripts/local-env.mjs：DEEPSEEK_API_KEY / AIREITER_API_KEY），ANTHROPIC_API_KEY 可覆盖；REINS_MODEL 覆盖模型 id。存储：PGlite 文件库 data/team.pgdata（真 Postgres 换成 `new pg.Pool(...)` 传进去）。
 */
import { mkdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { PGlite } from "@electric-sql/pglite"
import { approval, budget, compact, memory, perception, pins } from "@reinsjs/brain"
import { anthropicMessages, deepseek } from "@reinsjs/lowering-fetch"
import { pgStores } from "@reinsjs/store-pg"
import { type Agent, createAgent, defineTool, type ToolContext } from "@reinsjs/agent"
import { need } from "../../scripts/local-env.mjs"
import { expertTool } from "./subagent-tool.ts"

const here = (p: string) => new URL(p, import.meta.url)

function readKey(section: "aireiter" | "deepseek"): string {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY
  return need(section === "aireiter" ? "AIREITER_API_KEY" : "DEEPSEEK_API_KEY")
}

const provider = (process.env.REINS_PROVIDER ?? "deepseek") as "aireiter" | "deepseek"
const modelId = process.env.REINS_MODEL ?? (provider === "deepseek" ? "deepseek-v4-flash" : "claude-opus-5")

/**
 * 降级层用 fetch 版（0.2 起示例统一）。aireiter 走 Anthropic Messages 线：表外模型，baseUrl 给到协议根（其后接 /messages）、
 * 能力位手动声明，网关会丢中途 system 所以留 user 文本落点；DeepSeek 走官方 Chat Completions 直连（内置表有 deepseek-v4-flash，
 * reasoning_content 方言缺省开、中途 system 任意位置）。thinking 不在这里设：Opus 5 起厂商缺省 adaptive，DeepSeek 缺省就是 thinking 模式。
 */
export const model =
  provider === "deepseek"
    ? deepseek(modelId, { apiKey: readKey("deepseek") })
    : anthropicMessages(modelId, {
        provider: "aireiter",
        baseUrl: "https://aireiter.com/api/v1",
        apiKey: readKey("aireiter"),
        reasoning: true,
        images: true,
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        midConversationSystem: false,
      })

// ---- 存储：一套，三个角色共用 ----
mkdirSync(fileURLToPath(here("./data/")), { recursive: true })
const pglite = new PGlite(fileURLToPath(here("./data/team.pgdata")))
export const store = await pgStores(pglite)
export async function closeStore(): Promise<void> {
  await pglite.close()
}

/**
 * 签名暂停状态（续跑凭据）的密钥。没设 REINS_SECRET 就每个进程随机一把并告警一次，不用写死的开发值
 * （照抄进宿主时，写死的值等于人人都能伪造续跑状态）。随机密钥下暂停状态只在本进程有效：
 * 本示例在同一进程里审批续跑；换进程只能对同一会话发新消息，不能续跑旧的暂停。
 */
function signingSecret(): string {
  const configured = process.env.REINS_SECRET
  if (configured) return configured
  console.warn(
    "REINS_SECRET is not set: using a random per-process secret. Paused runs cannot be resumed after a restart or on another instance; set REINS_SECRET to resume across processes.",
  )
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")
}
const secret = signingSecret()
/** 每个角色一块记忆，再按 principal 分用户：模型看到的永远是 /memories */
const roleMemory = (role: string) =>
  memory({ namespace: (ctx: ToolContext) => `/roles/${role}/users/${ctx.principal?.id ?? "anonymous"}` })
/** 专家共用的脑子：不装 approval（⑤，信任边界在 lead 的工具表上） */
const expertBrain = (role: string) => [
  perception(),
  compact(),
  pins(),
  roleMemory(role),
  budget({ limits: { turns: 12, toolCalls: 20 } }),
]

// ---- 数据与只读工具 ----
interface Catalog {
  asOf: string
  skus: { sku: string; name: string; stock: number; unitCost: number; weeklySales: number[] }[]
}
const catalog = (): Catalog => JSON.parse(readFileSync(here("./data/catalog.json"), "utf8")) as Catalog

const listSkus = defineTool<Record<string, never>>({
  name: "list_skus",
  description: "List every SKU with current stock units and unit cost. Sales history is a separate call.",
  inputSchema: { type: "object", properties: {} },
  risk: "low",
  execute: () => {
    const c = catalog()
    return { asOf: c.asOf, skus: c.skus.map(({ sku, name, stock, unitCost }) => ({ sku, name, stock, unitCost })) }
  },
})

const weeklySales = defineTool<{ sku: string }>({
  name: "weekly_sales",
  description: "Units sold per week for one SKU over the last 6 weeks, oldest first.",
  inputSchema: { type: "object", properties: { sku: { type: "string" } }, required: ["sku"] },
  risk: "low",
  validate(input) {
    const sku = (input as { sku?: unknown } | null)?.sku
    if (typeof sku !== "string") throw new Error("sku 必须是字符串")
    return { sku }
  },
  execute: ({ sku }) => {
    const item = catalog().skus.find((s) => s.sku === sku)
    if (!item) return { content: [{ type: "text", text: `unknown sku ${sku}` }], isError: true }
    return { sku, weeklySales: item.weeklySales, weeksOfStock: +(item.stock / Math.max(1, item.weeklySales.at(-1) ?? 1)).toFixed(1) }
  },
})

const brandVoice = defineTool<Record<string, never>>({
  name: "brand_voice",
  description: "The brand's copywriting guidelines. Read before writing any customer-facing copy.",
  inputSchema: { type: "object", properties: {} },
  risk: "low",
  execute: () => ({
    tone: "直接、克制、不喊口号；像懂行的朋友在推荐",
    rules: ["不用感叹号", "价格与折扣只说一次", "必须点明是清库存活动，不装成新品", "结尾给一个明确的行动"],
    maxChars: 80,
  }),
})

// ---- 两个专家 ----
export const analyst: Agent = createAgent({
  model,
  store,
  tools: [listSkus, weeklySales],
  systemPrompt: `You are a retail inventory analyst. Work only from the tools; do not invent numbers.
Be decisive: when asked to pick SKUs, pick them and say why in one line each (stock, weeks of stock at current pace, sales trend).
Answer in Chinese with a compact markdown table. No preamble.`,
  sockets: expertBrain("analyst"),
  secret,
})

export const writer: Agent = createAgent({
  model,
  store,
  tools: [brandVoice],
  systemPrompt: `You are the brand copywriter. Always read brand_voice first, then write exactly what was asked, within the character limit.
Return only the copy, in Chinese. No explanations.`,
  sockets: expertBrain("writer"),
  secret,
})

// ---- 编排者：工具表上只有两个专家 ----
export const lead: Agent = createAgent({
  model,
  store,
  tools: [
    // ① 分析是问答：父停子停
    expertTool({
      name: "ask_analyst",
      role: "analyst",
      agent: analyst,
      abort: "linked",
      description:
        "Ask the inventory analyst. They have live stock and 6-week sales data and will pick, rank or explain SKUs. Give a self-contained question.",
    }),
    // ① 文案是接力：父中止了文案也写完（结果仍落父日志，父才暂停）
    expertTool({
      name: "ask_writer",
      role: "writer",
      agent: writer,
      abort: "detached",
      description:
        "Ask the brand copywriter for customer-facing copy. Include everything they need (products, offer, length limit) — they see none of your conversation.",
    }),
  ],
  systemPrompt: `You are the operations lead of a small apparel brand. You do not analyse data or write copy yourself: delegate to ask_analyst and ask_writer, then assemble.
Each expert call returns JSON with childSessionId, status, answer and usage. If status is not "done", read detail and decide what to do; never retry the same call blindly.
Finish in Chinese with: (1) the analyst's SKU table, (2) the copy verbatim, (3) one line listing each expert's childSessionId and token usage.`,
  sockets: [
    perception(),
    compact(),
    pins(),
    roleMemory("lead"),
    budget({ limits: { turns: 10, toolCalls: 8 } }),
    // approval 放末尾，判定 rewrite 之后的真实入参。缺省 byRisk：两个专家工具 risk=low 直接放行；专家一旦有写工具，把 risk 提上去
    approval(),
  ],
  secret,
})

/** 回放脚本（examples/minimal/replay.ts --agent）要一个叫 agent 的导出：编排者 */
export const agent = lead
export const EXPERT_TOOL_NAMES: ReadonlySet<string> = new Set(["ask_analyst", "ask_writer"])
