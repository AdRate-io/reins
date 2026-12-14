/**
 * @reinsjs/server 的公开类型（技术方案 §12）。
 *
 * 设计要点：
 * - handler 是 Web 标准的 `(Request) => Promise<Response>`，不依赖任何运行时私有 API，Node / Bun / Workers / Deno 同一份代码。
 * - 流里推的就是时间线事件本身（宪法二）：SSE 的 `id:` 字段 = 事件 seq，浏览器 EventSource 断线重连自动带
 *   `Last-Event-ID`，服务端从 EventLog 补发 —— 重连不需要 Redis，也不需要额外的"消息队列"。
 * - 编码可换：缺省原样推事件；`@reinsjs/ui-agui`（T13）提供 AG-UI 编码器，同一个 handler 换一个 encode 即可。
 */
import type {
  ApprovalDecisionInput,
  ContentPart,
  Event,
  EventDraft,
  LoopConfig,
  LoweringDelta,
  MaybePromise,
  Principal,
  RunResult,
  SerializedRunState,
  StopBy,
} from "@reinsjs/core"
import type { RunRegistry } from "./runs.js"

// ---- agent 定义 ----

/**
 * 一个 agent = 一份跨请求不变的循环配置：模型、工具、脑子（sockets）、存储、密钥……
 * 每次请求才知道的字段（sessionId、input、resume、decisions、signal、onDelta、principal）由 handler 按请求填。
 * `pullInput` 也是每次 run 的：放进定义会让 HTTP run、停止收尾 run、asTool 子 run 都拿父宿主的回调去拉父的队列，
 * 只经进程内 `runLoop` / `agent.run({ pullInput })` 传；handler 名额里的 run 都从名额的信箱拉（HTTP 投递与 submit，刻意不对称）。
 */
export type AgentDefinition = Omit<
  LoopConfig,
  "sessionId" | "input" | "pullInput" | "resume" | "decisions" | "signal" | "onDelta" | "principal"
>

// ---- 请求 ----

/**
 * POST 请求体。五种用法都是同一个形状：
 * - 新会话：只给 input（sessionId 缺省由服务端生成，回在 start 帧与 `X-Reins-Session` 头里）
 * - 续聊：sessionId + input
 * - 审批后续跑：sessionId + resume（上次 result 帧里的 state）+ decisions（子代理的审批带 `sessionId: childSessionId`，见 Interruption(kind=subagent)）
 * - 补发缺口：任何一种加 lastSeq —— 先把 (lastSeq, 当前末尾] 的事件补给客户端，再开始新的 run
 * - 停止：`{ sessionId, stop: true }`（2026-11-05）——回 JSON（`StopResponse`）而不是 SSE，见 `stop` 字段
 * - 进行中投递：开了 `HandlerOptions.midRunInput` 时，续聊打在本进程正在跑的 run 上回 202 JSON（`QueuedResponse`），见该选项
 * 宿主自己的草稿（后台任务结果、定时任务）不经 HTTP：用进程内的 `handler.submit`（`SubmitInput`）
 */
