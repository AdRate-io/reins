# 模块盘点：`@reinsjs/agent`（总包，目录 `packages/agent`，2026-09-14 前叫 `reins`）

> 依据 `packages/agent/src/` 的实际代码（2026-09-10，`main` @ 9e0b99e；2026-12-15 移除同步子代理 `asTool` 后重写）。与 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §12 的 T14 条目核对，冲突以代码为准。

## 1 架构概览

`@reinsjs/agent` 是"装一个包就能用"的门面，本身只有 `create-agent.ts` 一份实现。它做两件事：提供 `createAgent`，以及原样再导出 `@reinsjs/core`、`@reinsjs/server`、`@reinsjs/ui-agui` 三个包的全部公开面。降级层（`@reinsjs/lowering-pi` / `@reinsjs/lowering-fetch`）**不**在再导出之列，要单独 import。

`createAgent` 不引入任何新概念，只做两次拆包 + 两个缺省值：把 `BoundModel` 拆成 `model` + `lowering`，把 `Stores` 拆成 `log` / `blobs` / `memory`，拼成 `AgentDefinition`；再用它建 handler，缺省编码换成 AG-UI，`store.runLease` 存在时缺省登记表换成 `leasedRunRegistry(store.runLease)`（D4，宿主自传 `handler.runs` 优先）。

```
CreateAgentOptions { model: BoundModel, store: Stores, handler?: HandlerOptions, ...其余 AgentDefinition 字段 }
        │
        ├─ model.model + model.lowering ──┐
        ├─ store.log / blobs? / memory? ──┼──▶ definition: AgentDefinition
        └─ ...rest（tools / sockets / systemPrompt / secret …）┘
                                             │
             ┌───────────────────────────────┴────────────────────────────┐
             ▼                                                            ▼
  createAgentHandler(definition,                              run(options?) =
      { encode: aguiEncoding(), ...handlerOptions })            runLoop({ ...definition,
             │                                                    ...stripUndefined(perRun),
             ▼                                                    sessionId: sessionId ?? uuidv7() })
  Agent.handler: (Request, ctx?) => Promise<Response>          Agent.run: AsyncGenerator<Event, RunResult>
  Agent.submit(input) = handler.submit(input)（进程内投递，2026-12-07）
  Agent.stop(input) = handler.stop(input)（进程内停止，2026-12-15）
```

## 2 文件清单

| 路径 | 职责 |
| --- | --- |
| `packages/agent/package.json` | 包元数据：包名 `@reinsjs/agent`（2026-09-14 前 `reins`，npm 拒绝裸名），单个 exports，依赖 `@reinsjs/core` + `@reinsjs/server` + `@reinsjs/ui-agui`（无降级层），无 devDependency |
| `packages/agent/tsconfig.json` / `tsup.config.ts` | 单入口打 ESM + `.d.ts`；打声明时清空 `paths`，否则依赖包的类型会被内联而不是保留 import |
| `packages/agent/src/index.ts` | 门面：`export * from` core / server / ui-agui 三包，加上 `createAgent`（`Agent` / `CreateAgentOptions` / `RunOptions`） |
| `packages/agent/src/create-agent.ts` | 全部实现：`CreateAgentOptions`、`RunOptions`（`input` 取 core `LoopConfig["input"]` 去 undefined，类型单源，含草稿数组；`pullInput` 同法取，per-run，`CreateAgentOptions` 经 `AgentDefinition` 排除它，`createAgent` 解构时运行时也摘掉，否则 handler 名额里的 HTTP run 会拿到宿主进程内的回调）、`Agent` 接口（含 `submit(SubmitInput): Promise<SubmitOutcome>` 与 `stop(StopInput): Promise<StopOutcome>`，转调内部 handler 的同名方法；`Agent.handler` 类型仍是 `AgentHandler`），`createAgent` 与内部的 `stripUndefined` |
| `packages/agent/src/create-agent.test.ts` | 测试。覆盖：handler 缺省 AG-UI 编码（POST 一次拿到 `RUN_STARTED … RUN_FINISHED`）、`handler` 选项可覆盖编码改推原始事件、`run()` 不经 HTTP 直接跑且缺省新建会话、`run({ pullInput })` 透传且 `createAgent` 上写它类型报错、`handler: { midRunInput: true }` 透传（进行中 POST 202、缺省 AG-UI 下 `TEXT_MESSAGE_START` 带出 deliveryId）、事件都落进 `store.log`、`store.runLease` 自动装租约登记表（别处占着即 409、跑完释放）而宿主自传 `runs` 时不碰租约、`agent.submit` 转调 `handler.submit`（空闲会话 started、草稿壳字段原样；带 runLease 时 submit 占的名额占租约、结束释放）、`agent.stop` 转调（已停稳 idle、租约在别处 busy、从没跑过有任务的会话 stopping 记 parent） |
| `packages/agent/src/subagent-tool.recipe.test.ts` | README「Delegating work」手写同步专家配方的可执行版（配方本体与 README 逐字一致，结构守门比对）：专家做完 → 父结果是带 `childSessionId` / `status` / `answer` 的 JSON；专家停在审批上 → 不冒泡、以 isError 结果交还父模型；父被用户停止 → 专家随之停、父这次调用落 `STOPPED_IN_PROGRESS_TEXT`；断线（非停止中止）→ 父不落结果、调用 pending，恢复后补跑、专家重新作答（两种都是工具 `throwIfAborted()` 交给循环收尾） |

