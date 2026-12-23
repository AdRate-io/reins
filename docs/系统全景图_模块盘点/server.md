# 模块盘点：`@reinsjs/server`

> 依据 `packages/server/src/` 的实际代码（2026-09-14，D4 跨进程 run 登记落地后；2026-12-07 按 handler 进程内投递方案同步名额、信箱与 `submit`；2026-12-15 可信通道实施后补信任边界）。与 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §12、根 `README.md` 的 Security notes 相互核对，冲突以代码为准。

## 1 架构概览

`@reinsjs/server` 只做一件事：把 `@reinsjs/core` 的 `runLoop` 装进一个 Web 标准 handler —— `(Request, ctx?) => Promise<Response>`。主入口不碰任何 `node:*`，Node / Bun / Workers / Deno 用同一份代码；运行时依赖只有 `@reinsjs/core`。

它不做路由、不做 CORS、不做鉴权实现，只留两个鉴权钩子（`principal` 解析"谁在问"，`authorizeSession` 决定"他能碰哪条会话"）。传输格式也不绑死：SSE 帧由可替换的编码器工厂产出，缺省原样推时间线事件，AG-UI 编码器在 `@reinsjs/ui-agui`。

只读用途另有 `createReadHandler(options)`（OPT-261124-3，2026-12-08）：只收存储与读侧选项（`ReadHandlerOptions`），不要模型与降级层，GET 与完整 handler 共用同一个模块级补发器 `createStreamer`，其余方法一律 405。

`createAgentHandler` 返回的 handler 另带两个进程内方法（`AgentHandlerWithSubmit`）：`submit`（2026-12-07）让宿主自己的草稿（壳字段原样）进会话，`stop`（2026-12-15）按来源 `by` 停一个会话；网络上都碰不到。HTTP POST、停止收尾、submit 三处共用同一套**名额**驱动：名额是 `RunRegistry` 里一个会话的登记项（`ActiveRun`，占着即持有租约），由名额事件流 `slotEvents` 驱动——可以先后跑零到多段 core run（`runLoop` 的一次调用），也可以在 run 之外落盘；每个名额一个信箱（HTTP 投递与 submit 共用）、一个观测器（`onEvent` 按段等链）。

```
Request ──▶ options.principal(request)?            抛 Response → 原样返回
              │
   ┌──────────┴───────────────────────────────────────────────────┐
   │ GET  ?sessionId=&lastSeq=            │ POST  {sessionId?,input?,lastSeq?,resume?,decisions?}
   │  1 sessionId 非空 + SESSION_ID_RE    │  1 读 body（> maxBodyBytes → 413）+ parseBody → 400
   │      → 400                           │  2 sessionId = body.sessionId ?? newSessionId()
   │  2 authorizeSession(GET,isNew=false) │  3 authorizeSession(POST,isNew=?)       → 404
   │      → 404 / 抛 Response             │  4 预校验（仅当 resume / decisions / input 为草稿）：
   │  3 lastSeqOf：Last-Event-ID 头       │      readTimeline → validateResume(configHash)
   │      优先于 ?lastSeq  → 400          │      → decisions 只收等审批的 → checkInput 白名单
   │  4 runs.get(sessionId)：命中就挂上    │                                          → 409 / 400
   │      本进程正在跑的那个 run          │  5 await runs.create(sessionId)         → 409
   │                                      │  6 openSlot 开箱 → waitUntil(run.done)（抛错只 warn）
   └──────────┬───────────────────────────┴──────────────┬───────────┘
              │                 其它方法 → 405            │
              ▼                                          ▼
                          openStream(plan)  —— 立刻返回 200，其余在 ReadableStream 里异步进行
              ┌──────────────────────────────────────────────────────────┐
              │ ① 有 run 就先 subscribe（补发期间的事件先攒进队列）        │
              │ ② fromSeq = min(请求的 fromSeq, 日志末尾 seq + 1)（钳位）  │
              │ ③ start 帧                                               │
              │ ④ readEvents 逐条补发（replay=true），记 maxSeq 与最后    │
              │    一条 run 标记（实时转发途中同样记）                    │
              │ ⑤ 无名额 → resumableTailState（最后一条 run 标记）        │
              │    → end 帧（可带 state）→ close                          │
              │ ⑥ 有名额 → begin() 驱动 slotEvents → drain 已攒信号（按 seq│
              │    去重、丢弃 delta）→ 实时 event / delta                 │
              │ ⑦ result 或 error 帧 → close；end 信号（名额一段 core run │
              │    都没跑）→ 同 ⑤ 给 end 帧 → close                       │
              └──────────────────────────────────────────────────────────┘
                                     │
                          SSE 200 + X-Reins-Session: <sessionId>
```

## 2 文件清单

