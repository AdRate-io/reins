/**
 * memory —— 记忆模块（技术方案 §9.6，B6）。
 *
 * 给模型一个 `memory` 工具：形状与 Anthropic `memory_20250818` 对齐（view / create / str_replace / insert / delete / rename，
 * 路径限定在 `/memories`），后端是宿主实现的 MemoryStore（core §5）。库只做三件事（宪法一）：
 * - **给它能力**：六个 command 在 MemoryStore 上执行（commands.ts），文案对齐参考实现，模型已有的习惯直接迁移
 * - **给它边界**：每个路径先规范化再碰存储（paths.ts，拒绝 `..` / 反斜杠 / 百分号编码，只认 `/memories` 之下）；
 *   单文件大小与单次 view 的字符上限；宿主可用 `namespace` 给每个 principal 一块独立的 /memories
 * - **给它记录**：每次成功的读写留一条 `memory_op` 事件（模型不可见，见投影过滤），供配额统计、回放、eval，
 *   也据此判断模型看到的是不是现在这一版（seen.ts）：会盖掉别人改动的命令不照旧内容执行，附上现在的内容让它重做
 * 记什么、什么时候记，判断在模型；规则提示只给经验（rules.ts）。
 *
 * 为什么是自定义工具而不是 Anthropic 的原生 `memory_20250818` 类型：降级层 pi-ai 不支持 provider-defined 工具，
 * 且 reins 要跨模型族；同名同义的 JSON Schema 已足够让模型认出这是它熟悉的工具。
 *
 * 没有 MemoryStore 时按 §5"缺则不注册"：静态贡献是按运行环境算一次的函数（core `StaticContribution`），
 * 工具与规则都不出现，并告警一次 —— 而不是注册一个一用就报错的工具，那会让模型每轮都撞墙。
 *
 * `index`（2026-12-04）：会话开头与每次整理后把记忆目录（每个文件的首行）放进上下文，规则换成"看目录、按需打开"。
 * 是让它看见（感知），打开哪份仍由模型定。时机交给内部的 pins 常驻快照，内容见 memory-index.ts。
 */
import type { Principal, Socket, SocketSetup, Tool, ToolContext, TurnContext } from "@reinsjs/core"
import { pins, type SnapshotContent, type SnapshotTrust } from "../pins/pins.js"
import { ownsTool, ownToolsGuard } from "../shared/own-tools.js"
import { isCanonicalKeyPrefix } from "../shared/paths.js"
import {
  bindMemoryFs,
  executeMemoryCommand,
  expandMemoryDirectories,
  MEMORY_INPUT_SCHEMA,
  MEMORY_READONLY_INPUT_SCHEMA,
  MEMORY_READONLY_TEXT,
  type MemoryCommand,
  type MemoryLimits,
  parseMemoryCommand,
  parseMemoryViewCommand,
} from "./commands.js"
import {
  assertFirstLineMaxChars,
  DEFAULT_MEMORY_INDEX_MAX_TOKENS,
  MEMORY_INDEX_FIRST_LINE_MAX_CHARS,
  MEMORY_INDEX_PIN_NAME,
  type MemoryIndexLimits,
  readMemoryIndex,
} from "./memory-index.js"
import { hasMemorySegment, MEMORY_ROOT, resolveMemoryPath } from "./paths.js"
import {
  MEMORY_INDEX_EMPTY_TEXT,
  MEMORY_INDEX_READONLY_RULES,
  MEMORY_INDEX_UNAVAILABLE_TEXT,
  MEMORY_READONLY_RULES,
  MEMORY_READONLY_TOOL_DESCRIPTION,
  MEMORY_TOOL_DESCRIPTION,
  MEMORY_TOOL_NAME,
  memoryRules,
} from "./rules.js"
import { contentDigest, seenMemoryOf } from "./seen.js"

