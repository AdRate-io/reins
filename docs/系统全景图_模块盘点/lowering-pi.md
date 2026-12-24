# @reinsjs/lowering-pi 模块盘点

> 以 `packages/lowering-pi/src/` 代码为准；术语对照 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §11、决策出处标 `docs/archive/2026-10-30-决策日志DECISIONS-0.1至0.4.md`。2026-12-15 可信通道实施后同步（方案 `docs/implementation-plans/2026-12-15-可信通道.md`）。

## 1 架构概览

本包是 `@reinsjs/core` 的 `Lowering` 接口在 **pi-ai** 上的第一个实现，只做两件事：把投影后的事件翻成某家 API 的请求（`toRequest`），把流式响应翻回事件草稿（`stream`）。它是整个仓库里唯一允许出现"角色"概念的地方（宪法二）。

依赖只有两个：`@earendil-works/pi-ai` **pin 精确版本 `0.85.1`**（package.json 里没有 `^`，S4 决策）与 `@reinsjs/core`（workspace）。第一版只认两条线协议：`anthropic-messages` 与 `openai-responses`（`SUPPORTED_APIS`），其余在 `resolveModel` 里就抛 `LoweringError("unsupported_api")`。要加 `openai-completions` 先补"只有思考的一轮"的 dropped 落点：pi-ai 在那条线上整条跳过既无内容又无工具调用的 assistant（踩坑 51 同类约束），用例锁住它目前被拒。

翻译分两跳，这是理解本包的关键：

- 第一跳（本包 `to-request.ts`）：事件 → pi-ai `Context`，也就是 **三角色** `Message[]`（`user` / `assistant` / `toolResult`）。pi-ai 的 Message **没有 system 角色**。
- 第二跳（pi-ai 内部）：`Context` → 线协议 JSON。本包不碰这一步，只在 pi-ai 公开的 `onPayload` 钩子上改写产物（`system-note.ts`），把带内部标记的 user 消息还原成真正的 `system` / `developer` 消息并按厂商规则归位。

```
   投影后的 events[]                        ┌──────── @reinsjs/lowering-pi ────────┐
   tools / systemPrompt / ModelRef  ───────►│ toRequest()                        │
                                            │  resolveModel ─► capabilitiesOf    │
                                            │        └─► eventsToContext         │
                                            │              ├─ Message[]（三角色）│
                                            │              └─ LandingRecord[]    │
                                            │                     ▲              │
                LoweredRequest{ capabilities, landings, payload } ─┘              │
                                │                                                │
                                ▼                                                │
                              stream(req)                                        │
                                │  apiKey(provider) → 缺则 LoweringError          │
                                ▼                                                │
                        pi-ai api/<api>.stream(model, context, options)           │
                                │                                                │
                                │  onPayload(payload, model)  ◄── 线协议请求体草案 │
                                │      └─ rewritePayload：标记消息 → system/dev， │
                                │         Anthropic 还要归位 + 处置缓存断点        │
                                ▼                                                │
                        HTTP（Anthropic Messages / OpenAI Responses）             │
                                │                                                │
                        AssistantMessageEvent 流                                  │
                                ▼                                                │
                        consumeStream ──┬─► ctx.onDelta(增量，只给 UI，不进日志)   │
                                        └─► CoreEventDraft[] + LoweringOutcome    │
                                            └──────────────────────────────────────┘
```

**"pi-ai 类型不出本包"在代码里的三处落地**：① 对外的 `PiLoweredPayload` 用我们自己的结构描述请求体（`{ api, context: { systemPrompt?, messages: readonly unknown[], tools? } }`），不引用 pi-ai 的 `Context`；② 宿主要用内置表以外的模型，用我们自己的 `ModelDefinition` 描述，`definitionToModel` 再补齐 pi-ai `Model` 需要的字段；③ 主路径导出的类型里没有 pi-ai 类型，`ModelOrigin` / `ThinkingReplay` / `TextReplay` / `ToolCallReplay` 都是本包自定义。**例外（0.1 书面豁免，未收口）**：进阶导出 `draftsOf` / `consumeStream` / `eventsToContext` 等签名直接用 pi-ai 类型（如 `draftsOf(msg: AssistantMessage)`），约束边界只是"其它 `@reinsjs/*` 包不依赖 pi-ai 类型"，见 `待处理任务.md` OPT-260910-3。代价是 `stream()` 里有一次 `req.payload.context as Context` 的回收式断言 —— 放进 payload 的对象**就是** pi-ai 的 Context 本体，只是类型上被描述成了 `unknown[]`。

