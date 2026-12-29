# 模块盘点：`@reinsjs/adapter-tanstack-ai`

> 对应任务 B10。包版本以 `package.json` / `CHANGELOG.md` 为准，依赖 `@reinsjs/core`（workspace）、`@standard-schema/spec ^1.1.0`、**`@tanstack/ai` 是 peerDependency，pin 精确版本 `0.53.0`**（2026-09-10 审查改：宿主自装、与库共用同一份实例——R7 的登记检查与引擎的中间件判断都靠引用同一性，装两份会把审批全判成没登记；非 `^`，不随小版本漂移；除主入口外还用了 `@tanstack/ai/adapter-internals` 的中断登记表 Capability，R7）；`@reinsjs/brain` 只在 devDependencies（测试用脑子模块，运行时不依赖）。本文以代码为准（2026-12-15 可信通道实施后同步）。

## 1 架构概览

这个包把 reins 的脑子（Socket）装进 TanStack AI 的 `chat()` 里，形态是一个 chat middleware：

```
reinsMiddleware(options: ReinsMiddlewareOptions): ReinsChatMiddleware
  // = ChatMiddleware<unknown, ReinsApprovalInterrupt>
options: { sessionId, log, blobs?, memory?, sockets?, principal?,
           capabilities: Partial<LoweringCapabilities> & { contextWindow: number },
           registry?, projection?{strategies,estimate,reserveTokens},
           onLandings?, onEvent?, onHandoff?, emitCustomEvents?, warn?, announceToolChanges?,
           trustMarkers?, messageTimes?, now?, newId? }
```

**循环归 TanStack，日志仍是唯一真源。** 轮次推进、工具执行、中断暂停全由 TanStack 引擎做；reins 不复制一份循环，只在钩子上"读日志 → 投影 → 覆盖模型入参"和"把模型输出写回日志"。TanStack 自己的 `messages` 数组只服务客户端 UI 与它的内部对账（pending 调用、审批状态），模型真正看到的是 `onConfig` 返回的 `providerMessages`。

```
客户端 ──messages──▶ chat({ adapter, messages, tools, systemPrompts,
                            middleware:[reinsMiddleware(...)],
                            interrupts:[reinsApprovalInterrupt] })
                                      │  TanStack 的循环
                                      ▼
        ┌──────────────────── middleware 钩子 ────────────────────┐
        │ onConfig(init) │ onConfig(beforeModel) │ onChunk        │
        │ onUsage │ onInterruptBoundary(afterModel / beforeTools) │
        │ onBeforeToolCall │ onAfterToolCall │ onToolPhaseComplete│
        │ onShouldContinue │ onInterruptResolution │ onAbort/Error│
        └───┬───────────────────────────────────────────┬─────────┘
     读方向 │                                            │ 写方向
            ▼                                            ▼
    readTimeline ─▶ project()（裁剪/折叠）        草稿 EventDraft
            │              │                            │
            │              ▼                            ▼
            │         Socket[].beforeModel      append() / settle()
            │         （补丁 events/tools/       （分配 seq、createEvent、
            │           systemPrompt、emit）      log.append、onEvent、
            │              │                      CUSTOM chunk 外推）
            │              ▼                            │
            │      toModelMessages() ──▶ providerMessages│
            │      （角色只在这里出现，落点记 landings）  │
            ▼                                            ▼
        ┌──────────────────── EventLog（唯一真源，只 append）────────────────────┐
        └───────────────────────────────────────────────────────────────────────┘
                                      ▲
    BlockAssembler ◀── onChunk（AG-UI 流）│ Socket[].afterModel / beforeTool /
    （拼成完整块）───── EventDraft ───────┘ afterTool / onTurnEnd（emit 草稿同路入日志）
```

一次 `chat()` 调用 = 一次 run，run 状态放在 `WeakMap<ChatMiddlewareContext, RunState>`（不用 TanStack 的 `MetadataStore`）。

