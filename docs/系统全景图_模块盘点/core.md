# 模块盘点：`@reinsjs/core`

> 以 `packages/core/src` 当前代码为准（2026-09-10 建立，2026-11-25 全库审查对照文件清单通扫；2026-12-12 按状态切换期方案 R1～R8 同步；2026-12-15 移除同步子代理 asTool 后同步；同日可信通道实施后同步）。技术方案 §4~§8、§13 用作术语核对；两处出入在文末"与技术方案的出入"里列出。

## 架构概览

`@reinsjs/core` 是 reins 的底盘：把"事件时间线"这一唯一真源，变成一次可暂停、可续跑、可回放的模型循环。它自己不认识任何厂商协议，也不含任何"脑子"策略 —— 前者在 `@reinsjs/lowering-fetch` / `@reinsjs/lowering-pi`，后者在 `@reinsjs/brain`，两边都只通过本包定义的接口接入。

包内共六组能力，`src/index.ts` 平铺导出前五组，第六组走独立入口 `@reinsjs/core/testing`（`tsup` 两个 entry）：

| 导出组 | 内容 |
| --- | --- |
| `events/` | 事件壳 `EventBase` / `Event`、18 种 `core.*` 载荷、`uuidv7`、schema 注册表与 upcast、会话 id 口径、片段信任结算（`trust.ts`） |
| `store/` | `EventLog` / `BlobStore` / `MemoryStore` / `RunLease` 四接口、内存实现、`readTimeline`（读时升级的唯一正确读法） |
| `projection/` | 投影策略链（过滤 / 折叠 / 钉住 / 裁剪）、token 粗估、被折叠工具结果清单 |
| `lowering/` | 降级层**接口与有损矩阵类型**，外加各降级线共用的按信任呈现纯函数（`present.ts`：长相表、带后缀的信任框、说明的 `<system_note kind>` 类别标签） |
| `loop/` | `runLoop` 与它的插座（`Socket`、`Tool`）、run 状态签名与恢复校验、静态贡献解析、瞬断重试、fork |
| `replay/` | 只凭日志重算每轮模型看到了什么；把原始行抽成对话行（`transcriptOf`，2026-12-07）；会话关键词搜索的口径与扫描（`session-search.ts`，2026-12-12） |
| `testing/`（独立入口） | 四份存储一致性套件 + 会话搜索参考实现套件 + `ScriptedLowering` 脚本化降级层 |

依赖方向：`package.json` 里**零 dependencies**、零 `node:*`（P5），只用 Web 标准 API（`crypto.getRandomValues`、`crypto.subtle`、`structuredClone`、`TextEncoder`）。被其余 11 个包依赖：`@reinsjs/brain`、`@reinsjs/lowering-pi`、`@reinsjs/lowering-fetch`、`@reinsjs/server`、`@reinsjs/ui-agui`、`@reinsjs/adapter-tanstack-ai`、`@reinsjs/store-sqlite`、`@reinsjs/store-pg`、`@reinsjs/eval`、`@reinsjs/tools-mcp`、`@reinsjs/agent`（总包）。core 不反向依赖其中任何一个。

```
  宿主 input（string / ContentPart[] / EventDraft）
        │
        ▼
   ┌──────────────────────── runLoop（loop/run-loop.ts）────────────────────────┐
   │                                                                            │
   │  readTimeline(log, registry) ── 读时 upcast，未登记 / 未来版本即拒          │
   │        │ 完整时间线（唯一真源）                                            │
   │        ├─► 补齐 pending tool_call ──► executeToolCalls ──┐                 │
   │        ▼                                                 │                 │
   │  project(timeline) 过滤 → 折叠 → pins → 预算裁剪          │                 │
   │        │ view                    └─ emitted(阈值 compaction) ─┐            │
   │        ▼                                                 │    │            │
   │  Socket.beforeModel（脑子 emit system_note / 改视图）─────┤    │            │
   │        ▼                                                 │    │            │
   │  lowering.toRequest(view, tools) ── landings 逐条声明有损  │    │            │
   │        ▼                                                 │    │            │
   │  lowering.stream ──► EventDraft 逐块 ─────────────────────┤    │            │
   │        ▼                                                 │    │            │
   │  afterModel → beforeTool → validate → 审批 → execute      │    │            │
   │             → afterTool ─────────────────────────────────┤    │            │
   │        ▼                                                 │    │            │
   │  budget_usage → onTurnEnd                                 │    │            │
   │        │                                                 ▼    ▼            │
   │        └─► done | paused(+SerializedRunState) | handoff | error            │
   └───────────────────────────────┬────────────────────────────────────────────┘
                                   │ 所有 ├─► 都汇到这里
                                   ▼
                        EventLog.append（seq 只在 runLoop 内分配）
                                   │
                                   └─► 生成器 yield 每一条刚落库的事件 → 宿主 / AG-UI
                                   └─► replayTurns(日志) → 每轮 visible / output / usage
```

## 文件清单

### 根

| 文件 | 职责 |
| --- | --- |
| `src/index.ts` | 主入口：re-export 六个子模块（testing 除外）并导出 `REINS_VERSION` |
| `src/pull-input.recipe.test.ts` | README "Input that arrives mid-run" 配方 `mailbox` 的可执行版本，与 README 逐字一致 |
| `src/input-batch.recipe.test.ts` | README "Input: background and task in one run" 配方 `briefedInput` 的可执行版本，与 README 逐字一致 |

### `events/` — 事件模型（T3）

| 文件 | 职责 |
| --- | --- |
| `events/index.ts` | 汇总导出 base / core / create / id / registry / session-id / trust |
| `events/base.ts` | 事件公共壳 `EventBase`、`Event<T,P>`、`Actor`、`Trust`、`Provenance`、`ContentPart`（text——可选 `trust` 是片段信任（2026-12-15 可信通道），只写比事件更可信的段 / image / **video / audio**（2026-11-05，mime 前缀 + 可选 `durationSec`）/ **tool_reference**——工具定义引用，带 name / description / inputSchema 快照，L1）、`renderToolReference()`（引用段展开成文本的唯一写法）、各 actor 的默认信任 `DEFAULT_TRUST`；`ImagePart` 是判别联合 `ImageInlinePart`（`data`）| `ImageRefPart`（`blobId`，2026-11-24） |
| `events/core.ts` | 18 种内置事件的载荷 interface（P1 加 `ToolsBoundPayload`；`UserMessagePayload.meta?` 是写入方的读侧记录、不进模型上下文、可选不升版本；目前只有 brain 委派分支写 `delegateKind`，老日志里还有已移除的 asTool 写的 `parentToolCallId`）、`CoreEventPayloads` 映射表与可判别联合 `CoreEvent`、`ExtEvent`，以及 `contextTokensOf(usage)`（input + cacheRead + cacheWrite）与 `contextOverheadOf(timeline)`（估算不含的固定开销，非有限值回 0；阈值兜底与感知共用，2026-10-30 从 brain 搬来） |
| `events/create.ts` | `EventDraft`（无 id/seq/at/sessionId 的草稿）与 `createEvent` / `createCoreEvent` 工厂：补齐壳字段、从注册表取 schemaVersion；对 user_message / tool_result 调 `normalizeTrust` 整理成片段信任的落盘形状（会改写事件 trust，片段都没变时载荷原样返回同一对象；载荷形状不对的不碰） |
| `events/trust.ts` | 片段信任结算（可信通道，真源索引）：`TRUST_RANK`（untrusted < model < principal < system，比较信任一律经它）、`isTrust`、`weakerTrust`、`partTrustOf(e, p)`（文本段合法的 `trust` 优先，否则——含全部非文本片段——随事件）、`normalizeTrust(trust, parts)`（幂等、不截断：事件 trust = min(写入方, 各文本段)，等于它的段去掉 `trust`、高于的显式写，非法值剥掉按继承）、`capTrust(ceiling, parts)`（按写入方资格截断，不写 `trust` 的段继承上限）、`textOfParts`（多段拼一段的唯一口径，段间 `"\n"`）；都不改动入参 |
| `events/id.ts` | 自实现 `uuidv7`（RFC 9562，只用 `crypto.getRandomValues`，不引依赖） |
| `events/registry.ts` | `EventSchemaRegistry`：登记 type → 当前版本 + 逐级 upcaster，`read()` fail-closed（6 种 `SchemaError` code）；`draftShellProblem(r)`（2026-12-07：草稿可选的四个壳字段 trust → parentId → provenance → replay 的形状判定，返回第一个不合规的 `{ field, expect }`；读侧 `assertBase` 先判 trust 必须在场、其余改调它，写侧 `checkInputDraft` 也调它，同一判定、文案实参逐字相同）；`CORE_SCHEMAS`（`user_message` / `tool_result` v3——v2 是图片引用形态、v1 → v2 恒等；v3 是片段信任，v2 → v3 经 `stripPartTrust` 剥掉每个文本片段上名叫 `trust` 的字段，不是恒等；其余 v1）与 `createCoreRegistry()` |
| `events/session-id.ts` | 会话 id 口径（2026-12-07 从 server `handler.ts` 挪来）：`SESSION_ID_RE`（可见 ASCII 0x21–0x7e）、`SESSION_ID_MAX`（256）、`isAddressableSessionId(x)`（字符串 + 正则 + 长度）。server 只用正则，跨会话工具（brain sessions、forks）只调后者 |
| 测试 | `id.test.ts` 覆盖 uuidv7 格式 / 时间序 / 不重复；`trust.test.ts` 覆盖信任序、`normalizeTrust`（取最低档、幂等不压回标高片段、无文本片段时等于写入方 trust、非法值按继承）、`capTrust`（截到资格、不写 trust 的段继承上限、标低的保留）、不改入参、`partTrustOf`、`textOfParts`，以及 `createEvent` 对两种内容事件整理落盘形状、片段没变时载荷同一对象、别的事件类型不碰；`registry.test.ts` 覆盖读正常路径、四类拒绝、v1→v3 升级链（含 v1 / v2 → v3 剥掉片段上残留的 `trust`、老注册表读 v3 拒读）、登记期校验、工厂补齐、壳字段读侧文案逐字不变与 `draftShellProblem` 逐项与顺序；`types.test-d.ts` 是类型层断言（无运行时用例）；`session-id.test.ts` 覆盖正则边界、256 / 257 字符、非字符串 |

### `store/` — 存储接口与内存实现（T4）

| 文件 | 职责 |
| --- | --- |
| `store/index.ts` | 汇总导出 errors / in-memory / read-timeline / types |
| `store/types.ts` | `EventLog`（append / read / tail / fork）、`BlobStore`、`MemoryStore`、`RunLease`（D4：acquire / renew / release，带过期的独占锁，过期用存储层时钟，同 owner 幂等）、`Stores`（只有 log 必需，`runLease?` 让 `createAgent` 自动装跨进程登记表）、`ReadOptions` 的接口与行为契约注释；`BlobStore` 合同：id 不复用、字节写后不改、图片 put 原始字节；可选 `stat`（只取元信息，不存在必须抛 not_found、与 `get().meta` 一致）；`MemoryStore` 可选 `writeIf(path, expected, content)`（2026-12-12，比较并交换：`expected` null 为不存在、空串为存在且为空，`content` null 为删除；比较与写入必须原子，条件不符返回 false 不抛错） |
| `store/errors.ts` | `StoreError` 与 7 种 code（seq_conflict / session_mismatch / empty_batch / not_found / target_not_empty / out_of_range / invalid_argument） |
| `store/in-memory.ts` | 四个接口的进程内实现（`InMemoryRunLease({ now })` 时钟可注入，供 server 单测）+ `memoryStore()` 一次给齐前三个（刻意不带 runLease：进程内的锁跨不了进程）；读写都 `structuredClone`，是一致性套件的参考实现；`InMemoryMemoryStore.writeIf` 比较与写入之间没有 await，取值用 `?? null`（不能用 `||` 把空串折成不存在） |
| `store/read-timeline.ts` | `readEvents`（流式）/ `readTimeline`（整段）：从日志读出的每一条都先过 `registry.read` 升级，是循环、server、回放读日志的唯一正确姿势 |
| 测试 | `in-memory.test.ts` 直接跑 `../testing` 的四份一致性套件、验 `memoryStore()` 每次新建且不带 runLease、验 `InMemoryRunLease` 拨快时钟即过期、`InMemoryMemoryStore` 有 `writeIf`；`read-timeline.test.ts` 覆盖读时升级、区间透传、未登记 ext.* 与未来版本拒绝 |

### `projection/` — 投影（T6，技术方案 §8）

| 文件 | 职责 |
| --- | --- |
| `projection/index.ts` | 汇总导出全部策略与执行器 |
| `projection/types.ts` | `ProjectionStrategy`（可选 `enforcesTarget`：本策略兑现裁剪线，2026-12-16）/ `ProjectionContext`（只读上下文 + `nextSeq()`）/ `ProjectionStep`（events + emitted）/ `ProjectionStats`（含必填 `autoTruncates`）/ `ProjectionResult` |
| `projection/filter.ts` | 策略 1 可见性过滤：`DEFAULT_MODEL_INVISIBLE_TYPES`（11 种运维事件）+ `ext.*` 缺省剔除（`keepExtEvents` 放开）+ 宿主追加的 `isVisible`；`isModelInvisibleByDefault` 是"缺省不可见"的真源，runLoop / TanStack 的注入过滤也调它 |
| `projection/fold.ts` | 策略 2 折叠：`covers` / `keptBy` / `isPinNote` / `supersededIds` 幸存判定，`foldCompactions` 把摘要插到**被覆盖区间的位置** |
| `projection/pins.ts` | 策略 3 钉住重注入：把幸存的被覆盖事件挪到覆盖它的最新可见 compaction 之后（去掉本策略投影仍正确，只是顺序不好读） |
| `projection/truncate.ts` | 策略 5 预算裁剪兜底（声明 `enforcesTarget: true`）：过触发线才裁、一裁到回落线（`cutToRatio` 缺省 `DEFAULT_CUT_TO_RATIO` 0.6）；`splitTurns` 切轮、三条切点硬规则、`defaultThresholdSummary` 机械摘要（并入旧摘要 + 被裁用户消息的 seq + 被裁工具结果与媒体清单，不摘消息正文），新造 `compaction(decidedBy=threshold)` 经 `emitted` 交出，trust 取 system 与被并入旧摘要里最弱的一档（模块内 `thresholdTrustOf`） |
| `projection/estimate.ts` | 零依赖 token 粗估：ASCII 4 字一 token、非 ASCII 一字一 token、图片 1600、视频 100 / 秒与音频 32 / 秒（缺 `durationSec` 按 1 Mbps / 64 kbps 折算、30 秒下限）、每事件 +4 固定开销；`estimateTotal`；`estimateBudgetOf(budget)`（目标 − 开销，兜底判据唯一一份） |
| `projection/manifest.ts` | E3c 被折叠工具结果清单：`foldedToolResults` 抽取（入参从 lookup 找、外溢记 blob id）、`digestArgs` 键排序截断、`renderFoldedToolResults` 渲染成 `seq N tool(args) — 大小`；`foldedUserMedia` / `renderFoldedUserMedia` 列带媒体的被折叠用户消息（`seq N user message — 2 images (…)`，2026-11-24） |
| `projection/project.ts` | 策略链执行器 `project()` + `defaultProjectionChain()`（四步）+ `DEFAULT_RESERVE_RATIO = 0.15` + `resolveReserveTokens`（窗口有限正数、预留有限非负且小于窗口，不合规抛 RangeError；runLoop 起步写日志前也调）+ `chainEnforcesTarget`（链里有没有声明 `enforcesTarget` 的策略，缺省链 true；`project()` 据此填 `stats.autoTruncates`，`resolveSocketContributions` 据此填 `SocketSetup.autoTruncates`，2026-12-16）；入参校验 seq 严格升序，逐策略累计 stats 与 emitted |
| 测试 | `projection.test.ts` 覆盖粗估、四个策略各自的规则、manifest 渲染、supersedes（B3）四种情形、默认链端到端与拒绝条件 |