## 2 文件清单

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 公共出口：工厂、`PiAiLowering`、矩阵、模型解析、system_note 工具函数（`framedSystemNote` 是 core `systemNoteFrame` 的再导出）与 replay 类型 |
| `src/pi-lowering.ts` | `PiAiLowering` 类本体：实现 `capabilities` / `toRequest` / `stream`，装配 apiKey、fetch、headers、requestOptions、`contextWindow` 覆盖函数（按模型改 `capabilities().contextWindow`，优先于内置表与 ModelDefinition）与 `onPayload` 钩子；导出 `rewritePayload` 按 api 分派 |
| `src/models.ts` | `ModelRef` → pi-ai `Model`：内置只挂 `anthropic.models` / `openai.models` 两张静态表，宿主模型经 `ModelDefinition` → `definitionToModel` 补齐；不支持的 provider / api 在这里抛 `LoweringError`；`requiresAdaptiveThinking(id)` 按型号定思考写法（内部，2026-12-23） |
| `src/capabilities.ts` | 按模型 id 正则与 requestOptions 推断 `LoweringCapabilities`（`midConversationSystem` / `taskBudget` / `thinkingReplay` …），宿主声明的 `CapabilityOverrides` 覆盖推断结果 |
| `src/factories.ts` | 一行拿到"模型 + 降级层"的 `anthropic(id, opts)` / `openai(id, opts)`，返回 core 的 `BoundModel`；带 `baseUrl` 即按 `ModelDefinition` 登记走代理/网关；不带 baseUrl 也可设 contextWindow（经 `PiAiLowering` 的 `contextWindow` 函数），两种模式都在构造期校验 |
| `src/to-request.ts` | 核心翻译：`eventsToContext` 把事件流分组成三角色消息，同时逐条记 `LandingRecord`；后移队列（`deferred` / `awaiting`）在这里；L1：`tool_reference` 段展开成文本（pi-ai 请求整形改不了，无 `defer_loading` 落点）、`deferLoading` 的工具不发，能力位 `deferredTools` 恒假；视频 / 音频片段 pi-ai 无落点，一律换占位记 lossy（`MEDIA_PLACEHOLDER_NOTE`），能力位 `video` / `audio` 不设；未换回的图片引用落 `[image unavailable]`、记 lossy（2026-11-24）；白名单外的旧图片（`isSupportedImageMime` 判否）落 core `unsupportedImageText`、记 lossy（`IMAGE_UNSUPPORTED_NOTE`，2026-11-25）；可信通道（2026-12-15）：长相只调 core——user_message 按用户位置、tool_result 按工具结果位置 `presentParts`，system_note 内层 `presentNote`、外框 `systemNoteFrame`，compaction `presentCompaction`；`trustMarkers` 映射成 `{ markers }`；呈现后没有非空内容的用户消息不发、记 dropped（`EMPTY_USER_NOTE`）；只有 system 信任的说明带本请求标记 |
| `src/system-note.ts` | system_note 的第二跳：内部标记（静态 `SYSTEM_NOTE_MARK` 与每请求随机的 `newSystemNoteMark()`）与 `markSystemNote`、公开名 `framedSystemNote`（只是 core `systemNoteFrame` 的再导出，本包不另写框）、Anthropic 归位纯函数 `midSystemSlotOf` / `midSystemSlotFollowsUser`（第一跳的落点预判与第二跳的改写共用）、Anthropic 请求体改写（含缓存断点三种处置）、OpenAI Responses 改写 |
| `src/missing-thinking.ts` | `fillMissingThinking(payload)`：端口要求历史里的 assistant 都带思考块时（core `requiresThinkingInHistory`，DeepSeek 官方端口），在 `onPayload` 里给没有的补空块（BUG-261224-1） |
| `src/from-stream.ts` | 回程：`draftsOf` 把 pi-ai `AssistantMessage` 的内容块变成事件草稿（toolCall 入参交 core `unwrapToolArguments`：pi-ai 对二次编码只解一层），`consumeStream` 消费事件流、分发增量、收尾产出 `LoweringOutcome`（流在 done / error 之前结束、或 pi-ai 报的流提前结束时带 `retryable: true`） |
| `src/loss-matrix.ts` | `LOSS_MATRIX`（api → 事件 type → 可能落点）与 `declaredLandings` 查询；这是"禁止静默丢弃"的合同文本。可信通道：exact 格带 `FRAMED_BY_TRUST` 说明（各档长相不算有损）；`escapedIn(landing)` 给 user / tool_result / function_call_output / user-role / user-text 各声明一格"转义过本框闭合"（note 用 core `FRAME_ESCAPED_NOTE`，补上了旧表只在 system 格声明转义的漏报）；`NOT_SYSTEM_TRUSTED` 一格（core `NOT_SYSTEM_TRUSTED_NOTE`）；user_message 的 dropped 格与 `EMPTY_USER_NOTE`；原"untrusted 说明以 system 落地且转义"两格删掉 |
| 测试 | `loss-matrix.test.ts` 逐变体断言实际落点必在矩阵内且矩阵无死条目；`pi-lowering.test.ts` 用假 fetch 走两条协议全链、单测归位规则；`to-request.test.ts` 专测说明后移与用户消息后移；`factories.test.ts` 测两个工厂的缺省与透传；`from-stream.test.ts` 测二次编码入参多解一层；`actor-invariance.test.ts`：同一信任换了写入者请求体逐字相同，trust model 的任务进 relayed 框；`trust-channel.test.ts`（2026-12-15）：以 `onPayload` 改写之后真正发出的请求体为准，期望按长相表手写——两条协议 × 同一组事件（system 信任说明是 system 角色、模型 pin 与 untrusted 索引在 user 位置、分支回复 / 任务按片段加框）、落点记 lossy(user-role) + `NOT_SYSTEM_TRUSTED_NOTE` 且在矩阵内、同一视图两次请求逐字节相同（标记每请求随机但改写后不上线）、`trustMarkers: false`、不收中途 system 的型号、compaction 逐字节不变、全空用户消息 dropped |

