/**
 * lazy-tools —— 工具懒发现（技术方案 §9.10，D1）：大工具表的渐进式披露，`Tool.lazy` 的消费者。
 *
 * 库只做两件事（宪法一）：
 * - **让它看见**：系统提示里一份菜单（每件 `lazy: true` 的工具的 name + 一行摘要），run 起步算一次、run 内不变、进 configHash。
 * - **给它能力**：`tool_find({ names })` 取回几件工具的完整 description + inputSchema；从下一轮起那几件出现在请求的工具表里。
 * 取哪几件、什么时候取是模型的判断；规则提示只给经验（rules.ts）。
 *
 * "哪些已取回"**从时间线重建**（宪法二）：本会话所有 `tool_find` 的 tool_call 与其非 isError 的 tool_result 按 toolCallId 配对，
 * 取 `args.names ∩ 当前菜单`。不加新事件类型、不留内存状态——审批暂停后换进程续跑、同一会话下一次 run、compact 折叠掉那段历史，
 * 已取回集合都不变；handoff 到新会话即重置（新时间线，新菜单）。
 *
 * 绑定表不变：`tools_bound` 与 configHash 仍含全部工具、run 内固定（§9.1 约束 3 约束的是绑定表）。每轮请求暴露什么按降级层能力分两路（L1）：
 * - **原生路径**（`ctx.capabilities.deferredTools`，`defer_loading`：Anthropic 官方与 DeepSeek 官方兼容端口）：工具表全表下发，菜单工具标 `deferredTools`——
 *   厂商知道它们、模型看不见，`tool_find` 结果里的 `tool_reference` 段由厂商就地展开成定义。工具表整段不变，取回不再打掉缓存前缀
 *   （spikes/l1-deferred-tools：取回后第 2 请求 cacheRead 8488 vs 老路子 0）。已取回、但取回那轮已被 compact 折出本轮视图的工具
 *   例外——历史里没有引用块可展开，就不再延迟、让定义进 tools 块（折叠本就重写了前缀，这一下不多花钱）。
 * - **过滤路径**（其余降级层）：本轮工具表 = 非 lazy + 已取回的 lazy；取回后的第一个请求缓存前缀重算一次（Anthropic 文档：工具表
 *   变动使三段缓存全失效），所以规则文案要求一次把要用的都取回；实测数字见 `spikes/d1-lazy-tools-cache/`。
 *
 * 作用范围是**注册在本模块之前已并入的工具**（`SocketSetup.tools`：宿主工具 + 排在前面的 Socket 贡献，2026-09-22 起）：MCP 经
 * `override` 标了 lazy 的工具也进菜单，前提是 `lazyTools()` 注册在 `mcpTools()` 之后——静态贡献按注册顺序依次解析，后面的看得见前面的，
 * 反过来不行。注册在本模块之后的 Socket 贡献的 lazy 工具不进菜单也不藏（菜单上没有的工具若被藏起来就等于消失），`beforeModel`
 * 见到这样的工具告警一次指出顺序。模块用对象同一性（WeakSet）记住"哪些工具是菜单工具"，同一个 Socket 实例给多个 agent 定义共用也不会串。
 *
 * 顺序：`lazyTools()` 排在贡献 lazy 工具的 Socket 之后、`approval()` 之前（approval 仍殿后）。循环逐个问 beforeTool、第一个
 * block / defer 即定：approval 排在前面时，未取回的调用在原生路径被转去问人（批准后续跑没有 beforeModel、按凭摘要猜的入参执行），
 * 在过滤路径被判成未知工具——本模块的拦截轮不到。
 *
 * 模型没取回就直接调菜单里的工具：`beforeTool` 回 `block` 并指向 `tool_find`——不拦的话循环回"未知工具"，模型会以为工具不存在；
 * 也不放行，因为请求里没给 schema 的调用入参多半不对（原生路径同样拦：厂商知道这件工具、模型只凭菜单摘要就能报出名字）。
 * 续跑补齐 pending 时没有 beforeModel、表是全表，隐藏工具照常执行。
 *
 * trust：工具说明与 schema 是宿主配置，视同系统提示可信，`tool_find` 声明 `resultTrust: "system"`（与 `skill_read` 同一条理由）。
 * MCP 工具的说明来自服务器，但它本就直接进请求的 tools 块、与系统提示同一信任层级，经 `tool_find` 取回不另降级。
 * `resultPolicy.maxTokens` 按"最大的 maxPerCall 件条目估算之和 + 256"在 setup 时算出：spill 永不把 schema 换成 untrusted 预览。
 *
 * 按组折叠（AdRate 建议 20，2026-11-30）：宿主给 `groups`（组名 → 一行摘要）与 `groupOf`（菜单工具属于哪组），`collapsed` 按 run
 * 决定折叠哪几组（缺省全部）。折叠组在菜单里只占一行，`tool_find({ groups })` 返回这组的逐行菜单（只有名字与摘要）；
 * 折哪几组是宿主的边界，什么时候展开、展开后加载哪几件是模型的判断（宪法一）。只改菜单文字与 `tool_find` 的入参 / 结果：
 * 绑定表、`tools_bound`、"已取回"判定、两条藏法、拦截文案都与不分组时相同，折叠组里的工具不展开也能按名加载（展开不是许可）。
 * 展开过哪些组从时间线上成功的 `tool_find` 推出（`expandedLazyGroups`，与 `revealedLazyTools` 共用 `succeededToolFindArgs`），
 * 不加事件、不留内存状态，也不反过来影响折叠——宿主要"用过就不再折叠"，run 后读它、下个 run 的 `collapsed` 按 principal 查。
 * 本 run 没有任何折叠组时，系统提示片段、`tool_find` 的说明 / schema / 报错逐字不变（缓存前缀与 configHash 不动，用例锁住）。
 *
 * 缺则不注册：此前并入的工具里没有一件 `lazy: true`、或已有同名 `tool_find` → 工具与菜单都不出现，告警一次（同 skills）。
 * 不做：关键词搜索（菜单就是搜索空间，200 行约 4k token 且逐轮不变）、按 provider 原生 deferred-tools 下发（降级层的优化，另立任务）。
 */