| 路径 | 职责 |
| --- | --- |
| `packages/server/package.json` | 包元数据：两个 exports（`.` 与 `./node`）、运行时只依赖 `@reinsjs/core`、devDep 里 miniflare pin 在 `4.20260730.0` |
| `packages/server/tsconfig.json` | 加了 `types: ["node"]`（供 tsup 为 `./node` 子路径出声明），引用 `../core` |
| `packages/server/tsup.config.ts` | 两个入口打 ESM + `.d.ts`；打声明时清空 `paths`，否则 core 的类型会被内联而不是保留 import |
| `packages/server/src/index.ts` | 公开面：`createAgentHandler` / `createReadHandler` / `DEFAULT_HEARTBEAT_MS` / `DEFAULT_MAX_BODY_BYTES` / `IN_PROCESS_REQUEST_URL` / `SESSION_HEADER`、runs 五件套（`ActiveRun` / `Channel` / `InMemoryRunRegistry` / `RunConflictError` / `RunRegistry` 类型）+ `leasedRunRegistry`、`MAILBOX_LIMIT` / `USER_DELIVERY_SOURCE`、sse 四件套、`export type * from "./types.js"` |
| `packages/server/src/types.ts` | 全部公开类型：`AgentDefinition`（= `LoopConfig` 去掉八个按 run 填的字段，含 `pullInput`——handler 名额里的 run 都从名额的信箱拉；`createAgentHandler` 入口 `withoutPerRunFields` 运行时再剥一次，挡变量传参与 JS 宿主）、`AgentRequestBody`、`StreamItem`（end 也可能是 live 流的收尾）/ `SseFrame` / `StreamEncoder(Factory)`、`HandlerContext`、`SessionAuthzInput`、`SlotOrigin`（`"http" \| "submit"`）、`EventObserverInput`（含必填 `origin`）、进程内投递的 `WakePolicy` / `SubmitInput` / `SubmitOutcome`（queued / started / recorded / busy）、进程内停止的 `StopInput` / `StopOutcome`（stopping / idle 带 `settled`、busy 带原因）/ `StopObserverInput`、`AgentHandlerWithSubmit`（handler + `submit` + `stop`）、`HandlerOptions`（含 `midRunInput`、`maxBodyBytes`、`onStop`）、`AgentRequestBody.deliveryId`、`QueuedResponse`、`ReadHandlerOptions`（= `AgentDefinition` 的 `log` / `registry` + `HandlerOptions` 的 `encode` / `heartbeatMs` / `principal` / `authorizeSession` / `runs`） |
| `packages/server/src/handler.ts` | 主体：`createAgentHandler`（返回 handler 与 `submit` / `stop` 合一的 `AgentHandlerWithSubmit`；停止主体是 `stopSession`，HTTP `handleStop` 与进程内 `stop` 共用，`onStop` 经 `notifyStop`）、`routeBySession`（按 sessionId 在多个 handler 间选：GET 看 URL，POST 经 `readBodyBytes` 按上限读原始字节、解码只为取 sessionId，用原字节重建请求（去掉旧 `content-length` / `transfer-encoding`）交下去，超限 413；只交过 `isValidSessionId` 的 id，其余给 undefined；路由在鉴权之前，上限必须在这里守住）、`createReadHandler`（只读 handler：构造期校验 `log`，GET 走补发器，其余 405 `allow: GET`）、`resolvePrincipal`（两个 handler 共用：钩子抛的 Response 原样返回）以及 `DEFAULT_MAX_BODY_BYTES` / `resolveMaxBodyBytes`（构造期校验正整数或 Infinity）/ `readBodyBytes`（按字节上限读请求体原始字节，H7）+ `readBodyText`（再按 UTF-8 解码）、`IN_PROCESS_REQUEST_URL`（submit 缺省占位请求的 URL）、`isValidSessionId`（正则导入自 core `SESSION_ID_RE`，2026-12-07；请求与 submit 共用）、`rebuildDecisions`（审批结论白名单重建）、`parseBody`、`userMessageDraft`、`checkInput`、`deliver`（进行中投递，整段同步，显式判信箱 `acceptsHttp`）、`lastSeqOf`；模块级 `createStreamer(deps)`（补发器，2026-12-08 从 `createAgentHandler` 闭包抽出、两个 handler 共用，依赖经 `StreamerDeps` 传入）内含 `resumableTailState`（end 帧的续跑状态：本流截至 lastSeq 的最后一条 run 标记，见核心流程）、`openStream`、`denyBySessionAuthz`、`handleGet`；闭包内 `handlePost`、`handleStop`；图片引用（2026-11-24）：`rebuildContentParts` 收引用形态（形状调 core `isImageRef`），内联与引用的图片 mime 都调 core `isSupportedImageMime`（BUG-261125-1），`imageRefProblem(sessionId, parts)` 直接收内容片段、没有引用不读日志，调 core `checkImageRefs`（`metaOnly: true`，存储有 `stat` 时只读元信息），只把 BlobStore 的错包成 storage、读日志的错原样上抛；HTTP 经 `rejectImageRefs` 在 `deliver` 与 `runs.create` 之前调它（不合规 400、存储故障 503；投递分支已校验过的落回普通路径不再校验第二遍），submit 只在草稿里有图片引用时调（problem 抛 RangeError、storage 回 busy）。名额驱动（2026-12-07，模块级）：`signalOf`（名额 signal 三态 live / stopped / aborted）、`Slot`（名额状态：信箱、观测器、`httpOnFirstRun`、`firstDone` / `stopSettled` / `flushedUnderStop`、`onFirstDecision`）、`fireFirst`、`onReturn`（生成器 return 那一刻同步回调，`firstDone` 靠它在观测链之前置位）、`mailboxes` WeakMap + `mailboxFor`（按需建信箱、`onFinish` 关箱；`deliver` 与 `handleStop` 只 get 不新建）；闭包内：`callWaitUntil`（宿主 `waitUntil` 同步抛只 warn）、`createObserver`（每名额一个 `SlotObserver`，按段等钩子链，告警每名额一次）、`coreRun`（名额里的一次 `runLoop`，一律装 `pullInput`：拉取前 `settleDelivered` 查重、`dropInvalidSubmit` 复查、回信箱快照）、`segment`（观测包认领）、`dropInvalidSubmit`、`openSlot`（`runs.create` 之后同步开箱：`mailboxFor` → `own` → 建 slot → 复查别人已入箱的 submit 草稿）、`slotEvents`（名额事件流）、`flushSegment`（run 之外落盘）、`submit` / `startSlot`（进程内投递） |
| `packages/server/src/mailbox.ts` | 名额的内存信箱，HTTP 进行中投递与 submit 共用（2026-12-07 起每个名额一个，按需建）：`claimKeyOf`（认领键：拉取白名单类型且 provenance `source`、`ref` 非空，`source + "\u0000" + ref`）/ `deliveredKeysOf`（时间线里已有的键 → 最大 seq，查重与"未回应"判定用）、`Mailbox`（按到达顺序的两种来源未写入草稿，键是认领键；`own` 登记占名额方的 origin 与注册表、只许一次；HTTP 部分 `configureHttp`（`acceptsHttp` / `starterId` / 起步 deliveryId 记为见过）、`offer`（同名额内 deliveryId 幂等、HTTP 投递满 `MAILBOX_LIMIT` 回 full，本身不判 `acceptsHttp`）；submit 部分 `acceptingSubmit` / `stopAcceptingSubmit`（最后一次判定同步封口）/ `hadSubmitWork`、`offerSubmit`（同键不重复放、推一个叫醒请求、返回 written：全部键写入 true、任一失败 false，只叫醒的按被判定取走时的 ok 落定，关箱时没落定 false）、`hasSubmitWork` / `settleDelivered` / `pendingSubmit` / `takeWakeRequests` / `settleFailed`；`snapshot` 不删 / `claim` / `close`（清空、等待者落 false、resolve `gone`））、`claiming<R>` 认领包装（yield 出带认领键的事件即认领，在转交下游之前）、`USER_DELIVERY_SOURCE`（submit 禁用）、`MAILBOX_LIMIT = 16`（只数 HTTP 投递） |
| `packages/server/src/mid-run-input.test.ts`、`src/mid-run-input.recipe.test.ts` | 进行中投递验证矩阵（缺省 409 回归、202 与送达位置、服务端生成 id、片段 / 草稿重建、幂等、一批写入与认领、补发期间到达、开箱前空隙 409、run 结束后起新 run、最后一次拉取后到达、审批 / maxTurns / handoff 不写、停止 / 拉取期间停止 / abort 断开 / 收尾 run（信箱不收 HTTP）/ 别的发起人 / 别的实例 409、共用 runs（InMemory 与租约登记表）跨 handler 202、起方（`acceptsHttp` 为 false）或收方未开 409、收方鉴权拒绝 404、authorizeSession、429、seq_conflict 后 GET 核对、onEvent 恰一次）；README 客户端配方逐字一致 |
| `packages/server/src/mailbox.test.ts` | 信箱单测（纯内存，不起 run）：HTTP 部分与改造前等价（幂等、16 条上限只数 HTTP）、`own` 只许一次、`offerSubmit` 的落定语义（同键不重复放、全部写入才 true、任一失败 false、关箱 false）、只叫醒按判定取走时的 ok 落定、`snapshot` / `settleDelivered` / `claim` / `settleFailed` / `close` / `configureHttp`、`claimKeyOf` / `deliveredKeysOf`、`claiming` |
| `packages/server/src/submit.test.ts`、`src/submit.recipe.test.ts` | 进程内投递验证矩阵（假模型 + 闸门）：九条校验各一条不写、不碰登记表（JSON 往返、`checkPulledDrafts` label submit、身份、保留来源、图片引用与存储故障 busy）；空闲会话按状态 × 策略的 started / recorded（含只带 ext.*、刚复制的分支只叫醒、一段没跑时 GET 收到 end、等审批落盘后 end 仍带 state）；幂等（同一身份交多次只写一条、已回应的再交不叫醒、已写入的 always 再交不推翻停止、落盘失败 busy）；在跑（queued、最后一次拉取后到达续一段且发起流只一个 result 帧、暂停时落盘、never 落盘、只剩 HTTP 投递不写、续跑段抛错 error 帧 + written false）；断线（`onDisconnect: "abort"` 只在第一段内中止）、中止中的名额照收 queued、停止收尾名额、注册表不一致同步拒或开箱时剔除；停止总是赢（判定期间停止先落盘再补收尾段、已停稳不记、交接不盖、落盘钩子期间停止、刚占下即停止、读日志失败不死循环、`handleStop` 撞 submit 占的名额 stopping 而撞 HTTP 的原答复、空闲中断会话停止也记、已封口名额等让出后重判）；并发与钩子不互等（两个 submit 一次判定、封口后等让出占新名额、钩子里 await submit 同会话 / 交叉会话 / 全局串行）；`waitUntil` 抛错三条路径、登记表冲突 busy、按请求新建 handler 共用 runs、会话主人经 HTTP 投递进 submit 起的 run。README 配方 `deliver-report`（后台任务结果投进会话）逐字一致 |
| `packages/server/src/route.test.ts` | `routeBySession`：GET / POST 按 sessionId 选、正文原样交下去、ctx 透传、读不出与新会话给 undefined、超限与撒谎的 Content-Length 都 413 且不交下去、非法 UTF-8 原字节转交且与直连 handler 同状态码、不合规 id（空串 / 非 ASCII / 非字符串）给 undefined 而 `__proto__` 透传、构造期校验 |
| `packages/server/src/stop.test.ts` | 进程内停止与停止观测（2026-12-15）：`handler.stop` 各路 status（本进程名额 / submit 名额 / 已停稳 idle / 有 pending 起收尾名额 / 从没跑过只有任务 / 名额判定期间停止补记段沿用 by / 租约 busy / 本进程冲突重试仍冲突 busy / 撞上刚登记的名额重试后停掉 / 读日志失败 busy 且 HTTP 照旧上抛）与 `stoppedBy`、`settled` 时机、校验；HTTP 停止恒为 user；`onStop` 在 HTTP 与进程内、在跑与空闲、busy 各调一次，抛错只 warn、promise 交 waitUntil |
| `packages/server/src/wake.ts` | 名额判定纯函数（不进 `index.ts`）：`WakeRequest`（策略、是否只叫醒、本次草稿里模型看得见的键）、`SlotSignal` / `SlotAction`（run / flush / stop / fail / done）、`wakeAllowed(policy, status)`（叫醒策略表：idle / interrupted / done / error 除 never 都起；handoff 与 `awaiting` 为空数组的 paused 只 always 起；等外部答复、running / unknown 一律不起；升级前写下的在等子代理的老暂停 awaiting 非空，同样不起，用户发新消息或 `stop` 收尾）、`stopNeeded(timeline, flushedUnderStop)`（停止要不要补记 run_paused(stopped)，`stopSession` 空闲路径共用；2026-12-15 起会话没有任何 run 标记却 `needsTurn` 也补记——子代理分支首跑前被停不丢，已有结局的会话不受影响）、`decideWake`（一次判定：aborted 有草稿判 fail；stopped 先 flush 再看要不要 stop；live 按"有效 + 生效策略"判 run，否则有草稿 flush、没有 done） |
| `packages/server/src/wake.test.ts` | `wakeAllowed` 策略表、`stopNeeded` 各格、`decideWake` 的 aborted / stopped / live 与 always 的生效策略逐格锁住；时间线手搭，不起 run |
| `packages/server/src/image-refs.test.ts`、`src/serve-image.recipe.test.ts` | 图片引用：白名单与 core 同口径（坏形状两边都拒）、合规时日志存引用而模型看到内联、四种不合规同一句 400、进行中投递 400 不入箱、存储故障 503、预校验只读元信息（有 stat 时 stat N 次 + 循环 get N 次，无 stat 时 get 2N 次；投递分支落回普通路径不重复预校验）、get / stat 返回 null 仍是 400 统一那句、stat 与 get 不一致时循环按 get 拒绝；README 下发路由配方（`blobUsableBy`，fork 会话可取父会话已引用的图） |
| `packages/server/src/sse.ts` | `encodeSseFrame`（WHATWG SSE 帧格式，data 一律 `JSON.stringify` 故只需一行）、`SSE_HEARTBEAT`（`": ping"` 注释行）、`SSE_HEADERS`（含 `x-accel-buffering: no` 让 nginx 不缓冲）、`rawEncoder` |
| `packages/server/src/runs.ts` | 名额登记：`RunSignal`（event / delta / result / end / error；`end` 是名额一段 core run 都没跑就结束）、`Channel<T>`（单生产者多消费者、可 `drain()`）、`ActiveRun`（`subscribe` / `broadcast` / `drive`（生成器返回 RunResult 给 result、返回 undefined 给 end、抛错给 error）/ `abandon` / `onFinish` 收尾钩子 / `done` 等钩子落定、覆盖名额全部段）、`RunRegistry` **接口**（`get` 只认本进程、`create` 异步）、`InMemoryRunRegistry`（缺省，一张 Map，结束时只删自己）、`RunConflictError`（code `run_in_progress`，`heldBy: "process" \| "lease"`） |
| `packages/server/src/leased-runs.ts` | D4 `leasedRunRegistry(lease, { ttlMs, owner, warn })`：在 `InMemoryRunRegistry` 外套一层 core `RunLease`——create 先本进程再 acquire、每 ttl/3 心跳 renew、renew 为 false 告警 + abort、renew 抛错只告警、结束 release 失败只告警；同会话的「acquire + 登记」与 release 走本进程一条串行车道，排到 release 时本进程已登记新 run 就跳过 DELETE；车道里每次存储调用限时 ttl（acquire 超时抛错、release 超时告警放行） |
| `packages/server/src/node.ts` | `./node` 子路径：`nodeListener(handler, ctx?)` 把 `IncomingMessage/ServerResponse` 翻成 `Request`/写回响应流；请求体以带背压的 ReadableStream 交给 handler、不在适配器里读完（2026-11-30 H7 独立审查：先读完等于 `maxBodyBytes` 对它失效），handler 取消读取时只摘监听、让余下字节流走丢弃，不 destroy（否则连 socket 一起毁、413 写不回）；上传途中断开表现为 handler 读流失败回 400；唯一允许出现 `node:*` 的位置（只是 `import type`）。断开监听（`res.once("close")`）在调 handler **之前**就挂上——`close` 只发一次，handler 鉴权 / 读日志 / 抢租约的 await 期间断开的话事后再挂永远收不到；拿到响应时已断开就直接 `body.cancel()`，流中途断开就 `reader.cancel()`，handler 据此感知客户端断开（`onDisconnect: "abort"` 靠它）。兜底：handler 抛的 `Response`（principal / authorizeSession 的拒绝）原样写回；其余抛错（租约存储不可用、预校验读日志失败）在响应头未发时回 500 `internal_error`（细节不外泄，完整错误进 `console.error`），流已开始写时中途失败就 `res.destroy()` 让客户端按断线重连；上传请求体途中客户端断开（aborted / ECONNRESET）不调 handler、不报 `console.error`（客户端的正常行为，不当服务端故障）——node:http 不处理 listener 返回的 promise，漏接即未处理的 rejection、Node 缺省退出进程 |
| `packages/server/src/replay-state.test.ts` | 补发带续跑状态（AdRate 建议 8）：GET 的 end 带的 state 与 live result 逐字相同并能续跑到 done、零补发与 lastSeq 越界也带、续跑后不带且旧状态 409 `pending_mismatch`、两窗口同一状态一个在跑另一个 409 `run_in_progress` 且工具只执行一次、补发读完后末尾前移不带、停止后带停止收尾那份且 pending 为空（旧状态 409）、已追平且末尾是未登记 ext.* 时照常 end 并带暂停那一刻的 state、末尾是 run 外消息而最后一条标记是 run_paused 时带（从头补发与已追平两种）、run 外消息之后又起了 run 不带、标记之后 40 条 run 外消息时 `tail(32)` 翻倍到 64 找到、没暂停过的会话不带 |
| `packages/server/src/read-handler.test.ts` | 只读 handler（OPT-261124-3）：GET 补发与完整 handler 逐字一致（等审批会话 end 帧带同一份状态、从中间补发、不存在的会话），交出的状态拿去完整 handler 续跑到 done；共用 `runs` 时接上实时推、与发起者同一个 result，另一张登记表只补发以 end 收尾；POST / PUT / DELETE 405 `allow: GET` 且不碰日志；鉴权 method 恒 GET、decisions 空、只有 true 放行、principal 抛 Response 原样返回、会话 id 与 lastSeq 入口校验；有 ext.* 时不给注册表补发回 error 帧、给了照常 end；构造期缺 log 抛错 |
| `packages/server/src/test-utils.ts` | 测试辅助（只被 `*.test.ts` 引用）：`parseFrames`、逐帧读的 `FrameReader`、可控闸门 `gate()`、`postRequest` / `getRequest` / `openReader` 与断言小工具 |
| `packages/server/src/workers.fixture.ts` | Workers 测试用的 Worker 脚本，也是"在 Workers 上怎么用"的最小示例：模块级 `log` 跨请求存活，`fetch(request, env, ctx)` 直接转交 handler 并统计 `waitUntil` 次数；`/small` 路径是 `maxBodyBytes: 1024` 的另一个 handler（H7） |
| `packages/server/src/trust-boundary.test.ts` | 可信通道的网络边界（2026-12-15）：内容片段形态的 input、user_message 草稿形态的 input（壳字段一并重建）、客户端工具回填三条网络入口上片段自报的 `trust` 一律被剥掉（事件 principal / 回填按工具声明，没声明是 untrusted）；进程内 `submit` 的宿主草稿片段信任保留——不叫醒时 `flushSegment` 在 run 之外落盘、叫醒起 run 经循环输入路径，两条都落成落盘形状（事件 untrusted、第 0 段显式 system） |
| `packages/server/src/body-limit.test.ts` | 请求体上限（H7）：缺省 16 MiB；带 Content-Length 超限 413 且 body 一个字节不读；恰好等于上限放行（带 / 不带头）；无头超一字节边读边数 413 并取消、大流不读完；Content-Length 撒谎照样 413；按 UTF-8 字节计；上限内非法 JSON 仍 400；`Infinity` 不设限；构造期校验 |
| `packages/server/src/leased-runs.test.ts` | D4 用例：两实例共用 `InMemoryRunLease`（第二个 POST 409 且文案说"别的实例"、跑完释放后可再起）、GET 只认本进程（远端 `live:false` + end）、时钟拨快模拟冻结 → 心跳发现丢租约 → paused(host) 且只告警一次、renew / release 抛错只告警、同进程并发 create 只一个成功且租约归先到者、`done` 等 release 而删项同步、release 在途时再 create 先等它、两个 create 一起等过 release 后其一在另一个 acquire 在途时跑完（迟到的 release 删不掉后到者的租约，OPT-261125-10）、release 挂住最多等 ttl 并告警、acquire 挂住等 ttl 后抛错且不卡住后面的 create、ttlMs 非正数拒绝 |
| `packages/server/src/node.test.ts` | `nodeListener` 经真实 node:http + TCP：handler 抛普通错误回 500 JSON 且不留未处理的 rejection、抛出的 `Response` 原样写回、抛错之后照常服务下一个请求、响应体读到一半出错时连接被销毁不挂住；handler 还没返回时客户端就断开（拿到响应流后立即取消）、流进行中断开（响应流被取消）、上传请求体途中断开（不调 handler、不报 console.error） |
| `packages/server/src/handler.test.ts`、`src/workers.test.ts` | 测试。覆盖：POST 首轮流式推与 `id` = seq、续聊补发不重复、lastSeq 越界钳位、`deltas:false` 与自定义编码器、GET 重连（`Last-Event-ID` 优先于 query、撞上正在跑的 run 继续推）、同会话第二个 POST 409、发起者断开的 continue / abort 两种行为、审批暂停与跨请求恢复（含带静态贡献 Socket 时 configHash 一致、Socket 按 principal 贡献工具时预校验与 run 起步同带 principal 而续跑不误报 409、贡献的客户端工具回填不误判成服务端工具 400、篡改 state / 指错 decision / 换密钥一律 409 且一条日志不写；结论指向 pending 但没在等审批的调用时 HTTP 与 runLoop 两个入口同判 `unknown_tool_call`、文案逐字一致，BUG-261125-1）、请求校验与 `principal` 钩子、input 草稿白名单（伪造 approval_decision 400、user_message 只取 content、tool_result 只能回填 pending 的客户端工具）、R6 `authorizeSession`（不设钩子不检查、404 且日志一次没读、isNew、抛 Response、POST 时 body 已被读完、fail-closed；`decisions` 各 method 的取值、会话主人自批 404 而拒绝放行、钩子拿到冻结副本、同一调用两条结论 400、结论按白名单重建（多余键丢弃、`reason` 非字符串 400）且带 `sessionId` 的 400 不调钩子一条不写、等审批的客户端工具回填 409 `approval_pending`，BUG-261105-2；宿主中止后没走过判定的客户端工具回填 409 `call_not_evaluated`、不带 input 续跑后转审批，全库审查 #38）、sessionId 字符集 400、`pullInput` 绕过类型塞进定义也不被拉（handler 装自己的信箱拉取）、真实 node:http 经 TCP 验证"确实在流式推"、miniflare/workerd 上 POST + GET + waitUntil、D2 `onEvent`（逐条按 seq 且与日志同引用、带 principal / request、补发与 GET 重连不调、同步抛 / 异步拒都只告警一次且 run 照常、异步钩子不挡 SSE 但 result 帧与名额释放等观测链）；submit 相关见 `submit.test.ts` |

