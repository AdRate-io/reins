# @reinsjs/lowering-fetch 模块盘点

> 以 `packages/lowering-fetch/src/` 代码为准；术语对照 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §11、决策出处标 `docs/archive/2026-10-30-决策日志DECISIONS-0.1至0.4.md`（2026-09-14「lowering-fetch 立项」「F1 定形」，2026-09-15「F2 定形」「F3 定形」）；2026-12-15 可信通道实施后同步（方案 `docs/implementation-plans/2026-12-15-可信通道.md`）。

## 1 架构概览

本包是 `@reinsjs/core` 的 `Lowering` 接口的**第二份实现**，只用 `fetch` 与自写的 SSE 解析，`dependencies` 只有 core、零 `node:*`。与 `@reinsjs/lowering-pi` 并存、不替换：宿主 import 谁用谁，总包不带降级层；**新宿主推荐本包**，五个 examples 与 eval 门禁 0.2 起全部用它（DECISIONS 2026-09-15「F4 收口」），选择指南在两份 README。

**L1（2026-09-15）**：Anthropic 线加原生延迟加载——`ToolSpec.deferLoading` → `defer_loading: true`、system 信任结果里的 `tool_reference` 段 → `tool_reference` 块（厂商就地展开、工具表整段不变）；能力位 `deferredTools` 对 `provider: "anthropic"` 缺省真（2026-11-30 起 DeepSeek 官方兼容端口同样缺省真，按地址认）、其余第三方由 `anthropic.deferredTools` 声明；Chat / Responses 线把引用段展开成文本、不发 deferLoading 的工具。厂商规矩与数字见 `spikes/l1-deferred-tools/`。

**状态（F4 收口，2026-09-15）**：F1～F3 三条线各臂真模型全通；`pnpm check:dist` 登记全部工厂导出；`spikes/edge-runtime-check` 的 `/fetch-*` 五条探测在 workerd 三档 × 五格 15/15——最严档（2023 compat date，`process` / `Buffer` 不存在、`node:*` import 失败）上三条线各打一次真模型（DeepSeek 直连 / CF 网关 Haiku 4.5 / CF 网关 gpt-5-mini），判据是产出内容。dist 约 90 KB ESM。changeset（minor）已备，随下次 `changeset version` 发布。

三条线协议按 F1 → F2 → F3 顺序实施，**OpenAI Chat Completions**、**Anthropic Messages**、**OpenAI Responses** 均已实现（`SUPPORTED_APIS`）；宿主声明了别的协议名在 `resolveModel` 就抛 `unsupported_api`。

翻译分两层，这是理解本包的关键：

- **共用层**（`ir.ts`）：事件 → 中间表示 IR。只做协议无关的三件事——连续 model 事件合成一轮 assistant、"同批 tool_result 必须紧跟 tool_use"的后移、按信任呈现（只调 core `presentParts` / `presentNote` / `presentCompaction`，本包不判 trust；用户消息、说明内层、摘要在这里呈现，tool_result 保留原始片段交 encoder 按最终落点呈现）。IR 的顺序就是线上顺序。
- **协议层**（`chat/`、`anthropic/`、`responses/`）：IR → 请求体 + 每条事件的落点；SSE → 事件草稿 + `LoweringOutcome`。三个目录互不依赖；共用层自 F1 起只在可信通道（2026-12-15）改过呈现那一步。

与 pi 版最大的差别：**没有第二跳改写**。`LoweredRequest.payload.body` 就是要 POST 的 JSON（鉴权头与 URL 在 `stream` 时才拼，不进 payload，日志不落凭证）。Anthropic 的中途 system 归位、缓存断点这些 pi 版只能在 `onPayload` 外挂补的事，这里直接在 encoder 里做。

```
   投影后的 events[] / tools / systemPrompt / ModelRef
                     │
                     ▼
   FetchLowering.toRequest ── resolveModel（宿主 models 优先于内置最小表）── capabilitiesOf
                     │
                     ├─► eventsToIr（ir.ts）：分组 / 后移 / 按信任呈现 ──► IrItem[]
                     │
                     ├─► openai-chat        → encodeChatRequest（chat/to-request.ts）
                     ├─► anthropic-messages → encodeAnthropicRequest（anthropic/to-request.ts）
                     └─► openai-responses   → encodeResponsesRequest（responses/to-request.ts）
                                                 → { body, landings }，landings 按输入事件顺序排回（orderLandings）
                     │
   LoweredRequest{ capabilities, landings, payload: { api, body } }
                     │
                     ▼
   FetchLowering.stream ── headersFor（bearer / x-api-key / none；Anthropic 加 anthropic-version、按需 anthropic-beta）
                        ── requestSignals（宿主 signal + 响应头 / 流空档时限，touch 续命、dispose 清计时器）
                     │
                     ▼
   postJson（http.ts）── 非 2xx → HttpError("<status> <body>")；2xx 标成 JSON 且正文不像 SSE 也抛
                     │
                     ▼
   touchChunks（每块字节续命）→ parseSse（sse.ts）→ touchEach（收尾 dispose）──► consumeChatStream / consumeAnthropicStream / consumeResponsesStream
                              ├─► ctx.onDelta（增量，只给 UI）
                              └─► 收尾产出 CoreEventDraft[] + LoweringOutcome（用量 → core 形状、costOf 算钱）
```