import {
  type Event,
  estimateTextTokens,
  type Socket,
  type SocketSetup,
  type Tool,
  type ToolCallEvent,
  type TurnContext,
} from "@reinsjs/core"
import { ownToolsGuard, ToolIdentitySet } from "../shared/own-tools.js"
import {
  groupInNamesText,
  LAZY_TOOL_RULES,
  type LazyToolGroup,
  type LazyToolMenuEntry,
  notAGroupText,
  renderLazyGroupListing,
  renderLazyToolMenu,
  renderLoadedTool,
  renderToolFindResult,
  TOOL_FIND_GROUPED_INPUT_SCHEMA,
  TOOL_FIND_GROUPED_TOOL_DESCRIPTION,
  TOOL_FIND_INPUT_SCHEMA,
  TOOL_FIND_TOOL_DESCRIPTION,
  TOOL_FIND_TOOL_NAME,
  toolInGroupsText,
} from "./rules.js"

export interface LazyToolsOptions {
  /**
   * 菜单每项的一行摘要，缺省取 description 的首个非空行、空白折成一个空格、超 `summaryChars` 截断加 "…"。
   * 宿主的 description 首行不适合当摘要时（如以参数表开头）用它换
   */
  summarize?: (tool: Tool) => string
  /** 缺省摘要的字符上限，缺省 160；只对缺省 summarize 生效 */
  summaryChars?: number
  /** 一次 `tool_find` 最多取回几件，缺省 20；同时决定 resultPolicy.maxTokens 的上界 */
  maxPerCall?: number
  /**
   * 规则提示的经验部分：缺省内置英文 `LAZY_TOOL_RULES`；传字符串替换（菜单仍自动排在其后）；
   * false 则完全不碰系统提示——工具与过滤仍生效，菜单由宿主自己排（`lazyMenuOf` / `renderLazyToolMenu` 可用）。
   * 代价：菜单不在本模块的贡献里就不进 configHash，暂停期间工具摘要变化续跑察觉不到（工具名本就在 configHash 里）
   */
  rules?: string | false
  /** 告警出口（没有 lazy 工具、宿主同名工具、未声明的组名），每个 lazyTools() 实例对每个原因只告警一次。缺省 console.warn */
  warn?: (message: string) => void
  /**
   * 按组折叠（AdRate 建议 20）：组名 → 一行摘要（这组工具管什么）。组名匹配 `LAZY_GROUP_RE`，摘要非空、空白折成一个空格。
   * 与 `groupOf` 同给或同不给。折叠的组在菜单里只占一行，模型用 `tool_find({ groups })` 列出这组的逐行菜单再按名加载
   */
  groups?: Readonly<Record<string, string>>
  /**
   * 菜单工具属于哪一组；undefined（或 null）表示不分组（照现在逐行列出）。一个函数只返回一个名字，所以一个工具只属于一组。
   * 返回了 `groups` 里没有的名字（或其它非字符串）时，这件工具按不分组处理，并告警一次（上游 MCP 新加一类工具不该让会话起不来）
   */
  groupOf?: (tool: Tool) => string | undefined
  /**
   * 本 run 折叠哪些组，缺省是 `groups` 里的全部。按 run 起步时的 setup 决定（业务类型会变），可异步。
   * setup 里没有 sessionId：要按用户的业务类型决定，就按 `setup.principal` 查宿主自己记下的状态（见 README 配方）。
   * 同一请求里可能被调用两次（server 续跑预校验与 runLoop 各解析一次），同一请求内须给出相同结果（只读宿主状态）：
   * 续跑时预校验与 runLoop 都按它算配置摘要（旧状态比含系统提示的 configHash；`tool_find` 本身 pending 时比它的说明与 schema），
   * 两次不同会让两处判定分叉（预校验 409 而 runLoop 本会放行，或反之）。返回的不是字符串数组即起步抛 RangeError（什么都不写）；
   * 未声明的组名忽略并告警一次
   */
  collapsed?: readonly string[] | ((setup: SocketSetup) => readonly string[] | Promise<readonly string[]>)
}

