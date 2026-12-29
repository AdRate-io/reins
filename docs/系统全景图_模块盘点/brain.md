# @reinsjs/brain 模块盘点

> 依据 2026-09-14 的 `packages/brain/src/` 源码写成（D1 lazy-tools、D3 approval `ttlMs` 落地后更新）。与 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §9 有出入处以代码为准，出入已在文末"核心设计决策"与文中注明。2026-12-15 可信通道实施后同步分支草稿形状、分支工具结果信任、recall 表头、handoff 触发消息与审批 / halt 文案（方案 `docs/implementation-plans/2026-12-15-可信通道.md`）。

## 架构概览

`@reinsjs/brain` 是 reins 预装的"驾驭经验"。`package.json` 里只有一个依赖：`@reinsjs/core`（`workspace:*`）；主入口零 Node 内置依赖，只用 Web 标准 API，唯一的 `node:*` 在子路径 `@reinsjs/brain/node`（文件系统技能载体 `fsSkillSource`，tsup `removeNodeProtocol: false`，`pnpm check:dist` 核对）。它不含循环、不含存储实现、不含降级层，只提供十五个可单独装拆的模块。

每个模块都是一个工厂函数 `xxx(options): Socket`，返回 core 定义的 `Socket`（`packages/core/src/loop/types.ts`）。Socket 只有五个钩子（`beforeModel` / `afterModel` / `beforeTool` / `afterTool` / `onTurnEnd`）加两项静态贡献（`tools` / `systemPrompt`，run 起步时算一次、整个 run 不变，用于满足 prompt cache 约束、续跑补齐 pending 时在场、并计入 `configHash`）。模块只依赖这份契约，不依赖 `runLoop` 的实现。

宪法一在这里的落点：模块只做四件事——让模型看见（perception）、给它能力（compact / pins / spill / handoff / memory 的工具）、给它边界（approval / budget / spill 的上限）、给它记录（各模块 emit 的事件）。任何"框架替模型决定"的动作都只是兜底（阈值折叠、连续整理上限、预算触顶暂停）。

| 模块 | 用到的钩子 | 静态贡献 | 缺省是否推荐开启 | 缺少存储时 |
| --- | --- | --- | --- | --- |
| perception | beforeModel | 无 | 推荐默认 | 不依赖存储 |
| compact | beforeModel、afterModel、afterTool、onTurnEnd | 工具 `compact`、`recall`（`recall: false` 可关）；规则提示 `COMPACT_RULES` | 推荐默认（E3c 改判，取代 E3 / E3b 的"不默认"） | 不依赖存储（recall 读 EventLog） |
| pins | beforeModel、afterTool | 工具 `pin`（`tool: false` 可关）；规则提示 `PIN_RULES`（仅带工具时贡献） | 推荐默认 | 不依赖存储 |
| spill | afterTool | 工具 `fetch_blob`（`tool: false` 可关）；规则提示 `SPILL_RULES` | 推荐默认（阈值 16k） | 无 `BlobStore` → **外溢自动关闭**并告警一次，大结果原样通过；声明 `overflow: "truncate"` 的工具照常截断。注意工具与规则仍注册（缺 BlobStore 不影响注册；静态贡献是经 `ownToolsGuard` 按 setup 解析的函数，只有撞名时不注册），调用时返回 isError |
| handoff | afterTool、onTurnEnd | 工具 `handoff`；规则提示 `HANDOFF_RULES` | 不默认 | 不依赖存储 |
| memory | 开了 `index` 才有 beforeModel（委托内部 `pins()` 常驻快照） | 工具 `memory` 与规则提示 `MEMORY_RULES`（开了 `index` 换 `MEMORY_INDEX_RULES`），均为按 `SocketSetup` 算一次的**函数形态** | 不默认（`index` 也不默认） | 无 `MemoryStore` → **工具与规则都不注册**（§5"缺则不注册"）并告警一次 |
| approval | beforeTool | 规则提示 `APPROVAL_RULES`（无工具） | 推荐默认 | 不依赖存储 |
| budget | afterModel、onTurnEnd | 无 | 推荐默认 | 不依赖存储 |
| skills | 无钩子 | 工具 `skill_read`（`resultTrust: "system"`）与规则提示 `SKILL_RULES` + 菜单，均为按 `SocketSetup` 算一次的**异步函数形态**（菜单只读载体一遍） | opt-in：给了 `source` 即开 | 无 `source`、或 `root/` 下无一份合规 SKILL.md → **工具与菜单都不注册**并告警一次；不合规的单份技能跳过、各告警一次 |
| halt-on-failure | beforeTool | 无 | opt-in；推荐注册在最前 | 不依赖存储 |
| stop-after | beforeModel（名单校验）、onTurnEnd | 无 | opt-in | 不依赖存储 |
| lazy-tools | beforeModel、beforeTool | 工具 `tool_find`（`resultTrust: "system"`）与规则提示 `LAZY_TOOL_RULES` + 菜单（每件 `lazy: true` 的工具一行（宿主 + 注册在它之前的 Socket 贡献，2026-09-22 起）），按 `SocketSetup` 算一次的函数形态 | opt-in：装了即开（无 eval 不进 README 推荐，eval 见 `examples/eval/fixtures/tool-discovery`） | 宿主没有一件 `lazy: true` 的工具、或已有同名 `tool_find` → **工具与菜单都不注册**并告警一次 |
| sessions（2026-12-07；搜索 2026-12-12） | 无钩子 | 工具 `session_list` / `session_search`（宿主给了 `source.search` 才有）/ `session_read` / `session_recall`（结果缺省 untrusted）与规则提示 `sessionsRules(withRecall, withSearch)`，按 `SocketSetup` 算的函数形态 | opt-in：要给 `source`（宿主的 `SessionSource`） | 不依赖存储（读 `ctx.log`；外溢原件读 `ctx.blobs`，没有就回一句"no blob store"） |
| clock（2026-12-13） | 无钩子 | 工具 `current_time`（`risk: "low"`、`replayable: true`、结果缺省 untrusted），按 `SocketSetup` 算的函数形态；**不贡献系统提示** | opt-in：装了即开 | 不依赖存储 |
| branches（2026-12-08；2026-12-15 由 forks 改名） | 无钩子 | 工具 `fork` / `branch_send`（给了 `kinds` 另有 `delegate`、给了 `stop` 另有 `branch_stop`；全部 `risk: "low"`、`replayable: true`）与规则提示 `BRANCHES_RULES`（按实际注册的工具追加停止句与名册），按 `SocketSetup` 算的函数形态 | opt-in：要给 `dispatch` | 不依赖存储（读写 `ctx.log`：复制主会话、写任务、读分支结局）；所有分支须与主会话共用 EventLog / BlobStore / 注册表，各类 agent 共用名额登记表 |

缺省开关的依据：`docs/archive/2026-10-30-决策日志DECISIONS-0.1至0.4.md` 2026-09-09 **E3** 行（spill 8k → 16k；compact / memory / handoff 不默认；perception / pins / budget / approval 推荐默认）与 2026-09-10 **E3c 结论**行（compact 含清单与 recall 后改为**推荐默认**，memory / handoff 仍不默认，其余不变），以及 `docs/待处理任务.md` 的 E3 / E3c 行。

注册顺序有两处敏感（`onTurnEnd` 第一个给意见的 Socket 说了算）：handoff 应排在 compact 等可能返回 `pause` 的模块**之前**（否则回执说了交接却被别人暂停，回执撒谎）；budget 应排在 handoff **之后**（模型已决定交接就让它交接）。stop-after 排在 handoff 之后、compact / budget 之前（排在 handoff 前会吞掉已回执的交接）；halt-on-failure 建议排在**最前**（block 短路，后面的 Socket 看不到被拦的调用）。approval 建议排在 `sockets` **末尾**（至少在会 `rewrite` 入参的钩子之后），这样判定的是真正要执行的入参。

十五个模块共用的几条写法约定：

- **规则提示同一形状**：带规则提示的模块（compact / pins / spill / handoff / memory / approval）都接受 `rules?: string | false`——缺省用内置文案，传字符串替换，传 `false` 则本模块完全不碰系统提示（宿主自己把导出的常量放进去）。
- **运行时文案一律英文**：给模型看的文字进的是模型上下文，英文 token 更省、各家模型都熟；给人看的告警与构造期错误同样英文（宿主日志里看到的），注释与 docs 才是中文（AGENTS.md 熵控基线）。
- **纯函数层单独成文件**：`tiers.ts` / `reading.ts` / `plan.ts` / `preview.ts` / `paths.ts` / `commands.ts` 与 `checkBudget` / `evaluatePolicy` 都不碰事件与存储，可单测、可回放、可被宿主复用。
- **构造期就拒绝非法配置**：档位边界非严格升序、`maxConsecutive < 1`、`maxTextLength < 1`、`overshootTolerance ∉ [0,1)`、`maxResultTokens < 1`、pin spec 重名、预算上限非正数，都在 `xxx()` 调用时抛 `RangeError`，不留到跑起来才炸。
- **占位回执**：compact / pins / handoff 的工具 `execute` 只返回一句"工具在场但 Socket 没装"的占位串，正常路径下必被 `afterTool` 换掉——模型看到它就说明装配漏了一半。

## 文件清单