## 2 文件清单

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 公共出口：工厂、`FetchLowering`、`LOSS_MATRIX`（三张表）/ `declaredLandings`、模型表、IR、SSE、HTTP、用量、三条线的 encoder / consumer 与请求体类型 |
| `src/lowering.ts` | `FetchLowering` 类：`capabilities` / `toRequest` / `stream`；按 `model.api` 分派到三个协议层；鉴权头（Chat / Responses bearer、Anthropic x-api-key）、`anthropic-version` / `anthropic-beta` 与超时信号在这里装配；`ANTHROPIC_VERSION`；会话标识：`toRequest` 写 `payload.sessionKey`、`stream` 放进头，构造时校验 `sessionAffinityHeader` |
| `src/models.ts` | `FetchModel` 描述（协议、baseUrl、窗口、能力位、价目、`auth`、`chat` / `anthropic` / `responses` 方言）、`AnthropicDialect`（`betas` / `cacheBreakpoints` / `cacheTtl` / `midSystemCacheBreakpoint` / `deferredTools` / `bindsThinkingToHistory` / `acceptsUnsignedThinking`）、`ResponsesDialect`（`systemRole` / `encryptedReasoning`）、内置最小表 `BUILTIN_MODELS`（Anthropic 九款：Fable 5.2 / Opus 5.5 / Sonnet 5.5 / Haiku 5.5 当前一代 + Fable 5.1 / Opus 5 / Opus 4.8 / Sonnet 5 / Haiku 4.5，另有别名；OpenAI Responses 十三款、DeepSeek 两款 + 别名（Chat 与官方 Anthropic 端口各一份，H1 2026-11-30；Anthropic 端口条目由 `deepseekAnthropicOf(chat 条目, { images })` 从 Chat 那份派生窗口 / 输出上限 / 价目，去掉 `chat` 方言、`midConversationSystem: true`）、OpenAI Chat 四款；同 id 两协议各一份，OpenAI 的 Responses 条目、DeepSeek 的 Chat 条目在前）、`DEEPSEEK_ANTHROPIC_BASE`（包内用，不进公开导出）、`findBuiltin(provider, id, api?)` / `resolveModel` / `endpointOf` |
| `src/session-affinity.test.ts` | 会话标识头：三条线带且请求体不变、别家与形近域名不带、声明与关闭、同名头不分大小写、含中文的 id、头名校验（2026-12-25） |
| `src/capabilities.ts` | `FetchModel` → `LoweringCapabilities`：Chat 线 `midConversationSystem` 缺省 true、`thinkingReplay` 只在 DeepSeek 方言下为真；Anthropic 线 `midConversationSystem` 按官方支持清单（2026-11-03）的型号正则（Fable 5.x / Mythos 5.x / Opus 5.x / Opus 4.8 / Sonnet 5.5 / Haiku 5.5；Sonnet 5 不在内；与 lowering-pi 同名正则由结构守门锁同口径）或条目声明（DeepSeek 官方端口条目写 true）、`thinkingReplay = reasoning`、`taskBudget` 同一组再加 Opus 4.7、`deferredTools` 缺省对 `provider === "anthropic"` 与地址为 `api.deepseek.com` 的 `provider === "deepseek"` 为真（`nativeDeferredByDefault`；其余两线恒假）；Responses 线 `midConversationSystem` 缺省 true、`thinkingReplay = reasoning && encryptedReasoning !== false` |
| `src/factories.ts` | `deepseek()` / `deepseekAnthropic()` / `openaiChat()` / `chatCompletions()` / `anthropic()` / `anthropicMessages()` / `openai()` / `openaiResponses()` → `BoundModel`；`deepseekAnthropic()` 固定 provider `"deepseek"` 与官方端口、传 `baseUrl` 抛 RangeError，表外型号按推理 / 收图 / 中途 system 起；`definitionOf(provider, id, api, opts)` 按协议精确取内置定义打底、选项覆盖（方言对象按键合并），表外模型从保守缺省起（`openai()` 对表外新型号按推理 / 收图起）；`ModelOptions` / `ProviderModelOptions`（旧名 `ChatModelOptions` / `ChatCompletionsOptions` 保留为别名） |
| `src/ir.ts` | 共用遍历器 `eventsToIr`：assistant 分组、`awaiting` / `deferred` 后移、按信任呈现（user_message 调 core `presentUserMessage`——`presentParts(…, "user")` 再在框外加送达时刻，`messageTimes` 缺省开，2026-12-16；system_note 调 `presentNote` 只出内层并带 `systemTrusted`（事件 trust 是 system）；compaction 调 `presentCompaction`；tool_result **保留原始片段**（含片段 trust）与 `markers`，不提前呈现）、来源判定 `foreignOrigin`；`orderLandings` 把落点排回输入顺序；`DEFERRED_NOTE` / `NOT_SENT_NOTE`（转义说明改用 core `FRAME_ESCAPED_NOTE`，本包不再有 `ESCAPED_NOTE`） |
| `src/media.ts` | 媒体（image / video / audio）三线共用：`acceptsMedia`（能力位判定，视频音频缺省不收）、`mediaOmitted`（占位文案，图片文案与旧版逐字节一致）、`omittedNote` / `mediaNouns`（落点 note）、`RELAY_DIALECT_NOTE`（视频音频走图片槽是中转站方言）；注释写明绝不用 `input_audio`；`IMAGE_UNAVAILABLE` / `IMAGE_UNAVAILABLE_NOTE`：未换回的图片引用（blob 不在了）在模型收图时落的占位与落点 note（2026-11-24）；`unsupportedImagePlaceholder` / `IMAGE_UNSUPPORTED_NOTE`：白名单外的旧图片（调 core `isSupportedImageMime`）落 core `unsupportedImageText`、记 lossy，Chat 线工具结果里的不上浮（2026-11-25） |
| `src/media-refs.test.ts` | 图片引用：真 runLoop × 三条线 × 能力位开关，引用与内联发出的请求体逐字节相等；未换回的引用落占位、记 lossy，不收图时仍是"不收图"那句 |
| `src/unsupported-image.test.ts` | 白名单外的旧图片 × 三条线：user_message 与 tool_result 里的落 core `unsupportedImageText`、记 lossy、带 `IMAGE_UNSUPPORTED_NOTE`，合规图片照发，Chat 工具结果不上浮；不收图时仍是"不收图"那句（2026-11-25 全库审查追加项） |
| `src/notes.ts` | 三条线共用的说明规则：`noteTakesSystemRole(item, capabilities)`（上游收中途 system、不是 directive、事件 trust 是 system 才走 system / developer 角色）、`userRoleNoteOf(item, capabilities, unsupported)`（改走 user 位置时落点说明只写一条，按 directive → 上游不收中途 system → 信任不够的优先级）、`DIRECTIVE_NOTE`、`framedSummary`（摘要的 `[Summary of earlier conversation]` 前缀）。`<system_note kind>` 外框只用 core `systemNoteFrame`，本包不另写 |
| `src/retryable.ts` | 三线共用的失败可否重试判定（2026-12-15）：`anthropicErrorRetryable(type)` / `openaiErrorRetryable(code)`（按协议错误类型查暂时 / 永久两张表，表外 undefined）、`withRetryable`（undefined 不写字段）、`failedOutcome`（读流抛错的收尾：改写结局并重定 `retryable`） |
| `src/rejection.ts` | 三线共用的媒体拒收识别（2026-12-23）：`mediaRejectionOf(status, text)` → `media_limit` / `request_too_large` / `media_invalid` / undefined；`rejectedMediaIn(api, body, text)` 沿厂商报的路径从请求体取出坏图的 base64，走不到就不给（`FetchLowering.stream` 里调，抛错与流内错误两个出口共用）；`withRejection(out)` 给流内错误帧的 outcome 设上。`HttpError` 构造时自己调，三个抛出点不会漏 |
| `src/rejection.test.ts` | 真实错误体（取自 `spikes/media-rejection`，坏图那份直接读 JSON）逐格识别与定位、无关 400 的反例、三条线的流内错误帧与 HTTP 错误、真 runLoop 端到端、占位在不可信框外 |
| `src/http.ts` | `postJson`（非 2xx 抛 `HttpError`，格式与两家 SDK 同款让 core 的瞬断判据直接可用；2xx 但 content-type 是 JSON 时偷看正文开头，像 SSE 就接回流交还、否则读完抛 `HttpError(200)`）、`requestSignals`（宿主 signal 与本地空档计时器合成：管到响应头与流里两帧之间的空档、不限总时长，`touch()` 续命、`dispose()` 清计时器，`timedOut()` 区分谁中止的）、`touchChunks`（每块字节 touch 一次，SSE 注释保活也续命）、`touchEach`（生成器 finally 里 dispose） |
| `src/sse.ts` | `parseSse`：WHATWG SSE 字段子集，兼容 CRLF / 裸 CR / 块切半行 / 末尾无空行 |
| `src/usage.ts` | `ModelCost`（美元 / 百万 token；可选 `cacheWrite1h`，缺省输入价 × 2）、`CacheWriteSplit`（缓存写里 1 小时那部分的 token 数）、`cacheWrite1hPrice`、`costOf(usage, cost, split?)`（1h 部分按 1h 价、其余按 `cacheWrite`） |
| `src/tool-call-id.ts` | 别的降级层写下的工具调用 id 发出前按线规整（纯函数，call 与 result 两处调同一个）：`anthropicToolCallId`（厂商字符集、截 64 位，与 pi-ai 同规则）、`splitResponsesToolCallId`（pi 复合 id `call_x|fc_y` 拆回 call_id 与 fc_ 项 id）、`chatToolCallId`（含 `|` 或超 40 位时与 pi-ai 同规则：换字符、拼接、仍超长取前缀 + 8 位 `shortHash`）；映射有损可能撞号，落点仍记 exact |
| `src/chat/to-request.ts` | `encodeChatRequest`：IR → Chat 四角色消息 + tools + `stream_options`；每条事件记落点；`reasoning_content` 方言的写侧；宿主 `requestOptions.tools` 剥掉；`tool_calls[].id` / `tool_call_id` 过 `chatToolCallId`；可信通道：用户消息全是文本时经 core `textOfParts` 拼成一个字符串、呈现后为空（非 principal 的空文本）不发记 dropped（`EMPTY_USER_NOTE`）；tool 消息正文在工具结果位置调 `presentParts`，上浮附件 `liftedAttachment` 的媒体段另按用户位置呈现（说明行在框外） |
| `src/chat/from-stream.ts` | `consumeChatStream`：chunk 拼块（`tool_calls` 缺 index 时按 id 分槽，不带新 id 的增量续到当前槽）、入参交 core `decodeToolArgumentsText`（二次编码多解一层，没解成对象存原文）、流内 `error` 帧收尾记 `"<code>: <message>"`、`finish_reason` → `stopReason`（先判错误 / 没收尾 / 截断过滤，最后才判 toolUse）、`usageOf` 换算、中断 / 超时 / 网络错的收尾 |
| `src/chat/loss-matrix.ts` | `CHAT_LOSS_MATRIX` 与两线共用的 `NOT_SENT`（可信通道：user_message 多一格 dropped——呈现后为空；system_note 同另两线） |
| `src/anthropic/to-request.ts` | `encodeAnthropicRequest`：IR → `{ system[], messages[], tools[], max_tokens, stream }`；中途 system 归位（攒到下一条 assistant 之前 / 收尾，否则退 user 文本）；连续 user 侧内容并进同一条 user；thinking 签名回放 / 空签名按声明带回 / redacted / dropped；tool_use 非对象入参包 `{ value }`；`placeCacheBreakpoints` 打三处断点（tools 那处落在最后一个非延迟工具上）+ 说明殿后处置 + 余位时第 4 个打在上一请求的断点位置 + 封顶 4；宿主 `requestOptions.system/tools` 剥掉；`MAX_ANTHROPIC_BREAKPOINTS` / `countBlockBreakpoints` / `uniformCacheTtl`（真发出的断点是否同一 ttl，供无分档时定 1h 价）；tool_use / tool_result id 过 `anthropicToolCallId`；**L1**：`encodeTools`（deferLoading → `defer_loading`，全表延迟时不延迟；无能力位则不发），tool_result 分支——system 信任 + 引用全在表里 → `tool_reference` 块、文本段攒进 `asides` 在 `closeUser` 时插到这批 tool_result 之后（lossy `tool-reference`），否则 `blocksOf` 把引用展开成文本（未绑定 lossy / 非 system 信任 exact 带备注）；可信通道：原生落点时挪到 user 旁注的文本段按用户位置调 `presentParts`（因而进 `<system_note>`），其余 tool_result 按工具结果位置呈现；原生落点闸只看事件 trust |
| `src/anthropic/from-stream.ts` | `consumeAnthropicStream`：按 `data.type` 分派 message_start / content_block_start / delta（text / thinking / signature / input_json）/ message_delta / message_stop / error；收尾按 index 出草稿（tool_use 入参：有 delta 文本过 `decodeToolArgumentsText`，只有 start 的 input 时字符串过 `unwrapToolArguments`、对象原样；空正文带签名的 thinking 也出；收到 `content_block_stop` 而签名是空的记 `thinkingSignature: ""`，没收尾的不记；`redacted_thinking` 出 pi 同款草稿）；`stop_reason` 映射（先判 error / 截断 / 拒答 / 没收尾，最后才判 toolUse；refusal → error 带 stop_details）；`usageOf`（input 即未命中、cache_read / creation → cacheRead / cacheWrite）；`costUsd` 的 1h 缓存写取 `usage.cache_creation` 分档，没有分档且断点全是 1h 才整体按 1h |
| `src/anthropic/loss-matrix.ts` | `ANTHROPIC_LOSS_MATRIX`：Anthropic 线的有损合同，与 pi 版同名表逐格对照；空签名带回与带签名回放同落点，靠 `UNSIGNED_THINKING_REPLAYED_NOTE` 分开认；L1 多两格 `tool-reference`（exact 纯引用 / lossy 引用 + 文本，旁注按 user 位置进 `<system_note>`）；system_note 的 exact system 只给 system 信任且非 directive 的，另有 `NOT_SYSTEM_TRUSTED_NOTE` 那格 lossy user-role（原"untrusted 说明以 system 落地且转义"一格随之删掉） |
| `src/responses/to-request.ts` | `encodeResponsesRequest`：IR → `{ input[], tools?, stream, store: false, include? }`；系统提示与说明是任意位置的 developer / system 消息；assistant 一轮拆成多个项（`type:message` 带 id / phase、整个 reasoning 项原样、`function_call` 带 call_id 与可选 fc_ 项 id；pi 复合 id 经 `splitResponsesToolCallId` 拆开）；`function_call_output` 三形态（字符串 / `[tool error]` 前缀 / 带图片的内容块数组；文本集中在图片前，原来排在图片后的文字——含信任框的闭合标签——被挪到前面时记 lossy，`TEXT_BEFORE_IMAGES_NOTE`）；宿主 `input` / `tools` / `previous_response_id` 剥掉；`reasoningItemOf` 判可回放 |
| `src/responses/from-stream.ts` | `consumeResponsesStream`：按 `type` 分派 `response.output_item.added/done`、`reasoning_summary_part.added` / `reasoning_summary_text.delta` / `reasoning_text.delta`、`output_text.delta` / `refusal.delta`、`function_call_arguments.delta/done`、`response.completed/incomplete/failed`、`error`（详情平铺或嵌在 `error` 里都认）；按 output_index 存槽、项收尾以厂商最终形状为准（function_call 入参过 `decodeToolArgumentsText`）、`completed.output` 回填加密项；`usageOf`（input 减 cached 与 cache_write） |
| `src/responses/loss-matrix.ts` | `RESPONSES_LOSS_MATRIX`：Responses 线的有损合同，与 pi 版同名表逐格对照（system_note 同 Anthropic：exact developer / system 只给 system 信任的说明，另有 `NOT_SYSTEM_TRUSTED_NOTE` 一格） |
| `src/trust-channel.test.ts` | 可信通道跨线用例（2026-12-15）：同一组事件（分支回复三段、分支任务两段、模型 pin、untrusted 索引、循环停止结果、两种 compaction）三条线文本长相与按长相表手推的期望逐字一致、摊平后三线相同；Chat 跨档多段拼一个字符串；Anthropic 停止结果正文不加框、分支回复按档拆块；trust model 的 compaction 逐字节不变；缓存前缀稳定（同一视图两次、fork 后、新增一轮后）；说明角色只给 system 信任（model 信任落 user + `NOT_SYSTEM_TRUSTED_NOTE`）；`trustMarkers: false`；Chat 上浮附件按用户位置进同一后缀的框；Responses 图文重排记 lossy |
| `src/actor-invariance.test.ts` | 三条线：同为 principal 时 actor user 与 actor host 的请求体逐字相同（长相只由信任决定）；trust model 的任务进带来源的 relayed 框；`payload.meta` 不进模型上下文 |
| `src/anthropic/thinking-history.test.ts` | 经真实 toRequest → stream 记指纹后逐种改前文：换系统提示、增改工具、折掉开头都不送且记 dropped、之后的新思考照常；换工具顺序、未引用的延迟工具不算；旧日志、旧型号、宿主声明 |
| 测试（2026-11-25 时 16 个 `*.test.ts`、707 例；含上面单列的几份） | `sse` / `http` / `ir` / `chat/*`（四个目标 × 28 变体 + 死条目；只有图片的上浮快照取自改动前实现；读写往返七种入参原文：写侧送回的与工具拿到的同一份）/ `anthropic/to-request`（S1 五种摆放、断点三档、签名四种来源）/ `anthropic/from-stream` / `anthropic/loss-matrix`（三个目标 × 30 变体 + 死条目）/ `responses/to-request`（骨架、角色、requestOptions 剥盖、reasoning 五种来源、正文 id 四种来源、两个 id、输出三形态、说明任意位置、后移）/ `responses/from-stream` / `responses/loss-matrix`（三个目标 × 34 变体 + 死条目 + 与 pi 版对照）/ `factories` / `lowering`（假 fetch 全链、三条线各一条真跑 core `runLoop` 的多轮集成） |