## 3 核心流程

### 3.1 `toRequest`：事件 → 三角色消息 + 落点

1. `PiAiLowering.toRequest` 先 `resolveModel(input.model, extraModels)`（宿主模型优先于内置表），再 `capabilitiesFor` 取能力（`capabilitiesOf` + 宿主 `overrides`），最后把两者交给 `eventsToContext`。
2. `eventsToContext` 顺序遍历事件。连续的 model 事件（`model_thinking` / `model_text` / `tool_call`）由 `assistant()` 攒进同一个 group；遇到任何非 model 事件、或 group 的来源（`replay` 里的 provider/api/model）变了，就 `flush()` 收口成一条 `AssistantMessage`（`stopReason` 按是否含 toolCall 取 `toolUse` / `stop`，usage 填 `ZERO_USAGE` 占位）。
3. `flush()` 时把这条 assistant 里所有 toolCall 的 id 记进 `awaiting`。**只要 `awaiting` 非空，就意味着"这批工具结果还没到齐"**。
4. 期间每条事件都调 `land()` 记一条 `LandingRecord`。`landings.length` 恒等于输入事件数（矩阵测试断言了这一点）。
5. 收尾：`flush()` + `settleAwaiting()`，把 tools（`ToolSpec.inputSchema` 直接透传为 pi-ai 的 `parameters`）与 `systemPrompt` 装进 `Context`。

### 3.2 后移：`awaiting` 与 `deferred`

线协议硬规则是"同一批 `tool_result` 必须紧跟 `tool_use` 所在的 assistant，中间不能插别的消息"，否则 Anthropic（含 DeepSeek 兼容端口）直接 400。而时间线里两类东西会插进来：

1. **并行工具之间的说明**：`pin` / `memory` 留痕的 `system_note`、`compaction` 摘要。它们走 `note()`；`awaiting.size > 0` 时不进 `messages`，压进 `deferred`。
2. **用户插话**：续跑带新 input、进程死亡后用户再发消息，`core.user_message` 分支里同样判 `awaiting.size > 0`，压进 `deferred` 并**显式记 `lossy` / `landing: "user"`**（矩阵里的 `USER_DEFERRED` 条目），因为顺序真的变了。
3. 每收到一条 `tool_result` 就 `awaiting.delete(toolCallId)`；`awaiting` 清空时 `releaseDeferred()` 把攒下的消息按原顺序放出，落点备注追加 `DEFERRED_NOTE`（"已后移到同批工具结果之后…"）。
4. 兜底：新的模型输出到来时 `assistant()` 会调 `settleAwaiting()`（清 `awaiting` + 放出 `deferred`），因为视图被切在结果之前、这批结果不会再来了。函数末尾也再调一次。
5. **日志本身不动**（宪法二）：用户插话就记在它发生的位置，后移只发生在翻译产物里。

### 3.3 system_note 的两跳与 Anthropic 归位