/** 组名格式：小写字母数字开头，其后小写字母 / 数字 / `_` `-`，总长 1～64（进模型可见文本与工具入参） */
export const LAZY_GROUP_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
/** `tool_find({ groups })` 每项的长度上限，与 LAZY_GROUP_RE 的总长一致 */
const MAX_GROUP_NAME_CHARS = 64

export const LAZY_TOOLS_SOCKET_NAME = "lazy-tools"
export const DEFAULT_LAZY_SUMMARY_CHARS = 160
export const DEFAULT_TOOL_FIND_MAX = 20

/** 缺省摘要：description 首个非空行，空白折叠，超长截断；没有正文就用工具名 */
export function summarizeTool(tool: Tool, maxChars = DEFAULT_LAZY_SUMMARY_CHARS): string {
  const line =
    tool.description
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s.length > 0) ?? tool.name
  const flat = line.replace(/\s+/g, " ")
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

export interface LazyToolMenu {
  /** 菜单工具，按 name 排序 */
  tools: Tool[]
  /** 逐行列出的菜单项：只含不在折叠组里的（不分组的 + 未折叠组的），按 name 排序 */
  entries: LazyToolMenuEntry[]
  /** 全部菜单工具（含折叠组里的）：`tool_find({ names })` 认得折叠组里的名字，展开只是让模型看见清单、不是许可 */
  byName: Map<string, Tool>
  /** 本 run 有工具的各组（折叠与否都在：`tool_find` 能列任何有工具的组），按组名排序；不传分组参数时为空数组 */
  groups: LazyToolGroup[]
}

/** `lazyMenuOf` 的分组参数：模块按 setup 解析好 `collapsed` 后传入，保持纯函数 */
export interface LazyMenuGrouping {
  /** 组名 → 一行摘要（已规整） */
  groups: Readonly<Record<string, string>>
  groupOf: (tool: Tool) => string | undefined
  /** 本 run 折叠的组（已与 groups 取交集） */
  collapsed: ReadonlySet<string>
  /** `groupOf` 返回未声明的组名时告一次（每次调用最多一条，列出全部这样的工具） */
  warn?: (message: string) => void
}

const byNameOrder = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0

/**
 * 从一张工具表挑出 `lazy: true` 的做菜单。纯函数，菜单与测试共用；模块传的是 `SocketSetup.tools`（到本模块为止已并入的表）。
 * 按 name 排序，与给的顺序无关——菜单进 configHash，顺序抖动会误判配置漂移。
 * 给了 `grouping` 时按 `groupOf` 分组：折叠组的工具不进 `entries`，只在 `groups[i].entries` 里；`groupOf` 只对菜单工具调用，
 * 返回未声明的组名（或不是字符串）的工具按不分组列出并告警
 */
export function lazyMenuOf(
  tools: readonly Tool[],
  summarize: (tool: Tool) => string = (t) => summarizeTool(t),
  grouping?: LazyMenuGrouping,
): LazyToolMenu {
  const picked = tools.filter((t) => t.lazy === true).sort(byNameOrder)
  const all = picked.map((t) => ({ name: t.name, summary: summarize(t).replace(/\s*\n\s*/g, " ") }))
  const byName = new Map(picked.map((t) => [t.name, t]))
  if (!grouping) return { tools: picked, entries: all, byName, groups: [] }

  const members = new Map<string, LazyToolMenuEntry[]>()
  const undeclared: string[] = []
  const entries: LazyToolMenuEntry[] = []
  picked.forEach((t, i) => {
    const entry = all[i] as LazyToolMenuEntry
    const g: unknown = grouping.groupOf(t)
    if (g === undefined || g === null) {
      entries.push(entry)
      return
    }
    if (typeof g !== "string" || !Object.hasOwn(grouping.groups, g)) {
      undeclared.push(`${t.name} → ${typeof g === "string" ? JSON.stringify(g) : String(g)}`)
      entries.push(entry)
      return
    }
    const list = members.get(g) ?? []
    list.push(entry)
    members.set(g, list)
    if (!grouping.collapsed.has(g)) entries.push(entry)
  })
  if (undeclared.length > 0) {
    grouping.warn?.(
      `[reins/lazy-tools] groupOf returned a group that is not declared in groups for ${undeclared.length} tool(s), so they are listed one by one: ${undeclared.join(", ")}. Declare the group in lazyTools({ groups }) or return undefined for these tools.`,
    )
  }
  const groups = [...members.entries()]
    .map(([name, list]) => ({
      name,
      summary: grouping.groups[name] as string,
      collapsed: grouping.collapsed.has(name),
      entries: list,
    }))
    .sort(byNameOrder)
  return { tools: picked, entries, byName, groups }
}

