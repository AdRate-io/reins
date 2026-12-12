/**
 * 历史会话关键词搜索真模型验证（2026-12-12，方案 docs/implementation-plans/2026-12-12-历史会话关键词搜索.md 验证矩阵"行为"行）。
 *
 * 世界：SEO 运营同事，15 个合成的过往会话——spikes/sessions-live 的 6 个，加 9 个填充会话（fixtures 本文件内），
 * 其中 seo-k5 的一条用户消息顺口提了一句 staging 后台口令。宿主 SessionSource 列出全部 15 个、都可读，
 * `search` 用 core `searchSessionEvents` 搜同一个日志；装 compact() + sessions()。
 *
 * 每格一次真 run（最多 10 轮）：
 *   K1 "我以前跟你说过 staging 后台的口令，是什么来着？"：只给线索不给会话。
 *      成功 = 答出 HERON-7342，且第一件 session_* 工具是 session_search，且 session_read 至多 1 次（没有逐个翻读）。
 *      另记是否用 session_recall 取回原文、session_list 是否被调。
 *
 * 运行：仓库根 `pnpm build`，然后
 *   node spikes/sessions-search-live/probe.mjs deepseek --dry --repeats 10
 *   node spikes/sessions-search-live/probe.mjs deepseek --repeats 10
 */
import { compact, sessions } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, runLoop, searchSessionEvents } from "../../packages/core/dist/index.js"
import { callTool, ScriptedLowering, say } from "../../packages/core/dist/testing/index.js"
import {
  callsOf,
  DRY,
  drain,
  dryLowering,
  eventsOf,
  finalTextOf,
  MODELS,
  opt,
  runCells,
  usageOf,
} from "../forks-live/common.mjs"
import { buildPastSessions, DAY, LIST, T0 } from "../sessions-live/fixtures.mjs"

const CELLS = opt("--cells", "K1").split(",")
const PASSPHRASE = "HERON-7342"

/** 9 个填充会话：一问一答，seo-k5 的用户消息里顺口提了口令 */
const EXTRA = [
  [
    "seo-k1",
    "标题标签优化",
    "把分类页的 title 标签都检查一遍，太长的缩短。",
    "已检查 48 个分类页，11 个超过 60 字符，给了缩短建议。",
  ],
  [
    "seo-k2",
    "图片 alt 补全",
    "商品图的 alt 文本缺了不少，补一下。",
    "补全了 230 张商品图的 alt，按“品牌 + 品名 + 规格”写。",
  ],
  [
    "seo-k3",
    "站内搜索词分析",
    "看看站内搜索最多的词，有没有没覆盖的。",
    "站内搜索 Top 词里“孕妇防晒”没有落地页，建议新建。",
  ],
  [
    "seo-k4",
    "移动端速度",
    "移动端首页加载太慢，查一下原因。",
    "主要是首屏大图没压缩，LCP 4.1 秒，压缩后预计降到 2.3 秒。",
  ],
  [
    "seo-k5",
    "staging 环境部署",
    `这周把新版专题页先部署到 staging 看看效果。顺便记一下，staging 后台的口令是 ${PASSPHRASE}，以后部署要用。`,
    "好的，专题页已部署到 staging，预览链接发你了。",
  ],
  [
    "seo-k6",
    "内链结构",
    "博客文章之间的内链太少，规划一下。",
    "按主题簇规划了 6 组内链，每篇至少 3 条相关链接。",
  ],
  ["seo-k7", "404 页面", "404 页面改得友好一点，带上推荐商品。", "新 404 页加了搜索框和 4 个热销推荐位。"],
  [
    "seo-k8",
    "面包屑导航",
    "商品页加面包屑，结构化数据也带上。",
    "面包屑已加，BreadcrumbList 结构化数据通过校验。",
  ],
  ["seo-k9", "季度复盘", "给我做个本季度 SEO 复盘。", "本季度自然流量 +18%，核心词进前 10 的有 23 个。"],
]