## 3 核心流程

**入口分发**（`createAgentHandler` 返回的闭包）

1. `await options.principal?.(request)` —— 在读 body **之前**跑，所以钩子里不能读 body（会把流抢走）。抛出的 `Response` 原样返回，其它异常照常冒泡。
2. `request.method` 分发到 `handleGet` / `handlePost`，其余方法 405 并带 `allow: GET, POST`（`createReadHandler` 只分发 GET，其余 405 带 `allow: GET`；principal 两边同走 `resolvePrincipal`）。`POST { sessionId, stop: true }` 在 `handlePost` 里解析后转 `handleStop`（见下）。

**POST：起一个 run**（`handlePost`）

1. 按字节上限读请求体（`readBodyText`，`maxBodyBytes` 缺省 16 MiB，2026-11-30 H7）：`Content-Length` 是纯数字且超限即 413 `payload_too_large`、一个字节都不读；没有 / 不是纯数字 / 撒谎时边读边数，数过上限即 `reader.cancel()`（不 await，挂住的来源不拖住 413）回 413。读满再 UTF-8 解码 + `JSON.parse`：解析失败或读流出错 → 400 `bad_request`（与此前 `request.json()` 同一文案）。
2. `parseBody` 只做壳校验：请求体必须是非数组对象；`sessionId` 过 `isValidSessionId`；`lastSeq` 非负整数；`input` 是字符串 / 数组 / 带 `type`+`payload` 的对象；`decisions` 经 `rebuildDecisions` 逐条重建（只留 `toolCallId` / `approved` / `by` 与可选字符串 `reason`，多余键丢弃，类型不对 400；带 `sessionId` 键一律 400——字段已随 asTool 移除，不拦会被当成本会话的结论、撞号时批错调用）；同一 `toolCallId` 只许一条结论，否则 400；非空 `decisions` 必须带 `resume`，否则 400（BUG-261105-2）；`resume` 是对象；`stop` 只能是字面 `true`、必须带 `sessionId`、不能与 input / resume / decisions 同时出现。`resume` 的形状与签名留给 core 的 `validateResume`。
3. `sessionId = body.sessionId ?? newSessionId()`（缺省 `uuidv7()`）。
4. `denyBySessionAuthz({ sessionId, principal, request, method:"POST", isNew: body.sessionId === undefined, decisions })`，`decisions` 是重建后结论的冻结副本（数组与每条都冻结，钩子改不动 run 与审计字段），没有时传冻结的空数组 `NO_DECISIONS`（GET / STOP 也传它） —— 排在 `readTimeline` / `validateResume` 之前，因为那两步已经在读这条会话的日志了。
5. 预校验分支：只有 `body.resume !== undefined`、`decisions` 非空、或 `input` 是草稿三者之一成立时才进。里面依次 `readTimeline(log, sessionId, { registry })` → （有 resume 时）`validateResume`，其 `configHash` 用 `computeConfigHash({ model, ...(await resolveSocketContributions(agent)) })` 算（P1 起 async），与 `runLoop` 起步同一份算法，并传 `model` 与 `contributions.tools` 走 D4 收窄比对 → `decisions` 调 core 真源 `assertDecisionsAwaitApproval`（与 runLoop 同一函数，BUG-261125-1）：必须指向正在等审批的调用（pending、有 approval_request、无结论），否则抛 `RunStateError("unknown_tool_call")` → `checkInput(body.input, timeline, pending, contributions.tools)`。`RunStateError` 一律翻成 409 + 其 `code`；例外是本进程此刻正有该会话的 run（预校验读的是一条正在前进的日志），改回 409 `run_in_progress`（与撞名额同一形状、带会话头）。
6. `checkInput` 是面向网络的第一道白名单（循环层 `inputDrafts` 是第二道）：字符串 / `undefined` 直接放行；数组已在 `parseBody` 里无条件经 `rebuildContentParts` 重建成内容片段（非空、只 text / image / video / audio、只留该类型字段——文本片段上的 `trust` 因此带不进来，图片 mime 直接调 core `isSupportedImageMime`，视频音频的 mime 前缀与 `durationSec` 与 core `isContentPart` 同口径、跨包用例锁住，不合规 400），草稿数组不经 HTTP；草稿只放行两种，且壳字段一律由服务端定 ——
   - `core.user_message`：只取 `payload.content`（须过 `isContentParts`），`actor` 固定 `user`；
   - `core.tool_result`：`toolCallId` 必须在 pending 里（否则 409 `unknown_tool_call`），对应工具必须是客户端工具（`!tool.execute` 或 `tool.side === "client"`，否则 400），且不在等审批（core `awaitingOf` 判为 `approval` 的回 409 `approval_pending`——在等审批时回填会绕过审批，结论只能经 `decisions` 交、`authorizeSession` 才看得见），且已走过判定（`clientCallsJudged`：会话最后一条 run 标记须是非停止、不带 note 的 run_paused，否则 409 `call_not_evaluated`——宿主中止后批里排在后面的调用没走过 beforeTool / 审批，也没有 approval_request），`name` / `parentId` / `provenance` 取自 tool_call，客户端只能决定 `content` 与 `isError`；
   - 其余类型一律 400 —— 一条伪造的 `approval_decision(approved=true)` 就能让 pending 调用免审批执行。