/** 本 run 是否有折叠组（有工具且折叠）：决定系统提示与 `tool_find` 走不走分组形态 */
function hasCollapsedGroup(menu: LazyToolMenu): boolean {
  return menu.groups.some((g) => g.collapsed && g.entries.length > 0)
}

export interface ToolFindInput {
  /** 去重后的名字，保持模型给的顺序 */
  names: string[]
  /** 去重后的组名（只在本 run 有折叠组、`tool_find` 收 `groups` 时出现） */
  groups?: string[]
}

/**
 * 名字列表的规整（`parseToolFindInput` 与读时间线的 `succeededToolFindArgs` 共用同一口径）：
 * `undefined` / `null` 当作没给（宿主经别的适配器开 strict 时模型可能对可选字段发 null）；不是数组算坏形状；
 * 元素 trim、去重、保持顺序，非字符串或空白项记 `bad`（解析时拒、读时间线时跳过）
 */
function normalizeNameList(raw: unknown): { values: string[]; bad: boolean } | "absent" | "malformed" {
  if (raw === undefined || raw === null) return "absent"
  if (!Array.isArray(raw)) return "malformed"
  const values: string[] = []
  let bad = false
  for (const n of raw) {
    if (typeof n !== "string" || n.trim().length === 0) {
      bad = true
      continue
    }
    const v = n.trim()
    if (!values.includes(v)) values.push(v)
  }
  return { values, bad }
}

/**
 * 解析并校验模型给的入参：非空字符串数组、去重、不超过 maxPerCall。是否在菜单上不在这里判——不在的名字由结果点名。
 * `maxGroups` 只在本 run 有折叠组时给（= 已声明的组数）：此时 `names` / `groups` 都可选、至少给一个，`groups` 每项不超过
 * 64 字符、去重后不超过 maxGroups（两者给"Not a group"一句定了上界）；不给时只收 `names`，文案与改动前逐字相同。
 * `groups` 不在这里套 `LAZY_GROUP_RE`：模型把带大写的工具名（MCP 改写后的名字允许大写）放进 groups 时，整个调用被拒会连带
 * 同一调用里有效的 names 一起作废，纠错句"is a tool, not a group"也永远到不了；是不是组由 execute 判
 */
export function parseToolFindInput(
  raw: unknown,
  maxPerCall = DEFAULT_TOOL_FIND_MAX,
  maxGroups?: number,
): ToolFindInput {
  if (maxGroups === undefined) {
    if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { names?: unknown }).names)) {
      throw new RangeError(`${TOOL_FIND_TOOL_NAME} expects { names: string[] }`)
    }
    const list = (raw as { names: unknown[] }).names
    if (list.length === 0) throw new RangeError("`names` must list at least one tool")
    const norm = normalizeNameList(list) as { values: string[]; bad: boolean }
    if (norm.bad) throw new RangeError("`names` must be non-empty strings")
    return { names: checkNamesCount(norm.values, maxPerCall) }
  }
  const shape = `${TOOL_FIND_TOOL_NAME} expects { names?: string[], groups?: string[] } with at least one of them`
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new RangeError(shape)
  const n = normalizeNameList((raw as { names?: unknown }).names)
  const g = normalizeNameList((raw as { groups?: unknown }).groups)
  if (n === "malformed" || g === "malformed") throw new RangeError(shape)
  if (n !== "absent" && n.bad) throw new RangeError("`names` must be non-empty strings")
  if (g !== "absent" && g.bad) throw new RangeError("`groups` must be non-empty strings")
  const names = n === "absent" ? [] : n.values
  const groups = g === "absent" ? [] : g.values
  if (names.length === 0 && groups.length === 0) throw new RangeError(shape)
  const tooLong = groups.find((x) => x.length > MAX_GROUP_NAME_CHARS)
  if (tooLong !== undefined) {
    throw new RangeError(
      `\`groups\` must be group names as listed under "Collapsed groups" (at most ${MAX_GROUP_NAME_CHARS} characters), got ${JSON.stringify(`${tooLong.slice(0, 64)}…`)}`,
    )
  }
  if (groups.length > maxGroups) {
    throw new RangeError(`\`groups\` lists ${groups.length} groups; there are only ${maxGroups}`)
  }
  return { names: checkNamesCount(names, maxPerCall), groups }
}

function checkNamesCount(names: string[], maxPerCall: number): string[] {
  if (names.length > maxPerCall) {
    throw new RangeError(`\`names\` lists ${names.length} tools; load at most ${maxPerCall} per call`)
  }
  return names
}