export interface AgentRequestBody {
  sessionId?: string
  input?: string | ContentPart[] | EventDraft
  /** 客户端已收到的最后一个 seq；缺省 0（从头补发） */
  lastSeq?: number
  resume?: SerializedRunState
  decisions?: ApprovalDecisionInput[]
  /**
   * 用户点了停止。必须带 `sessionId`、只能是字面 `true`、不能与 input / resume / decisions 同时出现（否则 400）。
   * 鉴权走 `authorizeSession`，`method: "STOP"`。三种处理，都**不等 run 结束**、立即回 200 `StopResponse`：
   * - 本进程有名额（含刚被 submit 占下的）：`abort(new RunStop())`，回 `stopping`；它的结果帧照常从原来那条流推出，
   *   名额收尾时按 `stopNeeded` 补记一笔 run_paused(stopped)（会话没停稳，或停止后落过盘）。名额已封口、正在让出时等它让出再判。
   *   该名额若已先因别的原因中止（停止原因只认第一个），pending 不会被收尾——再按一次停止会走下一条路。
   * - 没有名额、会话没停稳（日志里有 pending——等审批、丢租约留下的——或中断：起了步没收尾）：起一个预先停止的 run，
   *   只收尾、不问模型、写 run_paused(stopped)，回 `stopping`；去占名额撞上刚被 submit 占下的名额就停掉它回 `stopping`，
   *   撞上别的实例 / HTTP 占着回原来的答复（无 pending 回 `idle`、有 pending 409 `run_in_progress`）。
   * - 会话已停稳（done / error / handoff / 暂停、无 pending）：回 `idle`、不记，重复按也安全。
   * 只认本进程的 run（`runs.get`）；跨实例停止未做（OPT-261105-5）。
   */
  stop?: true
  /**
   * 这条用户消息的投递 id（可选，幂等键）。只能与用户消息形态的 input 同用（字符串 / 内容片段 / `core.user_message` 草稿），
   * 缺 input、与 tool_result 草稿或 stop 同用回 400；字符规则同 sessionId（可打印 ASCII 无空格）且不超过 128 字符。
   * 给了就原样作为 `provenance.ref`（`source` 为 `USER_DELIVERY_SOURCE`），**普通路径起 run 时也带**——客户端对每条消息只用一种
   * 送达判据：时间线里出现带这个 ref 的 `core.user_message`。进行中投递没给时由服务端生成（uuidv7），回在 `QueuedResponse` 里。
   * ref 只进 provenance，模型看不到、不进 configHash。同一名额内幂等；跨名额不去重（客户端先查时间线）
   */
  deliveryId?: string
}

/** 进行中投递的应答（202）：消息已入名额的信箱，送达与否看时间线里有没有 `provenance.ref === deliveryId` 的用户消息 */
export interface QueuedResponse {
  status: "queued"
  sessionId: string
  deliveryId: string
}

/** 停止请求的应答。`stopping`：已发出停止 / 已起收尾 run；`idle`：没有可停的东西 */
export interface StopResponse {
  status: "stopping" | "idle"
  sessionId: string
}

// ---- 流内容 ----

/**
 * 流里的每一项。编码器把它翻译成零到多个 SSE 帧。
 * 一条流的形状：start → (event | delta)* → (result | end | error)，最后一项之后连接关闭。
 * - result：本流挂着一个名额，名额结束后给出它最后一段 core run 的四态之一（paused 时含可回传的 state）
 * - end：本流只是补发（没有名额在跑），补发完即结束；live 流在名额一段 core run 都没跑就结束时（submit 只记录）也以 end 收尾。
 *   本流截至 lastSeq 的最后一条 run 标记是带状态的 run_paused 时带 state（与当时 live result 的同一份；其后只跟着 run 之外的消息也给），
 *   客户端关页 / 换设备回来照样能 resume（AdRate 建议 8）。补发之后又落了事件、或之后又起了 run 就不带
 * - error：run 在写第一条日志前就失败（恢复校验不过、存储并发冲突等）；日志里已有的 core.error 仍以 event 推出
 */
export type StreamItem =
  | { kind: "start"; sessionId: string; fromSeq: number; live: boolean }
  | { kind: "event"; event: Event; replay: boolean }
  | { kind: "delta"; delta: LoweringDelta }
  | { kind: "result"; result: RunResult }
  | { kind: "end"; sessionId: string; lastSeq: number; state?: SerializedRunState }
  | { kind: "error"; code: string; message: string }

/** 一个 SSE 帧。data 会被 JSON.stringify（字符串也一样，客户端统一 JSON.parse） */
export interface SseFrame {
  event?: string
  /** 只有时间线事件带 id（= seq），控制帧不带，这样 Last-Event-ID 永远指向真实事件 */
  id?: string
  data: unknown
}

/** 编码器：StreamItem → SSE 帧。缺省 rawEncoder 原样推事件；AG-UI 编码器在 @reinsjs/ui-agui */
export type StreamEncoder = (item: StreamItem) => readonly SseFrame[]

