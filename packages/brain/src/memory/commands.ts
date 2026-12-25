/**
 * memory 工具的六个 command：入参解析 + 在 MemoryStore 上执行（技术方案 §9.6）。
 *
 * 形状与返回文案对齐 Anthropic `memory_20250818` 的参考实现（platform.claude.com/docs/.../memory-tool），
 * 让模型已有的使用习惯直接迁移；差异只在几处更诚实或更安全的地方：
 * - `create` 对已存在的文件是**覆盖**（工具说明本来就写"creates or overwrites"），回执里说明替换了旧内容
 * - `view` 超长文件按字符上限截断并提示用 `view_range` 续读；写类操作有单文件大小上限
 * - 目录在 KV 式存储里是隐含的（有以它为前缀的文件就算存在），所以 `create` 到目录路径、对目录 `str_replace` 都报错
 * - 宿主可声明常设目录（`memory({ directories })`）：下面还没有文件也算存在，`view` 返回空列表而不是"不存在"，
 *   上级目录的列表里也列出它；删 / 改名一个空的常设目录如实说"是空的"（目录本身由宿主声明，模型删不掉）
 *
 * 全部是纯的存储操作，不知道 Socket / 事件 / 命名空间：命名空间由 memory.ts 用 `bindMemoryFs` 包一层。
 * `rename` 目录与 `delete` 目录不是原子的（MemoryStore 没有事务）；顺序都是"先写后删"，中途失败最多多出重复，不会丢。
 *
 * 并发（BUG-261212-7）：两个会话可能同时改同一份记忆（同一用户多开、共享命名空间），会话租约管不到。
 * 存储有条件写（`MemoryFs.writeIf`）时，写与删都把这条命令读到的版本带进去，中间被别人改过就不动、回冲突让模型重读
 * （不自动重试：按行号插入的位置可能已经变了）。目录 `delete` 逐个文件条件删除，被改过的留下、如实说；
 * 目录 `rename` 仍有残余窗口（与别人的编辑交错时可能带走旧内容）。没有条件写的存储退回覆盖写（memory.ts 告警一次）。
 *
 * 过期（2026-12-25，Onkeep 建议 9）：条件写只管一条命令之内，管不到"模型手里的内容早已过期"。给了 `seen` 时，会盖掉或
 * 放错位置的操作先比对模型看到的是不是现在这一版（seen.ts）：覆盖已有文件的 `create`、`insert_line` > 0 的 `insert`、`delete`。
 * 不符就什么都不动，把现在的内容附上——附过就算看过，模型下一步可以直接重做。`str_replace` 原文对不上自然会失败，
 * `rename` 不改内容，都不比。不设开关：模型总有办法继续，关掉的后果是用户数据无声丢失。
 */
import type { MemoryOpPayload, MemoryStore } from "@reinsjs/core"
import { byteLength, formatFileView, humanSize, numbered, splitLines } from "../shared/view.js"
import { type MemoryIndexFile, renderDirectoryFiles } from "./memory-index.js"
import { isUnder, MEMORY_ROOT, resolveMemoryPath } from "./paths.js"
import { contentDigest, directoryDigest } from "./seen.js"

// 度量与行号格式在 ../shared/view.ts（与 skills 共用，S1 抽出）；这里再导出是为了不改本模块的公开面
export { byteLength, humanSize }

export type MemoryOp = "view" | "create" | "str_replace" | "insert" | "delete" | "rename"

export type MemoryCommand =
  | { command: "view"; path: string; viewRange?: [number, number] }
  | { command: "create"; path: string; fileText: string }
  | { command: "str_replace"; path: string; oldStr: string; newStr: string }
  | { command: "insert"; path: string; insertLine: number; insertText: string }
  | { command: "delete"; path: string }
  | { command: "rename"; oldPath: string; newPath: string }

export const MEMORY_COMMANDS: readonly MemoryOp[] = [
  "view",
  "create",
  "str_replace",
  "insert",
  "delete",
  "rename",
]