1. 第一跳在 `eventsToContext` 的 `core.system_note` 分支：内层先经 core `presentNote`（model relayed 框、untrusted untrusted 框、system / principal 原样）；`capabilities.midConversationSystem` 为真、说明不是 `directive`（指令类一律走下一档带标签的 user，OPT-261031-1）且事件 trust 是 system（可信通道：system 角色只给框架与宿主的话） → `markSystemNote(systemNoteFrame(kind, 内层), mark)`：正文先套 `<system_note kind>` 类别标签（与 user 位置同一写法，2026-12-16 OPT-261215-7），再前缀上本请求的随机标记（`PiAiLowering.toRequest` 每个请求生成一枚 `newSystemNoteMark()`，经 `PiLoweredPayload.systemNoteMark` 带到 `stream`）、以 **user** 消息进 Context，落点记 `exact`（Anthropic 记 `system`，OpenAI 按 `model.reasoning` 记 `developer` / `system`）；否则 → core `systemNoteFrame(kind, 内层)` 用 `<system_note kind="…">` 标签包住、仍走 user，记 `lossy` / `user-role`，理由按 directive → 不支持中途 system → 信任不够（`NOT_SYSTEM_TRUSTED_NOTE`）只写一条，转义过本框闭合再接 `FRAME_ESCAPED_NOTE`。
   Anthropic 线收尾时 `fallBackMisplacedNotes` 用第二跳同一个 `midSystemSlotOf` 预判每条标记说明的落点：落点前一条不是 user 轮（上个 run 以纯文本收尾、新 run 只带说明；说明夹在两段 assistant 之间）就地换成带标签的 user、改记 `lossy` / `user-role`，与 lowering-fetch 同一取向。预判用的 body 排除 pi-ai 发出时会整条丢掉的纯空白 user（`droppedOnAnthropicWire`，复刻 pi-ai 0.85.1 `convertMessages`），否则会判出线上并不存在的前一条 user（全库审查 2026-11-25 #32 与返修 R1）。
2. 第二跳在 `PiAiLowering.stream` 装的 `onPayload` 钩子 → `rewritePayload(api, …)` 分派。
3. `rewriteOpenAIResponsesPayload`：Responses 的 `input` 项允许任意位置的 developer / system 消息，所以只做**原地替换**，无归位；角色按 `model.reasoning` 选 `developer` / `system`。没有标记消息时返回 `undefined`（= 请求体不变）。
4. `rewriteAnthropicPayload` 要满足官方摆放规则（不能是首条、必须紧跟 user 轮、后接 assistant 或收尾、连续 system 视为一组），算法是：先把标记消息全部摘出成 `pending`、其余成 `body`；`midSystemSlotOf()` 为每条算出它在 **原始 body** 里的落点（"它之后的第一条 assistant"之前；没有 assistant 就落到末尾，并跳过 pi-ai 追加的 content 为空的 effort 专用 system；落点为 0 时挪到第一条 user 之后）；同落点的按原顺序装进 `groups`；最后一次性拼出 `messages`。落点前一条不是 user 的说明不会带着标记到这里——第一跳已用同一函数预判并退回 user。**先算完再拼、不边算边 splice**，否则同一落点的多条说明会前后颠倒。
5. 缓存断点：pi-ai 把 `cache_control` 打在"最后一条 user 消息"上，而感知说明殿后时那条最后的 user 正是我们的标记消息，改写成 system 后断点会消失 → 整段历史按原价计费。`markedNote` 把断点一起摘出来，按 `midSystemCacheBreakpoint` 处置：`automatic`（缺省，丢块级断点、请求顶层补 `cache_control`，且先用 `countBlockBreakpoints` 数够 4 个就放弃以免 400）、`previous-user`（`withCacheControl` 搬到紧邻的前一条 user 消息末块）、`drop`。

### 3.4 `stream`：请求 → 事件草稿

1. `resolveModel` 拿回模型，`opts.apiKey(model.provider)` 取 key，**缺 key 直接抛 `LoweringError("missing_api_key")`**（不是返回 error 态）。
2. 组装 `StreamOptions`：`requestOptionsFor(ref)` 展开在最前（宿主可覆盖大部分），随后 apiKey、可选 fetch / headers / signal，以及 `onPayload` 钩子。
3. `streamFunctionFor(api)` 在两条 `api/<api>` 子路径导入的 `stream` 之间二选一，调用它拿到 `AsyncIterable<AssistantMessageEvent>`，`yield* consumeStream(...)`。
4. `consumeStream` 只把 `text_delta` / `thinking_delta` / `toolcall_delta` 转给 `ctx.onDelta`（给 UI，不落日志）；`done` / `error` 时才 `yield* draftsOf(msg)` 产出草稿并 `return outcomeOf(...)`。流在 done / error 之前就结束时返回一条 `stopReason: "error"` 的兜底 outcome。
5. `draftsOf` 逐内容块产草稿：`thinking` → `core.model_thinking`（replay 带 `thinkingSignature` / `redacted`）、`text` → `core.model_text`（replay 带 `textSignature`，**空文本块跳过**）、`toolCall` → `core.tool_call`（replay 带 `thoughtSignature` / `namespace`）。每条 replay 都带 `{ provider, api, model }`，这是回放时判"是不是自己产的"的依据。
6. 回程的 `thinking` 回放在去程 `to-request.ts` 的 `core.model_thinking` 分支消费：有签名且同源（provider + api + model 三者一致）→ `exact`（`thinking-block` / `reasoning-item`）；无签名 → `lossy` / `text-or-drop`；来源任一项不同 → `lossy` / `as-text`（pi-ai 降成纯文本），其中 redacted 或正文为空的 → `dropped`（pi-ai 整块丢掉）。