## 2 文件清单

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 唯一导出口；把 middleware / messages / assembler / tools / interrupt / schema / loss-matrix 的公开面拢在一处，并声明"`@tanstack/ai` 的类型只在本包出现"。 |
| `src/middleware.ts` | 主体（2026-11-25 实测约 1.5k 行）：`reinsMiddleware()`，十二个 TanStack 钩子 → 五个 Socket 方法的翻译，run 状态、事件 append、审批中断、交接、用量记账都在这里（`TurnContext.batch` 含 `events`，开关批靠 `TurnState.batchOpen`，2026-12-12）。终结记号（2026-11-15）：`onFinish` 写 `run_ended(done)`（日志里还有没执行的调用时不写——引擎可能按 stop 策略提前结束）、交接在新会话开场后立即落 `run_ended(handoff)`（留给 onFinish 的话，交接后被取消会被 onAbort 记成暂停）、`onError` 把 `core.error` 与 `run_ended(error)` 同批写、`onAbort` 写 `run_paused(host)`，三者共用 `RunState.ended` 守卫（append 见到 run_paused / run_ended 即置位）——wait 路径返回后连接被取消时引擎 finally 会再调 onAbort，没守卫就会盖掉审批暂停；`tools_bound` 不带 `marksEnd`（InterruptReplaySignal 等出口不调终结钩子），`run_paused` 不带 `awaiting` / `stopped`。可信通道（2026-12-15）：结果入日志两个出口按来源选——`outputDraft`（工具输出：reins 工具的 `bridge.outputs`、宿主与客户端工具的结果、执行失败，经 core `settleToolOutput` 截断片段信任）与 `refusalDraft`（框架写的结果：判定时就定稿的 `Refusal { trust, content }`，`refusalOf` / `refusalOfParts` / `blockedRefusal` / `approvalDeniedRefusal`，已是落盘形状）；`Verdict` 只剩 proceed / rewrite / block / await（原 `unknown` 并进 block）；`knownTool(s, name)` 判引擎不认识的工具；`newId` 注释写明安全契约 |
| `src/messages.ts` | 事件 ⇄ TanStack `ModelMessage` 的纯函数翻译：出口 `toModelMessages`（长相只调 core：user_message 按用户位置、tool_result 按工具结果位置 `presentParts`，system_note 内层 `presentNote` + 外框 `systemNoteFrame`，compaction `presentCompaction`；`trustMarkers` 映射成 `{ markers }`）、入口 `importModelMessages`（每条草稿的 `provenance.ref` 是幂等键 `importRef`：消息 id 或客户端数组位置；片段经 content.ts 重建，客户端带来的片段 trust 进不来）与 `dedupeImportedUserMessages`（R5 去重），外加 `trailingUserMessages`、`framedSystemNote`（core `systemNoteFrame` 的再导出，本包不另写）、`parseArgs`。 |
| `src/assembler.ts` | `BlockAssembler`：把流式 AG-UI chunk（TEXT_* / REASONING_* / TOOL_CALL_*）拼成完整内容块的 `EventDraft`，`finish()` 收尾未闭合的块。 |
| `src/content.ts` | 内容片段互译：`toTanstackParts` / `toTanstackContent` / `fromTanstackContent` / `fromTanstackToolResult`，data 源的图片 / 视频 / 音频双向逐字翻译（TanStack 没有时长字段：导出丢 `durationSec`、导入没有时长），URL 源、文档、mime 前缀不符以及形状不合规的（缺 mimeType、value 不是字符串——导入草稿直接 append、不经 runLoop 白名单，所以造出的片段一律过 core `isContentPart`）留占位文本并报 `dropped`（如 `video(url)`）；`partAsText` 是纯文本语境的唯一写法（`[<类型> <mime>]`）；`toTanstackContent` 只有文本 / 工具引用时给单个字符串，段间 `"\n"`（可信通道起与 core `textOfParts` 同口径，原为空行——信任框各自成段，口径不一会让同一事件在两条路径上长得不一样）；图片引用不换回，落 `IMAGE_REF_PLACEHOLDER`（`[image unavailable]`），`messages.ts` 记 lossy（2026-11-24，刻意不对称）；白名单外的旧图片（core `isSupportedImageMime` 判否）落 core `unsupportedImageText`、记 lossy（`IMAGE_UNSUPPORTED_NOTE`，与两个降级层同口径，2026-11-25）；落点 note 统一经 `placeholderNoteOf` |
| `src/tools.ts` | 工具桥接：`viewOfTanstackTool`（宿主工具 → reins 只读视图，打 `NATIVE_TOOL` 标记；`metadata.reins` 的 `risk` / `replayable`（`ReinsToolMetadata`）抄进视图，值不合规当没声明并告警——全库审查 2026-11-25 #31）、`toTanstackTool`（reins 工具 → TanStack 工具，包 `ToolContext` 并把归一结果存进 `ToolBridge.outputs`；`toModelOutput` 的产出与 execute 返回值过同一道 `normalizeToolOutput`，存的是**未截断信任**的结果，截断在落日志前由 `outputDraft` 调 `settleToolOutput` 做）。 |
| `src/interrupt.ts` | `reinsApprovalInterrupt`（`defineInterrupt`）：动态审批在 TanStack 里的落点，含 payload / response 两个 schema 与 `REINS_APPROVAL_INTERRUPT_ID = "reins.approval"`；头注释写明类型层 + 运行时两道漏登记保护（R7）。 |
| `src/schema.ts` | `reinsSchema()`：手写的 Standard Schema（同时满足 `StandardSchemaV1` 与 `StandardJSONSchemaV1`），只为 `defineInterrupt` 服务，不引 zod；附 `isRecord`。 |
| `src/loss-matrix.ts` | `TANSTACK_LOSS_MATRIX`：本路径每种事件类型的可能落点（exact / lossy / dropped），与 lowering-pi 的矩阵同形；宿主扩展事件按通配键 `"ext.*"` 查。可信通道：转义说明统一 core `FRAME_ESCAPED_NOTE`；system_note 两格 user-role（system 信任：没有 system 角色；非 system 信任：`NOT_SYSTEM_TRUSTED_NOTE`，可再接转义说明）；compaction 多一格"untrusted 摘要包框后转义"。 |
| `src/testing.ts` | `scriptedAdapter(script)`：脚本化 TanStack 文本适配器，按剧本吐 AG-UI chunk 并把每次 `chatStream` 收到的 `TextOptions` 记进 `calls`（断言"模型看到了什么"就看它）；配套 `say` / `think` / `callTool` 与 `SCRIPTED_MODEL` / `SCRIPTED_PROVIDER`。文本拆两段 delta、thinking 签名故意排在 END 之后，专门压拼块器。 |
| `src/messages.test.ts`、`src/middleware.test.ts` | 单测与端到端。前者：`toModelMessages`、`importModelMessages / trailingUserMessages`（含幂等键与去重）、`BlockAssembler`、`toModelMessages：用户消息后移`；后者跑真实 `chat()` 引擎 + `scriptedAdapter`：`reinsMiddleware：基本流程`、`：脑子模块`、`：审批`（含漏登记中断的 fail-closed 用例 `withoutInterrupts`，与 `approval({ ttlMs })` 过期批准在续跑时被拦的用例）、`：能力位`（`deferredTools` 恒 false）、`：TurnContext.batch`（正常轮字段、haltOnFailure 不误拦整批、stopAfter 正常轮收尾、补跑批字段与"补跑批没有 onTurnEnd"现状；`batch.events`：同批替换 pin 再交接带 v2、beforeModel 注入的宿主 pin 只带一份、批在轮末关闭后存下的上一轮 batch 不再增长，2026-12-12）、`：结果信任按来源（可信通道）`（`bridge.outputs` 经 `settleToolOutput` 截断、宿主工具结果与执行失败 untrusted 且自报 trust 被重建掉、引擎不认识的工具落 reins 的 Unknown tool（system、名字经 `quoteToolName`）、客户端回填 untrusted、客户端工具被拦且真拦住落 system、审批拒绝 × 是否登记审批中断与 runLoop 同形同信任、原生卡拒绝时不收客户端带来的文字、handoff 复用触发消息按事件引用）、`：审批 › 客户端历史替 pending 调用带来的结果（BUG-261215-1）`（approval-responded 拒绝服务端 / 客户端工具与 resume 拒绝同形、客户端结果经 output 部件落 untrusted、output 部件同时带 resume 只落一条、原生卡客户端工具只走 UIMessage 不再问人、Socket 拦下的客户端工具不收客户端结果、等审批的服务端调用被塞结果不收并再问人、不需审批的服务端调用被伪造 output 真执行一次且伪造的不进日志、同批已拒 + 待审批下一轮不重记不告警）。`messages.test.ts` 另有片段信任按位置呈现、system_note 两档信任、compaction 两档、整段接管时客户端历史的工具结果一律 untrusted 且片段不带 trust。 |

## 3 核心流程