export const MEMORY_INPUT_SCHEMA = {
  type: "object",
  properties: {
    command: {
      type: "string",
      enum: MEMORY_COMMANDS,
      description: "The operation to perform.",
    },
    path: {
      type: "string",
      description: "Absolute path under /memories. Used by every command except rename.",
    },
    view_range: {
      type: "array",
      items: { type: "integer" },
      minItems: 2,
      maxItems: 2,
      description:
        "view only: [start_line, end_line], 1-indexed and inclusive; end_line -1 means to the end of the file.",
    },
    file_text: { type: "string", description: "create: the full content of the file." },
    old_str: {
      type: "string",
      description: "str_replace: the exact text to replace; it must occur exactly once in the file.",
    },
    new_str: { type: "string", description: "str_replace: the replacement text. Omit to delete old_str." },
    insert_line: {
      type: "integer",
      minimum: 0,
      description: "insert: insert after this line number; 0 inserts at the top of the file.",
    },
    insert_text: { type: "string", description: "insert: the text to insert." },
    old_path: { type: "string", description: "rename: the current path." },
    new_path: { type: "string", description: "rename: the new path; it must not exist yet." },
  },
  required: ["command"],
  additionalProperties: false,
} as const

/**
 * 只读（`memory({ readOnly: true })`，2026-12-15）的入参 schema：`command` 只有 view，只保留 view 用得到的字段。
 * 与完整版分开写，不靠运行时裁剪：模型看到的就是一个只能看的工具
 */
export const MEMORY_READONLY_INPUT_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "string", enum: ["view"], description: "The operation to perform." },
    path: MEMORY_INPUT_SCHEMA.properties.path,
    view_range: MEMORY_INPUT_SCHEMA.properties.view_range,
  },
  required: ["command"],
  additionalProperties: false,
} as const

/** 只读时拒绝非 view 命令的那句（validate 与 execute 共用） */
export const MEMORY_READONLY_TEXT = "Memory is read-only in this session; only view is available."

/** 只读版的入参解析：非 view 一律按只读拒绝（报错只提 view），view 走完整版的解析 */
export function parseMemoryViewCommand(raw: unknown): MemoryCommand {
  if (typeof raw !== "object" || raw === null)
    throw new RangeError("memory expects an object with a `command`")
  if ((raw as Record<string, unknown>).command !== "view") throw new RangeError(MEMORY_READONLY_TEXT)
  return parseMemoryCommand(raw)
}

/** 解析并校验模型给的入参：路径在这里就规范化（防穿越），字段缺失或类型不对抛 RangeError */
export function parseMemoryCommand(raw: unknown): MemoryCommand {
  if (typeof raw !== "object" || raw === null)
    throw new RangeError("memory expects an object with a `command`")
  const o = raw as Record<string, unknown>
  const command = o.command
  if (typeof command !== "string" || !(MEMORY_COMMANDS as readonly string[]).includes(command)) {
    throw new RangeError(
      `Unknown \`command\` ${JSON.stringify(command)}; expected one of ${MEMORY_COMMANDS.join(", ")}`,
    )
  }
  const op = command as MemoryOp
  const str = (key: string): string => {
    if (typeof o[key] !== "string")
      throw new RangeError(`\`${key}\` is required for ${op} and must be a string`)
    return o[key] as string
  }

  switch (op) {
    case "view": {
      const path = resolveMemoryPath(o.path)
      if (o.view_range === undefined) return { command: op, path }
      const r = o.view_range
      if (!Array.isArray(r) || r.length !== 2 || !r.every((n) => Number.isInteger(n))) {
        throw new RangeError("`view_range` must be [start_line, end_line] with integer values")
      }
      const [start, end] = r as [number, number]
      if (start < 1) throw new RangeError("`view_range` start_line must be ≥ 1")
      if (end !== -1 && end < start)
        throw new RangeError("`view_range` end_line must be ≥ start_line, or -1 for the end")
      return { command: op, path, viewRange: [start, end] }
    }
    case "create":
      return { command: op, path: resolveMemoryPath(o.path), fileText: str("file_text") }
    case "str_replace": {
      const oldStr = str("old_str")
      if (oldStr.length === 0) throw new RangeError("`old_str` must not be empty")
      if (o.new_str !== undefined && typeof o.new_str !== "string")
        throw new RangeError("`new_str` must be a string")
      return {
        command: op,
        path: resolveMemoryPath(o.path),
        oldStr,
        newStr: (o.new_str as string | undefined) ?? "",
      }
    }
    case "insert": {
      if (!Number.isInteger(o.insert_line) || (o.insert_line as number) < 0) {
        throw new RangeError("`insert_line` is required for insert and must be an integer ≥ 0")
      }
      return {
        command: op,
        path: resolveMemoryPath(o.path),
        insertLine: o.insert_line as number,
        insertText: str("insert_text"),
      }
    }
    case "delete":
      return { command: op, path: resolveMemoryPath(o.path) }
    case "rename":
      return {
        command: op,
        oldPath: resolveMemoryPath(o.old_path, "old_path"),
        newPath: resolveMemoryPath(o.new_path, "new_path"),
      }
  }
}