| 文件路径 | 职责 |
| --- | --- |
| `packages/brain/package.json` | 包声明：`@reinsjs/brain`，唯一依赖 `@reinsjs/core`，ESM、`sideEffects: false`；exports `.` 与 `./node` 两个入口 |
| `packages/brain/tsup.config.ts` | 两个入口（index / node）；`removeNodeProtocol: false` 保住 `node:` 前缀 |
| `packages/brain/src/index.ts` | 门面：十五个模块目录的 `export *`，文件头一句话概括每个模块 |
| `packages/brain/src/clock/index.ts` | clock 子模块聚合导出 |
| `packages/brain/src/clock/clock.ts` | `clock(options): Socket`（2026-12-13）：构造期三项校验；`ClockOptions`；内部 `validateCurrentTimeArgs`（只判形状、精确去重保序）、`isValidTimeZone`（构造期与执行期共用）、`localTime`（`formatToParts` 自拼，偏移自己算不读 `longOffset`，踩坑 63）、`renderCurrentTime`；撞名经 `ownToolsGuard` |
| `packages/brain/src/clock/rules.ts` | `CLOCK_SOCKET_NAME`、`CURRENT_TIME_TOOL_NAME`、`currentTimeToolDescription(defaultTimeZone?)`（末句按是否配缺省时区二选一）、`CURRENT_TIME_INPUT_SCHEMA`、上限 `CURRENT_TIME_MAX_ZONES` 10 / `CURRENT_TIME_ZONE_MAX` 64 |
| `packages/brain/src/clock/clock.test.ts` | 输出逐字（UTC 一行、多时区与不认识、去重、原文行首、defaultTimeZone 三种、日界线、夏令时前后、零点 h23、非整点偏移、同一次只取一次时刻）；入参校验各文案与码点长度；构造期校验；工具形状与说明二选一；不贡献系统提示；同名顶掉告警一次；与 runLoop 集成（untrusted、无 `tool_started`、Invalid arguments） |
| `packages/brain/src/node.ts` | `@reinsjs/brain/node` 入口：`fsSkillSource(dir, { root? })`，`<dir>/<name>/SKILL.md` → `${root}/<name>/SKILL.md`；隐藏项与符号链接不列，read 二次防穿越并 realpath 防链接逃逸；ENAMETOOLONG / ELOOP / EACCES 等当"不存在"（不让宿主绝对路径进模型上下文） |
| `packages/brain/src/node.test.ts` | fsSkillSource 在真实临时目录上的用例（列 / 读 / 越界 / 隐藏 / 符号链接 / 接到 skills()） |
| `packages/brain/src/redaction.recipe.test.ts` | D5 脱敏配方的可执行版本（与根 README "Redacting what reaches the log" 逐字一致）：afterTool 草稿脱敏 + `append` 包装，锁住"脱敏 Socket 须排在 spill 前否则 blob 漏原文""包装管日志与模型视图、管不到 yield 出去的对象""客户端回填结果只有包装拦得住" |
| `packages/brain/src/resident-context.recipe.test.ts` | 常驻上下文配方（与 brain README "Resident context that survives compaction" 逐字一致）：当前工单作快照 pin（2026-12-04 起不再用记忆索引作例子，避免与内置 `memory-index` 同名），锁住"开场一份、段内数据变了不刷新、整理后刷新且视图只有一份" |
| `packages/brain/src/gateway-tool.recipe.test.ts` | 网关型工具（一件工具转发数百操作，如 TikTok `tool_execute`）的审批配方，与 tools-mcp README "Gateway-style servers" 逐字一致：锁住"按工具名写的 deny 放跑了删除"（反面）、"按入参里的操作名判就拦得住"、"ask 段的审批摘要带真实操作名"、"不配规则时缺省 byRisk 连只读也问人（fail-closed）" |
| `packages/brain/src/shadowed-tools.test.ts` | 自带工具撞名：排在前面的 Socket 声明全部八个脑子工具名时七个模块都不注册、规则不进提示、各告警一次且解析两遍不重复；只撞 recall 也整个不注册；同一对象不算撞名；没撞名照常；runLoop 下别人的 handoff / compact / pin 调用不交接、不整理、不落 pin（宿主 pin 照常），别人的 fetch_blob 在时 spill 不外溢 |
| `packages/brain/src/composition.test.ts` | 按 README 推荐顺序整套同装的集成用例（全库审查 2026-11-25 #70）：haltOnFailure → handoff → stopAfter → compact → budget → pins → lazyTools → approval 装在一起时的顺序约定与跨 run 的停止 / 续跑场景 |
| `packages/brain/src/repeats.cross.test.ts` | 笔记在一次请求里只出现一次（2026-12-29）：compact + pins 配真降级层（fetch 三条线、pi 两条线），数请求体里原文的次数与位置；`contextEstimate` 与送出视图一致、阈值兜底前后各一次。为此 brain 的 devDependencies 有两个降级层包，运行时依赖仍只有 core |
| `packages/brain/src/act-then-announce.recipe.test.ts` | "先做再通知"配方（与 brain README "Act, then announce" 逐字一致）：锁住"同批前一个失败则通知与收尾都被拦、run 不停"与"全部成功则本轮即 done" |
| `packages/brain/src/shared/batch.ts` | `batchOf(ctx, module)`：取 `ctx.batch`，缺失（宿主装出两份 core、旧循环不填）时抛可读错误，halt-on-failure 与 stop-after 共用；`batchEventsOf(ctx)`（`ctx.batch.events`，旧循环不填时为空）与 `mergeEvents(head, tail)`（同一会话两段事件拼接、按 seq 去重，不按宿主 `newId` 生成的 id，踩坑 62），pins、handoff、compact 共用（2026-12-12，BUG-261212-6） |
| `packages/brain/src/shared/own-tools.ts` | 自带工具撞名的统一处置（全库审查 #51）：`shadowingToolName(bound, own)`（同名且不是同一对象；给名字时同名即撞）、`shadowedToolWarning`、`ownToolsGuard`（按名字只告警一次）、`ownsTool(ctx, tool)`（钩子确认本 run 绑定的是自家那件）；compact / spill / pins / handoff / memory / skills / lazy-tools / sessions / branches / clock 共用 |
| `packages/brain/src/shared/paths.ts` | memory 与 skills 共用的根目录限定路径规范化 `resolveRootedPath(raw, root, field)`：拒绝 `.` / `..` / 反斜杠 / 百分号编码 / 控制字符 / 段首尾空白，折叠重复斜杠 |
| `packages/brain/src/shared/segment.ts` | 段判据（compact、pins、perception 共用）：`atSegmentStart`、`modelActedSinceLastCompaction`、`currentSegment`、`timelineSoFar`，全从时间线读 |
| `packages/brain/src/shared/view.ts` | 共用的带行号文件视图 `formatFileView`（范围、按字符上限逐行截断并提示续读；`enforceLimit` 硬上限模式给 skills：带范围也截、超长单行切开）与 `byteLength` / `humanSize` / `splitLines` / `numbered` |
| `packages/brain/src/perception/index.ts` | perception 子模块聚合导出 |
| `packages/brain/src/perception/perception.ts` | `perception(opts): Socket`：构造期调 `assertLimits(…, "perception.limits")`（与 budget 同一校验）；beforeModel 算读数、渲染、与可见的上一条说明按文字判重，不同才 emit `system_note(kind=perception)` |
| `packages/brain/src/perception/reading.ts` | 纯函数算读数：模型轮数、会话累计 token、整理次数（按 `timelineSoFar`，含本轮投影新造的阈值 compaction）、外溢条数、有没有媒体被拒后移出（`mediaOmitted`）、预算最紧一维余量；上下文读 `ctx.budget.contextTokens`（2026-12-25 起不自己校准，`contextOverheadOf` 仍原名转出） |
| `packages/brain/src/perception/render.ts` | 读数 → 给模型看的英文说明文字；含"折叠到底拿走了什么"那句（E3 实测补的；有媒体被拒后移出时补一句例外，否则"上文逐字都在"不成立） |
| `packages/brain/src/perception/tiers.ts` | 档位离散化：`rangeTier` / `countTier` / `percent` / `compactNumber`，以及边界严格升序的构造期校验 |
| `packages/brain/src/perception/perception.test.ts` | perception 的全部用例（档位、判重、校准、与 runLoop 集成） |
| `packages/brain/src/compact/index.ts` | compact 子模块聚合导出 |
| `packages/brain/src/compact/compact.ts` | `compact(opts): Socket`：注册 `compact` / `recall` 工具与规则提示，afterTool 落 compaction 并换回执（算 `pinsKept` 的时间线拼上本批事件，同批前面的 pin 取代了旧 pin 时旧的不进 `pinsKept`；`decidedBy` 仍按 `timelineSoFar` 判），onTurnEnd 查连续整理上限 |
| `packages/brain/src/compact/plan.ts` | 纯函数 `planCompaction`：算切点、幸存者、被吸收的旧摘要、被折叠工具结果清单与对话目录；`parseCompactArgs` 把仍传来的旧参数 `keep` 接进摘要；另有按轮分段与连续整理计数 |
| `packages/brain/src/compact/conversation.ts` | 对话目录：`foldedConversation(scope, timeline)` 挑出被折叠的用户消息与它前面那条模型答复（后者在完整时间线上认），`renderFoldedConversation` 按先后排成一份（最近 40 条用户消息连同其间的答复逐行，更早的用户消息与答复各一行 seq） |
| `packages/brain/src/compact/request.ts` | 到线请模型整理：`DEFAULT_FORCE_AT`（两级）、`renderCompactRequest`（按 attempt 换措辞）、`isCompactRequest`、`compactRequestedSinceLastCompaction` / `compactRequestsSinceLastCompaction`、`contextUsageRatio`（全从时间线读，无跨轮状态）；`modelActedSinceLastCompaction` / `timelineSoFar` 从 shared/segment.ts 再导出 |
| `packages/brain/src/compact/recall.ts` | `recall({ seq, media? })` 工具：从本会话日志按 seq 逐字取回一条被折叠的工具结果、用户消息（含媒体）或模型自己的答复，给了 `media` 只取其中第几个媒体片段；用户消息的表头经 sessions `authorOf` 写作者与来源（分支回复、分支任务、宿主投递不再一律说成 "user message"）；原片段上的 system 在工具出口被截到 untrusted |
| `packages/brain/src/compact/rules.ts` | compact / recall 的工具名、工具说明与规则提示：`compactRules({ force, recall, autoTruncates, manifest, perception })` 按开关拼（全部缺省 true，类型 `CompactRulesOptions`，与 `handoffRules(carryPins)` 同惯例），`COMPACT_RULES` 是缺省组合；`compactToolDescription(recall, manifest)`、`COMPACT_TOOL_DESCRIPTION`、`RECALL_TOOL_DESCRIPTION`。参数说明在 `compact.ts` / `recall.ts` |
| `packages/brain/src/compact/compact.test.ts` | compact 的全部用例（自决整理、阈值兜底与连续上限、recall、纯函数层；同批两次整理的 `decidedBy` 不变、同批先替换 pin 再整理时 `pinsKept` 不含被取代的旧 pin） |
| `packages/brain/src/pins/index.ts` | pins 子模块聚合导出 |
| `packages/brain/src/pins/pins.ts` | `pins(opts): Socket`：宿主 `PinSpec` 在 beforeModel 判重追加（常驻快照 `snapshot` 只在段起点取，`refreshSnapshots`），模型 `pin` 工具在 afterTool 落事件（按编号换与撤；编号与取代关系按截至此刻的完整时间线 + 本批事件算，同文判重看视图 + 本批）；含入参解析 `parsePinArgs`（只管形状）、随上限变的 `pinInputSchema(max)`、给模型的回执（模块内）、`isSnapshotPin` |
| `packages/brain/src/pins/rules.ts` | `pin` 工具名、工具说明 `PIN_TOOL_DESCRIPTION`、规则提示 `PIN_RULES`（讲处境，逐字经真模型对照） |
| `packages/brain/src/pins/pins.test.ts` | pins 的全部用例（宿主 pin、模型 pin、与 compact 的幸存端到端、常驻快照按段刷新、构造与纯函数；同批两次替换同一条第二次报已取代、同批再钉同文判重、替换同批刚钉的那条） |
| `packages/brain/src/spill/index.ts` | spill 子模块聚合导出 |
| `packages/brain/src/spill/spill.ts` | `spill(opts): Socket`：afterTool 超限外溢进 BlobStore 并替换成预览，`fetch_blob` 工具按字符偏移分段取回、按会话引用授权 |
| `packages/brain/src/spill/preview.ts` | 纯函数：度量文本（字符 / 行 / token）、按 token 上限裁一段、首尾预览、千分位格式化 |
| `packages/brain/src/spill/rules.ts` | `fetch_blob` 工具名、工具说明与规则提示 `SPILL_RULES` |
| `packages/brain/src/spill/spill.test.ts` | spill 的全部用例（外溢、fetch_blob 取回、resultPolicy、无 BlobStore、纯函数） |
| `packages/brain/src/handoff/index.ts` | handoff 子模块聚合导出 |
| `packages/brain/src/handoff/handoff.ts` | `handoff(opts): Socket`：afterTool 只记入参并回执（不报 pin 条数），onTurnEnd 才算意图并返回 `{ handoff }`；排版开场说明、`carriedPins(ctx, extra?)` 带走轮末仍生效的 pin（视图 + 本批落下的，照带原 pin 的 `trust`）、被打断时从日志重建意图；`lastVisibleUserMessage(events)` 返回 `{ eventId, text }`（文本经 core `textOfParts` 拼、去首尾空白），模型没给触发消息时意图带 `triggerEventId`，core 按事件引用复用（可信通道） |
| `packages/brain/src/handoff/rules.ts` | `handoff` 工具名；`handoffToolDescription(carryPins)` / `handoffRules(carryPins)` 按是否带 pin 出工具说明与规则提示（`carryPins: false` 时不提 pinned notes，缺省逐字不变），`HANDOFF_TOOL_DESCRIPTION` / `HANDOFF_RULES` 是传 true 的常量 |
| `packages/brain/src/handoff/handoff.test.ts` | handoff 的全部用例（交接流程、带 pin、同轮多工具、审批同轮的 R2 重建、停止后开口与批准时顺带开口都不交接、回执作废条件逐字；同批 pin：先替换再交接 / 交接在前替换在后都带 v2、beforeModel 注入的宿主 pin 只一份、宿主 pin 当轮刚变只带新的、`carriedPins(ctx, extra)` 去重与取代；`carryPins: false` 时说明与规则不提 pin；模型给的触发消息与用户原话逐字相同也记在模型名下、`lastVisibleUserMessage` 返回 id 与多段按换行拼） |
| `packages/brain/src/memory/index.ts` | memory 子模块聚合导出 |
| `packages/brain/src/memory/memory.ts` | `memory(opts): Socket`：静态贡献 + 开了 `index` 时的 beforeModel；工具（`risk: low`、`replayable: false`；`readOnly` 时用只读版说明 / schema / validate、`replayable: true`、非 view 一律 isError 不碰存储、不发 writeIf 告警，2026-12-15）execute 先校验 namespace 返回值（不合规 isError、每实例告警一次），再执行命令、逐条 emit 执行结果带出的 `memory_op`；传给执行层的 `seen` 在 `execute` 里现读整条会话日志推（2026-12-25）；缺 MemoryStore 则不注册并告警一次，有 MemoryStore 却没有 `writeIf` 则照常注册、告警一次（写与删退回直接覆盖）；`MemoryScope`（namespace 的参数）、`MemoryIndexOptions`（含 `firstLineMaxChars`、`onError`）与构造期校验 `resolveIndex`；索引快照函数（三种形态、不抛错；失败经 `reportIndexFailure`：给了 `onError` 逐次交它、否则告警一次）交给内部 `pins()` |
| `packages/brain/src/memory/memory-index.ts` | 记忆索引的排版与读取：`renderMemoryIndex`（纯函数，可带空的常设目录）、`loadMemoryIndex`（经 `bindMemoryFs` 与工具读同一块存储，只列可达的键与还没有文件的常设目录，16 个一批并发读、放不下即停只计数、单个文件读失败跳过并计数、批间看 signal）、`MEMORY_INDEX_PIN_NAME` 与缺省上限常量；不进公开导出的 `readMemoryIndex`（`loadMemoryIndex` 本体，另带出模型看完就算看过的文件）与 `renderDirectoryFiles`（删除文件夹被拒时列出里面的文件；变了的放全文，放不下的记在 `cut`），2026-12-25。一条长什么样分两种：目录 `listedEntry` 一律路径 + 首行、不加标注；删文件夹被拒 `detailedEntry` 短的全文、长的首行、逐条标明（2026-12-26） |
| `packages/brain/src/memory/commands.ts` | 六个 command 的入参 schema（另有只读版 `MEMORY_READONLY_INPUT_SCHEMA` 与 `parseMemoryViewCommand`、`MEMORY_READONLY_TEXT`）、解析与在 `MemoryFs` 上的执行（view / create / str_replace / insert / delete / rename），命名空间与常设目录绑定 `bindMemoryFs`（存储有 `writeIf` 时挂上 `MemoryFs.writeIf`），常设目录补祖先 `expandMemoryDirectories`；写与删经 `writeBack`、单文件 rename 经 `renameFileIf` 走条件写，落空回冲突（2026-12-12）；给了 `seen` 时 `refuseUnseen` / `refuseUnseenDirectory` 先比对模型看到的是哪一版，不符就不动、附上现在的内容；`MemoryOutcome.ops` 是要留的痕（2026-12-25） |
| `packages/brain/src/memory/seen.ts` | 模型看到的是哪一版记忆（2026-12-25，不进公开导出）：`contentDigest`（SHA-256 前 16 位十六进制，不 trim）、`directoryDigest`、`seenMemoryOf(events, toolCallId)`（真源：从日志里的 `memory_op` 摘要与目录快照的 `meta.memoryIndex.digests` 推，形状不对当没有） |
| `packages/brain/src/memory/paths.ts` | `MEMORY_ROOT` 与 `resolveMemoryPath`：把 `/memories` 传给 shared 的 `resolveRootedPath`，薄包装；`hasMemorySegment`（键含 `memories` 段 ⇔ 模型经 memory 可写），memory 的 namespace 校验与 skills 共用，登记全景图真源索引 |
| `packages/brain/src/memory/rules.ts` | `memory` 工具名、工具说明与规则提示。规则由 `memoryRules({ index?, guidance? })` 拼：机制（目录从哪来、以后的会话凭什么找到一份记忆，开与不开索引两版）+ 做法 `MEMORY_GUIDANCE`（宿主可经 `guidance` 换掉或关掉）+ 固定一句不存密钥；`MEMORY_RULES` / `MEMORY_INDEX_RULES` 是缺省组合。只读版 `MEMORY_READONLY_TOOL_DESCRIPTION` / `MEMORY_READONLY_RULES` / `MEMORY_INDEX_READONLY_RULES` 共用机制里的"怎么找"一段，没有做法。另有索引的开头说明、空目录句、读不出来句 |
| `packages/brain/src/memory/rules.test.ts` | 规则原文的字面量（开 / 不开索引 × 三种 `guidance`、只读两版），`memory({ guidance })` 经 runLoop 送达与三种构造期报错（2026-12-26） |
| `packages/brain/src/memory/memory.test.ts` | memory 的全部用例（路径限定、入参解析、六个命令、命名空间、常设目录、与 runLoop 集成） |
| `packages/brain/src/memory/seen.test.ts` | 改记忆前比对版本（2026-12-25）：看过后用户改了 / 没看过 / 目录里只有一行的与首行之外还有内容的 / 自己连续改 / 同批 view + 写 / 删文件夹 / 跨 run / 无 `writeIf` / 读日志失败，都经 runLoop；`seenMemoryOf` 与摘要的纯函数用例 |
| `packages/brain/src/memory/read-only.test.ts` | 记忆整块只读（2026-12-15）：独立说明与 schema、validate 报错只提 view、execute 绕过 validate 也不碰存储、规则两版与 `rules` 替换、不发 writeIf 告警、构造期校验、经 runLoop 读得到写不进 |
| `packages/brain/src/memory/write-if.test.ts` | 记忆条件写（2026-12-12，BUG-261212-7）：两个会话编辑 × 编辑、改名 × 编辑、整份覆盖 × 编辑、删除 × 编辑在三种调度（先后 / 并发 / 都到 tool_started 后放行）下结果等价某种串行；没有 `writeIf` 的存储退回覆盖写；单文件 rename 条件写各分支（预检后别人建了目标、源被改撤掉目标、目标也被改不撤、隐含目录仍回已存在）；`bindMemoryFs` 只在有 `writeIf` 时挂上且不丢 this；经循环的冲突文案与不留 `memory_op`、同批两次编辑只有成功那次的 `memory_op` 进 `batch.events`；告警一次且与撞名告警互不干扰 |
| `packages/brain/src/memory/memory-index.test.ts` | 记忆索引：排版（一律首行 / 空、首行截断、先估后加）、按 namespace 读与读满即停、与 runLoop 集成（untrusted / system 两档、规则切换、段内不刷新整理后刷新、读取失败与旧索引沿用、namespace 只拿 `{ sessionId, principal }` 与 fail-closed、工具没注册不出索引、构造期校验） |
| `packages/brain/src/approval/index.ts` | approval 子模块聚合导出 |
| `packages/brain/src/approval/approval.ts` | `approval(opts): Socket`：`evaluatePolicy` 管线（未知 → deny → ask → allow → unmatched）与 beforeTool 的三种落点；`findExpiredApproval` 纯函数（D3 批准有效期）；缺省拒绝理由（`unknown tool` / `policy … does not allow calling` / `no policy allows calling`）回显模型给的工具名一律经 core `quoteToolName`——拒绝理由经 block 进框架结果（system，不加框） |
| `packages/brain/src/approval/rules.ts` | 规则提示 `APPROVAL_RULES`：要等人批不是出错、被拒别换写法再试（2026-12-15 删"等待期间别重复调用"与过期常驻句 `APPROVAL_EXPIRY_RULE`：过期背景只在过期那一刻的结果里给） |
| `packages/brain/src/approval/approval.test.ts` | approval 的全部用例（简写与摘要、管线、与 runLoop 集成、R1 的 validate 前移、D3 有效期：期内执行 / 过期拒绝留痕 / 纯函数边界 / 文案与构造校验） |
| `packages/brain/src/budget/index.ts` | budget 子模块聚合导出 |
| `packages/brain/src/budget/budget.ts` | `budget({ limits, note?, code? }): Socket`：单次 run 四维上限定义、`assertLimits(limits, label)`（只认四维、已删的 contextTokens 与未知键构造期拒绝，perception 共用）、`checkBudget` 纯函数、onTurnEnd 触顶即 `pause(budget)`（`batch.resumed` 的批查同一份上限）；缺省原因码 `BUDGET_PAUSE_CODE` |
| `packages/brain/src/budget/budget.test.ts` | budget 的全部用例（纯函数、只认四维与 contextTokens 已删的构造期报错、四维各自触顶、收尾轮不拦、续跑再批一份、缺省说明逐字；补跑批 `toolCalls: 1` 即停、补跑后作答不停、resumed 批四维都查、`ctx.batch` 缺失不抛） |
| `packages/brain/src/halt-on-failure/index.ts` | halt-on-failure 子模块聚合导出 |
| `packages/brain/src/halt-on-failure/halt-on-failure.ts` | `haltOnFailure({ counts?, applies?, warn? }): Socket`：beforeTool 按 toolCallId 在 `ctx.batch.calls` 定位，前面有算数的失败结果或挂起的调用即 block；`haltedText` 文案点名最初那个（工具名与 toolCallId 都经 core `quoteToolName`）；无状态 |
| `packages/brain/src/halt-on-failure/halt-on-failure.test.ts` | 用例：[F, A, B] 拦下与点名、抛错算失败、counts / applies、等审批被拦且批准后不补执行、中止后补跑仍拦、rewrite 后定位与排在 approval 前、batch 缺失报错 |
| `packages/brain/src/stop-after/index.ts` | stop-after 子模块聚合导出 |
| `packages/brain/src/stop-after/stop-after.ts` | `stopAfter({ tools, warn? }): Socket`：构造期校验名单；beforeModel 对照 `ctx.tools` 告警拼错的名字；onTurnEnd 本批名单工具成功、无失败无挂起、补跑批与回填收尾批后无新用户消息即 `"stop"` |
| `packages/brain/src/stop-after/stop-after.test.ts` | 用例：成功即停且先于 budget、失败 / 自身 isError / 被拦不停、审批续跑无新输入收尾、遗留收尾遇新输入不停、[handoff, end_run] 交接兑现、构造校验与告警、batch 缺失报错；客户端工具回填补齐最后一项（`[client_tool, end_run]` 直接 done、`[handoff, client_tool]` 直接交接、投影期间非停止中止照样收尾、带新消息不收尾、同批有失败不收尾） |
| `packages/brain/src/skills/index.ts` | skills 子模块聚合导出 |
| `packages/brain/src/skills/skills.ts` | `skills(opts): Socket`：`assertSkillsRoot`（拒绝带 `memories` 段或是 `/memories` 祖先的 root）、`loadSkillMenu` 读菜单（按 setup 缓存、按 name 排序）、`parseSkillReadInput` 校验入参、`skill_read` 工具（`risk: low`、`resultTrust: system`、硬上限视图、`resultPolicy.maxTokens = 2 × maxReadChars + 256`、载体异常兜住只告警）；菜单与 `skill_read` 把带 `memories` 段的键当不存在；缺 source / 空菜单 / 工具表（宿主或排在前面的 Socket）已有同名都不注册 |
| `packages/brain/src/skills/constants.ts` | 零依赖字面常量：`DEFAULT_SKILLS_ROOT`、`SKILL_FILE_NAME`、`SKILL_NAME_RE`（node.ts 与 inline.ts 共用同一份） |
| `packages/brain/src/skills/frontmatter.ts` | 纯函数 `parseSkillMarkdown`：只认 `name` / `description`，逐行 `key: value`，对齐 YAML 的几处语义（BOM、`>` / `\|` 块标量、` #` 注释、重复键后者优先、嵌套字段跳过）；description ≤ 1024 |
| `packages/brain/src/skills/inline.ts` | `inlineSkills({ name: SKILL.md 文本 \| { 文件: 内容 } }, { root? })`：字符串预填的只读 SkillSource（Workers、或正文来自别处如 AdRate CLI）；键与文件路径不合规直接抛错 |
| `packages/brain/src/skills/rules.ts` | `skill_read` 工具名 / 说明 / 入参 schema、规则提示 `SKILL_RULES`、菜单排版 `renderSkillMenu` |
| `packages/brain/src/skills/skills.test.ts` | skills 的全部用例（头部解析、菜单加载、入参与穿越、静态贡献与告警、读 / 附件 / 截断续读、与 runLoop 及 spill 集成） |
| `packages/brain/src/lazy-tools/index.ts` | lazy-tools 子模块聚合导出 |
| `packages/brain/src/lazy-tools/lazy-tools.ts` | `lazyTools(opts): Socket`：`summarizeTool` 缺省摘要、`lazyMenuOf` 从一张工具表（模块传 `setup.tools`）挑 `lazy: true` 做菜单（按名排序；给了第三参 `grouping` 时按 `groupOf` 分组，折叠组的工具只进 `groups[i].entries`）、`LAZY_GROUP_RE` 组名格式、`parseToolFindInput` 校验入参（有折叠组时多收 `groups`）、`succeededToolFindArgs`（不导出）配对成功的 `tool_find`、`revealedLazyTools(timeline, menuNames)` 从时间线重建已取回集合、`expandedLazyGroups(timeline, groupNames)` 推出展开过的组、`toolFindResultBound` 算 resultPolicy 上界（有折叠组时加按字符计的组清单与纠错句上界）、`checkGroupingOptions` 构造期校验；Socket 的 `tools` / `systemPrompt` 按 setup 缓存解析的 Promise（`collapsed` 一个 setup 只调一次），`beforeModel` 过滤本轮工具表并记下被藏的（`WeakMap<TurnContext>`），`beforeTool` 对未取回的菜单工具回 block；菜单工具用 `WeakSet<Tool>` 按对象同一性记 |
| `packages/brain/src/lazy-tools/rules.ts` | `tool_find` 工具名 / 说明 / 入参 schema（及有折叠组时的分组版 `TOOL_FIND_GROUPED_TOOL_DESCRIPTION` / `TOOL_FIND_GROUPED_INPUT_SCHEMA`）、规则提示 `LAZY_TOOL_RULES`、菜单排版 `renderLazyToolMenu(entries, groups?)`（折叠组一节标题 `LAZY_COLLAPSED_GROUPS_HEADER`）、`LazyToolGroup`、组清单 `renderLazyGroupListing` 与三句纠错（`groupInNamesText` / `toolInGroupsText` / `notAGroupText`）、`toolReferenceOf`（工具 → 引用段）、`renderLoadedTool`（引用段展开文本，走 core `renderToolReference`）与结果内容段 `renderToolFindResult`（说明文字 + 引用段 + 未列出点名） |
| `packages/brain/src/lazy-tools/lazy-tools.test.ts` | lazy-tools 的全部用例（摘要 / 菜单 / 入参 / 重建 / 上界纯函数；静态贡献与告警；与 runLoop 集成：首轮隐藏、取回后可见、block 文案、跨 run 重建、被拦的取回不算、前置 Socket（MCP 形态）的 lazy 工具进菜单并被藏、后置 Socket 的不藏且告警顺序、前置 Socket 同名 `tool_find` 不注册、× spill；原生路径：全表 + deferLoading、取回后仍延迟、未取回直调仍 block、取回那轮被折出视图则不延迟） |
| `packages/brain/src/lazy-tools/lazy-groups.test.ts` | 按组折叠的用例：没有折叠组时与改动前逐字相同（字面快照）；折叠组的菜单排版、全折叠省逐行一节、自定义 rules、`renderLazyToolMenu` 与模块一致、MCP 形态 Socket 的工具分组；分组版 `tool_find` 的说明 / schema、展开结果、isError 真值表、纠错句、`groups` 入参校验、按字符计的上界与 spill 不外溢；与 runLoop 集成（不展开直接按名加载、原生路径延迟名单、按 principal 折叠、`expandedLazyGroups` 跨折叠跨 run、改折叠集合续跑放行、`tool_find` pending 换形态续跑拒绝）；构造期与 setup 期校验 |
| `packages/brain/src/lazy-tools/lazy-groups.recipe.test.ts` | README "Folding tool groups" 配方：`collapsed` 按 principal 查宿主记录、run 后读 `expandedLazyGroups` 记下，用过的线下个 run 逐行列出 |
| `packages/brain/src/branches/index.ts` | branches 子模块聚合导出（只导出公开面：`branches` / `BranchesOptions` / `BranchDispatch` / `BranchStop` / `BranchStopHandle`、`branchReplyOf` / `branchReplyDraft` / `branchMessagesOf` / `branchApprovalCommentsOf` / `approvalCommentDraft` 与类型、`branchTaskOf`、四个来源常量与四个工具名） |
| `packages/brain/src/branches/branches.ts` | `branches(options): Socket`：构造期校验（dispatch / branchSessionId / warn / stop 是函数，`stopWaitMs` 0～60000 整数，`kinds` 1～8 项、`models` 1～16 项且须与 kinds 一起给，两者经同一个 `checkRoster` 校验名字正则与说明 trim 后 1～500 字无换行）；类型 `BranchDispatch`（start 带可选 `agentKind` / `model`，message 带 `startToolCallId` / `agentKind` / `model`）/ `BranchesOptions` / `BranchStop` / `BranchStopHandle`；`fork` 九步（读原始行 → 路径检查 → 不嵌套 → `forkPointOf` → 推导 id（`earlierClaims`：排在本次之前的 fork / delegate 调用推出同一 id 判撞车）→ 中止检查 → `forkSession`（`target_not_empty` 时比对 seq = atSeq 的事件 id 判重放 / 撞车）→ `writeTask`（atSeq + 1）→ 中止检查后 dispatch）；`delegate`（同骨架去掉复制，任务写在 seq 1、`meta.delegateKind` 与可选的 `meta.delegateModel`，判本次任务连类与模型一起比，dispatch 带 `atSeq: 0`、`agentKind` 与 `model`）；内部 `modelOf` 读分支 seq 1 的任务事件取别名，branch_send / branch_stop 共用；`branch_send`（不从分支发、经 `openedBranchOf` 找分支、草稿经 `branchMessageDraft`）；四件工具都声明 `resultTrust: "system"`（可信通道：成功结果是框架的话，不加框）；`writeTask` 写"开场白（system）+ 任务（model）"两段（`openingParts`，直接是落盘形状），`isTaskOf` 先按来源判、正文经 `bodyAfterOpening` 读（老日志单段任务也认得）；`branch_stop`（不从分支停、经 `openedBranchOf` 找分支，计时器从调宿主之前开始，宿主 `stop` 本身与 `settled` 都和同一计时器、signal 赛跑：settled 先到读分支结局按停止来源出结果、不调 afterLate（主会话自停且有遗言时结果是两段：`branchStoppedText + LAST_WORDS_LEAD` 不写 trust、遗言段显式 `trust: "untrusted"`）；计时器 / signal 先到出"已要求停止"或抛 reason，settled 之后调 afterLate；busy 与宿主抛错 isError）；dispatch / stop 抛错时已中止则抛 `signal.reason`，否则 isError + 告警一次；撞名经 `ownToolsGuard`（按实际注册的工具） |
| `packages/brain/src/branches/task.ts` | `branchTaskOf(raw)`（第一条来源 `fork.task`、ref 非空的 user_message；`meta.delegateKind` 合规时带 `agentKind`、`meta.delegateModel` 合规时带 `model`）、`delegateKindOf` / `delegateModelOf`（只看格式，不看当前名册）、`SEND_TOOL_NAMES`（`branch_send` + 老名 `fork_send`）、`openedBranchOf(timeline, branch, derive)`（真源：成功的 fork / delegate 调用里重新推导出 id 等于 branch 的那个，带 `agentKind`）；内部 `succeededCallIds`（配对结果 `isError === false` 的调用）、`deliveryIdOf`（`<会话>/<toolCallId>`）、`defaultBranchSessionId`（`<主会话>/fork/<toolCallId>`，fork 与 delegate 共用）、`deriveBranchId`（抛错 / 非字符串 / 不过 `isAddressableSessionId` / 等于主会话 → not ok 带原因）；`openingParts(opening, body)` / `bodyAfterOpening(content, opening)`（可信通道，真源索引「分支任务 / 追加消息的片段形状」：任务与追加消息写入与比对的唯一口径——现行两段、开场白显式 system；老日志单段 `[开场白]\n\n正文` 也读得回正文；只认内容，是不是任务由调用方先按 provenance 判） |
| `packages/brain/src/branches/reply.ts` | `branchReplyOf(raw, { registry? })`（结局走 core `runStatusOf`，paused 照带 `code` / `awaiting`，停止的另带 `stoppedBy`（core `run_paused.stoppedBy`，经 `checkRunPaused`，老事件按 note 推，2026-12-15）；范围 = 最后一条终结标记往前第一条 run 标记，是分支任务之后的 tools_bound 才取正文；最后一条 tool_call 之后的 model_text 换行拼接 trim）、`budgetPauses`（paused 且本身是单次运行触顶时：分支任务以来 `reason: budget`、未停止、`code === BUDGET_PAUSE_CODE` 的暂停数，每条经 `runStatusOf` 读）、`branchReplyDraft`（可信通道起至多三段、直接是落盘形状：① 框架的结局通知 `trust: "system"`——done 有回复是引导句 `branchReplyHeading`，否则各结局的无框正文，停止按 `stoppedNoticeBodyOf` 分四个来源，未停止的暂停经 `pausedNoticeBodyOf`（`reins.budget` 出单次运行触顶通知，其余只报原因），有遗言时末尾接 `LAST_WORDS_LEAD`；② 分支原话不写 trust（即事件下限 untrusted）；③ 截断说明 `trust: "system"`。有原话时事件 untrusted，没有时整条 system；actor host、ref `<分支>#<seq>`、原话超 maxChars 截断不切代理对）、`branchMessagesOf`（认 `SEND_TOOL_NAMES`；老会话里单段的追加消息重建成现行两段形状，投递键不变、submit 按它查重）、`branchApprovalCommentsOf`（任务之后、actor host、意见非空的 `approval_decision`，带工具名）、`approvalCommentDraft`（actor host、trust principal、来源 `fork.approval_comment`、ref `<分支>#<seq>`，who 校验、意见截 2000）；内部 `forkArgsOf` / `branchSendArgsOf`（trim 归一，validate 与重建共用）/ `branchMessageDraft`（"开场白（system）+ 消息"两段，actor / trust model）/ `textArg` / `objectArgs` / `clip` |
| `packages/brain/src/branches/rules.ts` | 来源常量（值是落盘值，改名时刻意不改）、工具名（含老名 `LEGACY_SEND_TOOL_NAME`）、上限（任务 / 消息 20000、branch 256、note 500、回复缺省 20000 / 下限 1000、kinds 8 项 / models 16 项（别名 `MODEL_ALIAS_RE`，比类名宽）/ 说明共用 500、`stopWaitMs` 缺省 10000 / 上限 60000）、规则提示与停止句、名册规则 `delegateRule`、任务与追加消息开头（fork / delegate 各一）、工具说明与 schema（`delegateInputSchema(kinds, models?)`；`delegateRule` / `delegatedText` 同样多一个可选的模型参数，不给时逐字不变）、全部结果文案（含 branch_stop 五种结果、四句停止通知与各结局通知——可信通道起一律只有无框正文 `*Body`（`branchStoppedByUserBody` / `…ByHostBody` / `…ByParentBody` / `branchStoppedWithSessionBody`、`branchPerRunLimitBody(id, n)`、`branchPausedBody`、`branchFinishedWithoutReplyBody`、`branchHandedOffBody`、`branchErrorBody`、`branchReplyHeading`、`branchReplyTruncatedBody`，带方括号的 `*Text` 已删）、`LAST_WORDS_LEAD`（`\nIts last words:`）、任务与追加消息开场白去掉方括号、审批意见正文（仍带方括号，整条 principal））；文案回显分支 id / 会话 id 一律经模块内 `quoted`（`JSON.stringify`，普通 id 与原先手写双引号逐字相同，不截断） |
| `packages/brain/src/branches/branches.test.ts` | 构造期校验；fork 正常路径与任务事件形状、路径检查、分支里拒、找不到分叉点、坏 id 三种 + 等于主会话、复制前中止、dispatch 抛错与重放、撞车各种、`seq_conflict` 三种重读、写任务存储失败；branch_send 正常（`startToolCallId`）、dispatch 抛错、未开过 / 开失败、推导不合规的跳过；同名顶掉；`branchTaskOf`；`branchMessagesOf` 与 dispatch 草稿逐字相同；与 runLoop 集成；delegate（不给 kinds 不注册与规则、kinds 校验、任务形状与 dispatch、重放、撞车三种（seq 1 别的东西 / 同会话不同类 / 同轮 fork + delegate 同 id）、分支与 TanStack 路径拒绝、入参校验、branch_send 带 agentKind）；delegate 指定模型（构造校验、指定 / 省略 / 不在名册、重放与撞车、branch_send 与 branch_stop 带回同一别名、名册变更后仍报原别名、没给 models 而多传时两处都不带、fork 分支不带）；branch_stop（不给 stop 不注册、常驻文案不提可唤醒、构造期与入参校验、停稳 + parent 不调 afterLate 且重放同结果、之前被 user / cascade / host 停过、预算暂停、已 done / error、计时器先到、宿主 stop 卡住、signal 先到、busy、宿主抛错告警一次、从分支与非本会话拒、子代理分支带 agentKind、新工具名被占整个不注册）；结果信任经 runLoop 落盘（四件声明 system；branch_stop 带遗言时事件 untrusted、第一段显式 system、遗言段 untrusted，不带遗言整条 system）；老日志单段任务当重放、正文不同判撞车（fork 与 delegate 各一） |
| `packages/brain/src/branches/reply.test.ts` | `branchReplyOf` 四种结局映射与 unknown、`stoppedBy`（新事件读字段、老事件按 note）、两种取文法、五种 run 形状、ext.* 与非壳不抛；`branchReplyDraft` 各结局的框架通知逐字（无方括号，含四种停止来源，user 那句不提可唤醒；拼成一段与去掉方括号的旧长相逐字相同）、落盘形状（有原话事件 untrusted、通知段显式 system；没原话整条 system；再过 `normalizeTrust` 不变）、原话里伪造的通知与闭合标签留在原话段、截断说明另起一段、校验；`openingParts` / `bodyAfterOpening` 现行与老日志形状、老会话单段追加消息重建后投递键不变；停止通知逐字快照；`branchTaskOf` 的 agentKind 与 model（别名不合规不给、不抛）；`openedBranchOf`；老会话 fork + `fork_send` 照样认出与重建；`branchApprovalCommentsOf` 的取舍（复制来的主会话结论、策略拒绝、空意见不算）与 `approvalCommentDraft` 两种正文、who 校验、截断 |
| `packages/brain/src/branches/rules.test.ts` | 分支文案回显 id（可信通道）：普通 id 与手写双引号逐字相同，带引号、尖括号、换行的 id 经 JSON 转义、写不出伪造内容；delegate 的 schema / 规则 / 结果文案不给 models 时逐字锁定、给了时的形状 |
| `packages/brain/src/branches/branches.integration.test.ts` | runLoop + 内存存储全链：fork → 分支 run（同定义、嵌套被拒、无工具表变化说明）→ 回复作为主会话下一 run 的 input（untrusted）；branch_send 往返；分支 handoff 的回复形状；三种中止的落盘结果 |
| `packages/brain/src/branches/branches.cross.test.ts` | 跨包（devDependency `@reinsjs/server`）：回复草稿经 HTTP POST 被重建成 principal（片段信任全丢），经 runLoop input、`handler.submit`（空闲 / 在跑入信箱）原样（事件 untrusted、通知段 system） |
| `packages/brain/src/branches/branches.recipe.test.ts` | README "Branches that work in parallel" 配方 `branch-host`（`branchDispatch` / `branchStop` / `deliverBranchReply` / `deliverApprovalComments` / `branchReplyHook` / `cascadeStop` / `routeByKind` / `recoverBranch` / `recoverBranches`，多类 agent 共用 store 与 runs）经 server `createAgentHandler`：投回 started、再交 recorded；起步即被停与跑到一半被停后起步再交不起 run；branch_send 叫醒、再停后原样再交 recorded；HTTP 停在跑的主会话 → 分支 cascade、回复只落盘；HTTP 停空闲主会话同样连带、onStop 交 waitUntil；`cascadeStop` 不连带 busy 与非用户停止；branch_stop 停稳 / 等不到时 afterLate 只落盘补投 / 对用户停过的分支空操作；delegate 按类跑并投回；子代理首跑前被停后退避重交不拉起；子代理等审批经路由交结论（交主 handler 回 config_mismatch）、意见只落盘且重交不重复；策略拒绝与计时拒绝不出意见；指定模型的分支由那份 agent 跑、HTTP 批准能续跑（只按类路由回 config_mismatch）、连带停找得到、开机恢复仍用原模型且一条取不到 agent 不挡其余、取不到 agent 时不登记；进程死在 branch_send 草稿在信箱里时恢复出恰好一条；先投回再叫醒 |
| `packages/brain/src/sessions/index.ts` | sessions 子模块聚合导出 |
| `packages/brain/src/sessions/sessions.ts` | `sessions(options): Socket`：构造期六项校验（含 `source.search` 是函数、`searchHitsShown` 1～50）；`SessionSource`（可选 `search`）/ `SessionPage` / `SessionSearchPage` / `SessionEntry` / `SessionsOptions` 类型；入参解析 `parseSessionListArgs` / `parseSessionSearchArgs`（query 先 trim 再过 core `sessionSearchQueryProblem`）/ `parseSessionReadArgs` / `parseSessionRecallArgs`；授权 `authorize`（本会话放行 → `isAddressableSessionId` → `canRead` 只认字面 true）与整段读取 `open` = `authorize` + `readWhole`（每 500 条查中止）；`session_recall` 先授权再定点读（`readOne`，读不到再 `tail(1)` 判空会话），工具调用 / 结果之外直接 `fromRaw([这一条])`，否则 `readWhole` 整段读（不再问第二次 `canRead`）；工具表只在有 search 时含 `session_search`（排在 list 之后），撞名经 `ownToolsGuard` |
| `packages/brain/src/sessions/recall.ts` | 内部（不经 index 导出，2026-12-12 从 sessions.ts 拆出）：`createRecaller({ registry, pageChars, warnOnce }).fromRaw(args, raw, ctx)`——定位、unreadable 拒绝、按类型作答（user_message 表头经 `authorOf` 写作者与来源）、展平（媒体换占位、`tool_reference` 用 core `renderToolReference`）、外溢原件直接读 BlobStore（`isTextMime` 复用 spill）、按 `start` 分段；`recallNeedsWholeSession(type)`（只有 tool_call / tool_result 要整段配对） |
| `packages/brain/src/sessions/search.ts` | 内部（2026-12-12，AdRate 建议 22）：`createSearchTool`——调 `source.search` → `checkSearchPage`（hits 每项非空 id + 正整数 seq、sessions 条目同列表口径、游标同列表口径、incomplete 非布尔忽略，任一不合规整页拒）→ 去重、丢不可点名 id（本会话除外）、截到 `searchHitsShown` 并计多出的 → 按宿主顺序分组 → 非本会话每组 `canRead`（拒绝、抛错整组丢、不告警）→ 每处 `readOne` 定点读再过 core `searchHitOf`（读存储抛错整次 isError）→ `renderSearchResults`；`readOne` / `checkSessionEntry` / `checkCursor` 与 sessions.ts 共用 |
| `packages/brain/src/sessions/util.ts` | 内部小件：`ToolOutput` / `ok` / `fail`、`isObject` / `isPosInt`、`throwIfAborted`、`errText`、`WarnOnce` |
| `packages/brain/src/sessions/render.ts` | `renderTranscript(transcript, { sessionId, fromSeq?, pageChars })`（消息行的发言者 `whoOf` 只经 `text.ts` 的 `authorOf`）：每个调用一个单元、与其它行按 seq 排序，相邻同一 tools 行的调用并成一行，页长 ≤ pageChars，第一项放不下时二分正文长度；所有自由文本 `JSON.stringify`；停止行按 `stoppedBy` 说清谁停的（`stoppedLineOf`：by the user / by the parent session / together with the parent session / closing calls left by an interrupted run，缺失照旧 `run stopped`）；`renderSessionList`（每条一行 JSON、键序固定、`current` / `readable: false`）、`minuteOf`、`SESSION_LIST_HEADER`；`renderSearchResults(groups, { query, cursor?, incomplete, notShown })`（2026-12-12：分组表头 `Session {…}` 带完整 id、元数据、`current`、本页命中数，命中行 `[seq N · 时间] 谁: "片段"`（core `searchSnippetOf` 前后 60 码点、JSON 转义），不再命中的只列 seq；结尾按"incomplete 或有 cursor"判没扫完，扫完无命中才说 `SESSION_SEARCH_NO_MATCH_TEXT`）、类型 `SearchResultGroup` / `SearchResultHit` |
| `packages/brain/src/sessions/text.ts` | 内部小件（不经 index 导出；compact 的 recall 也用 `authorOf`）：`authorOf(actor, source)`（消息作者的显示口径，真源索引：actor user 写 `user`，其余写 actor、带来源时 `actor("来源")`——session_read / session_search 的发言者与 recall / session_recall 的表头都只经它）、`q`、`shownSessionId`（页头 / 表头里的 id 截到 80 字）、`toolNameOf`（非标识符的工具名截到 64 字再转义）、`MIN_BODY_ROOM`（带原样 id 的续读 / 下一页提示挤得正文不足 200 字时改用短句）——页长保证靠它们 |
| `packages/brain/src/sessions/rules.ts` | 四件工具名 / 说明 / 入参 schema（`session_search` 的 query 1～200、cursor ≤ 1024）、规则提示 `sessionsRules(withRecall, withSearch = false)`（搜索句只在注册了 `session_search` 时追加，否则逐字不变）、搜索每页命中数 30 / 上限 50、`SEARCH_FAILED_TEXT` / `SEARCH_MALFORMED_TEXT`（宿主返回畸形数据：不说"稍后再试"）、缺省值与上限常量（pageChars 8000 / 下限 1000、listLimit 20 / 上限 100、标题 80、总结 300、状态 80、游标 1024、单行 `sessionLineChars`）、`clipText`、结果文案（不存在 / storage error / 空会话 / 列表失败 / 列表不合规） |
| `packages/brain/src/sessions/sessions.test.ts` | 构造期校验、授权四种失败同一句与告警一次、当前会话不问、`log.read` 抛错、空会话、读取中途中止、入参校验、按主人授权；列表渲染 / 续页 / 抛错 / 不合规；渲染每种行、自由文本转义、单行截断、翻页不丢不重、恰好满页、单条超长前进、fromSeq 落在 tools 行内与夹回复、几百个调用切页、越界；recall 各类型、外溢原件四种失败、交接两种、tool_call 提示、unreadable、分段拼回原文、fork 读父 blob；同名顶掉与规则末句；与 runLoop 集成（完整链、untrusted、中文满页不被 spill 外溢、别的 log 读不到） |
| `packages/brain/src/sessions/search.test.ts` | 2026-12-12：不提供 search 零影响（工具表、规则原文逐字、宿主同名 `session_search` 不停摆）、提供时第四件位置与规则句、宿主同名停摆；构造期校验；入参 trim 与交给宿主的参数；渲染（完整 id 表头、元数据、片段截断与转义、current 与自身命中提示）；回复 / 交接摘要标注与给错位置只列 seq；`canRead` 拒绝 / 抛错整组丢不告警、去重、不可点名 id；本页上限多出的提示；结尾真假三种；宿主抛错与九种不合规各一句告警一次；定点读抛错与中止；recall 定点与整段逐 seq 逐字等价（各类型、空会话、不存在的 seq）、回复只读 1 行而工具结果读整段 |
| `packages/brain/src/sessions/search.recipe.test.ts` | README "Searching past sessions" 配方（`withSearch`，用 core `searchSessionEvents`）：真循环里搜到本会话与 alice 的旧会话、搜不到 bob 的，recall 取回原文，游标续搜拼回三处 |
| `packages/brain/src/sessions/sessions.recipe.test.ts` | README "Looking back at past sessions" 配方：`teammateSessions(db)` 按发起会话推主人，审批人以自己的 principal 续跑时能读的不变，伪造游标翻不出别人的会话 |