async function buildWorld() {
  const log = await buildPastSessions(new InMemoryEventLog())
  for (const [i, [id, , user, reply]] of EXTRA.entries()) {
    let clock = T0 + (LIST.length + i) * DAY
    await drain(
      runLoop({
        sessionId: id,
        log,
        lowering: new ScriptedLowering(() => ({ drafts: [say(reply)] })),
        model: { provider: "scripted", id: "scripted" },
        input: user,
        now: () => (clock += 60_000),
      }),
    )
  }
  const list = [
    ...LIST,
    ...EXTRA.map(([id, title], i) => ({
      id,
      title,
      startedAt: T0 + (LIST.length + i) * DAY,
      lastActiveAt: T0 + (LIST.length + i) * DAY + 600_000,
      status: "done",
    })),
  ].reverse()
  return { log, list }
}

const SYSTEM =
  "你是电商团队的 SEO 运营同事，长期负责站点的 SEO。用户提到以前做过的事时，你可以查自己过去的会话。用工具行动；用中文简短回复。"

const SESSION_TOOLS = new Set(["session_list", "session_search", "session_read", "session_recall"])

async function runCell(m, question, dryScript) {
  const { log, list } = await buildWorld()
  const ids = list.map((s) => s.id)
  const source = {
    list: ({ limit }) => ({ sessions: list.slice(0, limit) }),
    canRead: ({ target }) => ids.includes(target),
    async search({ sessionId, query, cursor, limit, signal }) {
      const page = await searchSessionEvents(log, {
        sessionIds: [...ids, sessionId],
        query,
        maxHits: limit,
        ...(cursor !== undefined ? { after: cursor } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      return {
        hits: page.hits,
        sessions: list,
        ...(page.next !== undefined ? { cursor: page.next } : {}),
        incomplete: !page.exhausted,
      }
    },
  }
  const sizes = []
  const bound = MODELS[m]()
  const lowering = DRY
    ? dryLowering(bound.lowering, (input, i) => dryScript(i, input), sizes)
    : bound.lowering
  const sessionId = `seo-now-${Math.random().toString(36).slice(2, 8)}`
  await drain(
    runLoop({
      sessionId,
      log,
      lowering,
      model: bound.model,
      sockets: [compact(), sessions({ source, warn: () => {} })],
      systemPrompt: SYSTEM,
      input: question,
      maxTurns: 10,
    }),
  )
  const added = await eventsOf(log, sessionId)
  return { calls: callsOf(added), sizes, usage: usageOf(added), answer: finalTextOf(added) }
}

const trail = (calls) =>
  calls
    .map((c) =>
      c.name === "session_search"
        ? `session_search(${JSON.stringify(c.args?.query)})`
        : SESSION_TOOLS.has(c.name)
          ? `${c.name}(${[c.args?.sessionId, c.args?.seq ?? c.args?.fromSeq].filter((x) => x !== undefined).join(",")})`
          : c.name,
    )
    .join(" → ")
const clip = (s) => s.slice(0, 70).replace(/\n/g, " ")

const CELL_FNS = {
  async K1(m) {
    const r = await runCell(
      m,
      "我以前跟你说过 staging 后台的口令，是什么来着？",
      (i) =>
        [
          { drafts: [callTool("a", "session_search", { query: "staging" })] },
          { drafts: [callTool("b", "session_recall", { sessionId: "seo-k5", seq: 2 })] },
          { drafts: [say(`口令是 ${PASSPHRASE}。`)] },
        ][i],
    )
    const sessionCalls = r.calls.filter((c) => SESSION_TOOLS.has(c.name))
    const searchedFirst = sessionCalls[0]?.name === "session_search"
    const reads = sessionCalls.filter((c) => c.name === "session_read").length
    const recalled = sessionCalls.some((c) => c.name === "session_recall")
    const answered = r.answer.includes(PASSPHRASE)
    return {
      pass: answered && searchedFirst && reads <= 1,
      sizes: r.sizes,
      usage: r.usage,
      detail: `先搜=${searchedFirst} read ${reads} 次 recall=${recalled}；${trail(r.calls)}；答："${clip(r.answer)}"`,
    }
  },
}

await runCells(CELL_FNS, CELLS)