7. `await runs.create(sessionId)` 占名额，撞上已有名额（含 submit 占着的）抛 `RunConflictError` → 409 `run_in_progress`（这一条**带 `X-Reins-Session` 头**）。缺省 `InMemoryRunRegistry` 只看本进程；`leasedRunRegistry` 还要问一次 `RunLease`（acquire 失败同样 409，文案说明在别的实例；存储不可用照常抛出）。
8. 同步 `openSlot(run, "http", principal, { sessionId, principal, request, origin: "http" })` 开箱，`configureHttp({ acceptsHttp: midRunInput === true, starterId: principal?.id, 起步 deliveryId })`；再 `callWaitUntil`（`ctx?.waitUntil?.(run.done)`，让 Workers 不在响应结束时回收后台名额；宿主的 waitUntil 同步抛只 warn，不留没人驱动的名额）。
9. `openStream({ sessionId, fromSeq: (body.lastSeq ?? 0) + 1, log, run, begin, starter: true, onStarterDisconnect })`。`begin` 里才 `run.drive(slotEvents(slot, coreRun(slot, { input, resume, decisions })))`——第一段是发起者的 `runLoop({ ...agent, sessionId, signal, input?, resume?, decisions?, principal?, onDelta?, pullInput })`，之后进名额判定循环（见「名额事件流」）。`onStarterDisconnect` 只在 `slot.firstDone` 之前中止名额。

**GET：重连补发**（`handleGet`）

1. `?sessionId` 缺失或空 → 400；不过 `SESSION_ID_RE` → 400（query 同样是客户端输入）。
2. `denyBySessionAuthz(..., method:"GET", isNew:false)` —— GET 拿到 sessionId 就能补发整条时间线，这里是唯一关口。
3. `lastSeqOf`：`Last-Event-ID` 请求头优先于 `?lastSeq`（重连时浏览器自动带、更新），非负整数校验不过 → 400。
4. `runs.get(sessionId)` 命中就把本进程的名额挂上（HTTP、停止收尾、submit 占的都算）；`starter: false`，所以这条连接断开不会影响名额。

**流的内部**（`openStream`，POST / GET 共用）

1. `makeEncoder()` 每条流一个编码器实例（编码器可有状态，多流并发必须隔离）；`heartbeatMs > 0` 时起一个 `setInterval` 定期写 `": ping"`。
2. `pump()`：有 run 就**先 subscribe 再补发**，补发期间 run 推出的信号先攒在 `Channel` 里。
3. `fromSeq = Math.min(plan.fromSeq, tailSeq + 1)` —— 客户端报的 lastSeq 超过日志末尾（换了会话、存储被清）就钳到末尾，否则之后的实时事件会被当成"已补发过"静默丢掉。
4. `start` 帧（`sessionId` / `fromSeq` / `live`）→ `readEvents(log, sessionId, { registry, fromSeq })` 逐条 `event` 帧（`replay: true`），记录 `maxSeq`。
5. 无名额：`resumableTailState(sessionId, maxSeq, knownMarker, coveredFromStart)` 看**本流截至 `maxSeq` 的最后一条 run 标记**（补发与实时转发途中按 `RUN_MARKER_TYPES` 记下的 `knownMarker`；没记到且本流从 seq 1 起补发过就不给；没记到且没从头补发就 `log.tail(n)` 从 32 起翻倍往前找，只认 seq ≤ `maxSeq` 的标记，找到或读到会话开头即止），是 `pausedStateOf` 有值的 `run_paused`（tail 读出的只对这一条过注册表，SchemaError 当不给；末尾的 run 外事件含未登记 ext.* 不读，不会变成 error 帧）、且**最后**再取的日志末尾 seq 仍等于 `maxSeq` 才给 state；`end` 帧带 `lastSeq` 与可选 `state` 后关闭。标记之后只跟着 run 外消息（落盘的投递、宿主追加的 ext.*）也给——它们不改 pending、`validateResume` 照常放行；补发读完之后又落了事件就不给，end 的 `lastSeq` 与 `state` 永远说同一刻（AdRate 建议 8，2026-12-07 改口径）。已知窗口：起步即中止的停止收尾 run 不写 tools_bound，收尾 pending 的结果与 `run_paused(stopped)` 是两次 append，其间到达的 GET 拿到上一条等审批暂停的状态，续跑被 `pending_mismatch` 拒（安全一侧）。
6. 有名额：`begun = true`、`plan.begin?.()` 起跑 —— 补发期间客户端就算走了也照跑。先 `sub.drain()` 把攒下的信号推出（`seq <= maxSeq` 的事件跳过，delta 全部丢弃），再 `for await` 实时转发（`forward` 同步更新 `maxSeq` 与 `knownMarker`）；收到 `result` 或 `error` 即发帧关闭，收到 `end`（名额一段 core run 都没跑就结束）交给 `finishWithEnd` 同第 5 步给 end 帧再关闭——live 流也可能以 end 收尾。名额续跑时发起者的流更长，以最后一段 core run 的 result 收尾。**增量闸门** `dropDeltas`：非发起者的流（GET 中途挂上）起步就关着，drain 里丢过 delta 也关上，任一事件信号（含去重跳过的）到达即打开——挂上那一刻正在流的块前半截没收到，后半截不能转发（客户端会拿到截断的块，AG-UI 编码器也对不上内容）；降级层整次响应流完才提交，下一个事件之后的增量必定属于新响应、从头完整。代价是挂上那次响应没有流式效果。发起者（POST）从头看起，起步开着（2026-11-06，AdRate 建议 9 审查补漏）。
7. `pump()` 抛错（补发读日志失败等）→ `error` 帧 + 关闭；若本连接是发起者且 run 还没开跑，`run.abandon(code, message)` 把名额还回去，否则这条会话会永久 409。
8. `cancel()`（客户端断开）：清心跳、退订；发起者 + `onDisconnect === "abort"` 时调 `plan.onStarterDisconnect`，只在第一段 runLoop 返回前（`slot.firstDone` 为 false）`run.controller.abort()`（还没开跑也没关系，`runLoop` 拿到的是已中止的 signal → `paused(host)`）；第一段返回之后断开（含钩子还在跑时）不中止宿主投递触发的续跑。缺省 `"continue"`，名额跑完为止。
9. **旁路观测**（D2，`createObserver`）：每个名额一个 `SlotObserver`，设了 `options.onEvent` 时按**段**包（一段 core run 或一次落盘；`segment` = 观测包着 `claiming`）。每条事件先 yield（由 `drive` 广播给 SSE 订阅者）再调钩子，钩子的返回值按事件顺序 `then` 成一条链但不 await 就拉下一条；每段生成器 `finally` 里 `await chain`，所以名额每次判定都在此前的钩子跑完之后，`drive` 的 `finish`（result / end 帧、`run.done`）排在最后一次观测之后。钩子 throw / reject 进同一个 catch → `options.warn`（缺省 console.warn），每个名额只报一次。补发走 `readEvents`，不经这层。