## 3 核心流程

**装配**（`createAgent`）

1. 解构出 `model` / `store` / `handler`（选项名 `handler`，即 `HandlerOptions`），其余字段 `...rest` 原样进 definition。
2. 拼 `definition: AgentDefinition` —— `model: model.model`、`lowering: model.lowering`、`log: store.log`；`store.blobs` / `store.memory` 存在才加键（`exactOptionalPropertyTypes` 下不能传 `undefined`）。`store.runLease` 不进 definition：它是 handler 的事，见下一步。
3. `createAgentHandler(definition, { encode: aguiEncoding(), ...runs, ...handlerOptions })` —— `runs` 是 `store.runLease` 存在时的 `{ runs: leasedRunRegistry(store.runLease, { warn }) }`（`warn` 沿用 `handlerOptions.warn`），否则空对象；两个缺省都写在前面，所以宿主传自己的 `encode`（例如 `() => rawEncoder`）或 `runs` 会覆盖；`principal` / `authorizeSession` / `onDisconnect` 等其余 `HandlerOptions` 一并透传。
4. 返回 `{ definition, handler, run, submit, stop }`（`stop` 转调 `handler.stop`；`submit` 转调 `handler.submit`：宿主草稿进会话，与 HTTP run 同一名额、租约与 `onEvent`，见 server 盘点「进程内投递」）。`definition` 暴露出来，是为了让人能自己起 `runLoop` 或接别的传输层。

**直接跑**（`Agent.run`）

1. 从 `RunOptions` 里摘出 `sessionId`，其余（`input` / `pullInput` / `resume` / `decisions` / `principal` / `signal` / `onDelta`）过 `stripUndefined` 去掉没给的键。
2. `runLoop({ ...definition, ...perRun, sessionId: sessionId ?? uuidv7() })` —— 不经 HTTP，`yield` 每条刚 append 的事件，返回 `RunResult` 四态。给脚本 / 队列 / 测试用。

## 4 核心设计决策

- **T14 总包只做 `createAgent` 并原样再导出 core / server / ui-agui，不导出 lowering-pi** — 一个包装完即用，但把带 pi-ai 依赖的降级层留在可选包，才能换别的降级层实现而不必带着它。边界：DECISIONS 标注"中，发布前可调"。
- **T14 handler 缺省 AG-UI 编码** — PRD 定的"AG-UI 是一等输出"；想推原始时间线事件传 `handler: { encode: () => rawEncoder }` 覆盖。注意这与 `@reinsjs/server` 直接用时的缺省相反（那边缺省是 `rawEncoder`）。
- **T14 `apiKey` 必填、不读环境变量** — 沿用 T7 决策，key 由宿主决定来源；显式传 key 才能让 Workers / Deno 等没有 `process.env` 的运行时跑同一份代码。`BoundModel = { model, lowering }` 与 `Stores = { log, blobs?, memory? }` 都定义在 core，工厂 `anthropic(id, { apiKey })` / `openai(...)` 在 lowering-pi。
- **`createAgent` 不引入新概念** — `definition` 就是 `runLoop` 的跨请求配置，`handler` 就是 `createAgentHandler`；本包只负责拆 `BoundModel` 与 `Stores`。这样"只装脑子不装底盘"的人跳过总包也不会看到两套说法。
- **不提供同步子代理原语**（2026-12-15 移除 `asTool`）— 交出去的活统一走 brain 的 `branches()`（异步、独立会话与预算、审批直接交给人）；离线脚本要同步叫专家，用 README 手写配方（`defineTool` 里调 `agent.run()`）。手写版刻意不做审批冒泡与预算合算：子 run 暂停以 isError 结果交还父模型，花费不计入父预算。理由与边界见全景图「核心设计决策」。
- **`createAgent` 不暴露租约的 `ttlMs` / `owner`**（2026-09-15 外部审查处置）— 要调就经 `handler.runs` 自传 `leasedRunRegistry(store.runLease, { … })`，现成路径已够，不为它加接口；agent README 指路。
- **`stripUndefined` 而不是逐字段展开** — 仓库开了 `exactOptionalPropertyTypes`，把 `undefined` 传给可选字段是类型错误；`run()` 的每次参数是六个可选键，逐个写条件展开太啰嗦。


---

## 5 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

总包没有专属条目；`createAgent` 走 handler 路径，相关警示见 server 盘点「维护警示」。