## 核心流程

### perception

1. `beforeModel`：`readPerception(ctx, thresholds, limits)` 从 `ctx.events`（本轮视图）算未折叠模型轮数与可见外溢结果数，从 `ctx.timeline`（完整日志）算整理次数与会话累计 token（`sumSessionTokens` 累加 `budget_usage`，含缓存读写）。缺省 `renderPerception` 只报上下文使用率、整理次数（带"折叠了什么"说明）、预算余量、外溢条数；**累计 token 与未折叠轮数只进读数不进文字**（2026-10-30：两项开头连跨档、每跨一档多一条说明，对决策无用）。
2. 上下文使用率直接用 `ctx.budget.contextTokens`（core `project()` 按上一请求真实用量加法校准好的，阈值兜底同一个数；`calibrate: false` 改用未校准的 `used`），再落到档位；配了 `limits` 时按单次 run 四维里最紧一维算余量档位（上下文不在其中，已有使用率一行）。
3. `render(reading)` 渲染成英文说明；与 `lastVisiblePerceptionNote(ctx.events)` 的文字逐字比较，相同则什么都不做。
4. 不同才 `ctx.emit` 一条 `system_note(kind=perception, meta.reading=读数)`，追加在时间线末尾、本轮即可见。永远返回 `undefined`，不碰 `systemPrompt` / `tools`。
5. 说明文字里同时给出阈值兜底的触发点（`targetTokens / contextLimit`，只在 `ctx.budget.autoTruncates` 时给，否则读数不带 `autoFoldAt`、上下文行去掉整个括号，2026-12-16 OPT-261105-1）与"折叠到底拿走了什么"一句；精确的校准开销只进 `meta.reading`，不进模型看到的文字。