// ---- 存储适配 ----

/** 命令执行看到的存储：路径都是模型可见形态（/memories/...），命名空间在这层之下 */
export interface MemoryFs {
  read(path: string): Promise<string | null>
  write(path: string, content: string): Promise<void>
  delete(path: string): Promise<void>
  /**
   * 可选：条件写，语义同 core `MemoryStore.writeIf`（当前内容严格等于 `expected` 才动手，null = 不存在；`content` null = 删除；
   * 返回是否生效）。有它时写、删与单文件改名不会盖掉别的会话刚写下的内容；没有就退回直接覆盖
   */
  writeIf?(path: string, expected: string | null, content: string | null): Promise<boolean>
  /** 目录下任意深度的全部文件路径，字典序 */
  listUnder(dir: string): Promise<string[]>
  /** 宿主声明的常设目录（模型可见的规范路径，已含祖先、不含根）：没有文件也算存在。缺省没有 */
  readonly directories?: ReadonlySet<string>
}

/**
 * 常设目录展开成"自己 + 全部祖先"（不含根）：声明 `/memories/team/shared` 时 `/memories/team` 也必须是目录，
 * 否则 view 上级说不存在、view 下级却有内容，自相矛盾。入参须是已规范的模型可见路径。
 */
export function expandMemoryDirectories(dirs: readonly string[]): ReadonlySet<string> {
  const out = new Set<string>()
  for (const d of dirs) {
    for (let p = d; p !== MEMORY_ROOT && p.length > MEMORY_ROOT.length; p = p.slice(0, p.lastIndexOf("/"))) {
      out.add(p)
    }
  }
  return out
}

/**
 * 把 MemoryStore 绑到一个命名空间前缀上：存储里的键 = prefix + 模型可见路径。
 * 多用户宿主用它给每个 principal 一块独立的 /memories（`memory({ namespace })`）。
 */
export function bindMemoryFs(store: MemoryStore, prefix = "", directories?: ReadonlySet<string>): MemoryFs {
  // 只在存储有条件写时挂上；调用写成 `store.writeIf(...)` 而不取方法引用——存储类的实现依赖 this
  const conditional: Pick<MemoryFs, "writeIf"> =
    typeof store.writeIf === "function"
      ? {
          writeIf: (path, expected, content) =>
            (store as Required<Pick<MemoryStore, "writeIf">>).writeIf(prefix + path, expected, content),
        }
      : {}
  return {
    ...(directories !== undefined && directories.size > 0 ? { directories } : {}),
    ...conditional,
    read: (path) => store.read(prefix + path),
    write: (path, content) => store.write(prefix + path, content),
    delete: (path) => store.delete(prefix + path),
    async listUnder(dir) {
      const keyPrefix = `${prefix}${dir}/`
      const keys = await store.list(keyPrefix)
      // list 按前缀过滤是存储契约；再过一遍是防后端把 "/memories/a" 也算进 "/memories/" 之类的宽松实现
      return keys
        .filter((k) => k.startsWith(keyPrefix))
        .map((k) => k.slice(prefix.length))
        .sort()
    },
  }
}

// ---- 执行 ----

export interface MemoryLimits {
  /** 单文件上限（UTF-8 字节）：create / str_replace / insert 写出的结果超过即拒绝 */
  maxFileBytes: number
  /** view 单次最多返回的字符数（正文部分）；超过按行截断并提示用 view_range 续读 */
  maxViewChars: number
}

export interface MemoryOutcome {
  /** 给模型看的文字 */
  text: string
  isError: boolean
  /**
   * 要留的痕（`memory_op` 载荷），按顺序。失败时通常没有；例外是因内容已过期被拒绝（附给模型看的内容记成 `view`）
   * 与文件夹只删掉一部分（记成 `delete`）
   */
  ops?: readonly MemoryOpPayload[]
}

