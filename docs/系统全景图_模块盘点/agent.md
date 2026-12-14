# 模块盘点：`@reinsjs/agent`（总包，目录 `packages/agent`，2026-09-14 前叫 `reins`）

> 依据 `packages/agent/src/` 的实际代码（2026-09-10，`main` @ 9e0b99e；2026-12-12 按 asTool 委派身份同步）。与 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §12 的 T14 条目核对，冲突以代码为准。

## 1 架构概览

`@reinsjs/agent` 是"装一个包就能用"的门面，本身只有 `create-agent.ts`（118 行，2026-12-07 实测）与 `as-tool.ts`（405 行，2026-12-12 实测）两份实现。它做三件事：提供 `createAgent`、提供 `asTool`（子代理即工具，§10.1），以及原样再导出 `@reinsjs/core`、`@reinsjs/server`、`@reinsjs/ui-agui` 三个包的全部公开面。降级层（`@reinsjs/lowering-pi`，带 pi-ai 依赖）**不**在再导出之列，要单独 import。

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
| `packages/agent/package.json` | 包元数据：包名 `@reinsjs/agent`（2026-09-14 前 `reins`，npm 拒绝裸名），单个 exports，依赖 `@reinsjs/core` + `@reinsjs/server` + `@reinsjs/ui-agui`（无 lowering-pi） |
| `packages/agent/tsconfig.json` / `tsup.config.ts` | 单入口打 ESM + `.d.ts`；打声明时清空 `paths`，否则依赖包的类型会被内联而不是保留 import |
| `packages/agent/src/index.ts` | 门面：`export * from` core / server / ui-agui 三包，加上 `createAgent`（`Agent` / `CreateAgentOptions` / `RunOptions`）与 `asTool`（`AsToolOptions` / `SubagentOutcome` / `SubagentUsage` / `SubagentTask` / `subagentOutcomesOf` / `usageOf` / `defaultChildSessionId` / `SUBAGENT_TASK_SCHEMA` / `SUBAGENT_TASK_SOURCE`（子代理任务的来源 `"subagent.task"`，2026-12-07）/ `SUBAGENT_SUPERSEDED_TEXT`（委派被后来的输入取代时回给父模型的话，2026-12-12）） |
| `packages/agent/src/as-tool.ts` | `asTool(agent, opts)`：把 `Agent` 包成 `Tool`；子 run 暂停 → 返回 core `subagentPause`（审批冒泡），子 `budget_usage` → `ctx.spend`（预算合算），principal / signal（`abort`）下传，结果 JSON `SubagentOutcome` 带 childSessionId；委派身份（2026-12-12）：任务草稿带 `meta.parentToolCallId`，包内 `subagentTaskContent`（写草稿与认委派同一函数）/ `delegationOf`（找委派段）/ `subagentOutcomeOf`（从委派段算结局，首次与恢复共用）/ `lastUserMessageBefore`（无委派身份时的段起点）；`usageOf` 从子时间线算用量，`subagentOutcomesOf` 从父时间线找子会话 |
| `packages/agent/src/as-tool.test.ts` | 用例（2026-12-12 起另有「委派身份与恢复」一组：子以 done / handoff / error 收尾而父写结果失败、父续跑不再派单且结局逐字相同；父进程在子干活时死掉后续跑不追加任务、不落"之前的 run 中断了"；委派后宿主又在子会话跑一段不计入结局；子暂停续跑后结局逐字相同且 answer 含暂停前文本；同 id 不同任务、空 id、同批两次委派到固定子会话的"被取代"、旧子会话退回 started 判据；子以"正文 + 最后一个调用" error 收尾、子输出 length 截断、宿主直接在子会话里批准并跑完——三种恢复逐字相同）。原有 10 个（2026-11-25）：审批冒泡与预算合算 4 例：子等审批 → 父 paused(kind=subagent) 且父日志无 tool_result → 新实例同一存储、结论带子 sessionId 续跑，子先续跑父再拿结果；拒绝；`spend` 合算（onTurnEnd 看到父 + 子总账，父 budget_usage 不掺）；自定义 childSessionId 的多轮。停止 4 例：父被停止时子拿到同一停止原因、子等审批时父空闲停止后遗留调用按"之前的 run 中断了"收尾、停止后同一专家的新一轮不被吞、显式 `replayable` 不判"结果未知"。经 `agent.handler` 的 HTTP 续跑 2 例：带子 sessionId 的结论 200 跑到 done、本会话结论仍对照 pending（409 `unknown_tool_call`） |
| `packages/agent/src/as-tool-wake.cross.test.ts` | 子代理暂停可叫醒（2026-12-12，Staffcraft 建议 2）跨包用例（agent + server submit + brain compact / budget，假模型）：父名额被普通 Error 中止 / 子 maxTurns / 子 Socket 暂停 → 父 awaiting 为空、`subagents` 指向子会话，auto 只记录、always 叫醒后子续跑且任务只一条；两层嵌套逐层续跑；叫醒后补跑批按父单次 run 预算再停；子等审批与第三方 `interruptions: []` 仍不叫醒；空闲停止落"做了一半"；子整理卡住 → 叫醒又停 → 停止 → 再叫醒父模型接手。为此 agent 加 devDependency `@reinsjs/brain` |
| `packages/agent/src/create-agent.ts` | 全部实现：`CreateAgentOptions`、`RunOptions`（`input` 取 core `LoopConfig["input"]` 去 undefined，类型单源，含草稿数组；`pullInput` 同法取，per-run，`CreateAgentOptions` 经 `AgentDefinition` 排除它，`createAgent` 解构时运行时也摘掉，否则 asTool 子 run 会继承）、`Agent` 三个接口（`Agent` 含 `submit(SubmitInput): Promise<SubmitOutcome>` 与 `stop(StopInput): Promise<StopOutcome>`，转调内部 handler 的同名方法；`Agent.handler` 类型仍是 `AgentHandler`），`createAgent` 与内部的 `stripUndefined` |
| `packages/agent/src/create-agent.test.ts` | 测试。覆盖：handler 缺省 AG-UI 编码（POST 一次拿到 `RUN_STARTED … RUN_FINISHED`）、`handler` 选项可覆盖编码改推原始事件、`run()` 不经 HTTP 直接跑且缺省新建会话、`run({ pullInput })` 透传且 `createAgent` 上写它类型报错、`handler: { midRunInput: true }` 透传（进行中 POST 202、缺省 AG-UI 下 `TEXT_MESSAGE_START` 带出 deliveryId）、事件都落进 `store.log`、`store.runLease` 自动装租约登记表（别处占着即 409、跑完释放）而宿主自传 `runs` 时不碰租约、`agent.submit` 转调 `handler.submit`（空闲会话 started、草稿壳字段原样；带 runLease 时 submit 占的名额占租约、结束释放）、`agent.stop` 转调（已停稳 idle、租约在别处 busy、从没跑过有任务的会话 stopping 记 parent） |