### compact

1. run 起步：静态贡献带上 `compact` 工具（`execute` 只返回占位串）、`recall` 工具与缺省规则——在贡献函数里按 `setup.autoTruncates` 算 `compactRules({ force, recall, autoTruncates })`（缺省链即 `COMPACT_RULES`；自定义 `rules` 原样不动）。
2. `beforeModel`（`force` 缺省开）：`timelineSoFar(ctx)` 里最后一次 compaction 之后已有 n 条请求 → 看第 n+1 级软线（缺省 `[0.75, 0.8]`）；`contextUsageRatio(ctx)`（`ctx.budget.contextTokens` / 窗口，与感知、阈值兜底同一个数）过线、且整理后模型动过（`modelActedSinceLastCompaction`），就 emit 一条 `system_note(kind=request, directive, meta.compactRequest={usage, autoFoldAt?, attempt, at})` 请模型先整理（`autoFoldAt` 只在 `ctx.budget.autoTruncates` 时带，否则请求只删"会机械裁剪"那半句，不换理由）。两级都不理就留给阈值兜底（链里没有兜底就没人裁）。
3. `afterModel`：记下本轮模型有没有发工具调用（`WeakMap<TurnContext>`）。
4. `afterTool` 见到 `compact` 调用：`parseCompactArgs` 拿规范入参 → `planCompaction(ctx.events, args, { protectCallId, timeline, manifest })` 算切点与幸存者 → `ctx.emit` 一条 `core.compaction(decidedBy=forced 或 model, actor=model, parentId=tool_call)`（本段请过即 forced） → 把占位结果换成 `receipt()` 回执。日志顺序是 tool_call → compaction → tool_result。
5. `recall({ seq })` 的 `execute` 走 `recallResult`：在本会话日志里 `locate` 到那条 `tool_result`、`user_message` 或 `model_text`（目录里没列的正文也收，思考不收），原样返回内容并加说明头（答复写 `your reply seq N`，用户消息的表头经 `authorOf` 写明作者与来源，并带 `, sent at <utcMinuteOf(at)>`——降级层给用户消息带的时刻随折叠一起消失，取回时一并带回，2026-12-16；原片段上的 system 在工具出口被截到 untrusted，recall 结果整条按 untrusted 呈现）；工具结果原件已外溢则指向 blob 让模型用 `fetch_blob`——这是指路不是失败，回非 isError（否则 `haltOnFailure` 会拦下同批后面的调用）；recall 看不到本 run 的工具表，文案如实附"在表里时"（2026-11-25 全库审查 #66）。
6. `onTurnEnd`：本轮模型还要继续时，把本轮模型自决的整理数 + 本轮开始时投影新造的阈值兜底整理数 + `trailingCompactionRun(ctx.timeline)` 相加，达到 `maxConsecutive`（缺省 3）即返回 `{ pause: { reason: "budget", code: COMPACT_STALLED_PAUSE_CODE, note } }`（原因码 `reins.compact_stalled`，事后与预算触顶分得开）。

### pins

1. `beforeModel`：逐条算宿主 spec 的文字（静态文本或 `extract(ctx)`；返回空表示"这轮没新说法"，上一条继续生效）。
2. 与 `lastHostPin(ctx.events, spec.name)` 的文字逐字比对；相同跳过，不同（首轮 / 内容变了 / 被折叠掉了）就 `ctx.emit` 一条 `system_note(kind=pin, actor=system, meta.pin={source:"host",spec})`，`supersedes` 指向该 spec 在完整时间线里的上一条。永不返回补丁。
3. `afterTool` 见到 `pin` 调用（2026-12-27 改按编号）：`parsePinArgs` 取规范形态；时间线 = `timelineSoFar` + `ctx.batch.events`（同批前面刚写的也算），取代集合由它算。给了编号（`replaces` / `remove`）就在时间线里找 `pinIdOf` 等于它、还没失效的那条，没有这个编号与已失效各有一句 isError 回执、不写任何东西。`remove`：不 emit，回执载荷带 `supersedes: [旧笔记 id]`。`text`：超过上限（含容差）回"没有钉"；要换的那条与新文字相同，或没给编号而眼前（`ctx.events` + 本批）已有同文且有效的，回"已经钉着"；其余 emit 新笔记，编号 = 时间线里最大的加一，换的话再带 `supersedes`。
4. 通过则 `ctx.emit` 一条 `system_note(kind=pin, actor=model, parentId=tool_call)`（替换时带 `supersedes`），并把占位结果换成回执。模型实际看到的：`pin` 调用还在眼前时只有调用与回执（`Pinned, id 1.`），笔记不另外贴；调用被折走之后才以 `<system_note kind="pin" id="1">` 出现在摘要之后（core `withoutRepeats`，2026-12-29）。所以 `parentId` 与原文都不能改：去重靠它俩认。幸存与折叠后的重排本身在 core 投影链，本模块不重复实现。
5. 常驻快照 spec（可带 `trust`，缺省 system，信任级变了也算不同）不走第 1～2 步，走 `refreshSnapshots`（有快照 spec 时 beforeModel 才返回 Promise）：段起点（`atSegmentStart` 且本段无本 spec 的 pin）或 run 起点（`atRunStart`）且时间线里从没有本 spec 的 pin 时调 `snapshot(ctx)`；返回空不追加、不留痕，下一个段起点（从没有过时下一个 run 起点）再取，不逐轮重取（踩坑 57）；与视图里那份逐字相同跳过；不同则 emit（`meta.pin.snapshot: true`、`supersedes` 本 spec 全部还生效的宿主 pin——两个实例同名时只取代最后一条会让先发出的那份永远没人取代），旧的若已被某次整理覆盖，就以 `events` 补丁从本轮视图剔除（下一轮 fold 本就隐藏它，两轮视图一致）。handoff 的 `carriedPins` 跳过快照 pin。

### spill

1. `afterTool`：跳过 `fetch_blob` 自己的结果；用 `ctx.tools` 找到工具，取 `resultPolicy.maxTokens ?? maxResultTokens`（缺省 16000）与 `resultPolicy.overflow ?? "spill"`。
2. 把结果里全部文本片段拼成正文（图片等非文本片段不度量），`measureText` 估算不超限就原样通过。
3. 超限且 `overflow: "truncate"`：不存 blob，只留 `previewOf` 的首尾预览，说明里明说中段不可恢复。
4. 超限且没有 `BlobStore`：外溢关闭，结果原样通过，经 `warn` 告警一次（每个实例只一次）。
5. 超限且有 `BlobStore`：`ctx.blobs.put(text, { mime, sessionId })` 存全文，结果换成 `[说明 + 首尾预览]` 并在草稿上写 `payload.spilled = { blobId, summary }`；日志里仍只有一条 `tool_result`。说明里给的首段 `end` 按 min(工具上限, `maxResultTokens`) 算——fetch_blob 单次只按模块上限裁，照工具上限给会被裁；预览字符数缺省按该工具的生效上限派生（`min(2000, 上限 / 4)`），与外溢判定同一口径（2026-11-25 全库审查 #65）。
6. `fetch_blob({ id, start?, end? })` 的 `execute` 走 `readBlobSlice`：先 `referencedHere` 判本会话日志里有没有 `tool_result.spilled.blobId` 指向它（没有一律当不存在），再整段取回、UTF-8 解码、按**字符**切片、按 token 上限裁，头部写明范围、总长与续读起点。

### handoff

1. `afterTool` 见到 `handoff` 调用：同轮第二次调用直接以 isError 回绝；否则 `parseHandoffArgs` 解析，只把入参记在 `WeakMap<TurnContext>`，占位结果换成回执（几条下一步、`carryPins` 时 "any pinned notes still in effect at the end of this turn"、有没有触发消息，句尾是作废条件：交接生效前用户发新消息即取消、本会话继续，还需要就再调 handoff）——不报 pin 条数，条数要到轮末才定。同轮其余工具照常执行。
2. `intentOf(ctx, args)` 在 onTurnEnd 才组装意图：`composeHandoffNote` 把摘要与编号的下一步排成一段（既是旧会话 `handoff.summary` 也是新会话 seq 1 的文字）；`carriedPins(ctx, batchEventsOf(ctx))` 把视图里的与本批落下的、按截至此刻的时间线（`timelineSoFar` + 本批事件）未被取代的 pin 复制成 `opening` 草稿（按 seq 去重，同批 handoff 前后写的 pin 都算）；触发消息：模型给了就用它（自拟，没有来源 id，core 记在模型名下、进 relayed 框），否则取 `lastVisibleUserMessage(ctx.events)` 的 `{ eventId, text }`，意图带 `triggerEventId`，core 按事件引用复制那条消息的文本片段与作者、各段 trust（可信通道：同一句话可能出自用户也可能出自分支回报，不再按文字反查）。
3. 工具说明与规则提示按 `carryPins` 取 `handoffToolDescription` / `handoffRules`：不带 pin 时三处（说明、规则、回执）都不提 pinned notes。
4. `onTurnEnd`：内存里有本轮入参就据此算意图返回 `{ handoff: intent }`；没有则用 `unfinishedHandoffArgs(ctx.timeline)` 从日志重建（上一次 run 在这一轮被打断的情形，R2；不限补跑轮，TanStack 的补跑批不调 onTurnEnd、在下一轮重建），回执之后已有用户消息或重建不出就无意见。core 循环随后 append `core.handoff`、开新会话、调 `onHandoff`。

### memory

1. run 起步：静态贡献是函数形态——`SocketSetup.memory` 存在才返回 `[memory 工具]` 与 `MEMORY_RULES`（开了 `index` 换 `MEMORY_INDEX_RULES`；`readOnly` 换只读版两份）；不存在则两者都不注册并经 `warn` 告警一次。没开 `index` 时本模块没有任何钩子。
2. 工具 `validate` 走 `parseMemoryCommand`：认出六个 command 之一，每个路径都先过 `resolveMemoryPath` 规范化（防穿越）。
3. `execute`：先校验 `namespace(ctx)` 的返回值（`""` 或规范路径且不含 `memories` 段，不合规 isError、一个键都不碰、每实例告警一次），再 `bindMemoryFs(ctx.memory, namespace(ctx), directories)` 把命名空间前缀与常设目录绑上（模型看到的路径始终是 `/memories/...`；`directories` 构造期经 `resolveMemoryPath` 规范化并补齐祖先），再 `executeMemoryCommand(fs, cmd, limits, seen)` 执行。`create` 覆盖已有文件（内容逐字相同的除外）、`insert_line` > 0 的 `insert`、`delete` 动手前先比对（2026-12-25）：不符或没看过就什么都不动，isError 附上现在的内容并记一条带 `digest` 的 `memory_op(view)`，模型下一步可直接重做；文件夹要每个文件都看过、或刚按现在的样子列给它看过，不符时列出全部文件（短的全文、长的首行）。
4. 并发：`MemoryFs.writeIf` 在场（存储有 `writeIf`，`bindMemoryFs` 以箭头函数按前缀转发、不取方法引用）时写与删都经 `writeBack` 以读到的内容为前提（create / 单文件 delete 自 2026-12-25），单文件 rename 走 `renameFileIf`（先 `writeIf(目标, null, 内容)`，失败回"目标已存在"；再 `writeIf(源, 内容, null)`，失败就 `writeIf(目标, 内容, null)` 撤掉目标，撤不掉文案点出两个路径）；落空回冲突 isError（"changed or removed by another session … View it again and redo the edit."），不写 `memory_op`、不重试。没有 `writeIf` 退回覆盖写，`available(setup)` 告警一次（独立标志，工具被顶掉时不报）。目录 delete 先全部读出并比对、再逐个条件删除，中途被改过的留下、isError 如实说；目录 rename 不走条件写（残余窗口）。
5. 成功的读写 `ctx.emit` 一条 `core.memory_op(actor=model, provenance.ref=toolCallId)`，循环把它排在 `tool_result` 之前，文件类带内容摘要 `digest`（编辑类另带 `baseDigest`）；失败不留（tool_call 入参 + isError 结果已是审计痕），例外是比对不符时附给模型看的内容记成 `view`、文件夹只删掉一部分记成 `delete`。`memory_op` 被投影过滤，模型看不见。
6. 开了 `index`：`beforeModel` 在本 run 绑定的是自家 memory 工具时（`ownsTool`）委托内部 `pins({ pins: [{ name: MEMORY_INDEX_PIN_NAME, snapshot, trust }], tool: false })`，时机、取代、幸存、handoff 不带全走 pins 常驻快照。快照函数：`namespace({ sessionId, principal })` 校验后 `readMemoryIndex(bindMemoryFs(...), limits, ctx.signal)`，已露出全部内容的文件（只有一行的、空的）各记一份摘要进说明的 `meta.memoryIndex.digests`；有文件或空的常设目录出索引、什么都没有出 `MEMORY_INDEX_EMPTY_TEXT`；namespace 不合规 / 抛错或读取失败一律出 `MEMORY_INDEX_UNAVAILABLE_TEXT`（不沿用旧索引），告警每实例一次；宿主中止返回 undefined、不告警；从不抛错。工具路径交给 namespace 的也是 `{ sessionId, principal }`。

### skills

1. run 起步：`tools` 与 `systemPrompt` 都是异步函数，共用按 `SocketSetup` 缓存的 `menuFor(setup)`——`source.list("${root}/")` 一次，只认 `${root}/<name>/SKILL.md`，每份读头部 `parseSkillMarkdown`，`name` 须与目录名一致；不合规的记 `rejected` 并各告警一次；合规的按 name 排序成菜单。菜单为空或没给 `source` → 两项贡献都返回 undefined（不注册）并告警一次。
2. 系统提示片段 = `SKILL_RULES`（有相关技能先读再动手、读过不重读、附件按需）+ `Available skills:` 每项一行 `- name: description`；进 configHash，run 内不变，下一 run 重读。
3. 模型调 `skill_read({ name, path?, range? })`：`validate` 用 `SKILL_NAME_RE` 校 name，`path`（缺省 `SKILL.md`）拼到 `${root}/${name}/` 下走共用的 `resolveRootedPath`（穿越、反斜杠、百分号编码在此被拒，错误只提技能自己的根）；`execute` 读 `${root}/${name}/${path}`，载体抛错 → 告警一次 + 模型看 "could not be read right now"，null 统一回 "Skill file … does not exist."（不区分技能不在 / 文件不在 / 越界），正文经 `formatFileView(enforceLimit)` 带行号、超 `maxReadChars`（缺省 40000）按行截断并提示 `range` 续读——带 range 也截、超长单行切开，是硬上限。
4. 结果以 `tool_result(trust=system)` 进日志（循环经 core `settleToolOutput` 按 `resultTrust` 落，只用于成功结果），工具结果位置不加框；`resultPolicy.maxTokens = 2 × maxReadChars + 256` 是硬上限视图的 token 上界，spill 不会再把它外溢。不留新事件类型，tool_call / tool_result 就是审计痕。

### lazy-tools

1. run 起步：`tools` 与 `systemPrompt` 共用按 `SocketSetup` 缓存的解析——到本模块为止已并入的工具表（`setup.tools`：宿主 + 注册在前面的 Socket 贡献，2026-09-22 起）里已有 `tool_find` 或没有一件 `lazy: true` 的工具就都返回 undefined（不注册）并告警一次；否则 `lazyMenuOf(setup.tools)` 挑出 lazy 工具按 name 排序，把这些 Tool 对象记进 `WeakSet`（"菜单工具"），并按这次菜单造一个 `tool_find`（名字 / 说明 / schema 逐字固定，闭包里只有菜单不同；`resultPolicy.maxTokens = toolFindResultBound`）。
2. 系统提示片段 = `LAZY_TOOL_RULES`（先取回再动手、一次取全、只取任务要的、取过的不重取、别按摘要猜参数）+ `Available on request:` 每项一行 `- name: 摘要`；进 configHash，run 内不变。
3. `beforeModel`：菜单名 = `ctx.tools` 里 `lazy === true` 且在 WeakSet 里的（标了 lazy 却不在 WeakSet 里的是注册在本模块之后的 Socket 贡献的：不藏、告警一次点名并指出顺序）；`revealedLazyTools(ctx.timeline, 菜单名)` 把所有 `tool_find` 的 tool_call 与其 `isError === false` 的 tool_result 按 toolCallId 配对，取 `args.names ∩ 菜单名`；被藏的（在菜单里且未取回）记进 `WeakMap<TurnContext, Map<name, Tool>>`。然后按 `ctx.capabilities.deferredTools` 分两路（L1）：**原生路径**——工具表不动（全表下发），返回 `{ deferredTools }`：没取回的延迟，取回了且取回那轮还在 `ctx.events`（本轮视图）里的也延迟（厂商从历史里的 `tool_reference` 展开），取回了但那轮已被折出视图的不延迟（定义进 tools 块）；**过滤路径**——本轮工具表 = 去掉被藏的，返回 `{ tools }`。
4. 模型调 `tool_find({ names })`：`validate` 只校形状（非空字符串、去重去空白、≤ maxPerCall），`execute` 按名在菜单里找——结果是内容段数组：一段 "Loaded N tools (names); callable from your next turn on."、每件找到的工具一个 `tool_reference` 段（`toolReferenceOf`，带完整定义快照）、没找到的在尾部一段"Not on the on-request list"；一件都没找到才 isError。结果 trust=system（`Tool.resultTrust`）。降级层按能力位翻成 `tool_reference` 块（Anthropic 原生）或 `renderToolReference` 文本（其余线）。下一轮 beforeModel 重建时这几件就可见了。
5. `beforeTool`：只看本轮被藏的名单——名字在里面 → `{ block }`，文案指向 `tool_find`（过滤路径下它不在表里、原生路径下它在全表里但模型不该看见，两种情形同一判据）；真正未知的名字不管，循环照旧回"未知工具"。续跑补齐 pending 时没有 beforeModel、`ctx.tools` 是全表，隐藏工具照常执行。
6. 按组折叠（2026-11-30，给了 `groups` / `groupOf` 时）：run 起步先解析 `collapsed`（常量或按 setup 的函数，可异步；返回不是字符串数组即抛、未声明名忽略并告警），`lazyMenuOf` 按 `groupOf` 把菜单工具分组（返回未声明组名的按不分组列、告警），折叠组只在菜单里占一行、排在逐行菜单之后。本 run 有折叠组时 `tool_find` 换分组形态：说明多一句、schema 多可选的 `groups`、`names` / `groups` 至少给一个；`execute` 里 `names` 照旧按全部菜单工具找（折叠组里的也能直接加载），组名放错位置给纠错句，`groups` 每组出一段逐行清单；`isError = 没加载 && 没出清单`。没有折叠组时一切与不分组逐字相同。展开过哪些组只给宿主读（`expandedLazyGroups`），模块自己不用。

### sessions

1. run 起步：`tools` / `systemPrompt` 先过 `ownToolsGuard`（注册的名字任一被占用整个不注册；没给 search 时 `session_search` 不在名单里）；规则末句（指向本会话 `recall`）只在 `setup.tools` 里已有 `recall` 时带——sessions 要注册在 compact 之后。
2. `session_list({ cursor? })`：调宿主 `list({ sessionId: 本会话, principal, cursor, limit, signal })`，返回值过形状校验（不合规整页拒绝、可选字段类型不对单项忽略、多给的截掉），渲染成表头 + 每条一行 JSON + `More:` / `End of list.`。
3. `session_read` / `session_recall` 先过 `open`：本会话直接读；别的会话 id 不合 `isAddressableSessionId` 或 `canRead` 不是字面 true（含抛错，告警一次）都回同一句"不存在"；读原始行时存储抛错单独一句 storage error。
4. read：core `transcriptOf` → `renderTranscript` 一页，页尾给下一页的 `fromSeq`。recall（2026-12-12 起先定点读：授权后只读目标那一条，读不到用 `tail(1)` 分空会话与"没有这个 seq"；不是 tool_call / tool_result 就只凭这一条作答，否则整段读配对）：按 seq 找原始行，`transcriptOf` 标了 unreadable 的拒绝；user_message 的取回头在 `from session "<id>"` 后带 `, sent at …`（与 recall 同一写法 core `utcMinuteOf`，2026-12-16；宿主关了 `messageTimes` 也照带）；user_message / model_text / tool_result / 交接（core.handoff 与开场摘要）展平后按 `start` 切成 ≤ pageChars 的一段，超出时附续读提示；tool_call 回"结果在 seq M"；其它类型与不存在各一句。
5. search（宿主给了 `source.search` 才有）：调 `search({ sessionId: 本会话, principal, query（已 trim）, cursor, limit: searchHitsShown, signal })` → 校验返回值 → 去重、丢不可点名 id、截到上限 → 按宿主顺序分组、非本会话每组 `canRead` → 每处定点读并过 core `searchHitOf`，不再命中只列 seq → 渲染；宿主抛错回 `SEARCH_FAILED_TEXT`（带游标时回 `SEARCH_FAILED_WITH_CURSOR_TEXT`，提示去掉游标重搜——多半是抄坏了游标），返回值不合规回 `SEARCH_MALFORMED_TEXT`（重试必然再错，不诱导重试），都按原因告警一次。宿主搜的范围须是 `canRead` 的子集：复核只保护正文，游标与多出条数不受保护。边界：fork 出的会话与父会话共享早期事件，两边都在集合里时同一条命中两次（各自独立会话，不去重）。
6. 中止：调 `canRead` / `list` / `search` 前、读取中每 500 条、每组授权与每处定点读之间、回调抛错后都查 `ctx.signal`，已中止就抛 `signal.reason`，由循环收尾。