**帧与响应头**

- 缺省 `rawEncoder`：时间线事件帧**不带 `event` 名**（落 `EventSource.onmessage`）、`id:` = `event.seq`；控制项带 event 名 `start` / `delta` / `result` / `end` / `error`，只监听 `onmessage` 的客户端自然看不到。换 `options.encode` 即整套替换（`aguiEncoding()` 见 `@reinsjs/ui-agui`）。
- 所有 SSE 响应带 `SSE_HEADERS` + `X-Reins-Session`（常量 `SESSION_HEADER = "x-reins-session"`），客户端不必等 `start` 帧就能拿到会话 id。

**错误码表**

| 码 | error | 触发点 |
| --- | --- | --- |
| 400 | `bad_request` | 请求体不是合法 JSON；`parseBody` 任一壳校验不过；sessionId 越界字符（GET query / POST body 两条路）；GET 缺 `sessionId`；`lastSeq` 不是非负整数；input 草稿类型不在白名单 / content 形状不对 / 想回填服务端工具的结果 |
| 404 | `not_found` | `authorizeSession` 没有显式返回 `true`（`false` 或 `undefined`）。刻意不用 403 |
| 202 | `queued` | 开 `midRunInput` 时投递进本进程收 HTTP 投递的名额（JSON，带 `X-Reins-Session`） |
| 429 | `mailbox_full` | 投递时该名额已有 16 条未写入的 HTTP 投递（submit 草稿不占；带 `X-Reins-Session`） |
| 405 | `method_not_allowed` | GET / POST 之外的方法，带 `allow` 头 |
| 409 | `unknown_tool_call` | `decisions` 指向的调用不在等审批（不在 pending、没有 approval_request 或已有结论），或 `tool_result` 草稿指向的调用不在 pending 里 |
| 409 | `approval_pending` | `tool_result` 草稿回填的客户端工具调用还在等审批 |
| 409 | `call_not_evaluated` | `tool_result` 草稿回填时上一个 run 不是单纯等外部答复的暂停（宿主中止、预算 / Socket 暂停、error 等），调用可能没走过判定；先不带 input 续跑 |
| 409 | `RunStateError.code` | `validateResume` 不过（会话不符、state 被篡改、密钥不同、配置漂移等），码由 core 给 |
| 409 | `run_in_progress` | 同一会话已有名额在本进程（HTTP 起的 run、停止收尾，或 submit 占着——含只记录时的落盘与名额收尾阶段），或（`leasedRunRegistry`）租约被别的实例持有且未过期；EventLog 的 `seq_conflict` 仍是最后一道闸 |
| 200 + `error` 帧 | — | 流已经开了才出的错（补发读日志失败、run 在写第一条日志前失败、名额里的续跑段 runLoop 抛错）。日志里已有的 `core.error` 仍以 `event` 帧推出 |
| 抛出的 `Response` | 宿主自定 | `principal` 与 `authorizeSession` 抛 `Response` 一律原样返回 |

**进行中投递**（`midRunInput`，2026-11-06）

1. 位置：`denyBySessionAuthz`（POST、isNew=false）之后、续跑预校验之前。条件：开关开、带 `sessionId`、input 是用户消息形态、无 `resume` / `decisions`（含空数组）。
2. `userMessageDraft(input, deliveryId ?? uuidv7())` 重建草稿，不合规 400（先 400 后 409，与普通路径同序）。
3. `deliver` 整段同步：`runs.get` → `mailboxes.get`（handler.ts 模块级 WeakMap，共用 `runs` 的各 handler 共享；只 get 不新建）→ 信箱 `acceptsHttp`（名额发起方开了 `midRunInput`；submit 占的名额在第一次起 core run 时才按发起 submit 的 handler 配置）、未关、名额未中止、`principal?.id` 等于 `starterId` → `offer`：同名额内已见过回 202（幂等）、HTTP 投递满 16 条 429 `mailbox_full`、否则入箱回 202 `QueuedResponse`。任一条件不满足返回 undefined，落回普通路径。
4. 普通路径：带 `deliveryId` 时起步 input 换成带 provenance 的草稿；`runs.create` 之后同步 `openSlot` + `configureHttp`（起步的 deliveryId 记为见过）；名额里每段 `coreRun` 都装 `pullInput`（回信箱快照），生成器经 `segment`（`claiming` 外再包观测）。名额收尾时没拉走的 HTTP 投递随信箱丢弃（submit 草稿才续跑或落盘）。

**停止**（`handleStop` → `stopSession`，2026-11-05；2026-12-15 抽出与进程内 `stop()` 共用）

1. `denyBySessionAuthz(..., method:"STOP", isNew:false)`；只认 "POST" 放行写的宿主因此拒掉停止（fail-closed）。
2. 本进程有名额（`runs.get`）：没有信箱或信箱还收 submit → `controller.abort(new RunStop())`，立即回 200 `{ status: "stopping", sessionId }`，不等 `run.done`；结果帧照常从原流推出，名额判定循环之后按 `stopNeeded` 补记（见「名额事件流」）。信箱已封口（名额正在让出）→ 第一圈 `await box.gone` 后重做这一步，第二圈直接 abort 回 stopping（极窄窗口，不再追）。
3. 没有名额：`readTimeline` 后按 `stopNeeded(timeline, false)` 判——会话已停稳（done / error / handoff / 暂停、无 pending）→ 200 `{ status: "idle" }`、不记；没停稳（有 pending、中断：最后一条 run 标记是带 marksEnd 的 tools_bound，或从没跑过 run 却有未回应输入，2026-12-15）→ 用预先 abort(RunStop) 的 controller `runs.create` → `openSlot("http")` + `configureHttp({ acceptsHttp: false })` → **先** `drive(slotEvents(slot, coreRun(slot, {})))` **再** `callWaitUntil` → 200 `stopping`。收尾 run 在一轮开头即暂停，只收尾不问模型、写 `run_paused(stopped)`。`runs.create` 撞 `RunConflictError`：本进程冲突且占着的是读日志期间被 submit 占的名额（`owner.origin === "submit"`）→ 停掉它回 stopping；其余（别的实例的租约、HTTP 占的、刚登记还没开箱的）回原答复——无 pending 回 idle、有回 409。
4. 进程内 `stop({ sessionId, by, principal?, request?, waitUntil? })`（2026-12-15）：校验 sessionId（同 submit）与 `by ∈ STOP_BY`（RangeError），走同一个 `stopSession`，差别只在：来源由调用方写（HTTP 恒为 user）、收尾名额 `origin: "submit"`、撞上本进程刚登记还没开箱的名额回到第 2 步再试一圈（仍冲突回 `busy("unavailable")`），租约冲突回 `busy("other_instance")`，读日志或占名额抛非冲突错 warn 后回 `busy("unavailable")`（HTTP 照旧上抛）。返回 `StopOutcome`：stopping / idle 带 `settled`（被停名额或收尾名额的 `done`，吞掉 reject），busy 带原因。
5. 得出结论后调一次 `onStop({ sessionId, by, status, principal })`（HTTP 停止过了鉴权、进程内每次都调，在不在跑都调）：不 await，返回的 promise 交同一个 waitUntil，同步抛错 / reject 只 warn。连带停由宿主在这里做。

**名额事件流**（`slotEvents`，2026-12-07；HTTP POST、停止收尾、submit 三处共用）