/**
 * 每条流开始时调用一次，返回该流专用的编码器。编码器可以有状态（AG-UI 要把流式增量与随后的完整事件接成
 * 同一条消息），而多条流会并发交错，所以状态必须按流隔离 —— handler 拿到的是工厂而不是编码器本身。
 */
export type StreamEncoderFactory = () => StreamEncoder

// ---- handler ----

/** 宿主运行时可选传入的上下文。Cloudflare Workers 的 ExecutionContext 结构兼容，直接透传即可 */
export interface HandlerContext {
  /** 客户端断开后 run 仍在后台跑完，Workers 需要 waitUntil 才不会被回收 */
  waitUntil?(promise: Promise<unknown>): void
}

/** 传给 `HandlerOptions.authorizeSession` 的一次会话访问请求。 */
export interface SessionAuthzInput {
  /** 已解析出的会话 id：GET 取自 query，POST 取自请求体（没带则是服务端刚生成的新 id） */
  sessionId: string
  /** `principal` 钩子的解析结果；没设那个钩子或返回 undefined 时为 undefined（匿名） */
  principal: Principal | undefined
  /**
   * 原始请求，**只用来读 header / cookie 等**。
   *
   * POST 时 body 已经被 handler 读完了（`request.json()` 在解析出 sessionId 之前就调过），
   * 在这里再读只会得到空流；GET 本来就没有 body。要 sessionId 用上面的 `sessionId` 字段，
   * 别自己解析请求。
   *
   * 与 `principal` 钩子的差别正好相反，两处都别读 body 但原因不同：`principal` 跑在 handler
   * 读 body **之前**，在那里读会把流抢走；这个钩子跑在**之后**，读不到东西。
   */
  request: Request
  /**
   * GET 是重连读流，POST 是起 run，STOP 是停止请求（`POST { sessionId, stop: true }`）。宿主可以只对写放行给部分人。
   * 按 `method === "POST"` 放行写操作的宿主会拒掉 STOP——fail-closed，要放行停止就显式认 "STOP"。
   * 开 `midRunInput` 时 POST 也可能是对进行中 run 的投递（不起新 run），按 POST 计 run 配额的宿主会把投递算进去
   */
  method: "GET" | "POST" | "STOP"
  /**
   * 这次是不是要新建会话（POST 没带 sessionId，id 是服务端刚生成的）。
   * 新会话还没有归属，宿主通常一律放行、并在返回前自行把 sessionId 记到自己的归属表里。
   */
  isNew: boolean
  /**
   * 这次请求带的审批结论：已过壳校验、按请求体原样给出（含指向子代理会话的条目）；GET / STOP / 没带时是空数组。
   *
   * 审批人与会话主人不是同一人时靠它把关——`request` 只能读 header，没有它就分不出这次 POST 是不是在交结论。
   * 通常只拦批准、不拦拒绝：`decisions.some((d) => d.approved)` 且 principal 不是审批人就返回 false；
   * 会话主人发新消息代替审批时会带 `approved: false`，拦掉它用户就发不了话。
   * `by` 是客户端自报的，不可信，判断审批权只看 `principal`。
   * 经 HTTP 交结论必须连同 `resume` 一起交（否则 handler 在调本钩子之前就回 400），所以到这里的结论都会再经验签与配置漂移校验。
   */
  decisions: readonly ApprovalDecisionInput[]
}

/**
 * 名额由谁占：HTTP POST 与 HTTP 停止的收尾是 "http"，宿主 `submit` 与进程内 `stop()` 的收尾占的是 "submit"。
 * 名额里的续跑段、收尾段、落盘都沿用占名额那一方的
 */
export type SlotOrigin = "http" | "submit"