## 3 核心流程

### 3.1 `eventsToIr`：分组与后移

1. 顺序遍历事件。连续的 model 事件（`model_thinking` / `model_text` / `tool_call`）攒进同一个 group；遇到 user / tool_result / system_note / compaction 或来源（replay 的 provider / api / model）变了就 `flush()` 成一条 `assistant` item，并把其中 tool_call 的 id 记进 `awaiting`。运维事件（`dropped`）**不打断分组**。
2. `awaiting` 非空时到来的 user / system_note / compaction 进 `deferred`，item 标 `deferred: true`；每条 tool_result 从 `awaiting` 删一个，清空即按原顺序放出。新的模型输出到来与收尾也放出。
3. 按信任呈现只调 core（与 pi 版、TanStack 适配器同一份）：user_message 在这里按用户位置 `presentParts`（三条线上用户消息都在用户位置）；system_note 用 `presentNote` 出内层（model 进 relayed 框、untrusted 进 untrusted 框、system / principal 原样）并带 `systemTrusted`，外层 `<system_note kind>` 与角色由 encoder 定；compaction 用 `presentCompaction`；tool_result **不在这里呈现**——Anthropic 原生引用的旁注、Chat 上浮的附件会挪到用户位置，只有 encoder 知道最终落点（呈现两次会重复包框）。转义过本框闭合的标 `escaped`。
4. IR 只提供事实（deferred / escaped / `systemTrusted` / 来源；tool_result 带原始片段与 `markers`），exact 还是 lossy 由协议层判。

### 3.2 `encodeChatRequest`：IR → Chat 请求体