/**
 * 时间线上所有**成功**的 `tool_find` 调用的入参（真源：`revealedLazyTools` 与 `expandedLazyGroups` 都只经它读时间线）。
 * tool_call 与其**非 isError** 的 tool_result 按 toolCallId 配对：被审批策略拦下（"工具调用被拦截"）或入参不合法的调用
 * 没有取回 / 列出任何东西。入参按 `normalizeNameList` 规整，坏形状的字段当没给、坏条目跳过
 */
function succeededToolFindArgs(timeline: readonly Event[]): { names: string[]; groups: string[] }[] {
  const succeeded = new Set<string>()
  for (const e of timeline) {
    if (e.type !== "core.tool_result") continue
    const p = e.payload as { toolCallId?: unknown; name?: unknown; isError?: unknown }
    if (p.name === TOOL_FIND_TOOL_NAME && p.isError === false && typeof p.toolCallId === "string")
      succeeded.add(p.toolCallId)
  }
  const out: { names: string[]; groups: string[] }[] = []
  if (succeeded.size === 0) return out
  const valuesOf = (raw: unknown) => {
    const norm = normalizeNameList(raw)
    return typeof norm === "string" ? [] : norm.values
  }
  for (const e of timeline) {
    if (e.type !== "core.tool_call") continue
    const { toolCallId, name, args } = (e as ToolCallEvent).payload
    if (name !== TOOL_FIND_TOOL_NAME || !succeeded.has(toolCallId)) continue
    const a = typeof args === "object" && args !== null ? (args as { names?: unknown; groups?: unknown }) : {}
    out.push({ names: valuesOf(a.names), groups: valuesOf(a.groups) })
  }
  return out
}

/**
 * 从时间线重建"已取回"的菜单工具名：成功的 `tool_find` 调用（`succeededToolFindArgs`）的 `args.names ∩ menuNames`。
 */
export function revealedLazyTools(timeline: readonly Event[], menuNames: ReadonlySet<string>): Set<string> {
  const revealed = new Set<string>()
  for (const call of succeededToolFindArgs(timeline))
    for (const n of call.names) if (menuNames.has(n)) revealed.add(n)
  return revealed
}

/**
 * 从时间线推出本会话展开过的组：成功的 `tool_find` 调用的 `args.groups ∩ groupNames`。
 * `groupNames` 必填：宿主本来就知道自己的组名，不取交集的话拼错的组名会被当成"已展开"。
 * 口径是"模型在一次成功的 tool_find 里要求列这组"，不核对结果里真列出了：同一调用靠 names 加载成功、组却是本 run 没有工具的
 * 已声明组，或本 run 没有折叠组（旧形态不收 groups、多出的键被忽略）时也算——都是模型主动点名这条线，当"开始用了"的信号足够。
 * 宿主拿它当"用户开始用这条业务线了"的信号（run 结束后读，下一个 run 的 `collapsed` 按 principal 查）。
 * 读的是完整时间线：compact 折掉那段历史、跨 run、跨暂停都推得出来
 */
export function expandedLazyGroups(timeline: readonly Event[], groupNames: ReadonlySet<string>): Set<string> {
  const expanded = new Set<string>()
  for (const call of succeededToolFindArgs(timeline))
    for (const g of call.groups) if (groupNames.has(g)) expanded.add(g)
  return expanded
}

/**
 * 一次取回最多返回多大：菜单里条目估算最大的 maxPerCall 件之和，加表头与分隔余量。
 * 用它做 `resultPolicy.maxTokens`，spill 的按工具限额永远放行——schema 换成预览 + fetch_blob 取回来是 untrusted，等于白取。
 * 本 run 有折叠组时再加 `toolFindGroupsBound`。`declaredGroups` 是已声明的组数（入参允许的 groups 项数上限）；
 * 不传时按本 run 有工具的组数算，可能偏小——模块自己总是传，宿主自算上界时也要传
 */
export function toolFindResultBound(menu: LazyToolMenu, maxPerCall: number, declaredGroups?: number): number {
  const sizes = menu.tools.map((t) => estimateTextTokens(renderLoadedTool(t))).sort((a, b) => b - a)
  const names = sizes.slice(0, maxPerCall).reduce((sum, n) => sum + n, 0) + 256
  if (!hasCollapsedGroup(menu)) return names
  return names + toolFindGroupsBound(menu, maxPerCall, declaredGroups ?? menu.groups.length)
}

/**
 * 分组形态多出的文本上界（按字符计，再 ×2）：全部组清单 + `names` 里放组名的纠错句（至多 maxPerCall 句）+
 * `groups` 里放工具名的纠错句与 "Not a group" 一句（`groups` 至多 declaredGroups 项，每项入参校验限长 64）。
 * 不用 core 粗估：清单是纯文本，spill 可能按宿主注入的精确 tokenizer 量（中文摘要一字可能多于一 token），
 * ×2 与 `skill_read` 同一取向（踩坑 22 / 23）。每段文本另计 2 个字符给 spill 拼接时的分隔
 */