0. **构造**：`reinsMiddleware()` 先调 core `resolveReserveTokens` 校验 `capabilities.contextWindow` 与 `projection.reserveTokens`，不合规抛 RangeError（与 runLoop 起步同口径，在任何 run 写日志之前）。
1. **init**（`onConfig(ctx.phase === "init")` → `initRun`）：`readTimeline(log, sessionId, { registry })` 先把整条日志过一遍注册表——读不出来的事件在写任何东西之前就拒绝（fail-closed）。
2. 宿主工具 `config.tools` 逐个 `viewOfTanstackTool` 成只读视图，连同 `sockets` 交给 `await resolveSocketContributions`（P1 起 async），拿回"视图 + 脑子工具"的 `baseTools` 与脑子的规则提示片段；`systemPrompts = [...config.systemPrompts, brainPrompt?]`——宿主原有条目（可能带 `cache_control`）一个字不动，脑子片段追加成最后一条，整个 run 逐字不变。 随后 append 一条 `core.tools_bound`（P1，与 runLoop 共用 `toolsBoundDrafts`；configHash 只按脑子片段算，与 runLoop 的不可比、只在本适配器内前后自比），工具表与上一条相比有增删且 `announceToolChanges !== false` 则再 append 模型可见说明。
3. **导入客户端新输入**：日志为空则 `config.messages` 整段接管，否则只取 `trailingUserMessages(config.messages)`（末尾连续的 user），经 `importModelMessages`（传 `startIndex` = 这一截在客户端数组里的起始下标）变成草稿，再经 `dedupeImportedUserMessages` 对照日志去掉重发的用户消息（R5，跳过时 `warn` 一句）后 `append` 入日志；片段翻不动时 `warn`。init 返回 `{ tools: tanstackToolsOf(...), systemPrompts }`。 随后（`onConfig(init)` 里、`initRun` 之后）`clientSettledHandover` 把客户端历史替日志里 pending 调用带来的 `role: "tool"` 消息从引擎的 messages 里摘掉（`takeClientSettled`），原生拒绝与客户端结果经返回的 `resumeToolState`（`approvals` / `clientToolResults`）交还引擎、调用照常走工具阶段，其余不收并 `warn`（BUG-261215-1，见「维护警示」）。
4. **每轮 beforeModel**（`onConfig(phase = "beforeModel" | "structuredOutput")` → `beforeModel`）：先 `syncHostTools`——引擎给的表与上次交回的（`s.lastTools`）逐个同一性不同，就是引擎自己换过（TanStack 原生 lazy 工具被发现），新出现的宿主工具补进视图（排在宿主视图之后、脑子工具之前，同名不收），引擎撤下的发现工具 `DISCOVERY_TOOL_NAME` 跟着撤，其余只增不删（全库审查 2026-11-25 #33）；再重读日志 → `buildTurn` 里 `project()` 按 `capabilities.contextWindow` 投影（策略新造的事件先 `log.append`，保证"模型可见 ⟺ 已记录"）→ 造 `TurnContext`（含 budget：`targetTokens` / `used` / `tokensSpent` / `turns` / `toolCalls` / `wallMs` / `lastUsage`）。
5. 依次 `sock.beforeModel(tctx)`，补丁可换 `events` / `tools` / `systemPrompt`；随后 `flush` 把钩子 `emit` 的草稿落日志，并把其中 `isModelInvisibleByDefault` 判否（不是运维事件也不是 `ext.*`）的事件追加进本轮可见集——**emit 的说明当轮就能被模型看见**。
6. `s.assembler.reset()`，`toModelMessages(outgoingView(visible, omitted), { model })`（移出的媒体换占位、模型写过的笔记不贴第二遍，与 runLoop 同一入口）译出 `providerMessages`，非 exact 的落点交 `onLandings`；返回 `{ providerMessages, tools: tanstackToolsOf(s, tools), systemPrompts }`。
7. **模型输出回流**（`onChunk`，phase 为 `modelStream` / `structuredOutput`）：每个 chunk 喂 `BlockAssembler.push`，拼完整的块（`core.model_text` / `core.model_thinking` / `core.tool_call`）逐块 `append` 入日志，并计进 `turn.modelEvents` / `turn.toolCalls`。
8. **`onUsage`**：`toReinsUsage` 把 TanStack 口径（`promptTokens` 含缓存）换成 reins 口径（input 不含 cacheRead/cacheWrite），累加 `tokensSpent`、回写 budget，并 append 一条 `core.budget_usage`（带 `contextEstimate` = 本轮送出视图的估算，beforeModel 补丁与注入之后，与 runLoop 同口径，供下一轮校准；同一时刻算的 `thinkingEstimate` 与 `model` 供判断能不能往下修正，2026-12-25）。
9. **`onInterruptBoundary(afterModel)`**：`assembler.finish()` 收尾未闭合的块 → `sock.afterModel(tctx, turn.modelEvents)` → `flush`。
10. **`onInterruptBoundary(beforeTools)`** → `beforeTools`：先把本次请求带来的**原生审批答复**（init 从 `config.resume` 里 `approval_<toolCallId>` 项与 `resumeToolState.approvals` 读出）记成 `approval_decision(host, by: "tanstack")` + 本 run 一条 `run_resumed`，只记正在等审批的调用（`awaitingOf`）；答复带 `editedArgs` 且与日志入参不同时再记一条 `approval_decision(system, false, by: "reins")`，按最后一条结论拦下（全库审查 2026-11-25 #5）；只认原生卡上的调用，`run_resumed`（带 by）排在结论之前、与 runLoop 同序。真正挡住执行的是 init 算出的 `editRefused`：`onConfig(init)` 把它们并进 `resumeToolState.cancelledToolCallIds`，引擎先查取消再查审批，服务端与客户端工具都不执行（客户端工具不经 `onBeforeToolCall`，第二波返修 B1）。再 `pendingToolCalls(timeline)` 取本批待执行调用；已有拒绝决定的直接记 `block`；否则按 **runLoop 同一顺序**跑管线——逐个 `sock.beforeTool(tctx, seen, tool)`，`rewrite` 替换入参后继续问后续 Socket，任一 `block` / `defer` 即定，已批准的调用遇到 `defer` 略过。
11. 工具自带 `needsApproval` 的兜底（仅 reins 工具，宿主工具交 TanStack 原生审批）。**一个调用只出一张审批卡**（全库审查 2026-11-25 #4）：`toTanstackTool` 不再把 reins 工具的 `needsApproval` 透传给 TanStack（布尔与函数形态都只走这里的通用中断）；宿主工具自带静态 `needsApproval: true` 又被 Socket `defer` 时不另发通用中断，请求按 Socket 的策略与摘要入日志、问人交给原生那张卡。**先 `tool.validate(args)` 再判 `needsApproval` 与写摘要**（R1，与 runLoop / approval 模块同序）；校验不过就不问人，留给执行时 `toTanstackTool` 报"入参不合法"。
12. 需要审批的：`emit` 一条 `core.approval_request`（同 id 已请求过则不重复）；**宿主没把 `reinsApprovalInterrupt` 登记到 `chat({ interrupts })`（init 时经 `GenericInterruptDefinitionRegistryCapability` 查过、已 `warn` 一次）则问不了人，再 `emit` 一条 `approval_decision(approved: false, by: "reins")` 并记 `block`（R7，fail-closed）**；登记了才发 `reinsApprovalInterrupt.interrupt({ key: toolCallId, ... })`，结论缓存成 `{ kind: "await" }`；有中断则 append `core.run_paused(reason: "approval")` 并把 `{ interrupts }` 返回给 TanStack，run 就此暂停。
13. **`onBeforeToolCall`** 读缓存结论：`block → { type: "skip", result: { error } }`（block 带判定时定稿的 `Refusal`，含 Socket 的拦截、审批拒绝、有 `tool_started` 无结果的不可重放调用的"结果未知"、needsApproval 抛错；交给引擎的错误串只给 TanStack 客户端看，日志落的是 `Refusal`），`rewrite → { type: "transformArgs", args }`，其余放行；带静态 `needsApproval: true` 的宿主工具走到这里（引擎只在批准后才调本钩子）而日志里仍在等审批的，先补记批准结论——UIMessage `approval-responded` 部件那条答复通道不经 resume、init 看不到——再按新时间线重跑一遍 beforeTool 管线、只认 block（approval ttl 在这条通道上同样生效，第二波返修 S1）——重跑时 `tctx.timeline` 被换成新读的时间线并留在轮上下文里，本批后续调用的钩子读到的也是它，看得见同批已落的结果（resume 通道在边界整批先判，看不到）；放行前核对引擎执行的调用原文 `toolCall.function.arguments`（按引擎同一规则解析：空串当 "{}"、不是对象当 {}）与日志入参，不同或解析失败即 skip（纵深防御，挡客户端历史里改过的入参；拦截结果是两段——框架那段 system、客户端可能篡改的入参原文另成一段显式 untrusted，事件随之落 untrusted；所有工具同一口径、不经 schema——schema 输出可能带每次求值不同的缺省值，第三轮返修 A；editedArgs 不改原文，由 init 的"已取消"拦）；放行的不可重放工具先 append `core.tool_started`（引擎逐个 await 本钩子后立即执行该工具，所以这里就是"execute 之前"；TanStack 宿主工具的 risk / replayable 只从工具的 `metadata.reins` 读，没声明的算写工具）。
14. **`onAfterToolCall`** → `afterTool`：日志里已有结果就跳过（幂等）；`block` 的经 `refusalDraft` 落它的 `Refusal`（不经 afterTool）；可重放工具被停止掐断落停止口径的"做了一半"（`refusalDraft`，system）；否则经 `outputDraft`（`settleToolOutput` 截断片段信任）——优先取 `bridge.outputs` 里 reins 归一后的 `ToolResult`（比 TanStack JSON 化后的形态精确），其次引擎的结果、执行失败落 `Tool execution failed`（untrusted），再逐个 `sock.afterTool(tctx, call, draft)` 允许整条替换（外溢等），最后 `settle`——**先 flush 留痕（`memory_op` / `approval_decision`），再落结果**。
15. **`onToolPhaseComplete`** 补漏：TanStack 自己处理掉、没走 `onAfterToolCall` 的调用（原生审批拒绝、未知工具、入参解析失败、客户端回填、取消）补记 `core.tool_result`，**按来源选出口**：reins 判了拦下且真拦住的落它的 `Refusal`；引擎按日志里的原生拒绝结论拒的落 `Approval denied`（system，不收引擎 / 客户端给的文字）；引擎不认识的工具（isError 且 `knownTool` 为假）落 `Unknown tool: <quoteToolName>`（system）；其余（宿主与客户端工具结果、入参解析失败、宿主自己取消的、来源判不出的错误）经 `outputDraft` 落 untrusted；原生审批的请求镜像进日志（`policyId = "tanstack.needsApproval"`；已由 Socket defer 记过请求的不重记），结论没在边界记过的（取消）按结果补记（`by = "tanstack"`）；有待审批 → `run_paused(approval)`，有待客户端执行 → `run_paused(host)`。
16. **`onInterruptResolution`**：只收指向本会话**正在等审批**、且不在原生卡上（宿主工具静态 `needsApproval: true` 的调用从不发 reins 卡）的调用的答复（与 runLoop / server 同一个 core `assertDecisionsAwaitApproval`，同一调用只收一条；全库审查 2026-11-25 #35——通用中断续跑不签名，key 由客户端定），其余 `warn` 后丢弃；收下的每条记成 `core.approval_decision`（取消记 `approved: false, reason: "审批被取消"`），有结论则先落一条 `core.run_resumed`（带第一条结论的 by，与原生答复共用一条），结论带 `parentId` 指向调用，返回 `{ toolResume: "continue" }`。
17. **`onShouldContinue`**：缺省沿用 TanStack 的判断（本轮有工具调用则继续），任一 `sock.onTurnEnd` 给出决定即采纳并跳出——本 run 已写过终结事件（工具阶段因审批 / 客户端工具暂停，`s.ended`）时不问 Socket，这一轮是被挂起的（2026-11-23：此前 Socket 的暂停 / 交接会在那条 `run_paused` 后再落一条终结事件）；`continue → true`，`stop → false`，`pause → append run_paused（带 code / note，与 runLoop 调同一对 `resolveSocketPause` / `pauseDetailOf`；意见里有不合规处先同批记一条非终结 core.error）+ false`，`handoff → doHandoff（旧会话记 core.handoff，新 sessionId 下写 core `handoffOpeningDrafts` 给的"摘要 system_note + opening + triggerMessage"，与 runLoop 同一形状与发起者；开场不交给 `onEvent`，与 runLoop 不 yield 同口径）+ false`。
18. **`onAbort` / `onError`**：都先 `assembler.finish()` 保住半截输出，再分别落 `core.run_paused(host)` / `core.error(category: "tanstack-ai")`。
19. 贯穿全程的 `append()`：唯一分配 `seq` 的地方（与 runLoop 同约定），落日志后把 `tool_call` / `tool_result` 登记进当前轮的 `ctx.batch`（2026-11-02；`held` 恒空，补跑批在 `beforeTools` 首次造轮时经 core `toolBatchOf` 预置并标 `resumed`），`TurnState.batchOpen` 为真时把非模型输出事件推进 `batch.events`（2026-12-12，BUG-261212-6，与 runLoop 同语义：模型轮在 `onInterruptBoundary(afterModel)` 输出收完时开批，补跑批在 `beforeTools` 补跑分支开批；`onShouldContinue` 问完 onTurnEnd、flush 之前关批，下一次 beforeModel 开头再关一次——注入 flush 早于换 `s.turn`，不关会把本轮宿主 pin 收进上一批；只对工具活动与 Socket 留痕作保证，`approval-responded` 通道补记批准时含 `run_resumed` / `approval_decision`），`createEvent` 过注册表 → `log.append` → 回调 `onEvent` → 非正文类事件（不在 `CONTENT_TYPES` 里的）以 AG-UI `CUSTOM` chunk 推给前端（`emitCustomEvents` 缺省开）。