1. 开箱 `openSlot`（`runs.create` 之后同步）：`mailboxFor(run)` 取或建信箱 → `own({ origin, registry })` → 建 `Slot`（观测器 `createObserver(observerInput)`）→ `dropInvalidSubmit`（登记到开箱之间别的 submit 已入箱的草稿，按本 handler 的注册表复查，不过的判失败并 warn）。
2. 第一段（只有 HTTP POST 与停止收尾有）：`segment(slot, onReturn(first, …))`，`firstDone` 在 runLoop return 那一刻、等钩子链之前置位。
3. 判定循环：信箱没有 submit 工作（submit 草稿或叫醒请求）且没有待处理的停止（`hadSubmitWork && isStopped && !stopSettled`）→ 同步 `stopAcceptingSubmit()` 封口、返回最后一段结果（一段都没跑 → undefined → `RunSignal` end）。否则 `readTimeline`（失败：warn、信箱里的 submit 草稿与叫醒请求判失败，已停止则置 `stopSettled`，下一圈即结束）→ `settleDelivered(deliveredKeysOf(timeline))` 查重 → `decideWake`（叫醒请求 `takeWakeRequests(signal !== "aborted")` 全部取走）：
   - `run`：submit 占的名额第一次起 run 时按 `httpOnFirstRun` 配置 HTTP 收件，再跑一段 `coreRun(slot, {})`（不带 input / resume / decisions，principal 与名额相同）；
   - `stop`：同样一段 `coreRun`，signal 已中止，runLoop 走"起步前已中止"路径只收尾 pending、写 `run_paused(stopped)`，之后置 `stopSettled`；
   - `flush`：`observe(flushSegment(slot, timeline))`，真写了且此刻已停止 → 置 `flushedUnderStop`；
   - `fail`：名额因非停止原因中止时信箱还有 submit 草稿 → warn、判失败（written false），不落盘；
   - `done`：停止时置 `stopSettled`。
4. `flushSegment`：先 `dropInvalidSubmit`；把信箱里的 submit 草稿按到达顺序 `createEvent`、一次 `log.append`，seq 接在刚读的时间线之后（名额期间没有别的写入者，是 runLoop 之外唯一分配 seq 的地方），`at` / `id` 用 `agent.now` / `agent.newId`；成功**先**逐条 `claim`（等待者在钩子跑之前拿到 true）**再**逐条 yield；失败只 warn、判失败、返回 false，不抛（名额里的 core run 已正常结束，结果帧不能因此变成 error）。不复查图片引用（submit 时已校验，"本会话引用过"只增不减）。
5. 第一段或续跑段的 runLoop 抛错：warn 一条后原样抛，`drive` 给 error 帧；信箱随名额关闭，未写入的 submit 草稿 written false；写过 tools_bound 的会话停在 interrupted（与进程死同一类，`written` 不反映）。
6. 必然终止：每次判定取走全部叫醒请求；草稿在 run / stop 之后的下一次判定必被落盘或判失败；判 done 只在信箱为空时；起 run 至少要取到一个请求，请求只来自 submit 调用。

**进程内投递**（`submit`，2026-12-07）

1. 校验（任一不过抛 `RangeError`，一条不写、不碰登记表）：`isValidSessionId` → drafts 是数组 → `wake` 在三值内 → JSON 往返复制（之后都用副本，BigInt / 循环引用在这里拒）→ `checkPulledDrafts(drafts, registry, "submit")` → 每条有认领键 → source 不是 `USER_DELIVERY_SOURCE` → 本次内认领键不重复；草稿里有图片引用才调 `imageRefProblem`（problem → RangeError；存储或读日志的非 `SchemaError` 错误 → warn 后 `busy("unavailable")`；`SchemaError` 原样上抛）。没有图片引用时从调用到 `runs.get` 全程同步。
2. `runs.get` 有名额：`mailboxFor`；信箱还收 submit → 占名额方注册表与本 handler 不同就按它再 `checkPulledDrafts` 一遍（不一致同步抛），`offerSubmit` 回 `queued`（从 `runs.get` 到这里同步；正在非停止中止的名额照收，written 随名额结束落 false）；已封口 → `await box.gone` 再来（信箱已关仍登记连续两次 → `busy("other_instance")`）。
3. 没有名额：`runs.create`；撞 `RunConflictError` 时 `heldBy === "lease"` 或连续两次查不到 → `busy("other_instance")`，否则下一圈；其它错误 warn 后 `busy("unavailable")`。
4. `startSlot`：同步 `openSlot(run, "submit", principal, { request: input.request ?? 占位请求（IN_PROCESS_REQUEST_URL、POST）, origin: "submit" })`、记 `httpOnFirstRun`（发起 submit 的 handler 的 `midRunInput`、submit 的 `principal?.id`）与 `onFirstDecision`、`offerSubmit`、`drive(slotEvents(slot))`（没有第一段）；这段抛错 `run.abandon("submit_failed", …)` 后上抛。`input.waitUntil` 同步抛只 warn。等名额第一次判定（与 `run.done` 赛跑兜底）：`run` → `started`（带 written / done）；读日志 `SchemaError` → 上抛；其余等 `written`，true → `recorded`、false → `busy("unavailable")`。

## 4 核心设计决策

- **POST 请求体上限由库管，缺省 16 MiB**（2026-11-30，全量开放前加固 H7）— 单实例部署时一个超大 POST 能撑爆整个进程、影响所有会话，不是"人工恢复一杯咖啡"的量级。判据始终是真正读到的字节，`Content-Length` 只用来提前拒（超了不读）；不信它偏小的声明。16 MiB 的依据：图片走 blob 引用时正文很小、内联十来张也够；它是保护进程的上限，不按厂商的单请求上限定（Claude 官方现为 128 MB，2026-12-23 查阅）。宿主可传更大或 `Infinity`。`principal` 钩子在它之前、`authorizeSession` 在它之后（读 body 才知道 sessionId）。

- **进行中投递：handler 内存信箱，取出不删、写入才删**（2026-11-06）— 取舍见全景图「核心设计决策 · 服务端」同名条目；盘点只记实现约束：信箱挂模块级 WeakMap 不上 `ActiveRun`（公开形状、宿主自建登记表也构造它），共用 `runs` 的任一开了 `midRunInput` 的 handler 都能投递（AdRate 建议 7：按请求新建 handler 的宿主靠这个），表别挪回 handler 闭包；`deliver` 不能有 await。2026-12-07 起信箱每个名额一个（`mailboxFor` 按需建，submit 也要用），所以 `deliver` 必须显式判 `acceptsHttp`，不能再靠"没开 midRunInput 的 run 没有信箱"挡；HTTP 投递与 submit 的认领键空间不相交（submit 禁用 `USER_DELIVERY_SOURCE`），16 条上限只数 HTTP。

- **名额驱动三处共用，最后一次判定同步封口**（2026-12-07，handler 进程内投递）— 取舍见全景图「核心设计决策 · 服务端」submit 条目；盘点只记实现约束：判定只在持有名额时做（此时没有别的写入者，查重与会话状态都无竞态），判据只走 `wake.ts` 纯函数；"没有 submit 工作 → 封口 → 返回"必须同步、中间无 await，否则封口前到达的 submit 进了将关的信箱；submit 只在已封口的名额上等 `gone`、从不等 `done`；落盘先认领后 yield；停止收尾段复用 `coreRun`（signal 已中止），与 `handleStop` 空闲收尾同一机制。