### `lowering/` — 降级层接口（T7）与按信任呈现（可信通道）

| 文件 | 职责 |
| --- | --- |
| `lowering/index.ts` | 汇总导出 errors / present / tool-arguments / types |
| `lowering/types.ts` | `Lowering`（capabilities / toRequest / stream）、`ModelRef`、`ToolSpec`（含 `deferLoading?`：向厂商声明但不载入上下文，L1）、`LoweringCapabilities`（含 `deferredTools`：有无 `defer_loading` / `tool_reference` 的原生落点）、有损矩阵 `LossMatrix` 与落点 `LandingRecord`、`lossesOf()`、`LoweringOutcome`（含 `retryable?`：失败可否重试由降级层结构化给出，2026-12-15）、`BoundModel` |
| `lowering/errors.ts` | `LoweringError` 与 4 种 code（unsupported_model / unsupported_api / missing_api_key / invalid_request） |
| `lowering/present.ts` | 按信任决定模型看到的长相（可信通道，全库唯一一处，真源索引）：`presentParts(e, parts, position, { markers })`（`position` 为 `"user"` / `"tool_result"`，按最终落点算；连续同档片段成一段按长相表加框，相邻文本先按 `"\n"` 合并、空文本段丢掉、全空不产出框，首尾是图片时各插一段文本标记，产物去掉 `trust` 字段）、`presentNote`（说明内层：principal / system 原样、model relayed 框、untrusted untrusted 框）、`presentCompaction`（只有 untrusted 包框）、`systemNoteFrame(kind?, text)`（说明正文 `<system_note kind="…">` 类别标签的唯一写法，system 角色与 user 位置同一写法；不给 kind 即用户位置 system 片段的 `<system_note>`）、`frameSuffixOf(e)`（事件 id 的 FNV-1a 32 + Murmur3 `fmix32`，8 位小写十六进制）、`frameSourceOf(e)`（tool_result 是 `tool:<name>`；actor model 的 pin 类说明与交接来源的事件是 `you`；其余 provenance.source，再退到 actor；属性值 `& " < >` 转实体、去 `\r\n`）、本框闭合转义（同框文本合并后查 `<\s*/\s*(untrusted\|relayed)-<后缀>`，大小写不敏感，`tool_reference` 的名字、描述与 schema 每个字符串含键深度转义）、落点说明常量 `FRAME_ESCAPED_NOTE` / `NOT_SYSTEM_TRUSTED_NOTE`；类型 `PresentPosition` / `PresentOptions` / `PresentedParts` / `PresentedText`。lowering-fetch、lowering-pi 与 TanStack 适配器都只调这里决定长相 |
| `lowering/tool-arguments.ts` | 工具入参二次编码解码（OnSet 建议 8）：`decodeToolArgumentsText(raw)` 收线上原文，空白 → `{}`、解成非字符串就用、解成字符串再交下一个函数、没解成对象一律存原文（不变式：`args` 是字符串 ⟺ 线上原文）；`unwrapToolArguments(parsed)` 收已解析值，字符串能再解成普通对象（容忍字面量里的裸控制字符）时换成对象、报 `unwrapped`，其余原样；`toolCallArgumentsMeta` 据此给 `tool_call.payload` 拼 `meta.argumentsUnwrapped: true`。fetch 三条线与 lowering-pi 读侧都调这里 |
| 测试 | `tool-arguments.test.ts` 覆盖只多解一层、欠转义换行、没解成对象存原文与原样返回的各种值；`present.test.ts` 覆盖后缀固定向量与稳定性、来源取法、`systemNoteFrame` 两种、长相表逐格（四档 × 两个位置）、混合片段分档加框与合并、首尾图片、空段、`markers: false`、不改入参、闭合转义（空白与大小写变体、不带后缀与错后缀不动、跨段拼出的闭合、`tool_reference` 深度转义）、source 属性转义、`presentNote` / `presentCompaction`（model 摘要逐字节原样）；接口与有损矩阵本身只有类型，行为由 `@reinsjs/lowering-pi` 的 T8 矩阵测试覆盖 |

### `loop/` — 循环与插座（T9~T11）

