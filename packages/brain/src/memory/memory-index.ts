/**
 * 记忆索引（2026-12-04，方案 `docs/implementation-plans/2026-12-04-记忆索引常驻.md`）：会话开头与每次整理后，
 * 把记忆目录放进上下文，模型不必先 `view /memories`（AdRate 测试服 97 次 memory 调用里 95 次是开头的 view）。
 *
 * 按模型可见路径字典序，每个文件一条：路径 + 首行，空文件标 (empty)；逐条先估算再追加，放不下的那条及其后全部计入末尾
 * "…and N more"。索引由系统从文件生成，不让模型维护索引文件——不会与文件对不上。
 * 一律只给首行（2026-12-26 Boss 定；此前短文件给全文）：模型只需要理解一种形态，最坏也就是把短文件多打开一次。
 *
 * 时机与幸存不在这里：memory 模块把下面的快照函数交给一个内部 `pins()` 实例（常驻快照：段起点取、段内不刷新、
 * 整理后取代旧的、handoff 不带）。这里只管"此刻的目录长什么样"，且读的是与 memory 工具同一份 `bindMemoryFs`
 * （同一个 namespace、同一套键 → 路径映射），索引列出的就是工具打得开的。
 */

import { defaultTextTokens, type TextTokenEstimator } from "../spill/preview.js"
import type { MemoryFs } from "./commands.js"
import { MEMORY_ROOT, resolveMemoryPath } from "./paths.js"
import { MEMORY_INDEX_HEADER } from "./rules.js"

/** 常驻快照的 spec 名（`system_note.meta.pin.spec`）。与 AdRate 自建索引同名：迁移时会话里已有的那份照常被认出、整理后被取代 */
export const MEMORY_INDEX_PIN_NAME = "memory-index"
/** 整份索引上限（token）。快照是 pin、每轮都在上下文里；AdRate 线上用 20000，宿主按自己的窗口调 */
export const DEFAULT_MEMORY_INDEX_MAX_TOKENS = 8000
/**
 * 首行截断的缺省上限（字符，按码点数）：超过截断加 "…"。首行是概述，再长就不是概述了；文件本身打得开，截掉的拿得回。
 * 宿主可用 `index.firstLineMaxChars` 改，`Infinity` 不截断
 */
export const MEMORY_INDEX_FIRST_LINE_MAX_CHARS = 300

/** 校验首行上限：整数 >= 1 或 Infinity。memory() 构造期与直接调 renderMemoryIndex / loadMemoryIndex 共用 */
export function assertFirstLineMaxChars(value: number, name = "firstLineMaxChars"): void {
  if (value === Number.POSITIVE_INFINITY || (Number.isInteger(value) && value >= 1)) return
  throw new RangeError(`${name} must be an integer >= 1 or Infinity, got ${String(value)}`)
}

export interface MemoryIndexFile {
  /** 模型可见路径（`/memories/...`） */
  path: string
  content: string
}

export interface MemoryIndexLimits {
  maxTokens: number
  /** 首行最多保留几个字符（码点），超过截断加 "…"；`Infinity` 不截断。缺省 `MEMORY_INDEX_FIRST_LINE_MAX_CHARS`（300） */
  firstLineMaxChars?: number
  /** 缺省 defaultTextTokens（与 spill 等模块同口径，非 ASCII 按一字一 token 粗估，宁高勿低） */
  estimate?: TextTokenEstimator
}