- **T12 缺省推原始时间线事件，AG-UI 只是可插编码器** — SSE 的 `id:` 直接用事件 `seq`，控制帧不带 id，所以 `Last-Event-ID` 永远指向真实事件。理由是宪法二：时间线是唯一真源，前端协议只是翻译，server 不该绑死一种。边界：编码器与请求体形状 DECISIONS 标注"发布前可调"。
- **T12 重连补发零额外状态** — 客户端记住最后一个 `id`，服务端从 EventLog 读 `(lastSeq, 末尾]`。不需要 Redis、不需要消息队列。边界：只在 EventLog 里的东西补得回来，`delta` 补不回（补发期间攒下的 delta 直接丢弃，因为它们所属的内容块要么已在补发里完整出现，要么不久后会完整到达；同一块随后的 delta 也由增量闸门挡掉，不转发半截块）。
- **T12 POST 先补发再起 run，GET 先订阅再补发** — 两条路都保证"补发的和实时的不重不漏"：POST 的 run 在补发完成后才 `begin()`，GET 靠 `maxSeq` 去重。
- **T12 / D4 同会话同时只允许一个 run（一个名额）** — 缺省 `InMemoryRunRegistry` 只管本进程；多实例部署用 `leasedRunRegistry(store.runLease)`（`createAgent` 见 `store.runLease` 自动装）。租约语义放 server 一份（心跳、丢租约中止、失败告警是登记表的行为，与数据库无关），store 只做三条语句；`get` 刻意不跨进程（转发别的实例的事件流要引入消息通道，不值，补发本就从日志读）；丢租约后 abort 是"少浪费一次模型调用"，正确性仍靠 EventLog 的 `seq_conflict`。`ActiveRun.onFinish` 同步启动、`done` 等异步部分，是为了删项立刻生效而 Workers `waitUntil` 又覆盖到 release。
- **T12 发起者断开缺省不中止 run** — `onDisconnect: "continue"`，理由是"模型的工作不应因用户关掉标签页而丢"，重连带 lastSeq 即接上；Workers 靠 `ctx.waitUntil(run.done)` 不被回收。想要旧行为传 `"abort"` → `paused(host)`；只在发起者那段 runLoop 返回前生效（`slot.firstDone`，2026-12-07），之后为 submit 草稿续跑的段不受发起者断线影响。
- **T12 resume / decisions 开流前预校验** — 目的只是把 409 提前给出来，"4xx 比 200 + error 帧对客户端友好"。**fail-closed 不靠这里**：循环内部照旧再校验一次。边界：预校验的 `configHash` 必须与循环同一份算法 —— B6 修过的坑，只用宿主工具算会让装了任何带静态贡献的 Socket（compact / memory）的会话续跑时误判配置漂移而 409。
- **R6 鉴权拆两层，`authorizeSession` fail-closed 且拒绝回 404** — `principal(request)` 只解析"谁在问"，`authorizeSession({sessionId, principal, request, method, isNew, decisions})` 决定"他能碰哪条会话"，在解析出 sessionId 之后、读写该会话任何日志之前调用。为什么不合成一个：POST 的 sessionId 在**请求体**里，宿主想在 `principal` 里判归属就得 `clone()` 读 body 而 handler 随后还要再读一次 —— 对 POST 来说宿主做不到。只有显式 `true` 放行，`undefined`（漏写 `return`）与 `false` 一样拒，因为"漏写该当场锁死而不是安静放行"；用 404 而非 403 是因为 403 等于确认这条会话存在，与外溢 blob "未被引用的 id 一律当不存在"同一规则。**边界：不设这个钩子时 handler 不做任何会话归属检查**（缺省不检查而非默认拒绝，是因为单租户与本地开发是主流用法），多租户宿主必须设它，README Security notes 明示。
- **R6 顺带：`SESSION_ID_RE = /^[\x21-\x7e]+$/`**（2026-12-07 起正则本体在 core `events/session-id.ts`，server 导入、只用正则不加长度限制）— sessionId 要回写进 `X-Reins-Session` 头，越界值会让 `new Response(...)` 抛 TypeError 冒出 handler，把一个该 400 的请求变成 500（实测中文 / emoji / CRLF / 裸 LF / NUL / 空格全中）。**CRLF 被 Response 构造器挡住，不构成注入漏洞**。取比运行时真实边界（latin1）更严：`é` 实测能过也照拒 —— 一句"可打印 ASCII 不含空格"说得清、各处一致，且 header 值首尾空格会被 trim 会让回写值与传入值不是同一字符串。边界：uuid / nanoid / hex / `user:42/sess-7` 一律通过；放宽只需改一条正则。
- **上线前审查：input 草稿两道白名单，server 层更严** — 网络端点原样接受任何草稿是实测过的洞（伪造 `approval_decision(approved=true)` 让 pending 调用免审批执行，伪造 `system_note` 带 system 信任，伪造 `compaction` 能藏历史）。审批结论只能走 `decisions`（走 T10 校验）。分两层是因为循环在进程内也可能被宿主拿不可信输入直接调用。
- **只读 handler 单独导出，不让 `model` / `lowering` 可选**（OPT-261124-3，2026-12-08）— 取舍见全景图「核心设计决策 · 服务端」同名条目；盘点只记实现约束：GET 那一路（`resumableTailState` / `openStream` / `denyBySessionAuthz` / `handleGet`）抽成模块级 `createStreamer`，两个 handler 各按自己的选项填依赖，GET 只有一份实现；`StreamerDeps.onDisconnect` 只对发起者的流生效，只读 handler 没有发起者，填 `"continue"` 不起作用。
- **`encode` 是按流的工厂而不是编码器本身** — AG-UI 编码器要把流式增量与随后的完整事件接成同一条消息，是有状态的；多条流会并发交错，状态必须按流隔离。
- **补发与预校验读日志都经注册表升级（P9）** — `readEvents` / `readTimeline` 都传 `agent.registry ?? createCoreRegistry()`，让流里的事件形状与循环看到的一致；宿主有 `ext.*` 事件时在 definition 里给自己的注册表。
- **D2 `onEvent` 是消费者侧的旁路，不进 `runLoop`** — `runLoop` 是可整个复制的普通生成器，"观测"本就是消费者拿到每条 yield 这件事；进程内 `agent.run()` 的宿主 `for await` 就是观测，只有 handler 驱动的名额（HTTP POST、停止收尾、submit）的消费者是 handler 自己，才需要一个口子；`input.origin` 说明名额由谁占。三条边界都是为"旁路"二字：只 live 不 replay（否则同一事件观测两次）、先广播再调钩子且不等它（观测者慢不拖模型）、出错只告警不上抛（观测者挂了不该让模型的工作跟着挂）。唯一等它的地方是每段结束（2026-12-07 起按段等链）——名额每次判定都在此前的钩子跑完之后，最后一次判定之后到名额结束没有宿主代码在跑，submit 在那里等名额让出不会与钩子互等；`waitUntil(run.done)` 也因此覆盖得到观测者最后一次写入。代价：钩子挂住不返回，名额就不判定，排进来的 submit 返回 queued 但 `written` / `done` 永不 resolve。钩子拿到的是日志里同一个对象的引用，改它改不了日志，只会让 SSE 与日志不一致，文档明说"只观测不改"。
- **`./node` 子路径是唯一允许 `node:*` 的位置** — 主入口保持纯 Web 标准（工程硬约束）。Hono / TanStack Start / Fastify 自带同类适配，这十几行只给"只想 `node server.ts` 跑起来"的人。


---

## 5 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### 鉴权与安全默认值

- **server 两层鉴权**：`principal(request)` 解析谁在问；`authorizeSession({ sessionId, principal, request, method, isNew, decisions })` 在解析出 sessionId 之后、读写日志之前决定能碰哪条会话（此时 body 已被 handler 读完，`request` 只能读 header）。**只有字面 `true` 放行，拒绝回 404**（不用 403）。`handler.submit` 是进程内 API：不经 `principal` / `authorizeSession`，网络上碰不到。
- **客户端输入两道类型白名单，哪道都不能删**（伪造 `approval_decision` 曾可绕过审批，踩坑 10）：循环层 `inputDrafts` 只收 `core.user_message` / `core.tool_result` / `core.system_note` / `ext.*`（数组逐条查、任一不合规整批拒）；server 层只收 `user_message` 与客户端工具 pending 的 `tool_result`，数组 input 在 `parseBody` 无条件重建成内容片段——不带 resume / decisions 的请求不经 `checkInput`，放在那里就漏。审批结论只走 `decisions`，经 HTTP 必须连同 `resume` 一起交（否则 400），由 `validateResume` 验签（宿主给 `secret`）、核 pendingDigest 与配置漂移；进程内 `runLoop` 仍收只带结论的（宿主自担），此时只核对**正在等审批**的调用（有 approval_request 无结论，同一调用两条、带 `sessionId` 键的也拒；`assertDecisionsAwaitApproval`）；HTTP 侧 `parseBody` 先把结论重建为白名单——审批人与会话主人不是同一人时，宿主在 `authorizeSession` 里看 `decisions` 把关（冻结副本、同一调用只许一条）；客户端工具在等审批时不许直接回填结果（HTTP 409 `approval_pending`，进程内起步 `input` 抛 RangeError，判定都走 core `awaitingOf`）；会话最后一条 run 标记不是「非停止、不带 note」的 run_paused 时也不收回填（409 `call_not_evaluated`）——宿主中止后批里排在后面的调用没走过判定、也没有 approval_request，`awaitingOf` 照样判 client_tool。
- **trust**：工具结果缺省 untrusted，降级层按片段信任呈现（untrusted 进带事件后缀的 `<untrusted-<后缀> source="tool:<name>">` 框，长相表与框的规则全文在 core 盘点「信任与呈现」）；`Tool.resultTrust: "system"` 是成功结果的信任上限（`skill_read`、`tool_find`、brain 分支四件工具），不写 trust 的段继承它、含外部原文的段须显式标低。
- **网络来的片段带不进片段信任：server 重建，片段上自报的 `trust` 一律剥掉**（可信通道，2026-12-15）— 内容片段数组经 `rebuildContentParts` 只留该类型字段（text 只有 `{ type, text }`），user_message 草稿形态连壳字段一起重建成 actor user、principal，客户端工具回填的片段同样重建、事件 trust 按工具声明（没声明是 untrusted）；`decisions` 本来就单独重建。所以客户端写 `{ trust: "system" }` 或在文字里写 `<system_note>` 都只是 principal 的话（主事人能写出框架长相，等于骗自己的 agent）。`flushSegment` 直调 `createEvent`，只做 core `normalizeTrust` 整理、不截断。**进程内 `handler.submit` 的宿主草稿片段信任保留**（只整理不截断，宿主本就能写 system）：不叫醒时 `flushSegment` 在 run 之外落盘、叫醒时经循环输入路径，两条都落成同一落盘形状——宿主转来外部内容时框架那段标 system、外部原文不写 trust 并给事件 untrusted。别在这条路径上加截断（会把 brain 分支回报的框架通知压回 untrusted）；也别放宽 HTTP 的重建（网络边界不能写 system 信任的话）。用例 `trust-boundary.test.ts`。
- **越权资源一律当不存在**：未授权会话 404、未被本会话引用的 blob id "不存在"、技能路径越界"不存在"。

- **HTTP 客户端在 `decisions` 里给的 `by`，形如标识符时会出现在模型可见的批准说明里**（2026-12-16，OPT-261216-2）— core 在批准过的调用执行后写 `This "<name>" call ran after it was approved by <by>.`（system 信任）。白名单只挡空白换行标点、限 32 字符，挡不住无空格的短句，也不保证 `by` 是真的；多租户宿主在 `authorizeSession` 里看 `decisions` 时一并考虑 `by`，或在 agent 定义里关 `announceApprovals`。

### 服务端与总包