/**
 * namespace 拿得到的上下文：会话与 principal。工具调用与取索引两条路径交的都是这两项（取索引那一刻没有工具调用）。
 * 同一会话会由不同 principal 起 run（审批人续跑、多人共用会话）时，namespace 应按会话主人算而不是按 run 发起人：
 * 索引是段起点取的、整理前一直留在时间线上，按发起人算会让后来的人看到前一个人的索引、工具却读写自己那一块。
 * namespace 是同步函数、查不了库，做法是按请求新建 `memory()` 把主人闭包进去，或把主人编进 sessionId
 */
export type MemoryScope = Pick<ToolContext, "sessionId" | "principal">

export interface MemoryIndexOptions {
  /** 整份索引上限（token），放不下的计入末尾 "…and N more files"。缺省 8000 */
  maxTokens?: number
  /**
   * 索引的信任级。缺省 "untrusted"：与模型自己 `view` 的结果同级，降级层按信任加 untrusted 框（`<untrusted-后缀 source="pins">`），且不以 system 角色发出——
   * 注入只省一次往返，不该顺带提权（记忆是模型写的，读过的外部内容可能被写进去）。
   * "system"：宿主确认记忆只存用户明说的偏好与指令、要模型照着做时显式给，宿主自担
   */
  trust?: SnapshotTrust
  /**
   * 首行最多保留几个字符（码点），超过截断加 "…"。缺省 300；`Infinity` 不截断。
   * 不截断时注意：索引按路径顺序逐条追加，放不下的那条及其后全部省略——一份整篇只有一行的大文件会挤掉排在它后面的所有文件
   */
  firstLineMaxChars?: number
  /**
   * 取索引出错时的回调（不给则经 `warn` 每个 memory() 实例只告警一次）：整份读不出来（列举失败、namespace 抛错或返回值不合规、
   * 一个文件都没读成功）与部分文件读失败都算，每次取索引最多调一次，带这次的第一个错误。索引通常每段只取一次；
   * 例外是取出的文字与视图里已有的那份相同（不追加）、而本段模型还没出声 run 就中断了（模型调用失败、问模型前被停止），
   * 下一个 run 会再取一次——那是又一次真实的读存储，失败照报。`scope` 与 `namespace` 收到的同一份（`{ sessionId, principal }`），归属由宿主从中取。
   * 给了它，索引的这几类失败不再走 `warn`（memory 工具路径的告警不变）；宿主中止不算出错。
   * 回调同步执行、不等它返回的 Promise；抛错或 reject 只经 `warn` 报一次，不影响 run
   */
  onError?: (error: unknown, scope: MemoryScope) => void
}