/** 模型看到的各路径是哪一版（`seenMemoryOf`）。只在需要比对时才调：它要读整条会话日志 */
export type SeenMemory = () => Promise<ReadonlyMap<string, string>>

/** 某个字符偏移落在第几行（1-indexed） */
function lineOfOffset(content: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) if (content.charCodeAt(i) === 10) line++
  return line
}

/** 编辑点附近的片段（前后各 context 行），供模型核对改动 */
function snippetAround(content: string, centerLine: number, spanLines: number, context = 4): string {
  const { lines } = splitLines(content)
  const from = Math.max(1, centerLine - context)
  const to = Math.min(lines.length, centerLine + spanLines - 1 + context)
  return numbered(lines.slice(from - 1, to), from)
}

const ok = (text: string, op: MemoryOpPayload): MemoryOutcome => ({ text, isError: false, ops: [op] })
const fail = (text: string): MemoryOutcome => ({ text, isError: true })
const notFound = (path: string) => fail(`The path ${path} does not exist. Please provide a valid path.`)
/** 条件写落空：这条命令读到之后被别的会话改过（或删了），什么都没动。不写 memory_op；不自动重试，交给模型重读后再改 */
const conflict = (path: string) =>
  fail(
    `Error: The file ${path} was changed or removed by another session after it was read; nothing was written. View it again and redo the edit.`,
  )

/**
 * 写回（`next` 为 null 即删除）：有条件写就以读到的内容为前提（被别人改过即返回 false），没有就直接写（BUG-261212-7）
 */
async function writeBack(
  fs: MemoryFs,
  path: string,
  readContent: string | null,
  next: string | null,
): Promise<boolean> {
  if (fs.writeIf) return fs.writeIf(path, readContent, next)
  await (next === null ? fs.delete(path) : fs.write(path, next))
  return true
}

/**
 * 模型看到的不是现在这一版（或没看过）就拒绝，附上现在的内容；看过返回 undefined。没给 `seen` 不比对。
 * `digest` 是现在内容的摘要
 */
async function refuseUnseen(
  path: string,
  content: string,
  digest: string,
  seen: SeenMemory | undefined,
  limits: MemoryLimits,
): Promise<MemoryOutcome | undefined> {
  if (!seen) return undefined
  const last = (await seen()).get(path)
  if (last === digest) return undefined
  const why =
    last === undefined
      ? `Nothing was changed: ${path} exists, and nothing in this session shows that you had seen its current content before sending this command. This is the file now; if your change still makes sense, redo it with this content in mind.`
      : `Nothing was changed: ${path} is no longer the version you last saw, so this command was based on outdated content. The user or another session may have edited it. This is the file now; if your change still makes sense, redo it against this version and keep what others added.`
  const v = formatFileView(path, content, { maxChars: limits.maxViewChars, rangeField: "view_range" })
  if (v.error !== undefined) return fail(v.error)
  // 太长放不全时，别人改的可能正好在没显示的部分：不说清，模型照原样重做就把它盖掉了
  const rest = v.truncated
    ? " The file is too long to show in full here and the part you have not seen may matter: read the rest before you redo the change."
    : ""
  return {
    text: `${why}${rest}\n\n${v.text}`,
    isError: true,
    ops: [{ op: "view", path, bytes: byteLength(content), digest }],
  }
}

async function isDirectory(fs: MemoryFs, path: string): Promise<boolean> {
  if (path === MEMORY_ROOT || fs.directories?.has(path) === true) return true
  return (await fs.listUnder(path)).length > 0
}

/** 读文件供编辑：不存在 / 是目录都给出面向模型的解释 */
async function readForEdit(
  fs: MemoryFs,
  path: string,
): Promise<{ content: string } | { error: MemoryOutcome }> {
  const content = await fs.read(path)
  if (content !== null) return { content }
  if (await isDirectory(fs, path))
    return { error: fail(`Error: The path ${path} is a directory, not a file.`) }
  return { error: fail(`Error: The path ${path} does not exist. Please provide a valid path.`) }
}

