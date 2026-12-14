/**
 * @reinsjs/server —— 把 runLoop 装进 Web 标准 handler：`(Request) => Promise<Response>`。
 *
 * - POST 起 run，SSE 实时推时间线事件（`id:` = seq），结束给 result 帧（paused 时含可回传的 state）
 * - GET 带 lastSeq / Last-Event-ID 重连，从 EventLog 补发，撞上本进程正在跑的 run 则继续实时推；只读用途用 `createReadHandler`（不要模型与降级层，其余方法 405）
 * - 进行中投递（`midRunInput`）：run 跑着时再 POST 用户消息，入名额的信箱、回 202，下一次调模型前写进时间线
 * - 进程内投递（`handler.submit`）：宿主自己的草稿原样进会话，与 HTTP run 同一名额、租约与 onEvent；按 provenance 查重，叫醒策略宿主选
 * - 进程内停止（`handler.stop`）：写明来源（user / host / parent / cascade）停本进程的会话，返回可等的 `settled`；`onStop` 观测每一次被受理的停止
 * - 同会话同时只允许一个 run：缺省进程内登记；多实例传 `runs: leasedRunRegistry(store.runLease)`（D4）
 * - 编码可换：缺省原样推事件；AG-UI 编码器见 @reinsjs/ui-agui
 * - 零运行时私有依赖：Node / Bun / Workers / Deno 同一份代码
 */
export {
  createAgentHandler,
  createReadHandler,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_BODY_BYTES,
  IN_PROCESS_REQUEST_URL,
  routeBySession,
  SESSION_HEADER,
} from "./handler.js"
export { type LeasedRunRegistryOptions, leasedRunRegistry } from "./leased-runs.js"
export { MAILBOX_LIMIT, USER_DELIVERY_SOURCE } from "./mailbox.js"
export {
  ActiveRun,
  Channel,
  InMemoryRunRegistry,
  RunConflictError,
  type RunRegistry,
  type RunSignal,
} from "./runs.js"
export { encodeSseFrame, rawEncoder, SSE_HEADERS, SSE_HEARTBEAT } from "./sse.js"
export type * from "./types.js"