- `systemPrompt` → 首条 `system`。`system_note` → `noteTakesSystemRole` 为真（上游收中途 system、不是 directive、system 信任）走中途 `system`（exact，正文也是 `systemNoteFrame(事件, 内层)`，2026-12-16），否则 `systemNoteFrame(事件, 内层)` 走 user（lossy user-role）。三条线同一规则：`directive: true` 的说明（IR 带 `directive`）不看 `midConversationSystem`，一律走框住的 user，落点 note 为 `DIRECTIVE_NOTE`（OPT-261031-1）；非 system 信任的说明（模型写的 pin、handoff 摘要、缺省 untrusted 的记忆索引）即使上游收中途 system 也走 user，note 为 core `NOT_SYSTEM_TRUSTED_NOTE`。`compaction` → `[Summary of earlier conversation]` user 文本（lossy user-text）。
- user：全是文本时经 `textOfParts` 拼成一个字符串（跨信任档呈现后常是多段，多段发数组会撞兼容性差的网关），否则 content parts；呈现后没有内容（非 principal 的空文本）不发、记 dropped；模型收的图片 / 视频 / 音频都走 `image_url` 的 `data:` URL（视频音频是中转站方言，落点 exact 并带 `RELAY_DIALECT_NOTE`），不收的换占位文本并记 lossy。
- assistant：正文多段合并成一个字符串（lossy merged-text）；`tool_calls[].function.arguments` 是 JSON 字符串；**方言开着时 `reasoning_content` 字段必在**。空正文段 dropped、不算 content；既无正文也无工具调用（停止或断流停在思考阶段的一轮）→ 整条不发、思考记 dropped，也不触发上浮附件放出——assistant 须有 `content` 或 `tool_calls`，DeepSeek / OpenAI 都 400，照发则会话此后每个请求都失败（AdRate 建议 13，与 Anthropic 线"全部块都发不出就整条不发"同一取向）。截断的入参原文照常送回，两家实测接受。
- tool：只收文本（正文先在工具结果位置 `presentParts`，段间 `"\n"`）；`isError` 以 `[tool error]\n` 前缀表达（lossy）。媒体两种处置：模型收该类型且 `chat.liftToolImages` 未关（缺省）→ 原位留 `[<类型> n attached in the next user message]`（一条结果内各类型连续编号），本体攒进 `lifted`，遇到第一个会下发的非 tool_result 条目（`dropped` 不算——它们原位夹在同批结果之间）或收尾时放成一条 user 消息（每条结果一行说明——只有图片写 "N image(s)"，混有视频音频写 "N attachment(s)"——+ 逐件 `<类型> n:`；只有图片时输出与 2026-11-05 前逐字节一致，快照用例锁住；媒体段按来源 tool_result 在**用户位置**调 `presentParts`——后缀与有效信任随来源事件，untrusted / model 进对应的框、system 进 `<system_note>`，说明行在框外），落点 lossy `tool+lifted-images`；否则换占位（lossy tool-text-only）：模型收但关了上浮写 tool 专用占位，模型不收的视频音频写 `mediaOmitted`，note 按原因分开写。IR 已把后移的用户消息排在整批结果之后，所以附件天然在它们之前。
- 请求体：宿主 `requestOptions` 先铺（`tools` 剥掉），`model` / `messages` / `tools` / `stream` / `stream_options` 后盖。

### 3.3 `encodeAnthropicRequest`：IR → Anthropic 请求体（F2）

1. **user 侧合并**（模型收的图片 / 视频 / 音频一律 `image` 块、`media_type` 原样，断点照常打在末块上）：user / tool_result / compaction / 不走 system 角色的说明（`noteTakesSystemRole` 为假：不支持中途 system、directive、非 system 信任），都追加到"正在攒的 user 消息"（`userRun`）；遇到 assistant 或放出说明时收口成一条 `{ role: "user", content: [...] }`。这样同批 tool_result 与被 IR 后移的用户消息天然并在同一条 user 里（F0 A5b 实测可达）。空文本段跳过；整条没有任何块就不发并记 dropped。
2. **说明归位**：支持中途 system 时，`system_note` 进 `pendingNotes`，等到下一条 assistant 之前（或收尾）才放出。放出时看 `messages` 末条：是 user / system → 逐条 `{ role: "system", content: [text] }`，exact（只有 system 信任的说明进 `pendingNotes`，内层不加框，不会有转义；被 IR 后移或位置晚了一条 user 的加备注）；是 assistant 或什么都没有 → 全部框成一条 user 文本，lossy(user-role) 并写明原因。有说明在等而又来了 user 侧内容 → 标 `moved`。
3. **assistant**：先算内容块，全部块都发不出（如只有无签名 thinking）就整条不发、也不切开 user 侧合并；否则先放出说明再 push。块：text 原样（空段 dropped）；thinking 看 `replay.thinkingSignature`——别家 dropped、无签名 dropped（是空串、型号声明了 `acceptsUnsignedThinking`、这一轮还有正文或调用的除外，带 `signature: ""` 原样发）、`redacted` → `redacted_thinking(data)`、否则 `thinking(thinking, signature)`（同家不同型号加备注）；tool_call → `tool_use`，非对象入参包 `{ value }`（lossy wrapped-args）。
4. **请求体**：宿主 `requestOptions` 先铺（`system` / `tools` 剥掉），`model` / `max_tokens`（宿主没给取 `maxOutputTokens`）/ `messages` / `stream: true` 后盖；`systemPrompt` → `system: [{ type: "text", text }]`；`tools[].input_schema` 直接透传 JSON Schema。
5. **缓存断点**（`anthropic.cacheBreakpoints !== false`）：`{ type: "ephemeral" }`（`cacheTtl: "1h"` 时带 ttl）打在 system 末块、tools 末项、最后一条 user 的末块；末条是 system（说明殿后）时按 `midSystemCacheBreakpoint`：`automatic`（缺省）→ 顶层 `cache_control`（宿主已给则不动）、`previous-user` → 最后一条 user 末块、`drop` → 不打。前三处打完仍有余位时，第 4 个打在"最后一条 assistant 之前那条 user 的末块"（上一请求的断点位置，一轮新增块超过厂商约 20 块回看窗口时历史段不整段 miss；真模型实证待 OPT-261125-4）。每一步都查 `budget()`：块级 + 顶层不超过 4。
6. 落点最后 `orderLandings` 排回输入顺序。

### 3.4 `encodeResponsesRequest`：IR → Responses 请求体（F3）

1. **角色**：`systemRole = responses.systemRole ?? (reasoning ? "developer" : "system")`；`systemPrompt` 是 `input` 首项，`system_note` 在它出现的位置直接放出（Responses 对 developer / system 的位置没有规则，不用归位）；宿主声明 `midConversationSystem: false`、directive 或非 system 信任时框成 `<system_note kind>` user 文本记 lossy(user-role)。
2. **user 侧**：user → `{ role: "user", content: [input_text | input_image] }`（空内容 dropped；视频音频收时也进 `input_image`、绝不用 `input_audio`；不收的换占位记 lossy）；compaction → `[Summary of earlier conversation]` user 文本（lossy user-text）；tool_result → `{ type: "function_call_output", call_id, output }`，只有文本时 `output` 是字符串、`isError` 加 `[tool error]\n` 前缀（lossy），带模型收的媒体时是 `input_text` + `input_image` 数组（文本集中在前，混排顺序变了——信任框的闭合挪到图片前、图片落在框外——记 lossy）。
3. **assistant**：一轮拆成多个项。text → `{ type: "message", role: "assistant", id, status: "completed", content: [output_text] }`，id 取 `replay.textSignature`（裸 msg_ id 或 pi 版 `{"v":1,"id","phase"}` JSON），别家或没有就补 `msg_reins_<n>`（空正文 dropped）；thinking → `reasoningItemOf(replay)` 解出带非空 `encrypted_content` 的整项就原样 push（同家别的型号照发并备注），别家 / 无加密项 dropped 并说明原因；tool_call → `{ type: "function_call", id?, call_id: toolCallId, name, arguments: JSON 字符串 }`，`id` 只在 `replay.itemId` 存在且同一模型时带。
4. **请求体**：宿主 `requestOptions` 先铺（`input` / `tools` / `previous_response_id` 剥掉），`model` / `input` / `stream: true` / `store: false` 后盖；`tools[]` 是 `{ type: "function", name, description, parameters, strict: false }`；`reasoning && encryptedReasoning !== false` 时 `include` 合并进 `reasoning.encrypted_content`（去重）。`reasoning` / `max_output_tokens` 不缺省设置。
5. 落点最后 `orderLandings` 排回输入顺序。