/** 传给 `HandlerOptions.onEvent` 的上下文：这条事件属于哪条会话、由谁占的名额、来自哪个请求。 */
export interface EventObserverInput {
  /** 事件所属会话（= run 的会话；子代理会话的事件不经这里，见 `onEvent` 说明） */
  sessionId: string
  /** 占这个名额时的主事人：HTTP 是 `principal` 钩子的解析结果，submit 是宿主传的；没有时为 undefined（匿名） */
  principal: Principal | undefined
  /**
   * 占这个名额的请求；submit 占的是宿主给的或占位请求（URL `IN_PROCESS_REQUEST_URL`、method POST）。**只用来读 header**
   * （traceId、request-id、cookie 之类）。body 早已被 handler 读完，在这里读只会得到空流。
   */
  request: Request
  /**
   * 这个名额由谁占（HTTP POST 与 HTTP 停止的收尾是 http，submit 与进程内 `stop()` 的收尾是 submit）。名额里的续跑段、收尾段、落盘都沿用；
   * submit 排进 HTTP 名额的草稿在这里看到的是 `origin: "http"` 与 HTTP 发起者的 request。
   * 按事件区分来源看 `event.provenance.source`
   */
  origin: SlotOrigin
}

export type AgentHandler = (request: Request, ctx?: HandlerContext) => Promise<Response>

// ---- 进程内投递（submit） ----

/**
 * submit 的叫醒策略（README "In-process delivery" 的表）：
 * - "auto"（缺省）：像来了一条新消息那样叫醒；会话被停下（暂停、停止、交接，断线与丢租约留下的 paused(host) 也在此列）时只记录；
 * - "always"：连被停下的会话也叫醒，但只对这次真正带来新内容的投递生效（只叫醒、或草稿早已写入时按 "auto" 判）；
 * - "never"：只记录。
 * 在等外部答复（审批、客户端工具、自己在等这两样的子代理）的会话任何策略都不叫醒；子代理因中止 / 预算 / Socket 暂停冒泡的与父同因暂停一样判（叫醒即续跑子代理）
 */
export type WakePolicy = "auto" | "always" | "never"

export interface SubmitInput {
  sessionId: string
  /**
   * 草稿：类型只收 core.user_message / core.system_note / ext.*（与 pullInput 同一白名单，core `checkPulledDrafts`）。
   * 每条必须带 `provenance: { source, ref }`（非空字符串）：`source + ref` 是这条草稿的身份，目标会话的时间线里已有同身份的就不再写——重复交是安全的；
   * 想让同一内容再出现一次就换一个 ref；同一身份交了不同内容，先写进去的那份生效；fork 分支复制了主会话历史，交给分支的身份要对分支唯一。
   * source 不能是保留的 `USER_DELIVERY_SOURCE`，建议用宿主自己的命名空间（如 `staffcraft:callback`）。同一次调用内身份不能重复。草稿须能 JSON 往返（入箱前按 JSON 往返复制）。
   * 壳字段（actor / trust / provenance）原样写入，宿主自定——**严禁把网络请求体里的草稿或壳字段转交给这里**（那会绕过网络边界的重建）。
   * 空数组 = 只叫醒：按 wake 判要不要起 run，不写任何草稿（如 branches 的分支起步）。只带 ext.* 的投递只记录、不构成叫醒理由（模型看不见它）
   */
  drafts: readonly EventDraft[]
  /**
   * 缺省 "auto"：像来了一条新消息那样叫醒，会话被停下（暂停、停止、交接）时只记录；"always" 连这些也叫醒，但只对这次真正带来新内容的投递生效
   * （只叫醒、或草稿早已写入时按 "auto" 判，已写入的再交不会推翻之后的停止）；"never" 只记录。在等外部答复（审批、客户端工具、自己在等这两样的子代理）的会话任何策略都不叫醒；子代理因中止 / 预算 / Socket 暂停冒泡的与父同因暂停一样判（叫醒即续跑子代理）
   */
  wake?: WakePolicy
  /**
   * 占名额时以谁的身份执行（工具与 Socket 看到的 principal）。**请传会话主人**：缺省按匿名执行，按 principal 装配工具的 Socket
   * （memory namespace、MCP route、sessions）会换一张工具表，会话主人随后经 HTTP 投递也会因发起人不同而 409。
   * 草稿进了别人占的名额（返回 queued）时忽略，沿用那个名额的
   */
  principal?: Principal
  /** 占名额时交给 `onEvent` 的 `input.request`；缺省占位请求（URL `IN_PROCESS_REQUEST_URL`、method POST）。区分名额由谁占看 `input.origin` */
  request?: Request
  /**
   * 占名额时用：Workers 等运行时传 `(p) => ctx.waitUntil(p)`（或 `ctx.waitUntil.bind(ctx)`）。
   * 别直接传 `ctx.waitUntil`：这里以 `input.waitUntil(...)` 调用，`this` 是入参对象而不是 ctx，运行时可能抛 Illegal invocation（只会被 warn，名额就不在 waitUntil 覆盖内）
   */
  waitUntil?: (promise: Promise<unknown>) => void
}