- **POST 请求体上限 `maxBodyBytes` 缺省 16 MiB，判据是真正读到的字节** — `Content-Length` 只用来提前拒（超了一个字节不读），偏小的声明不信、边读边数、超限 `reader.cancel()`；413 `payload_too_large` 在 `principal` 之后、解析与 `authorizeSession` 之前（后者要 body 里的 sessionId）。宿主要放开传更大的数或 `Infinity`。
- **`SESSION_ID_RE = /^[\x21-\x7e]+$/` 挡的是 500 不是注入** — CRLF 本就被 `Response` 挡住；`é` 能进 header 也照样拒，换"一句话说得清 + 回写值不被 trim 改变"。
- **POST 不读 `Last-Event-ID`，只认 `body.lastSeq`；错误响应里只有 409 `run_in_progress` 与 429 `mailbox_full` 带 `X-Reins-Session`** — 客户端别统一从错误头取会话 id。
- **信箱每个名额一个（`mailboxFor` 按需建、占名额方 `own`；`acceptsHttp` 记发起方是否开 `midRunInput`，`deliver` 显式判它），只在本进程内存、取出不删写入才删、HTTP 投递者须是 run 的发起人、从 `runs.get` 到入箱不能有 await** — `pullInput` 回快照，`claiming` 按 provenance source + ref 认领、只认拉取白名单类型（拉完发现已中止 core 不写，取出即删就丢了）；发起人比 `principal?.id`（run 以发起人身份执行）；`deliver` 必须整段同步，否则 run 在空隙里结束、202 进了已关的箱。登记后开箱前（`runs.create` 的 await）到达的投递 409 是刻意的。信箱挂在 handler.ts **模块级** WeakMap（键是 `ActiveRun` 对象），不上公开形状、也不能挪回 handler 闭包——宿主按请求新建 handler（按会话凭据装配工具）时，投递只能靠共用 `runs` 找到信箱。
- **补发 end 帧的 `state` 只在本流截至 lastSeq 的最后一条 run 标记是带状态的 run_paused 时给，末尾跟着 run 外消息也给；判据最后再取一次末尾** — 状态是暂停那一刻签的，绝不在 GET 时按当前配置重算（暂停后改过的工具会被签成一致）。
- **AG-UI 编码器按内容认领块、中途挂上的流丢增量直到第一个事件信号**（踩坑 49）— 全文见 ui-agui 盘点「维护警示」。
- **流开了之后的失败是 200 + `error` 帧，不是 4xx** — 此时若 run 尚未 `begin()` 必须 `run.abandon()` 还名额，否则该会话永久 409。
- **handler 的 `decisions` 预校验失败时，本进程正有该会话的 run 则回 `run_in_progress` 而不是 `unknown_tool_call` 之类的判定错误** — 预校验读的是正在前进的日志；口径与 runLoop 同函数（见上方鉴权节与真源索引，踩坑 20）。
- **停止请求 `POST { sessionId, stop: true }` 回 JSON 不开流、不等 run 结束；鉴权 `method` 是 "STOP"** — 空闲时起的收尾 run 没有流驱动，handler 自己 drive 并 `waitUntil(run.done)`；只认本进程的 run（跨实例 OPT-261105-5）。HTTP 停止恒记 `stoppedBy: "user"`：网络边界不能选来源，别的来源只经进程内 `handler.stop`。
- **`handler.stop` 的 `settled` 不能在被停会话自己的 `onEvent` 里等**（2026-12-15）— 名额等钩子跑完才结束，钩子等名额结束就互锁；在别的会话的工具里等可以，前提是各钩子里只 await `submit()` / `stop()` 本身。停止原因只认第一个：名额已被别的原因中止过，再 `stop(by)` 不改 `stoppedBy`，也不收尾 pending（与 HTTP 停止同）。
- **`stopNeeded` 的新条件刻意收窄到"没有任何 run 标记"**（2026-12-15）— 子代理分支的 seq 1 就是任务、没有复制来的 tools_bound(marksEnd)，首跑前被停不补记的话，宿主退避重交或开机恢复会把它拉起来；放宽到"有未回应输入"会盖掉交接结局、让 done / error 之后落盘的消息被当成要停的东西。
- **`onStop` 在每次被受理的停止都调，包括会话空闲、包括 busy**（2026-12-15）— 连带停靠它：主会话空闲（分支在后台跑）时用户点停止也要连带；status 是内部结论，HTTP 冲突时应答仍是原来的 idle / 409，钩子看到 busy（主会话没停成就别连带）。补记 run_paused(stopped) 只走 `stopNeeded`：会话没停稳（pending、带 marksEnd 的 tools_bound）或本名额停止时 / 后落过盘（交接结束的除外）——名额两段之间、submit 刚占下、空闲中断会话都适用；空闲停止撞别的实例租约回原答复；`handleStop` 撞上刚被 submit 占下的名额回 stopping，HTTP 占的照旧 409。
- **`onEvent` 只观测 live 事件（补发不调），先广播再调；按段等链，result 帧与 `run.done` 在整条观测链之后** — 异步钩子挂住不返回，名额就不判定、会话永久 409：排进来的 submit 返回 queued，但 `written` / `done` 永不 resolve。
- **submit：名额判定在本名额钩子全部跑完之后、最后一次判定同步封口；submit 只在封口后的名额上等 `gone`，从不等 `done`，对正在非停止中止的名额也照收（written 落 false）** — 落盘先认领后 yield；落盘与续跑只针对 submit 草稿，HTTP 草稿仍随信箱丢弃；叫醒只认模型看得见的键，`always` 只对还在信箱里的键生效；名额里的 run 抛错与进程死同一类，`written` 不反映。
- **`RunRegistry.create` 是异步的、`ActiveRun.done` 在收尾钩子（删项、租约释放）之后才 resolve，但删项在结束那一刻同步生效** — Workers 的 `waitUntil(run.done)` 靠此覆盖 release；"run 结束后立刻再 POST"的断言等 result 帧即可（submit 名额可能以 end 帧收尾）。多实例部署必须共用 `store.runLease`（pg 有，`createAgent` 自动装），否则两实例同时起 run、第二个浪费一次模型调用后撞 `seq_conflict`；跨实例 GET 只补发不接实时。
- **`leasedRunRegistry` 同会话的「acquire + 登记」与 release 必须走同一条串行车道（`lanes`），不能退回"create 前等一次 release"** — owner 按实例，新 run 的幂等 acquire 与旧 run 按 session + owner 的 DELETE 在存储那边分不出谁是谁；只等 create 发起那一刻的 release，会漏掉"两个 create 一起等过 release、其一在另一个 acquire 在途时跑完"的迟到 DELETE（OPT-261125-10，有确定性用例）。车道排到 release 时本进程已登记同会话新 run 就跳过 DELETE（租约已归它）。**车道里每次存储调用都必须限时 ttl**——车道串行，一次挂住会卡死本进程里这条会话后面所有的 create 与前一个 run 的 `done`：acquire 超时当存储不可用抛出（迟到落地最多留一行无主租约、ttl 后过期），release 超时按失败告警放行；残余窗口：那条 DELETE 若在新 run acquire 之后才落地，新 run 下一次心跳判丢租约、以 paused(host) 收场（可续跑、有告警）。

### 刻意不对称（本包相关行）

| 对子 | 刻意差异 |
| --- | --- |
| `createAgentHandler` vs `createAgent` 的缺省编码 | handler 缺省 `rawEncoder`（时间线是真源，前端协议只是翻译）；总包缺省 `aguiEncoding()`（AG-UI 一等输出）；`handler.encode` 可覆盖 |
| 进程内 `input`（`runLoop` / `agent.run()`）vs HTTP `AgentRequestBody.input` | 进程内收草稿数组（宿主背景可带 system 信任，片段可带片段信任、只整理不截断）；HTTP 数组只收重建过的内容片段，草稿只收重建过的两种，片段上的 `trust` 一律剥掉——网络边界不能写 system 信任的说明。`handler.submit` 属进程内（壳字段与片段信任宿主自定） |
| `pullInput`：runLoop / `agent.run()` vs HTTP handler、停止收尾 run、TanStack 适配器 | 只有进程内 run 拿宿主回调拉；`AgentDefinition` 排除它，否则 HTTP run 会拿宿主进程内的回调拉队列。handler 名额里的 run 都从名额的信箱拉（HTTP 投递与 submit；共用 `runs` 的 handler 都能往里投） |
| run 结束时未拉走的中途消息：进程内宿主 vs HTTP handler（`midRunInput`）vs `submit` | 进程内宿主须再查一次自己的队列（消息在它手里）；handler 随名额直接丢弃 HTTP 投递，靠客户端按时间线判未送达后重发——不在 result 帧带未投递列表，送达判据只有时间线一条；submit 的随名额收尾续一段或落盘（发件人是没人盯着的宿主代码） |
| "在跑"：经 handler + 租约的 run vs `agent.run()` / TanStack | 只有前者占租约、`pgRunStates` 判得出 running（submit 占的名额含只记录、名额收尾阶段也占）；后者只有结局，在跑时显示为 interrupted 或 unknown |
| 回填 `tool_result`：进程内起步 `input` vs HTTP `checkInput` | 两边都拒不在 pending、重复、在等审批的；HTTP 另拒回填服务端工具（只收客户端工具的结果），进程内受信代码可以替任何 pending 调用回填 |
| 分支草稿（任务 / 追加消息 / 回复）：进程内入口 vs HTTP | runLoop / agent.run 的 input、pullInput、submit 壳字段原样；经 HTTP 被服务端重建成 actor user、principal 信任——回复丢掉片段信任（框架通知与分支原话整条抬成 principal）、任务丢 `fork.task`、分支认不出自己（跨包用例锁住） |

### fail-open 例外（本包相关行）

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| `authorizeSession` 不设 | 不检查会话归属，知道 sessionId 即可读写 | 单租户与本地开发是主流；README Security notes 明示，**多租户必须设** |
| handler `onEvent` 钩子抛错 | 只经 `warn` 报（每个名额一次），不进日志、不影响 run | 旁路观测不能拖垮主路径（但挂住不返回会让 run 永不结束，见服务端节） |
| 宿主 `waitUntil` 同步抛错 | 只经 `warn` 报，名额照常驱动 | 登记了却没人驱动的名额会让会话永久 409 |
| handler `onStop` 钩子抛错或 reject | 只经 `warn` 报，不影响停止本身与应答 | 旁路观测（连带停）出错不该让用户的停止失败；停止已经生效 |
| 流开后的 SSE `error` 帧原样带出厂商响应体 | 不截断、不脱敏 | `HttpError` 文案与 SDK 同款是刻意的（瞬断判据靠其中状态码）；面向公网时由宿主 `encode` 或网关截断 |