> 已知局限（第二波返修 S3 及第二轮返修）：① 客户端工具（`.client()` + 静态 `needsApproval`）经 UIMessage `approval-responded` 通道批准时，结论要到下一次请求带回客户端结果时由 `onToolPhaseComplete` 按 `approved: !isError` 补记，客户端执行失败会被记成拒绝（经 `resume` 答复的不受影响，续跑开头即记）。② 原生卡上的**服务端工具**调用被 Socket `rewrite` 时一律拦下（`passVerdict`，第二轮返修 N2）：原生卡展示的是模型原入参，照改写后的执行就是"批 A 执行 B"，改走 reins 卡又会再出原生卡（#4）。引擎先出卡、批准后才调 `onBeforeToolCall`，所以人仍被问一次、批了也不执行。客户端工具不在此列：它被判拦下时在 beforeTools 边界就交给引擎取消，不出卡（见 ④）。③ 执行前入参核对（`onBeforeToolCall`）只护得住服务端工具：客户端工具不经该钩子，客户端续跑时把历史里的入参改了，前端会照改后的执行，日志仍是原入参——客户端工具的执行者本来就是客户端，本库拦不住，只能如实记录（改参批准经"已取消"仍拦得住）。④ 客户端工具不经 `onBeforeToolCall`，Socket 的 block（含 approval deny、原生卡上被改写、结果未知）靠 beforeTools 边界把调用 id 加进引擎的"已取消"集合落实（第三轮返修 B）：0.53.0 的引擎整个 run 只有一个 `resumeCancelledToolCallIds`，`buildMiddlewareConfig` 每次交给 onConfig 的就是它本身（`activities/chat/index.js` 151 / 1886 行），`executeToolCalls` 先查取消再分客户端 / 审批（`tools/tool-calls.js` 427 行）、`checkForPendingToolCalls` 也把已取消的排除出客户端请求（1345 行），所以同一 run 内新产生的调用也拦得住。这依赖引擎内部的引用共享、不是公开契约（公开类型是 `ReadonlySet`）：排在前面的中间件把集合换成副本、或升级后引擎改了实现，就拦不住——此时 `onToolPhaseComplete` 见到前端真执行了的结果，照实落结果，再追加一条模型不可见的 `core.error(tanstack-ai)` 说明这次 block 没落实，绝不把真实结果改写成"已拦下"。升级 `@tanstack/ai` 先跑 R2 / R3 两条用例。