### 3.5 `stream`：请求 → 草稿

1. `headersFor`：`auth` 缺省按协议（Chat / Responses bearer、Anthropic x-api-key），`"none"` 时不问 `apiKey` 回调；Anthropic 线固定 `anthropic-version: 2023-06-01`，`anthropic.betas` 非空才带 `anthropic-beta`（逗号拼接）；模型级 `headers` 最后盖。缺 key 抛 `LoweringError("missing_api_key")`。
2. `requestSignals`：宿主 signal 与本地空档计时器合成——`timeoutMs` 管到响应头、以及流里任意两块字节之间的空档，不限整条流的总时长（两家 SDK 也只管到响应头）；收到响应头与每块字节（`touchChunks`，含 SSE 注释保活）时 `touch()` 重新计，流结束 / 出错 / 提前返回时 `dispose()`；超时以 TimeoutError 中止（core 判可重试），宿主中止优先。
3. `postJson`：非 2xx 读完正文抛 `HttpError`（core 的 `isTransientFailure` 先看 `status`，再看 `x-should-retry`）。2xx 但 content-type 是 JSON（网关以 200 回鉴权 / 额度错误）时偷看正文开头：像 SSE（`data:` / `event:` / `id:` / `retry:` / `:` 注释）就把已读的块接回流交还，否则读完抛 `HttpError(200)`、不重试。网络错误由 fetch 原样上抛。
4. Chat：`consumeChatStream` 按 chunk 拼块，`[DONE]` 收尾；`tool_calls` 缺 index 时按 id 分槽。`stopReason` 判定顺序固定：流内 `error` 帧 → error（`"<code>: <message>"`）；`length` → length；`content_filter` / `insufficient_system_resource` / `aborted` → error；缺 finish（没等到 `[DONE]`，或等到了却既无正文也无 tool_call）→ error；其余有 tool_call 才是 `toolUse`。
5. Anthropic：`consumeAnthropicStream` 按 `data.type` 分派，块按 `index` 存 Map；`signature_delta` 拼进 thinking 块、`input_json_delta` 拼进 tool_use 的 JSON（收尾解析，解析不了原样存字符串）；`message_delta` 记 `stop_reason` / `stop_details` / 输出用量；`error` 事件立即收尾记 error（按 `error.type` 结构化给 `retryable`，见 `retryable.ts`）。`stopReason` 判定顺序固定：流内 error → error；`max_tokens` / `model_context_window_exceeded` → length；`refusal` → error 带 category / explanation（不可重试）；没等到 `message_stop` 也没有 stop_reason → error "stream ended before message_stop"；其余（`end_turn` / `stop_sequence` / `pause_turn` / `tool_use`）有 tool_use 块才是 `toolUse`，否则 stop。
6. Responses：`consumeResponsesStream` 按 `type` 分派，项按 `output_index` 存槽（reasoning / message / function_call / other）；`reasoning_summary_text.delta` / `reasoning_text.delta` 拼摘要（第二段起 `reasoning_summary_part.added` 补空行）、`output_text.delta` / `refusal.delta` 拼正文、`function_call_arguments.delta` 拼入参（`.done` 以整串为准）；`output_item.done` 以厂商最终形状定项（reasoning 整项存下、message 取 id / phase / content、function_call 取 id / call_id / arguments）；`response.completed` / `incomplete` 记 status / incomplete_details / usage 并用 `output` 回填加密项；`response.failed` / `error` 事件立即收尾记 error（`"<code>: <message>"`）。草稿：reasoning 有加密项就 `replay.thinkingSignature = JSON.stringify(item)`（摘要为空也出草稿；既无加密项又无摘要不出），message → `replay.textSignature = id`（+ `phase`），function_call → `toolCallId = call_id`、`replay.itemId = id`。`stopReason` 判定顺序固定：流内错误 / `failed` → error；没等到终态事件 → error "stream ended before response.completed"；`incomplete + max_output_tokens` → length、`incomplete + content_filter` → error（不重试）、`cancelled` → error；其余有 function_call 项才是 `toolUse`，否则 stop。
   三条线共同的后果：截断 / 出错那一轮已落的 tool_call 草稿，error 结局由 core 收尾成"没执行"（全库审查 #13），length 结局 core 仍当轮执行（OPT-261125-2）；"可重试"只指本次尝试还没落任何输出。
7. 读流中途出错：先交出已拼的草稿，再按 `signal.aborted` → `aborted`、`timedOut()` → error（timed out）、其它 → error。
8. 用量：Chat `input = prompt_tokens − cached_tokens`、`cacheRead = cached_tokens`；Anthropic `input = input_tokens`（本就不含缓存）、`cacheRead = cache_read_input_tokens`、`cacheWrite = cache_creation_input_tokens`；Responses `input = input_tokens − cached_tokens − cache_write_tokens`、两者分别落 `cacheRead` / `cacheWrite`；`costOf` 按模型价目算 `costUsd`；Anthropic 线缓存写里 1 小时那部分（`usage.cache_creation.ephemeral_1h_input_tokens`，没有分档时看 `uniformCacheTtl` 是否全是 1h）按 `cacheWrite1h` 计。

## 4 核心设计决策

**共用层只产 IR，不产协议消息** — pi 版的中间层是 pi-ai 的三角色 `Message[]`，协议细节漏到第二跳靠 `onPayload` 改写。这里 IR 只记事实，三条协议各自从 IR 编码，没有第二跳。边界：IR 的 `dropped` item 顺序无意义，只用于记落点。

**`payload.body` 就是线上请求体** — 排查 400 直接看它；也让 lazy-tools 的 provider 原生路径成为可能。边界：URL 与鉴权头不在 payload 里。

**Chat 方言只收 DeepSeek 的 `reasoning_content`，且写侧"字段必在"**（DECISIONS 2026-09-14 F1 定形）— DeepSeek 带 `tools` 的请求里每条历史 assistant 都必须带该字段。

**Anthropic 的中途 system 在 encoder 里归位，退路是 user 文本而不是丢**（DECISIONS 2026-09-15 F2 定形 ①）— 厂商规则：不能首条、须紧跟 user、后接 assistant 或收尾；pi 版的 `placeOf` 是同一算法。位置比时间线晚一条 user 的仍算 exact 并备注，因为说明只换位置不改对话顺序（用户消息后移才记 lossy）。

**Anthropic 的 thinking 只回放带签名、且 provider + api + model 三者一致的，无签名或换了型号都 dropped 而非降成正文**（F2 定形 ③；换型号 dropped 是 2026-09-15 0.2 发前 eval resume fixture 实测补的——种子历史是 DeepSeek 录的，签名喂给 Sonnet 5 厂商 400；Responses 线的加密推理项同一规则）— 私下推理不该变成模型"说过的话"；Fable 5.1 缺省 display omitted 时正文为空、签名在，所以判据是签名不是正文（流侧空正文带签名也出草稿）。`redacted_thinking` 的 data 存 `replay.thinkingSignature` + `redacted: true`，与 pi 版同字段，两条路线的事件可互换。

**厂商说完了、签名是空串的思考，型号声明了才带回**（2026-12-29，Onkeep 建议 14，方案 `docs/implementation-plans/2026-12-29-空签名的思考照样带回.md`）— 千问走 Anthropic 协议时正常说完签名就是空的，原来当断流丢掉，它连着调工具时看不到自己上一步怎么想的。"说完没有"只有读流时知道，所以读侧总是记（空串 = 说完了没给签名，没有这个字段 = 没说完），写侧再看 `anthropic.acceptsUnsignedThinking`。看的是这一块有没有收尾，不是整个回合：思考完整、正文说到一半被打断，这段思考照带。缺省不带：收到空签名会 400 的上游，历史每次整段回放，会话从此卡死；少带只是质量差一点。升级前的日志没有这个记录，照旧不带。

**Anthropic 的缓存断点由本包打三处，说明殿后缺省顶层 `cache_control`**（F2 定形 ④）— B1 实测 `automatic` 与不注入持平、`previous-user` 低 3～6 点、留在 system 上几乎零命中；F2 spike 在官方上实证第二个请求起 cacheRead > 0。边界：块级 + 顶层封顶 4，宿主顶层 `cache_control` 不覆盖。