export type SubmitOutcome =
  /**
   * 进了本进程已有名额的信箱。written：本次草稿全部写入时间线 → true（拉进某轮、查重发现已在、名额收尾时落盘）；只叫醒的，被名额判定过 → true；
   * 没能写入（存储失败、名额因断线 / 丢租约中止、续跑段出错）→ false，稍后原样再交。写入之后 run 才抛错的不反映在这里（与进程死同一类）
   */
  | { status: "queued"; sessionId: string; written: Promise<boolean> }
  /** 占了名额并起了 core run；written 同上；done 与 ActiveRun.done 相同（只表示名额结束，不带结局） */
  | { status: "started"; sessionId: string; written: Promise<boolean>; done: Promise<void> }
  /** 占了名额但没起 run：本次草稿此刻都已在时间线里（新写的或本来就有），会话下一次有 run 时模型看得到 */
  | { status: "recorded"; sessionId: string }
  /**
   * 暂时交不进去，稍后原样再交。other_instance：别的实例（或本进程另一个登记表实例）占着；
   * unavailable：存储暂时不可用（已 warn），或刚占下的名额随即因断线 / 丢租约中止
   */
  | { status: "busy"; sessionId: string; reason: "other_instance" | "unavailable" }

// ---- 进程内停止（stop，2026-12-15） ----

/**
 * 进程内停止的入参。与 HTTP 停止同一套处理（见 `AgentRequestBody.stop`），差别：来源由调用方写明（HTTP 停止恒为 user）、
 * 不经 `principal` / `authorizeSession`、撞上本进程刚登记还没开箱的名额会再试一圈停掉它、应答是 `StopOutcome`（带 `settled`）。
 *
 * 用法约束：不要在**被停会话自己的** `onEvent` 里 await `settled`（名额等钩子、钩子等名额）；在别的会话的工具里等可以，
 * 前提是各钩子里只 await `submit()` / `stop()` 本身。停止原因只认第一个：名额已被别的原因中止过，再 `stop()` 不改 `stoppedBy`
 */
export interface StopInput {
  sessionId: string
  /** 进程内调用必须写明来源（user / host / parent / cascade，见 core `StopBy`）；HTTP 停止恒为 user（网络边界不能选来源） */
  by: StopBy
  /** 收尾名额交给 `onEvent` 的主事人，同 `SubmitInput.principal`；也原样交给 `onStop`。不给时为 undefined */
  principal?: Principal
  /** 收尾名额交给 `onEvent` 的 `input.request`；缺省占位请求（URL `IN_PROCESS_REQUEST_URL`、method POST） */
  request?: Request
  /** Workers 上收尾 run 与 `onStop` 返回的 promise 要 waitUntil，同 `SubmitInput.waitUntil`（别直接传 `ctx.waitUntil`） */
  waitUntil?: (promise: Promise<unknown>) => void
}

export type StopOutcome =
  /** 已发出停止 / 已起收尾名额；settled 在被停名额（或收尾名额）的 done 之后 resolve，永不 reject */
  | { status: "stopping"; sessionId: string; settled: Promise<void> }
  /** 没有可停的东西（会话已停稳）；settled 已 resolve */
  | { status: "idle"; sessionId: string; settled: Promise<void> }
  /**
   * 没停成。other_instance：名额被别的实例（租约）占着；unavailable：本进程别的持有者占着、再试一圈仍停不到，
   * 或读日志 / 占名额失败（已 warn）
   */
  | { status: "busy"; sessionId: string; reason: "other_instance" | "unavailable" }