function toolFindGroupsBound(menu: LazyToolMenu, maxPerCall: number, declaredGroups: number): number {
  const longest = (xs: readonly string[]) => xs.reduce((m, x) => (x.length > m.length ? x : m), "")
  const listings = menu.groups.reduce((sum, g) => sum + renderLazyGroupListing(g).length + 2, 0)
  const groupName64 = "x".repeat(64)
  const inNames =
    maxPerCall * (groupInNamesText(longest([...menu.groups.map((g) => g.name), groupName64])).length + 2)
  const inGroups =
    declaredGroups * (toolInGroupsText(longest([...menu.byName.keys(), groupName64])).length + 2)
  const notAGroup =
    notAGroupText(
      Array.from({ length: declaredGroups }, () => groupName64),
      menu.groups.map((g) => g.name),
    ).length + 2
  return 2 * (listings + inNames + inGroups + notAGroup)
}

interface Resolved {
  menu: LazyToolMenu
  tool: Tool
}

export function lazyTools(opts: LazyToolsOptions = {}): Socket {
  const summaryChars = opts.summaryChars ?? DEFAULT_LAZY_SUMMARY_CHARS
  if (!Number.isInteger(summaryChars) || summaryChars < 1) {
    throw new RangeError(`lazyTools.summaryChars must be an integer >= 1, got ${String(summaryChars)}`)
  }
  const maxPerCall = opts.maxPerCall ?? DEFAULT_TOOL_FIND_MAX
  if (!Number.isInteger(maxPerCall) || maxPerCall < 1) {
    throw new RangeError(`lazyTools.maxPerCall must be an integer >= 1, got ${String(maxPerCall)}`)
  }
  const summarize = opts.summarize ?? ((t: Tool) => summarizeTool(t, summaryChars))
  const groups = checkGroupingOptions(opts)
  const warn = opts.warn ?? ((message: string) => console.warn(message))
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string) => {
    if (warned.has(key)) return
    warned.add(key)
    warn(message)
  }

  // tool_find 按菜单每次 setup 现造，判撞名时还没有对象：按名字判，此前并入的任何同名工具都算别家的
  const registers = ownToolsGuard({
    module: LAZY_TOOLS_SOCKET_NAME,
    factory: "lazyTools",
    tools: [TOOL_FIND_TOOL_NAME],
    warn,
  })
  /** 本模块造过的 tool_find：beforeModel 见到绑定的同名工具不在其中，说明被别家顶掉，钩子停手 */
  const ownFinds = new ToolIdentitySet()
  /** 哪些工具是（某次 setup 的）菜单工具（口径同 isSameTool，补丁浅拷贝的副本也认）；注册在本模块之后的 Socket 贡献的同名 / 标 lazy 的工具不在其中 */
  const menuTools = new ToolIdentitySet()
  /** 本 run 折叠哪些组：常量或按 setup 的函数（可异步）；返回值不合规起步抛错（fail-closed），未声明的名字忽略并告警 */
  const collapsedFor = async (setup: SocketSetup): Promise<ReadonlySet<string>> => {
    if (!groups) return new Set()
    const raw: unknown =
      typeof opts.collapsed === "function"
        ? await opts.collapsed(setup)
        : (opts.collapsed ?? Object.keys(groups))
    if (!Array.isArray(raw)) {
      throw new RangeError(
        `lazyTools.collapsed must return an array of group names, got ${describeValue(raw)}`,
      )
    }
    const bad = raw.findIndex((x) => typeof x !== "string")
    if (bad >= 0) {
      throw new RangeError(
        `lazyTools.collapsed must return an array of group names, got an array containing ${describeValue(raw[bad])}`,
      )
    }
    const names = raw as string[]
    const unknown = names.filter((n) => !Object.hasOwn(groups, n))
    if (unknown.length > 0) {
      warnOnce(
        "collapsed-undeclared",
        `[reins/lazy-tools] collapsed returned group name(s) not declared in groups, ignored: ${unknown.map((n) => JSON.stringify(n)).join(", ")}.`,
      )
    }
    return new Set(names.filter((n) => Object.hasOwn(groups, n)))
  }

  /**
   * 每次 run 起步 tools 与 systemPrompt 各被解析一次，菜单只算一遍：按 setup 对象缓存 **Promise**。
   * `compute` 在第一次 await 之前就同步返回、立刻写进 WeakMap，两路交错解析也只算一遍（`collapsed` 只调一次）
   */
  const resolved = new WeakMap<SocketSetup, Promise<Resolved | undefined>>()
  const compute = async (setup: SocketSetup): Promise<Resolved | undefined> => {
    if (!registers(setup)) {
      // 同名以先到者为准（resolveSocketContributions 去重规则）：本模块的工具会被丢掉，菜单却仍会指向 "tool_find"——
      // 那是宿主或前面某个 Socket 的另一个工具。宁可整个不注册（shared/own-tools.ts，已告警）
      return undefined
    }
    if (!setup.tools.some((t) => t.lazy === true)) {
      warnOnce(
        "no-lazy",
        "[reins/lazy-tools] No tool bound before lazyTools() is marked lazy: true, so tool_find and the menu are not registered. Mark the tools you want disclosed on demand with lazy: true, and register lazyTools() after the sockets (such as mcpTools()) that contribute them.",
      )
      return undefined
    }
    const grouping: LazyMenuGrouping | undefined =
      groups && opts.groupOf
        ? {
            groups,
            groupOf: opts.groupOf,
            collapsed: await collapsedFor(setup),
            warn: (message) => warnOnce("group-undeclared", message),
          }
        : undefined
    const menu = lazyMenuOf(setup.tools, summarize, grouping)
    for (const t of menu.tools) menuTools.add(t)
    const out = { menu, tool: makeToolFind(menu, maxPerCall, Object.keys(groups ?? {}).length) }
    ownFinds.add(out.tool)
    return out
  }
  const resolveFor = (setup: SocketSetup): Promise<Resolved | undefined> => {
    const cached = resolved.get(setup)
    if (cached) return cached
    const p = compute(setup)
    resolved.set(setup, p)
    return p
  }

  /** 本轮被藏起来的菜单工具（beforeModel 记、beforeTool 查）；ctx 对象一轮一个 */
  const hiddenByTurn = new WeakMap<TurnContext, Map<string, Tool>>()

  const socket: Socket = {
    name: LAZY_TOOLS_SOCKET_NAME,
    tools: async (setup) => {
      const r = await resolveFor(setup)
      return r ? [r.tool] : undefined
    },
    beforeModel(ctx) {
      // 别家的 tool_find 占着名字：模块这次没注册，lazy 工具全部原样下发，"排序晚了"的告警也不成立
      if (ctx.tools.some((t) => t.name === TOOL_FIND_TOOL_NAME && !ownFinds.has(t))) return undefined
      const menuNames = new Set<string>()
      const late: string[] = []
      for (const t of ctx.tools) {
        if (t.lazy !== true) continue
        if (menuTools.has(t)) menuNames.add(t.name)
        else late.push(t.name)
      }
      if (late.length > 0) {
        // 标了 lazy 却不在菜单：贡献它的 Socket 注册在本模块之后。不藏（菜单上没有等于消失），只指出顺序
        warnOnce(
          "late",
          `[reins/lazy-tools] ${late.length} tool(s) marked lazy: true are not on the menu because their socket is registered after lazyTools(): ${late.sort().join(", ")}. They are sent in full every turn. Register lazyTools() after the sockets that contribute them.`,
        )
      }
      if (menuNames.size === 0) return undefined
      const revealed = revealedLazyTools(ctx.timeline, menuNames)
      const hidden = new Map<string, Tool>()
      for (const t of ctx.tools) if (menuNames.has(t.name) && !revealed.has(t.name)) hidden.set(t.name, t)
      hiddenByTurn.set(ctx, hidden)
      if (ctx.capabilities.deferredTools) {
        // 原生路径：全表下发。没取回的延迟（模型看不见）；取回了且取回那轮还在本轮视图里的也延迟（厂商从历史里的引用块展开）；
        // 取回了但那轮已被折出视图的不延迟——历史里没有引用块，定义只能进 tools 块
        const inView = revealedLazyTools(ctx.events, menuNames)
        const deferred = [...menuNames].filter((n) => !revealed.has(n) || inView.has(n))
        return deferred.length > 0 ? { deferredTools: deferred } : undefined
      }
      const visible = ctx.tools.filter((t) => !hidden.has(t.name))
      return hidden.size > 0 ? { tools: visible } : undefined
    },
    beforeTool(ctx, call) {
      // 只看本轮记下的"被藏的菜单工具"：过滤路径下它不在表里（循环给的 tool 是 undefined），原生路径下它在全表里但模型不该看见
      const name = call.payload.name
      if (!hiddenByTurn.get(ctx)?.has(name)) return undefined
      return {
        block: `Tool "${name}" is on the on-request list but not loaded yet. Call ${TOOL_FIND_TOOL_NAME}({ names: [${JSON.stringify(name)}] }) first; it becomes callable from your next turn.`,
      }
    },
  }
  if (opts.rules !== false) {
    const rules = opts.rules ?? LAZY_TOOL_RULES
    socket.systemPrompt = async (setup) => {
      const r = await resolveFor(setup)
      return r ? `${rules}\n\n${renderLazyToolMenu(r.menu.entries, r.menu.groups)}` : undefined
    }
  }
  return socket
}