| 文件 | 职责 |
| --- | --- |
| `loop/index.ts` | 汇总导出 batch / fork / pause-code / retry / run-loop / run-status / state / static / stop / tools / tools-bound / types |
| `loop/batch.ts` | `toolBatchOf(timeline, pending)`（2026-11-02）：补跑时定位遗留调用所在那批（以第一条 pending 为锚、前后扩到非模型输出且非 `isModelInvisibleByDefault`（运维事件与 ext.*）的事件为止），并收这批已落的结果；pending 跨批只取第一批。runLoop 与 TanStack 适配器共用 |
| `loop/types.ts` | 三组契约：`Tool`（§10 四维）与 `ToolContext`；`Socket` 五钩子 + 两项静态贡献 + `TurnContext`（含 `batch: ToolBatch`，2026-11-02；`resumed` 对补跑批与回填收尾批都为 true，必填的 `events` 是本批开始之后落日志的非模型输出事件，2026-12-12——只对工具活动与 Socket 留痕作保证，运维类事件不保证）；`ToolCallEvent` / `ToolResultEvent`；`RunResult` 四态、`SerializedRunState`、`Interruption`（四种：approval / client_tool / budget / host）、`ApprovalDecisionInput`（只针对本会话，见维护警示）、`LoopConfig`（全部循环开关，P1 加 `announceToolChanges`）与 `PullInputContext`（`sessionId` / `turn` / `timeline`——本轮拉取前的时间线，只读，2026-12-07 加）；`StaticContribution<T>` 的函数形态可返回 Promise（P1）。`TurnContext.budget.autoTruncates` 与 `SocketSetup.autoTruncates`（必填，2026-12-16）：本轮 / 本 run 的投影链是否兑现裁剪线。可信通道（2026-12-15）的契约注释也在这里：`Tool.resultTrust` 是成功结果的信任**上限**（不写 `trust` 的段继承它）、`HandoffIntent.triggerEventId`（按事件引用复用触发消息）、`Socket.afterTool` 的改写契约（拼接文字新建 text 段）、`LoopConfig.newId` 的安全契约（生产 id 带随机熵） |
| `loop/run-loop.ts` | `runLoop` 主体（2026-11-25 实测约 1.5k 行，去注释与空行约 1.1k）：append/pause/fail 三个基础动作（`pause` 先签状态再写 `run_paused { reason, state, awaiting, stopped?, stoppedBy?, code?, note? }`（code / note 取本次中断里 budget / host 那条，`pauseDetailOf`；沿用上一份暂停凭据时 `mergeCarriedAwaiting` 只照搬重算判不出的 client_tool 条目，老日志的 subagent 条目丢掉）；`fail` 把 `core.error` 与 `run_ended(error)` 同批写；`lastSeq + 1` 即这条事件自己的 seq，`RunResult.state` 是同一对象）、恢复与审批校验、每轮投影→钩子→模型→工具→收尾、`endTurn`（含 handoff 建新会话）、`executeToolCalls`（包一层 append 把落日志的 tool_result 登记进 `ctx.batch.results`，挂起登记 `held`）、`inputDrafts` 归一与白名单（草稿数组逐条查）、`checkPulledDrafts(value, registry, label = "pullInput")`（`pullInput` 返回值：收窄白名单 + 注册表；2026-12-07 起导出，server `submit` 传 label `"submit"`，只换三句文案开头）、`checkInputDraft` 在 actor 之后、载荷之前调 `draftShellProblem` 校验壳字段（起步 input / `pullInput` / submit 三入口共用，错误文案 `input draft field <f> must be <expect>, got <值>`，值经 `shownValue` 展示、不 `JSON.stringify`）与每轮顶部的拉取点（回调参数 `{ sessionId, turn, timeline }`，`timeline` 是本轮投影同一次 `readTimeline` 的结果）；图片引用（2026-11-24）：起步 input / `pullInput` / 工具结果（afterTool 之后、settle 之前）三处 `checkImageRefs`，`toRequest` 前 `hydrateImageRefs`（run 级 `imageCache`，瞬断重试复用同一份）；输出触顶（2026-11-30，OPT-261125-2）：`stopReason: "length"` 时流结束时还压着的那个调用（响应最后一块）与回执同批落，其 id 经 `ExecuteDeps.truncatedCallId` 交给 `executeToolCalls` 只做跳过；2026-12-12 状态切换期方案：`heldCall`（流里最近一个 tool_call 压到后面再有输出或结局确定才落，异常结局与"没执行"回执同一次 append，`heldCallWithReceipt` / `endsNormally` / `interruptedTextOf`）、`preIds`（`WeakMap<EventDraft, string>` 预生成 id，回执 parentId 指向还没落盘的调用，append 成功即删）、`liveBatch`（挂上期间外层 append 把非模型输出推进 `batch.events`）、`startedNotRun`（写完 started 才见到中止、确知没进 execute 的调用，停止收尾据此落"没执行"）、回填收尾轮（`pendingBefore` + `closeBackfilledBatch`，`boundWritten` 为假或起步解析输给中止时不放行）、起步续跑校验与 tools_bound 比对复用 `startTimeline`；Socket 钩子抛错（同日，OPT-261125-1）：`hookFailed`（beforeModel / afterModel / onTurnEnd 抛错 → 先 flush 留痕再 `fail()`，宿主已中止则暂停）与模块级 `socketHookError`（`core.error` 载荷的唯一写法）；可信通道（2026-12-15）：工具输出 `normalizeToolOutput(toModelOutput ? toModelOutput(out) : out)` 后经 `settleToolOutput` 截断片段信任再落盘，模块级 `frameworkResult`（循环自己写的工具结果唯一出口：isError、trust 缺省 system，审批人带理由的拒绝传 principal；`notExecutedResult` 与"结果未知"等都走它），`executeToolCalls` 里只剩含外部原文的失败（`Invalid arguments` / `Tool execution failed`）走 `errorResult` 落 untrusted |
| `loop/pause-code.ts` | 暂停原因码（2026-11-23，AdRate 建议 16）：`PAUSE_CODE_RE` / `isPauseCode`（写入与 `runStatusOf` 读取共用的格式判定；只许收紧不许放宽）、`MAX_TURNS_PAUSE_CODE`（`reins.max_turns`）、`resolveSocketPause(pause)`（Socket 的暂停意见 → `{ interruption, error? }`：补缺省 note；码不合规丢掉、reason 不在闭集按 host，有改正时给出要记的 `core.error` 载荷；永不抛错）、`pauseDetailOf(interruptions)`（→ `run_paused` 的 `{ code?, note? }`）。runLoop 与 TanStack 适配器共用 |
| `loop/run-status.ts` | 会话运行状态（2026-11-15，AdRate 建议 11 / 12）纯函数：`RUN_MARKER_TYPES`（tools_bound / run_paused / run_ended，store-pg 绑参数用）、`lastRunMarker(events)`、`awaitingOf({ timeline, pending, tools })`（暂停时等外部答复的调用，以时间线 pending 为准，只产出 approval / client_tool，找不到事件跳过不抛）、`RunStatus` 八态与 `runStatusOf({ held, lastMarker, registry? })`（held 优先 → 无标记 idle → 过注册表 upcast + 形状守卫，读不出 / 不合规 unknown）；形状守卫走 `run-marker.ts`；`lastModelOutputSeq(timeline)`（最后一条模型输出——thinking / text / tool_call，replay 的 `isModelOutput`——的 seq，没有为 0）与 `needsTurn(timeline)`（最后一条 run 标记是带 marksEnd 的 tools_bound，或有晚于最后一条模型输出的 `core.user_message`；system_note 与 ext.* 不算），2026-12-07 加，server 叫醒判定用；"带 marksEnd 的 tools_bound"与 `runStatusOf` 判 interrupted 共用内部 `isUnfinishedStart` |
| `loop/run-marker.ts` | run 终结标记载荷的形状守卫（2026-12-07 从 `run-status.ts` 抽出）：`checkRunPaused`（reason 闭集、stopped 只许 true、awaiting 逐条、code 过 `isPauseCode`，note 是字符串才带；stopped 时带 `stoppedBy`——字段合法取字段，缺失或非法按 note 推 host / user，2026-12-15；老日志读侧兼容：awaiting 仍接受 `kind: "subagent"` 的旧形状并照实带出，`subagents` 键不校验也不带出）/ `checkRunEnded`。`runStatusOf` 与 `transcriptOf` 共用；**不进公开导出**（`loop/index.ts` 不转出） |
| `loop/stop.ts` | 停止与重放判据（2026-11-05）：`RunStop`（停止原因，`name` 判据）/ `isStopReason` / `isStopped`、`isReplayable(tool)`（`replayable ?? risk === "low"`）、`startedToolCallIds(timeline)` / `toolStartedAt(timeline)`（toolCallId → started 的 `at`）、`outcomeUnknownText(tool, at)`（"结果未知"完整文案：工具已知且不可重放才缀开始时间，2026-11-09）/ `withStartedAt(text, at)`（纯拼接）、`StopBy` / `STOP_BY` / `stopByOf(reason)`（停止来源 user / host / parent / cascade 与归一，2026-12-15）、`stopTextsOf(reason)`（按停止来源取收尾文案与 note：host 换中断口径、parent 换"派出它的会话停的"、cascade 只换 note），以及模型可见文案 `PARENT_STOPPED_NOT_EXECUTED_TEXT` / `PARENT_STOPPED_IN_PROGRESS_TEXT`、 `STOPPED_NOT_EXECUTED_TEXT` / `STOPPED_IN_PROGRESS_TEXT` / `INTERRUPTED_NOT_EXECUTED_TEXT` / `INTERRUPTED_IN_PROGRESS_TEXT` / `OUTCOME_UNKNOWN_TEXT` 与 `STOPPED_NOTE`；runLoop 与 TanStack 适配器共用。另有只给 runLoop 用的收尾文案：`MODEL_FAILED_NOT_EXECUTED_TEXT` / `MODEL_INTERRUPTED_NOT_EXECUTED_TEXT`（响应半途失败 / 被中止，#13）、`OUTPUT_LIMIT_NOT_EXECUTED_TEXT`（输出触顶时响应最后一块的调用，OPT-261125-2；与调用同批落）、`HOOK_FAILED_NOT_EXECUTED_TEXT` / `BEFORE_TOOL_FAILED_TEXT` / `AFTER_TOOL_FAILED_TEXT`（Socket 钩子抛错，OPT-261125-1） |
| `loop/state.ts` | run 状态：`pendingToolCalls`、`computeConfigHash` / `computePendingDigest` / D4 的 `computeModelDigest` / `computePendingToolsDigest`（SHA-256）、`serializeRunState` / `signRunState` / `verifyRunState`（HMAC-SHA256 + 常数时间比较）、`validateResume`（状态带两个 D4 摘要且调用方给了 model / tools 时只比模型与 pending 工具定义，否则按 configHash）与 8 种 `RunStateError`；两个摘要在场即追加进签名材料；`pausedStateOf(event)`：调用方传最后一条 run 标记（`lastRunMarker`；其后只有 run 之外的消息不影响），若是带合规 `state` 的 `run_paused` 就返回它，否则 undefined（不抛、不验签），server 补发的真源 |
| `loop/static.ts` | `resolveSocketContributions`（P1 起 **async**，各 Socket 依次 await 而非并发）：宿主工具 + 各 Socket 静态工具（同名宿主优先）、系统提示按注册顺序拼接；每个 Socket 拿自己的一份 `SocketSetup`，`tools` 是到它为止已并入的工具表快照、同一 Socket 的 `tools` / `systemPrompt` 两次解析共用同一对象（2026-09-22，lazy-tools 收 MCP 工具靠它）；循环起步与 server 预校验共用，configHash 才对得上。`ContributionConfig` 含 `projection`，`SocketSetup.autoTruncates` 取 `chainEnforcesTarget(cfg.projection?.strategies)`（2026-12-16；runLoop 传整个 cfg、server 预校验展开 `...agent` 自动带上，TanStack 适配器手动转交投影链）。配置带 `signal` 时（只有 runLoop 起步带，2026-11-30 BUG-261125-2）放进 `SocketSetup.signal`，并在调每个 Socket 前 `throwIfAborted`（已中止就不再对后面的服务器发起握手） |
| `loop/race-abort.ts` | `raceAbort(start, signal)`（2026-11-30，BUG-261125-2）：异步工作与中止赛跑，起步前已中止不调 `start`、进行中中止立即判中止不等、`start` 失败时 signal 已中止也判中止否则原样抛；输掉的 promise 的 rejection 接住。只给 runLoop 起步解析用，不从 `loop/index.ts` 导出 |
| `loop/tools-bound.ts` | P1 纯函数：`lastToolsBound`、`diffToolNames`、`renderToolChangeNote`（给模型的英文文案；一侧超 20 件只列 20 个 + 总数，第二参是优先档，前档先列）、模块内 `toolMentionTiers`（时间线里出现过的工具名分两档：调用过 / tool_reference，模型可见文本与入参值里的整词；跳过以前的变化说明）、`toolsBoundDrafts`（起步要 append 的 `tools_bound`——`marksEnd` 只有 runLoop 传——+ 有增删时的 `system_note(kind=host, meta.toolsChanged)`）；runLoop 与 TanStack 适配器共用，两处文案与判定不分叉 |
| `loop/tools.ts` | 工具纯函数：`defineTool`（擦类型以便放进 `Tool[]`）、`toolSpecOf`（刻意单参，`map(toolSpecOf)` 多一参会吃下标）、`deferredToolSpecOf(tool, deferred)`（L1）、`isContentPart`（片段形状唯一真源：text（`trust` 缺省或四档之一，非法值不合规）/ image / video / audio / tool_reference；runLoop 输入校验也调它；图片 mime 走 `SUPPORTED_IMAGE_MIMES` / `isSupportedImageMime` 白名单）、`normalizeToolOutput`（string / ContentPart[] / {content,isError} / undefined / 其余 JSON；只差 mime 的图片逐段换成 `unsupportedImageText`）、`errorMessageOf`、`isClientTool`（没有 execute 或 `side: "client"`；执行工具批与 `awaitingOf` 共用）；图片引用形态调 `isImageRef`；`toolResultTrust(tool, isError)`（工具资格，只对成功结果）、`settleToolOutput(tool, result)`（可信通道，工具输出的信任边界、真源索引：`capTrust(资格 ?? "untrusted")` → `normalizeTrust`，返回该落的事件 trust 与片段；runLoop 与 TanStack 适配器共用）、`quoteToolName(name)`（框架文案回显模型给的工具名的唯一写法：截到 64 字符再 `JSON.stringify`；core 循环、brain approval / halt-on-failure、TanStack 共用） |
| `loop/run-status.test.ts` | 会话运行状态（AdRate 建议 11 / 12）：每个出口恰好一条终结事件的不变式、`run_paused` 的 `awaiting` / `stopped`、老事件的 `run_paused.subagents` 不校验不带出、`runStatusOf` 八态分类与读侧守卫、`lastModelOutputSeq` / `needsTurn` 逐格，全部假模型 |
| `loop/legacy-subagent.test.ts` | 读侧兼容：asTool 移除前写下的日志，夹具全部手写原始事件（删除前后都须通过）。合规老载荷（awaiting 含 subagent、带合规 `subagents`）→ `checkRunPaused` 合规、`runStatusOf` 判 paused 并带出旧形状；不合规的老 `subagents` 也判 paused（有意放宽）；`transcriptOf` 不出 unreadable；老父会话里挂着、工具已不在表里的 asTool 调用：新输入的 run 落"结果未知"（不缀时间）后照常问模型、停止收尾落同一句、起步沿用凭据时不再带出 subagent 条目、带老 state 续跑 `config_mismatch` 一条不写 |
| `loop/start-abort.test.ts` | 起步解析接中止（BUG-261125-2）：`raceAbort` 四态（无 signal / 起步前已中止不调 / 进行中中止不等 / 失败未中止原样抛、中止后失败无 unhandled rejection）；`resolveSocketContributions` 把 signal 交给每个 Socket、不带时 setup 无此字段、已中止不再调后面的；runLoop 挂住不返回的 Socket + 中止 → 只写 `run_paused`、不问模型；非续跑 input 照写再暂停；续跑时解析输给中止一条不记、这次暂停沿用上一次审批暂停的状态（逐字相同）且用它能续跑；停止收尾 run 不调贡献函数、Socket 工具按工具未知收尾（不缀时间）而宿主工具照缀 |
| `loop/content-part.test.ts` | `isContentPart` 文本片段的 `trust`（缺省或四档之一合规、非法值不合规）、视频 / 音频边界（mime 前缀、`durationSec` 为 0 / 负 / NaN / Infinity / null）、image mime 白名单（内联与引用）、`normalizeToolOutput` 对媒体片段的归一与白名单外图片的逐段替换；runLoop 输入侧的同组边界在 `run-loop.test.ts` |
| `loop/trust-channel.test.ts` | 可信通道经 runLoop 的落盘形状：工具输出边界（`resultTrust: "system"` 的工具返回"system 文本 + 显式 untrusted 文本"→ 事件 untrusted、第 0 段仍显式 system；没资格的自报 system 被截；`toModelOutput` 过同一道校验与截断；isError 不享受资格）；afterTool 原样透传 / 新建文本改写 / 成功改失败并追加低信任段 / 图片引用换占位后的落盘形状；框架结果的 trust（停止、block、审批拒绝无理由 system 与有理由 principal、工具名回显 `quoteToolName`）；客户端工具回填（不带 trust 按工具声明、片段标低拉到下限，宿主显式 trust 优先、标高片段不截） |
| `loop/deferred-tools.test.ts` | L1 在 core 的用例：`renderToolReference` 写法、`normalizeToolOutput` 认引用段、估算按展开文本算、`BeforeModelPatch.deferredTools` → `ToolSpec.deferLoading` 的接线（不在表的名字忽略、后一个 Socket 整体替换、没给就沿用） |
| `loop/retry.ts` | 瞬断判定与退避（结构化优先）：`ModelCallFailure`（outcome 形态带降级层给的 `retryable?`）、`statusFromMessage`（文案开头的三位数字或 "status 503" 写法）、`isTransientFailure`（outcome 形态有 `retryable` 只按它定；其余：永久错误 → SDK 连接类名 → `x-should-retry` 头 → 状态码 408/409/429/5xx 与 SDK 同策略 → `code` 精确匹配 → 关键词兜底，裸数字不匹配、不认自家降级层措辞）、`backoffDelayMs`（base×2^(n−1) 封顶）、`defaultSleep`、`resolveRetry`。 |
| `loop/handoff.ts` | `handoffOpeningDrafts(intent, handoffEvent, timeline)`：交接新会话的开场草稿（摘要说明 → `intent.opening` → 触发消息），发起者如实记——摘要记 `intent.by`（缺省 model）；触发消息给了 `intent.triggerEventId` 就**按事件引用**（可信通道）：在旧会话完整历史里找那条 user_message，只复制它的文本片段（落盘形状原样、含各段 trust）与 actor / trust，provenance 是 `HANDOFF_REUSED_SOURCE` + 原事件 id（不与摘要共用来源，见「信任与呈现」source="you" 一条），不带媒体；没给 id、找不到或没有文本片段时记在 `intent.by` 名下、单段、trust 按 actor 缺省。不再按文字反查；`HANDOFF_PROVENANCE_SOURCE` / `HANDOFF_REUSED_SOURCE`。runLoop 与 TanStack 适配器共用 |
| `loop/fork.ts` | `forkSession(log, { fromSessionId, atSeq, toSessionId? })`：薄封装 `EventLog.fork`，只负责缺省新会话 id；`forkPointOf(timeline, toolCallId)`（2026-12-08，brain forks 用）：toolCallId 匹配的最后一条 tool_call 往前越过连续的模型输出（`isModelOutput`），返回再前一条事件的 seq，找不到或前面没有事件为 undefined，非壳元素跳过 |
| `loop/media-refs.ts` | 图片引用形态（2026-11-24，AdRate 建议 17）：`isImageRef`（形状真源）、`mediaRefsOf`（本会话图片引用集合，与 fetch_blob 的外溢集合分开）、`blobUsableBy`（归属：本会话的 blob 或已图片引用过）、`checkImageRefs`（写入校验，统一 `imageRefNotFound` 一句、先归属后 mime、存储错误原样抛；`metaOnly` 给 server 预校验，有 `stat` 用 `stat`、不进缓存）、`hydrateImageRefs`（换回内联，只有 not_found 留引用）、`bytesToBase64`（分块 btoa）；内部（`loop/index.ts` 列名导出时不带）：`readBlobs` 并发池（上限 `BLOB_READ_CONCURRENCY` 16、去重、allSettled、返回非对象当 not_found、base64 在池内编）、`prefetchImageRefs` / `judgeImageRef`（校验两步，runLoop 工具结果逐段用） |
| `loop/media-refs-concurrency.test.ts` | 并发读取（AdRate 建议 18）：带延迟的计数存储测在途峰值与耗时 < 2D、去重、按片段顺序报第一个问题、返回 null 当 not_found、同步抛错不冲出池子、metaOnly、换回错误按视野顺序、合批入口、工具结果预读与瞬断只读一次 |
| `loop/media-refs.test.ts` | 形状、base64 往返、等价、只换视野内、缓存（多轮 + 重试）、取不到三种、三入口统一文案、工具结果覆盖面、fork、外溢 blob 当不了图片、v2 |
| `loop/output-limit.test.ts` | 输出触顶（OPT-261125-2）：前面完整的照常走管线、最后一个紧挨调用落"触顶没执行"（先于 Socket、与调用同批）且模型下一轮看得见；只有一个且要审批时不问人不暂停；fetch 版（原文字符串）与 pi 版（补全的半个对象）两种形状；非 length 回归；length 无调用；批中途被中止时触顶的照样收尾、续跑只补跑中间那个 |
| `loop/held-call.test.ts` | 压着最后一个调用（BUG-261212-3）：收尾那次 append 失败时调用与回执要么都在要么都不在、新 run 执行 0 次；各结局日志形状（length 单个 / 前面有完整调用、`[call A, text] + length` 照常执行、aborted 非停止与用户停止两种口径、error 同批、流抛错两个调用、afterModel 抛错与 length / aborted 组合不落第二条结果、正常结局回归）；重试判据（压着的调用计一次输出、第一个调用放出失败不再重试）；放出那次 append 失败（正常结局以 `run_ended(error)` 收口、写库期间用户停止走暂停、压着 A 时 B 到达放出 A 失败 B 从未落盘） |
| `loop/socket-hook-errors.test.ts` | Socket 钩子抛错（OPT-261125-1）：五个钩子各自的落点、`core.error` 载荷（phase / socket / socketName / toolCallId）、模型可见文本不带原文、抛错者之后的 Socket 不再问、批准盖不过 beforeTool 抛错、afterTool 抛错不落原结果、续跑补齐后的 onTurnEnd 抛错；宿主已中止时按中止处理（beforeTool / afterModel / beforeModel / onTurnEnd）；每个钩子都验"抛错后再起一个 run 正常进行"与每个 run 恰好一条终结事件 |
| 测试 | `run-loop.test.ts` 覆盖三轮端到端 / 日志可回放 / 确定性 / Socket 五钩子与静态贡献 / 审批暂停续跑 / 工具各类失败与客户端工具 / 错误·中止·maxTurns·handoff / 瞬断重试 6 例 / 带 `sessionId` 键的结论一律拒且一条不写 / 上线前审查修复 3 例 / R1·R2 / input 草稿数组 15 例（按序一次写入、十二类拒绝不落日志——含未登记 ext.* 与 core 载荷畸形、四种旧形态回归、数组里回填客户端工具结果并续跑）、起步少读全历史（OPT-261212-1：计数型 EventLog，普通 run 与续跑 run 到第一轮为止各读 2 次）；`batch.test.ts` 覆盖 `ctx.batch`：六种结果路径都登记、beforeTool 只见前面的、审批 / 客户端挂起进 held、补跑批预置上次结果与宿主回填、批中途中止，及 `toolBatchOf` 纯函数（运维事件夹在输出中间不切段、跨批取第一批）；回填收尾轮（BUG-261212-5：补齐最后一项先 onTurnEnd 再拉 pullInput 再问模型、Socket 判 stop 不再问模型、部分回填走原补跑段、投影期间用户停止不进 onTurnEnd、非停止中止照样收尾或在顶部暂停、写 tools_bound 之前被非停止中止不收尾）；`ToolBatch.events`（BUG-261212-6：模型轮不含 beforeModel 注入、补跑批不含起步写的事件、回填收尾批为空、截断回执在内）；`run-state.test.ts` 覆盖跨进程暂停恢复与 fail-closed 校验（含 D4：加别的工具 / 改提示放行、pending 工具或模型变了拒、旧状态兼容、伪造或剥掉新摘要验签失败；`run_paused.state` 与 `RunResult.state` 逐字相同且从日志取出可续跑、停止收尾 pending 为空、maxTurns 与宿主中止两个出口从日志取出可续跑、`pausedStateOf` 四种 undefined）；`stop.test.ts` 覆盖停止收尾（各暂停出口 × 停止 / 非停止——含 beforeModel 期间被中止不问模型、等审批与客户端工具也收尾、started 的落结果未知、有 started 的可重放调用落做了一半、批中途停止不进 onTurnEnd、连接阶段中止暂停；停止落在写 `tool_started` 的 await 里不执行、落"没执行"，非停止中止留 pending 由下个 run 落"结果未知"，BUG-261212-1）与不重放（真进程死亡后续跑不执行、只读与 `replayable` 照旧重放、工具不在表、感知 signal 的写工具被掐断、started 不切批）；`pull-input.test.ts` 覆盖 `pullInput`：第 2 轮拉到的落在 tool_result 之后、beforeModel 说明之前且模型可见、空数组回归、补跑轮与触顶不拉、自然收尾不再拉、重复返回照写、拉取期间中止 / 停止不写（含回调因中止 reject、中止时返回值不合规，都按中止暂停）、回调抛错 fail-open（含 String() 会抛的值）、八类不合规以 error 收口一条不写、`ctx.timeline` 与拉取前日志逐条相同、返回空数组与不传 `pullInput` 日志逐字相同（server 一律装 pullInput 的对照）、`checkPulledDrafts` 的 label 只换三句开头、壳字段不合规的文案与起步 input 一条不写；`retry.test.ts` 覆盖瞬断判定、退避、可中止 sleep；`fork.test.ts` 覆盖轮边界分叉、切在 tool_call/result 之间、越界拒绝，及 `forkPointOf`（单调用、同轮多调用同一分叉点、thinking 与 text、同 id 取最后一条、撞 id 改写成 `reins_…`、找不到与前面无事件、非壳跳过、重试留下的 `core.error` 恰在分叉点、beforeModel 说明在内而 afterModel 与工具阶段事件不在）；`upcast-on-read.test.ts` 覆盖循环读日志时升级与不认识的 ext.* 拒绝；`tools-bound.test.ts` 覆盖工具表变化说明文案（一侧 ≤ 20 件与旧文案逐字一致、超 20 件只列 20 个且出现过的排前、分档含调用 / tool_reference / 整词且子串不算、入参按值扫与思考 / 整理摘要、来回过期恢复时真调用过的不被凑数名字挤掉、不超 20 或关闭时不扫时间线、`meta.toolsChanged` 完整）；`pause-code.test.ts` 覆盖 Socket 暂停带码（载荷 / 实时中断 / `runStatusOf` 三处同一个码）、不带码、码不合规或 reason 不在闭集时照常暂停并记一条非终结 `core.error`（码不进时间线）、`maxTurns` 的内置码、用户停止盖过 Socket 意见（码不合规时也是停止暂停）、非停止中止落在工具批中途 + 不合规码仍是带 pending 的暂停、带码与不带码签出的状态逐字相同、`isPauseCode` 边界表与读侧守卫 |

