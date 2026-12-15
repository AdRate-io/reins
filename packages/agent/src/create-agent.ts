/**
 * createAgent：把"模型 + 工具 + 存储 + 脑子"装成一个 agent 对象，给出两种用法 ——
 * `handler`（Web 标准 (Request) => Response，缺省 AG-UI 编码）和 `run()`（不经 HTTP 直接跑，脚本 / 队列 / 测试用）。
 *
 * 它不引入新概念：AgentDefinition 就是 runLoop 的跨请求配置，handler 就是 createAgentHandler。
 * 这里只负责把 BoundModel 拆成 model + lowering、把 Stores 拆成 log / blobs / memory（runLease 则换成 handler 的登记表）。
 */
import {
  type ApprovalDecisionInput,
  type BoundModel,
  type Event,
  type LoopConfig,
  type LoweringDelta,
  type Principal,
  type RunResult,
  runLoop,
  type SerializedRunState,
  type Stores,
  uuidv7,
} from "@reinsjs/core"
import {
  type AgentDefinition,
  type AgentHandler,
  createAgentHandler,
  type HandlerOptions,
  leasedRunRegistry,
  type StopInput,
  type StopOutcome,
  type SubmitInput,
  type SubmitOutcome,
} from "@reinsjs/server"
import { aguiEncoding } from "@reinsjs/ui-agui"

export interface CreateAgentOptions
  extends Omit<AgentDefinition, "model" | "lowering" | "log" | "blobs" | "memory"> {
  /** `anthropic("claude-opus-5", { apiKey })` 之类工厂的返回值，或自己组的 { model, lowering } */
  model: BoundModel
  /**
   * `memoryStore()`、`sqliteStores(db)`、`await pgStores(client)`（B9）或自己实现的一套接口；只有 log 必需。
   * 带 `runLease` 时 handler 自动用跨进程的租约登记表（D4）——多实例部署同一条会话同时只跑一个 run
   */
  store: Stores
  /** 传输层选项；缺省 AG-UI 编码（`encode: aguiEncoding()`），想推原始事件就传 `encode: () => rawEncoder` */
  handler?: HandlerOptions
}

/** `agent.run()` 的每次参数：与 HTTP 请求体是同一组字段，多了 signal / onDelta / principal 这些进程内才有的 */
export interface RunOptions {
  /** 缺省新建会话；结果的 sessionId 告诉你它是什么 */
  sessionId?: string
  /** 与 `runLoop` 同一类型：进程内可传草稿数组（如 `[system_note(kind: "host"), user_message]`）；HTTP 请求体不收草稿数组 */
  input?: NonNullable<LoopConfig["input"]>
  /** run 进行中的新输入（拉），语义同 `runLoop` 的 `pullInput`；每次 run 才传，不进 definition */
  pullInput?: NonNullable<LoopConfig["pullInput"]>
  resume?: SerializedRunState
  decisions?: readonly ApprovalDecisionInput[]
  principal?: Principal
  signal?: AbortSignal
  onDelta?: (delta: LoweringDelta) => void
}

export interface Agent {
  /** 跨请求不变的循环配置；要自己起 runLoop 或接别的传输层时用它 */
  readonly definition: AgentDefinition
  /** Web 标准 handler：POST 起 run、GET 补发，见 @reinsjs/server */
  readonly handler: AgentHandler
  /** 不经 HTTP 直接跑一次：yield 每条刚 append 的事件，返回 RunResult 四态。不占 handler 的名额与租约、不经 `onEvent` */
  run(options?: RunOptions): AsyncGenerator<Event, RunResult>
  /**
   * 进程内投递（转调 `handler.submit`）：把宿主自己的草稿（壳字段原样）交进会话——会话在本进程有名额就入它的信箱、
   * 下一次调模型前写进时间线；没有就占名额（与 HTTP run 同一租约、同一 `onEvent`），按叫醒策略起 run 或只记录。
   * 草稿按 provenance `source + ref` 对目标会话查重，重复交是安全的。见 @reinsjs/server README "In-process delivery"
   */
  submit(input: SubmitInput): Promise<SubmitOutcome>
  /**
   * 进程内停止（转调 `handler.stop`，2026-12-15）：来源必须写明（`by`：user / host / parent / cascade），与 HTTP 停止同一套处理，
   * 返回 `StopOutcome`（stopping / idle 带 `settled`，busy 表示没停成）。只停本进程的名额。见 @reinsjs/server README "In-process stop"
   */
  stop(input: StopInput): Promise<StopOutcome>
}

export function createAgent(options: CreateAgentOptions): Agent {
  // pullInput 是每次 run 的字段：类型上 CreateAgentOptions 不收，运行时也摘掉（JS 宿主 / 变量传参），否则 handler 名额里的 HTTP run 会拿到宿主进程内的回调
  const {
    model,
    store,
    handler: handlerOptions,
    pullInput: _perRun,
    ...rest
  } = options as CreateAgentOptions & {
    pullInput?: unknown
  }
  const definition: AgentDefinition = {
    ...rest,
    model: model.model,
    lowering: model.lowering,
    log: store.log,
    ...(store.blobs ? { blobs: store.blobs } : {}),
    ...(store.memory ? { memory: store.memory } : {}),
  }
  // store 带 runLease（如 pgStores）就自动装跨进程的租约登记表（D4），宿主不用记这一步；自己传 handler.runs 则以宿主为准
  const runs =
    store.runLease !== undefined
      ? {
          runs: leasedRunRegistry(store.runLease, {
            ...(handlerOptions?.warn !== undefined ? { warn: handlerOptions.warn } : {}),
          }),
        }
      : {}
  const handler = createAgentHandler(definition, { encode: aguiEncoding(), ...runs, ...handlerOptions })
  return {
    definition,
    handler,
    submit: (input) => handler.submit(input),
    stop: (input) => handler.stop(input),
    run(runOptions = {}) {
      const { sessionId, ...perRun } = runOptions
      return runLoop({ ...definition, ...stripUndefined(perRun), sessionId: sessionId ?? uuidv7() })
    },
  }
}

/** exactOptionalPropertyTypes 下不能把 undefined 传给可选字段，这里把没给的键去掉 */
function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T
}