/** `HandlerOptions.onStop` 的入参 */
export interface StopObserverInput {
  sessionId: string
  /** HTTP 停止恒为 user；进程内取 `StopInput.by` */
  by: StopBy
  /** 内部的 `StopOutcome.status`（含 busy），不是 HTTP 应答：HTTP 冲突时应答仍是 idle / 409，这里是 busy */
  status: StopOutcome["status"]
  /** HTTP 是 `principal` 钩子的解析结果，进程内取 `StopInput.principal` */
  principal?: Principal
}

/**
 * `createAgentHandler` 的返回类型：仍是 AgentHandler（可直接交给 Web 框架），多两个进程内方法（箭头函数属性，不依赖 this）。
 * submit / stop 是宿主代码直接调用的库 API：不经 `principal` / `authorizeSession`，网络上碰不到
 */
export type AgentHandlerWithSubmit = AgentHandler & {
  submit(input: SubmitInput): Promise<SubmitOutcome>
  stop(input: StopInput): Promise<StopOutcome>
}

export interface HandlerOptions {
  /** 每条流一个编码器实例；缺省 `() => rawEncoder` */
  encode?: StreamEncoderFactory
  /** 是否推流式增量（delta 项）；缺省 true。日志里只有完整内容块，增量只给 UI 用 */
  deltas?: boolean
  /**
   * 发起 run 的客户端断开时怎么办。缺省 "continue"：run 跑完为止（模型的工作不因关掉标签页而丢），
   * 客户端带 lastSeq 重连即可接上。"abort" 则中止名额（降级层收到 signal → paused(host)）——只在发起者自己那段 runLoop 返回之前；
   * 之后为 submit 草稿续跑的段不受发起者断线影响。
   */
  onDisconnect?: "continue" | "abort"
  /** SSE 注释心跳间隔（毫秒），防代理断闲置连接；缺省 15000，0 关闭 */
  heartbeatMs?: number
  /**
   * 从请求解析主事人（鉴权）。返回 undefined 表示匿名；要拒绝请求就 throw 一个 Response（原样返回）。
   * 解析结果透传给循环（工具与钩子可读），库不解释其字段。
   */
  principal?(request: Request): MaybePromise<Principal | undefined>
  /**
   * 会话级鉴权：handler 解析出 sessionId **之后**、读写这条会话的任何日志之前调用，
   * 决定这个主事人能不能碰这条会话。
   *
   * 为什么单独一个钩子而不是让宿主在 `principal` 里判：`principal` 只拿到 Request，
   * 而 POST 的 sessionId 在**请求体**里 —— 宿主要在那里判归属就得 `clone()` 去读 body，
   * 而 handler 随后还要再读一次。GET 的 sessionId 虽在 query 里可解析，但两条路各写一遍
   * 归属判定容易漏。所以由 handler 统一解析好再回调。
   *
   * **只有显式返回 `true` 才放行**；`false` 或 `undefined` 一律拒绝（回 404，见下）；
   * 要自定应答就 throw 一个 Response（原样返回，与 `principal` 一致）。
   *
   * 为什么不让"什么都不返回"算放行：鉴权钩子必须 fail-closed。宿主某条分支漏写 return
   * 就得到 undefined —— 那时拒绝会让会话立刻打不开、当场发现，放行则是一个安静的越权漏洞。
   * 与 schema 读、审批、resume 校验同一原则。
   *
   * 拒绝为什么是 404 而不是 403：403 等于告诉对方"这条会话存在，只是你不能看"。
   * 与外溢 blob 的授权规则一致（未被引用的 id 一律当不存在，不泄露）。
   *
   * **不设这个钩子时 handler 不做任何会话归属检查** —— 只要知道 sessionId 就能读整条时间线。
   * 多租户宿主必须设它。
   */
  authorizeSession?(input: SessionAuthzInput): MaybePromise<boolean | undefined>
  /** 新会话 id 工厂；缺省 uuidv7 */
  newSessionId?(): string
  /**
   * 名额的登记表。同一会话同时只允许一个名额（第二个 POST 得 409，submit 入它的信箱）；
   * GET 重连撞上本进程正在跑的 run 时，补发之后继续实时推。多个 handler 共用同一个进程时可传同一个实例
   * （按请求新建 handler / 按请求调 `createAgent` 的宿主必须在进程级建一份传进来：否则停止与进行中投递不跨请求生效；有 RunLease 时第二个请求仍 409
   * 但文案是 another instance，没有 RunLease 时连"同一会话一个 run"也失效）。
   * 共用一个登记表的 handler 是同一个信任域：投递由收件 handler 的 `principal` / `authorizeSession` 放行，却以起 run 的 handler 的
   * 工具、log、`onEvent` 执行——只在同一份 log / blobs / registry（内容相同即可，不必同一对象）、同一主事人 id 命名空间、
   * 同一鉴权口径的 handler 之间共用。submit 的草稿按自己与占名额方两份注册表各验一遍，不一致时同步抛 RangeError。
   *
   * 缺省 `new InMemoryRunRegistry()`，**只认本进程**——多实例部署下两台机器可以同时对一条会话起 run，
   * 第二个浪费一次模型调用后撞 `seq_conflict`。多实例必须传 `leasedRunRegistry(store.runLease)`（D4），
   * `createAgent({ store })` 见 `store.runLease` 会自动装。
   */
  runs?: RunRegistry
  /**
   * 旁路观测：经这个 handler 占的名额（HTTP POST、停止收尾、submit）每 append 一条事件，就以 seq 顺序调一次；`input.origin` 说明名额由谁占。**只观测不改事件**——
   * 时间线已经写下了，这里拿到的是同一个对象的引用，改它改不了日志，只会让 SSE 订阅者看到与日志不一致的东西。
   *
   * 用途是把 HTTP 路径的 run 接到宿主自己的日志 / 追踪：`input.request` 读 traceId、`input.principal` 读 userId。
   * 进程内直接 `agent.run()` 的不需要它——`runLoop` 本就是逐条 yield 事件的生成器，`for await` 就是观测。
   *
   * 边界：
   * - **只有 live 事件**：补发（POST 带 `lastSeq`、GET 重连）从日志重读的事件不再调，否则同一条事件会被观测两次。
   * - 只有本会话的事件：`asTool` 子代理跑在自己的会话里，不经 handler，这里看不到它们的内部事件（父会话里的 tool_call / tool_result 看得到）。
   * - **不挡 run**：先把事件推给 SSE 订阅者再调钩子；返回 promise 的话按事件顺序串成一条链，但 run 不等它就拉下一条事件。
   *   按段等链：名额里每段（一段 core run 或一次落盘）结束时等这段的整条链，名额每次判定都在此前的钩子跑完之后；
   *   所以 result 帧与 `ActiveRun.done` 都在最后一次观测之后，Workers 的 `waitUntil(run.done)` 覆盖得到。
   *   钩子挂住不返回，名额就不判定：排进来的 submit 返回 queued，但 `written` / `done` 永不 resolve——钩子里只 await `submit()` 本身。
   * - **出错不上抛**：钩子 throw 或 reject 一律不影响 run，经 `warn` 报出，每个名额只报一次。观测者挂了不该让模型的工作跟着挂。
   */
  onEvent?(event: Event, input: EventObserverInput): MaybePromise<void>
  /**
   * 停止观测（2026-12-15）：**每一次被受理的停止**——HTTP 停止过了鉴权、进程内 `stop()`——在得出结论之后调一次，
   * 不管会话当时在不在跑（主会话空闲时用户点停止也到这里）。用途：宿主据此连带停这条会话派出的分支（brain `branches()` 的配方）。
   * 不 await（不拖住停止的应答）；返回的 promise 交给同一个 waitUntil（HTTP 取 `ctx.waitUntil`，进程内取 `StopInput.waitUntil`）。
   * 同步抛错或 reject 只经 `warn` 报，不影响停止本身（fail-open）。钩子里只 await `stop()` / `submit()` 本身，别 await 它们的 `settled`
   */
  onStop?(input: StopObserverInput): MaybePromise<void>
  /**
   * run 进行中到达的用户消息交给正在跑的 run（AdRate 建议 6）。缺省 false：进行中再 POST 回 409 `run_in_progress`。
   *
   * 开启后，会话的 run 正在**本进程**跑、由开了本选项的 handler 的普通 POST（或 submit，在它第一次起 core run 之后）起（共用同一个 `runs` 的任一 handler 都算，
   * 按请求新建 handler 的宿主只要共用 `runs` 即可）、且投递者与发起人是同一主事人（`principal?.id` 相同，
   * 两边都匿名也算）时，只带用户消息（不带 resume / decisions）的 POST 入这个 run 的内存信箱、回 202 `QueuedResponse`（不开流）；
   * run 在下一次调模型前把它写进时间线（core `pullInput` 语义：补跑轮与触顶 `maxTurns` 不拉，拉完发现已中止不写），
   * 草稿带 `provenance: { source: USER_DELIVERY_SOURCE, ref: deliveryId }`。
   *
   * **送达判据只有一条：时间线里出现这条消息**。流以 result / end / error 结束仍没出现即未送达，HTTP 投递随名额收尾丢弃
   * （不持久化、不自动起下一个 run；宿主 submit 的草稿才会续跑或落盘，刻意不对称）。
   * 其余情形落回普通路径：run 刚结束 → 起新 run（SSE 200）；停止中 / 已中止、别的实例、别的发起人、停止收尾 run、没开本选项的 handler 起的 run、
   * submit 占着还没起 core run、登记后开箱前的空隙 → 409；每个名额至多 16 条未写入的 HTTP 投递（submit 不占），满了 429 `mailbox_full`。
   * 投递请求不进 `onEvent` 的观测上下文（`principal` / `request` / `origin` 仍是占名额的那一方）。
   */
  midRunInput?: boolean
  /**
   * POST 请求体字节上限（全量开放前加固 H7）；缺省 16 MiB（`DEFAULT_MAX_BODY_BYTES`），`Infinity` 不设限。
   * 超了回 413 `payload_too_large`，不读完、不解析：带 `Content-Length` 的先比（超了一个字节都不读）；没带或它撒谎（声明小、实际大）时
   * 边读边数，数过上限立刻取消读取。为什么库来管：单实例部署时一个超大 POST 能撑爆整个进程、影响所有会话。
   * 依据：图片走 blob 引用时正文很小，内联图片十来张也够；厂商单请求上限（Anthropic 32 MB）之外的正文本来也送不出去。
   * 构造期校验：正整数或 `Infinity`。鉴权（`authorizeSession`）在读 body 之后，所以未登录者的超大 body 同样在这里被挡；`principal` 钩子在它之前
   */
  maxBodyBytes?: number
  /**
   * 告警出口；缺省 console.warn。报的是不打断 run 的失败：`onEvent` / `onStop` 出错（`onEvent` 每个名额一次）、宿主 `waitUntil` 同步抛错、
   * submit 落盘 / 读日志 / 占名额 / 图片引用检查失败、草稿被占名额方剔除、名额中止时草稿没写、名额里的 run 抛错
   */
  warn?: (message: string) => void
}

// ---- 只读 handler ----

/**
 * `createReadHandler` 的选项（OPT-261124-3）：只做 GET 补发与实时推的宿主用不到模型与降级层，不必为凑 `AgentDefinition`
 * 造一个连不出去的占位模型。字段与 `AgentDefinition` / `HandlerOptions` 同名同义：
 * - `log` / `registry`：与起 run 的 agent 用同一个存储与注册表（有 ext.* 事件时注册表必须给，否则补发读到它们即报错）
 * - `runs`：要接实时推就与起 run 的 handler 共用同一个登记表；不给则只补发、以 end 帧收尾
 * - `encode`：与起 run 的 handler 保持同一种编码（总包 `createAgent` 缺省 AG-UI，这里缺省 `rawEncoder`，要自己传 `aguiEncoding()`）
 * - `authorizeSession` 收到的 `method` 恒为 "GET"、`decisions` 恒为空数组
 */
export type ReadHandlerOptions = Pick<AgentDefinition, "log" | "registry"> &
  Pick<HandlerOptions, "encode" | "heartbeatMs" | "principal" | "authorizeSession" | "runs">