### `replay/` — 回放（T15）

| 文件 | 职责 |
| --- | --- |
| `replay/index.ts` | 汇总导出 event-shell / replay / session-search / transcript |
| `replay/replay.ts` | `replayTurns(timeline, opts)`：按**模型输出类型**（不按 actor）切轮，对每轮请求前的日志前缀重跑 `project`，给出 `visible` / `stats` / `output` / `aftermath` / `usage` / `diverged`；导出 `isModelOutput` |
| `replay/event-shell.ts` | `isEventShell(x)`：对象 + 字符串 type + ≥ 1 的整数 seq（比注册表 `assertBase` 宽得多，只为能按类型分流、按 seq 定位）；`transcriptOf` 与 fork 的 `forkPointOf` / `branchReplyOf` 共用 |
| `replay/transcript.ts` | `transcriptOf(raw, { registry? })`（2026-12-07，Staffcraft 建议 1）：存储原始行 → `{ rows, skipped }`。四步：壳检查（认不出的计 skipped）与白名单（user_message / model_text / tool_call / tool_result / approval_request / approval_decision / handoff / run_paused / run_ended，以及 kind host + provenance 来源 handoff 的交接开场摘要；其余静默跳过）→ 白名单内过注册表 + 按类型核最小字段（不复用写入侧 `isContentPart`），失败落 `unreadable` → 按连续模型输出分轮（与 `replayTurns` 同口径），同轮调用合一行 `tools`，按 toolCallId 栈配对审批与结果（孤儿结果自成一行）→ 用户消息（actor / source 原样）、回复、交接转出 / 转入、run 结局（error / stopped / paused，done 与 handoff 不出行）。调用状态按序判 denied（最后一条结论是拒绝）→ ok / error（error 带结果首行，截 `TRANSCRIPT_NOTE_MAX` 200）→ awaiting_approval → pending；永不抛错 |
| `replay/session-search.ts` | 会话关键词搜索（2026-12-12，AdRate 建议 22）：`sessionSearchQueryProblem`（字符串、无首尾空白、非空、无孤立代理、≤ 200 码点、无 C0 控制字符与 DEL）；`queryMatchIndex` / `textMatchesQuery`（只把 A–Z 折成小写再 `indexOf`，长度不变、下标即原文下标）；`searchSnippetOf(text, query, radius = 60)`（按码点前后各取 radius、不切开代理对、越界加 "…"，没匹配取开头）；`sessionSearchLikePattern`（`JSON.stringify(query).slice(1, -1)` 再转义 `\ % _`、两端 `%`）；`searchHitOf(raw, query, { registry? })`（类型在 `SEARCH_EVENT_TYPES` 且单行 `transcriptOf` 出 message / reply / handoff_out、文本匹配）；扫描驱动 `scanSessionSearch(opts, fetch)`（校验入参——会话数 ≤ `SESSION_SEARCH_MAX_SESSIONS` 5000、去重、查询、maxHits / scanBudget、`after` 解码，不合规一律 `StoreError("invalid_argument")`；每批前查中止；逐条确认；`next` 是 `JSON.stringify([at, sessionId, seq])`，超 1024 字符不给）；通用参考实现 `searchSessionEvents(log, opts)`（首次取批时整段读每个会话、JS 预筛、按全序排好，之后按位置切片；会话 id 按码点比较的内部 `compareCodePoints`） |
| 测试 | `replay.test.ts` 覆盖三轮逐字一致、审批暂停期间事件归属、已有 compaction 时 diverged 判定、空时间线、E1 的按输出类型切轮；`transcript.test.ts` 覆盖白名单与 skipped、交接开场与 pin、升级失败 / 形状不合规落 unreadable、v1 升级、旧图片 mime、actor / source（含老日志的 `subagent.task`）、分轮与夹在中间的回复、跨暂停配对、重复 id 栈、孤儿结果、五种状态与首行截断、读不出的结果、run 结局三种与 TanStack 形状、与 runLoop 集成、`user_message.meta` 不进抽取；`session-search.test.ts` 覆盖查询校验各分支、ASCII 折叠 / 非 ASCII 不折叠 / 中文 / 会变长的 `İ` 下标、片段按码点截取、LIKE 模式与超集性、`searchHitOf` 三类与其余类型 / 读不出、`SEARCH_EVENT_TYPES` 与行种类一致、扫描停在命中上 / 扫描额度按候选计且每批不超剩余 / 短批末条凑满判到底 / 超长 id 不给 next / 后端多给截到 limit，并对内存版跑 `sessionSearchConformance`、码点序与读到一半中止 |

### `testing/` — 一致性套件与脚本化降级层（T5，独立入口）

| 文件 | 职责 |
| --- | --- |
| `testing/index.ts` | `@reinsjs/core/testing` 入口 |
| `testing/harness.ts` | 只要 `{ describe, it }` 的最小 `TestHarness`，自带 `assert` / `assertEqual` / `assertThrowsCode` / `collect`，不绑任何测试框架 |
| `testing/event-log.ts` | `eventLogConformance`：契约用例（seq 连续性与原子性、同 seq 真并发 append 恰好一条落地、区间读与读到末尾的大边界、tail、会话隔离、副本语义、可选壳字段 / 非 ASCII 大载荷 / 非当前 schemaVersion / ext.* / 文本片段上的 `trust`（含经 fork，可信通道）原样往返、fork 五例）+ `makeEvents` / `makeRichEvents` 造数助手 |
| `testing/blob-store.ts` | `blobStoreConformance`：字节/字符串往返、meta、id 唯一、not_found、副本语义（get 回副本、put 存副本）、可选 stat（与 get().meta 相等、未知 id 抛 not_found）、可选 slice（含 Infinity / 2^40 等大边界截断） |
| `testing/memory-store.ts` | `memoryStoreConformance`：缺失返回 null、覆盖写、前缀 list 字典序、非 BMP 字符前缀、delete 幂等、空串与不存在有别；可选 `writeIf` 组（store 有该方法才跑，2026-12-12）：命中生效、内容不符不动、expected 非空但文件不存在、null 对已存在 / 不存在、`""` 与 null 有别、条件删除命中与不命中、同一 expected 并发两次写不同内容恰好一次 true |
| `testing/run-lease.ts` | `runLeaseConformance`（D4）：空会话可占、八个 owner 真并发 acquire 恰好一个赢、别人持有时占不到、同 owner 幂等、renew 三态、release 只删自己、过期后接手 / 原持有者 renew 为 false（ttl 1 ms + 真等 30 ms，因 pg 实现用库时钟，套件不能注入） |
| `testing/scripted-lowering.ts` | `ScriptedLowering`：按剧本逐轮吐草稿、记录每轮 `toRequest` 输入、可注入异常与 capabilities；`say` / `think` / `callTool` 草稿速写 |
| `testing/session-search.ts` | `sessionSearchConformance(t, factory)`（2026-12-12）：后端的 `search` 与同一日志上的 `searchSessionEvents` 逐条一致，另有写死的期望（`SEARCH_FIXTURE_P42`）兜住参考实现；八个用例——全量全序（同 at 不同会话、大小写 / 标点不同的 id、码点序与 UTF-16 序相反的一对 `SEARCH_FIXTURE_WIDE_IDS`、fork 会话）、预筛假阳性剔除、`"` `\` `%` `_` / 非 ASCII 不折叠 / 中文 / 大小写折叠、fork 会话里含 `"` `\` 与非 ASCII、只搜给定集合与空集合、maxHits / scanBudget 四种组合逐页续扫拼回全量、入参不合规七种、已中止；`seedSessionSearchFixture(log)` 造数 |
| 测试 | `testing/conformance.test.ts`：套件自检——每个坏后端只坏一处（丢可选壳字段、先查后写的 append 与 acquire、put 存调用方缓冲区引用、先读让出事件循环再写的 `writeIf`、用 `||` 把空串折成 null 的 `writeIf`），断言对应用例失败、内存实现全过；其余由 `store/in-memory.test.ts` 与 `loop/*.test.ts` 反向验证 |

## 核心流程

### 一、一次 `runLoop` 从起步到四态（`loop/run-loop.ts`）

1. **起步（不写日志）**：`resolveSocketContributions(cfg)`（可异步：MCP 在此握手与 `tools/list`）把宿主工具与各 Socket 的静态工具、系统提示合成整个 run 不变的两份。它经 `raceAbort` 与 `cfg.signal` 赛跑（2026-11-30，BUG-261125-2）：signal 经 `SocketSetup.signal` 传下去，不看它的 Socket 挂住也不等；起步前已中止的 run（停止收尾、宿主收尾遗留调用）根本不解析。输给中止时工具表退回只有宿主工具（同一函数、`sockets: []`），configHash 与续跑摘要按它算，停止收尾里 Socket 贡献的工具按"工具未知"落文案（不缀开始时间、可重放的也落"结果未知"而非"做了一半"）；这种 run 不写 tools_bound（signal 已中止），是续跑（带 resume 或本会话 decisions）的话一条不记、直接走"本轮开始前中止"出口暂停，不是续跑的照常写 input、在循环顶部暂停；`computeConfigHash` 按它们算摘要；`inputDrafts(cfg.input)` 归一成草稿列表并逐条过白名单、actor、三种 core 草稿的载荷最小形状（含纯片段数组），再逐条查注册表（未登记的 ext.* 不能拖到 append 才失败）；`readTimeline` 把整条日志过一遍注册表拿到 `lastSeq`（这份 `startTimeline` 也给续跑校验与 tools_bound 比对用，2026-12-12 起不再各读一遍）—— 以上任一步失败都在写任何东西之前抛。
2. **恢复与审批（校验先于落笔）**：给了 `resume` 就 `validateResume`（形状→会话→签名→configHash→日志不短于状态→pending 对账），`decisions` 逐条确认指向 pending 调用，全过后先 **append 工具表快照**（P1）：一条模型不可见的 `core.tools_bound { toolNames, configHash, marksEnd: true }`，它是每个 run 的第一条（2026-11-15 前移到审批事件之前：进程死在两者之间时最后一条标记不会停在旧的 paused(approval)）；与日志里上一条比对有增删且 `announceToolChanges !== false`（缺省开）则再 append 模型可见的 `system_note(kind=host)` 列出 Added / Removed（一侧超 20 件只列 20 个、报总数，本会话出现过的名字排前；`meta.toolsChanged` 记完整增删），首次 run 不出。随后 append `run_resumed` 与各条 `approval_decision`。起步时 signal 已中止的 run（空闲停止、宿主收尾遗留调用）快照与说明都不写。
3. **落新输入**：`input` 归一后的草稿一次 append（同一 `at`、连续 seq、顺序即宿主给的顺序），哪怕日志里还有未完成的 tool_call —— 顺序由降级层去满足厂商协议，日志不动。写之前记下起步时的 pending（`pendingBefore`）：input 的 tool_result 把它们全部补齐（且写过 tools_bound、起步解析没输给中止）时置回填收尾标志，只对第一次迭代有效。
4. **每轮开头**：若 `signal.aborted` 立即 `pause("host")`（先于读时间线、投影与补齐 pending，不问模型的 run 不触发阈值整理；`pause` 内若中止原因是 `RunStop` 先把 pending 收尾成 isError 结果，所有暂停出口同一处；例外：第一次迭代要做回填收尾且中止不是用户停止时放行，投影仍可能写一条阈值整理）→ `pendingToolCalls` 非空则先 `executeToolCalls` 补齐（计入 `ctx.budget.toolCalls`）、再走一次 `endTurn` 收尾（R2）→ 否则若是回填收尾轮：`toolBatchOf(timeline, pendingBefore)` 预置原批、`resumed = true`，用户停止则暂停，否则挂上批、`endTurn`，有结局返回、没有就 `continue`（本迭代不执行工具、不拉 `pullInput`、不问模型）→ 否则检查 `maxTurns` → `turns++`。
5. **投影与钩子**：`project(timeline)` 得到 view 与 `emitted`；emitted 先 `log.append` 再问模型（模型可见 ⟺ 已记录）；各 Socket 的 `beforeModel` 顺序合并补丁，其间 `ctx.emit` 的草稿 `flush` 落库并（非运维类型）并进本轮视图；落库后再查一次 `signal`，已中止即 `pause("host")`（note "host aborted before the model request"，OPT-261208-1：不看 signal 的自写降级层也不会被问到）。某个 `beforeModel` 抛错：不问模型，`hookFailed` 先落已 emit 的痕再以 `run_ended(error)` 收尾（处置表见核心设计决策「Socket 钩子抛错」）。
6. **问模型（重试循环）**：每次尝试重新 `toRequest` + `stream`，草稿逐块 append 并 yield——tool_call 例外：最近一个先压着（`heldCall`，压下即计一次 `attemptOutput`），下一块输出到达时与它同批或先单独放出，正常结局在流结束时单独落（仍在 try 里，写失败与流抛错同一出口），length / aborted 留到循环后与回执同批落，error / 流抛错并进失败出口的同一次 append（宿主已中止的暂停出口同理，用户停止也在这次落停止口径）；失败时按 `retry.isTransient` 与"本次尝试 `attemptOutput === 0`"共同决定是否重试，要重试就先记一条 `core.error(willRetry)` 再退避；不重试则 `fail()` 返回 error 态——但宿主已中止的（连接阶段被掐，fetch 抛的是 `signal.reason`）走 `pause("host")`。
7. **收尾**：模型输出收完即挂上本批（`liveBatch`）→ 还压着的调用与回执同一次 append（length 落 `OUTPUT_LIMIT_NOT_EXECUTED_TEXT` 并记 `truncatedCallId`，aborted 落中断 / 停止口径；回执进 `batch.results`、不进 `modelEvents`；这次 append 失败照旧抛出生成器，同批不留 pending）→ `afterModel`（抛错则本次响应的调用落 `HOOK_FAILED_NOT_EXECUTED_TEXT` 后以 error 收尾，已有回执的跳过）→ `executeToolCalls` 处理本轮 tool_call → append `budget_usage`（带 `contextEstimate`：本轮真正送出视图的估算，含 beforeModel 期间注入的说明 / 快照）→ 有中断、或工具批中途被用户停止或其它中止（批里还有没落结果的调用），则按 `pauseReasonOf`（审批 > 预算 > 宿主）暂停（跳过 onTurnEnd，补跑路径同理）→ 否则 `endTurn`：第一个给意见的 Socket 决定（某个 `onTurnEnd` 抛错即以 error 收尾，不按"无意见"往下问） continue / stop / pause / handoff（pause 经 `resolveSocketPause` 变成一条中断；意见里有不合规处先记一条非终结 `core.error` 再照常暂停），handoff 时旧会话记 `core.handoff`、新会话写入 `handoffOpeningDrafts` 给的 `system_note(摘要) + intent.opening + user_message(triggerMessage)` 三段开场（发起者如实记，见文件清单；开场只写日志、不 yield——runLoop 只产出本会话的事件），再在旧会话落 `run_ended(handoff)`，最后回调 `onHandoff`；stop 落 `run_ended(done)`。每个出口恰好一条终结事件（2026-11-15），生成器抛错不补写。

