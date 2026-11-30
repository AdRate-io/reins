/**
 * lazy-tools 模块给模型看的文字（技术方案 §9.10）：工具说明、规则提示、菜单排版、取回结果排版。
 *
 * 渐进式披露的两层（与 skills 同形）：系统提示里只有菜单（每件工具的 name + 一行摘要），完整 schema 要模型自己用
 * `tool_find` 取回——取哪几件、什么时候取是模型的判断（宪法一），规则只给经验：动手前先取、一次取全、只取任务要的。
 * 作为 Socket 的静态 systemPrompt 片段追加在宿主提示之后，整个 run 逐字不变（§9.1 约束 3）。英文：进的是模型上下文。
 * 按组折叠的文字（折叠组一节、分组版说明与 schema、组清单、纠错句）只在本 run 有折叠组时出现；现有常量一字不改。
 */
import { type ContentPart, renderToolReference, type Tool, type ToolReferencePart } from "@reinsjs/core"

export const TOOL_FIND_TOOL_NAME = "tool_find"

export const TOOL_FIND_TOOL_DESCRIPTION = [
  "Load tools from the on-request list so you can call them.",
  '`names` are tool names exactly as listed under "Tools available on request".',
  "The result gives each tool's full description and input schema, and the tools appear in your tool list from your next turn on.",
  "Ask for every listed tool the task will need in one call.",
].join(" ")

/** 规则提示的经验部分；菜单由 renderLazyToolMenu 排在其后 */
export const LAZY_TOOL_RULES = `## Tools available on request
The tools listed below are bound to this session but not loaded yet: only a name and a one-line summary are shown, and they cannot be called until loaded.
- Before starting work that needs one of them, call \`${TOOL_FIND_TOOL_NAME}({ names: [...] })\` with every listed tool the task will need, in one call where possible. Each loaded tool then appears in your tool list from the next turn on, with its full input schema.
- Load only what the task needs. A tool loaded earlier in this conversation stays loaded; do not load it again.
- Do not guess a listed tool's parameters from its summary; load it first.`

export interface LazyToolMenuEntry {
  name: string
  summary: string
}

/**
 * 按组折叠（AdRate 建议 20）里的一组：组名、一行摘要、本 run 折不折叠、这组的逐行菜单（按工具名排序）。
 * 由 `lazyMenuOf` 按宿主的 `groups` / `groupOf` / `collapsed` 算出；`rules: false` 的宿主自己排菜单时也用得上
 */
export interface LazyToolGroup {
  name: string
  summary: string
  collapsed: boolean
  entries: LazyToolMenuEntry[]
}

/** 折叠组一节的标题行：怎么展开只写在这里，不另加规则句（`LAZY_TOOL_RULES` 与宿主自定义 rules 都不用改） */
export const LAZY_COLLAPSED_GROUPS_HEADER = `Collapsed groups (each line stands for many tools; call ${TOOL_FIND_TOOL_NAME}({ groups: ["<group>"] }) to list a group's tools, then load the ones you need by name):`

const countOf = (n: number) => `${n} tool${n === 1 ? "" : "s"}`

/**
 * 菜单：每项一行 `- name: summary`。`groups` 里折叠且有工具的组排在逐行菜单之后，每组一行 `- group (N tools): summary`；
 * 没有这样的组时输出与不传 `groups` 逐字相同（不用组的宿主升级后缓存前缀不变）。所有菜单工具都在折叠组里时省掉逐行一节
 */
export function renderLazyToolMenu(
  entries: readonly LazyToolMenuEntry[],
  groups: readonly LazyToolGroup[] = [],
): string {
  const lines = entries.map((e) => `- ${e.name}: ${e.summary}`)
  const flat = `Available on request:\n${lines.join("\n")}`
  const collapsed = groups.filter((g) => g.collapsed && g.entries.length > 0)
  if (collapsed.length === 0) return flat
  const folded = collapsed.map((g) => `- ${g.name} (${countOf(g.entries.length)}): ${g.summary}`)
  const section = `${LAZY_COLLAPSED_GROUPS_HEADER}\n${folded.join("\n")}`
  return entries.length > 0 ? `${flat}\n${section}` : section
}

export const TOOL_FIND_INPUT_SCHEMA = {
  type: "object",
  properties: {
    names: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description: 'Tool names to load, exactly as listed under "Tools available on request".',
    },
  },
  required: ["names"],
  additionalProperties: false,
} as const

/** 本 run 有折叠组时 `tool_find` 的说明：现有说明逐字保留，只多一句怎么列组 */
export const TOOL_FIND_GROUPED_TOOL_DESCRIPTION = `${TOOL_FIND_TOOL_DESCRIPTION} Pass \`groups\` to list the tools in a collapsed group (names and summaries only); then load the ones you need with \`names\`.`