## 3 核心流程

**装配**（`createAgent`）

1. 解构出 `model` / `store` / `handler`（选项名 `handler`，即 `HandlerOptions`），其余字段 `...rest` 原样进 definition。
2. 拼 `definition: AgentDefinition` —— `model: model.model`、`lowering: model.lowering`、`log: store.log`；`store.blobs` / `store.memory` 存在才加键（`exactOptionalPropertyTypes` 下不能传 `undefined`）。`store.runLease` 不进 definition：它是 handler 的事，见下一步。
3. `createAgentHandler(definition, { encode: aguiEncoding(), ...runs, ...handlerOptions })` —— `runs` 是 `store.runLease` 存在时的 `{ runs: leasedRunRegistry(store.runLease, { warn }) }`（`warn` 沿用 `handlerOptions.warn`），否则空对象；两个缺省都写在前面，所以宿主传自己的 `encode`（例如 `() => rawEncoder`）或 `runs` 会覆盖；`principal` / `authorizeSession` / `onDisconnect` 等其余 `HandlerOptions` 一并透传。
4. 返回 `{ definition, handler, run, submit, stop }`（`stop` 转调 `handler.stop`；`submit` 转调 `handler.submit`：宿主草稿进会话，与 HTTP run 同一名额、租约与 `onEvent`，见 server 盘点「进程内投递」）。`definition` 暴露出来，是为了让人能自己起 `runLoop` 或接别的传输层。

**直接跑**（`Agent.run`）

1. 从 `RunOptions` 里摘出 `sessionId`，其余（`input` / `pullInput` / `resume` / `decisions` / `principal` / `signal` / `onDelta`）过 `stripUndefined` 去掉没给的键。
2. `runLoop({ ...definition, ...perRun, sessionId: sessionId ?? uuidv7() })` —— 不经 HTTP，`yield` 每条刚 append 的事件，返回 `RunResult` 四态。给脚本 / 队列 / 测试用。

**子代理即工具**（`asTool`，§10.1）