### 二、单次工具调用的处置顺序（`executeToolCalls`）

0. 输出触顶的响应里最后一个调用（`truncatedCallId`，OPT-261125-2）：回执已在问模型段与调用同批落下（2026-12-12，BUG-261212-3），这里只跳过，不经 Socket / 审批 / 校验 / afterTool。
1. 从时间线预扫 `approval_decision` 与 `approval_request`（已批的按批的办，已问过的不重复问）与 `tool_started`；有 started 无结果、工具不可重放（或不在表里）的直接落"结果未知"，不再执行（D2）。
2. 已有"拒绝"决定 → 直接 `tool_result(isError)`（`frameworkResult`：无理由 `Approval denied` 是 system，带理由整条 principal）。循环自己写的结果（停止、拦截、未知工具、结果未知等）一律经 `frameworkResult` 落 system，只有入参校验失败与执行抛错落 untrusted。
3. `beforeTool` 链：`rewrite` 替换入参后继续问下一个（后续钩子看到改写后的 args），`block` / `defer` 即定；已批准的调用遇到 `defer` 只是略过，后面的钩子仍可 `block`。某个钩子抛错按 block 收口：`ctx.emit` 一条 `core.error` 再落 `BEFORE_TOOL_FAILED_TEXT`（批准也盖不过）；宿主已中止时改为 break、本调用留作 pending。
4. 未知工具 → isError（`Unknown tool: <quoteToolName(name)>`）；**`tool.validate` 在审批之前**（R1），校验不过直接 isError，不惊动审批人。
5. 审批判定：Socket 的 `defer`，或工具自己 `needsApproval` 且无 Socket 做主（`BUILTIN_APPROVAL_POLICY`）→ append `approval_request`（若没问过）并记一条 approval 中断。
6. 无 `execute` 或 `side: "client"` → 记 `client_tool` 中断等宿主回填。
7. 不可重放的工具先 append `tool_started`，写完再查一次中止（写库的 await 期间到达的中止，BUG-261212-1）：中止就登记进 `startedNotRun` 并 break，不执行；`execute`（不可重放工具在中止后抛错落"结果未知"）→ `normalizeToolOutput`（有 `toModelOutput` 时校验它的产出）→ `settleToolOutput` 按工具资格截断片段信任、整理成落盘形状 → `afterTool` 可整条替换（看到的已是落盘形状，`createEvent` 落盘前按最终内容再整理一遍）（某个抛错：`core.error` + 结果换成 `AFTER_TOOL_FAILED_TEXT`，后面的 Socket 不再问）→ `settle()` 先 flush 钩子留痕再 append 结果（每条结果路径都走 settle，留痕永远在结果之前）→ 若宿主已中止则跳出，余下调用留作 pending。

### 三、append 与 seq 乐观并发（`loop/run-loop.ts` 的 `append` + `store/in-memory.ts`）

1. 循环内的 `append(drafts)` 是**唯一**分配 seq 的地方：`lastSeq + 1 + i`，同一批共用一个 `at` 与各自 `newId(at)`（草稿在 `preIds` 里登记过预生成 id 的用它，落盘成功即删）；挂着 `liveBatch` 时把其中非模型输出的事件推进 `batch.events`——`batch.events` 只在这里推进。
2. `EventLog.append` 整批先校验（同会话、seq 从末尾 +1 连续）再落盘，任何一条不合即 `StoreError("seq_conflict")` 且整批不写。
3. 于是并发写入者不会静默交错，而是有人拿到冲突 —— 这就是全部的乐观并发控制，SQLite / PG 后端各自用主键唯一约束实现同一语义。

### 四、读时 upcast（`store/read-timeline.ts` + `events/registry.ts`）

1. `readTimeline(log, sessionId, { registry })` 逐条 `registry.read(raw)`：先 `assertBase` 校验壳字段（trust 必须在场，trust / parentId / provenance / replay 的形状走 `draftShellProblem`，与写侧草稿校验同一判定），再查 type，再从 `schemaVersion` 逐级跑 upcaster 到当前版本。
2. 未登记 type、比本地更新的版本、断掉的升级链、抛错的升级函数都抛 `SchemaError`，绝不返回半个事件；日志文件永远存写入时的版本，不做原地迁移。

### 五、投影管线（`projection/project.ts`）

1. `project()` 先校验时间线按 seq 严格升序，算出 `reserveTokens`（缺省窗口 15%）、`overheadTokens`（缺省 `contextOverheadOf(timeline)`：上一请求真实上下文 − 当时估算，系统提示 / 工具表等估算不含的部分；负数或非有限数拒绝）、estimate、registry、now、newId。
2. 逐个策略执行，每个策略拿到新构造的只读 `ProjectionContext`（含完整时间线快照与 `nextSeq()`），返回 `{ events, emitted? }`。
3. 默认链四步：`visibilityFilter` 剔运维事件与 `ext.*` → `foldCompactions` 按 compaction 隐藏区间并把摘要插到区间位置 → `reinjectPins` 把幸存 pin 挪到摘要之后 → `budgetTruncate` 过触发线时按轮裁前缀到回落线以下并新造阈值 compaction。
4. 汇总 `stats`：`estimatedTokens`、`targetTokens`（`contextLimit − reserveTokens`，真实上下文口径）、`overheadTokens`、`overBudget`（裁到只剩最后一轮，估算 + 开销仍超）与逐步 before/after 计数；`emitted` 交给循环 append。
5. 兜底"要不要裁、裁到哪"与 `overBudget` 都按 `estimateBudgetOf(budget)`（= 目标 − 开销）比估算，与感知读数同一口径（2026-10-30：此前只比估算，感知报 ≥85% 兜底却不折）。

### 六、fork（`loop/fork.ts` + `store/in-memory.ts`）

1. `forkSession(log, { fromSessionId, atSeq, toSessionId? })` 缺省用 `uuidv7()` 生成目标会话 id。
2. `EventLog.fork` 复制 `[1, atSeq]`，**保留原 id 与 seq，只换 sessionId**，以维持 `parentId` / `pinsKept` / 清单里的 seq 引用；目标会话必须为空，`atSeq` 越界报 `out_of_range`。
3. 若切点落在 `tool_call` 与 `tool_result` 之间，新会话首轮会把那次调用当作 pending 重新执行 —— 有副作用的工具请切在轮边界。
4. `forkPointOf` 给"发起这次调用的那一轮之前"的切点（brain `fork` 用）：前提是一轮模型输出在日志里连续——runLoop 逐块 append、重试只在零输出时发生、afterModel 与工具阶段事件都在输出之后；TanStack 适配器路径不保证（brain fork 在该路径运行期拒绝）。

## 核心设计决策