function checkSize(path: string, content: string, limits: MemoryLimits): MemoryOutcome | undefined {
  const size = byteLength(content)
  if (size <= limits.maxFileBytes) return undefined
  return fail(
    `Error: The resulting file ${path} would be ${humanSize(size)} (${size} bytes); memory files are limited to ${humanSize(limits.maxFileBytes)}. Split it into smaller files or keep only what a future session will need.`,
  )
}

/** 执行一条命令。不给 `seen` 就不比对模型看到的是哪一版（直接当存储函数用时） */
export async function executeMemoryCommand(
  fs: MemoryFs,
  cmd: MemoryCommand,
  limits: MemoryLimits,
  seen?: SeenMemory,
): Promise<MemoryOutcome> {
  switch (cmd.command) {
    case "view":
      return view(fs, cmd.path, cmd.viewRange, limits)
    case "create":
      return create(fs, cmd.path, cmd.fileText, limits, seen)
    case "str_replace":
      return strReplace(fs, cmd.path, cmd.oldStr, cmd.newStr, limits)
    case "insert":
      return insert(fs, cmd.path, cmd.insertLine, cmd.insertText, limits, seen)
    case "delete":
      return remove(fs, cmd.path, limits, seen)
    case "rename":
      return rename(fs, cmd.oldPath, cmd.newPath)
  }
}

async function view(
  fs: MemoryFs,
  path: string,
  range: [number, number] | undefined,
  limits: MemoryLimits,
): Promise<MemoryOutcome> {
  const content = await fs.read(path)
  if (content === null) {
    if (!(await isDirectory(fs, path))) return notFound(path)
    return listing(fs, path)
  }
  const v = formatFileView(path, content, { range, maxChars: limits.maxViewChars, rangeField: "view_range" })
  if (v.error !== undefined) return fail(v.error)
  return ok(v.text, {
    op: "view",
    path,
    bytes: byteLength(content),
    digest: await contentDigest(content),
  })
}

/** 目录列表：最多两层深，目录只列名字与合计大小，与参考实现的格式一致（大小 TAB 路径） */
async function listing(fs: MemoryFs, dir: string): Promise<MemoryOutcome> {
  const files = await fs.listUnder(dir)
  const sizes = new Map<string, number>()
  await Promise.all(
    files.map(async (f) => {
      sizes.set(f, byteLength((await fs.read(f)) ?? ""))
    }),
  )
  // 条目：一层与两层深的文件原样列出；更深的归并到它所在的两层目录
  const entries = new Map<string, number>()
  let total = 0
  for (const f of files) {
    const size = sizes.get(f) ?? 0
    total += size
    const rel = f.slice(dir.length + 1).split("/")
    const first = `${dir}/${rel[0]}`
    if (rel.length === 1) {
      entries.set(first, size)
      continue
    }
    entries.set(first, (entries.get(first) ?? 0) + size)
    const second = `${first}/${rel[1]}`
    if (rel.length >= 2) entries.set(second, (entries.get(second) ?? 0) + size)
  }
  // 常设目录即使还空着也列出（两层以内），让模型一眼看到记忆的分层；祖先已在集合里，不必另补
  for (const d of fs.directories ?? []) {
    if (isUnder(dir, d) && d.slice(dir.length + 1).split("/").length <= 2 && !entries.has(d))
      entries.set(d, 0)
  }
  const rows = [`${humanSize(total)}\t${dir}`]
  for (const p of [...entries.keys()].sort()) rows.push(`${humanSize(entries.get(p) ?? 0)}\t${p}`)
  return ok(`Here're the files and directories up to 2 levels deep in ${dir}:\n${rows.join("\n")}`, {
    op: "view",
    path: dir,
  })
}

async function create(
  fs: MemoryFs,
  path: string,
  fileText: string,
  limits: MemoryLimits,
  seen: SeenMemory | undefined,
): Promise<MemoryOutcome> {
  if (path === MEMORY_ROOT) return fail(`Error: ${MEMORY_ROOT} is the memory root directory, not a file.`)
  const existing = await fs.read(path)
  if (existing === null && (await isDirectory(fs, path))) {
    return fail(`Error: ${path} is a directory; choose a file path inside it or elsewhere.`)
  }
  const tooBig = checkSize(path, fileText, limits)
  if (tooBig) return tooBig
  // 内容逐字相同时覆盖不丢东西：上次写完、结果没送达（"结果未知"）后重做就是这样
  if (existing !== null && existing !== fileText) {
    const refused = await refuseUnseen(path, existing, await contentDigest(existing), seen, limits)
    if (refused) return refused
  }
  if (!(await writeBack(fs, path, existing, fileText))) return conflict(path)
  return ok(
    existing === null
      ? `File created successfully at: ${path}`
      : `File created successfully at: ${path} (replaced the previous content)`,
    { op: "create", path, bytes: byteLength(fileText), digest: await contentDigest(fileText) },
  )
}