## 4 核心设计决策

- **日志是唯一真源，TanStack 的 messages 只给 UI** — 每轮 `onConfig` 用日志投影产出 `providerMessages` 覆盖掉 TanStack 手上的历史。理由（DECISIONS 2026-09-08 B10）：两份历史并存时必须有且只有一个真源，否则 compact / spill / pin 的效果会被客户端重发的全文覆盖。边界：宿主若想让客户端历史为真源，就不该用本适配器。
- **客户端历史只导入"新的那一截"** — 日志为空整段接管，否则只取末尾连续的 user 消息（`trailingUserMessages`）。理由：TanStack 客户端每次把整段历史连同新输入一起发来，历史部分日志里已经有了。边界（R5，2026-09-10）：**幂等键 = 客户端消息自带的 `id`，没有就用它在客户端完整数组里的位置，且内容逐字相同才算重发**——同一请求被网络重试时末尾用户消息只入日志一次，模型接着日志里已有的历史走（已有完整回答时会再答一次，不会把用户消息记两遍）；用户真的连说两遍同样的话位置不同、照常导入；客户端自行裁剪历史会让位置漂移，退化成不去重而绝不误删。宿主自己 `append` 的用户消息（来源不是 `tanstack-ai`）不参与去重。
- **动态审批落成通用中断** — TanStack 自带审批只认工具上静态的 `needsApproval: true`，reins 的审批按入参动态判定（Socket 返回 `defer`），只能在 `beforeTools` 边界以 `reinsApprovalInterrupt` 表达，答复在 `onInterruptResolution` 记成 `approval_decision`。理由（DECISIONS B10 第二条）：两套审批并存但日志形状同一，前端与回放不分路径。边界：宿主必须把它登记到 `chat({ interrupts })`，否则 TanStack 在边界抛 "not registered on this chat"，run 会死在一条等不到答复的 `run_paused` 上；`ReinsChatMiddleware` 的第二个类型参数让漏登记在类型层就报出来，**运行时再兜一道（R7，2026-09-10）**：init 用引擎同一判据（`ctx.getOptional(GenericInterruptDefinitionRegistryCapability)` 里按引用查 `reins.approval`，这是 `@tanstack/ai/adapter-internals` 的导出、随主包 pin 0.53.0）判定登记情况，没登记 `warn` 一次、需审批的调用降级为拒绝并留 `approval_request` + `approval_decision(false, by: "reins")`，工具绝不会在没人批的情况下执行。
- **原生 needsApproval 只镜像不接管，但批准与拒绝都入日志、改参不执行**（全库审查 2026-11-25 #4 / #5）— 宿主工具的静态审批仍走 TanStack 自己的流，适配器把请求（`onToolPhaseComplete`）与结论（`beforeTools` 边界读本次请求的答复，UIMessage 通道在 `onBeforeToolCall` 兜底）抄进日志。一个调用只一张卡：reins 工具不透传 `needsApproval`，宿主原生工具被 Socket defer 时并到原生卡上。审批人带 `editedArgs` 改参批准时不执行：时间线没有"改参批准"的落点、tool_call 是模型原话只追加不改，照改过的入参执行就是"日志写 A、实际做了 B"（宪法二）；记批准 + reins 拒绝两条结论，模型从结果里看到想要的入参、可重新发起。边界：TanStack 不告诉我们是谁批 / 拒的，`by` 只能记成 `"tanstack"`；要支持改参执行须先在 core 给 `approval_decision` 加入参落点。
- **`validate` 前移到审批判定之前（R1）** — `beforeTools` 里先校验入参再问 `needsApproval` 与生成摘要，与 runLoop、approval 模块三处同序（DECISIONS 2026-09-09 R1）。理由：审批人批的必须是将要执行的那份入参。边界：`rewrite` 仍在 `validate` 之前（钩子改的是模型给的原始入参）；校验不过不问人，直接由执行期报错拒掉。
- **判定与执行分离** — 整批调用的 `beforeTool` 结论在边界一次算完存进 `verdicts`，`onBeforeToolCall` 只查表。理由：整批先判才能在边界一次性发出审批中断。（@tanstack/ai 0.53.0 源码：`executeToolCalls` 逐个调用 `await onBeforeToolCall` 再执行，钩子可异步、执行是串行的。）边界：`defer` 会让**整轮**工具都等审批（TanStack 在边界暂停不执行任何调用），默认循环则会先执行不需审批的——已声明的差异（DECISIONS B10 第三条 ③）。
- **`deferredTools` 恒 false，宿主传 true 也压回** — TanStack 的 adapter 决定工具怎么下发，本路径没有 `defer_loading` / `tool_reference` 的落点，`beforeModel` 也不读 `BeforeModelPatch.deferredTools`；放行 true 会让 lazyTools 走原生路径——工具表不改、名单被忽略，模型看见全表却在直调时被指去 `tool_find`。原生路径 = runLoop + lowering-fetch 的 Anthropic 线（2026-09-15 审查处置）。
- **审批续跑仍过 `beforeTool` 管线** — 引擎恢复中断后重回 `beforeTools` 边界（实测，非读源码推断），所以 `approval({ ttlMs })` 的过期判定在本路径同样生效，事件序列与 runLoop 逐条一致；用例锁住。
- **有损必须声明：`TANSTACK_LOSS_MATRIX`** — `ModelMessage` 只有 user / assistant / tool 三角色，于是 `system_note` 以 `<system_note kind=…>` 标签走 user、`compaction` 走 user 文本、同一响应多段正文合成一个字符串（`merged-text`）、`isError` 只落 `ModelMessage.error` 字段、运维事件（含 `tools_bound`）与 `ext.*` 不下发。每条事件都记一条 `LandingRecord`，测试断言实际落点必在矩阵中且矩阵无死条目。
- **长相与降级层同一份 core 呈现函数（R9 起；2026-12-15 可信通道改为按片段信任）** — `toModelMessages` 对 user_message 调 core `presentUserMessage`（框外送达时刻，`messageTimes` 缺省开，2026-12-16）、tool_result 调 `presentParts`（各按自己的位置），说明内层 `presentNote` + 外框 `systemNoteFrame`（收事件，模型自己钉的带编号），compaction `presentCompaction`；`ReinsMiddlewareOptions.trustMarkers: false` 关掉全部信任框。理由：多条路径的长相必须逐字一致，共用纯函数是唯一不会漂移的办法。边界：TanStack 的 `content` 全文本时是单个字符串（段间 `"\n"`，跨档的框各自成段后拼起来），含图片时是片段数组，框落在首尾文本片段上；没有 system 角色，system 信任的说明也只能带 `<system_note kind>` 走 user。
- **框架写的结果按来源定信任，与 runLoop 同形同信任**（可信通道）— 结果入日志只有两个出口：`outputDraft`（工具输出，经 core `settleToolOutput`，与 runLoop 同一道信任边界）与 `refusalDraft`（判定时就定稿的 `Refusal`：停止、拦截、结果未知、审批拒绝、引擎不认识的工具）。不按 isError 或字符串推断信任：isError 的结果可能是客户端执行出错，当成框架的话就是把外部文字提权。审批拒绝不再叠 `Tool call blocked:` 前缀（原先两处走 block 分支），无理由 system、有理由整条 principal，reins 自己生成的拒绝（改参批准、未登记审批中断）system。
- **thinking 无同源签名不下发** — 只有 `replay.thinkingSignature` 存在且 `provider`/`model` 与本次请求一致才回放，否则记 `dropped`；空串（厂商说完了没给签名）也算没有。理由（`messages.ts` 注释）：多数厂商拒收无签名的 thinking 块，让适配器崩掉比丢一段思考更糟。
- **`lossy(user)`：用户消息与说明后移** — 落在 `tool_call` 与 `tool_result` 之间的 user 角色内容（`system_note`、`compaction` 留痕，以及用户在结果回来前插的话）在翻译时后移到同批工具结果之后，落点备注注明。理由（DECISIONS 2026-09-09 上线前审查）：日志顺序不动（宪法二：插话就是再追加一个事件），"tool_result 必须紧跟 tool_use"是厂商线协议约束，属降级层职责。边界：只后移，不合并、不丢弃。
- **宿主 systemPrompts 原样保留** — 不把宿主提示交给 `resolveSocketContributions`，只取它算出的工具表与脑子片段，脑子片段追加成最后一条且整个 run 逐字不变。理由（`initRun` 注释）：宿主条目可能带 `cache_control` 之类元数据，改动前缀会打掉缓存。边界：Socket 在 `beforeModel` 返回 `systemPrompt` 时本轮改为只发这一条。
- **思考块延后产出** — `BlockAssembler` 遇到 `REASONING_MESSAGE_END` 不结块，要等下一个非思考 chunk 或 `finish()`。理由（`assembler.ts` 注释）：签名可能在 `REASONING_ENCRYPTED_VALUE` 或 `STEP_FINISHED.signature` 里，且真实适配器（Anthropic）会把它排在 END 之后。
- **reins 工具的结果走 `bridge.outputs`** — 包装层执行完先把归一后的 `ToolResult` 按 `toolCallId` 存进桥，`afterTool` 从那里取精确的 content / isError，而不是 TanStack JSON 化之后的形态。边界：`isError` 在 TanStack 里只能以"执行抛错"表达，抛出的文本只给客户端看，日志里落的是桥里那份。
- **手写 Standard Schema，不引校验库** — `defineInterrupt` 只接受 Standard Schema，为两个小形状引 zod 不划算，于是按规范自己写 `~standard` 三件套（`reinsSchema`）。边界：`check()` 只做形状校验，够 TanStack 算定义哈希与校验客户端回填即可。
- **`@tanstack/ai` 类型只在本包出现，且 pin 精确版本 `0.53.0`** — 上游钩子契约（`onConfig` 可同时改 `providerMessages`/`systemPrompts`/`tools`）是读 dist 类型与 compose.js 源码核实的（DECISIONS 2026-09-08 S2），不随小版本漂移。
- **run 状态不进 `MetadataStore`** — 放 `WeakMap<ChatMiddlewareContext, RunState>`，持久的东西一律进 EventLog。理由（DECISIONS S2）：`MetadataStore` 是需中间件在 `setup` 里 `provide` 的命名空间 KV，无默认实现。

