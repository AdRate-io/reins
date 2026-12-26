/**
 * 按信任决定模型看到的长相（可信通道，2026-12-15 方案 §3.4～§3.6）。
 *
 * 全库只有这一处决定长相：fetch 三条线、pi 版、TanStack 适配器都调这里，不再各自判 trust。
 *
 * | 有效信任  | 用户位置                              | 工具结果位置 |
 * | --------- | ------------------------------------- | ------------ |
 * | principal | 不加框                                | 不加框       |
 * | system    | `<system_note>\n…\n</system_note>`    | 不加框       |
 * | model     | relayed 框                            | relayed 框   |
 * | untrusted | untrusted 框                          | untrusted 框 |
 *
 * 工具结果位置 system 不加框、用户位置加是**刻意不对称**：调用结果的位置本身已说明"这是调用结果"，
 * 而用户位置不加框的话框架的话与用户本人的话长得一样。
 *
 * **带后缀的框（地基）**：`<untrusted-<后缀> source="…">\n…\n</untrusted-<后缀>>`，relayed 同形。后缀由事件 id 算出
 * （`frameSuffixOf`）：外部内容产生时事件还没落盘、id 还没生成，内容写不出本框的闭合标签；同一事件每次渲染一样，缓存前缀稳定。
 * 安全前提：事件 id 带不可预测的随机熵（缺省 uuidv7 有 74 位随机）——所有能指定 id 的入口（`LoopConfig.newId` 等）都要守住。
 * 内容里出现本框的闭合（含空白、大小写变体）一律转义成 `<\/…` 并报 `escaped`，降级层据此记 lossy。
 *
 * 只有 compaction 不经 `presentParts`（`presentCompaction`）：它的长相是 eval 定的，只有 untrusted 时包框。
 *
 * **用户消息的送达时刻**（OPT-261216-4）：用户消息只经 `presentUserMessage` 呈现，在上表的产物最前面多一个独立文本片段
 * `[2026-12-13 10:00 UTC] `（取事件 `at`、到分钟），**在任何框之外**、不带 trust。它和框上的 `source="…"` 同类——翻译事件
 * 已有的字段，不落盘；降级层选项 `messageTimes: false` 关掉。不进 `roughTokenEstimate`，由 `contextOverheadOf` 校准吸收。
 */
import type { ContentPart, Event, ToolReferencePart, Trust } from "../events/base.js"
import type { CoreEventOf } from "../events/core.js"
import { partTrustOf } from "../events/trust.js"
import { HANDOFF_PROVENANCE_SOURCE } from "../loop/handoff.js"
import { isPinNote, pinIdOf } from "../projection/fold.js"
import { sniffImageMime } from "./image-mime.js"

/** 转义过本框闭合时的落点说明（有损矩阵 `note`），各降级包共用这一句 */
export const FRAME_ESCAPED_NOTE = "a closing tag of the content's own frame was found inside it and escaped"

/**
 * 不是 system 信任的说明（模型写的 pin、handoff 摘要，缺省 untrusted 的记忆索引）的落点说明：即使上游收中途 system，
 * 也只以带标签的 user 文本送达——system 角色只留给框架与宿主的话
 */
export const NOT_SYSTEM_TRUSTED_NOTE =
  "the note is not system-trusted, so it is wrapped in a <system_note> tag and sent with the user role instead of the system role"

/** 模型看到的位置：用户消息位置（含 user 侧旁注、上浮附件）或工具结果位置 */
export type PresentPosition = "user" | "tool_result"

export interface PresentOptions {
  /**
   * 是否加信任框，缺省 true。false（宿主关标记，自担风险）时所有片段一律不加框，含用户位置 system 档的 `<system_note>`；
   * 说明外层的 `<system_note kind>` 是类别标签、不是信任框，两种角色都照加（不归这里管）
   */
  markers?: boolean
}

export interface PresentedParts {
  parts: ContentPart[]
  /** 内容里有本框的闭合被转义了 */
  escaped: boolean
}

export interface PresentedText {
  text: string
  escaped: boolean
}

type FrameKind = "none" | "system_note" | "relayed" | "untrusted"

function frameKindOf(trust: Trust, position: PresentPosition | "note"): FrameKind {
  switch (trust) {
    case "principal":
      return "none"
    case "system":
      return position === "user" ? "system_note" : "none"
    case "model":
      return "relayed"
    case "untrusted":
      return "untrusted"
  }
}