async function strReplace(
  fs: MemoryFs,
  path: string,
  oldStr: string,
  newStr: string,
  limits: MemoryLimits,
): Promise<MemoryOutcome> {
  const r = await readForEdit(fs, path)
  if ("error" in r) return r.error
  const { content } = r
  const hits: number[] = []
  for (let i = content.indexOf(oldStr); i !== -1; i = content.indexOf(oldStr, i + oldStr.length)) hits.push(i)
  if (hits.length === 0) {
    return fail(`No replacement was performed, old_str \`${oldStr}\` did not appear verbatim in ${path}.`)
  }
  if (hits.length > 1) {
    const lines = hits.map((h) => lineOfOffset(content, h)).join(", ")
    return fail(
      `No replacement was performed. Multiple occurrences of old_str \`${oldStr}\` in lines: ${lines}. Please ensure it is unique`,
    )
  }
  const at = hits[0] as number
  const next = content.slice(0, at) + newStr + content.slice(at + oldStr.length)
  const tooBig = checkSize(path, next, limits)
  if (tooBig) return tooBig
  if (!(await writeBack(fs, path, content, next))) return conflict(path)
  const line = lineOfOffset(next, at)
  const span = Math.max(1, newStr.split("\n").length)
  return ok(
    `The memory file has been edited.\nHere's a snippet of ${path} around the edit:\n${snippetAround(next, line, span)}`,
    {
      op: "str_replace",
      path,
      bytes: byteLength(next),
      digest: await contentDigest(next),
      baseDigest: await contentDigest(content),
    },
  )
}

async function insert(
  fs: MemoryFs,
  path: string,
  insertLine: number,
  insertText: string,
  limits: MemoryLimits,
  seen: SeenMemory | undefined,
): Promise<MemoryOutcome> {
  const r = await readForEdit(fs, path)
  if ("error" in r) return r.error
  const baseDigest = await contentDigest(r.content)
  // 行号是照模型看到的那一版给的。先于行号范围检查：用户删短了文件时，要让它看到现在的内容，不是只收到一句越界。
  // 插在最前面（0）位置不会错，不比
  if (insertLine > 0) {
    const refused = await refuseUnseen(path, r.content, baseDigest, seen, limits)
    if (refused) return refused
  }
  const { lines, trailingNewline } = splitLines(r.content)
  if (insertLine > lines.length) {
    return fail(
      `Error: Invalid \`insert_line\` parameter: ${insertLine}. It should be within the range of lines of the file: [0, ${lines.length}]`,
    )
  }
  const inserted = (insertText.endsWith("\n") ? insertText.slice(0, -1) : insertText).split("\n")
  lines.splice(insertLine, 0, ...inserted)
  // 原文件末尾有换行就保留这个习惯；空文件插入后按有换行结尾算（下一次 insert 才不会把它当一行拼接）
  const next = lines.join("\n") + (trailingNewline || r.content.length === 0 ? "\n" : "")
  const tooBig = checkSize(path, next, limits)
  if (tooBig) return tooBig
  if (!(await writeBack(fs, path, r.content, next))) return conflict(path)
  return ok(
    `The file ${path} has been edited.\nHere's a snippet of ${path} around the edit:\n${snippetAround(next, insertLine + 1, inserted.length)}`,
    { op: "insert", path, bytes: byteLength(next), digest: await contentDigest(next), baseDigest },
  )
}