**`anthropic-beta` 用到才带，`thinking` 不缺省设置，`max_tokens` 缺省取模型声明**（F2 定形 ⑤）— F0 实测中途 system 不需要 beta 且某些 beta 抬高拒答率；Opus 5 起厂商缺省 adaptive、Fable 5.1 对 `type:"disabled"` 400、Haiku 4.5 仍要 `budget_tokens`，代次差异由宿主的 `requestOptions` 定。

**宿主 `requestOptions` 里的 `system` / `tools` 剥掉**（DECISIONS 2026-09-15）— 这两个字段只由事件与工具表决定；之前"有才后盖"让宿主传的一份漏进请求体，F2 单测抓到，Chat 线同修。

**内置模型表是最小表，宿主可覆盖任何字段** — 价目是 2026-09-14 / 15 查阅的公开价，DeepSeek 存峰值价，`costUsd` 是估算上限。

**DeepSeek 官方 Anthropic 端口有自己的内置条目与工厂，能力位按该端口实测、不从 Chat 那份回落**（H1，2026-11-30）— 之前 `deepseek-flash` 只有 Chat 一份，`anthropicMessages()` 接官方端口时查不到、静默落保守缺省（不思考、不收图、无价目、128k 窗口），AdRate 只能逐项显式传。现在三款各补 `anthropic-messages` 条目：窗口 / 输出上限 / 价目同 Chat（同一模型同一张价目表），`midConversationSystem` 与 `images` 按 `spikes/deepseek-anthropic-port` 暗号法实测——中途 system 殿后与历史中段都送达、flash 两个 id 读图、pro 回 200 静默丢图（输入 token 与无图基线差 5，与 Chat 线 BUG-261105-1 同），带工具时签名 thinking 原样回放被接受；该端口不校验签名（"去掉 thinking 块也 200"只对它自己发的调用 id 成立，见维护警示 BUG-261224-1）。工厂 `deepseekAnthropic()` 把原生延迟加载缺省判据要看的 provider 与地址一起固定。边界：查不到时不回落到 Chat 那份能力位（两线能力不一定相同）；无协议解析（`resolveModel({ provider: "deepseek", id })`）仍取 Chat 条目；中转站走 `anthropicMessages()`，表内型号会取到同一条目的能力位（与 `deepseek()` 接中转站同一语义），原生延迟加载仍按地址关。 这三份条目只对官方地址套用（`definitionOf` 判 `isDeepSeekOfficialBase`，与原生延迟加载缺省同一判据）：同名 provider 指向中转站时从保守缺省起、由宿主声明——中转站可能改写中途 system 或拒大 max_tokens，套用官方实测值就是静默降级（独立审查 2026-11-30）。

**错误文案对齐官方 SDK 格式，不另造重试约定** — `HttpError` 的 `message` 是 `"<status> <body>"`；超时 `TimeoutError` 文案含 timeout、core 判可重试；宿主中止 `AbortError` 不重试。

**落点按输入顺序排回** — core 的 `LoweredRequest.landings` 承诺"顺序与输入一致"，encoder 记完再 `orderLandings`。

**Responses 线 `store: false` 强制、`previous_response_id` 剥掉**（DECISIONS 2026-09-15 F3 定形 ①）— 时间线是唯一真源，每个请求把历史全量放进 `input`，OpenAI 侧的会话状态不是我们依赖的东西；也让三条线的请求形状一致。

**Responses 线 reasoning 的回放判据是 `encrypted_content`，推理模型缺省永远带 include**（F3 定形 ②）— pi 版只在请求带 effort 时才带 include、`thinkingReplay` 随 requestOptions 变，但 gpt-5 缺省就开推理，不带 include 就会产出无法回放的 reasoning 项。整项 JSON 存 `replay.thinkingSignature`（summary 拆分与 id 都要原样回去；与 pi 版互换），写侧整项原样放回；没有加密项 / 别家的 dropped 不降正文（F0 R3b：伪造加密项 400，回放的必须是原件）。`responses.encryptedReasoning: false` 关掉，`thinkingReplay` 如实报 false。

**Responses 线两个 id 分开存**（F3 定形 ④）— `toolCallId = call_id`（core 各处用的短 id：pending 配对、审批与回填认领），`fc_` 项 id 在 `replay.itemId` 且只在同一模型回放时带回（OpenAI 校验 fc 项与 rs 项的配对，pi-ai 同一取向）；正文项 id 在 `replay.textSignature`（裸 msg_ id，pi 版 JSON 也认），没有就补 `msg_reins_<n>`（pi-ai 也这么补，厂商接受）。

**内置表同 id 两协议各一份，OpenAI 官方 id 无协议解析缺省 Responses** — `findBuiltin(provider, id, api?)` 带协议精确取（工厂总是带），F1 时只有 Chat 条目、当时缺省是 Chat；Responses 是 OpenAI 的主协议、推理系列只有它，所以缺省改成它，Chat 用 `openaiChat()` 或自己声明。边界：测试目标模型要显式取条目。

**有损如实进矩阵** — Chat 四处（thinking dropped、merged-text、tool 只收文本——图片上浮 `tool+lifted-images` 或占位 `tool-text-only` / `[tool error]` 前缀、无断点）；Anthropic 与 pi 版逐格对照只差三格（无签名 thinking dropped（型号声明收的带回）而非 text-or-drop、redacted 单列、tool_result 图片按能力处置）；Responses 与 pi 版只差三格（无加密项 dropped 而非 text-or-drop、非对象入参 exact 而非 wrapped-args——`arguments` 本就是 JSON 字符串、tool_result 多一格 lossy 表达 isError 前缀 / 图片）。宁可声明有损，不静默丢。

**长相只由 core 呈现函数定，system 角色只给 system 信任的说明**（可信通道，2026-12-15）— 三条线与 pi 版、TanStack 适配器看到同一份长相，靠的是都只调 core `presentParts` / `presentNote` / `presentCompaction` / `systemNoteFrame`，本包不再判 trust、不再留 `framedSystemNote` 与 `ESCAPED_NOTE` 副本。说明进 system / developer 角色的条件从"上游收中途 system 且不是 directive"收紧为再加"事件 trust 是 system"：模型写的 pin、handoff 摘要、缺省 untrusted 的记忆索引进了 system 角色，模型就分不出那是谁说的。代价：凡收中途 system 的型号（OpenAI、DeepSeek、收中途 system 的 Anthropic 型号，含 Sonnet 5.5），这三类说明从 system 角色挪到 user 位置，记 lossy。边界：位置按最终落点算，所以 tool_result 的呈现推迟到 encoder。

**`auth: "none"`** — CF 网关这类自带凭证头的上游不该被 `missing_api_key` 挡住，也不该被塞 `Authorization: Bearer`（F0 实测带了会失败）。

**与 pi 版并存、新宿主推荐本包、总包不带任何降级层**（DECISIONS 2026-09-15「F4 收口」）— 推荐的依据是数据：协议超集、矩阵更严（无签名 / 无加密项 dropped 而非降正文）、真模型三线全通、最严档 workerd 15/15、零依赖、`payload.body` 即线上体。不删 pi 版：已发布宿主在用、pi-ai 上游替我们跟模型表与新特性、两包 `replay` 同形随时可换。`examples/` 暂留 pi 版，等 AdRate 真实接入时切换并复跑 eval 门禁。


---

## 5 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### 降级层 fetch 版