/**
 * 按这次 setup 的菜单造 tool_find：名字 / 说明 / schema 逐字固定（configHash 稳定），只有闭包里的菜单不同。
 * 本 run 有折叠组时换分组形态（说明多一句、schema 多 `groups`、入参校验收 `groups`）；没有时与改动前逐字相同。
 * `isError = 一件都没加载 && 一组清单都没出`：名字全错、组有效时不是 error（组清单也进 expandedLazyGroups）
 */
function makeToolFind(menu: LazyToolMenu, maxPerCall: number, declaredGroups: number): Tool {
  const grouped = hasCollapsedGroup(menu)
  const groupByName = new Map(menu.groups.map((g) => [g.name, g]))
  const tool: Tool<ToolFindInput> = {
    name: TOOL_FIND_TOOL_NAME,
    description: grouped ? TOOL_FIND_GROUPED_TOOL_DESCRIPTION : TOOL_FIND_TOOL_DESCRIPTION,
    inputSchema: (grouped ? TOOL_FIND_GROUPED_INPUT_SCHEMA : TOOL_FIND_INPUT_SCHEMA) as unknown as Record<
      string,
      unknown
    >,
    validate: (raw) => parseToolFindInput(raw, maxPerCall, grouped ? declaredGroups : undefined),
    risk: "low",
    // 工具说明与 schema 是宿主配置，视同系统提示可信（与 skill_read 同理）；组名与摘要同理
    resultTrust: "system",
    resultPolicy: { maxTokens: toolFindResultBound(menu, maxPerCall, declaredGroups), overflow: "spill" },
    execute(input) {
      const loaded: Tool[] = []
      const notListed: string[] = []
      const groupsInNames: string[] = []
      for (const name of input.names) {
        const t = menu.byName.get(name)
        if (t) loaded.push(t)
        else if (grouped && groupByName.has(name)) groupsInNames.push(name)
        else notListed.push(name)
      }
      if (!grouped)
        return { content: renderToolFindResult({ loaded, notListed }), isError: loaded.length === 0 }
      const listed: LazyToolGroup[] = []
      const toolsInGroups: string[] = []
      const unknownGroups: string[] = []
      for (const name of input.groups ?? []) {
        const g = groupByName.get(name)
        if (g) listed.push(g)
        else if (menu.byName.has(name)) toolsInGroups.push(name)
        else unknownGroups.push(name)
      }
      const content = renderToolFindResult({
        loaded,
        notListed,
        namesGiven: input.names.length > 0,
        groupsInNames,
        listed,
        toolsInGroups,
        unknownGroups,
        groupNames: menu.groups.map((g) => g.name),
      })
      return { content, isError: loaded.length === 0 && listed.length === 0 }
    },
  }
  return tool as Tool
}