export interface MemoryOptions {
  /**
   * 命名空间：返回加在存储键前面的前缀，模型看到的路径不变，存储键是 `<namespace>/memories/…`。多用户宿主用它隔离：
   * `namespace: (ctx) => \`/users/${ctx.principal?.id ?? "anonymous"}\``。缺省无前缀（全体共享一块 /memories）。
   * 返回值每次调用前校验（fail-closed）：须是空串，或 `/` 起、不以 `/` 收、无空段与 `.` / `..` 段、不含 `memories` 段的路径——
   * 否则两个前缀可能互相嵌套（`/a` 的 `/memories/x/memories/f` 就是 `/a/memories/x` 的 `/memories/f`）。
   * 不合规时本次调用 isError、不碰存储，经 `warn` 告警（每个 memory() 实例只告一次，报第一个坏值）。principal id 里可能带 `/` 时宿主自己先编码。
   * 参数是 `MemoryScope`（会话与 principal）；写成方法签名是为了参数双变，标成 `ToolContext` 的旧写法照样编译
   */
  namespace?(ctx: MemoryScope): string
  /** 单文件上限（UTF-8 字节）。缺省 64 KiB：记忆是给未来的自己看的摘记，不是数据仓库 */
  maxFileBytes?: number
  /** view 单次最多返回的字符数（正文部分），超过按行截断并提示用 view_range 续读。缺省 16000（与 Anthropic 工具说明一致） */
  maxViewChars?: number
  /**
   * 常设目录（模型可见路径，如 `["/memories/personal", "/memories/project"]`）：宿主把记忆分层挂载时，
   * 某层还没有文件也让模型看得见——`view` 它返回空列表而不是"不存在"，`view /memories` 也列出它；
   * 祖先目录自动算进来。只改"存不存在"的判定，不放宽任何写操作：常设目录不能被当文件写，模型也删不掉它。
   * 缺省没有（与参考实现一致：没有文件的目录不存在）
   */
  directories?: readonly string[]
  /**
   * 记忆索引：会话开头与每次整理后，把记忆目录（每个文件的首行）作为常驻快照放进上下文，模型不必先 view；
   * 规则随之换成 `MEMORY_INDEX_RULES`（讲清目录从哪来、以后的会话凭首行决定打不打开）。
   * 段内不刷新：模型自己写记忆的过程就在上下文里，整理后按当时的目录重取。快照名 `MEMORY_INDEX_PIN_NAME`，
   * 别再用 `pins()` 声明同名快照。缺省不开（没开时没有索引，规则用 `MEMORY_RULES`）
   */
  index?: boolean | MemoryIndexOptions
  /**
   * 整块只读（2026-12-15）：工具只剩 `view`（独立的说明与 schema，模型看不到写命令），写命令一律 isError、不碰存储；
   * 规则换成只读版（`MEMORY_READONLY_RULES` / `MEMORY_INDEX_READONLY_RULES`），工具可重放。给"项目内的旁观者"类子代理用：
   * 读得到项目记录的记忆、不能改。缺省 false。共享只读 + 私有可写的挂载表不在这里（OPT-260910-1 仍搁置）
   */
  readOnly?: boolean
  /**
   * 规则里"记什么、什么时候记"那一段。缺省用内置的 `MEMORY_GUIDANCE`；传字符串只换这一段（自成一段，原样插入）；
   * false 不放。目录怎么看、首行有什么用这些机制说明不受影响，跟着本包更新；换掉或关掉时仍留一句"不存密钥"。
   * 要整段自己写用 `rules`，两者不能同时给；只读时没有这一段，也不能给
   */
  guidance?: string | false
  /**
   * 整段规则提示：缺省内置英文文案（`memoryRules()`，只读用只读版）；传字符串整段替换；false 则不碰系统提示。
   * 只想改"记什么、什么时候记"用 `guidance`
   */
  rules?: string | false
  /**
   * 告警出口（各自每个 memory() 实例只告警一次）：没有 MemoryStore；namespace 返回值不合规（给了 `index.onError` 时索引路径上的改由它报，工具路径照旧告警）；工具表里已有别家的 memory 工具
   * （宿主或排在前面的 Socket，如 MCP，此时本模块整个不注册）；索引读取失败（给了 `index.onError` 时改由它逐次报）；
   * `index.onError` 自己抛错；MemoryStore 没有 `writeIf`（写、删与改名退回直接覆盖，只转发四个方法的包装层也算）。缺省 console.warn
   */
  warn?: (message: string) => void
}

export const MEMORY_SOCKET_NAME = "memory"
export const DEFAULT_MAX_FILE_BYTES = 64 * 1024
export const DEFAULT_MAX_VIEW_CHARS = 16_000