/**
 * 本 run 有折叠组时 `tool_find` 的入参 schema：`names` 与 `groups` 都可选、至少给一个（由 `parseToolFindInput` 校验，
 * 不用 `anyOf`——各家对顶层组合关键字的支持不一）
 */
export const TOOL_FIND_GROUPED_INPUT_SCHEMA = {
  type: "object",
  properties: {
    names: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description:
        'Tool names to load, exactly as listed under "Tools available on request" or in a group listing.',
    },
    groups: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      description: 'Collapsed groups to list, exactly as named under "Collapsed groups".',
    },
  },
  additionalProperties: false,
} as const

/** 一件工具的定义引用段（L1）：取回结果里每件工具一段，带完整定义快照（日志自足），降级层按能力位翻成原生块或文本 */
export function toolReferenceOf(tool: Tool): ToolReferencePart {
  return {
    type: "tool_reference",
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }
}

/** 一件工具展开成文本的样子（无原生落点的线上模型看到的、也是估算上界用的）：core `renderToolReference` 的同一份写法 */
export function renderLoadedTool(tool: Tool): string {
  return renderToolReference(toolReferenceOf(tool))
}

/** 展开一组的清单（纯文本，只有名字与摘要）：模型从里面挑要的，再用 `names` 加载 */
export function renderLazyGroupListing(group: LazyToolGroup): string {
  const lines = group.entries.map((e) => `- ${e.name}: ${e.summary}`)
  return `Group ${group.name} (${countOf(group.entries.length)}). Load the ones you need with ${TOOL_FIND_TOOL_NAME}({ names: [...] }):\n${lines.join("\n")}`
}

/** 纠错句：`names` 里给了组名 */
export function groupInNamesText(name: string): string {
  return `${name} is a group, not a tool; pass it in \`groups\` to list its tools.`
}

/** 纠错句：`groups` 里给了菜单上的工具名 */
export function toolInGroupsText(name: string): string {
  return `${name} is a tool, not a group; pass it in \`names\` to load it.`
}

/** 纠错句：`groups` 里既不是组也不是工具的名字；`groupNames` 是本 run 有工具的全部组 */
export function notAGroupText(names: readonly string[], groupNames: readonly string[]): string {
  return `Not a group: ${names.join(", ")}. Groups: ${groupNames.join(", ")}.`
}

/**
 * 取回结果的内容段。`loaded` 是这次取回的菜单工具，每件一个引用段；`notListed` 是模型点了名但不在菜单上的——点名而不是静默忽略，
 * 模型才知道自己记错了名字（或者它本来就在工具表里，直接调即可；本模块看不到别的 Socket 的工具，不替它判断是哪种）。
 * 文本段与引用段分开放：Anthropic 原生路径上引用块进 tool_result、文本段跟在这批结果之后（tool_result 内不能混放）；其余线全展开成文本。
 *
 * 分组字段只在本 run 有折叠组时给（缺省全空，输出与改动前逐字相同）：`groupsInNames` 是 `names` 里的组名、`listed` 是展开的组、
 * `toolsInGroups` 是 `groups` 里的工具名、`unknownGroups` 是 `groups` 里两者都不是的、`groupNames` 是本 run 有工具的全部组。
 * `namesGiven: false`（只给了 groups）时不写 "Nothing loaded."——本来就没要加载
 */
export function renderToolFindResult(input: {
  loaded: readonly Tool[]
  notListed: readonly string[]
  namesGiven?: boolean
  groupsInNames?: readonly string[]
  listed?: readonly LazyToolGroup[]
  toolsInGroups?: readonly string[]
  unknownGroups?: readonly string[]
  groupNames?: readonly string[]
}): ContentPart[] {
  const parts: ContentPart[] = []
  const text = (t: string) => parts.push({ type: "text", text: t })
  if (input.loaded.length > 0) {
    const names = input.loaded.map((t) => t.name).join(", ")
    text(
      `Loaded ${input.loaded.length} tool${input.loaded.length === 1 ? "" : "s"} (${names}); callable from your next turn on.`,
    )
    parts.push(...input.loaded.map(toolReferenceOf))
  } else if (input.namesGiven !== false) {
    text("Nothing loaded.")
  }
  for (const name of input.groupsInNames ?? []) text(groupInNamesText(name))
  if (input.notListed.length > 0) {
    text(
      `Not on the on-request list: ${input.notListed.join(", ")}. Check the spelling against the list; if a name is already in your tool list, call it directly.`,
    )
  }
  for (const group of input.listed ?? []) text(renderLazyGroupListing(group))
  for (const name of input.toolsInGroups ?? []) text(toolInGroupsText(name))
  if ((input.unknownGroups ?? []).length > 0)
    text(notAGroupText(input.unknownGroups ?? [], input.groupNames ?? []))
  return parts
}