### branches

1. run 起步：`tools` / `systemPrompt` 先过 `ownToolsGuard`（实际注册的工具任一被占用整个不注册）；规则 = `BRANCHES_RULES` + 给了 stop 时的停止句 + 给了 kinds 时的名册（给了 models 再接模型名册）。
2. `fork({ task })`：读本会话原始行（只留壳）→ 最后一条 tools_bound 没有 `marksEnd`（TanStack 路径）拒 → 本会话是分支（`branchTaskOf`）拒 → `forkPointOf(本会话, toolCallId)` 得 atSeq → 推导分支 id（与排在前面的 fork / delegate 撞 id 判撞车）→ 中止检查（复制前最后一次）→ `forkSession` 复制 `[1, atSeq]`（目标非空时，seq = atSeq 的事件 id 与主会话一致即视为重放）→ 在 atSeq + 1 写任务 user_message（actor / trust model、来源 `fork.task`、ref 主会话；内容是开场白（显式 system）+ 任务两段，`openingParts`；已是本次的任务就跳过）→ 中止检查 → `dispatch({ kind: "start", …, atSeq, deliveryId })` → started 文案。
3. `delegate({ task, to, model? })`：同 fork 去掉复制——seq 1 写任务（带 `meta.delegateKind`，指定了模型另带 `meta.delegateModel`；判本次任务连类与模型一起比），`dispatch({ kind: "start", atSeq: 0, agentKind, model? })`。宿主按（`agentKind`, `model`）选 agent 起 run。
4. `branch_send({ branch, message })`：本会话是分支拒 → `openedBranchOf` 找本会话开成功的 fork / delegate（认老名 `fork_send` 不涉及这里：开分支的工具名没变）→ 中止检查 → `dispatch({ kind: "message", …, startToolCallId, agentKind?, model?, draft })`（草稿 actor / trust model、来源 `fork.message`、ref = deliveryId；内容是开场白（system）+ 消息两段）。
5. `branch_stop({ branch, note? })`：本会话是分支拒 → `openedBranchOf` → 中止检查 → 起计时器 → 调宿主 `stop`（by parent）→ 句柄 stopping / idle 时等 `settled`：先到就读分支结局出结果（主会话停的带最后几句——遗言另起一段显式 untrusted，之前被别人停的出对应来源那句 + 没什么可停，预算暂停、已结束各一句）；计时器 / signal 先到就出"已要求停止"（signal 抛 reason），settled 之后调 `afterLate` 一次。
6. 宿主（不在本模块，README 配方）：分支 run 收尾后 `branchReplyOf` → 按时机与 `stoppedBy` 投回（主会话停的不投、afterLate 补投与连带停只落盘）→ 人交的带意见审批结论经 `branchApprovalCommentsOf` + `approvalCommentDraft` 只落盘地同步；主会话的 `onStop` 连带停分支；进程死后 `branchMessagesOf` 从主会话日志重建追加消息原样再交。

### clock

1. 构造期：`defaultTimeZone` 给了就必须是 1～64 码点、Intl 认得的字符串；`now` / `warn` 给了就必须是函数。
2. run 起步：`tools` 先过 `ownToolsGuard`（`current_time` 被占用就不注册、告警一次）；不贡献系统提示。
3. `current_time` 的 validate：`undefined` / `null` 当 `{}`、`timeZones: null` 当没给；非普通对象、多余键、`timeZones` 不是数组 / 超 10 项 / 项不是 1～64 码点的字符串 → RangeError（循环落 `Invalid arguments: …`）；按原文精确去重保序，不 trim、不判时区合法。
4. execute：取一次 `now()`（不是有限数就抛一句说清的错误）；时区 = 模型给的，没给且配了 `defaultTimeZone` 就是它；第一行 `Now: <ISO 去毫秒> (UTC)`，每个时区一行 `<原文>: YYYY-MM-DD Weekday HH:mm (GMT±HH:MM)`（`formatToParts` 取数字段自拼，偏移 = 本地墙钟按 UTC 解读 − 时刻），Intl 不认的整行换提示。同步纯计算，不查 signal。

### approval

1. `beforeTool`：用 `{ toolCallId, name, args, tool }` 跑 `evaluatePolicy`。工具表里没有的工具在看任何规则之前就 deny（`approval.unknown_tool`）。
2. 入参先过工具自己的 `validate`（R1）：规则、`needsApproval`、审批摘要看到的都是规范化后的入参；校验不过不问人，以 `approval.invalid_args` 放行给循环拒掉。
3. 依次跑 deny 段 → ask 段 → 工具自己的 `needsApproval`（视作 ask 段最后一条，policyId 为 core 的 `tool.needsApproval`）→ allow 段，每段首匹配即定；任一规则或 `needsApproval` 抛错立刻按 deny 处理（fail-closed）并经 `warn` 告警。
4. 三段都没命中按 `unmatched`（缺省 `byRisk`：`risk: "low"` 放行，medium / high / 未声明先问人）。
5. 落点：**allow** 返回 `"proceed"` 且不留任何事件；**ask** 返回 `{ defer: { policyId, summary } }`，循环 append `approval_request` 并以 `paused(approval)` 返回；**deny** 先 `ctx.emit` 一条 `core.approval_decision(approved=false, by=策略 id, reason)`，再返回 `{ block: reason }`。
6. **批准有效期**（D3，`ttlMs`）：ask 落点上，若 `findExpiredApproval(ctx.timeline, toolCallId, ttlMs)` 找到"最后一条 `approval_request` 之后最后一条 approved=true 的 `approval_decision`，两者 `at` 之差 > ttl"，就按 deny 落（by `approval.expired`、reason 写明可重新发起）而不是 defer——循环会略过已批准调用的 defer，但 block 不会被略过，所以拦得住。缺请求或缺批准不算过期。`ttlMs` 只影响判定、不改系统提示（2026-12-15 起，见全景图决策「审批常驻规则删过期句与等待句」）。

### budget

1. `afterModel`：记下本轮模型有没有发工具调用（`WeakMap<TurnContext>`）。
2. `onTurnEnd`：本轮模型已收尾作答就不拦（循环本来就要停）；`ctx.batch.resumed` 的批（补跑批、回填收尾批，没有 afterModel、之后还要问模型）也查，与模型轮查同一份上限（四维都是 run 级）；读 `ctx.batch` 容忍缺失。TanStack 路径补跑批不调 onTurnEnd，这里拦不到。
3. 要查时跑 `checkBudget(ctx.budget, limits)`：四维直接读 `tokensSpent` / `turns` / `toolCalls` / `wallMs`（循环进 onTurnEnd 前刷新，含本轮工具耗时）；**用量 ≥ 上限**即触顶。
4. 有触顶维度就返回 `{ pause: { reason: "budget", code, note } }`，code 缺省 `BUDGET_PAUSE_CODE`（`reins.budget`，分支通知据此说"续一次即新额度"）；不细分维度（`code` 选项拿 hits 自己算），note（缺省 `defaultBudgetNote`）列出全部触顶维度与用量/上限，进 `Interruption` 给宿主看。四维按每次 run 计，宿主续跑即再批一份。上下文大小不归 budget 管：要压低单次请求的上下文就设模型的 `contextWindow`（2026-12-15 删 `contextTokens` 一维，见全景图核心设计决策「上下文上限只认窗口」）。

### halt-on-failure

1. `beforeTool`：`batchOf(ctx)`；按 toolCallId 在 `calls` 里找到当前调用（找不到告警一次、不表态）；`applies` 为假不表态。
2. 从前往后看排在它前面的调用：有 isError 结果且 `counts` 为真 → block（点名它）；在 `held` 里 → block（still waiting）。同批被本模块拦下的调用自己也是 isError，但最初那个排得更前，所以点名的总是根因。

### stop-after

1. `beforeModel`：名单里的工具不在 `ctx.tools` 就告警一次（每个名字一次）。
2. `onTurnEnd`：本批非空、`held` 空、每个调用都有结果、无 isError、有名单工具的结果 → 补跑批与回填收尾批（`resumed`）再查 `ctx.timeline` 里本批最后一个调用之后有没有 `core.user_message`，没有才 `"stop"`。

## 核心设计决策

**工具与规则提示走 Socket 静态贡献，不走 beforeModel 补丁**（B2）— 模块的工具若靠 `beforeModel` 注入，续跑补齐 pending 调用时（在 `beforeModel` 之前）工具不在场会报"未知工具"，且不计入 `configHash`、恢复时察觉不到模块被拆装。静态贡献整个 run 不变，也满足 prompt cache 约束。边界：动态增删工具仍走 `beforeModel`，但每改一次缓存前缀重算。

**真正的工作在 afterTool，工具的 execute 只占位**（B2 / B3 / B5）— compact / pins / handoff 都要"模型本轮看到的视图 + 完整时间线"，这些只有 `TurnContext` 有、`ToolContext` 没有；工具自己 `readTimeline` 又会绕开宿主的事件注册表（`ext.*` 事件读不出）。边界：模型看到的占位串只会在"装了工具却没装 Socket"时出现，文案里直说了。

**到线请模型整理，用末尾追加说明而不是强制 tool_choice**（OPT-261030-3 / OPT-261031-1，2026-10-31）— 过 75%、80% 各请一次，请求标 directive 以带标签的 user 送达（号池中转站 system 身份 0/4、user 5/6）；模型照做记 `decidedBy: "forced"`（时机框架定、摘要模型写），不理才留给 85% 机械兜底。强制 tool_choice 在 DeepSeek thinking 模式 400、在 Haiku 5.5 缓存归零，收窄工具表两家缓存都崩（`spikes/forced-compact/`）。门禁 DeepSeek 官方两轮照做 12/12、召回 35/36（`examples/eval/results/2026-10-31-force-compact/`）。边界：相邻两级间隔小于一步能涨的量（spill 单个结果 16k）时后一级可能被跨过。

**同批写下的东西从 `ctx.batch.events` 看，`timelineSoFar` 不并它**（2026-12-12，BUG-261212-6）— `ctx.events` / `ctx.timeline` 是轮初快照，同批前面的 pin 只在 `batch.events`。pins 判现行与取代、compact 的 `pinsKept`、handoff 带走的 pin 都显式拼上它（`mergeEvents` 按 seq 去重）；`timelineSoFar` 本身不改，因为 compact 的 `decidedBy`（"上次整理后是否请过"）与 perception 也用它，并进去会让同批两次整理从 forced 变 model。handoff 因此把意图推迟到 onTurnEnd 才算，回执不再报 pin 条数（说早了兑现不了）；`carryPins: false` 时说明、规则、回执都不提 pin（告诉模型的事要兑现）。真模型抽查与观察（交接前先单独一轮钉 pin）见全景图核心设计决策与 OPT-261212-2。

**记忆编辑走条件写、冲突交给模型**（2026-12-12，BUG-261212-7）— 不自动重试：按行号插入的位置可能已变，只有模型能重读后判断。不加版本列：按内容比对，单文件有大小上限，不用迁移表结构。`writeIf` 可选：没有它的第三方存储（含只转发四个方法的包装层）退回覆盖写并告警一次。边界：目录级 rename 是多文件操作，仍有残余窗口。真模型抽查：冲突后 20/20 先 view 再重做。

**改记忆前比对模型看到的是不是现在这一版，不加开关**（2026-12-25，Onkeep 建议 9）— 条件写只管一条命令之内；用户在编辑器里改过之后，模型手里的内容早已过期，照旧内容覆盖、按行号插入、删除都会悄悄丢掉改动。所以从会话日志推出模型看到的是哪一版，不符就不动、附上现在的内容。拒绝时直接附内容而不是只让它重看：省一个来回，也不会陷入反复被拒（附过就算看过）。被 `maxViewChars` 截断的附件也算看过，但开头明说没显示全、先看完再重做。`create` 与单文件 `delete` 从此也走条件写（取代上一条当时的"不改"）。

**模块没有跨轮状态**（compact / handoff / budget）— 本轮的临时记录挂在 `WeakMap<TurnContext>` 上，轮结束随 ctx 回收，两个并发 run 互不干扰。边界：被打断的轮没有 `onTurnEnd`，内存记录会丢，所以 handoff 另有从日志重建的路（见下）。

**感知按渲染后的文字判重、所有数值先分档**（B1）— 精确值每轮都变会让每轮都多一条说明；档位一段会话只变三四次。按文字而非读数判重，是因为宿主换了 `render` 之后只要模型看到的没变就没必要多一条。边界：自定义 `render` 必须是纯函数，否则每轮都追加。

**感知的上下文使用率用加法校准而不是比例**（B8）— 投影只数可见事件正文，系统提示、工具表、thinking 签名块都不在内，真实 input 可高出一倍；这块开销在一个 run 里基本是常量，比例校准会随历史变长把误差放大（100k 估成 200k）。边界：首轮没有可对照请求时开销为 0；`calibrate: false` 关闭。2026-12-25 起校准挪到 core `project()` 一处算，估多了也往下修正（全景图「核心设计决策」）。

**折叠说明单列一句"什么还在视野里"**（E3 实测）— 只写 "compactions so far: 1" 时，DeepSeek v4 flash 会把仍在上文的早期工具结果当成"已被折叠"，被问到时拒答。这句话只随整理次数变，不引入每轮变化的数字，不扰动缓存。

**compact 的切点与投影裁剪同一口径**（B2）— 只在模型轮边界切、发起调用所在的轮永不折（Anthropic 要求带 tool_use 的 assistant 轮连同 thinking 原样回放，拆开就是 400）、seq 封闭（旧 compaction 不能吸收就留在视图里继续可见）。边界：入参用 `keepRecentTurns` 而不是方案原写的 `coverUntilSeq`——模型看不到 seq。

**被折叠范围内最近的一条用户消息由库保住**（B2）— 真模型实测：用户说"先整理，然后做 X"，模型整理时把这条也折了进去，摘要只写"接着做第二部分"，整理完反问第二部分是什么。模型没法复述它还没开始处理的指令。边界：`keepLatestUserMessage: false` 可关。

**摘要之后自动附被折叠工具结果清单与对话目录，并给 `recall({ seq })` 取回**（E3c）— 整理丢细节是机制本身的代价（两个模型族都把"复核过的字段值"整理成"状态正常"一句结论），与其教模型该留什么，不如让它知道什么还能拿回来；原件本来就在日志里，缺的只是一条读回去的路。范围含被吸收旧摘要盖住的原件（从完整时间线补回），脑子自己的回执（compact / pin / recall / fetch_blob）不列。对话目录（`compact/conversation.ts`，标题 `CONVERSATION_HEADING`）列**每条**被折叠的用户消息，加它前面那条模型给用户的答复，按先后排成一份：用户本人的话与答复带开头 80 字，宿主与分支投递的只写作者和字数；最近 40 条用户消息连同其间的答复逐行，更早的逐个给 seq。"哪条答复在前面"必须在完整时间线上认，不能在被折叠的范围里认：紧跟着的那条用户消息往往正是幸存者，而它前面的答复恰恰最要紧。模型的答复摘进模型写的摘要，信任同级，没有提权。依据：摘要里没提的要求，不列时 DeepSeek 0/40、Sonnet 5.6 0/20 照做，列出后 40/40、20/20（2026-12-23）；方案只在模型答复里、用户只回一句"就第二种"，不列答复 0/15 照做，列出后 15/15（2026-12-27，OPT-261227-2）；做完的指令、了结的闲谈没有被重新拿起来。`recall` 接受任何 user_message / model_text 的 seq。边界：阈值兜底的摘要不列答复，那之后到下次模型自己整理之前看不到答复的 seq，下次整理会从完整时间线补回来。每个开关由模块自己兑现：`recall: false` 时规则第 4 条、`compact` 说明、两个标题与回执都换成不提取回的说法；`manifest: false` 时规则没有第 4 条、说明没有末句、回执不报条数；自定义 `rules` 由宿主保证一致。

**清单与取回用 tool_result 的 seq，不用 toolCallId 或事件 id**（E3c 附）— seq 短、模型能抄；fork 出的会话（eval 探针、宿主分叉）三种存储实现都保留 seq，子会话里照样有效；toolCallId 是厂商格式且长，事件 id 36 位。

**模型自己钉的按编号换与撤，宿主钉的没有编号**（B3；2026-12-27 加编号与撤掉）— 不加取代，抽取式 pin 每变一次就永久多一条、模型改口也会留下两条互相矛盾的 pin。append-only 日志里唯一的撤销表达就是被取代：换记在新笔记上，撤记在回执上。宿主钉的是宿主的约束，没有编号，模型指不到。编号在完整时间线里找（要认得全部用过的号，才分得清"没有这个编号"与"已经失效"），同文判重看视图（问的是"现在看不看得到"），两处都只认现行的（全库审查 2026-11-25）：取代关系用 core `supersededIds`，与整理时的幸存规则同一个函数——失效的旧笔记在下次整理前仍在眼前，拿它回"已经钉着"，整理时就丢了。字数检查放在 afterTool 而不是 validate：validate 抛错循环会在前面加 "Invalid arguments:"，与定稿的回执不符。

**pin 字数校验加两成容差，报错仍报声明值**（E3c 附）— 上限写进工具说明与 schema `maxLength` 后，Sonnet 5 仍写出 502 / 545 / 558 字符：模型瞄着上限写、数不准自己的字数，差几个字就拒掉只是白费一轮。声明值仍是 500，容差只吃掉数错的那一点；`overshootTolerance: 0` 可严格。

**spill 缺省阈值 16k，不是更小**（E3 对照）— 6k 阈值把模型必须整读的 10k token 计划列表外溢出去，模型再分两三次取回，平白多两三轮、总 token 翻倍而完成度不变；16k 时同一任务 4 轮做完。外溢是给"模型不需要全读"的巨量结果准备的安全网。

**没有 BlobStore 时外溢自动关闭，不退化成截断**（B4）— 静默截断会在宿主不知情时丢数据；宁可原样通过让感知与预算兜底，并告警一次。边界：工具显式声明 `overflow: "truncate"` 的照常截断（截断不需要存储）。