export function memory(opts: MemoryOptions = {}): Socket {
  const limits: MemoryLimits = {
    maxFileBytes: opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxViewChars: opts.maxViewChars ?? DEFAULT_MAX_VIEW_CHARS,
  }
  if (!Number.isInteger(limits.maxFileBytes) || limits.maxFileBytes < 1) {
    throw new RangeError(`memory.maxFileBytes must be an integer >= 1, got ${String(limits.maxFileBytes)}`)
  }
  if (!Number.isInteger(limits.maxViewChars) || limits.maxViewChars < 1) {
    throw new RangeError(`memory.maxViewChars must be an integer >= 1, got ${String(limits.maxViewChars)}`)
  }
  if (opts.namespace !== undefined && typeof opts.namespace !== "function") {
    throw new RangeError("memory.namespace must be a function")
  }
  if (opts.readOnly !== undefined && typeof opts.readOnly !== "boolean") {
    throw new RangeError(`memory.readOnly must be a boolean, got ${typeof opts.readOnly}`)
  }
  const readOnly = opts.readOnly === true
  assertGuidance(opts)
  const directories = expandMemoryDirectories(resolveDirectories(opts.directories))
  const index = resolveIndex(opts.index)
  const hostNamespace = opts.namespace
  /**
   * 工具与索引两条路径都只交 `{ sessionId, principal }`：形状一致，宿主不可能在两条路径上算出不同的前缀
   * （索引列一块、工具读另一块）。namespace 是方法签名，读别的字段的旧写法照样编译，但拿到的就是 undefined
   */
  const scopeOf = (sessionId: string, principal: Principal | undefined): MemoryScope =>
    principal ? { sessionId, principal } : { sessionId }
  const namespace = (sessionId: string, principal: Principal | undefined): string =>
    hostNamespace ? hostNamespace.call(opts, scopeOf(sessionId, principal)) : ""
  const warn = opts.warn ?? ((message: string) => console.warn(message))
  let warned = false
  /**
   * 不合规的 namespace 只告警一次（每个实例）：namespace 多由 principal id 拼成，按值去重的集合会随租户增多在长驻进程里一直涨；
   * 返回坏值是宿主代码的 bug，报出第一个就够定位
   */
  let warnedNamespace = false
  const warnInvalidNamespace = (prefix: unknown) => {
    if (warnedNamespace) return
    warnedNamespace = true
    warn(
      `[reins/memory] ${invalidNamespaceMessage(prefix)}. The memory tool refuses every call in sessions that get an invalid namespace; further invalid values are not reported.`,
    )
  }
  let warnedIndex = false
  /** 索引读取失败（整份或部分文件）：告警一次，细节只给宿主 */
  const warnIndexFailure = (err: unknown) => {
    if (warnedIndex) return
    warnedIndex = true
    warn(
      `[reins/memory] Could not read the memory for the index: ${err instanceof Error ? err.message : String(err)}. Unreadable files are left out (or, if none could be read, the model is told to view /memories itself); further failures are not reported.`,
    )
  }
  const onIndexError = index?.onError
  let warnedOnError = false
  const warnOnErrorFailure = (err: unknown) => {
    if (warnedOnError) return
    warnedOnError = true
    warn(
      `[reins/memory] memory.index.onError threw: ${err instanceof Error ? err.message : String(err)}. The run continues; further failures of the callback are not reported.`,
    )
  }
  /**
   * 一次取索引遇到的失败：给了 `index.onError` 就每次交给它（带归属），否则告警一次。
   * 回调是旁路观测，抛错、reject 都不能拖垮取索引（快照函数从不抛错）
   */
  const reportIndexFailure = (err: unknown, scope: MemoryScope) => {
    if (!onIndexError) return warnIndexFailure(err)
    try {
      const ret: unknown = onIndexError(err, scope)
      // 按 thenable 判（跨 realm 的 Promise、自制 thenable 也接住）：没人接的 reject 在 Node 缺省会让进程退出
      if (typeof (ret as { then?: unknown } | null)?.then === "function") {
        Promise.resolve(ret).catch(warnOnErrorFailure)
      }
    } catch (callbackErr) {
      warnOnErrorFailure(callbackErr)
    }
  }

  const tool: Tool<MemoryCommand> = {
    name: MEMORY_TOOL_NAME,
    description: readOnly ? MEMORY_READONLY_TOOL_DESCRIPTION : MEMORY_TOOL_DESCRIPTION,
    inputSchema: (readOnly ? MEMORY_READONLY_INPUT_SCHEMA : MEMORY_INPUT_SCHEMA) as unknown as Record<
      string,
      unknown
    >,
    validate: readOnly ? parseMemoryViewCommand : parseMemoryCommand,
    risk: "low",
    // low 只表示不用问人；insert / str_replace / delete / rename 不幂等（再跑一遍会插重复行、把成功的删除报成不存在），
    // 开始动手后被中断的调用续跑时不能重放，落"结果未知"由模型 view 后自己判断。只读时只有 view，可重放
    replayable: readOnly,
    async execute(cmd, ctx) {
      // schema 与 validate 之外再拦一道：宿主绕过 validate 直接调 execute 时也不碰存储
      if (readOnly && cmd.command !== "view")
        return { content: [{ type: "text", text: MEMORY_READONLY_TEXT }], isError: true }
      if (!ctx.memory) {
        // 正常装法到不了这里（没有 MemoryStore 时工具不注册）；宿主自己把工具塞进 LoopConfig.tools 才会
        return {
          content: [
            { type: "text", text: "No memory store is configured for this session; memory is unavailable." },
          ],
          isError: true,
        }
      }
      const prefix = namespace(ctx.sessionId, ctx.principal)
      if (!isValidNamespace(prefix)) {
        // fail-closed：不合规的前缀可能与别的 principal 的记忆互相嵌套，一个键都不碰。细节只给宿主（可能含 principal id）
        warnInvalidNamespace(prefix)
        return {
          content: [
            {
              type: "text",
              text: "Memory is unavailable in this session: the host's memory namespace is invalid.",
            },
          ],
          isError: true,
        }
      }
      const fs = bindMemoryFs(ctx.memory, prefix, directories)
      // 从日志推、在这里现读：TanStack 路径先对整批跑完 beforeTool 才开始执行，在钩子里判会漏掉同批前面刚写的，
      // 误拦"连续改同一个文件"。只有覆盖、删除、按行号插入才读一次。读日志抛错照常抛出：工具失败、什么都不写
      const seen = async () => {
        const rows: unknown[] = []
        for await (const row of ctx.log.read(ctx.sessionId)) rows.push(row)
        return seenMemoryOf(rows, ctx.toolCallId)
      }
      const outcome = await executeMemoryCommand(fs, cmd, limits, seen)
      for (const op of outcome.ops ?? []) {
        // 留痕排在 tool_result 之前（循环保证）；模型不可见，给配额 / 回放 / eval 看
        ctx.emit({
          type: "core.memory_op",
          actor: "model",
          payload: op,
          provenance: { source: MEMORY_SOCKET_NAME, ref: ctx.toolCallId },
        })
      }
      return { content: [{ type: "text", text: outcome.text }], isError: outcome.isError }
    },
  }

  // memory 被别家同名工具顶掉时整个不注册（shared/own-tools.ts）：规则会让模型把要记的东西交给别人的工具
  const registers = ownToolsGuard({
    module: MEMORY_SOCKET_NAME,
    factory: "memory",
    tools: [tool as Tool],
    warn,
  })

  /**
   * 存储没有条件写（`writeIf`）：写、删与改名退回直接覆盖，两个会话同时改同一文件时后写的悄悄盖掉先写的（BUG-261212-7）。
   * 告警一次（独立标志，与"没有 MemoryStore"那条互不影响）。宿主自己包了一层只转发四个方法的 store 也会走到这里
   */
  let warnedNoWriteIf = false
  /** 本次 setup 下工具与规则是否注册：有 MemoryStore 且没被顶掉。tools 与 systemPrompt 共用，告警各只一次 */
  const available = (setup: SocketSetup): boolean => {
    if (setup.memory) {
      if (!registers(setup)) return false
      // 只读时不写，条件写缺不缺无所谓
      if (!readOnly && typeof setup.memory.writeIf !== "function" && !warnedNoWriteIf) {
        warnedNoWriteIf = true
        warn(
          "[reins/memory] The MemoryStore has no writeIf, so memory writes, deletes and renames fall back to plain overwrites: if two sessions edit the same memory file at the same time, the later write silently replaces the earlier one. Implement writeIf on the store (and forward it from any wrapper around it) to get conflict detection.",
        )
      }
      return true
    }
    if (!warned) {
      warned = true
      warn(
        "[reins/memory] No MemoryStore configured, so the memory tool and its rules are not registered. Pass a memory store to runLoop / createAgent to enable them.",
      )
    }
    return false
  }

  const socket: Socket = {
    name: MEMORY_SOCKET_NAME,
    tools: (setup) => (available(setup) ? [tool as Tool] : undefined),
  }
  if (opts.rules !== false) {
    const rules =
      opts.rules ??
      (readOnly
        ? index
          ? MEMORY_INDEX_READONLY_RULES
          : MEMORY_READONLY_RULES
        : memoryRules({
            index: index !== undefined,
            ...(opts.guidance !== undefined ? { guidance: opts.guidance } : {}),
          }))
    socket.systemPrompt = (setup) => (available(setup) ? rules : undefined)
  }

  if (index) {
    /**
     * 索引快照：三种形态都出文字（有文件出索引、没文件出"目录是空的"、读不出来出"自己 view"），时间线上总留一份，
     * 段内不会因"从没有过"再取。读不出来时一律出"自己 view"，即使会话里已有旧索引：旧的那份是上一段的，
     * 段内模型可能已写过记忆，沿用它会对模型说假话（"目录是空的"而其实不是），规则只教了"说没加载出来时自己 view"。
     * 宿主中止时返回 undefined（不留痕、不告警）。不抛错：pins 的快照抛错会让 run 失败，记忆读不出来不该拖垮任务
     */
    const snapshot = async (ctx: TurnContext): Promise<string | SnapshotContent | undefined> => {
      const store = ctx.memory
      if (!store) return undefined
      const scope = scopeOf(ctx.session.id, ctx.principal)
      try {
        const prefix = namespace(ctx.session.id, ctx.principal)
        if (!isValidNamespace(prefix)) {
          if (onIndexError) reportIndexFailure(new RangeError(invalidNamespaceMessage(prefix)), scope)
          else warnInvalidNamespace(prefix)
          return MEMORY_INDEX_UNAVAILABLE_TEXT
        }
        // 部分读失败在读完之后才报：读的过程中宿主中止了（后面的读多半抛 AbortError），与整份失败同口径不报
        const onReadError = (err: unknown) => {
          if (!ctx.signal?.aborted) reportIndexFailure(err, scope)
        }
        const loadOpts = ctx.signal ? { signal: ctx.signal, onReadError } : { onReadError }
        const loaded = await readMemoryIndex(bindMemoryFs(store, prefix, directories), index, loadOpts)
        if (!loaded) return MEMORY_INDEX_EMPTY_TEXT
        // 目录里已露出全部内容的文件（只有一行的、空的）算看过：各记一份摘要。不能事后拿目录文字反推，正文里可以有空行，"用户删掉了后半段"会被误认成没变
        const digests: Record<string, string> = {}
        for (const f of loaded.whole) digests[f.path] = await contentDigest(f.content)
        return { text: loaded.text, meta: { memoryIndex: { digests } } }
      } catch (err) {
        if (ctx.signal?.aborted) return undefined
        reportIndexFailure(err, scope)
        return MEMORY_INDEX_UNAVAILABLE_TEXT
      }
    }
    const resident = pins({
      pins: [{ name: MEMORY_INDEX_PIN_NAME, snapshot, trust: index.trust }],
      tool: false,
    })
    // 工具没注册（没有 MemoryStore、被别家同名工具顶掉）时索引也不出：规则与工具都不在，索引会把模型引向别人的工具
    socket.beforeModel = (ctx) => (ownsTool(ctx, tool as Tool) ? resident.beforeModel?.(ctx) : undefined)
  }
  return socket
}