- **`payload.body` 就是发出去的请求体，没有第二跳** — 鉴权头与 URL 在 `stream` 时才拼，不进 payload。
- **前文变过的旧思考不送，指纹在 `toRequest` 就算好、随 `payload.historyDigest` 带到 `stream`**（2026-12-23，BUG-261223-1，踩坑 70）— `encodeAnthropicRequest` 先编一遍、按 core `checkThinkingHistory` 找出过期思考，有就带着名单重编一遍（只有思考的那轮会整条消失，说明归位跟着变，不能在成品上删块）。口径跟厂商走：工具与顺序无关；`defer_loading` 的工具未被引用不算，被引用时连定义算在引用处；`cache_control` 不算。宿主包一层改 `payload.body` 时，只要每次改法相同就不影响；每次改法不同会 400，库看不见。中转站把型号改名、id 认不出 Claude 版本时用 `anthropic: { bindsThinkingToHistory: true }` 声明。 指纹是同步算的，图片的 base64 也要过一遍：每 MB 约 5.5 ms，几百 KB 的图不用管，几十 MB 的会话会占住事件循环几百毫秒。
- ⚠️ **DeepSeek 带 `tools` 时每条历史 assistant 都必须带 `reasoning_content`，缺了 400、空串可过** — DeepSeek 缺省就是 thinking 模式，宿主不配 `thinking` 也会撞（踩坑 29）。
- ⚠️ **DeepSeek 官方 Anthropic 端口：没有思考块的 assistant 一律补一个空块，别当多余的删掉** — 当前工具往返里任一条缺思考块即 400，包括调用前单独一条正文；调用 id 是它自己发的才放行，所以只用它自己的历史测不出来（踩坑 75）。每条都补、不看位置，前缀才稳定；空块不对应任何事件、不记落点。判据 core `requiresThinkingInHistory`（只看地址，与 pi 版共用），中转站与官方 Anthropic 不补。
- **共用层 `eventsToIr` 只记事实（分组 / deferred / escaped / `systemTrusted` / 来源），exact 还是 lossy 由协议 encoder 判；落点记完要 `orderLandings` 排回输入顺序** — 矩阵测试断言 `landings[i].eventId === events[i].id`。运维事件 dropped 不打断 assistant 分组。tool_result 在 IR 里**保留原始片段**（含片段 trust）、由 encoder 按最终落点调 `presentParts`：在 IR 提前呈现再交 encoder，挪到 user 位置的文字会被包两层框。
- **长相只经 core 呈现函数定（`presentParts` / `presentNote` / `presentCompaction` / `systemNoteFrame`），本包任何地方都不判 trust、不拼框** — 长相表、带后缀的框、转义规则、`newId` 安全契约全文在 core 盘点「信任与呈现」。按最终落点算位置：Anthropic 原生 `tool_reference` 落点时挪到同条 user 旁注的文本段、Chat 上浮附件的媒体段都按**用户位置**呈现（system 信任进 `<system_note>`，untrusted / model 进带来源事件后缀的框；附件说明行是本包的话，在框外）；其余 tool_result 按工具结果位置。原生落点闸只看事件 trust（落盘下限）：有一段不是 system 就不走原生。
- **说明走 system / developer 角色只在 `noteTakesSystemRole`：上游收中途 system && 不是 directive && 事件 trust 是 system** — 否则走 user 位置，文本是 `systemNoteFrame(事件, 内层)`：model 信任的内层是 relayed 框、untrusted 的是 untrusted 框、system 的（directive 或上游不收中途 system）是裸文本。落 user-role 时落点理由只写一条，优先级 directive（`DIRECTIVE_NOTE`）→ 上游不收中途 system（各线自己的措辞）→ 信任不够（core `NOT_SYSTEM_TRUSTED_NOTE`，三条线与 pi 版同一句），见 `userRoleNoteOf`；Anthropic 线 system 信任的说明还可能因摆放规则（前一条是 assistant 或会成为首条）退到 user，那是第四种理由、只发生在 system 信任的说明上。走 system 角色的说明内层不加框、不会有转义，所以"说明以 system 落地且转义"的矩阵格已删。两种角色的正文都是 `systemNoteFrame(事件, 内层)`：标签是说明的类别与编号（`PIN_RULES` 引用的 kind="pin" 与编号靠它在每条线成立；IR 不另存 kind，encoder 传整条事件，漏传编号会静默少一截），不是"降级到 user"的记号（2026-12-16，OPT-261215-7；此前 system 角色只发正文、kind 丢了却记 exact）。`trustMarkers: false` 关不掉外层 `<system_note kind>`（那是类别标签、不是信任框）。
- **有损矩阵里与信任有关的落点**（三张表各自的 `loss-matrix.test.ts` 断言实际落点必在声明内、无死条目）— 各档信任的长相本身不算有损；relayed / untrusted 框里转义过本框闭合的记 lossy，note 统一 core `FRAME_ESCAPED_NOTE`（user / tool / tool_result / function_call_output / user-role / user-text 各落点都可能带）；非 system 信任的说明改走 user 位置记 lossy(user-role) + `NOT_SYSTEM_TRUSTED_NOTE`；呈现后为空的用户消息不发记 dropped（Chat 新增；Anthropic、Responses 原本就有"空内容不发"那格）——principal 的空文本在 Chat 线仍发 `""`（改动前行为）；Responses 线 `function_call_output` 文本集中在图片前，原来排在图片后的文字（含信任框的闭合标签）被挪到前面、图片落到框外时记 lossy（`TEXT_BEFORE_IMAGES_NOTE`）；Chat 上浮附件按 user 位置进框写进 `tool+lifted-images` 的 note；Anthropic `tool-reference` lossy 格写明旁注进 `<system_note>`。
- **Chat 线全文本的用户消息用 `textOfParts` 拼成一个字符串发** — 跨信任档呈现后一条用户消息常是多段文字（分支回复是"通知 / 原话 / 截断说明"三段），多段发数组会撞兼容性差的网关；含媒体才发 content parts。工具结果文本三条线照旧各自的拼法，段间统一 `"\n"`。
- **`tool_call.args` 是字符串 ⟺ 它就是线上原文；整个入参被二次编码时读侧多解一层、标 `payload.meta.argumentsUnwrapped: true`** — Chat / Responses 写侧把字符串入参原样当 JSON 文本送回，所以没解成对象的（解析失败、解一次得 `"[1,2]"` / `"hello"`）一律存原文，绝不存"解过一层的字符串"，否则历史与工具拿到的说法不一；多解那层容忍字符串里的裸换行。规则在 core `decodeToolArgumentsText` / `unwrapToolArguments`，往返用例锁住（OnSet 建议 8）。`runLoop` 据此判定：字符串参数的调用一律不执行（2026-12-24），改这个不变式要连带看 core `executeToolCalls`。
- **流里的失败可否重试由本包结构化给出（`LoweringOutcome.retryable`），判定只在 `src/retryable.ts`** — 流提前结束、空档超时 → true；厂商错误帧按协议错误类型查表（Anthropic `error.type`、OpenAI 系 `code` / `type`），表里没有的不给；内容过滤 / 拒答 → false；流读取途中抛出的其它错误不给（错误对象已丢，交 core 按文案兜底）。读流抛错的收尾必须经 `failedOutcome` 重定 `retryable`——按已收内容算的 outcome 会带着"流没收尾 → true"。改报错措辞不影响重试（core 不再认自家措辞）；新增出口要么给 `retryable`、要么明确不给。
- **官方 OpenAI 流式请求的"400"是 200 + `error` 帧，详情嵌在 `error` 里、`code` 是 null**（2026-12-23，踩坑 72）— 与文档写的平铺形状不同，`from-stream.ts` 两种都认，code 缺了用 type。只读顶层时原因整个丢掉，run 以空的 `error: ` 结束，媒体拒收也认不出来。
- **坏图的路径只认本协议自己的写法：Chat 线认 `.messages[2].content[2]`，Anthropic 线认点号与 `details.paths`**（2026-12-23，独立审查抓到）— Chat 线经中转站接 Claude 时，中转站先把请求转成 Anthropic 形状再透传上游错误，点号路径里的下标指的是转换后的请求体，照走会把好图点成坏图、写进日志。形状对不上就不给，core 退到"移新来的"。
- **"不是 base64"那几句太泛，要求路径正好停在内容块或它的 `image` 上** — `invalid base64 data` 也可能说的是工具入参或文档；其余坏图句子自带 image 字样。
- **媒体拒收只能认句子，表里每条都来自实测的错误体（`src/rejection.ts`，2026-12-23）** — 三家对图片超限都回笼统的 400 `invalid_request_error`，没有专门的错误码可用。没实测过的措辞不写（OpenAI 单张 patches 超限就没见到文案）；不用 `/image/` 宽匹配，错误文案常带 `messages.3.content.1.image…` 这样的路径。命中时不看状态码：网关会以 200 + JSON 回错误，中转站会把上游 400 包成 5xx。厂商改了措辞的表现是"又卡死了"，复跑 `spikes/media-rejection` 更新表。
- **`HttpError` 文案是 SDK 同款 `"<status> <body>"`、对象带 `status` / `headers`** — 别在本包里再判重试（HTTP 层的失败是抛出的错误，由 core 按 `status` / `x-should-retry` 判）；`timeoutMs` 管到响应头与流里两块字节之间的空档、不限总时长（每块字节含 SSE 注释保活都续命），超时以 TimeoutError 中止（可重试），宿主中止 AbortError 不重试，两者都发生算宿主中止。
- **`FetchModel.auth: "none"` 时不问 `apiKey`、也不加 `Authorization`** — CF 网关凭证在 `cf-aig-authorization` 头，再带 Bearer 会失败。
- **内置模型表是最小表，`definitionOf` 内置打底、选项覆盖，表外必须给 `baseUrl`；同一 OpenAI id 两条协议各一份，无协议解析缺省走 Responses** — 测试目标模型显式取条目，别靠无协议解析。
- **Chat 线有损**：只有思考的一轮（停止 / 断流停在思考阶段）整条不发——assistant 没有 `content` 也没有 `tool_calls` 两家都 400，而时间线整段回放，照发即永久卡死（踩坑 51）；thinking 无回放位（dropped）、同轮多段正文合并（merged-text）、tool 消息只收文本且 isError 以 `[tool error]` 前缀表达、无显式缓存断点。**工具结果图片缺省上浮**到同批 tool 之后的一条 user（`tool+lifted-images`，`chat.liftToolImages: false` 退回占位）——放出时机是第一个**会下发的**非 tool_result 条目，`dropped` 不算（踩坑 39）。
- ⚠️ **视频 / 音频能力位为真时三条线都走图片槽，这是中转站方言（官方端点 400），内置表一律不开；绝不改成 `input_audio`——中转站回 200 却静默丢弃（踩坑 45）** — 能力位缺省不收、落占位记 lossy；只有图片时 Chat 上浮输出逐字节不变（快照取自改动前实现），改 `chat/to-request.ts` 先跑它。图片 mime 白名单（jpeg / png / gif / webp）只走 core `isSupportedImageMime`：新写入的在入口拦，白名单之前写进日志的旧图片各降级线一律落 `unsupportedImageText` 占位记 lossy——照发厂商 400、整段回放会话卡死；各入口谁调它见全景图真源索引「内容片段形状」（server 白名单是独立一份，靠跨包用例锁同口径）。
- **`system_note.directive: true` 的说明三条线都走带标签的 user，不看 `midConversationSystem`** — 只给要模型去做的指令用（compact 请求）；写进日志即定格，历史说明升级后送达方式不变。Anthropic 线同轮有感知说明时形状是 user(tool_result + 请求) → system(感知)，请求不是最后一条（用例锁住）。
- **Anthropic 线的中途 system 攒到下一条 assistant 之前或收尾再放，前一条不是 user / system 就退成 `<system_note>` user 文本** — 厂商规则：不能首条、须紧跟 user（含只带 tool_result 的 user）、后接 assistant 或收尾；说明位置比时间线晚一条 user 仍算 exact 并备注。
- **Anthropic 线缓存断点由本包打：system 末块 / tools 末项 / 最后一条 user 末块；说明殿后缺省改顶层 `cache_control`** — 块级 + 顶层封顶 4，宿主 `requestOptions.cache_control` 占一格；别把断点留在 system 消息上（几乎零命中）。
- ⚠️ **thinking / 加密推理项 / `fc_` 项 id 的回放判据是 provider + api + model 三者一致** — 判据是签名不是正文：Fable 5.1 缺省 display omitted（正文空、签名在）照发；无签名、别家的、同家别的型号一律 dropped，不降成正文（踩坑 37）。`redacted_thinking` 存 `replay.thinkingSignature` + `redacted: true`。
- ⚠️ **`thinkingSignature: ""` 与没有这个字段是两回事，别按真假一起判掉**（2026-12-29）— 空串是厂商说完了、没给签名（千问），没有字段是断流留下的半截。只有前者、且型号声明了 `acceptsUnsignedThinking` 才带回；同一型号、前文没变这两道照过。两处不能放松：`redacted` 的 `data` 为空时也存成空串，它的正文是占位文字，不能当思考发；一轮里只有这种思考时整条不发（同踩坑 51），带签名的不受此限，那是 Claude 实测接受的。
- **宿主 `requestOptions` 里的 `system` / `tools` 会被剥掉，`max_tokens` 没给取模型声明的 `maxOutputTokens`，`thinking` 不缺省设置** — Fable 5.1 对 `type:"disabled"` 400、Haiku 4.5 仍要 `budget_tokens`，代次差异由宿主定；`anthropic-beta` 只在 `anthropic.betas` 声明时带。
- **Responses 线 `store: false` 强制、`previous_response_id` 剥掉；`call_id` 是 toolCallId，`fc_` 项 id 存 `replay.itemId`** — 正文项 id 没有就补 `msg_reins_<n>`（厂商接受）；伪造加密项厂商 400，回放的必须是原件。
- **Anthropic 线延迟加载（L1）的厂商规矩都在 encoder 里，且 `tool_reference` 块只给 system 信任的结果** — tool_result 内引用不能与文本混放、同条 user 里 tool_result 排最前（踩坑 31）；引用指向本次 tools 里没有的名字 400 且整段历史都校验（未绑定的引用一律展开成文本）；`defer_loading` 工具不能带 `cache_control`；全表延迟 400（encoder 此时不延迟）；非 system 信任结果里的引用展开成文本——工具输出不能替模型点亮工具；展开前由 core `presentParts` 在框内对引用的名字 / 描述 / schema（含键）做与文本同一道转义。
- **会话标识头：分支必须与主会话同标识，所以取 `rootEventId` 的散列，绝不换成 sessionId**（2026-12-25，踩坑 78）— 换了不报错，只是分支首请求丢掉整段缓存（智谱实测 0/8 对 8/8）。判据在 `models.ts` 的 `sessionAffinityHeaderOf`：声明优先，没声明只认智谱国内官方地址。标识在 `payload.sessionKey`、不在 `body`，"`payload.body` 就是发出去的请求体"仍成立。发散列不发原 id：宿主可以自己指定事件 id，含中文时 `fetch` 会直接抛错。
- **同名请求头要不分大小写地比**（2026-12-25）— 对象里 `X-Session-Id` 与 `x-session-id` 是两个键，`fetch` 会并成一个 `"a, b"`，两边的值都坏掉。宿主在任何一层设了同名头就用宿主的。