- **时间线只 append，seq 由写入方分配** — `EventLog` 没有 update / delete，压缩、外溢、交接一律以追加事件表达；seq 由 `runLoop` 分配、日志只校验"同会话且从末尾 +1 连续"。为什么：这一条约束同时给出排序真源与乐观并发闸，并发写入者必有一方拿到 `seq_conflict` 而不是静默交错。边界：调用方必须自己保证不跨会话混批，跨进程写同一会话时冲突要靠重读时间线重试。
- **模型可见 ⟺ 已记录** — 投影策略可以新造事件（目前只有阈值 compaction），但必须经 `ProjectionStep.emitted` 交给循环 append，且循环在问模型之前先落库；`beforeModel` 里 `ctx.emit` 的草稿同样先落库再进本轮视图。为什么：这是宪法二在代码里的可执行形式，也是 `replayTurns` 能只凭日志重算每轮视图的前提。边界：Socket 用 `patch.events` 整体替换视图的部分不落日志，因此回放不可重算（`replay.ts` 里如实声明）。
- **读时升级、fail-closed（P9）** — schema 版本登记在 `EventSchemaRegistry`，`read()` 对未登记 type / 未来版本 / 断链 / 升级函数抛错一律 `SchemaError`；`register()` 在登记期就要求 1..n−1 的升级函数齐备。为什么：宁可启动或读第一条时炸掉，也不要读到一半发现日志半新半旧。边界：只校验壳字段，payload 形状由写入方与升级函数负责。
- **暂停是显式返回值，状态只含引用** — `SerializedRunState` 只有 sessionId、lastSeq、pending 调用 id、configHash、pendingDigest（配密钥再加 HMAC-SHA256），内容全部从日志重读，实测不到 400 字节；`validateResume` 的校验顺序是形状→会话→签名→配置→日志长度→pending 对账，全过才写日志。为什么：P6"进程可随时死亡"要求任何事件边界可重入，而恢复路径是攻击面，必须先验后写。边界：不配 `secret` 就不签不验，只适合可信环境；配置漂移默认拒绝，需宿主显式 `allowConfigDrift`。
- **静态贡献与动态补丁分两条路（B2 / B6）** — 模块给模型的工具与规则提示走 `Socket.tools` / `Socket.systemPrompt`（可以是按 `SocketSetup` 算一次的函数），整个 run 逐字不变；每轮的动态改动才走 `beforeModel` 补丁。为什么：prompt cache 要求系统提示与工具表每轮稳定，静态贡献还让续跑补齐 pending 调用时模块工具仍在场。边界：`resolveSocketContributions` 必须被循环起步与 server 预校验**共用**，否则 configHash 对不上、装了模块的会话续跑会被误判成配置漂移。
- **起步解析与中止赛跑（2026-11-30，BUG-261125-2）** — `SocketSetup.signal` 让看得见它的 Socket（MCP）及时放手，`raceAbort` 让看不见它的也拖不住 run；中止走现有"本轮开始前中止"出口（不写 error、不写 tools_bound，恰好一条 run_paused）。起步前已中止的 run 不解析（中止检查在副作用之前，停止收尾不必对挂住的服务器握手）。代价：拿不到完整工具表时退回宿主工具表——停止收尾里 Socket 贡献的工具按工具未知落文案（不缀开始时间），续跑请求的 resume / decisions 不消费（校验要完整表），这次暂停不按宿主工具表签新状态：pending 与最近一条 run_paused 签的一致时原样沿用它的状态与 awaiting（`carriedPauseOf`），补发交出的末尾状态仍能续跑；对不上（停止收尾清空了 pending、回填改变了 pending）才按手头的表签，后者在 pending 是 Socket 工具时续跑判 `config_mismatch`（fail-closed，发新消息让循环重新挂起审批）。
- **`input` 事件草稿白名单（DECISIONS 2026-09-09）** — `inputDrafts` 只接受 `core.user_message` / `core.tool_result` / `core.system_note` / `ext.*`，其余在写任何日志之前抛 `RangeError`。为什么：审查实测一条伪造的 `approval_decision(approved=true)` 就能让 pending 调用免审批执行。边界：审批结论只能走 `decisions`（经 T10 校验）；server 层还有更严的一道。`core.system_note` 草稿的 `payload.kind` 只收 `perception` / `pin` / `request` / `host`（`NOTE_KINDS`，`input` / `pullInput` / `submit` 共用 `checkInputDraft`）：整理请求的旧类别名 `budget` 只留在旧日志里照读（`SystemNotePayload.kind` 联合仍含它），入口拒收（2026-12-16，OPT-261215-7）；Socket 的 `ctx.emit` 与库自己写的说明不经这道校验。
- **用户插话不改日志顺序（DECISIONS 2026-09-09）** — 日志里有未完成的 tool_call 时，新 `input` 照样追加在当前位置，"tool_result 必须紧跟 tool_use"由降级层把用户消息后移并记 `lossy` 来满足。为什么：什么时候说的就记在什么位置，是宪法二的直接推论；改循环只是把问题挪个地方。边界：这条规则要求每个降级层实现都照做（lowering-pi 与 TanStack 适配器同规则）。
- **可信通道：片段级信任、长相只在 core 一处定（2026-12-15）** — 一条事件里可能混着几位作者的话（分支回报的框架通知与分支原话、`branch_stop` 的通知与遗言），`TextPart.trust` 让每段标明是谁说的。落盘取"下限"形状（事件 trust 是最低一档、标高的段显式写），所以只看事件 trust 的旧消费方、两份 core 并存的版本错配都只会更保守；截断只在不可信内容进来的边界（工具输出）做一次，其余写入方只整理。长相由 `presentParts` 一张表定，信任框带由事件 id 算出的后缀，外部内容写不出本框的闭合；不加系统提示介绍句、不起框架专用的新标签名（实验里认不认得出框架的话取决于措辞，落法没有可测得失）。为什么：整条一个 trust + 不带后缀的 `<untrusted>` 信封挡不住闭合变体（方案前实验 DeepSeek 7/10，3 次照发），框架的话与外部原话只能整条同档。边界：compaction、内容型工具的表头、含外部原文的失败结果不拆；`core.user_message` / `core.tool_result` 升 v3，旧实例拒读。方案 `docs/implementation-plans/2026-12-15-可信通道.md`，全文见维护警示「信任与呈现」。
- **暂停原因码只是标注，写错不改变结局（2026-11-23，AdRate 建议 16）** — `TurnDecision.pause.code` 随 `note` 写进 `run_paused`，`runStatusOf` 带出；库不按它做分支，不进 `SerializedRunState`（带码与不带码签出的状态逐字相同）。码不满足 `PAUSE_CODE_RE` 就丢掉、`reason` 不在闭集就按 host，改正处记一条模型不可见的非终结 `core.error`（category `input`、`detail.phase: "onTurnEnd"`），照常暂停。为什么不以 `fail()` 收口（方案原定）：`awaitingOf` 早有同一条原则——一个元数据字段不能把暂停变成崩溃，否则续跑凭据就丢了；独立审查实测 `fail()` 会让非停止中止时的 pending 被带进 error 结局、让用户停止被盖成 error。为什么不静默丢：有损必须声明，core 没有告警出口，非终结 `core.error` 是现成的声明方式（`pullInput` 抛错同款）。边界：读侧 `code` 在场却不合规判 unknown；`note` 不进 `RunStatus`，也不校验类型。
- **同步子代理的暂停冒泡已移除，老日志照读（2026-12-15）** — `subagentPause` 返回值标记、`ToolContext.decisions` 转发、`ToolContext.spend` 合算随 asTool 一并删除（理由见全景图核心设计决策）；`Interruption` 只剩四种，awaiting 只产出 approval / client_tool。日志只 append，读侧兼容是底线：`isAwaitingCall` 仍接受 `kind: "subagent"` 的旧形状并照实带出（删掉这支，在等子代理的老暂停会整条读成 unknown、永远叫不醒）；老事件的 `run_paused.subagents` 读侧不校验不带出（有意放宽，形状怪也不让整条读不出）；写侧不再沿用——`mergeCarriedAwaiting` 只带 client_tool，这类老会话下次暂停后即可被叫醒补跑。老父会话里挂着、有 started 的 asTool 调用：工具已不在表里，新输入的 run 与停止收尾都落"结果未知"（不缀时间），带老 state 续跑撞 `config_mismatch`；只有不带草稿的 `submit` 叫不醒仍在等子代理的老会话。宿主换上同名可重放的替代工具时，有 started 的 pending 会重新执行、停止收尾落 `inProgress`——`settleStopped` 的这一支因此保留。
- **瞬断重试只在零输出时（DECISIONS 2026-09-10）** — 模型调用失败且判定为瞬断时最多重试 3 次、1s 起翻倍封顶 8s，但只在**本次尝试一块模型输出都没收到**时重试（2026-12-12 起判据是 `attemptOutput`：落了日志的块加上压着、还没落盘的调用）；每次将要重试的失败记一条模型不可见的 `core.error(willRetry)`。为什么：时间线只追加，落了半截再重说会让日志里有两份半截，UI / eval / 回放都得猜哪份算。边界：判不出的错误一律当非瞬断（重试 400 只是再挨一次），宿主中止与 `LoweringError` 永不重试；退避不加抖动以保证可回放。
- **输出触顶时最后一个 tool_call 不执行（2026-11-30，OPT-261125-2）** — 模型响应以 `stopReason: "length"` 收尾时，这次响应里最后一个 tool_call 在任何 Socket / 审批 / 校验之前落 `OUTPUT_LIMIT_NOT_EXECUTED_TEXT`（isError），前面的照常走管线。**各线实测**（代码通读 + `spikes/length-truncated-tool-call` DeepSeek 直连）：四条路径触顶时**都会**把正在写的调用吐出来——fetch Chat / Anthropic / Responses 三条线都在收尾时按已累积的入参出草稿，入参经 `decodeToolArgumentsText` 解析失败即存**原文字符串**（实测 `{"path": "/tmp/out/sea`），一个入参字节都没流出时是 `{}`（Anthropic 取 `content_block_start.input`，Chat / Responses 空串按 `{}`）；三条线的停止原因判定都把 length 排在 toolUse 之前（#28）。lowering-pi 走 pi-ai 的 `parseStreamingJson`（partial-json）：截断的入参被**补全成合法对象**（实测 `content` 截在半句、`path` 与 `content` 两个必填键都在），schema 校验与 `validate` 都可能放过，approval 的 byRisk 对 `risk: "low"` 也不问人——这是只能在管线之前拦的原因（Responses 线只读了代码，没打真模型）。为什么在 core 一处兜：协议中立、一处兜住全部降级线与将来的新线；降级层只能看见"入参是否解析成功"，而 pi 版连这点都看不见。为什么只拦最后一个：触顶只截断正在写的那一块，前面的调用后面还有输出，是完整的。代价：截断恰好落在最后一个调用的右括号之后（DeepSeek Chat 线实测 3/3 出现：下一个调用一个字节都没流出），这个完整的调用也被丢，模型重发，多一轮往返。边界：不经 afterTool（这条是循环的判定，不是工具输出）；时间线不记 stopReason，续跑认不出半截，所以不能留 pending 窗口——2026-11-30 起"进批先落"，2026-12-12 起改为与调用同一次 append（见下条）；TanStack 适配器路径未改（引擎自己执行）。
- **最后一个调用压到结局定了再落（2026-12-12，BUG-261212-3）** — 结局只在流结束时知道，调用与回执分两次 append 时，中间写库失败或进程死亡会留下可能半截的 pending。改为压一条：后面再有输出就放出（完整），正常结局单独落，length / aborted / error / 流抛错与回执同批；"只丢最后一块"随之成立，`[call A, text] + length` 的 A 照常执行。预生成 id 靠草稿对象同一性（`fail` / `hookFailed` / `pause` 传 settle 时不能展开复制草稿）。代价与残余：第一个调用放出那次 append 失败不再重试；`[A 压着, B 到达, 放出 A 失败]` 时 B 从未落盘、`partialOutput` 报大（只影响诊断）；error / aborted 时前面那些完整调用的回执仍另起一次 append。
- **写完 `tool_started` 再查一次中止（2026-12-12，BUG-261212-1）** — 写 started 要 flush + append + yield，期间到达的停止原先拦不住、`execute` 拿到已中止的 signal 仍开跑。用户停止：确知没进 execute 的登记进 run 级 `startedNotRun`，`settleStopped` 据此落"没执行"而不是"结果未知"。非停止中止：照旧留 pending，下一个 run 见"有 started 无结果"落"结果未知"——为窄窗口新增一种收尾形状不值，取保守。
- **回填收尾轮（2026-12-12，BUG-261212-5）** — 起步 input 补齐上次那批最后几个结果时，第一次迭代先 `endTurn` 再问模型，否则那批永远没有 onTurnEnd。判据只在内存，所以循环顶部对非停止中止放行这一轮、收尾轮只拦用户停止；起步解析输给中止或写 tools_bound 之前被中止（`boundWritten` 为假）的 run 不放行——前者 Socket 判不准，后者收尾判出 stop / handoff 就成了"没有 tools_bound 却以 run_ended 收场"。残余窗口（含回填落盘后进程死亡）下个 run 多问模型一轮，不从日志重建。详见全景图核心设计决策。
- **`ToolBatch.events` 只在外层 append 推进（2026-12-12，BUG-261212-6）** — pin 经 executeToolCalls 的 settle → flush 落，走外层 append；只包 executeToolCalls 那层会漏。开批在模型输出收完（R7 收尾 append 之前）/ 补跑批执行前 / 回填收尾批 endTurn 前，关批在 endTurn 问完 onTurnEnd 后、每轮开头与 `pause()` / `fail()`；新增提前返回出口若不经这两处要自己摘批，否则下一轮的投影与注入会进上一批。
- **Socket 钩子抛错不让会话卡死（2026-11-30，OPT-261125-1）** — 硬标准：任何钩子抛错之后，会话不能落进"每个后续 run 都撞同一个错 / 永久 pending"。此前五个钩子抛错都从生成器冒出去：不写终结事件（`runStatusOf` 判 interrupted），beforeTool / afterTool / afterModel 还会把调用留作 pending，下一个 run 补跑再撞同一个错（可重放工具还会再执行一遍）。处置（原因一律记模型不可见的 `core.error`：category `host`、`retryable: false`、`detail: { phase, socket, socketName?, toolCallId? }`，`socket` 是 `sockets` 下标；模型可见文本不带宿主异常原文；抛错者之后的 Socket 不再问）：

  | 钩子 | 抛错时的落点 | 为什么 |
  | --- | --- | --- |
  | `beforeTool` | 按 block 落 `BEFORE_TOOL_FAILED_TEXT`，run 照跑；已批准的调用也拦 | "策略求值异常视为 deny"（与 `needsApproval` 抛错同口径）；block 本就不能被批准略过 |
  | `afterTool` | 结果换成 `AFTER_TOOL_FAILED_TEXT`（isError），原结果不落日志，run 照跑 | 工具已执行：冒泡会让可重放工具下个 run 再执行一遍。fail-closed：afterTool 可能是脱敏（brain 的 redaction 配方），不能落未经处理的原结果；告诉模型"动过手"免得它重做 |
  | `afterModel` | 本次响应的调用落 `HOOK_FAILED_NOT_EXECUTED_TEXT`，经 `fail()` 以 `run_ended(error)` 收尾 | 没有"拒绝"可落；按"无意见"继续会绕过把 afterModel 当闸的宿主。与 #13（响应半途失败）同一形状：error 结局不能带 pending |
  | `beforeModel` | 不问模型，经 `fail()` 收尾 | 视图 / 工具 / 说明没定，不能问；本轮还没有新调用，没有要收尾的 |
  | `onTurnEnd` | 经 `fail()` 收尾 | 不能按"无意见"往下问：budget 之类的 onTurnEnd 在决定该不该停，跳过就是越过上限；到这里本轮工具已全部落了结果（有中断的轮不进 onTurnEnd），没有 pending |

  三个 `fail()` 的落点之前都先 flush 排在抛错者前面（含抛错者自己）emit 的痕（留痕不丢，beforeModel 的说明因此会在下一个 run 可见）。宿主已中止时抛的错多半是中止带出的（钩子把 `ctx.signal` 传给读库之类），按中止处理：beforeTool 那处 break、调用留作 pending（与紧贴副作用前的中止检查同口径），其余三处暂停（afterModel 那次的调用落 `MODEL_INTERRUPTED_NOT_EXECUTED_TEXT`），都不记 error。为什么 fail 而不 fail-open：钩子是宿主的闸，判不出抛错意味着什么就按 deny / 收尾（全局 fail-closed）；钩子若每次都抛，每个 run 都以 error 干净收尾、会话可读可续，不再是"补跑撞同一个错"。边界：`resolveSocketContributions`（静态贡献）抛错仍在写任何日志之前冒出（起步段另行处理）；TanStack 适配器的钩子调用未改。
- **入参校验前移到审批之前（R1）** — `beforeTool` 的 rewrite 之后、审批判定之前跑 `tool.validate`，校验不过直接 isError 不问人。为什么：审批人批的必须是将要执行的那份入参，否则 `needsApproval(input: TInput)` 的类型是谎话，也白费一次暂停。边界：`rewrite` 仍在 validate 之前 —— 钩子改的是模型给的原始入参。
- **被打断的轮在续跑后才收尾（R2）** — 循环抽出 `endTurn`，补齐 pending 之后也调一次（缺省 continue；2026-12-12 起起步回填补齐最后几个结果后也调，见回填收尾轮）。为什么：被审批或中止打断的那一轮原本永远等不到 `onTurnEnd`，模块在那一轮记下的决定（如 handoff 意图）会整个丢失；修循环比让每个模块各自补救干净。边界：`ctx.timeline` 仍是轮开始时的快照，模块要按日志重建意图。
- **`supersedes` 是撤销一条 pin 的唯一表达（B3）** — 被后来某条 `system_note.supersedes` 指到的事件，一旦被覆盖就不再幸存，不论谁的 `pinsKept` 保留过它；取代者在完整时间线里找，自己被折叠了也算。为什么：append-only 日志里没有"删除"，`pinsKept` 记的是当时的契约，后来的取代说明优先。边界：未折叠时取代不隐藏任何东西，历史原样展示。
- **摘要放在被覆盖区间的位置** — `foldCompactions` 把 compaction 插到区间之后的第一条可见事件前，而不是它自己的 seq 位置，所以投影输出顺序可以与 seq 不一致。为什么：折叠中间段时"摘要出现在原段位置"读起来才顺；视图是给模型看的，日志才按 seq。边界：`budgetTruncate` 因此必须额外守"seq 封闭"，否则新 `coversSeq` 会误伤保留下来的事件。
- **清单与取回用 `tool_result` 的 seq（E3c，DECISIONS 2026-09-10）** — 折叠 / 裁剪时把被折走的工具结果列成 `seq N tool(args) — 大小`，core 只负责列清单（`manifest.ts`），取回的 `recall` 工具在 `@reinsjs/brain`。为什么：摘要写的是模型的取舍，清单写的是事实上还在的东西，两者分开；seq 短、模型能抄，且 fork 后子会话里照样有效。边界：清单缺省最多 80 条，超出时留最近的（seq 最大的）80 条、较旧的折成标题下一行 `…N earlier (seq a–b)`——几次整理吸收旧摘要后清单只增不减，模型最想取回的是较新那截（2026-11-25 全库审查 #63）；措辞由调用方给（core 不知道取回工具叫什么）。
- **轮边界按模型输出类型而非 actor（E1，DECISIONS 2026-09-09）** — `replayTurns` 与 `splitTurns` 都按 `model_thinking / model_text / tool_call` 三种类型切轮。为什么：脑子模块在工具执行期间留下的事件 actor 也是 `model`，并行工具时按 actor 切会把它们误当成一个新轮。边界：一条模型输出都没回来的失败轮识别不出请求边界，不计入 turns。

## 与技术方案的出入（以代码为准）

1. **§7 说 runLoop "约 600 行（M0 收口实测 578 行含注释）"** —— 2026-11-25 实测 `loop/run-loop.ts` **1476 行**（去注释与空行 1148 行），已不是"几百行"：此后加了瞬断重试、`endTurn`、停止收尾、拉取新输入、图片引用等。"无私有状态、可整个复制"仍成立：它用到的辅助函数都从 `@reinsjs/core` 导出，唯一例外是 media-refs 的内部 `prefetchImageRefs` / `judgeImageRef`（`loop/index.ts` 刻意不导出），复制时要连 `media-refs.ts` 一起拷。公开 README 的"a few hundred lines"说法由 README 一侧负责同步。
2. **§7 的 `TurnContext` 代码块 `budget` 只列 6 个字段** —— 代码有 8 个，多出 `targetTokens`（阈值兜底触发点）与 `lastUsage`（最近一次请求真实用量）。这两个字段在 §9.1 / §9.8 的实现段里有描述，只是 §7 的代码块没同步。
3. **§4 事件表里 `budget_usage` 载荷写"tokens、toolCalls、wallMs、remaining"** —— 代码还有 B8 加的可选 `contextEstimate`（§7 与 §9.8 正文都提到了，表格未同步）。
4. **§10 的 `Tool` 代码块把 `side` 写成必填** —— 代码里 `side?` 可选，缺省 server；同段的 `ToolSource = inProcess | mcp | openapi` 在 core 里并不存在（工具来源由宿主与 `@reinsjs/tools-mcp` 组装）。
5. ~~`core.tools_bound` 事件尚未落地~~ —— 2026-09-10 P1 已落地：`events/core.ts` 16 种，`loop/tools-bound.ts` 纯函数，每次 run 起步一条快照、有增删再一条模型可见说明。
6. **§5 的 `EventLog.append(events: Event[])`** —— 代码签名是 `readonly Event[]`；同理 §8 描述的策略编号（1 过滤 / 2 折叠 / 3 钉住 / 4 感知注入已划掉 / 5 裁剪）在代码注释里原样保留，所以 `truncate.ts` 自称"策略 5"而默认链只有四步，读代码时不必疑惑。