async function remove(
  fs: MemoryFs,
  path: string,
  limits: MemoryLimits,
  seen: SeenMemory | undefined,
): Promise<MemoryOutcome> {
  if (path === MEMORY_ROOT) {
    return fail(
      `Error: The memory root ${MEMORY_ROOT} cannot be deleted. Delete individual files or directories under it.`,
    )
  }
  const content = await fs.read(path)
  if (content !== null) {
    const refused = await refuseUnseen(path, content, await contentDigest(content), seen, limits)
    if (refused) return refused
    if (!(await writeBack(fs, path, content, null))) return conflict(path)
    return ok(`Successfully deleted ${path}`, { op: "delete", path, bytes: byteLength(content) })
  }
  const children = await fs.listUnder(path)
  if (children.length === 0) {
    if (fs.directories?.has(path))
      return fail(`Error: The directory ${path} is empty; there is nothing to delete`)
    return fail(`Error: The path ${path} does not exist`)
  }
  // 先全部读出并比对，通过后才动手：有一个不符就一个都不删
  const files: MemoryIndexFile[] = []
  for (const child of children) {
    const text = await fs.read(child)
    if (text !== null) files.push({ path: child, content: text })
  }
  if (files.length === 0) return fail(`Error: The path ${path} does not exist`)
  const refused = await refuseUnseenDirectory(path, files, seen)
  if (refused) return refused

  let bytes = 0
  let deletedAny = false
  /** 读到之后被别人改过、留下的；同时被别人删掉的不算（反正也没了） */
  const kept: string[] = []
  for (const f of files) {
    if (await writeBack(fs, f.path, f.content, null)) {
      bytes += byteLength(f.content)
      deletedAny = true
    } else if ((await fs.read(f.path)) !== null) {
      kept.push(f.path)
    }
  }
  const op: MemoryOpPayload = { op: "delete", path, bytes }
  if (kept.length === 0) return ok(`Successfully deleted ${path} (${files.length} files)`, op)
  return {
    text: `Error: ${path} was only partly deleted: ${files.length - kept.length} of ${files.length} files are gone. These were changed by another session in the meantime and were left as they are: ${kept.join(", ")}. View them before deciding whether they should still go.`,
    isError: true,
    ...(deletedAny ? { ops: [op] } : {}),
  }
}

/**
 * 删文件夹前的比对：里面每个文件都看过现在这一版，或这个文件夹刚按现在的样子列给模型看过，就放行（返回 undefined）。
 * 否则列出里面的全部文件：再删一次即可，不用逐个打开。带了全文的和空的也算看过了，之后逐个动它们不会再被拦。
 *
 * 看过之后变了的附全文，放不下的明说先打开：只露首行时用户加在后面的内容看不出来，光点名也不够，模型会以为列表就是全部、
 * 再删一次就把它丢了。同时点名是哪些文件、为什么：只是没打开过的，不说清会被误以为有人改过
 */
async function refuseUnseenDirectory(
  dir: string,
  files: readonly MemoryIndexFile[],
  seen: SeenMemory | undefined,
): Promise<MemoryOutcome | undefined> {
  if (!seen) return undefined
  const digests = new Map(
    await Promise.all(files.map(async (f) => [f.path, await contentDigest(f.content)] as const)),
  )
  const listed = await directoryDigest(
    [...digests].map(([path, digest]) => ({ path, digest })),
    dir,
  )
  const last = await seen()
  if (last.get(dir) === listed || [...digests].every(([path, digest]) => last.get(path) === digest))
    return undefined
  const unseen = [...digests].filter(([path, digest]) => last.get(path) !== digest).map(([path]) => path)
  const changed = unseen.filter((path) => last.has(path))
  const unknown = unseen.filter((path) => !last.has(path))
  const { text, whole, cut } = renderDirectoryFiles(files, dir, changed)
  const reasons = [
    // 列过之后又变：变的若是没打开过的长文件，下面两类和首行都与上次一模一样，不说就看不出来
    ...(last.has(dir) ? ["The directory has changed since its files were last listed to you."] : []),
    ...(changed.length > 0 ? [`Changed since you last saw them: ${nameSome(changed)}.`] : []),
    ...(cut.length > 0
      ? [`Too long to show in full here, so view them before deciding: ${nameSome(cut)}.`]
      : []),
    ...(unknown.length > 0
      ? [`Nothing in this session shows that you had seen the current content of: ${nameSome(unknown)}.`]
      : []),
  ]
  return {
    text: `Nothing was deleted: before sending this command you had not seen everything that is now in ${dir}. ${reasons.join(" ")} These are its files now; if they should still go, delete the directory again.\n\n${text}`,
    isError: true,
    ops: [
      { op: "view", path: dir, digest: listed },
      ...whole.map(
        (f): MemoryOpPayload => ({
          op: "view",
          path: f.path,
          bytes: byteLength(f.content),
          digest: digests.get(f.path) as string,
        }),
      ),
    ],
  }
}