/** namespace 返回值不合规的说明：工具路径的告警与索引路径交给 `index.onError` 的错误共用 */
function invalidNamespaceMessage(prefix: unknown): string {
  return `memory.namespace must return "" or a path starting with "/", not ending with "/", with no empty, . or .. segments and no "${MEMORY_ROOT.slice(1)}" segment, got ${JSON.stringify(prefix) ?? String(prefix)}`
}

/** 构造期校验 `guidance`：与 `rules`、`readOnly` 同给时它不会生效，宿主会以为自己的做法已送达，所以报错而不是忽略 */
function assertGuidance({ guidance, rules, readOnly }: MemoryOptions): void {
  if (guidance === undefined) return
  if (guidance !== false && (typeof guidance !== "string" || guidance.trim() === "")) {
    throw new RangeError(
      `memory.guidance must be a non-empty string or false, got ${JSON.stringify(guidance) ?? String(guidance)}`,
    )
  }
  if (rules !== undefined) {
    throw new RangeError(
      "memory.guidance must not be combined with memory.rules, got both: rules replaces the whole text, guidance only the part about what to record and when",
    )
  }
  if (readOnly) {
    throw new RangeError(
      "memory.guidance must not be combined with memory.readOnly, got both: read-only rules have no part about what to record",
    )
  }
}