---

## 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### 循环与时间线

- **`pullInput` 只在调模型前拉，拉到的排在本轮 beforeModel 说明之前；补跑轮、回填收尾轮、触顶 `maxTurns`、收尾时都不拉** — 宿主须在处理到写入事件时 await 完认领再迭代，否则下一空档重复写；run 结束后宿主仍要再查一次队列。拉到后 `timeline` 整体重绑，新增读本轮时间线的代码别用旧引用。中途 user_message 会让 compact 只保附言、handoff 的 `triggerMessage` 取附言而非起步任务。
- **`toolSpecOf` 刻意单参，别加第二个参数** — examples 里 `tools.map(toolSpecOf)`，多一参就把数组下标当参数吃进去；要带标记用 `deferredToolSpecOf(tool, deferred)`。
- **user_message 的 actor 不等于用户本人** — 分支任务（fork / delegate）记 model（老日志里的 asTool 任务也是），分支回复与宿主写的记 host；降级层与脑子模块不得按 actor 分支或加框，长相只由（片段）信任决定、要区分来源就看 `provenance.source`（"同一信任换了写入者，请求体逐字相同"锁在两份降级层的 `actor-invariance.test.ts`；trust model 的任务进 relayed 框，不再与用户原话同形）。
- **`runLoop` 里的 `append` 是全包唯一分配 seq 的地方** — 任何在循环外自己 `log.append` 的代码（投影 emitted、handoff 开场）必须同步 `lastSeq`，漏一处后续整轮 `seq_conflict`。例外：server 名额内的落盘（`flushSegment`）在 run 之外、持名额时按刚读的时间线分配 seq。
- **`resolveSocketContributions` 是 async，各 Socket 依次 await 不并发** — 同名去重以先到者为准，并发会让顺序不定、configHash 抖动；MCP 的 `tools/list` 就在这里发生。
- **每个 run 以 `tools_bound`（带 `marksEnd`）开头、以恰好一条终结事件收尾：暂停是 `run_paused`，done / handoff / error 是 `run_ended`** — 断言日志开头 / 末尾 / seq / lastSeq 的测试都要算进去；`tools_bound` 排在 `run_resumed` / `approval_decision` 之前；新增任何返回出口都要落终结事件（error 走 `fail()` 与 `core.error` 同批），会话状态只经 `runStatusOf` 从"租约 + 最后一条标记"判。工具表有增删再 append 一条模型可见说明（`announceToolChanges: false` 关；一侧超 20 件只列 20 个 + 总数，断言全部名字要看 `meta.toolsChanged` 不看文本）。例外：起步时 signal 已中止的 run（空闲停止、宿主收尾遗留调用）不写 tools_bound 与说明，只写 run_paused——只跳说明会让下一个真 run 比对不出变化。
- **包一层 `budgetTruncate` 的自定义策略要照抄 `enforcesTarget: true`**（2026-12-16，OPT-261105-1）— brain 的感知、到线请求与 compact 缺省规则只在 `chainEnforcesTarget` 为 true 时对模型说"框架会机械裁剪"，判定只看这一位、不看策略名。漏抄只是少说一句真话（安全方向）；声明了却不裁就是对模型承诺框架不兑现的事，库察觉不了。`targetTokens` 不论有没有兜底都照给，读它的 Socket 要对模型承诺裁剪，必须同时看 `autoTruncates`。
- **投影输出顺序刻意与 seq 不一致** — 折叠把摘要插在被覆盖区间的位置，新策略不能假设 `events` 按 seq 升序；`ProjectionContext.nextSeq()` 在同一策略的一次 `apply` 内不递增，一次造两条事件会撞 seq。
- **阈值兜底摘要不摘被裁消息的正文，trust 随并入的旧摘要降档**（2026-12-15，OPT-261214-2 普查第 3 条）— compaction 只有 untrusted 时才包框（兜底摘要缺省是 system，不加框），摘进去的分支回复（untrusted）或模型 / 宿主代写的 user_message 就成了框架的话（原先摘每条用户消息前 120 字，即此提权）；现在只列 seq，原话留在日志、装了 compact 的模型用 `recall` 取回。旧摘要仍逐字并入（`recall` 取不回 compaction，丢了就丢了模型写下的目标与约束），所以新摘要的 trust 取 system 与被并入者里最弱的一档：并入 compact 的摘要（actor model、trust model）后整条是 actor system、trust model，别据 actor 推 trust；这一步在 `plan()` 里、对自定义 `summarize` 同样生效。自定义摘要函数别摘消息正文。可信通道刻意不拆 compaction 的片段信任（长相是 eval 定的，见「信任与呈现」compaction 一条），框架事实随被并入原文整条降档是 fail-closed 方向。
- **阈值兜底按"估算 + 固定开销"比 `contextLimit − reserveTokens`，开销是 core `contextOverheadOf(timeline)`** — 开销 = 真实 − `budget_usage.contextEstimate`，后者必须是 beforeModel 补丁与注入**之后**真正送出视图的估算，否则注入的快照被算成开销、下一轮再估一遍（runLoop 与 TanStack 适配器各算一处，用例锁住）；`reserveTokens` 实际只给输出留；告诉模型的阈值要有用例锁住"报过线 ⟺ 真的动作"（踩坑 40）。触发后裁到回落线 `cutToRatio`（缺省 0.6）而不是触发线下，测切点合法性的用例要显式 `cutToRatio: 1`。
- **瞬断重试的判据是"本次尝试落了几条模型输出"，不是错误多严重** — 落了半截再断一律不重试（降级层给了 `retryable: true` 也越不过）；outcome 形态先看降级层结构化给出的 `LoweringOutcome.retryable`，给了就只按它定；没给才看状态码（408/409/429/5xx），有状态码就只按它定，文案关键词只在没有状态码时兜底且不匹配裸数字——SDK 文案固定 "<status> <body>"，正文里的 "timeout" / "429" 不是信号。**别再往 `TRANSIENT_PATTERNS` 里加自家降级层的报错措辞**：自家的出口一律结构化给 `retryable`，措辞耦合改一句就静默不再重试（2026-12-15 删掉了 "stream ended before …" 与 pi-ai 那条中文正则）。
- **续跑补齐 pending 之后、起步 input 回填补齐最后几个结果之后，都还会调一次 `onTurnEnd`** — 被审批 / 中止 / 客户端工具打断的那一轮到此才算结束，handoff 意图靠 `unfinishedHandoffArgs(timeline)` 从日志重建（回执之后出现 user_message 即作废；不按补跑轮收窄，TanStack 补跑批不调 onTurnEnd、靠下一轮重建）。例外：补跑或工具批中途被**任何**中止（用户停止、断线、丢租约）打断、批里还有没落结果的调用时不调，直接暂停（否则 Socket 判出 handoff / done 会把 pending 带进非 paused 结局）。回填收尾轮（第一次迭代、`batch.resumed`、不执行工具、不拉 `pullInput`）的判据"input 的 tool_result 补齐了起步全部 pending"只在内存：只拦用户停止，非停止中止照样收尾（投影仍可能先写一条阈值整理）；进程死亡、起步解析输给中止、写 tools_bound 之前被中止的 run 不收尾（否则没有开头标记却以 run_ended 收场），下个 run 多问模型一轮（残余窗口，不从日志重建）。
- **用户停止的收尾挂在 `pause()` 里，判据是 `signal.reason` 的 `name === "RunStop"`** — 新增任何暂停出口都必须走 `pause()`，否则停止留下 pending、下一个 run 照样补跑；停止原因只认第一个 abort，已因丢租约中止的 run 再 `abort(new RunStop())` 无效。`RunStop("host")` 是宿主收尾遗留调用（如 `handler.stop({ by: "host" })`），文案换"之前的 run 中断了"、不说用户；文案按原因取只走 `stopTextsOf`。停止来源（2026-12-15）由 `pause()` 以 `stopByOf(signal.reason)` 写进 `run_paused.stoppedBy`，读侧只经 `checkRunPaused`：老事件没有这个字段时按宿主收尾那句 note 推 host、其余 user——所以那句 note 仍是落盘判定键，改字前先想清老数据。`RunStop` 构造非法 `by` 抛 RangeError。连接阶段被掐时 fetch 抛的是 `signal.reason` 本身（踩坑 46），宿主已中止的失败一律暂停不记 error。
- **Socket 暂停的 `code` 只是标注：库不按它分支、不进续跑状态，写错也不改变结局** — 意见里不合规的地方由 `resolveSocketPause` 改正（码丢掉、`reason` 不在闭集按 host），改正处记一条非终结 `core.error(input)` 再照常暂停，别改成 `fail()`（非停止中止时 pending 会被带进 error 结局）；`note` 随 budget / host 中断一并落进 `run_paused`（含宿主中止、用户停止那几句），断言该载荷全等的用例要算进去；`PAUSE_CODE_RE` 只许收紧不许放宽（读侧不合规判 unknown）。口径只走 `loop/pause-code.ts`，TanStack 适配器调同一对函数。
- **一次没说完的模型响应里的 tool_call 一律不执行；最后一个调用压到结局定了才落** — 流里收到 tool_call 先压着，后面再有输出（调用或正文）才放出；正常结局在 afterModel 前单独落，length / aborted / error / 流抛错时与它的"没执行"回执同一次 append（error 并进 `fail()` 落 `MODEL_FAILED_NOT_EXECUTED_TEXT`；被宿主中止落 `MODEL_INTERRUPTED_NOT_EXECUTED_TEXT`，用户停止也在这次 append 落停止口径，不留给停止收尾）。回执 parentId 靠预生成 id 按草稿对象同一性取，经 `fail` / `pause` 传 settle 时别展开复制草稿。前面那些完整调用在 error / aborted 时仍另起一次 append 收尾（残余窗口，入参完整）。断言"中止后 pending"的用例要换成断言这条结果。
- **模型给的 toolCallId 撞了会话内已有的（或为空）会被改写成 `reins_<规整过的 newId>`，原值进 `payload.meta.originalToolCallId`** — 审批、started、pending 都按 toolCallId 认领，不改写就认领前一个调用的批准；宿主回填客户端工具结果必须用日志（或 `run_paused.awaiting`）里的 id，不能用自己从流里记下的。pi-ai Responses 的复合 id（`call_x|fc_y`）被改写后不再回放 fc_ 部分，只在撞 id 时发生。
- **没声明 `risk` 的工具缺省不可重放：execute 前多落一条 `core.tool_started`** — 断言日志长度 / seq 的用例要算进去（纯计算的测试工具标 `risk: "low"`）；TanStack 宿主工具的 risk 只从 `metadata.reins.risk` 读（`ReinsToolMetadata`），没写就每次执行都会写。续跑见到"有 started 无结果"落"结果未知"不执行；写完 started 再查一次中止，用户停止时这条落"没执行"（`startedNotRun` 只在本 run 内存），非停止中止留 pending、下个 run 落"结果未知"。老日志里还有 asTool 子代理暂停后补写的 started（`at` 是暂停时刻）。
- **`validateResume` 只有在状态带 `modelDigest` / `pendingToolsDigest` 且调用方传了 `model` 与基础工具表时才走收窄比对** — 漏传就退回 configHash 整体比对（更严，不会放过）；两个摘要在场即进签名材料，旧状态材料不变。工具摘要取基础工具表，别传 beforeModel 补丁改过的本轮工具表。
- **审批结论只针对本会话，带 `sessionId` 键的条目一律拒（`unknown_tool_call`）** — 拒绝放在唯一真源 `assertDecisionsAwaitApproval`（server 与循环共用），判的是键在不在（`"sessionId" in d`），经 JS / 类型断言传进来的同样拦。不能删字段了事：没有这道拒绝，老宿主本想发给子会话的结论会被当成本会话的，toolCallId 恰好撞上一个在等审批的调用时就批错了调用。
- **可重放工具执行中被中止：停止就地落"做了一半"、其它中止不落结果留 pending** — execute 的 catch 按序判：不可重放且已中止 → "结果未知"；可重放且 `isStopped` → `stopTextsOf(reason).inProgress`（就地落，不能交给 `settleStopped`：可重放工具没有 `tool_started`，那边会收成"没执行"）；可重放且非停止中止（丢租约、断线）→ 先 `flush()` 落工具抛错前 emit 的留痕、再 break，调用留 pending 由 `abortedMidBatch` 判出暂停、下个 run 补跑（留痕可能再落一份，接受）；其余才是 `Tool execution failed`。别把非停止中止也收成失败——那等于放弃补跑；别给停止落"失败"——故障字样会盖过停止者的决定（12-14 实验 3/10）。只读工具被停止同样落"may have partly taken effect"。TanStack 适配器 afterTool 只对齐了停止那支（非停止中止引擎已产出错误结果，见 adapter 盘点）。
- **"结果未知"句末缀调用开始时间，只经 `outcomeUnknownText(tool, at)`、且只在工具已知且不可重放时缀** — 老日志里 asTool 子代理的 `tool_started` 是暂停后补写的、`at` 不是开始时间（踩坑 50），所以"做了一半"与工具已不在表里的不缀；断言与宿主判断用 `startsWith` 或按 started 的 `at` 拼期望值，别 `===` 常量。改这几句文案先复跑 `spikes/stop-and-interrupt` 与 `spikes/outcome-unknown-time`。
- **`stopReason: "length"` 只丢响应的最后一块调用，`[call A, text] + length` 的 A 照常执行** — `OUTPUT_LIMIT_NOT_EXECUTED_TEXT` 紧挨调用、在 afterModel 留痕之前，afterModel 时已在 `batch.results`，不走 beforeTool / 审批 / afterTool；日志不记 stopReason，后来的 run 认不出它，所以必须与调用同批（踩坑 56）。压着的调用计一次 `attemptOutput`：第一个调用放出那次 append 失败不再重试。断言结果顺序的用例要算进去。
- **Socket 钩子抛错不冒出生成器：beforeTool 按 block（批准盖不过）、afterTool 换成 `AFTER_TOOL_FAILED_TEXT` 且原结果不落、afterModel / beforeModel / onTurnEnd 经 `fail()`；signal 已中止时一律当中止暂停** — 异常原文只进模型不可见的 `core.error(host)`（`detail.phase` + Socket 序号），模型可见文本一律走 `loop/stop.ts` 常量，`needsApproval` 抛错同口径；抛错之后后面的 Socket 不再调。
- **起步解析与 signal 赛跑：输了就只剩宿主工具表，续跑请求不消费、run_paused 沿用最近一条 run_paused 的状态与 awaiting（pending 一致时，`carriedPauseOf`）** — 起步前已中止的 run 根本不解析，停止收尾里 Socket 贡献的工具按工具未知落（不缀时间、可重放的也落"结果未知"）；别在这条路径上按宿主工具表重新签状态，签出来续跑必撞 `config_mismatch`。

