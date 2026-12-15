/**
 * dogfood agent：AdRate CLI 工具 + 全部脑子模块 + SQLite 存储 + 经网关的模型。
 *
 * 模型来源（`REINS_PROVIDER`）：`aireiter`（缺省，claude-opus-5）、`deepseek`（deepseek-v4-flash）或 `cloudflare`（官方 Anthropic 经 CF AI Gateway 透传，claude-sonnet-5-5，凭证 CF_AIG_TOKEN）；密钥从仓库根
 * `.env.local` 读（经 scripts/local-env.mjs：AIREITER_API_KEY / DEEPSEEK_API_KEY），也可用 ANTHROPIC_API_KEY 覆盖。`REINS_MODEL` 覆盖模型 id。
 *
 * 系统提示 = 角色与任务约定 + 技能菜单（两份 AdRate Agent Skill 的 name + description）；正文由模型用 `skill_read` 按需翻（S1）。
 * 2026-09-08 的版本把两份 Skill 全文（约 37k 字符）直接塞进系统提示——"框架替模型决定读什么"，是反面做法，现在改成第一个真实样本。
 *
 * 技能载体：`adrate skills install` 落到 ~/.agents/skills/<name>/SKILL.md 的只是一段"请运行 adrate skills read"的存根，
 * 正文只能从 CLI 的 `skills read` 拿（核实见 DECISIONS 2026-09-13）。所以这里不用 fsSkillSource 读磁盘，而是启动时问 CLI 一次，
 * 把头部 + 正文拼成 SKILL.md 预填进 inlineSkills——这也正是 Workers 上"把 SKILL.md bundle 成字符串"的用法。
 */
import { execFileSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { approval, budget, compact, handoff, inlineSkills, memory, perception, pins, skills, spill } from "@reinsjs/brain"
import { anthropic, anthropicMessages, deepseek } from "@reinsjs/lowering-fetch"
import { sqliteStores } from "@reinsjs/store-sqlite"
import { openSqlite } from "@reinsjs/store-sqlite/node"
import { createAgent } from "@reinsjs/agent"
import { cfGatewayBase, need } from "../../scripts/local-env.mjs"
import { advertiserId } from "./local.ts"
import { adrateTools } from "./tools.ts"

const here = (p: string) => new URL(p, import.meta.url)

function readKey(section: "aireiter" | "deepseek"): string {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY
  return need(section === "aireiter" ? "AIREITER_API_KEY" : "DEEPSEEK_API_KEY")
}

const provider = (process.env.REINS_PROVIDER ?? "aireiter") as "aireiter" | "deepseek" | "cloudflare"
const DEFAULT_MODEL = { aireiter: "claude-opus-5", deepseek: "deepseek-v4-flash", cloudflare: "claude-sonnet-5-5" } as const
const modelId = process.env.REINS_MODEL ?? DEFAULT_MODEL[provider]

/**
 * AdRate CLI 自带的 Agent Skills → 内联技能载体：`skills list --json` 给 name / description，`skills read --json` 给正文。
 * 任何一步失败都直接抛错、不启动：CLI 不在、未登录、旧版本不认 --json、正文为空，都不能让模型在"以为读过契约"的状态下开工
 * （发前审查抓到 `?? ""` 会把 read 失败吞成一份只有标题的技能）。
 */
function adrateSkills() {
  const cli = (...args: string[]) => {
    let raw: string
    try {
      raw = execFileSync("adrate", [...args, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    } catch (err) {
      throw new Error(
        `adrate ${args.join(" ")} 调用失败：确认已 npm install -g @adrate/cli && adrate skills install，且已 adrate auth login。原始错误：${(err as Error).message}`,
      )
    }
    try {
      return JSON.parse(raw) as {
        ok: boolean
        data: { skills?: { name: string; description: string }[]; content?: string }
      }
    } catch {
      throw new Error(`adrate ${args.join(" ")} 的输出不是 JSON（CLI 版本太旧不支持 --json？）：${raw.slice(0, 200)}`)
    }
  }
  const list = cli("skills", "list")
  if (!list.ok || !list.data.skills?.length) throw new Error("adrate skills list 没有返回技能；先 adrate skills install")
  const entries = list.data.skills.map(({ name, description }) => {
    const read = cli("skills", "read", name)
    if (!read.ok || !read.data.content) throw new Error(`adrate skills read ${name} 没有返回正文`)
    // 头部按 SKILL.md 规范拼：description 里的换行折成空格（解析侧不做 JSON 反转义，不能用 JSON.stringify 加引号）
    const oneLine = description.replace(/\s*\n\s*/g, " ").trim()
    return [name, `---\nname: ${name}\ndescription: ${oneLine}\n---\n\n${read.data.content}`] as const
  })
  return inlineSkills(Object.fromEntries(entries))
}

export const ADVERTISER_ID = advertiserId()

const ROLE = `你是 AdRate（TikTok 广告投放工具）的运营助手，替 Owner 完成需要很多步的广告账户操作。
工作方式：
- 只通过给你的工具操作 AdRate；每个工具返回 AdRate 的 JSON 信封，只有 ok === true 才算成功。
- 写操作（改状态、改预算、提交复制、规则增删改）会先经 Owner 审批再执行；被拒绝就换方案或如实汇报，不要重复提交同一意图。
- 幂等键由系统按每次调用自动生成并随结果返回；exitCode 4/5 时用返回的 idempotencyKey 走 commands_get / commands_resume 对账，绝不换键重发。
- 遇到 RATE_LIMITED / RESOURCE_BUSY 用 wait_seconds 等 Retry-After 再试，设定有限次数；DAILY_QUOTA_EXCEEDED 立即停止并汇报。
- 分页要按 meta.pagination 读到需要为止，不要凭一页下结论；报表里 null 是 N/A 不是 0。
- 长任务中要紧的中间结论（候选清单、已确认的 Command 终态、待办）用 pin 钉住，完成后给 Owner 一张简明汇总表。
- 用中文向 Owner 汇报，简短直接。
- AdRate 官方给 Agent 的操作契约以技能（Skills）形式提供，动手前先读相关技能并全文遵守。`

/**
 * 降级层用 fetch 版（0.2 起示例统一）。cloudflare 是官方 Anthropic 的透传（内置表有型号，凭证在 cf-aig-authorization 头、auth: "none"，与 examples/eval 同一套）。aireiter 走 Anthropic Messages 线：表外模型，baseUrl 给到协议根（其后接 /messages）、
 * 能力位手动声明，网关会丢中途 system 所以留 user 文本落点；DeepSeek 走官方 Chat Completions 直连（内置表有 deepseek-v4-flash，
 * reasoning_content 方言缺省开、中途 system 任意位置）。thinking 不在这里设：Opus 5 起厂商缺省 adaptive，DeepSeek 缺省就是 thinking 模式。
 */
const model =
  provider === "deepseek"
    ? deepseek(modelId, { apiKey: readKey("deepseek") })
    : provider === "cloudflare"
      ? anthropic(modelId, {
          apiKey: "",
          auth: "none",
          baseUrl: `${cfGatewayBase()}/anthropic/v1`,
          headers: { "cf-aig-authorization": `Bearer ${need("CF_AIG_TOKEN")}` },
        })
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

/**
 * 签名暂停状态（续跑凭据）的密钥。没设 REINS_SECRET 就每个进程随机一把并告警一次，不用写死的开发值
 * （照抄进宿主时，写死的值等于人人都能伪造续跑状态）。随机密钥下暂停状态只在本进程有效：run.ts 在同一进程里
 * 审批续跑没问题；数据库是持久的，换进程后旧的暂停续不上，只能对同一会话发新消息——要跨进程续跑就设 REINS_SECRET。
 */
function signingSecret(): string {
  const configured = process.env.REINS_SECRET
  if (configured) return configured
  console.warn(
    "REINS_SECRET is not set: using a random per-process secret. Paused runs cannot be resumed after a restart or on another instance; set REINS_SECRET to resume across processes.",
  )
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")
}

export const agent = createAgent({
  model,
  store: (() => {
    mkdirSync(fileURLToPath(here("./data/")), { recursive: true })
    return sqliteStores(openSqlite(fileURLToPath(here("./data/adrate.db"))))
  })(),
  tools: adrateTools(),
  systemPrompt: ROLE,
  sockets: [
    skills({ source: adrateSkills() }), // 菜单进系统提示；正文由模型 skill_read 按需翻，以 tool_result 进时间线
    perception({ limits: { toolCalls: 120, wallMs: 40 * 60_000 } }),
    handoff(), // onTurnEnd 第一个给意见的说了算：handoff 在 compact / budget 之前，否则 compact 停滞暂停会让"已交接"回执撒谎
    compact(),
    pins({ pins: [{ name: "advertiser", text: `本任务只操作测试广告主 ${ADVERTISER_ID}（可随意写，不会投出去）。` }] }),
    spill({ maxResultTokens: 6000, previewLines: 12 }),
    memory(),
    budget({ limits: { toolCalls: 120, wallMs: 40 * 60_000, totalTokens: 4_000_000 } }),
    approval({ unmatched: "byRisk" }), // 读放行、写先问人；放最后，判定的是真正要执行的入参
  ],
  maxTurns: 150,
  secret: signingSecret(),
})