/** 点名的文件最多列几个：文件多时别让说明盖过后面的列表 */
const MAX_NAMED_FILES = 10

function nameSome(paths: readonly string[]): string {
  const rest = paths.length - MAX_NAMED_FILES
  return paths.slice(0, MAX_NAMED_FILES).join(", ") + (rest > 0 ? ` and ${rest} more` : "")
}

async function rename(fs: MemoryFs, oldPath: string, newPath: string): Promise<MemoryOutcome> {
  if (oldPath === MEMORY_ROOT) return fail(`Error: The memory root ${MEMORY_ROOT} cannot be renamed.`)
  if (newPath === MEMORY_ROOT) return fail(`Error: The destination ${MEMORY_ROOT} is the memory root.`)
  if (oldPath === newPath) return fail(`Error: old_path and new_path are the same: ${oldPath}`)
  if ((await fs.read(newPath)) !== null || (await isDirectory(fs, newPath))) {
    return fail(`Error: The destination ${newPath} already exists`)
  }

  const content = await fs.read(oldPath)
  if (content !== null) {
    if (fs.writeIf) {
      const failed = await renameFileIf(fs.writeIf.bind(fs), oldPath, newPath, content)
      if (failed) return failed
    } else {
      // 先写后删：中途失败最多留下重复，不会丢
      await fs.write(newPath, content)
      await fs.delete(oldPath)
    }
    return ok(`Successfully renamed ${oldPath} to ${newPath}`, {
      op: "rename",
      path: oldPath,
      toPath: newPath,
      bytes: byteLength(content),
    })
  }

  // 目录改名是多文件操作，不走条件写（残余窗口，见文件头）
  const children = await fs.listUnder(oldPath)
  if (children.length === 0) {
    if (fs.directories?.has(oldPath)) {
      return fail(`Error: The directory ${oldPath} is empty; there is nothing to rename`)
    }
    return fail(`Error: The path ${oldPath} does not exist`)
  }
  if (isUnder(oldPath, newPath)) return fail(`Error: Cannot move ${oldPath} into itself (${newPath})`)
  let bytes = 0
  for (const child of children) {
    const text = (await fs.read(child)) ?? ""
    bytes += byteLength(text)
    await fs.write(newPath + child.slice(oldPath.length), text)
    await fs.delete(child)
  }
  return ok(`Successfully renamed ${oldPath} to ${newPath} (${children.length} files)`, {
    op: "rename",
    path: oldPath,
    toPath: newPath,
    bytes,
  })
}

/**
 * 单文件改名的条件写版本（BUG-261212-7），仍是"先写后删"：
 * 1. 目标只在此刻不存在时写入——调用方的预检与这一步之间别人建了同名文件，回"目标已存在"
 * 2. 源只在内容仍是读到的那份时删除——落空说明源刚被别人改过（或删了）：撤掉第 1 步写的目标（同样只在它没被动过时），回冲突；
 *    撤不掉（目标在这期间也被别人改了或删了）就不再动它，文案里点出两个路径
 * 成功返回 undefined
 */
async function renameFileIf(
  writeIf: NonNullable<MemoryFs["writeIf"]>,
  oldPath: string,
  newPath: string,
  content: string,
): Promise<MemoryOutcome | undefined> {
  // 目标是隐含目录时 writeIf 只看同名行、照样会成功，所以调用方的 isDirectory 预检不能省
  if (!(await writeIf(newPath, null, content)))
    return fail(`Error: The destination ${newPath} already exists`)
  if (await writeIf(oldPath, content, null)) return undefined
  if (await writeIf(newPath, content, null)) {
    return fail(
      `Error: The file ${oldPath} was changed or removed by another session after it was read; nothing was renamed. View it again and redo the rename.`,
    )
  }
  return fail(
    `Error: The file ${oldPath} was changed or removed by another session after it was read, so it was not renamed; ${newPath} was written as part of the rename but was also changed or removed by another session in the meantime, so it was not undone. View both files and decide what to keep.`,
  )
}