### 刻意不对称（本包相关行）

| 对子 | 刻意差异 |
| --- | --- |
| 用户消息后移 vs 说明后移 | 用户消息后移记 `lossy(user)`（改变了对话顺序）；脑子说明后移仍算 `exact`（只换位置） |
| system 信任：用户位置 vs 工具结果位置 | 用户位置（含 Anthropic 旁注、Chat 上浮附件）加 `<system_note>`；工具结果位置不加框——core 长相表的刻意不对称，全文见 core 盘点 |
| compaction vs 其余内容 | compaction 只经 `presentCompaction`（只有 untrusted 包框），model 的 compact 摘要长相逐字节不变（eval 定的）；其余按片段信任走长相表 |
| Responses reasoning：pi 版 vs fetch 版 | pi 版只在请求 effort 时带 `include: ["reasoning.encrypted_content"]`；fetch 版推理模型永远带（gpt-5 缺省开推理，不带就产出无法回放的项） |
| `deferredTools` 能力位：实测过的官方端口 vs 其余 Anthropic 协议上游 | 只对 Anthropic 官方与 DeepSeek 官方兼容端口（deepseek 须 provider 名且地址是官方，不只看名字）缺省开；中转站等没测过的缺省关、宿主声明；Chat / Responses / pi 版把 `deferLoading` 的工具直接不发——DeepSeek 用 lazy-tools 走 Anthropic 端口取回不打缓存，走 Chat 线会掉一截；接官方端口用 `deepseekAnthropic()`，provider 与地址两样判据都固定 |
| DeepSeek `reasoning_content`：`deepseek()` vs `openaiChat()` | 前者缺省开方言、每条历史 assistant 字段必在；后者不带 |

### fail-open 例外（本包相关行）

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| `messageTimes: false` | 用户消息不带送达时刻（与 `trustMarkers` 无关）；模型分不出隔了 5 分钟还是 3 天 | 宿主自选；缺省开，经工厂、`FetchLowering`、`eventsToIr` 三处传递 |
| `trustMarkers: false` | 不给任何片段加信任框（untrusted / relayed 框、用户位置的 `<system_note>`）；说明因信任不够改走 user 位置时外层 `<system_note kind>` 照加，system 角色仍只给 system 信任的说明 | 宿主自担风险（例如已在别处处理注入） |
| lowering-fetch 内置价目表过期 | 照常使用，`costUsd` 按表计（DeepSeek 存峰值价，是上限；Haiku 5.5、gpt-5.4 / 5.5 存低档价，长提示是下限） | 价目只用于报告，不影响请求正确性 |