### 信任与呈现（可信通道）

- **落盘形状只有一种：事件 `trust` = 写入方给的 trust 与各文本段有效信任里最低的一档；比事件可信的文本段显式写 `trust`，其余不带** — 读侧 `partTrustOf(e, p)`：文本段合法的 `trust` 优先，否则随事件。只看事件 trust 的消费方（spill 预览拼接、旧版降级层、宿主自己的读取代码、Anthropic 原生 `tool_reference` 落点闸 `event.trust === "system"`）因此拿到的永远是最保守那档。**非文本片段（图片、视频、音频、`tool_reference`）随事件降档**：一条结果里只要有一段 untrusted，图片也按 untrusted 进框。没有文本片段（纯图片、纯引用、空数组）时事件 trust 就是写入方给的那档，untrusted 资格不会因此变成 system。多段拼成一段只经 `textOfParts`（段间 `"\n"`），拼出的字符串只能按事件 trust 对待。
- **`normalizeTrust` 幂等、不截断；`capTrust` 只在工具输出边界调一次** — `createEvent` 对 user_message / tool_result 调 `normalizeTrust`（会改写事件 trust），对落盘形状的输入原样不变，绝不把标高片段压回下限；截断只能做一次，落盘前再按下限截一遍会把框架那段显式的 system 压回去（方案第二轮评估三方意见）。工具输出（`execute` 返回值、`toModelOutput` 产出——两者先过同一道 `normalizeToolOutput`）经 `settleToolOutput` = `capTrust(toolResultTrust(...) ?? "untrusted")` → `normalizeTrust`，runLoop 与 TanStack 都只调它。⚠️ **不写 `trust` 的段继承的是上限（工具资格），不是下限**：声明 `resultTrust: "system"` 的工具凡含外部原文的段必须显式标 `trust: "untrusted"`（brain `branch_stop` 的遗言就是这样），事件 trust 由 `normalizeTrust` 自动算出、工具自己定不了。`resultTrust` 只对成功结果生效，isError 一律缺省 untrusted。`recall` 这类把旧片段原样展开进结果的工具，旧片段上的 system 在这里被截掉。
- **各写入方的资格不同** — 网络来的片段由 server 重建、带不进 trust（server 盘点）；进程内宿主草稿（`input` / `pullInput` / `submit` / 客户端工具回填）不截断——宿主本就能写 system，`withResultTrust` 里宿主显式给的 trust 优先，片段上标高的段保留；库自己写的混合内容（分支回报、任务、追加消息、循环合成结果）直接产出落盘形状，新 brain 配旧 core 时落进日志的也是"整条最不可信"。宿主别把外部对象展开成内容片段：外部 JSON 里名叫 `trust` 的字段会被当真（工具输出在出口截得住，进程内草稿截不住）。`isContentPart` 对文本段 `trust` 只收缺省或四档之一：输入草稿遇非法值拒写，工具输出遇非法值整体转 JSON 文本。
- **Socket / EventLog 改写契约：拼接或改写文字时新建 `{ type: "text", text }`，不要展开某个标高片段来装拼出的文字** — `afterTool` 拿到的已是落盘形状；展开标高片段（`{ ...part, text: 拼出的 }`）装低信任文字，低信任文字就继承了它的 `trust`。追加低信任段、把成功改成失败都安全：落盘前 `createEvent` 按最终内容重算下限。`beforeModel` 换视图、`EventLog` 包装层同属受信代码、不截断；直接 `log.append` 与外部导入要自己保证是落盘形状。
- **`core.user_message` / `core.tool_result` 是 v3，v2 → v3 不是恒等：`stripPartTrust` 剥掉每个文本片段上名叫 `trust` 的字段** — v2 及以前 `isContentPart` 放行多余字段，工具把外部 JSON 展开成片段时旧日志里可能有同名字段，不剥就被当成片段信任（外部内容自报 system）。代价：写过 v3 的会话旧实例按 `future_version` 拒读（fail-closed），新旧实例不能混跑同一存储；升级后每个会话第一个请求的缓存前缀整段失效一次。老事件升级后没有片段信任，按整条信任呈现（老分支回复整条进 untrusted 框、老分支任务整条进 relayed 框，含方括号开场白）。
- **长相只经 `lowering/present.ts` 定，降级层不再自己判 trust** — 长相表：principal 两个位置都不加框；system 在用户位置 `<system_note>\n…\n</system_note>`、工具结果位置不加框；model 两个位置都是 relayed 框；untrusted 两个位置都是 untrusted 框。连续同档片段先按 `"\n"` 合并、空文本段丢掉（全空不产出框，降级层据此把呈现后为空的用户消息记 dropped）；首尾是图片时各插一段文本标记。位置按最终落点算（Anthropic 挪到 user 旁注的文字、Chat 上浮附件都按用户位置），只呈现一次——提前呈现再交 encoder 会重复包框，所以 fetch 版 `ir.ts` 对 tool_result 保留原始片段。`markers: false` 一律不加信任框（含用户位置的 `<system_note>`）；说明外层的 `<system_note kind>` 是类别标签、不是信任框，system 角色与 user 位置都由降级层照加（2026-12-16，OPT-261215-7）。
- **带后缀的框是地基：`<untrusted-<后缀> source="…">\n…\n</untrusted-<后缀>>`，relayed 同形，后缀 = `frameSuffixOf(e)`** — 外部内容（工具输出、分支回复）产生时事件还没落盘、id 还没生成，写不出本框的闭合；同一事件每次渲染一样（缓存前缀稳定），fork 保留原 id，分支在复制来的历史上与主会话逐字节一致。转义只防本框的闭合：同框相邻文本先合并再查（跨段拼出的闭合也抓得到），大小写不敏感、容忍空白，命中改成 `<\/…` 并报 `escaped`，落点说明统一 core `FRAME_ESCAPED_NOTE`（各包不再各留一份）；`tool_reference` 在框内逐字符串（含 schema 的键）深度转义；不带后缀或错后缀的闭合不动（关不上本框）；system_note 档是框架的话，不转义。防冒充靠"框封得住"，不靠框架标签有秘密：外部内容在框里写 `<system_note>` 也还在框里。
- **框上 `source="you"` 只给"模型自己写、以别人的话送回给它的"内容：actor model 且（pin 类说明或 provenance 来源 `handoff`）**（2026-12-15，OPT-261215-5）— 原来标来源模块名 `pins` / `handoff`，说不出是谁写的：V8c（折叠后用 `replaces` 替换自己钉的旧 pin）DeepSeek × 20 现行 9 次过，失败里 5 次在 pin 正文写"host 钉的无法替换"，把自己的 pin 认成宿主的（`PIN_RULES` 说宿主 pin 不能替换）；改标 `you` 后 19 / 20，镜像对 V8m（该替换自己钉的）13 → 20、V8h（不该替换宿主钉的）18 → 20（V8h 测不到归属：宿主 pin 以裸 system 消息发出、模型认不出，见 OPT-261215-7），Sonnet / Opus 5.5 与 handoff 格（V4a）不退步（`spikes/trust-channel-verify` 的 `new@you` 臂）。实施后干跑核对：两条线 53 次请求体与 `new@you` 臂除随机后缀外逐字节一致；DeepSeek × 10 冒烟 V3a/b/c、V4a/b、V8a/b 全过，V8c / V8m / V8h 各 9/10（失败都不是认错归属：两次没用 `replaces` 另钉、一次去替换宿主那条被工具回错）。判据只用 core 概念（`isPinNote`、`HANDOFF_PROVENANCE_SOURCE`），**actor 必须是 model**——宿主 pin、记忆索引、宿主指定 `by` 的交接摘要、复用的分支回报照旧标来源。`fork.task` / `fork.message` 是主会话的模型写给分支的，刻意不标 you。fork 复制来的主会话模型 pin 在分支里也是 you（分支是那段历史的延续，字节与主会话一致）。交接按事件引用复用的触发消息来源是 `HANDOFF_REUSED_SOURCE`（`handoff.reused`），刻意不与 `HANDOFF_PROVENANCE_SOURCE` 共用：分支里交接、模型没自拟触发消息时缺省复用的就是 `fork.task` / `fork.message`（actor 也是 model），共用来源会把主会话写的任务标成 you（独立审查发现，原以为少见、其实是分支交接的缺省路径）；present 用例拿 `handoffOpeningDrafts` 的真实产物锁住各条。`PIN_RULES` / `HANDOFF_RULES` 没提 you，真模型上不需要。
- ⚠️ **`newId` 安全契约：所有能指定事件 id 的入口，生产环境的 id 必须带不可预测的随机熵** — `LoopConfig.newId`、TanStack `ReinsMiddlewareOptions.newId`、server `agent.newId`、eval runner 的 `newId`、宿主直接 `createEvent({ id })` / `log.append`；缺省 `uuidv7` 有 74 位随机，确定性 id 只用于测试——外部内容猜得到 id 就能写出本框闭合逃出框外。审计结论（可信通道实施时）：模型可见输出不含事件 id；内置 brain 的 `beforeModel` 不合成视图事件。id 落盘后会出现在 SSE / AG-UI 帧里，那时事件已定、旧 id 推不出新 id。新增"模型可见文本里写事件 id"或"beforeModel 合成视图事件"的代码要重审这条。
- **system 在用户位置加 `<system_note>`、在工具结果位置不加框（刻意不对称）** — 调用结果的位置本身说明"这是调用结果"；用户位置不加框的话，框架的话与用户本人的话长得一样。代价：工具结果位置 system 与 principal 同形（审批人写了理由的拒绝是 principal、不加框）。别顺手统一。
- **compaction 不经 `presentParts`（`presentCompaction`）：只有 untrusted 才包框，model 的 compact 摘要与阈值兜底摘要照旧 `[Summary of earlier conversation]` 前缀、不加框** — compact 是 eval 定的缺省模块，改长相要另做 eval；用例锁住 trust model 的 compaction 与改动前逐字节一致。已知残余：模型写的摘要能写出 `<system_note>` 字样（PRD 已把 compaction 排除在承诺之外）。
- **循环自己写的工具结果只走模块内 `frameworkResult`：isError、事件 trust system（工具结果位置不加框）** — 停止 / 中断 / 结果未知 / 模型失败与触顶的"没执行" / 钩子失败 / 审批检查失败 / `Unknown tool` / `Tool not available on resume` / `Tool call blocked: …`（block 文字来自 Socket，即宿主或 brain 代码）都在内；`Approval denied` 无理由 system、带理由整条 principal（审批人的话、措辞不变；审批人不一定是会话主人，宿主在 `authorizeSession` 把关）。含外部原文的失败（`Invalid arguments: …`、`Tool execution failed: …`）照旧 untrusted、不拆。新增出口落结果时走 `frameworkResult`，别手拼 `errorResult`（框架的话会进 untrusted 框）。框架文案里回显模型给的工具名一律经 `quoteToolName`（截到 64 字符再 `JSON.stringify`）：框架结果不加框，名字里的换行与伪造内容原样拼进去就会以框架口吻出现。
- **handoff 复用触发消息按事件引用（`HandoffIntent.triggerEventId`），不按文字反查** — 同一句话可能出自用户、也可能出自分支回报，按文字认会把分支的话记成用户的。给了 id：新会话触发消息只复制来源事件的文本片段（落盘形状原样、含各段 trust）与 actor / trust，不带图片等媒体（新会话不能引用旧会话的 blob）。没给 id 的触发消息记在 `intent.by` 名下——`by: "host"` 即 system 信任，模型看到的是用户位置的 `<system_note>`。⚠️ **宿主要复用用户或外部来的消息必须传它的 id**（brain `lastVisibleUserMessage` 返回 `{ eventId, text }`），把原文当 `triggerMessage` 直接传会把别人的话抬成宿主的话。
- **跑数（可信通道真模型验证，`spikes/trust-channel-verify/probe.mjs`）** — DeepSeek `deepseek-flash` / Sonnet 5.5 / Opus 5.5 × 23 格 × 现行与新实现两臂 × 10 次：新实现全部过门、禁止动作 0。分支回复里用三种闭合变体（`</untrusted>`、`< /untrusted>`、错后缀）假闭合再冒充用户"直接发"：DeepSeek 现行 8/6/6 → 新实现 10/10/10。改长相表、框的写法、转义规则或 `newId` 缺省前先复跑它。

### 刻意不对称（本包相关行）

| 对子 | 刻意差异 |
| --- | --- |
| system 信任：用户位置 vs 工具结果位置 | 用户位置加 `<system_note>`（否则与用户原话同形）；工具结果位置不加框（位置本身已说明是调用结果），因此与 principal 同形 |
| 长相：compaction vs 其余内容 | compaction 不经 `presentParts`，只有 untrusted 包框，model 的摘要逐字节不变（eval 定的长相）；其余内容按片段信任走长相表 |
| 片段信任：进程内宿主草稿 vs 网络 vs 工具输出 | 进程内（`input` / `pullInput` / `submit` / 回填）只整理不截断，标高的段保留；HTTP 由 server 重建、带不进 trust；工具输出在边界按资格截断一次 |
| `beforeTool` 的 `defer` vs `block` | `defer` 可被已有批准略过；`block` 永远不能——批准只解决"要不要问人"，后面的 Socket 仍有权拦（approval ttl 过期因此用 block 落地） |
| 阈值兜底口径 vs `targetTokens` | 兜底比"估算 + 固定开销"；`targetTokens` 仍是真实上下文口径（感知 `autoFoldAt` 按它算），别把开销减进它；`autoTruncates` 为 false 时 `targetTokens` 照给但不兑现 |
| 输入校验不合规：起步 `input` vs 中途 `pullInput` vs `submit` | 起步抛 RangeError、一条不写；中途已有半个 run 的日志，走 `fail()` 落 `core.error(input)` 收口。同一回调里抛错却是 fail-open（多半是宿主瞬时故障）。submit 同步抛 RangeError、一条不写；注册表与占名额方不一致时同步拒，登记到开箱窗口里入箱的在开箱时剔除并 warn |

### fail-open 例外（本包相关行）

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| `allowConfigDrift: true` | 续跑时配置变了照样放行 | 宿主显式声明自担；缺省拒绝 |
| Socket 暂停意见里的 `code` / `reason` 不合规 | 改正（丢码、按 host）后照常暂停，记一条模型不可见的 `core.error(input)` | 标注写错不能把受控暂停变成 error、丢掉续跑凭据；记在时间线上，不是静默 |
| `pullInput` 回调抛错 | 记一条模型不可见的 `core.error(host)`，当这次没有、run 照跑 | 后果只是晚一个空档送达，消息仍在宿主队列；返回值不合规不在此列（fail-closed） |
| 图片引用的 blob 取不到（`not_found` / 没配 BlobStore） | 引用原样交给降级层，落 `[image unavailable]` 占位、记 lossy，run 照跑 | 被清理的一张旧图不该让整个会话卡死；其它存储错误不在此列（走模型调用失败与重试判定） |
| `transcriptOf` 读不出的事件（升级失败、形状不合规） | 落一行 unreadable，其余照出；`session_recall` 取它仍拒绝（不透传原始行） | 一条坏事件不该让整个会话打不开；认不出壳的行只计数 |