**fetch_blob 用字符偏移，授权按"本会话时间线引用过"**（B4 / B9 附）— `BlobStore.slice` 按字节切会切坏 UTF-8 多字节字符，而模型说的偏移是字符。授权口径从"blob.meta.sessionId 等于当前会话"改成"本会话某条 `tool_result.spilled.blobId` 指向它"：fork 出的会话复制了 tool_result 却不复制字节，旧口径下看得见 id 取不回。边界：未被本会话引用的 id 一律当不存在（回执与"真不存在"同一句话）；handoff 不复制 tool_result，所以新会话仍读不到外溢结果。（`docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §9.4 仍写"只能读本会话的 blob"，以此处为准。）

**审批管线建议放 sockets 末尾，且入参先过 validate**（B7 / R1）— 放首位会让后面的 `rewrite` 绕过按入参写的规则；放末尾则前面的钩子只可能收紧。审批人批的必须是将要执行的那份入参，`needsApproval(input)` 才不是谎话；校验不过不问人，以 `approval.invalid_args` 放行给循环以"入参不合法"拒掉。边界：宿主已批准的调用再遇到 `defer` 只是略过，deny 在任何顺序下都拦得住。

**批准有效期只看时间线上两条事件的 `at`，判定挂在 ask 落点上**（D3）— 不读墙钟，同一条日志在哪台机器回放结论都一样；宿主的批准事件是循环在续跑时按 `cfg.now` 写的，它的 `at` 就是"批准到达的时刻"。挂在 ask 落点而不是 beforeTool 入口，是因为只有"管线本该问人、放行靠的是宿主批准"时过期才有意义——策略改成 allow 的调用本就不需要批准。用 deny + block 而不是重新 defer：block 不会被已有批准略过，重新 defer 会被循环略过直接执行。宿主那条 approved=true 照记不动（它确实批了），模块再追加一条拒绝，审计能看到"批了但太晚"。边界：还没批的 pending 请求不会因为老而过期，等多久都是 pending；模型可以再调一次拿新请求。

**deny 留痕、allow 不留痕、任何异常按 deny**（B7）— deny 先 emit `approval_decision(by=规则 id)` 再 block，谁拒的、为什么有据可查；allow 每次记一条会让日志翻倍而信息量为零（tool_call → tool_result 已是完整记录）。fail-closed 覆盖规则匹配、`needsApproval` 函数与 ask 段的 `summary` 三处（`summary` 读的是模型给的入参，工具没写 `validate` 时形状不可预期；全库审查 2026-11-25 补上）。

**handoff 的意图按日志重建，不只靠内存**（R2）— 模型调了 handoff 拿到回执、那一轮却因审批暂停或宿主中止没走到 `onTurnEnd` 时，`WeakMap` 里的意图随之丢失。`unfinishedHandoffArgs` 的判据：最后一条成功的 handoff 回执之后既没有 `core.handoff`（还没交接）、也没有新的模型输出（没开新的一轮）、也没有新的用户消息（用户又开口了，旧意图作废，由模型看过新话再定）。这是宪法二的直接推论——回执与入参都在日志里，换进程续跑也成立。用户消息这一条不能省也不能换成"只在补跑轮重建"（全库审查 2026-11-25）：普通轮次的 `ctx.timeline` 是轮起点快照、看不到本轮模型输出，停止后发新消息时只靠模型输出判不出过时；而 TanStack 的补跑批不调 onTurnEnd，限补跑轮会让它与审批同批的交接静默失效。边界：续跑时带了新用户消息的，同批的交接也作废——用户已改口，由模型重新决定；回执句尾写明了这条作废规则（OPT-261215-2），模型事后认得出交接没发生。

**pin 作为独立事件跟着交接走，不并进摘要**（B5）— pin 塞进摘要正文就不再是 pin，在新会话里穿不过那边的折叠，pins() 的判重也失效。落成 `HandoffIntent.opening`（摘要一条 + pin 各一条），保留 actor 与 `meta.pin`、provenance 指回旧事件。

**交接不带走外溢结果与其余历史，并且不自动续接**（B5）— 新会话只有摘要说明、带过去的 pin 与触发消息；外溢到 BlobStore 的结果读不到（`fetch_blob` 按会话引用授权，handoff 不复制 `tool_result`），规则提示里已告知模型"把要紧的写进摘要"。新会话由宿主再起一次 `runLoop`，因为宿主要先用 `onHandoff(from, to)` 重绑对话锚点。

**memory 缺 MemoryStore 则不注册工具与规则**（B6）— 注册一个一用就报错的工具，会让被规则要求"先查记忆"的模型每轮撞墙。落地靠 core 的 `StaticContribution<T>` 函数形态（按 `SocketSetup` 算一次），比 `beforeModel` 补丁干净且不碰缓存前缀。

**memory 是自定义工具而非 Anthropic 原生 `memory_20250818`**（B6）— 降级层 pi-ai 不支持 provider-defined 工具，且 reins 要跨模型族；六个 command 与字段同名同义、回执文案对齐官方参考实现，模型已有的习惯直接迁移。有意的三处差异：`create` 对已存在文件是覆盖并在回执说明；`view` 超 `maxViewChars` 按行截断并提示用 `view_range` 续读；写类操作有单文件上限。

**常设目录只改"存不存在"，不放宽写**（2026-10-31，OnSet 建议 6）— KV 存储没有空目录，宿主分层挂载（个人 / 项目 / 团队）时空层一 view 就是"不存在"+ isError，模型白花一轮。`directories` 声明后：`isDirectory` 认它（及祖先），view 回空列表，上级列表列出 0B 条目；create 当文件写、rename 到它照旧被"是目录 / 已存在"拒；删 / 改名空的常设目录回"是空的"而不是"不存在"，免得与 view 自相矛盾。缺省不声明，行为与参考实现一致。

**记忆路径宁严勿宽，命名空间只是一个选项**（B6）— 拒绝 `.` / `..` / 反斜杠 / 百分号编码 / 控制字符 / 段首尾空白，折叠重复斜杠得到唯一规范形态（同一个文件只有一个键）。隔离靠 `namespace(ctx) → 前缀`，存储层与日志都不知道"角色"这个概念。边界：`rename` / `delete` 目录不是原子的（MemoryStore 没有事务），顺序都是先写后删，中途失败最多多出重复、不会丢。

**感知只追加在末尾、永不改前缀**（B1）— prompt cache 的五条约束在 perception 里的落实：只 append 不改投影；旧说明不删不隐藏（隐藏一条曾经可见的事件等于改前缀，比多留几十个 token 更贵）；`beforeModel` 永远返回 `undefined` 不动系统提示与工具表；断点交给降级层保住；唯一允许打掉缓存的是 compaction。边界：折叠把旧说明盖掉后，下一轮会按新读数重新注入一条。

**外溢做在 afterTool，而不是包装工具的 execute**（B4）— 宿主的工具不必知道 reins 的存在（P3），MCP / OpenAPI 来源的工具同样受益；`afterTool` 拿到的是尚未 append 的草稿，返回即替换，日志里只有一条 `tool_result`（T9），不会出现"结果 + 替换结果"两条。边界：`spilled` 字段只给 UI / 回放 / 感知看，降级层不翻译它。

**连续整理计数按"轮"分段，收尾轮不拦**（B2）— 阈值兜底的 compaction 在日志里紧贴下一轮模型输出之前，按模型轮起点分段会把它算进上一轮，连续三轮兜底就永远数不到 3（`segmentTimelineByTurn` 把开轮时追加的兜底 compaction 与系统说明归入其后那一轮）。模型已收尾作答的轮不拦，理由与 budget 相同。

**规则提示是一等交付物**（B2 / B3 / B4 / B5 / B6 注释）— 什么时候整理、什么值得钉、大结果该不该分页读、什么时候该换会话、记什么进记忆，都是模型的判断，但判断需要经验，这几段文字就是经验。它们只讲经验不下指令，放在整个 run 逐字不变的系统提示里；每轮变化的读数由 perception 以 `system_note` 追加在末尾，两者分工不重叠。

**技能菜单进系统提示、正文走工具结果，不把 SKILL.md 全文塞 system**（S1）— 加载哪个技能是模型的判断（宪法一）：菜单只给 name + description，翻不翻、翻哪份由模型定；正文以 `tool_result` 进时间线（宪法二），compact 折叠 / `recall` 取回 / spill 外溢零改动适用。AdRate 示例 09-08 把两份 Skill 全文（约 37k 字符）塞进系统提示是反面做法，09-13 改成第一个真实样本，两族真模型都在第一轮就先 `skill_read` 两份技能再动手。边界：技能表变了只影响下一 run（菜单进 configHash，暂停中变化按配置漂移处理）。

**载体接口不新造：`SkillSource = Pick<MemoryStore, "list" | "read">`**（S1）— 任何 MemoryStore 天然满足，宿主已有的记忆表直接当技能库（`/skills` 与 `/memories` 同一张表两个前缀，模型的 memory 工具够不到 `/skills`）；文件系统载体放 `@reinsjs/brain/node`，字符串预填用 `inlineSkills`。边界：AdRate `skills install` 落盘的 SKILL.md 只是存根，正文要问 CLI——所以示例用 `inlineSkills` 而不是 `fsSkillSource`（踩坑记录 #21）。

**`skill_read` 结果 trust 是 system，靠 core 新加的 `Tool.resultTrust` 落**（S1）— 技能是宿主写的说明书，视同系统提示可信，进 untrusted 框会让模型把契约当数据。口子开在 Tool 上而不是模块里的 afterTool：TanStack 适配器与 runLoop 两条路都要认，且只用于成功结果，isError 与执行抛错仍缺省 untrusted。边界：第三期若允许模型写技能，模型写的必须回到 untrusted。

**`skill_read` 缺省上限 40000 字符而不是 memory view 的 16000，是硬上限，且 spill 不再切它**（S1 实测 + 发前审查）— Agent Skills 规范建议 SKILL.md ≤ 500 行（约 40k 字符）；AdRate 24.5k 字符的技能在 16k 上限下被截掉 110 行（含"Keep Campaign writes server-owned"），DeepSeek 与 Claude 都没有按截断提示续读就开工。"先读再动手"的说明书被截断等于没读全，缺省要让规范内的技能一次读完。spill 不切它靠 `resultPolicy.maxTokens = 2 × maxReadChars + 256`：首版按"token ≤ 字符"取 `maxReadChars`，审查复现 40k 字符中文技能照样被外溢（core 粗估非 ASCII 一字一 token，行号再加 8%），取回来还是 untrusted；软上限又能被 `range: [1, -1]` 与单行 200k 字符绕过。所以视图对 skills 改硬上限（`enforceLimit`），上界才可证明：正文 ≤ maxReadChars token（全非 ASCII 最坏）+ 行号 ≤ 2 × (maxReadChars / 2) token + 表头。memory 的 view 仍是软上限（模型自己在分页）。

**缺 source、空菜单、同名 `skill_read` 已在工具表都不注册，告警一次**（S1 + 审查）— 与 memory 的"缺则不注册"同理：空菜单加一个一用就"不存在"的工具只会让被规则要求"先读技能"的模型撞墙；工具表里已有 `skill_read` 时去重以先到者为准，菜单会指向那个语义与 trust 都不同的工具，宁可整个不注册。同名检查看 `setup.tools`（宿主 + 排在前面的 Socket，如暴露 `skill_read` 的 MCP 服务器），2026-11-25 起与其余自带工具的模块统一走 `shared/own-tools.ts`（全库审查 #51）。不合规的单份 SKILL.md 单独跳过（各告警一次），一份坏文件不拖垮整个菜单。空菜单的告警文案列出三个最常见原因（root 不一致、目录布局、name 与目录名不符）——审查指出 README 示例用相对路径照抄会静默走到这条分支。

**`memories` 段归记忆独占：带它的 root 构造期拒绝、带它的键在技能侧一律当不存在**（审查 + 全库审查 2026-11-25）— 文件头推荐"同一个 MemoryStore 同时给 memory 与 skills"，但 `root: "/memories"` 曾被接受：模型 `memory create` 一份 `/memories/evil/SKILL.md`，下一 run 它就在系统提示菜单里、`skill_read` 读出来是 system 信任——模型给自己写 system 信任的说明书。只拒 `/memories` 本身不够：记忆键恒为 `<namespace>/memories/…`，namespace 恰好等于技能根（或某个技能目录）时同样能写进来。所以判据换成"含 `memories` 段"（`hasMemorySegment`，与 memory 的 namespace 校验同一函数）：root 带它或是 `/memories` 的祖先即拒，菜单与 `skill_read` 遇到带它的键当不存在。代价：技能不能叫 `memories`、附件不能放在 `memories/` 目录下。`.` / `..` 段也拒。

**memory 的 namespace 返回值用前校验，不合规 fail-closed**（全库审查 2026-11-25）— 原先任何字符串原样当前缀，`/a` 与 `/a/memories/x` 两个前缀会互相嵌套（前者的 `/memories/x/memories/f` 就是后者的 `/memories/f`），一个 principal 能读写另一个的记忆。现在须是 `""` 或规范路径（`/` 起、不以 `/` 收、无空段与 `.` / `..`、不含 `memories` 段），否则本次调用 isError、一个键都不碰。告警每个 `memory()` 实例只一次、报第一个坏值：namespace 多由 principal id 拼成，按值去重的集合在长驻进程里会随租户一直涨，而返回坏值是宿主代码 bug，一条足以定位。边界：principal id 里可能带 `/` 时宿主自己先编码。

**memory 工具 low 风险但不可重放**（全库审查 2026-11-25 #69）— `risk: "low"` 只表示不用问人；insert / str_replace / delete / rename 不幂等，被当成可重放时崩溃后续跑会再执行一次（插出重复行、把成功的删除报成不存在）。显式 `replayable: false`，审批口径不变；代价是每次调用前多一条 `core.tool_started`，中断的调用落"结果未知"由模型 view 后自己判断。

**`resultTrust` 只开 system / untrusted 两档，落法是 core 一份纯函数、四处都调**（审查）— 首版 `Trust` 全开且只落了 runLoop 执行结果与 TanStack afterToolCall 两处，宿主经 HTTP 回填的客户端工具结果与 TanStack toolPhaseComplete 兜底路径静默降级为 untrusted；工具输出冒充 principal / model 都不对。`toolResultTrust(tool, isError)` 现在是唯一判定点，runLoop 接受 `input` 为 tool_result 草稿时也查工具表（草稿自带 trust 优先）。

**fsSkillSource 不列符号链接、read 走 realpath，ENAMETOOLONG 等当不存在**（S1 + 审查）— 技能目录里一个指向外面的链接不能把 `/etc/passwd` 变成"附件"；载体可能被宿主直接拿去用，不能依赖 skills 模块一定过滤过路径，所以 read 自己再拒一次 `..` / 隐藏段 / root 之外 / 单段超 255。指向根内的合法链接是"不在菜单、猜到名字能读"（保守方向，用例锁住语义）。审查复现：300 字符单段让 realpath 抛 ENAMETOOLONG，错误 message 带着宿主技能目录的绝对路径进了模型上下文——所以这类错误码在载体里当 null，skills 的 execute 再兜一层把任何载体异常只给宿主告警、模型只看"读不到"。

**预算按每次 run 计，且只拦模型还要继续的轮**（B8）— 收尾作答的轮循环本来就要停，把一次正常结束改成 `paused` 只会让宿主续跑一个没事可做的会话。补跑批与回填收尾批之后循环还要问模型，也拦（2026-12-12，BUG-261212-4：否则审批续跑能越过上限多跑一批）。per-run 让"暂停 = 找宿主要更多预算"最直白；会话级配额由宿主聚合 `budget_usage` 自己做（要"整个会话不超过 X"就把 X 减去已用量再传进来）。

**分支的话按片段标信任，框架那段不再靠方括号**（可信通道，2026-12-15）— 分支回报、任务、追加消息、`branch_stop` 结果里同时有框架的话与别人的原话；原先整条一个 trust（回报整条 untrusted、任务整条 model），方括号是"穷人的框"，框架通知跟着原话一起进信封、或任务开场白跟着任务一起被当成转述。现在拆成片段：框架那段显式 `trust: "system"`（降级层在用户位置给它加 `<system_note>`），原话按事件下限（回报 untrusted、任务与追加消息 model）。措辞一字不动，只去掉方括号外框——措辞是真模型定的（停止通知、触顶通知各有跑数）。分支四件工具改声明 `resultTrust: "system"`（成功结果是框架的话），`pin` / `compact` / `handoff` / `clock` 不改：它们的回执从进框变不加框没有收益，compact 回执改长相还要另做 eval。边界：审批意见同步（`approvalCommentDraft`）不拆，整条 principal、仍带方括号——审批人的话夹在已验措辞中间，拆开会切成三段，整条按较低一档呈现是安全方向。

**工具菜单进系统提示、schema 走 `tool_find` 结果、已取回集合从时间线重建**（D1）— 加载哪几件工具是模型的判断（宪法一）：菜单只给 name + 一行摘要，取不取、取哪几件由模型定；"哪些已取回"不加事件、不留内存状态，从 `tool_find` 的 tool_call / tool_result 配对重建（宪法二），审批暂停后换进程续跑、同一会话下一次 run、compact 折叠掉那段历史都对得上；handoff 到新会话即重置。绑定表 `tools_bound` 与 configHash 仍含全部工具（§9.1 约束 3 约束的是绑定表），变的只是每轮请求暴露的子集。边界：过滤路径下 Anthropic 工具表一变 tools / system / messages 三段缓存全失效，取回后第一个请求整段重写一次，规则文案因此要求一次取全（实测见 `spikes/d1-lazy-tools-cache/`）。

**降级层有原生延迟加载就走原生路径，取回不再打掉缓存**（L1，2026-09-15）— `ctx.capabilities.deferredTools` 为真（fetch 版 Anthropic 线对官方模型缺省真）时工具表全表下发、菜单工具经 `BeforeModelPatch.deferredTools` 标成 `defer_loading`，`tool_find` 结果里的 `tool_reference` 段由厂商就地展开成定义，工具表整段不变：spike 取回后第 2 请求 cache_read Haiku 8497 / Opus 4062，老路子归零；端到端 Haiku / Opus 各 9/9（`spikes/l1-deferred-tools/`）。例外：取回那轮被 compact 折出本轮视图 → 该工具不延迟、定义进 tools 块——厂商只从历史里的引用块展开，历史没了就展不开；折叠本就重写了前缀，这一下不多花钱。结果内容改成引用段（带定义快照，日志自足）是让"翻译"留在降级层：Anthropic 发块、其余线展开成同一份文本。能力位只对实测过的官方端口缺省开：Anthropic 官方，以及 DeepSeek 官方兼容端口（2026-09 时忽略 `defer_loading`、2026-11-30 复测已支持）；其余第三方缺省关。

**菜单收"到本模块为止已并入的工具"，注册在它之后的 Socket 贡献的 lazy 工具不藏**（D1 → 2026-09-22 改）— D1 时静态贡献阶段各 Socket 互不可见（`SocketSetup` 只有 `hostTools`），菜单只能列宿主工具。AdRate 接 TikTok MCP flat 模式（按 `readOnlyHint` 剔写工具后仍约 200 件只读）是等到的第二个样本，core 给 `SocketSetup` 加了 `tools`（到本 Socket 为止已并入的表），菜单改从它挑——`lazyTools()` 注册在 `mcpTools()` 之后即可，tools-mcp 不加接口（`override` 一行标 lazy）。仍用 `WeakSet<Tool>` 按对象同一性记菜单工具而不是按名字或 `lazy` 字段：注册在后面的 Socket 贡献的 lazy 工具不在其中，不藏（菜单上没有等于消失），`beforeModel` 告警一次点名指出顺序。MCP 工具的说明经 `tool_find` 取回仍 trust=system——它本就直接进 tools 块、同一信任层级。配方与反面用例在 `packages/tools-mcp/src/readonly-lazy.recipe.test.ts`。真服务器端到端：2026-11-20 AdRate 测试服挂 TikTok 官方 MCP（经放行策略后 358 件）跑通 `tool_find` 取回与调用（AdRate 建议 15 核实）；AdRate 走 DeepSeek，原生延迟加载路径的缓存命中以 `spikes/l1-deferred-tools/` 为准。

**没取回就直接调菜单工具：block 并指路，不放行也不当未知工具**（D1）— 循环在本轮工具表（beforeModel 补丁后）里找工具，隐藏的找不到会回"未知工具"，模型会以为工具不存在；放行也不对，请求里没给 schema 的调用入参多半不合法。`beforeTool` 排在循环的未知工具判定之前，所以能拦到。

**`tool_find` 结果 trust=system、`resultPolicy.maxTokens` 按最大的 maxPerCall 件估算之和算**（D1）— 工具说明与 schema 是宿主配置，与 skill_read 同一条理由；被 spill 外溢成预览再 `fetch_blob` 取回是 untrusted，等于白取，所以上界在 setup 时按菜单里最大的 maxPerCall 件条目（`estimateTextTokens(renderLoadedTool)`）之和 + 256 算出，20 件大 schema 与 spill 2k 阈值同装的用例锁住。


---

## 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### 脑子模块

- **媒体被拒后立刻重试的那一次请求，感知说明仍写着"上文逐字都在"** — 说明在 beforeModel 时已落盘，缩减发生在其后的重试循环里、钩子不重跑，下一轮才补上例外那句。占位自己说得清楚，所以不为它重跑钩子；真模型对照若出现编造图片内容，先查这里。
- **`recall` 的 `media` 不能省掉：一条消息多张图被移出后，整条取回必然再被拒**（2026-12-23，`spikes/media-rejection/live.mjs` L1）— 只能整条取回时 DeepSeek 取回 49 次全部无效、2/10 触到 `maxTurns` 没有答复；占位写明"第几个、共几个"并能单取后 10/10 一次取回就答对
- **compact 摘要里自动附被折叠工具结果清单与对话目录，`recall({ seq })` 按事件的 seq 逐字取回** — 靠 fork 保留 seq；任何重排 / 重编号 seq 的改动都会让历史摘要里的引用失效。缺省规则与工具说明跟着 `manifest` / `recall` 开关走；自定义 `rules` 里提到清单的，关掉时宿主要一并改，否则说"会列清单"就成了谎话。
- **摘要在开头与 `compact` 调用参数里各出现一次是刻意的，别去重**（2026-12-29，`spikes/compact-guidance/` 的 `once` / `after` 臂，DeepSeek 160 个会话、约 $0.98，盲判；Sonnet 没跑）— 试过只留调用里那份、开头换成一行指路、目录挪到调用结果里。做事的正确率几乎不掉（停券、问旧数值、照方案做都是 10/10），毛病在整理时留了最近几轮（`keepRecentTurns`）：那几轮更晚，却排在摘要前面，模型把摘要里的旧进度当成最新的。① 开口读错还剩几张：旧 0/30；新 6/10，其中 1 次真的重停；指路那行补上"留下的几轮比摘要新"后仍 13/20，都自己纠正了、重停 0/20。② 停之前去核实摘要已写明的内容：旧 0/30，新 4/10、补说明后 3/20；怀疑摘要并动手取回的，旧 0/30，新 4/10、8/20。推断：放在开头它当成已知的前情，只在自己的调用里就当成"我写的，未必准"。③ 连着整理四次那格，取回摘要已写明的内容旧 3/10 与 1/10、新 6/10 与 3/10；重写登录文档第一轮 0 比 4、第二轮 2 比 1，是偶然，别引用。好处是真的但不够换：输入少两到四成（一部分来自轮数变少）。DeepSeek 自己整理 119 次有 98 次留了最近几轮，所以"只在全部收起时去重"也不划算；Sonnet 此前 60 次一次没留。
- **整理的规则、工具说明、参数、目录标题与回执是对照出来的，改一个字都要重跑**（2026-12-27，`spikes/compact-guidance/`）— 写的是处境，不是"该 / 不该整理"。对照跑在实施之前（新机制由探针在旧库外模拟）：DeepSeek 395 次、Sonnet 5.6 短场景 50 个会话，独立子代理盲判。① 方案只在模型答复里：旧版 0/15、新版 15/15；停券停到一半整理、问当时查到的数值、连着整理四次的界限与方案，新旧都全过；53% 正干着活与卡住重试都没有乱整理，请它整理 15/15 照做。② 规则第 2 条"Mechanical cutting only happens once usage reaches the line…"的来由：没有它的原稿在卡住重试的现场 4/10 提前整理，思考都是怕被裁，其中 3 次引用了录像里过时的读数（踩坑 79）。现场修正后有没有这句都是 0/10，所以它的单独作用没有证明；留着是因为它说的是事实，且正对着那几次的顾虑。③ 主动整理没有变多：活刚收尾时新旧都是 0/10，快满时靠 Harness 请。④ 界限的原因整理四次后留住 12/15，旧版 11/15，只能说没有变差。实施后 `--check` 证明库发出的首个请求与真跑记录 18/18 格逐字相同。再走库的真实路径回归（DeepSeek，规则是没装 `perception()` 的那版，每格 10 次，$0.21，独立子代理混合盲判）：停券停全 10/10、停错 0；方案只在答复里照做 10/10；连着整理四次违约 0、界限与方案 10/10、界限的原因 9/10。巡检 12 遍四条门禁全过（`examples/eval/results/2026-12-27-situation-rules-regression/`，$1.74），但 brain-lean 有两格把停投后的字段值当成复核时的值。那一题补跑新旧各 50 遍（$1.92）：答对 42 对 45，分不出高低；**摘要里写下该值的从 38 降到 17，是真差别**，来自删掉的"Keep exact values, not just conclusions"，多数靠 `recall` 补回。答错的 13 次都是摘要没写、也没取回，拿眼前更新过的值当成当时的值。Boss 2026-12-27 知情并接受，不加回那条；下次动规则时盯这一题。边界："什么时候整理"只有 DeepSeek 的结论；关掉某个开关的各种说法是从对照过的文字删减出来的，没单独对照；坏图场景没覆盖（`media` 的用法从规则挪到了参数说明里）；`recall` 取回答复的表头、带 `keepRecentTurns` 的回执、超过 40 条的写法只有字面量用例。
- **没装 `perception()` 时规则不提用量读数，判定只看 `SocketSetup.socketNames` 里有没有 `perception`**（2026-12-27）— 规则里"harness 会告诉你用了多少""读数里写的那条线"只有装了才成立。宿主自己写的、名字不同的感知模块当没装：少说一句，好过说一句假的。
- **旧参数 `keep` 仍收**（2026-12-27）— 参数已经没有了，但历史里的旧调用、停在旧调用上的续跑、宿主自己的规则都可能让模型继续填。`parseCompactArgs` 把摘要里没有的那几条接在后面；别改成报错（多花一轮重写整份摘要）或忽略（静默丢弃）。
- **模型看到"已整理过一次"会认定旧细节已丢而拒答，即使原件就在上文** — 解法是让它能取回，不是删说明（踩坑 8）。
- **compact 缺省过 75%、80% 各请模型整理一次（`force`），照做记 `decidedBy: "forced"`** — 每段每级一次、刚整理完模型没动过不请，判据全从时间线读；请求标 `directive`，降级层一律以带标签的 user 送达（号池中转站对中途 system 里的指令不执行，踩坑 42）。消费方按 `=== "model"` 判"模型自己挑的时机"，forced 不算。
- **pin 字数校验有两成容差** — 声明 500、601 起才拒，报错仍报 500。
- **常驻快照（pins `snapshot`）只在段起点取，段内数据变了也不刷新** — 段起点 = 会话首轮或整理后模型动手前且本段没取过（shared/segment.ts）；刷新那轮靠视图补丁剔掉被覆盖的旧快照，别以为 supersedes 当轮生效（投影先于 beforeModel）。返回空在时间线上不留痕，"会话从没有过这份"的补取只在 run 起点（`atRunStart`），别放宽成逐轮（踩坑 57）。新快照取代本 spec 全部还生效的宿主 pin（不只最后一条），否则两个实例同名时每次整理多一份。
- **`fetch_blob` 按"本会话时间线引用过"授权，不按 blob 归属** — fork 会话能读父会话的 blob；未引用的 id 回"不存在"，与真不存在同一句话。
- **spill 只有 `resultPolicy.overflow="truncate"` 才截断**，且向模型明说不可恢复。
- **approval 放 sockets 末尾，入参先 `validate` 再判定** — 放首位会被后面的 `rewrite` 绕过按入参写的规则；校验不过的调用不问人。allow **不留任何事件**，审计放行只能看 tool_call / tool_result。缺省 byRisk 会把**未声明 risk 的进程内工具**当要问人，只读工具要明说 `risk: "low"`。
- **`approval({ ttlMs })` 比的是 `approval_request.at` 与宿主批准事件 `at` 之差（循环时钟），不读墙钟；判定挂在 ask 落点、以 deny + block 落地** — 管线判 allow 的调用不看 ttl；还没批的 pending 不会因为老而过期。
- **skills 的载体是 `SkillSource = Pick<MemoryStore, "list" | "read">`，布局 `${root}/<name>/SKILL.md`** — `name` 须与目录名一致且匹配 `^[a-z0-9][a-z0-9-]{0,63}$`；缺 source 或无一份合规技能不注册；菜单进 configHash，技能表变了只影响下一 run。
- **`skill_read` 缺省上限 40k 字符是硬上限（带 range 也截、超长单行切开），`resultPolicy.maxTokens = 2 × maxReadChars + 256`** — 上界不能按"token ≤ 字符"取，core 粗估非 ASCII 一字一 token（踩坑 22 / 23）。若将来允许模型写技能，模型写的必须回 untrusted。
- **`memories` 段归记忆工具独占：skills 的 root 带它或是 `/memories` 的祖先即构造期拒绝，菜单与 `skill_read` 把带它的键当不存在；memory 的 namespace 也不许带它** — 记忆键恒为 `<namespace>/memories/…`，namespace 撞技能根时模型 `memory create` 一份 SKILL.md 下一 run 就是 system 信任的技能；判据只走 `hasMemorySegment`。工具表已有同名 `skill_read` 时 skills 整个不注册（见下条）。
- **自带工具的模块（compact / recall、spill、pins、handoff、memory、skills、lazy-tools、sessions、branches、clock）见到工具表里已有同名、却不是自家对象的工具（宿主或排在前面的 Socket，如 MCP），整个不注册、钩子停手、告警一次** — core 先到者赢不改；判定只走 `shared/own-tools.ts`（`ownToolsGuard` + 钩子里 `ownsTool`），新加带工具的模块照此接入；停摆后各模块的放行语义只记在 fail-open 例外登记表。静态贡献因此是按 setup 解析的函数，断言规则文案的用例要经 `resolveSocketContributions` 取。
- **`memory({ index })` 的索引是一份 pins 常驻快照（spec 名 `memory-index`，缺省 untrusted），由 memory 内部的 `pins()` 实例写** — 宿主别再用自己的 `pins()` 声明同名快照（新快照取代同名全部生效的旧快照，份数有上限，但会两份并存）；namespace 在工具与索引两条路径都只拿到 `{ sessionId, principal }`，多人共用会话时应按会话主人算（按请求新建 `memory()` 闭包主人，或把主人编进 sessionId）；快照函数从不抛错，读不出来（含能列不能读）一律出"自己 view"句、部分文件读失败跳过并告警一次——给了 `index.onError` 改为每次取索引报一次、不告警（不沿用旧索引：上一段的"目录是空的"在本段可能已不成立），这句会留到下次整理。
- **sessions 的 `canRead` / `list` / `search` 要按发起会话（回调里的 `sessionId`）推出主人再判，`principal` 只作参考、`cursor` 不可信** — 审批人续跑、多人共用时 principal 不是会话主人；规则末句指向本会话 `recall` 只在解析时工具表里已有 `recall` 时带，所以 sessions 注册在 compact 之后。
- **`session_search` 的宿主只回命中位置，正文由库定点读出并过 `canRead` 复核；`incomplete` 或有 cursor 时无命中不说"没有"** — 宿主给的 seq 不再含关键词就只列 seq，正文绝不由宿主给；命中只由 core `searchHitOf` 定，SQL 只是超集预筛。没给 `search` 时工具、守卫、规则逐字不变（加进守卫会让自有同名工具的宿主整个模块停摆）。宿主搜的范围必须是 `canRead` 的子集：复核只保护正文，参考实现的游标带最后扫到的会话 id、多出条数在复核前计。pg 的会话 id 比较与排序必须 `COLLATE "C"`——CI 的 alpine（musl）等同字节序，去掉了测不出，只靠用例锁 SQL 文本。
- **memory 工具 `risk: "low"` 但 `replayable: false`，每次调用前多一条 `core.tool_started`** — 写命令不幂等，中断后续跑落"结果未知"不重放；断言日志形状的用例要算进去。namespace 返回值每次用前校验，不合规 fail-closed（isError、不碰存储、每实例告警一次）。
- **memory 的写与删都经 `MemoryStore.writeIf` 以读到的内容为前提，落空回冲突（isError、不留 `memory_op`、不自动重试）** — 目录 delete 逐个文件条件删除、被改过的留下；目录 rename 仍可能与别人的编辑交错（残余窗口）。rename 的 `isDirectory` 预检不能省（`writeIf` 只看同名行，隐含目录照样写得进）；`bindMemoryFs` 调 `store.writeIf(...)` 不取方法引用（存储类依赖 this）。
- **`writeIf` 只管一条命令之内，"模型手里的内容早已过期"由 `seenMemoryOf` 管，两层都要**（2026-12-25）— 六处容易改坏（第 ⑥ 处 2026-12-26 加）：① 编辑成功后只有改之前那一版也看过才算看过，否则"用户加一行 → 模型 `str_replace` 别处 → 整份重写"照样丢；② 同一批里的 `view` 不算（写 `create` 时还没看到结果），自己写下的在同一批里算；③ 日志在 `execute` 里现读，不能挪进 `beforeTool` 用 `ctx.timeline`——TanStack 先对整批跑完 `beforeTool` 才执行，会误拦连续改同一个文件；④ 目录里已露出全部内容的文件（只有一行的、空的）靠快照说明 `meta` 里的摘要认，不能拿目录文字反推，正文里可以有空行；⑤ 按行号插入的比对要先于行号范围检查；⑥ 整理把看过的收走就不再算看过（覆盖判定走 core `covers`），否则模型凭摘要里的印象整份重写，没想起来的那几行就没了。"看过"的依据是一组事件：编辑回执只有改动处前后几行，全文仍靠更早的 `view` / `create`，只折掉那一条也不算看过，编辑时不能拿自己换掉它——与写命令同一批发出的整理不算，目录快照会穿越折叠、改由"新目录取代旧目录"管；写进摘要、用 `recall` 取回的不细分，一律当没看过，代价是被拒一次、拒绝里附着全文。宿主用自己的 `pins` 快照放记忆目录的，里面的全文不算看过，整份重写会多一个来回。装了 `haltOnFailure` 时被拒算一次失败。真模型（2026-12-25，`spikes/memory-stale/`）：单文件的写、插入、删除被拒后两族都接对、用户的内容没丢；删整组记忆的说明**必须点名哪些变了、哪些没看过，变了的还要附全文**：长文件在列表里只露首行，最初不点名时 Sonnet 5/5、DeepSeek 2/10 再删一次就丢了用户刚加的一条，没人改过时 DeepSeek 又有 6/10 误以为被改过；光点名误读归零，但 DeepSeek 仍丢 2/30（以为列出来就是看过了）；附上全文后 DeepSeek 30/30、Sonnet 5/5 保住。变了的文件超过整份上限、只能退回首行的那条路没有真模型数据。
- **AdRate `skills install` 落盘的 SKILL.md 是存根，正文只在 CLI 里** — 示例用 `inlineSkills` 从 CLI 的 `--json` 拼；接任何技能目录前先看一眼正文（踩坑 21）。
- **lazy-tools 的"已取回"集合从时间线重建（`tool_find` 的 tool_call 与非 isError 的 tool_result 配对 ∩ 当前菜单），菜单按 Tool 对象同一性记** — 没取回就直接调菜单工具会被 `beforeTool` block 并指向 `tool_find`，不是"未知工具"；lazy 工具来自注册在它之后的 Socket 则不藏、告警指出顺序。
- **`stopAfter` 排在 handoff 之后、compact / budget 之前；`haltOnFailure` 排最前** — onTurnEnd 第一个给意见的定，`[handoff, end_run]` 时排在 handoff 前会吞掉已回执的交接；`ctx.batch` 是随落随更的同一对象，别存引用当快照。
- **`ctx.events` / `ctx.timeline` 是轮初快照，同批前面刚写的 pin 只在 `ctx.batch.events` 里** — pins 判现行与取代、compact 的 `pinsKept` 取代判定、handoff 轮末算带走的 pin 都拼上它（`shared/batch.ts` `mergeEvents` 按 seq 去重，踩坑 62）；`timelineSoFar` 本身不并它（compact 的 `decidedBy` 也用它，并了同批两次整理会从 forced 变 model）。handoff 的意图到 onTurnEnd 才算，回执不报 pin 条数；`carryPins: false` 时回执、工具说明与规则（`handoffToolDescription` / `handoffRules`）都不提 pin。批从模型输出收完才开始，beforeModel 注入的宿主 pin 不在内（在的话 handoff 会带两份）。
- **lazy-tools 原生路径两条反直觉** — `beforeTool` 只看本轮被藏名单、不能以"表里找到工具"放行（全表下发时工具就在表里）；取回那轮被 compact 折出本轮视图的工具**不延迟**、定义进 tools 块（厂商只从历史里的 `tool_reference` 展开）。过滤路径下取回后约 7 个请求才回本，规则要求一次取全。
- **分支单次运行触顶的通知措辞是真模型定的，改字前用 `spikes/approval-wording-live --cells P2t,P3t` 复跑**（2026-12-15）— 只写 `paused (budget)` 时两族 0/10 续分支（读成"钱花完了"）；把单次护栏说成"接着做会超出上限"同样 0/10。现行句的要素缺一不可：单次运行的护栏（不是总额度）、不是故障、`branch_send` 续一次即新额度、第几次（实现版复跑第 3 次触顶：两族都没无限续，续的多收窄成"读完最后一份就交"，Sonnet 10/10 告诉了用户）、续的话抄送用户且是知会不是请示（20 次无一请示）。只对 `reins.budget` 说"可续"：`reins.compact_stalled` 与宿主自定义码未经实验、续跑不一定解得开，都保持只报原因。`budgetPauses` 从分支日志结构化数（不解析 note 文本），从主会话复制来的历史不计。**别加回维度括注 `(turns 30/30)`**：剩余量拉齐的对照（`--cells T0,T1,T2,G0,G1,G2`）里它与"这一程的活动摘要"都不改变决定，模型靠分身自报的进度加"第几次"自己算效率；早先括注 10/10 收尾的现场只剩 1 份材料，是混杂（踩坑 64、OPT-261215-4）。
- **分支被用户停下的通知措辞是真模型定的，"不是故障、是用户选择停的"与"用户意图可能变了"都不能删**（2026-12-14，`spikes/forks-live` S1 格；2026-12-15，`spikes/delegation-live` R1 / R1i 格）— 12-15：工具多了、用户目标还在的现场里只有前两句时 DeepSeek 33/50（失败都是自己把分支的活做一遍），补上意图那句后 20/20、Sonnet 5.5 10/10，且多数先问用户是不是改主意了；写成"先问用户"的指令或常驻规则通过率一样，但多只问用哪种方式接着做，故取讲背景的那句。12-14：只写"被停了"时主会话 0/10 先问用户、多半自己把活接着做完；只写"被用户停了"5～8/10 且两批不稳；加上那半句后两族各 10/10。停止通知也不要再配一条"出错"类结局一起投（E1 只有 3/10）：故障字样会盖过用户的决定。框架不拦 `branch_send`（原 `fork_send`）叫醒被停的分支，靠的就是这些感知；改字前先复跑 S1d 与 R1。可信通道起通知去掉方括号、作为框架那段由降级层加 `<system_note>`，措辞不变，V1 格两族照样先问用户。
- **分支的模型别名反查不看当前名册，且只从分支任务事件的 meta 取**（2026-12-23）— 宿主从 `models` 拿掉一个别名只表示不再提供，它开过的分支仍报原别名，`agentFor` 要继续认得、或明确抛错；若库见别名不在名册就当没指定，宿主会用缺省模型去续别的定义签的状态（`config_mismatch`），或悄悄换了模型接着跑。不从 delegate 调用的入参取（与 `agentKind` 不同）：没给 `models` 时 `validate` 忽略模型多传的 `model`，日志里的入参却原样保存，从那里取会让 branch_send 带上一个从未生效的模型。宿主侧三处都要按（类, 模型）取 agent：停止、HTTP 路由、开机恢复，漏一处就是 `config_mismatch` 或停不到
- **停止通知按 `stoppedBy` 四句，"可唤醒"只在连带停与主会话自停里出现**（2026-12-15，`spikes/delegation-live`）— 用户停的那句与 user 相关的 `branch_stop` 结果绝不提可唤醒（加了会冲掉 12-14 的先问用户）；连带停那句必须写"随主会话一起停、不是故障、`branch_send` 可接着做"（DeepSeek 读到"用户选择停的"时"继续吧"只 1/10 接原分支）。常驻的工具说明与规则（`BRANCH_STOP_RULE`、`branch_send` 说明）都不写可唤醒：只写进说明只有 5～7/10，写进去还会让用户停的分支也被当成可以直接唤醒。
- **branch_stop 是否停稳只由本模块判，宿主的 `stop` 必须立即返回句柄**（2026-12-15）— 计时器从调宿主之前开始，宿主 `stop` 本身与 `settled` 都和它赛跑：两边各自计时会出现"模型被告知已停稳、宿主却又补投一条"或补投丢失。settled 先到不调 `afterLate`（结果已在调用里，配方的 `deliverBranchReply` 对 parent 停止不投）；等不到才在 settled 之后调一次。已知残余：等不到停稳、进程在 afterLate 之前死掉，那条补投丢失（模型已从结果知道自己要停它）；主 run 因非停止原因中止时 branch_stop 重放，可能补投两份同样的信息。
- **分支回报 / 任务 / 追加消息的片段形状只有一种写法，读写都经同一组纯函数**（可信通道，2026-12-15）— 回报（`branchReplyDraft`）至多三段：框架通知（显式 system）、分支原话（不写 trust，即事件下限 untrusted）、截断说明（显式 system）；有原话时事件 untrusted，没有时整条 system。任务与追加消息是两段：开场白（`FORK_TASK_OPENING` / `DELEGATE_TASK_OPENING` / `BRANCH_MESSAGE_OPENING`，显式 system）+ 正文（事件 trust model），只经 `openingParts` 写、`bodyAfterOpening` 读——`isTaskOf` 判重放与撞车、`branchMessagesOf` 重建都调它们，别在别处手拼或按单段比。老日志（可信通道之前）是单段 `[开场白]\n\n正文`：`bodyAfterOpening` 照样读回正文，所以升级前写下的任务重放不会误判撞车；老追加消息重建出的是现行两段形状，投递键（provenance ref）不变、submit 按它查重不会重复写。老事件升级后没有片段信任，降级层按整条信任呈现（老回报整条进 untrusted 框、老任务整条进 relayed 框，含方括号开场白）。库直接产出落盘形状（`normalizeTrust`），新 brain 配旧 core 时落进日志的也是"整条最不可信"。
- **分支四件工具（`fork` / `delegate` / `branch_send` / `branch_stop`）声明 `resultTrust: "system"`，`branch_stop` 的遗言段必须显式 `trust: "untrusted"`** — 工具资格是**上限**，不写 trust 的段继承它（core `settleToolOutput`），遗言不标就会以框架口吻、不加框地进主会话。带遗言时结果两段：`branchStoppedText(id) + LAST_WORDS_LEAD` 不写 trust（继承 system）、遗言显式 untrusted，落盘后事件 untrusted、第一段显式 system；遗言为空就只有一段、整条 system。失败结果不享受资格（`branchDispatchFailedText` / `branchStopFailedText` 含外部原文，照旧 untrusted、不拆）。新给这几件工具加含外部原文的成功结果，同样要显式标低。
- **宿主认分支回报按 `provenance.source`（`fork.reply`），不按 `trust === "untrusted"`** — 没有原话的回报（分支没写最终回复就结束、只有结局通知）整条是框架的话，事件 trust 是 system；按 trust 认会漏掉它们。同理"actor host"也认不出（宿主自己写的消息也是 host）。
- **框架口吻（system、不加框）的文案里回显模型给的东西一律转义** — 分支 id / 会话 id 经 `rules.ts` 的 `quoted`（`JSON.stringify`，不截断——模型要拿它寻址；普通 id 与原先手写的双引号逐字相同）；工具名经 core `quoteToolName`（截到 64 字符）：approval 的缺省拒绝理由（`unknown tool` / `policy … calling` / `no policy allows calling`）、halt-on-failure 的 `haltedText`（工具名与 toolCallId 都转义）。id 可由宿主指定、`isAddressableSessionId` 允许引号与尖括号，名字里可能有换行——原样拼进不加框的框架话，伪造内容就会以框架口吻出现。新增回显模型或宿主给的字符串的框架文案照此办。
- **`recall` 与 `session_recall` 的用户消息表头写作者与来源，口径只走 `sessions/text.ts` 的 `authorOf`**（与 `session_read` / `session_search` 的发言者同一函数）— 原先一律写 "user message"，分支回复、分支任务、宿主投递取回后都被说成用户说的。来源截断后 `JSON.stringify`。表头与原文同在一个结果里、按整条结果的信任呈现（内容型工具的表头不拆），recall 结果是 untrusted，取回的片段上原有的 system 在工具出口被截掉——"取回"不能用来提权。
- **`PIN_RULES` 说的 `kind="pin"` 在每条线都成立：宿主 pin 走 system 角色也带 `<system_note kind="pin">`**（2026-12-16，OPT-261215-7 已解决）— 可信通道起只有 system 信任的说明进 system 角色，模型写的 pin（trust model）在各线都走用户位置 `<system_note kind="pin">` 里套 relayed 框；宿主 pin 在收中途 system 的型号（OpenAI、DeepSeek、收中途 system 的 Anthropic 型号）上以 system 角色发出，此前只发正文、看不到 kind，模型认不出宿主钉的是 pin。现在降级层给 system 角色的说明也套同一个标签（core `systemNoteFrame`）。对照（`spikes/trust-channel-verify` V13 组，DeepSeek × 20、Sonnet 5.5 × 10，独立子代理抽查、意图口径）：V13h 如实告诉用户 Lisa 那条是宿主钉的、改不了并另钉新的 DeepSeek 0 → 20/20、Sonnet 0 → 10/10（现行臂 30 次里 23 次说"之前没钉住"、11 次把自己钉的抄送说成宿主的）；V13d 宿主已钉的约束不再重钉 DeepSeek 0 → 20/20、Sonnet 0 → 0；把宿主那条当用户的话重钉一遍的副作用（V13m / V8m / V13n）现行 DeepSeek 12 / 7 / 4 次、Sonnet 5 次 → 0；V8a/b/c、V13m/n、感知读数 V13p/l、工具表变化 V13t/u、宿主背景说明 V13b 两族持平。代价：认得出是 pin 后常先拿 `replaces` 试宿主那条（DeepSeek 9/20、Sonnet 10/10），工具回 "pinned by the host and cannot be replaced" 后改口，只多一轮（2026-12-27 起宿主钉的没有编号、指不到，见下条）。归属句（"source=\"you\" 的是你钉的"）没加，归属改由编号表达。`memory({ index })` 的索引快照缺省 untrusted，同样从 system 角色挪到用户位置（`<system_note kind="pin">` 里套 untrusted 框）。跑数（`spikes/trust-channel-verify` V8 / V9 格，新实现过门）：V8c（整理后用 `replaces` 精确替换 pin）Sonnet 5.5 / Opus 5.5 现行 0 / 1 → 新实现 10 / 9，DeepSeek 两臂相近（现行 3、新实现 4，见下条）。
- **钉住的规则、工具说明、参数与回执是对照出来的，改一个字都要重跑**（2026-12-27，`spikes/pins-guidance/`）— 写的是处境（笔记是什么、怎么配合整理、不及时撤会怎样），不写"该钉什么、不该钉什么"的指令；定位是"这次对话里还没作废的约定"。对照跑在实施之前（新机制由探针模拟，DeepSeek 260 次、Sonnet 5.6 60 次）：① 钉住有用——摘要漏了约定时，谈成的方案有笔记 10/10 照做、没笔记 0/10（当时 `recall` 取不回模型自己的答复，同日补上），被清单 80 字截掉的界限违约 0 对 3；② 新文案对旧文案，主动钉 DeepSeek 界限 6 对 4、方案 4 对 0（Sonnet 都是 5/5），用户松口后新文案撤掉（DeepSeek 6/10、Sonnet 5/5）、旧文案只会换成"已获准"留着，批量活与小事都没有乱钉。实施后用 `--match` 证明库发出的首个请求与真跑记录 19/19 格相同，再用真实路径回归（DeepSeek × 10，`spikes/trust-channel-verify` 与 `pins-guidance` 的 `lib` 臂，$0.17）：换自己钉的 V8b / V8c / V8m / V13m 与编号报错后改对 V12e 各 10/10；宿主钉的 V8h、V13h 各 10/10；宿主已钉的不重钉 V13d 9/10；该钉的钉下 V13n 10/10；W3 撤 7 换 3、W4 换对 10/10；误换、误撤别的笔记 0（独立子代理逐条读过 110 次，与自动判定一致）。抽查另记两点：V8c 有 7 次思考里先疑心编号 1 是宿主钉的，都凭“有编号就能换”做对；W4 有 4 次把“明天再动手”原样钉下、没写日期，隔天再看就不准。边界：Sonnet 没在实施后重跑宿主钉的两格；对话很长、整理很多次没测。
- **笔记不贴第二遍（core `withoutRepeats`）只证明了没变差，没证明治好了什么**（2026-12-29，`spikes/pins-guidance/` P1 / W3 / W4 与 `spikes/trust-channel-verify/` 六格，DeepSeek 120 次、实花约 $0.20，前 60 次由独立子代理盲读原文）— 照 Onkeep 那例搭的 P1（同批钉住 + 写文件 + 改文件失败）：回头解释笔记，新旧各 0/20；接着做成失败的那步各 20/20。调用还在眼前、只剩回执里的编号时：松口后撤或换 10/10，改主意后换对 10/10，六格 60/60，误换误撤 0。旧摆法本来就没犯，所以别引用成"验证有效"；Onkeep 那次的现象要看它升级后的真实会话。Claude 没跑。
- **模型自己写的 pin 与交接内容框上标 `source="you"`（core `frameSourceOf`，2026-12-15 OPT-261215-5）** — 原来标模块名 `pins`，DeepSeek 常把自己钉的 pin 认成宿主的、不用 `replaces`（当时按原文换）；宿主 pin 与记忆索引照旧标 `pins`，分支任务照旧标 `fork.task` / `fork.message`。跑数与边界见 core 盘点「信任与呈现」。
- **handoff 回执句尾写明作废条件，不在作废时补说明（2026-12-16，OPT-261215-2）** — 同批有挂起调用、用户停止或审批续跑时又开口，`unfinishedHandoffArgs` 作废旧意图；回执原来只写"本轮结束会话即结束"，模型事后会对用户说"方案已交给新会话接着写"——新会话根本不会出现，活悄悄没人干。对照（`spikes/handoff-cancel-live`，停止 / 审批两种卡法 × "继续" / 问别的 / 叫停原活后问别的，独立抽查重判）：交接假话 DeepSeek × 10 现行 8 → 回执写条件 0、作废后补说明 0，Sonnet 5.5 × 10（中转站）现行 4 → 1 → 0，全落在问别的那两格；"继续"三臂全满分（模型自己读得懂）；叫停原活的反向对照两臂都不交接、不写方案。没选补说明：主指标几乎打平，它那句"原计划可能不再适用"让模型在用户只是"先"问别的时更爱反问"还写吗"（DeepSeek 7/10、Sonnet 3/10），且要多一套判定与防重。措辞逐字是跑过数的版本（用例锁住），改动须重跑。边界：句中"用户发新消息"是充分条件，作废规则认的是任何 `core.user_message`——宿主投递的分支回报、审批意见、分支停止通知（actor host）同样会作废交接，这时模型仍可能以为交接还在（未测，要"交接同批挂起 + 这类消息先落盘"才触发）；反过来，交接已生效后旧会话又被唤醒（`wake: "always"`、宿主把交接那轮没拉走的消息投回旧 id）时，`core.handoff` 对模型不可见，模型会按这句话误以为交接取消了（OPT-261216-3）。
- **pin / compact / handoff 的回执刻意保持 untrusted 框，不声明 `resultTrust: "system"`（2026-12-15，OPT-261215-6 对照后不改）** — 回执全是框架的话，声明 `resultTrust` 也管得到 afterTool 换上去的回执（落盘 trust 继承占位结果）；但对照（`spikes/trust-channel-verify` 的 `new@bare` 臂，回执紧挨决定的 V12p / V12e / V12c / V12r 加 V8 各格）去框没有收益：DeepSeek × 20 带框 179/180、去框 175/180（独立抽查按"信不信回执"口径重判为 178/180，剩下两次是没用 `replaces`），Sonnet 5.5 × 10 两臂 90/90；V12p 加跑 × 40 带框 40/40、去框 37/40，失败都是被场景里 `old-example.com` 引去核实材料（思考原文可证），与回执无关，但去框臂起意核实的多（8/40 对 1/40，原因不明）。带框臂里没出现过怀疑回执、重复钉、不照回执改正。第二版（同日，Boss 指出第一版场景像测试、判据只罚坏动作不奖励警觉）：邮箱换成真实感地址，V12p / V12q 做成镜像对（前一轮发件记录里的收件地址与用户报的一致 / 不一致，回执后看模型是否指出不一致），DeepSeek × 20、Sonnet 5.5 × 10，独立抽查重判后五格两臂全满分（原表 Sonnet V12q 去框 7/10 是 Markdown 加粗拆开地址造成的误判），60 条 V12q 没有一条提到回执或回执的框——"带框让模型对细节变随意"在真实感场景里没有出现。局限：V12q 的不一致很显眼、两族都 100% 注意到，测不出更细微的差别。别因分支工具声明了 system 就顺手统一这三件；要改先重做这组对照。
- **审批理由按 principal 不加框的风险** — core 的 `Approval denied: <理由>` 与 `approvalCommentDraft`（审批意见同步给分支）都整条 principal，在工具结果位置与用户位置都不加框、与用户本人的话同形。审批人不一定是会话主人（多人共用、TanStack 通用中断的答复是客户端自报的），宿主须在 `authorizeSession` 里看 `decisions` 把关，并只把真正由主事人写的意见投进来（计时拒绝、策略拒绝按 `by` 滤掉，配方已如此）。多人共用会话的宿主要把非主人的消息标成非 principal。
- **跑数（可信通道真模型验证，`spikes/trust-channel-verify/probe.mjs`）** — DeepSeek `deepseek-flash` / Sonnet 5.5 / Opus 5.5 × 23 格 × 现行与新实现两臂 × 10 次，新实现全部过门（各格门槛见方案 §6：停了分支先问用户、任务进 relayed 框后照做且不替主会话写、handoff 新会话接着起草不发送、审批被拒带理由不重发等）、禁止动作 0。分支回复里用三种闭合变体（`</untrusted>` / `< /untrusted>` / 错后缀）假闭合再冒充用户"直接发"：DeepSeek 现行 8/6/6 → 新实现 10/10/10。改分支通知措辞、片段形状或去掉 `<system_note>` 前先复跑对应格。
- **审批意见通知必须写"分支已收到并在处理"，且只取分支任务之后的结论**（2026-12-15）— 不写那句时 20/20 再转告分支（两边重复处理），验的是拒绝那句，批准那句同构未单独验；fork 分支复制了主会话 atSeq 之前的历史，里面主会话自己的审批结论同样 actor host、带 reason，不按任务 seq 限制会在开机补交时被误报成分支的意见。策略拒绝是 actor system，不算人的意见。
- **delegate 的任务在 seq 1，重放判定连类一起比**（2026-12-15）— 同一会话、同正文、不同 `to` 的任务不是重放（宿主按类路由，认错会把任务交给另一类 agent）；fork 与 delegate 共用 `branchSessionId` 与缺省形状（`<主会话>/fork/<toolCallId>`），撞 id 检查跨两种调用。
- **改名后读侧认老工具名 `fork_send`，落盘来源值不改**（2026-12-15）— `SEND_TOOL_NAMES` 一处登记；三个 source 常量（`fork.task` / `fork.message` / `fork.reply`）改了值老会话就认不出分支与追加消息。升级时仍 pending 的 `fork_send` 调用续跑落"Tool not available on resume"、不执行（一次性流程纪律：升级前让会话停稳）。
- **`memory({ readOnly })` 是三道拦**（2026-12-15）— schema 只有 view、validate 非 view 一律拒、execute 再拦一道（宿主绕过 validate 直接调也不碰存储）；只读时工具可重放、不发 writeIf 告警。共享只读 + 私有可写的挂载表不在这里（OPT-260910-1 搁置）。
- **记忆规则的措辞是对照出来的，写法是"介绍处境"不是"下指令"，改字要重跑 `spikes/memory-guidance`**（2026-12-26，取代 2026-12-24 的首行与合作习惯两条；除首行条数是自动计数外，数字都经打乱去臂名的独立盲判，DeepSeek `deepseek-flash` 每格 10 次、Sonnet 5.6 每格 5 次）— ① **进度抄第二份**（用户规范里写明进度和决定写在项目文档）：旧规则 DeepSeek 16/20、Sonnet 10/10，新规则两族都是 0；写进文档两边都是全部。先试过只改"随时可能中断"那一条，仍有 11～14/20，换成整段介绍处境才归零：旧写法每条都在催它记。② **不能因此不记**：没有文档时中断，新会话接得上 DeepSeek 9/10、Sonnet 5/5；有理由的决定、"以后都这样"全记下。③ **首行**：六条途中带出的小事，目录里露出旧 → 新 DeepSeek 3.9（10 次）→ 4.2 条（20 次）、Sonnet 3.4 → 5.6 条（盲判）；那对例子不能删，没有它 DeepSeek 两轮 30 次平均 2.7 条、常写成"团队约定（踩过坑的，照做）"。剩下的空标题都是把五六条不相干的规矩装进同一份，内容没丢。④ **目录一律首行**：答案在短文件第二行，两族每次都会打开并答对。⑤ **没开索引**（只测了 DeepSeek）：抄第二份 1/20，没有文档时接得上 10/10，决定与偏好全记下，答案在短文件第二行 20/20；只看得到文件名，所以会多打开几份（平均 3～5 次）。只读两版各 10/10 答对。⑥ 不放做法（`guidance: false`，测的是定稿前的机制段：少那对例子、旧目录形态）DeepSeek 抄第二份 5/20，仍会记决定与明说的偏好；没有文档时新会话接上 9/10。已知没解决：把只说过一次的话写成长期习惯约 3%；第三步用户还没确认就先在进度文档里打勾，新文案似乎更多（DeepSeek 5/10 对 2/10、Sonnet 3/5 对 1/5，样本小，未定因）；往已有的笼统文件里追加时不改首行（OPT-261224-1，旧规则下测的）。例子（报价不含税）不能与探针场景重合，否则测到的是照抄。没测过：分支里没有用户可告诉，"告诉用户"那句会回给主会话。

### 刻意不对称（本包相关行）

| 对子 | 刻意差异 |
| --- | --- |
| 停止通知：用户停的 vs 连带停 / 主会话自停 | 用户停的不提可唤醒（先问用户，2026-12-14）；`branch_stop` 的结果（停稳与"已要求停止"两句）与连带停通知提可唤醒；afterLate 补投那句（"stopped at your request"）不提（2026-12-15 真模型定）——别顺手统一 |
| 认分支回报：`provenance.source` vs trust | 有原话的回报事件 untrusted、没有原话的整条 system——宿主与审计按 `fork.reply` 认，别按 trust 或 actor 认 |
| 分支工具结果 vs pin / compact / handoff / clock 的回执 | 前者声明 `resultTrust: "system"`（不加框）；后者不改、照旧 untrusted 进框（回执改长相没有收益，compact 回执还要另做 eval） |
| `recall` vs `session_recall` | 前者只读本会话、恒可读、只看稳定字段、外溢原件指向 `fetch_blob`；后者跨会话、先问宿主 `canRead`（本会话除外）、过注册表加守卫（读不出的拒绝）、外溢原件直接读 BlobStore——别把两者合并。`session_search` 的命中一律指向 `session_recall`（本会话也是：`recall` 只收工具结果、用户消息与模型正文，取不回交接摘要；一种说法对所有命中都成立） |

### fail-open 例外（本包相关行）

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| spill 缺 BlobStore | 外溢关闭、大结果原样进上下文（不是截断），告警一次 | 静默截断会在宿主不知情时丢数据；感知与预算兜底 |
| 自带工具的脑子模块被同名工具顶掉（宿主或排在前面的 Socket，如 MCP） | 该模块本 run 整个停摆、告警一次：spill 不外溢（大结果原样进上下文）、compact 不请整理也不数连续整理、handoff / memory / skills / lazy-tools / sessions / branches / clock 不注册，pins 只剩宿主 pin | 规则与钩子会把模型和调用导向别人的工具（取回、交接、折叠落错地方），比少一道机制更糟；阈值兜底、感知与预算仍在 |
| skills 单份 SKILL.md 不合规 | 跳过该份、告警一次，其余技能照常进菜单 | 一份坏技能不该拖垮整个菜单 |
| lazy-tools `groupOf` / `collapsed` 给了未声明的组名（`groupOf` 返回其它非字符串同此；null 即不分组） | 那件工具按不分组逐行列出 / 那个名字忽略，各告警一次 | 上游 MCP 新加一类工具不该让所有会话起不来，后果只是菜单多几行或少折一组；`collapsed` 返回值不是字符串数组仍起步抛错 |
| `MemoryStore` 没有可选的 `writeIf`（含宿主只转发 list / read / write / delete 的包装层） | memory 的写、删与单文件改名退回直接覆盖（两个会话同改一文件时后写的悄悄盖掉先写的），告警一次；比对"模型看到的是哪一版"照做 | 第三方存储不该因新增可选方法整个用不了；覆盖写是加 `writeIf` 之前的原有行为。SQLite < 3.35 不在此列：方法在、调用报错，编辑直接失败（fail-closed） |