/**
 * 框的后缀：对事件 id 的 UTF-8 字节做 FNV-1a 32 位哈希，再过 Murmur3 `fmix32` 终混，取 8 位小写十六进制。
 * 同步、纯函数；fork 复制的事件保留原 id，所以分支在复制来的历史上与主会话逐字节一致
 */
export function frameSuffixOf(e: { id: string }): string {
  let h = 0x811c9dc5
  for (const byte of new TextEncoder().encode(e.id)) {
    h ^= byte
    h = Math.imul(h, 0x01000193)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return (h >>> 0).toString(16).padStart(8, "0")
}

/**
 * 模型自己写、以别人的话送回给它的内容，框上标 `you`：模型钉的 pin（含交接带过去的）、交接摘要与模型自拟的触发消息。
 * 原来标来源模块名（`pins` / `handoff`），说不出是谁写的，DeepSeek 常把自己钉的 pin 认成宿主的、不敢用 `replaces` 替换
 * （跑数见 core 盘点「维护警示」）。
 *
 * 判据只用 core 概念（pin 类说明、`HANDOFF_PROVENANCE_SOURCE`），且必须 actor 是 model：宿主钉的 pin、宿主指定 `by` 的交接摘要
 * 照旧标来源。`fork.task` / `fork.message` 是主会话的模型写给分支的，不是"你"写的，照旧。
 * 交接按事件引用复用的触发消息来源是 `HANDOFF_REUSED_SOURCE`，不在此列：分支里交接缺省复用的就是 `fork.task` / `fork.message`
 * （actor 也是 model），算进来会把主会话写的任务标成"你写的"
 */
function isOwnRelayed(e: Event): boolean {
  return e.actor === "model" && (isPinNote(e) || e.provenance?.source === HANDOFF_PROVENANCE_SOURCE)
}

/** 框上的来源标签：tool_result 是 `tool:<name>`；模型自己写的（`isOwnRelayed`）是 `you`；其余取 provenance.source，再退到 actor */
export function frameSourceOf(e: Event): string {
  if (e.type === "core.tool_result") {
    const name = (e.payload as { name?: unknown } | null)?.name
    if (typeof name === "string" && name !== "") return `tool:${name}`
  }
  if (isOwnRelayed(e)) return "you"
  if (e.provenance?.source) return e.provenance.source
  return e.actor
}

/** source 属性值：`&` `"` `<` `>` 转实体，`\r` `\n` 去掉 */
function attr(s: string): string {
  return s
    .replace(/[\r\n]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

/**
 * 说明正文的 `<system_note kind="…">` 类别标签的唯一写法：system 角色与 user 位置同一写法（各降级线、pi 版、TanStack 都调它），
 * 角色只表示传输方式。类别与编号都从事件取：模型自己钉的笔记是 `<system_note kind="pin" id="1">`（编号见 `pinIdOf`），
 * 宿主钉的与其余说明没有 `id`。收事件而不是收 kind：漏传编号的那条线会看不到编号，却不报错。
 * 类型上 kind 必填，但 Socket 漏写的早已落在日志里、每轮都要重放：缺了就写裸 `<system_note>`，不抛错把会话卡死。
 * `text` 是内层（`presentNote` 的产物）。用户位置上 system 信任片段的裸 `<system_note>` 框不经这里（`openTagOf`）
 */
export function systemNoteFrame(note: CoreEventOf<"core.system_note">, text: string): string {
  const kind: unknown = note.payload.kind
  const id = pinIdOf(note)
  const attrs =
    (typeof kind === "string" ? ` kind="${attr(kind)}"` : "") + (id === undefined ? "" : ` id="${id}"`)
  return `<system_note${attrs}>\n${text}\n</system_note>`
}

/** 转义器：只防本框（本后缀的 untrusted / relayed）的闭合，容忍空白与大小写变体 */
function closeEscaper(suffix: string): (text: string) => PresentedText {
  const re = new RegExp(`<\\s*\\/\\s*(untrusted|relayed)-${suffix}`, "gi")
  return (text) => {
    let escaped = false
    const out = text.replace(re, (m) => {
      escaped = true
      return `<\\/${m.replace(/^<\s*\/\s*/, "")}`
    })
    return { text: out, escaped }
  }
}

/** schema 里的字符串（键与值）逐个转义，命中时在 hit 上记一笔 */
function escapeDeep(v: unknown, esc: (t: string) => PresentedText, hit: { escaped: boolean }): unknown {
  if (typeof v === "string") {
    const r = esc(v)
    if (r.escaped) hit.escaped = true
    return r.text
  }
  if (Array.isArray(v)) return v.map((x) => escapeDeep(x, esc, hit))
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) out[escapeDeep(k, esc, hit) as string] = escapeDeep(x, esc, hit)
    return out
  }
  return v
}

/** 引用片段在框内会被展开成文本（非原生线），名字、描述与 schema 的每个字符串同样转义；无需转义时原样返回同一对象 */
function escapeToolReference(
  p: ToolReferencePart,
  esc: (t: string) => PresentedText,
): { part: ToolReferencePart; escaped: boolean } {
  const hit = { escaped: false }
  const name = escapeDeep(p.name, esc, hit) as string
  const description = escapeDeep(p.description, esc, hit) as string
  const inputSchema = escapeDeep(p.inputSchema, esc, hit) as Record<string, unknown>
  if (!hit.escaped) return { part: p, escaped: false }
  return { part: { type: "tool_reference", name, description, inputSchema }, escaped: true }
}

/** 去掉文本片段上的 `trust`：呈现产物只给编码器用，不带落盘字段 */
function bare(p: ContentPart): ContentPart {
  return p.type === "text" ? { type: "text", text: p.text } : p
}

/**
 * 内联图片的 mime 与字节对不上时，换成按字节认出来的那个；认不出、引用形态、其它片段原样返回同一对象。
 * 图片一个字节没少，改的只是错误的标签，落点仍算 exact；日志不动
 */
function withActualMime(p: ContentPart): ContentPart {
  if (p.type !== "image" || !("data" in p)) return p
  const actual = sniffImageMime(p.data)
  return actual === undefined || actual === p.mime ? p : { ...p, mime: actual }
}

function openTagOf(kind: Exclude<FrameKind, "none">, suffix: string, source: string): string {
  return kind === "system_note" ? "<system_note>" : `<${kind}-${suffix} source="${attr(source)}">`
}

function closeTagOf(kind: Exclude<FrameKind, "none">, suffix: string): string {
  return kind === "system_note" ? "</system_note>" : `</${kind}-${suffix}>`
}

/**
 * 一段同档内容加框：相邻文本先按 `"\n"` 合并、空文本段丢掉，再转义（system_note 档是框架的话，不转义）；
 * 首尾是文本就把开闭标签就地拼上，首尾是图片等就各插一段文本。合并后没有内容就不产出框
 */
function frameRun(
  run: readonly ContentPart[],
  kind: Exclude<FrameKind, "none">,
  suffix: string,
  source: string,
  esc: (t: string) => PresentedText,
): PresentedParts {
  const merged: ContentPart[] = []
  for (const p of run) {
    if (p.type === "text") {
      if (p.text === "") continue
      const prev = merged[merged.length - 1]
      if (prev?.type === "text") merged[merged.length - 1] = { type: "text", text: `${prev.text}\n${p.text}` }
      else merged.push({ type: "text", text: p.text })
    } else merged.push(p)
  }
  if (merged.length === 0) return { parts: [], escaped: false }
  let escaped = false
  const body = merged.map((p): ContentPart => {
    if (kind === "system_note") return p
    if (p.type === "text") {
      const r = esc(p.text)
      escaped = escaped || r.escaped
      return { type: "text", text: r.text }
    }
    if (p.type === "tool_reference") {
      const r = escapeToolReference(p, esc)
      escaped = escaped || r.escaped
      return r.part
    }
    return p
  })
  const open = openTagOf(kind, suffix, source)
  const close = closeTagOf(kind, suffix)
  const first = body[0]
  if (first?.type === "text") body[0] = { type: "text", text: `${open}\n${first.text}` }
  else body.unshift({ type: "text", text: open })
  // merged 非空，所以末段不会是刚插进来的开标签；只有一段文本时开闭标签都拼在它身上
  const last = body[body.length - 1]
  if (last?.type === "text") body[body.length - 1] = { type: "text", text: `${last.text}\n${close}` }
  else body.push({ type: "text", text: close })
  return { parts: body, escaped }
}

/**
 * 内容片段 → 模型看到的长相（`position` 按最终落点算：Anthropic 挪到 user 旁注的文字、Chat 上浮附件都按 "user"）。
 * 连续同档的片段成一段、各自按上表加框；不加框的段原样（去掉 `trust` 字段）。标错类型的图片在这里纠正（`withActualMime`）——
 * 三个降级出口都经过本函数，一处改全生效。不改动入参
 */
export function presentParts(
  e: Event,
  content: readonly ContentPart[],
  position: PresentPosition,
  options: PresentOptions = {},
): PresentedParts {
  const parts = content.map(withActualMime)
  if (options.markers === false) return { parts: parts.map(bare), escaped: false }
  const suffix = frameSuffixOf(e)
  const source = frameSourceOf(e)
  const esc = closeEscaper(suffix)
  const out: ContentPart[] = []
  let escaped = false
  let run: ContentPart[] = []
  let runKind: FrameKind | undefined
  const flush = () => {
    if (runKind === undefined) return
    if (runKind === "none") out.push(...run.map(bare))
    else {
      const r = frameRun(run, runKind, suffix, source, esc)
      out.push(...r.parts)
      escaped = escaped || r.escaped
    }
    run = []
    runKind = undefined
  }
  for (const p of parts) {
    const kind = frameKindOf(partTrustOf(e, p), position)
    if (kind !== runKind) flush()
    runKind = kind
    run.push(p)
  }
  flush()
  return { parts: out, escaped }
}

/**
 * 说明（system_note）正文的长相：principal / system 不加框，model 进 relayed 框，untrusted 进 untrusted 框。
 * 只管内层；外层的 `<system_note kind>` 类别标签由降级层再套 `systemNoteFrame`（system 角色与 user 位置都套）
 */
export function presentNote(e: Event, text: string, options: PresentOptions = {}): PresentedText {
  const kind = frameKindOf(e.trust, "note")
  if (options.markers === false || kind === "none" || kind === "system_note") return { text, escaped: false }
  return frameText(e, kind, text)
}

/**
 * compaction 摘要的长相（不经 `presentParts`，方案 §3.5）：只有 untrusted 时包 untrusted 框，其余（model 写的 compact 摘要、
 * 阈值兜底摘要）原样——compact 的长相由 eval 定，改它要另做 eval
 */
export function presentCompaction(e: Event, text: string, options: PresentOptions = {}): PresentedText {
  if (options.markers === false || e.trust !== "untrusted") return { text, escaped: false }
  return frameText(e, "untrusted", text)
}

function frameText(e: Event, kind: "relayed" | "untrusted", text: string): PresentedText {
  const suffix = frameSuffixOf(e)
  const r = closeEscaper(suffix)(text)
  return {
    text: `${openTagOf(kind, suffix, frameSourceOf(e))}\n${r.text}\n${closeTagOf(kind, suffix)}`,
    escaped: r.escaped,
  }
}

/**
 * 时刻到分钟的 UTC 写法 `2026-12-13 10:00 UTC`（真源：用户消息时间前缀与 brain recall / session_recall 取回头共用）。
 * at 不是合法时间时返回 undefined，调用方不写时间
 */
export function utcMinuteOf(at: number): string | undefined {
  const d = new Date(at)
  return Number.isNaN(d.getTime()) ? undefined : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`
}

export interface PresentUserMessageOptions extends PresentOptions {
  /** 内容最前面加送达时刻片段 `[2026-12-13 10:00 UTC] `（取事件 at、不进任何框），缺省 true；各降级层的 `messageTimes` 原样传进来 */
  times?: boolean
}

/**
 * 用户消息的长相：`presentParts(e, content, "user", options)`，再在最前面加时刻片段。
 * 呈现后没有内容（无非文本片段、文本全空）或 at 非法时不加。用户消息只经这里呈现，别直接调 presentParts
 */
export function presentUserMessage(
  e: CoreEventOf<"core.user_message">,
  options: PresentUserMessageOptions = {},
): PresentedParts {
  const presented = presentParts(e, e.payload.content, "user", options)
  if (options.times === false) return presented
  // 空消息（pi 版据此整条不发）维持原样：不为一条没有内容的消息造出内容
  const empty = presented.parts.every((p) => p.type === "text" && p.text === "")
  const minute = empty ? undefined : utcMinuteOf(e.at)
  if (minute === undefined) return presented
  // 独立片段、不带 trust：与 principal 消息拼成同一文本时各线按 "\n" 连接（Chat 线 textOfParts），与探针 T-msg 臂逐字相同
  return { parts: [{ type: "text", text: `[${minute}] ` }, ...presented.parts], escaped: presented.escaped }
}