## 4 核心设计决策

**pi-ai 类型不出本包** — 对外用 `PiLoweredPayload` / `ModelDefinition` / 自定义 replay 类型描述一切，pi-ai 的 `Message` / `Context` / `Model` / `AssistantMessageEvent` 只在包内出现（S4，DECISIONS 2026-09-08）。为的是"降级层可换"这个卖点为真 —— 换实现只要满足 core 的 `Lowering` 接口。边界：`stream()` 内部仍要把 payload 断言回 `Context`，因为放进去的就是同一个对象；这个断言是本约束的唯一裂缝。

**只从子路径深导入** — 只用 `api/<api>`（流函数）与 `providers/<name>.models`（静态模型表），不用 `compat` 入口（上游注明将删）、不用 `providers/all`（会拉进 Bedrock 与 AWS SDK）（S4）。边界：内置模型表因此只有 anthropic 与 openai 两家，别的一律走 `ModelDefinition` 声明。

**system_note 走"标记 + onPayload 改写"两跳** — pi-ai 的 Message 没有 system 角色，又不想 fork pi-ai，所以先当 user 消息带标记进 Context，在 pi-ai 公开的钩子上改写成线协议的 system 消息（S1，DECISIONS 2026-09-08）。标记每个请求随机一枚（`newSystemNoteMark()`），用户无从预知，用户原话以任何前缀开头都不会被抬成 system（全库审查 2026-11-25 #3）；静态 `SYSTEM_NOTE_MARK` 只是独立调用进阶导出不传 `mark` 时的缺省，此时用户文本以它开头仍会被改写。边界：`LoweredRequest.payload` 里看到的仍是 user 角色，只有真发出去的请求体才是 system —— 调试时别拿 payload 当最终请求；上游若加入 system 角色，这套改写逻辑整段删掉即可。

**归位先算后拼** — `midSystemSlotOf` 对**原始 body** 算完所有落点、分组，再一次性拼出 `messages`（`system-note.ts` 注释）。因为边算边 splice 会让同一落点的多条说明前后颠倒，而同轮多条 system_note 的顺序是有意义的。边界：算法只保证 Anthropic 那四条摆放规则，不保证"说明紧挨着它描述的那条事件"；落点前一条不是 user（厂商 400）由第一跳预判退回带标签的 user 兜住，预判与改写调同一个纯函数（真源索引登记）。

**缓存断点缺省 automatic** — 说明殿后时去掉 pi-ai 打在标记消息上的块级 `cache_control`、在请求顶层补一个（Anthropic 自动缓存）；块级断点已满 4 个则放弃补，不能让请求 400（B1，DECISIONS 2026-09-08）。理由是官方规则"最后一个断点之后的内容一律不缓存"，直接丢断点会让整段历史每轮重新计费；实测 `automatic` 与不注入持平，`previous-user` 低 3~6 个点，留在 system 消息上崩到 18.6%。边界：三种处置的实测是在网关与 DeepSeek 上做的，"直连官方 API 缺省是否仍最优"仍是未实测项。

**说明与用户消息一律后移** — 落在 `tool_call` 与 `tool_result` 之间的 system_note / compaction / user_message 后移到同批结果之后（DECISIONS 2026-09-09 两条：E3 附、上线前审查）。因为"同批 tool_result 紧跟 tool_use"是厂商硬规则，DeepSeek 直接 400；而宪法二要求日志顺序不动，所以这件事只能由降级层在翻译时做。边界：说明后移只记备注仍算 `exact`，用户消息后移记 `lossy(user)` —— 前者模型看到的内容没变、只是位置，后者对话顺序真的变了。

**有损矩阵是合同，测试守着** — `LOSS_MATRIX` 声明 api × 事件 type 的所有可能落点，`toRequest` 记录的每条实际落点必须命中其中一条，且矩阵里不能有从未被命中的死条目（`loss-matrix.test.ts`）。新增事件类型或新 API 不补表，测试就红。边界：矩阵只覆盖"落到哪"，不覆盖"落得对不对"，后者靠 `pi-lowering.test.ts` 的假 fetch 请求体断言。