1. `execute({ task }, ctx)`：子会话 id = `opts.childSessionId?.(ctx, input) ?? \`${ctx.sessionId}:${ctx.toolCallId}\``；先读子时间线找本调用派的单（2026-12-12，委派 = 父会话 + `meta.parentToolCallId` + 任务原文；调用 id 为空时没有委派身份）：段从任务消息到其后先出现的 `run_ended` 或下一条 user_message。段已 `run_ended` → 不跑子 run，`subagentOutcomeOf` 从日志算结局返回（不再 `ctx.spend`）；段被后来的 user_message 截断 → isError `SUBAGENT_SUPERSEDED_TEXT`；段没终点 → **续跑**；找不到 → 父日志里本调用已有 `core.tool_started` 即**续跑**（不带 input；循环在 `subagentPause` 后必补写这条），否则**新一轮**带任务草稿（带 `meta.parentToolCallId`）（actor model + provenance `{ source: "subagent.task", ref: 父会话 id }`，trust 按 actor 缺省为 model；2026-12-07 前是字符串 `input: task`、记成 actor user，旧子会话不迁移；降级层只看 untrusted，模型可见逐字不变）——新一轮前若子会话还有遗留 pending，先用预中止的 `RunStop("host")` 跑一次子会话只收尾（遗留调用落"之前的 run 中断了"，不说用户停止；2026-11-05，原判据"子日志末条是 run_paused"会在停止后吞掉同一专家的新任务）。工具显式 `replayable: true`，宿主把 risk 提高也不会被判"结果未知"。
2. `agent.run({ sessionId, input?, decisions: ctx.decisions（宿主给别的会话的结论，原样下传）, principal, signal（abort=linked 才传）})`，逐条消费：只有 `budget_usage` → `ctx.spend?.(tokens)`；答案不再在流里攒（2026-12-12 起一律从日志算）。
3. 子 `paused` → 返回 `subagentPause({ childSessionId, reason, interruptions, state })`，循环不落 tool_result、父整体 paused；宿主处理子的审批后带 `sessionId: childSessionId` 的结论续跑父，父补齐这条 pending 时回到第 1 步续跑子。
4. 子 `done` / `handoff` / `error` → 读子时间线，按 `result.lastSeq` 找到收尾的 `run_ended`，段起点取本次委派的任务消息（无委派身份退回段尾之前最后一条 user_message），交 `subagentOutcomeOf` 算 `SubagentOutcome` JSON：answer 是段内最后一个 tool_call 之后的 model_text（暂停后续跑完成的含暂停前那段尾部文本），handoff 的 detail 取 `toSessionId`、error 的取段内最近一条 `core.error`，usage 用 `usageOf` 算到段尾（含同一子会话更早的委派，不含段尾之后宿主跑的），error 记 isError；键序与 2026-12-12 之前一致。

## 4 核心设计决策

- **T14 总包只做 `createAgent` 并原样再导出 core / server / ui-agui，不导出 lowering-pi** — 一个包装完即用，但把带 pi-ai 依赖的降级层留在可选包，才能换别的降级层实现而不必带着它。边界：DECISIONS 标注"中，发布前可调"。
- **T14 handler 缺省 AG-UI 编码** — PRD 定的"AG-UI 是一等输出"；想推原始时间线事件传 `handler: { encode: () => rawEncoder }` 覆盖。注意这与 `@reinsjs/server` 直接用时的缺省相反（那边缺省是 `rawEncoder`）。
- **T14 `apiKey` 必填、不读环境变量** — 沿用 T7 决策，key 由宿主决定来源；显式传 key 才能让 Workers / Deno 等没有 `process.env` 的运行时跑同一份代码。`BoundModel = { model, lowering }` 与 `Stores = { log, blobs?, memory? }` 都定义在 core，工厂 `anthropic(id, { apiKey })` / `openai(...)` 在 lowering-pi。
- **`createAgent` 不引入新概念** — `definition` 就是 `runLoop` 的跨请求配置，`handler` 就是 `createAgentHandler`；本包只负责拆 `BoundModel` 与 `Stores`。这样"只装脑子不装底盘"的人跳过总包也不会看到两套说法。
- **`asTool` 住在总包而不是 core** — 它要的是 `Agent`（`run` + `definition.log`），core 没有这个概念；子代理的暂停标记 `subagentPause` 与 `Interruption(kind=subagent)` 则在 core，因为循环要认得它。边界：子 run 续跑不带 `resume` 状态（子会话只有这个工具在写，签名与 pendingDigest 防的是不可信客户端与并发写者），子 state 只给宿主看。
- **asTool 按委派身份恢复，结局只从子日志算**（2026-12-12，BUG-261212-2）— 原判据"父日志里本调用已有 `tool_started`"只在子暂停后补写，子已做完而父结果没落盘、或父进程在子干活时死掉，父续跑都会再派一遍。任务消息记 `meta.parentToolCallId`（模型不可见），按段四支分派；结局首次与恢复调同一个 `subagentOutcomeOf`，逐字相同由构造保证。委派身份含任务原文：TanStack 不改写撞号 id，只认 id 会让第二单拿到第一单的旧结局；代价是 id 与任务都相同的两次调用仍认作同一单。段终点含"下一条 user_message"：同一专家的后一单会先 `RunStop("host")` 收尾前一单（落 run_paused 不是 run_ended），只截到 run_ended 的话前一单会拿到后一单的结局。边界：父侧 Socket 对 `task` 的 rewrite 须确定（如追加时间戳就认不出委派、退回旧判据）；子 run 不占租约，父丢租约被别的实例接手而子 run 还在原进程跑（`abort: "detached"` 或原进程卡住）时"没终点 → 续跑"会让两个子 run 并发、一个撞 `seq_conflict`——旧逻辑同样如此，未改。
- **`createAgent` 不暴露租约的 `ttlMs` / `owner`**（2026-09-15 外部审查处置）— 要调就经 `handler.runs` 自传 `leasedRunRegistry(store.runLease, { … })`，现成路径已够，不为它加接口；agent README 指路。
- **`stripUndefined` 而不是逐字段展开** — 仓库开了 `exactOptionalPropertyTypes`，把 `undefined` 传给可选字段是类型错误；`run()` 的每次参数是六个可选键，逐个写条件展开太啰嗦。


---

## 5 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

总包没有专属条目；`createAgent` 走 handler 路径，相关警示见 server 盘点「维护警示」。