/** 首行概述：跳过空行，去掉行首 Markdown 标题 `#`（只剩 `#` 的行当空行），超过 `maxChars` 个码点截断 */
function firstLineOf(content: string, maxChars: number): string {
  for (const line of content.split(/\r?\n/)) {
    const text = line.replace(/^\s*#+\s*/, "").trim()
    if (text.length === 0) continue
    // 码点数不会多于 UTF-16 长度：没超就不必拆
    if (text.length <= maxChars) return text
    const chars = Array.from(text)
    return chars.length > maxChars ? `${chars.slice(0, maxChars).join("")}…` : text
  }
  return ""
}

interface Entry {
  block: string
  /**
   * 模型看完这一条就知道文件的全部内容：空的、带全文的、只有一行且首行原样露出的。
   * 正文开头有空行的不算：展示时去掉了首尾空白，模型照着数出来的行号会差几行
   */
  whole: boolean
}

type EntryLimits = Required<Pick<MemoryIndexLimits, "firstLineMaxChars" | "estimate">>
type EntryOf = (file: MemoryIndexFile, limits: EntryLimits) => Entry

const startsWithBlankLine = (content: string) => /^\s*\n/.test(content)

/** 记忆目录里的一条：路径 + 首行。全都是首行，不加标注；只剩 `#` 的文件没有首行可露，只有路径 */
const listedEntry: EntryOf = (file, limits) => {
  const body = file.content.trim()
  if (body.length === 0) return { block: `${file.path} (empty)`, whole: true }
  const line = firstLineOf(body, limits.firstLineMaxChars)
  return {
    block: line ? `${file.path}\n${line}` : file.path,
    whole: line === body && !startsWithBlankLine(file.content),
  }
}

/**
 * 删除文件夹被拒时列给模型看的一条：不超过 `fullTokens` 的给全文、其余给首行，逐条标明是哪种。
 * 与目录刻意不同：模型马上要决定删不删，短的直接看全，省一轮逐个打开
 */
const detailedEntry =
  (fullTokens: number): EntryOf =>
  (file, limits) => {
    const body = file.content.trim()
    if (body.length === 0) return { block: `${file.path} (empty)`, whole: true }
    if (limits.estimate(body) <= fullTokens)
      return { block: `${file.path} (full)\n${body}`, whole: !startsWithBlankLine(file.content) }
    const line = firstLineOf(body, limits.firstLineMaxChars)
    return { block: line ? `${file.path} (first line)\n${line}` : `${file.path} (first line)`, whole: false }
  }
/** 删除文件夹被拒时，没变过的文件不超过它（token）就给全文 */
const DETAILED_FULL_TOKENS = 100

/**
 * 逐条累加的排版器：渲染（纯函数）、读取（读满即停）与"删除文件夹被拒时列出里面的文件"共用，累加与截断只此一份。
 * `entry` 是一条长什么样；`header` 给 null 即不要开头那句（也不计入预算）；`dir` 是末尾那句让模型去 view 的路径
 */
function indexBuilder(
  limits: MemoryIndexLimits,
  { entry, header, dir }: { entry: EntryOf; header: string | null; dir: string } = {
    entry: listedEntry,
    header: MEMORY_INDEX_HEADER,
    dir: MEMORY_ROOT,
  },
) {
  const full: Required<MemoryIndexLimits> = {
    ...limits,
    firstLineMaxChars: limits.firstLineMaxChars ?? MEMORY_INDEX_FIRST_LINE_MAX_CHARS,
    estimate: limits.estimate ?? defaultTextTokens,
  }
  assertFirstLineMaxChars(full.firstLineMaxChars)
  const blocks: string[] = []
  /** 放进来了、且模型看完就知道全部内容的文件 */
  const whole: MemoryIndexFile[] = []
  const detailed = detailedEntry(Number.POSITIVE_INFINITY)
  let used = header === null ? 0 : full.estimate(header)
  /** 放不下而省略的文件数：一旦大于 0，之后的条目都不再放（按路径顺序截断） */
  let omitted = 0
  /** 读取失败而跳过的文件数：不影响后面的条目，只计进末尾那句 */
  let unread = 0
  /** 先估算再追加；放不下（或之前已经放不下）返回 false */
  const push = (block: string): boolean => {
    if (omitted > 0) return false
    // 条目之间空一行：分隔符算进本条
    const cost = full.estimate(`\n\n${block}`)
    if (used + cost > full.maxTokens) return false
    used += cost
    blocks.push(block)
    return true
  }
  return {
    addFile(file: MemoryIndexFile): void {
      const e = entry(file, full)
      if (!push(e.block)) omitted++
      else if (e.whole) whole.push(file)
    },
    /** 不管多长都放全文；剩下的地方放不下就什么都不放、返回 false，由调用方退回 `addFile` */
    addWholeFile(file: MemoryIndexFile): boolean {
      const e = detailed(file, full)
      if (!push(e.block)) return false
      if (e.whole) whole.push(file)
      return true
    },
    /** 宿主声明、还没有文件的常设目录：放不下就算了（空目录，省掉不丢信息） */
    addEmptyDirectory(path: string): void {
      push(`${path}/ (empty directory)`)
    },
    unreadable(): void {
      unread++
    },
    /** 已经放不下：之后的文件不必再读，直接计数 */
    get saturated(): boolean {
      return omitted > 0
    },
    omit(n: number): void {
      omitted += n
    },
    text(): string {
      const parts = header === null ? [...blocks] : [header, ...blocks]
      const more = omitted + unread
      if (more > 0) {
        parts.push(`…and ${more} more ${more === 1 ? "file" : "files"}; view \`${dir}\` to see them.`)
      }
      return parts.join("\n\n")
    },
    whole: whole as readonly MemoryIndexFile[],
  }
}

/** 排好版的文字，与其中模型看完就算看过的文件（被上限挤掉的、首行之外还有内容的不在内） */
export interface RenderedMemoryFiles {
  text: string
  whole: readonly MemoryIndexFile[]
}

/**
 * 列出一个文件夹里的全部文件（内部用：删除文件夹被拒时附给模型看），每条怎么排见 `detailedEntry`。
 * `changed` 里的放全文：只露首行的话，改动多半看不见，模型却会以为自己看过了；整份上限放不下的退回首行，记在 `cut` 里。
 * 上限用缺省值、不跟宿主的 `index` 选项走：没开目录时也要能用
 */
export function renderDirectoryFiles(
  files: readonly MemoryIndexFile[],
  dir: string,
  changed: readonly string[],
): RenderedMemoryFiles & { cut: readonly string[] } {
  const b = indexBuilder(
    { maxTokens: DEFAULT_MEMORY_INDEX_MAX_TOKENS },
    { entry: detailedEntry(DETAILED_FULL_TOKENS), header: null, dir },
  )
  const cut: string[] = []
  for (const f of files) {
    if (changed.includes(f.path)) {
      if (b.addWholeFile(f)) continue
      cut.push(f.path)
    }
    b.addFile(f)
  }
  return { text: b.text(), whole: b.whole, cut }
}

type IndexEntry = { kind: "file"; path: string } | { kind: "dir"; path: string }

/**
 * 文件与"还没有文件的常设目录"按路径字典序合成条目。目录只列最深的那层（祖先由路径自明），
 * 有文件落在其下的目录不列（文件条目已说明它存在）
 */
function entriesOf(paths: readonly string[], directories: Iterable<string>): IndexEntry[] {
  const dirs = [...directories]
  const empty = dirs.filter(
    (d) => !paths.some((p) => p.startsWith(`${d}/`)) && !dirs.some((other) => other.startsWith(`${d}/`)),
  )
  const entries: IndexEntry[] = [
    ...paths.map((path) => ({ kind: "file" as const, path })),
    ...empty.map((path) => ({ kind: "dir" as const, path })),
  ]
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/**
 * 渲染索引（纯函数）：文件与空的常设目录按路径字典序，逐条先估算再追加，追加后会超过 `maxTokens` 的那个文件及其后全部不放
 * （第一条也适用），末尾写 "…and N more files"（这一行不计入 `maxTokens`）。宿主换了自己的 rules 时可拿它对照索引长什么样
 */
export function renderMemoryIndex(
  files: readonly MemoryIndexFile[],
  limits: MemoryIndexLimits,
  emptyDirectories: readonly string[] = [],
): string {
  const b = indexBuilder(limits)
  const byPath = new Map(files.map((f) => [f.path, f]))
  for (const e of entriesOf([...byPath.keys()], emptyDirectories)) {
    if (e.kind === "dir") b.addEmptyDirectory(e.path)
    else b.addFile(byPath.get(e.path) as MemoryIndexFile)
  }
  return b.text()
}

/** 模型经 memory 工具打得开的路径：规范化后不变（存储里宿主直接写的怪键不列，列了模型也打不开） */
function isReachable(path: string): boolean {
  try {
    return resolveMemoryPath(path) === path
  } catch {
    return false
  }
}

/** 读取失败的占位（与 null"已被删掉"区分），带上原因给告警 */
class Unreadable {
  constructor(readonly error: unknown) {}
}

export interface LoadMemoryIndexOptions {
  /** 宿主中止：批与批之间检查，中止即抛出中止原因 */
  signal?: AbortSignal
  /** 有文件读失败（跳过它、计进末尾那句）时调一次，带第一个错误；全部读失败时不调，改为抛出 */
  onReadError?: (error: unknown) => void
}

/** 一次并发读几个文件：段起点才读一次，但别让几百个文件同时打到存储 */
const READ_BATCH = 16

/**
 * 从记忆存储读出索引文字；目录里既没有文件也没有宿主声明的常设目录时返回 undefined（调用方换成"目录是空的"）。
 * 读满即停：放不下之后的文件只计数、不读，I/O 随索引上限封顶。列举与读取之间被删掉的文件跳过、不计数；
 * 部分文件读取失败：跳过它们、计进末尾那句（模型 view 得到），经 `onReadError` 报一次。
 * 一个都没读成功（也没有空的常设目录）而有读取失败的：抛出第一个错误——绝不能把"读不出来"说成"目录是空的"。
 * 列举失败照常抛出
 */
export async function loadMemoryIndex(
  fs: MemoryFs,
  limits: MemoryIndexLimits,
  opts: LoadMemoryIndexOptions = {},
): Promise<string | undefined> {
  return (await readMemoryIndex(fs, limits, opts))?.text
}

/** `loadMemoryIndex` 的本体，另带出"模型看完就算看过"的文件（内部用：memory() 把它们的摘要记进快照说明） */
export async function readMemoryIndex(
  fs: MemoryFs,
  limits: MemoryIndexLimits,
  opts: LoadMemoryIndexOptions = {},
): Promise<RenderedMemoryFiles | undefined> {
  const { signal, onReadError } = opts
  const paths = (await fs.listUnder(MEMORY_ROOT)).filter(isReachable)
  const entries = entriesOf(paths, fs.directories ?? [])
  if (entries.length === 0) return undefined
  const b = indexBuilder(limits)
  let shown = 0
  let firstError: Unreadable | undefined
  for (let i = 0; i < entries.length; i += READ_BATCH) {
    signal?.throwIfAborted()
    const batch = entries.slice(i, i + READ_BATCH)
    if (b.saturated) {
      b.omit(entries.slice(i).filter((e) => e.kind === "file").length)
      break
    }
    const contents = await Promise.all(
      batch.map((e) =>
        // 包一层 then：宿主的 read 同步抛错也落进 catch
        e.kind === "file"
          ? Promise.resolve()
              .then(() => fs.read(e.path))
              .catch((error: unknown) => new Unreadable(error))
          : null,
      ),
    )
    for (const [k, e] of batch.entries()) {
      if (e.kind === "dir") {
        shown++
        b.addEmptyDirectory(e.path)
        continue
      }
      const content = contents[k]
      if (content instanceof Unreadable) {
        firstError ??= content
        b.unreadable()
        continue
      }
      if (content === null || content === undefined) continue
      shown++
      b.addFile({ path: e.path, content })
    }
  }
  if (firstError) {
    if (shown === 0 && !b.saturated) throw firstError.error
    onReadError?.(firstError.error)
  }
  // 列出来的文件读的时候全没了、也没有常设目录：与空目录同一句话
  if (shown === 0 && !b.saturated) return undefined
  return { text: b.text(), whole: b.whole }
}