**运维事件一律不下发** — `approval_request` / `approval_decision` / `run_paused` / `run_resumed` / `budget_usage` / `memory_op` / `handoff` / `tools_bound` / `tool_started` / `run_ended` / `media_omitted` / `core.error` 记 `dropped/none`，`ext.*` 同样（`NOT_SENT`；`tools_bound` 2026-11-30 补进显式分支与矩阵，OPT-261125-9，与 lowering-fetch 同一句 note）。这些信息由别的事件承载（审批结果在 `tool_result.isError`、交接由新会话首条 user 承载）。边界：投影层默认已经过滤掉它们（`ext.*` 由 `visibilityFilter` 按前缀剔除，2026-11-25 起），矩阵这一层是**第二道声明**而非唯一防线；宿主要让模型看见 `ext.*`，得设 `keepExtEvents` 并在投影层翻成 core 事件。

**思考的来源判定与 pi-ai 同口径：provider + api + model 三者一致**（2026-11-24 改，原为只比 provider + api）— 落点声明的是 pi-ai 实际怎么发，而 pi-ai 回放时按 `transform-messages` 的 `isSameModel` 三者严格比，不一致就把带签名的思考降成纯文本、redacted / 空的丢掉；原来"只是 id 不同仍记 exact"（DECISIONS 2026-09-08，顾虑厂商回报的 id 带日期后缀或被网关改名）因此是没声明的有损。型号 id 取自厂商在 `message_start` 的回报（anthropic-messages 线），`spikes/pi-reported-model/` 只实测了 DeepSeek Anthropic 端口与官方 Haiku 5.5 两处，回报与请求逐字一致——这两处只在会话中途换型号时触发；请求别名而厂商回报带日期的 id、或经会改名的中转站时未测，那时每轮都会降级（落点如实记有损）。Responses 线记录请求的 id，不漂移。同一情形下 Responses 线正文的消息 id / phase（pi-ai 剥掉 textSignature）与工具调用的 namespace 也不回放，记 lossy；`fc_` 项 id 不回放只影响配对，exact 加备注。用例直接调 pi-ai 的 `transformMessages` 锁住口径，上游升级改了判据会红。边界：只改落点记录，请求体不变；fetch 版同样三者一致，但换型号是 dropped（它自己不发），两包口径一致。

**草稿只在内容块完整时产出** — 签名类回放数据（Anthropic signature、OpenAI reasoning item）在块结束时才齐，所以 `consumeStream` 到 `done` / `error` 才产草稿，增量只经 `onDelta` 给 UI（T7，`from-stream.ts` 注释）。边界：中断或出错时也把已产出的部分内容交出去 —— 日志要记录"发生过什么"，是否继续由循环决定；pi-ai 的 `deferred` 停止原因（异步批处理句柄）第一版不支持，按 `stop` 收尾。

**OpenAI 的 thinkingReplay 如实声明** — Responses 只在请求带 `reasoningEffort` / `reasoningSummary` 时才开 reasoning 并返回 `encrypted_content`，所以 `capabilitiesOf` 对这家把 `thinkingReplay` 算成 `model.reasoning && openaiReasoningRequested(requestOptions)`（T7）。静默替宿主开 reasoning 会改变成本，所以宁可报 false 让脑子模块自己选等价表达。边界：`openai()` 工厂缺省塞了 `reasoningEffort: "medium"` 来保证有东西可回放；自己 new `PiAiLowering` 而不给 requestOptions 时，这家的 thinkingReplay 就是 false。

**能力按 id 正则推断，宿主可覆盖** — `ANTHROPIC_MID_SYSTEM` / `ANTHROPIC_TASK_BUDGET` 两条前缀正则按官方支持清单（2026-11-03）覆盖 Anthropic 模型（中途 system：Fable 5.x / Mythos 5.x / Opus 5 / Opus 5.5 / Opus 4.8 / Sonnet 5.5 / Haiku 5.5；task budget 再加 Opus 4.7），与 lowering-fetch 同名正则逐字一致，由结构守门 `scripts/structure/anthropic-capability-regex.test.ts` 锁住（连同两包矩阵 `when` 与 fetch README 的型号列表，OPT-261125-3）；pi-ai 0.85.1 内置表没有 5.5 一代，宿主经 `ModelDefinition` 声明时不写 `midConversationSystem` 即按 id 推断；第三方 Anthropic 协议上游（如 DeepSeek 兼容端口，2026-09-08 实测接受中途 system）由宿主在 `ModelDefinition.midConversationSystem` 声明，缺省按不支持（B1 附、B11 附，DECISIONS）。发错了是 400，发保守只是有损，所以缺省取保守。边界：覆盖字段存在 `PiAiLowering.overrides` 这张 `provider/id` 表里，不在 pi-ai 的 `Model` 上 —— 因为那个类型放不下。