/** 构造期校验索引选项；false / undefined 即不开 */
function resolveIndex(
  raw: unknown,
): (MemoryIndexLimits & { trust: SnapshotTrust; onError?: MemoryIndexOptions["onError"] }) | undefined {
  if (raw === undefined || raw === false) return undefined
  if (raw !== true && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
    throw new RangeError(`memory.index must be a boolean or an options object, got ${JSON.stringify(raw)}`)
  }
  const o = (raw === true ? {} : raw) as MemoryIndexOptions
  const maxTokens = o.maxTokens ?? DEFAULT_MEMORY_INDEX_MAX_TOKENS
  const trust = o.trust ?? "untrusted"
  const firstLineMaxChars = o.firstLineMaxChars ?? MEMORY_INDEX_FIRST_LINE_MAX_CHARS
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new RangeError(`memory.index.maxTokens must be an integer >= 1, got ${String(maxTokens)}`)
  }
  if (trust !== "untrusted" && trust !== "system") {
    throw new RangeError(`memory.index.trust must be "untrusted" or "system", got ${JSON.stringify(trust)}`)
  }
  assertFirstLineMaxChars(firstLineMaxChars, "memory.index.firstLineMaxChars")
  if (o.onError !== undefined && typeof o.onError !== "function") {
    throw new RangeError(`memory.index.onError must be a function, got ${typeof o.onError}`)
  }
  const resolved = { maxTokens, trust, firstLineMaxChars }
  return o.onError ? { ...resolved, onError: o.onError } : resolved
}