> 未在本包核实（TASKS 待办）：真适配器 `@tanstack/ai-anthropic` + 真模型下 `providerMessages` 的角色序列、`thinking` 签名回放、`error` 字段是否传给模型，以及 TanStack 原生审批的客户端续跑，均待 B11 dogfood。


---

## 5 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### TanStack 适配器

- **前文指纹算在 ModelMessage 上**（2026-12-23，BUG-261223-1）— `toModelMessages` 给了 `history`（系统提示与工具表）才查，中间件总会给；指纹经 `assembler.reset(historyDigest)` 记进这轮思考。适配器包（`@tanstack/ai-anthropic` 等）怎么拼请求体在这之后，升级它若改了拼法，指纹看不出来、可能 400 一次。结构化输出的收尾请求（`phase === "structuredOutput"`）由引擎与适配器另配工具表，这里看不到，所以传 `history: "unknown"`：旧思考一律不送、也不记指纹——那轮若产生思考，下一个 run 会连同它之前的一起丢。没上真接口，只有单测与按前文核对的假服务端。
- **导入客户端消息的幂等键是"客户端消息 id，没有就用它在客户端数组里的位置"，还要内容逐字相同才算重发** — 客户端自行裁剪历史让位置漂移时退化成不去重而不是误删。
- **宿主漏登记 `reinsApprovalInterrupt` 时，运行时 init 查引擎登记表，没登记则需审批的调用降级为拒绝并留 `approval_decision(by: "reins")`** — 判据是引用同一性，装了两份 `@tanstack/ai` 也会判成没登记。
- **一个调用只一张审批卡；改参批准（`editedArgs` 与日志入参不同）一律不执行** — reins 工具不透传 `needsApproval`（两张卡只答一张引擎拒续跑），宿主原生工具被 Socket defer 时并到原生卡上；答复在 Socket 管线之前从 init 读到的 `config.resume` 原件落日志（approval ttl 才看得见），UIMessage `approval-responded` 通道靠 `onBeforeToolCall` 补记、重跑管线只认 block。改参靠 init 把调用并进引擎的 `cancelledToolCallIds` 拦；`onBeforeToolCall` 的纵深核对比引擎执行的原文（`toolCall.function.arguments`），别改成比 schema 输出（缺省值如 randomUUID 每次不同会误拦）；原生卡上被 Socket rewrite 的一律拦下。来由见全景图核心设计决策「TanStack 路径的审批」，改参执行见 OPT-261125-8。
- **客户端工具不经 `onBeforeToolCall`，Socket 的 block 靠 beforeTools 边界往引擎的 `cancelledToolCallIds` 原件里加 id 落实** — 依赖 0.53.0 整个 run 只有一个 Set、每次 onConfig 交的都是它本身（公开类型是 ReadonlySet），升级 `@tanstack/ai` 先跑 R2 / R3 用例；`onToolPhaseComplete` 只对真拦住的（引擎回"已取消"、引擎按原生审批拒、服务端工具）写拦截说明，客户端真执行了的照实记结果再追加模型不可见的 `core.error`，别改回"判了 block 就写拦截说明"（违反宪法二）。
- **模型看到的历史与 TanStack 手上的 `messages` 是两份，只有日志是真源** — 宿主另装中间件再改 messages 会静默覆盖 compact / spill / pin 的效果。
- **结果入日志只有两个出口，按来源选，不按 isError 或字符串推断**（可信通道，2026-12-15）— `outputDraft`：工具输出（reins 工具的 `bridge.outputs`、宿主工具与客户端的结果、执行失败 `Tool execution failed`），经 core `settleToolOutput` 按工具资格截断片段信任（与 runLoop 同一道边界；`resultTrust` 只对成功结果，失败一律 untrusted；`fromTanstackToolResult` 重建片段，宿主 / 客户端片段上自报的 trust 进不来）。`refusalDraft`：框架写的话，信任与片段在判定时就定稿成 `Refusal`（已是落盘形状）——Socket block、审批拒绝、"结果未知"、needsApproval 抛错、可重放工具被停止掐断的 `inProgress`、引擎按原生拒绝结论拒的、引擎不认识的工具。新增结果路径先想清来源再选出口；来源判不出（如"按结果是不是错误"补记结论的那种，可能是客户端执行出错）一律走 `outputDraft`。长相表与框的规则全文在 core 盘点「信任与呈现」。
- **审批拒绝与 runLoop 同形同信任：无理由 `Approval denied`（system），有理由 `Approval denied: <理由>` 整条 principal，不叠 `Tool call blocked:` 前缀** — 两处（`reinsApprovalInterrupt` 登记与未登记）原先都走 block 分支叠前缀，已改；用例按"登记 × 有无理由"四格锁住。reins 自己生成的拒绝（改参批准、未登记审批中断）落 system；不按结论的 `by` 认——TanStack 通用中断的答复连 `by` 都是客户端自报的。原生卡拒绝时客户端可能带 payload，模型看到的仍是 reins 的 `Approval denied`（system），不收客户端给的文字。审批理由按 principal 不加框的风险（审批人不一定是会话主人）见 brain 盘点。
- **改参批准被拒按本 run 识别（`s.editRefused` 是 run 内状态，init 从本次请求的原生答复里认出）** — 本 run 内落 system（reins 生成的拒绝）；进程崩溃后续跑时 `editRefused` 为空，日志里同一条 `by: "reins"` 的拒绝结论会按审批人拒绝落 principal。两档在工具结果位置都不加框、长相相同，只差事件 trust，接受不修。理由里的入参是 `JSON.stringify` 过的字符串。
- **引擎不认识的工具（`onToolPhaseComplete` 里 isError 且 `knownTool` 为假）落 reins 的 `Unknown tool: <quoteToolName(name)>`（system），不收引擎文字** — `knownTool` 认上次交给引擎的表、宿主工具、包装过的 reins 工具与本轮工具表。排在 reins 之后的宿主中间件另加的工具 reins 不知道：它的真实错误会被吞成 Unknown tool——功能退化（模型看不到真实错误），方向是安全的（不执行的说明、不提权外部文字）。遇到这类报障先看中间件顺序。
- **客户端可能篡改的入参原文进拦截结果时另成一段显式 untrusted** — `onBeforeToolCall` 纵深核对（引擎执行的调用原文 ≠ 日志入参）的拦截结果是两段：框架那段 system，`toolCall.function.arguments` 原文一段 `trust: "untrusted"`，事件随之落 untrusted、框架那段仍显式 system。别把原文拼回框架那段（会以框架口吻出现）。
- **客户端历史里替日志中仍 pending 的调用带来的 `role: "tool"` 消息，init 一律从引擎的 messages 里摘掉，再按日志判定交还引擎**（BUG-261215-1，踩坑 67）— 引擎构造时把 UIMessage 的 tool-call 部件翻成 tool 消息（带 `output` 的是客户端结果；`approval-responded` 拒绝合成 `{"approved":false,"message":"User denied this action"}`，批准的带 `pendingExecution: true`、不算完成），见到就当调用已完成、整个工具阶段跳过，适配器的工具钩子一个都不调——日志里调用永远没结果，下一轮送给模型的是"有调用、没结果"（真厂商 400），run 也不落 `run_ended`。摘掉后调用回到 pending，引擎照常走工具阶段，与 `resume` 通道同一条路：原生卡上的调用带引擎合成的拒绝 → 正在等审批的进 `s.nativeResolutions`（beforeTools 在管线前落结论），日志里已有 tanstack 拒绝结论、结果因同批还有待审批调用没落的不重记，两种都以 `approval_<id>: false` 交给引擎；客户端工具的结果 → 引擎 `clientToolResults`，原生卡上等审批的客户端工具同时交 `approval_<id>: true`（上游 resume 通道见到 `client_tool_` 结果也当已批准；不交的话 UIMessage 部件 `{ approval, output }` 不进引擎 approvals，已执行的调用会再问一次人），收不收仍由引擎与 reins 边界判（Socket 拦下的落"已取消"）；`resume` 带来的同 id 答复与结果优先（引擎先应用 init 返回的 resumeToolState、后应用 resume）；服务端工具与等审批调用的非拒绝结果不收、`warn`——日志里没执行过的服务端调用，客户端说了不算。别改成"适配器直接补记结果"：那样绕过 beforeTools 管线（Socket block、审批 ttl）。拒绝判定只认"原生卡上正在等审批"的调用，客户端工具真返回 `{approved:false}` 的结果不会被当成拒绝。