**不读环境变量** — `apiKey` 是必填的 `(provider) => string | undefined` 回调，工厂的 `apiKey` 也必填（T7 / T14，DECISIONS 2026-09-08）。这样同一份代码能跑在没有 `process.env` 的 Workers / Deno 上。边界：宿主自己决定 key 从哪来。

**长相在翻译那一刻按信任定，逻辑不在本包**（R9 起；2026-12-15 可信通道改为按片段信任）— `eventsToContext` 对 user_message 调 core `presentUserMessage`（用户位置 + 框外送达时刻，`messageTimes` 缺省开，2026-12-16；呈现后为空仍整条不发、记 dropped、不加时间）、tool_result（工具结果位置）调 core `presentParts`，system_note 内层调 `presentNote`、外框 `systemNoteFrame`，compaction 调 `presentCompaction`；事件本身不动，内容里出现本框闭合被转义时落点记 lossy 并说明（`FRAME_ESCAPED_NOTE`）。为什么：两条降级路线与 TanStack 要输出逐字一样的长相，只能共用一份纯函数（T6 把它划给降级层，实现放 core）。边界：`trustMarkers: false`（`ToContextInput` / `PiAiLoweringOptions` / `BoundModelOptions` 三层透传）关掉全部信任框，外层 `<system_note kind>` 照加；不加系统提示介绍句（可信通道实验：措辞才决定模型认不认得出框架的话），宿主要强调"数据不是指令"写进 systemPrompt。

**onPayload 改写只会把 system 信任的说明抬成 system**（可信通道）— 改写只认带本请求随机标记的消息，而标记只发给"上游收中途 system、不是 directive、事件 trust 是 system"的说明；模型写的 pin、handoff 摘要、缺省 untrusted 的记忆索引一律走带标签的 user，与 fetch 三条线同一规则。内部随机标记与缓存断点搬移照旧。


---

## 5 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### 降级层