/** 构造期校验分组选项（`X must be …, got …`），返回规整过摘要的 groups；没配分组返回 undefined */
function checkGroupingOptions(opts: LazyToolsOptions): Readonly<Record<string, string>> | undefined {
  const { groups, groupOf, collapsed } = opts
  if (groups === undefined) {
    if (groupOf !== undefined)
      throw new RangeError("lazyTools.groups must be given together with groupOf, got groupOf only")
    if (collapsed !== undefined)
      throw new RangeError("lazyTools.groups must be given when collapsed is, got collapsed only")
    return undefined
  }
  if (typeof groups !== "object" || groups === null || Array.isArray(groups)) {
    throw new RangeError(
      `lazyTools.groups must be an object of group name → summary, got ${describeValue(groups)}`,
    )
  }
  if (typeof groupOf !== "function") {
    throw new RangeError(
      `lazyTools.groupOf must be a function when groups is given, got ${describeValue(groupOf)}`,
    )
  }
  const out: Record<string, string> = {}
  for (const [name, summary] of Object.entries(groups)) {
    if (!LAZY_GROUP_RE.test(name)) {
      throw new RangeError(
        `lazyTools.groups keys must match ${String(LAZY_GROUP_RE)}, got ${JSON.stringify(name)}`,
      )
    }
    const flat = typeof summary === "string" ? summary.replace(/\s+/g, " ").trim() : ""
    if (flat.length === 0) {
      throw new RangeError(
        `lazyTools.groups[${JSON.stringify(name)}] must be a non-empty string, got ${describeValue(summary)}`,
      )
    }
    out[name] = flat
  }
  if (collapsed !== undefined && typeof collapsed !== "function") {
    if (!Array.isArray(collapsed)) {
      throw new RangeError(
        `lazyTools.collapsed must be an array of group names or a function, got ${describeValue(collapsed)}`,
      )
    }
    for (const n of collapsed as unknown[]) {
      if (typeof n !== "string" || !Object.hasOwn(out, n)) {
        throw new RangeError(
          `lazyTools.collapsed must list group names declared in groups, got ${describeValue(n)}`,
        )
      }
    }
  }
  return out
}

function describeValue(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v)
  if (Array.isArray(v)) return "an array"
  if (v === null) return "null"
  return typeof v
}