/**
 * namespace 返回值是否可用：空串（全体共享）或规范绝对路径，且不含 memories 段。
 * 规范 + 无 memories 段保证不同前缀的记忆键空间互不嵌套：键的 memories 段恰好落在前缀之后那一段
 */
function isValidNamespace(ns: unknown): ns is string {
  if (typeof ns !== "string") return false
  return ns === "" || (isCanonicalKeyPrefix(ns) && !hasMemorySegment(ns))
}

/** 构造期校验常设目录：与模型给的路径走同一个规范化函数（同一个值两处比对调同一个纯函数），根本身不算 */
function resolveDirectories(dirs: unknown): string[] {
  if (dirs === undefined) return []
  if (!Array.isArray(dirs))
    throw new RangeError(`memory.directories must be an array of paths, got ${typeof dirs}`)
  return dirs.map((d, i) => {
    let p: string
    try {
      p = resolveMemoryPath(d)
    } catch {
      throw new RangeError(
        `memory.directories[${i}] must be a path under ${MEMORY_ROOT}, got ${JSON.stringify(d)}`,
      )
    }
    if (p === MEMORY_ROOT) {
      throw new RangeError(
        `memory.directories[${i}] must be a path under ${MEMORY_ROOT}, not the root itself`,
      )
    }
    return p
  })
}