- ⚠️ **经 `baseUrl` 接 DeepSeek 官方 Anthropic 端口时，没有思考块的 assistant 在 `onPayload` 里补空块** — 机制与判据同 lowering-fetch 盘点同名条（踩坑 75）。pi 版更容易撞：pi-ai 把别家的签名思考降成正文，来源不同时单独成一条 assistant，它也要补。`LoweredRequest.payload` 里看不到补的块，发出去的请求体才有。只调 `rewritePayload` 又没给 `baseUrl` 时不补。
- **前文指纹算在 pi-ai 的 Context 上，不在真正的请求体上**（2026-12-23，BUG-261223-1）— 落点要在 `toRequest` 就定，而请求体由 pi-ai 发出时才拼。同一版 pi-ai 下两者一一对应，所以指纹里带 `PI_AI_VERSION`：升级 pi-ai 要一起改（用例锁住），代价是在途会话丢一次旧思考。每请求随机的说明标记换成固定值再算。`thinking-history.test.ts` 覆盖。真接口（Sonnet 5.6，自定义型号）改前文的格子里只有 1 次确有旧思考被去掉，其余那几次模型没思考。
- **经 `baseUrl` 接 Claude 时思考写法按型号 id 选，名单与"会不会核对前文"那份不同、别合并**（2026-12-23，OPT-261223-2）— Opus 4.7 起与整个 5 系拒收 budget 写法（400），其中 Opus 4.7 / 4.8、Opus 5、Sonnet 5 却不核对前文。Opus 4.6 / Sonnet 4.6 两种都收，刻意留在 budget：换成 adaptive 会让宿主设的 `thinkingBudgetTokens` 静默失效（pi-ai 内置表把它们标成 adaptive，那只影响不带 `baseUrl` 的用法）。中转站改名用 `adaptiveThinking` 声明。宿主显式 `thinkingEnabled: false` 时 5.6 仍 400，不替它改。
- **`LoweredRequest.payload` 里的 system_note 是 user 角色，真发出去的才是 system** — 改写在 pi-ai 的 `onPayload` 里；照 payload 排查线上 400 会查错方向。
- **说明的内部标记每请求随机一枚（`newSystemNoteMark()`，经 `PiLoweredPayload.systemNoteMark` 带到 `stream`），用户文本伪造不了；Anthropic 中途 system 落不到 user 之后时在 `eventsToContext` 就退回带标签的 user（与 fetch 版同一取向）** — 预判与改写调同一个 `midSystemSlotOf`，预判的 body 必须与线上一致：pi-ai 会整条丢掉纯空白 user，漏排除就判出不存在的前一条 user。独立调用进阶导出不传 `mark` 时退回静态标记，仍可伪造。
- **给 `anthropic()` / `openai()` 传 `requestOptions` 是整体覆盖不是合并** — OpenAI 丢掉 `reasoningEffort` 后不开 reasoning，thinking 无签名不可回放。
- **并行工具之间不能夹说明文本，DeepSeek 400** — `awaiting` / `deferred` 那段代码是唯一防线，改 `to-request.ts` 先跑其测试（踩坑 7）。
- **两处给 `retryable: true`：pi-ai 流在 done / error 之前结束，以及 error 事件里 pi-ai 自己报的"流提前结束"三句（`PI_STREAM_CUT_SHORT`，0.85.1 原文）；其余透传的上游错误不给** — 上游错误交 core 按状态码与文案兜底（`terminated` 等照旧被认出）。core 已不再认任何"stream ended before …"措辞：⚠️ 升级 pi-ai 时复核那三句（它自己的 `utils/retry.js` 用同一组字样），改了就会静默不再重试。
- **Anthropic 块级 cache 断点满 4 个时静默放弃补顶层断点** — 为避 400；感知说明殿后的 `automatic` 断点处置只在网关与 DeepSeek 实测，直连官方未测。
- **长相只经 core 呈现函数定，本包不判 trust、不拼框** — user_message 按用户位置、tool_result 按工具结果位置调 `presentParts`，说明内层 `presentNote` + 外框 `systemNoteFrame`，compaction `presentCompaction`；长相表、带后缀的框、转义规则与 `newId` 安全契约全文在 core 盘点「信任与呈现」。公开导出的 `framedSystemNote` 只是 core `systemNoteFrame` 的再导出，别在本包另写一份（与 fetch 三条线、TanStack 逐字一致靠这一份）。排查长相看 `onPayload` 之后真发出的请求体（`trust-channel.test.ts` 以它为准）：`payload` 里 system 信任的说明仍是带标记的 user。
- **只有 system 信任的说明带本请求标记、经 `onPayload` 改写成 system / developer** — 条件是 `midConversationSystem && !directive && e.trust === "system"`；其余说明走 user 位置、`<system_note kind>` 里套按信任的内层。落 user-role 时理由只写一条，优先级 directive → 不支持中途 system → 信任不够（core `NOT_SYSTEM_TRUSTED_NOTE`，与 fetch 三条线同一句），转义过再接 `FRAME_ESCAPED_NOTE`。Anthropic 线 `fallBackMisplacedNotes` 退回 user 的只会是 system 信任的说明（内层原样）；`midSystemNotes` 存的是内层、退回时才套 `systemNoteFrame`——存成已套标签的会套两层。两种落点的正文都带 `<system_note kind>`，`onPayload` 改写只剥标记、不碰正文。凡收中途 system 的型号上，模型写的 pin、handoff 摘要、缺省 untrusted 的记忆索引因此从 system 角色挪到了 user 位置。
- **有损矩阵与信任有关的格（`loss-matrix.test.ts` 断言实际落点必在声明内、无死条目）** — 各档长相本身记 exact（`FRAMED_BY_TRUST` 说明）；relayed / untrusted 框里转义过本框闭合的，user / tool_result / function_call_output / user-role / user-text 各有一格 lossy（`escapedIn`，note 是 core `FRAME_ESCAPED_NOTE`）——旧表只在 system 格声明了转义，用户消息、工具结果、摘要里转义时其实是漏报；非 system 信任的说明一格 lossy(user-role)；呈现后没有非空内容的用户消息（untrusted 的全空文本："空文本段不产出框"之后什么都不剩）不发、记 dropped——pi-ai 本来也会整条丢掉空 user 消息，照实声明。注意本包对 principal 的空文本同样 dropped（pi-ai 丢），fetch 的 Chat 线则仍发 `""`。

### fail-open 例外（本包相关行）

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| `messageTimes: false` | 用户消息不带送达时刻（与 `trustMarkers` 无关） | 宿主自选；缺省开，经工厂、`PiAiLowering`、`eventsToContext` 三处传递 |
| `trustMarkers: false` | 不给任何片段加信任框（untrusted / relayed 框、用户位置的 `<system_note>`）；说明外层的 `<system_note kind>` 类别标签照加（system 角色与 user 位置都带），system 角色仍只给 system 信任的说明 | 宿主自担风险（例如已在别处处理注入） |

### 刻意不对称（本包相关行）

- Responses reasoning（pi 版只在请求 effort 时带 encrypted_content）、`deferredTools` 能力位（pi 版不发 `deferLoading` 的工具）：全文见 lowering-fetch 盘点「维护警示」的同名小节。
- system 信任在用户位置加 `<system_note>`、工具结果位置不加框；compaction 不经 `presentParts`（只有 untrusted 包框）：core 长相表的刻意不对称，全文见 core 盘点「信任与呈现」。