### 刻意不对称（本包相关行）

| 对子 | 刻意差异 |
| --- | --- |
| runLoop vs TanStack 适配器遇 `defer` | runLoop 只挡需要审批的那个调用；TanStack 在 `beforeTools` 边界暂停，整轮工具全停（引擎形状决定，不绕） |
| `ctx.batch`：默认循环 vs TanStack | 默认循环逐个判、beforeTool 看得见同批前面的结果；TanStack 整批先判，同批结果不可见、`held` 恒空、补跑批没有 onTurnEnd——`haltOnFailure` 只拦得住补跑预置的失败，`stopAfter` 兑现不了"审批后收尾"；与审批同批的 handoff 照样兑现（下一轮从日志重建，用例锁住）。TanStack 内部也不齐：UIMessage `approval-responded` 通道补记批准后在执行前重跑管线，此时看得见同批已落的结果（`haltOnFailure` 会因同批失败拦下已批准的调用），resume 通道在边界整批先判、看不到。起步 input 补齐上次那批最后几个客户端结果时 runLoop 先走回填收尾轮（`resumed`、先 onTurnEnd 再问模型），TanStack 没有；补跑 / 收尾批 runLoop 计入 `ctx.budget.toolCalls`、budget 批末只查 run 级四维，TanStack 补跑批的预算到下一次模型请求后才查 |
| `ToolBatch.events` 里的运维类事件：runLoop vs TanStack | 只对工具活动（结果、审批请求、started、没执行回执）与 Socket 留痕作保证；runLoop 的批含执行后落的 `budget_usage`，TanStack 经 `approval-responded` 通道补记批准时含 `run_resumed` / `approval_decision`——别按运维类事件判断 |
| 工具入参二次编码：fetch / pi 降级层 vs TanStack 适配器 | 前者读侧多解一层并标 `meta.argumentsUnwrapped`；后者不解——它的历史按 `JSON.stringify(args)` 送回，模型看到的就是自己写的二次编码，与执行一致，没有"说法不一"，代价只是多一轮往返（要补走 `transformArgs`，OPT-261102-2） |
| 用户停止：runLoop vs TanStack 适配器 | runLoop 在所有暂停出口把 pending 收尾成"没执行"等结果；TanStack 引擎自己处理中止，适配器在它的边界上做不到对等，停止后 pending 照旧留着。可重放工具执行中被停止掐断时两边同口径落 `stopTextsOf(reason).inProgress`；被非停止中止（断线、丢租约）掐断时 runLoop 不落结果、留 pending 下次补跑，TanStack 引擎已产出错误结果，只能照旧落 `Tool execution failed` |
| 审批答复的可信度：server vs TanStack 适配器 | server 的 `decisions` 须连同验签的 `resume` 交、过 `authorizeSession`；TanStack 通用中断的续跑不签名、key 与 `by` 都是客户端自报，适配器只能按同一个 `assertDecisionsAwaitApproval` 收窄到正在等审批的调用（其余告警丢弃）——要审批人身份可信，宿主在调 `chat()` 前自己核 `resume` |
| run 内工具表：runLoop vs TanStack 适配器 | runLoop 的工具表 run 内不变；TanStack 跟着引擎原生 lazy 工具的发现补进新工具、撤下发现工具（只增不删，其余删除可能是排在后面的宿主中间件按轮过滤），不另记 tools_bound——不跟就把刚发现的工具盖掉、调用撞 Unknown tool |
| 审批结论的 `parentId`：runLoop vs TanStack 适配器 | 两边都先 `run_resumed`（带第一条结论的 by）再写结论；runLoop 的宿主结论不带 parentId（结论来自 `decisions` 入参、不查调用事件），TanStack 的结论都挂在对应 tool_call 下（它本来就要查 pending 定收不收），多一项信息、不影响判定 |
| 续跑校验：runLoop / server vs TanStack 适配器 | 前两者调同一个 `validateResume`（D4 收窄）；TanStack 路径本来就不做续跑校验，只为 `tools_bound` 算 configHash，写的 `run_paused` 也不带 `state` |
| 会话运行状态：runLoop vs TanStack 适配器 | runLoop 的 `tools_bound` 带 `marksEnd`、`run_paused` 带 `awaiting` / `stopped`；TanStack 都不带（InterruptReplaySignal 等出口不调终结钩子，承诺不了收尾），只剩 tools_bound 时判 unknown 而不是 interrupted；`note` 也只有 Socket 暂停那条带，TanStack 自己写的审批 / 客户端工具 / 中止暂停不带 |
| 图片引用：runLoop vs TanStack 适配器 | runLoop 写入前校验归属、`toRequest` 前把视野内的引用换回内联；TanStack 不校验也不换回，引用落 `[image unavailable]` 记 lossy，工具结果落日志前引用一律换成占位文本（不校验的路径绝不能写出引用，否则会被 `mediaRefsOf` 当成"本会话已引用"放行） |
| 媒体被拒后缩减：runLoop vs TanStack 适配器 | runLoop 移出一部分媒体再问并写 `core.media_omitted`；TanStack 的模型调用由引擎发起，适配器只读这份记录（`outgoingView` 后再 `toModelMessages`，估算同口径），不重试也不写——只走本路径的会话被拒后仍会卡住，宿主须在图片入库前缩小 |
| 会话内 toolCallId 去重：runLoop vs TanStack 适配器 | runLoop 落 tool_call 前把撞 id / 空 id 改写成 `reins_…`；TanStack 的 tool_call 由引擎产出、调用与结果按引擎的 id 配对，适配器不改写（改了引擎配不上） |
| 引擎不认识的工具：runLoop vs TanStack 适配器 | runLoop 查本轮工具表，名字不在表里才落 Unknown tool；TanStack 按 `knownTool`（上次交给引擎的表、宿主工具、包装的 reins 工具、本轮工具表）判，排在后面的宿主中间件另加的工具失败时也落 Unknown tool（真实错误被吞，安全方向） |
| 改参批准被拒的结果信任：本 run 内 vs 崩溃后续跑 | 本 run 内按 `editRefused` 认出是 reins 生成的拒绝，落 system；续跑时该状态已丢，同一条结论按审批人拒绝落 principal——工具结果位置两档都不加框，长相相同 |
| 批准说明：runLoop vs TanStack 适配器 | runLoop 在批准过的调用执行后落一条模型可见的批准说明（`announceApprovals`）；TanStack 不落——批准走引擎中断，`by` 恒为 `"tanstack"`，拿不到人。用这条路径的宿主被问"谁批的"仍可能答错 |
| fork：runLoop 路径 vs TanStack 适配器 | runLoop 支持；TanStack 路径运行期拒绝（判据：最后一条 tools_bound 不带 `marksEnd`）——分叉点依赖一轮输出在日志里连续，该路径不保证，toolCallId 也不改写 |

- **残余：首次导入的客户端历史消息时间失真**（2026-12-16）— 客户端带来的历史在首次导入时落盘，`at` 都是导入那一刻，用户消息的时间前缀显示为"同一分钟说的"；只影响接入前已有的对话。

### fail-open 例外（本包相关行）

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| TanStack 路径客户端工具的 Socket block，引擎取消集合被前面的中间件换成副本（或升级后不再共享引用） | 前端照常执行，结果照实入日志，追加一条模型不可见的 `core.error(tanstack-ai)` | 客户端工具的执行者是客户端，本库只能借引擎的取消集合拦；拦不住时如实记录比改写结果诚实（宪法二）。要硬拦用静态 `needsApproval` 或在前端拦 |
