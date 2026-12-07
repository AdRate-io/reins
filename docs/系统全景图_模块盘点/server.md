# 模块盘点：`@reinsjs/server`

> 依据 `packages/server/src/` 的实际代码（2026-09-14，D4 跨进程 run 登记落地后）。与 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §12、根 `README.md` 的 Security notes 相互核对，冲突以代码为准。

## 1 架构概览

`@reinsjs/server` 只做一件事：把 `@reinsjs/core` 的 `runLoop` 装进一个 Web 标准 handler —— `(Request, ctx?) => Promise<Response>`。主入口不碰任何 `node:*`，Node / Bun / Workers / Deno 用同一份代码；运行时依赖只有 `@reinsjs/core`。

它不做路由、不做 CORS、不做鉴权实现，只留两个鉴权钩子（`principal` 解析"谁在问"，`authorizeSession` 决定"他能碰哪条会话"）。传输格式也不绑死：SSE 帧由可替换的编码器工厂产出，缺省原样推时间线事件，AG-UI 编码器在 `@reinsjs/ui-agui`。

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
   │                                      │  6 ctx.waitUntil(run.done)（Workers）
   └──────────┬───────────────────────────┴──────────────┬───────────┘
              │                 其它方法 → 405            │
              ▼                                          ▼
                          openStream(plan)  —— 立刻返回 200，其余在 ReadableStream 里异步进行
              ┌──────────────────────────────────────────────────────────┐
              │ ① 有 run 就先 subscribe（补发期间的事件先攒进队列）        │
              │ ② fromSeq = min(请求的 fromSeq, 日志末尾 seq + 1)（钳位）  │
              │ ③ start 帧                                               │
              │ ④ readEvents 逐条补发（replay=true），记 maxSeq           │
              │ ⑤ 无 run → 复核日志末尾 → end 帧（可带 state）→ close     │
              │ ⑥ 有 run → begin() 起 runLoop → drain 已攒信号（按 seq    │
              │    去重、丢弃 delta）→ 实时 event / delta                 │
              │ ⑦ result 或 error 帧 → close                             │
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
| `packages/server/src/index.ts` | 公开面：`createAgentHandler` / `DEFAULT_HEARTBEAT_MS` / `SESSION_HEADER`、runs 五件套（`ActiveRun` / `Channel` / `InMemoryRunRegistry` / `RunConflictError` / `RunRegistry` 类型）+ `leasedRunRegistry`、`MAILBOX_LIMIT` / `USER_DELIVERY_SOURCE`、sse 四件套、`export type * from "./types.js"` |
| `packages/server/src/types.ts` | 全部公开类型：`AgentDefinition`（= `LoopConfig` 去掉八个按 run 填的字段，含 `pullInput`——HTTP run 只从该 run 的信箱拉；`createAgentHandler` 入口 `withoutPerRunFields` 运行时再剥一次，挡变量传参与 JS 宿主）、`AgentRequestBody`、`StreamItem` / `SseFrame` / `StreamEncoder(Factory)`、`HandlerContext`、`SessionAuthzInput`、`EventObserverInput`、`HandlerOptions`（含 `midRunInput`、`maxBodyBytes`）、`AgentRequestBody.deliveryId`、`QueuedResponse` |
| `packages/server/src/handler.ts` | 主体（2026-11-30 实测 1081 行）：`createAgentHandler` 以及 `DEFAULT_MAX_BODY_BYTES` / `resolveMaxBodyBytes`（构造期校验正整数或 Infinity）/ `readBodyText`（按字节上限读请求体，H7）、`isValidSessionId`（正则导入自 core `SESSION_ID_RE`，2026-12-07）、`parseBody`、`userMessageDraft`、`checkInput`、`openMailbox` / `deliver`（进行中投递）、`lastSeqOf`、`observed`（D2 旁路观测的生成器包装）、`openStream`、`denyBySessionAuthz`、`handleGet`、`handlePost`；图片引用（2026-11-24）：`rebuildContentParts` 收引用形态（形状调 core `isImageRef`），内联与引用的图片 mime 都调 core `isSupportedImageMime`（BUG-261125-1），`rejectImageRefs` 在 `deliver` 与 `runs.create` 之前调 core `checkImageRefs`（`metaOnly: true`，存储有 `stat` 时只读元信息），不合规 400、存储故障 503；投递分支已校验过的落回普通路径不再校验第二遍 |
| `packages/server/src/mailbox.ts` | 进行中投递的内存信箱：`Mailbox`（发起人 id、按到达顺序的未写入草稿、本 run 见过的 deliveryId、`offer` / `snapshot` 不删 / `claim` / `close`）、`claiming` 认领包装（yield 出带 ref 的 user_message 即删）、`USER_DELIVERY_SOURCE`、`MAILBOX_LIMIT = 16` |
| `packages/server/src/mid-run-input.test.ts`、`src/mid-run-input.recipe.test.ts` | 进行中投递验证矩阵（缺省 409 回归、202 与送达位置、服务端生成 id、片段 / 草稿重建、幂等、一批写入与认领、补发期间到达、开箱前空隙 409、run 结束后起新 run、最后一次拉取后到达、审批 / maxTurns / handoff 不写、停止 / 拉取期间停止 / abort 断开 / 收尾 run / 别的发起人 / 别的实例 409、共用 runs（InMemory 与租约登记表）跨 handler 202、起方或收方未开 409、收方鉴权拒绝 404、authorizeSession、429、seq_conflict 后 GET 核对、onEvent 恰一次）；README 客户端配方逐字一致 |
| `packages/server/src/image-refs.test.ts`、`src/serve-image.recipe.test.ts` | 图片引用：白名单与 core 同口径（坏形状两边都拒）、合规时日志存引用而模型看到内联、四种不合规同一句 400、进行中投递 400 不入箱、存储故障 503、预校验只读元信息（有 stat 时 stat N 次 + 循环 get N 次，无 stat 时 get 2N 次；投递分支落回普通路径不重复预校验）、get / stat 返回 null 仍是 400 统一那句、stat 与 get 不一致时循环按 get 拒绝；README 下发路由配方（`blobUsableBy`，fork 会话可取父会话已引用的图） |
| `packages/server/src/sse.ts` | `encodeSseFrame`（WHATWG SSE 帧格式，data 一律 `JSON.stringify` 故只需一行）、`SSE_HEARTBEAT`（`": ping"` 注释行）、`SSE_HEADERS`（含 `x-accel-buffering: no` 让 nginx 不缓冲）、`rawEncoder` |
| `packages/server/src/runs.ts` | run 登记：`Channel<T>`（单生产者多消费者、可 `drain()`）、`ActiveRun`（`subscribe` / `broadcast` / `drive` / `abandon` / `onFinish` 收尾钩子 / `done` 等钩子落定）、`RunRegistry` **接口**（`get` 只认本进程、`create` 异步）、`InMemoryRunRegistry`（缺省，一张 Map，结束时只删自己）、`RunConflictError`（code `run_in_progress`，`heldBy: "process" \| "lease"`） |
| `packages/server/src/leased-runs.ts` | D4 `leasedRunRegistry(lease, { ttlMs, owner, warn })`：在 `InMemoryRunRegistry` 外套一层 core `RunLease`——create 先本进程再 acquire、每 ttl/3 心跳 renew、renew 为 false 告警 + abort、renew 抛错只告警、结束 release 失败只告警 |
| `packages/server/src/node.ts` | `./node` 子路径：`nodeListener(handler, ctx?)` 把 `IncomingMessage/ServerResponse` 翻成 `Request`/写回响应流；请求体以带背压的 ReadableStream 交给 handler、不在适配器里读完（2026-11-30 H7 独立审查：先读完等于 `maxBodyBytes` 对它失效），handler 取消读取时只摘监听、让余下字节流走丢弃，不 destroy（否则连 socket 一起毁、413 写不回）；上传途中断开表现为 handler 读流失败回 400；唯一允许出现 `node:*` 的位置（只是 `import type`）。断开监听（`res.once("close")`）在调 handler **之前**就挂上——`close` 只发一次，handler 鉴权 / 读日志 / 抢租约的 await 期间断开的话事后再挂永远收不到；拿到响应时已断开就直接 `body.cancel()`，流中途断开就 `reader.cancel()`，handler 据此感知客户端断开（`onDisconnect: "abort"` 靠它）。兜底：handler 抛的 `Response`（principal / authorizeSession 的拒绝）原样写回；其余抛错（租约存储不可用、预校验读日志失败）在响应头未发时回 500 `internal_error`（细节不外泄，完整错误进 `console.error`），流已开始写时中途失败就 `res.destroy()` 让客户端按断线重连；上传请求体途中客户端断开（aborted / ECONNRESET）不调 handler、不报 `console.error`（客户端的正常行为，不当服务端故障）——node:http 不处理 listener 返回的 promise，漏接即未处理的 rejection、Node 缺省退出进程 |
| `packages/server/src/replay-state.test.ts` | 补发带续跑状态（AdRate 建议 8）：GET 的 end 带的 state 与 live result 逐字相同并能续跑到 done、零补发与 lastSeq 越界也带、续跑后不带且旧状态 409 `pending_mismatch`、两窗口同一状态一个在跑另一个 409 `run_in_progress` 且工具只执行一次、补发读完后末尾前移不带、停止后带停止收尾那份且 pending 为空（旧状态 409）、已追平且末尾是未登记 ext.* 时照旧正常 end、没暂停过的会话不带 |
| `packages/server/src/test-utils.ts` | 测试辅助（只被 `*.test.ts` 引用）：`parseFrames`、逐帧读的 `FrameReader`、可控闸门 `gate()`、`postRequest` / `getRequest` / `openReader` 与断言小工具 |
| `packages/server/src/workers.fixture.ts` | Workers 测试用的 Worker 脚本，也是"在 Workers 上怎么用"的最小示例：模块级 `log` 跨请求存活，`fetch(request, env, ctx)` 直接转交 handler 并统计 `waitUntil` 次数；`/small` 路径是 `maxBodyBytes: 1024` 的另一个 handler（H7） |
| `packages/server/src/body-limit.test.ts` | 请求体上限（H7）：缺省 16 MiB；带 Content-Length 超限 413 且 body 一个字节不读；恰好等于上限放行（带 / 不带头）；无头超一字节边读边数 413 并取消、大流不读完；Content-Length 撒谎照样 413；按 UTF-8 字节计；上限内非法 JSON 仍 400；`Infinity` 不设限；构造期校验 |
| `packages/server/src/leased-runs.test.ts` | D4 用例：两实例共用 `InMemoryRunLease`（第二个 POST 409 且文案说"别的实例"、跑完释放后可再起）、GET 只认本进程（远端 `live:false` + end）、时钟拨快模拟冻结 → 心跳发现丢租约 → paused(host) 且只告警一次、renew / release 抛错只告警、同进程并发 create 只一个成功且租约归先到者、`done` 等 release 而删项同步、ttlMs 非正数拒绝 |
| `packages/server/src/node.test.ts` | `nodeListener` 经真实 node:http + TCP：handler 抛普通错误回 500 JSON 且不留未处理的 rejection、抛出的 `Response` 原样写回、抛错之后照常服务下一个请求、响应体读到一半出错时连接被销毁不挂住；handler 还没返回时客户端就断开（拿到响应流后立即取消）、流进行中断开（响应流被取消）、上传请求体途中断开（不调 handler、不报 console.error） |
| `packages/server/src/handler.test.ts`、`src/workers.test.ts` | 测试。覆盖：POST 首轮流式推与 `id` = seq、续聊补发不重复、lastSeq 越界钳位、`deltas:false` 与自定义编码器、GET 重连（`Last-Event-ID` 优先于 query、撞上正在跑的 run 继续推）、同会话第二个 POST 409、发起者断开的 continue / abort 两种行为、审批暂停与跨请求恢复（含带静态贡献 Socket 时 configHash 一致、Socket 按 principal 贡献工具时预校验与 run 起步同带 principal 而续跑不误报 409、贡献的客户端工具回填不误判成服务端工具 400、篡改 state / 指错 decision / 换密钥一律 409 且一条日志不写；结论指向 pending 但没在等审批的调用时 HTTP 与 runLoop 两个入口同判 `unknown_tool_call`、文案逐字一致，BUG-261125-1）、请求校验与 `principal` 钩子、input 草稿白名单（伪造 approval_decision 400、user_message 只取 content、tool_result 只能回填 pending 的客户端工具）、R6 `authorizeSession`（不设钩子不检查、404 且日志一次没读、isNew、抛 Response、POST 时 body 已被读完、fail-closed；`decisions` 各 method 的取值、会话主人自批 404 而拒绝放行、钩子拿到冻结副本、同一调用两条结论 400、等审批的客户端工具回填 409 `approval_pending`，BUG-261105-2；宿主中止后没走过判定的客户端工具回填 409 `call_not_evaluated`、不带 input 续跑后转审批，全库审查 #38）、sessionId 字符集 400、真实 node:http 经 TCP 验证"确实在流式推"、miniflare/workerd 上 POST + GET + waitUntil、D2 `onEvent`（逐条按 seq 且与日志同引用、带 principal / request、补发与 GET 重连不调、同步抛 / 异步拒都只告警一次且 run 照常、异步钩子不挡 SSE 但 result 帧与名额释放等观测链） |

## 3 核心流程

**入口分发**（`createAgentHandler` 返回的闭包）

1. `await options.principal?.(request)` —— 在读 body **之前**跑，所以钩子里不能读 body（会把流抢走）。抛出的 `Response` 原样返回，其它异常照常冒泡。
2. `request.method` 分发到 `handleGet` / `handlePost`，其余方法 405 并带 `allow: GET, POST`。`POST { sessionId, stop: true }` 在 `handlePost` 里解析后转 `handleStop`（见下）。

**POST：起一个 run**（`handlePost`）

1. 按字节上限读请求体（`readBodyText`，`maxBodyBytes` 缺省 16 MiB，2026-11-30 H7）：`Content-Length` 是纯数字且超限即 413 `payload_too_large`、一个字节都不读；没有 / 不是纯数字 / 撒谎时边读边数，数过上限即 `reader.cancel()`（不 await，挂住的来源不拖住 413）回 413。读满再 UTF-8 解码 + `JSON.parse`：解析失败或读流出错 → 400 `bad_request`（与此前 `request.json()` 同一文案）。
2. `parseBody` 只做壳校验：请求体必须是非数组对象；`sessionId` 过 `isValidSessionId`；`lastSeq` 非负整数；`input` 是字符串 / 数组 / 带 `type`+`payload` 的对象；`decisions` 每项含 `toolCallId`+`approved`+`by`（`sessionId` 可选，给子代理会话的结论，见 core `SubagentInterruption`；同样过 `isValidSessionId`）；同一调用（按会话范围：不带 / 等于本会话的算一组）只许一条结论，否则 400；非空 `decisions` 必须带 `resume`，否则 400（BUG-261105-2）；`resume` 是对象；`stop` 只能是字面 `true`、必须带 `sessionId`、不能与 input / resume / decisions 同时出现。`resume` 的形状与签名留给 core 的 `validateResume`。
3. `sessionId = body.sessionId ?? newSessionId()`（缺省 `uuidv7()`）。
4. `denyBySessionAuthz({ sessionId, principal, request, method:"POST", isNew: body.sessionId === undefined, decisions })`，`decisions` 是请求里结论的冻结副本（数组与每条都冻结，钩子改不动 run 与审计字段），没有时传冻结的空数组 `NO_DECISIONS`（GET / STOP 也传它） —— 排在 `readTimeline` / `validateResume` 之前，因为那两步已经在读这条会话的日志了。
5. 预校验分支：只有 `body.resume !== undefined`、`decisions` 非空、或 `input` 是草稿三者之一成立时才进。里面依次 `readTimeline(log, sessionId, { registry })` → （有 resume 时）`validateResume`，其 `configHash` 用 `computeConfigHash({ model, ...(await resolveSocketContributions(agent)) })` 算（P1 起 async），与 `runLoop` 起步同一份算法，并传 `model` 与 `contributions.tools` 走 D4 收窄比对 → `decisions` 调 core 真源 `assertDecisionsAwaitApproval`（与 runLoop 同一函数，BUG-261125-1）：没带或等于本会话的必须指向正在等审批的调用（pending、有 approval_request、无结论），否则抛 `RunStateError("unknown_tool_call")`；带别的会话 id（子代理）的不校验、原样下传给 asTool → `checkInput(body.input, timeline, pending, contributions.tools)`。`RunStateError` 一律翻成 409 + 其 `code`；例外是本进程此刻正有该会话的 run（预校验读的是一条正在前进的日志），改回 409 `run_in_progress`（与撞名额同一形状、带会话头）。
6. `checkInput` 是面向网络的第一道白名单（循环层 `inputDrafts` 是第二道）：字符串 / `undefined` 直接放行；数组已在 `parseBody` 里无条件经 `rebuildContentParts` 重建成内容片段（非空、只 text / image / video / audio、只留该类型字段，图片 mime 直接调 core `isSupportedImageMime`，视频音频的 mime 前缀与 `durationSec` 与 core `isContentPart` 同口径、跨包用例锁住，不合规 400），草稿数组不经 HTTP；草稿只放行两种，且壳字段一律由服务端定 ——
   - `core.user_message`：只取 `payload.content`（须过 `isContentParts`），`actor` 固定 `user`；
   - `core.tool_result`：`toolCallId` 必须在 pending 里（否则 409 `unknown_tool_call`），对应工具必须是客户端工具（`!tool.execute` 或 `tool.side === "client"`，否则 400），且不在等审批（core `awaitingOf` 判为 `approval` 的回 409 `approval_pending`——在等审批时回填会绕过审批，结论只能经 `decisions` 交、`authorizeSession` 才看得见），且已走过判定（`clientCallsJudged`：会话最后一条 run 标记须是非停止、不带 note 的 run_paused，否则 409 `call_not_evaluated`——宿主中止后批里排在后面的调用没走过 beforeTool / 审批，也没有 approval_request），`name` / `parentId` / `provenance` 取自 tool_call，客户端只能决定 `content` 与 `isError`；
   - 其余类型一律 400 —— 一条伪造的 `approval_decision(approved=true)` 就能让 pending 调用免审批执行。
7. `await runs.create(sessionId)` 占名额，撞上已有 run 抛 `RunConflictError` → 409 `run_in_progress`（这一条**带 `X-Reins-Session` 头**）。缺省 `InMemoryRunRegistry` 只看本进程；`leasedRunRegistry` 还要问一次 `RunLease`（acquire 失败同样 409，文案说明在别的实例；存储不可用照常抛出）。
8. `ctx?.waitUntil?.(run.done)`，让 Workers 不在响应结束时回收后台 run。
9. `openStream({ sessionId, fromSeq: (body.lastSeq ?? 0) + 1, log, run, begin, starter: true })`。`begin` 里才真正 `runLoop({ ...agent, sessionId, signal, input?, resume?, decisions?, principal?, onDelta? })` 并交给 `run.drive(gen)`。

**GET：重连补发**（`handleGet`）

1. `?sessionId` 缺失或空 → 400；不过 `SESSION_ID_RE` → 400（query 同样是客户端输入）。
2. `denyBySessionAuthz(..., method:"GET", isNew:false)` —— GET 拿到 sessionId 就能补发整条时间线，这里是唯一关口。
3. `lastSeqOf`：`Last-Event-ID` 请求头优先于 `?lastSeq`（重连时浏览器自动带、更新），非负整数校验不过 → 400。
4. `runs.get(sessionId)` 命中就把正在跑的 run 挂上；`starter: false`，所以这条连接断开不会影响 run。

**流的内部**（`openStream`，POST / GET 共用）

1. `makeEncoder()` 每条流一个编码器实例（编码器可有状态，多流并发必须隔离）；`heartbeatMs > 0` 时起一个 `setInterval` 定期写 `": ping"`。
2. `pump()`：有 run 就**先 subscribe 再补发**，补发期间 run 推出的信号先攒在 `Channel` 里。
3. `fromSeq = Math.min(plan.fromSeq, tailSeq + 1)` —— 客户端报的 lastSeq 超过日志末尾（换了会话、存储被清）就钳到末尾，否则之后的实时事件会被当成"已补发过"静默丢掉。
4. `start` 帧（`sessionId` / `fromSeq` / `live`）→ `readEvents(log, sessionId, { registry, fromSeq })` 逐条 `event` 帧（`replay: true`），记录 `maxSeq`。
5. 无 run：`resumableTailState` 再取一次日志末尾，末尾 seq 等于 `maxSeq` 且 `pausedStateOf` 有值（零补发时从 tail 读出，只对 `run_paused` 过注册表，读不出也只是不给，免得已追平的客户端撞未登记 ext.* 变成 error 帧）才给 state；`end` 帧带 `lastSeq` 与可选 `state` 后关闭。复核放在补发之后：读完之后又落了事件（别处续跑、停止收尾）就不给，end 的 `lastSeq` 与 `state` 永远说同一刻（AdRate 建议 8）。
6. 有 run：`begun = true`、`plan.begin?.()` 起跑 —— 补发期间客户端就算走了也照跑。先 `sub.drain()` 把攒下的信号推出（`seq <= maxSeq` 的事件跳过，delta 全部丢弃），再 `for await` 实时转发；收到 `result` 或 `error` 即收尾关闭。**增量闸门** `dropDeltas`：非发起者的流（GET 中途挂上）起步就关着，drain 里丢过 delta 也关上，任一事件信号（含去重跳过的）到达即打开——挂上那一刻正在流的块前半截没收到，后半截不能转发（客户端会拿到截断的块，AG-UI 编码器也对不上内容）；降级层整次响应流完才提交，下一个事件之后的增量必定属于新响应、从头完整。代价是挂上那次响应没有流式效果。发起者（POST）从头看起，起步开着（2026-11-06，AdRate 建议 9 审查补漏）。
7. `pump()` 抛错（补发读日志失败等）→ `error` 帧 + 关闭；若本连接是发起者且 run 还没开跑，`run.abandon(code, message)` 把名额还回去，否则这条会话会永久 409。
8. `cancel()`（客户端断开）：清心跳、退订；发起者 + `onDisconnect === "abort"` 时 `run.controller.abort()`（还没开跑也没关系，`runLoop` 拿到的是已中止的 signal → `paused(host)`）。缺省 `"continue"`，run 跑完为止。
9. **旁路观测**（D2，`observed`）：设了 `options.onEvent` 时，`begin()` 把 `runLoop` 的生成器包一层再交给 `run.drive`。每条事件先 yield（由 `drive` 广播给 SSE 订阅者）再调钩子，钩子的返回值按事件顺序 `then` 成一条链但不 await 就拉下一条；生成器 `finally` 里 `await chain`，所以 `drive` 的 `finish`（result 帧、`run.done`）排在最后一次观测之后。钩子 throw / reject 进同一个 catch → `options.warn`（缺省 console.warn），一次 run 只报一次。补发走 `readEvents`，不经这层。

**帧与响应头**

- 缺省 `rawEncoder`：时间线事件帧**不带 `event` 名**（落 `EventSource.onmessage`）、`id:` = `event.seq`；控制项带 event 名 `start` / `delta` / `result` / `end` / `error`，只监听 `onmessage` 的客户端自然看不到。换 `options.encode` 即整套替换（`aguiEncoding()` 见 `@reinsjs/ui-agui`）。
- 所有 SSE 响应带 `SSE_HEADERS` + `X-Reins-Session`（常量 `SESSION_HEADER = "x-reins-session"`），客户端不必等 `start` 帧就能拿到会话 id。

**错误码表**

| 码 | error | 触发点 |
| --- | --- | --- |
| 400 | `bad_request` | 请求体不是合法 JSON；`parseBody` 任一壳校验不过；sessionId 越界字符（GET query / POST body 两条路）；GET 缺 `sessionId`；`lastSeq` 不是非负整数；input 草稿类型不在白名单 / content 形状不对 / 想回填服务端工具的结果 |
| 404 | `not_found` | `authorizeSession` 没有显式返回 `true`（`false` 或 `undefined`）。刻意不用 403 |
| 202 | `queued` | 开 `midRunInput` 时投递进本进程正在跑的 run（JSON，带 `X-Reins-Session`） |
| 429 | `mailbox_full` | 投递时该 run 已有 16 条未写入（带 `X-Reins-Session`） |
| 405 | `method_not_allowed` | GET / POST 之外的方法，带 `allow` 头 |
| 409 | `unknown_tool_call` | `decisions` 指向的调用不在等审批（不在 pending、没有 approval_request 或已有结论），或 `tool_result` 草稿指向的调用不在 pending 里 |
| 409 | `approval_pending` | `tool_result` 草稿回填的客户端工具调用还在等审批 |
| 409 | `call_not_evaluated` | `tool_result` 草稿回填时上一个 run 不是单纯等外部答复的暂停（宿主中止、预算 / Socket 暂停、error 等），调用可能没走过判定；先不带 input 续跑 |
| 409 | `RunStateError.code` | `validateResume` 不过（会话不符、state 被篡改、密钥不同、配置漂移等），码由 core 给 |
| 409 | `run_in_progress` | 同一会话已有 run 在本进程跑，或（`leasedRunRegistry`）租约被别的实例持有且未过期；EventLog 的 `seq_conflict` 仍是最后一道闸 |
| 200 + `error` 帧 | — | 流已经开了才出的错（补发读日志失败、run 在写第一条日志前失败）。日志里已有的 `core.error` 仍以 `event` 帧推出 |
| 抛出的 `Response` | 宿主自定 | `principal` 与 `authorizeSession` 抛 `Response` 一律原样返回 |

**进行中投递**（`midRunInput`，2026-11-06）

1. 位置：`denyBySessionAuthz`（POST、isNew=false）之后、续跑预校验之前。条件：开关开、带 `sessionId`、input 是用户消息形态、无 `resume` / `decisions`（含空数组）。
2. `userMessageDraft(input, deliveryId ?? uuidv7())` 重建草稿，不合规 400（先 400 后 409，与普通路径同序）。
3. `deliver` 整段同步：`runs.get` → `mailboxes`（handler.ts 模块级 WeakMap，共用 `runs` 的各 handler 共享）→ 未关、未中止、`principal?.id` 等于发起人 → `offer`：已见过回 202（幂等）、满 16 条 429 `mailbox_full`、否则入箱回 202 `QueuedResponse`。任一条件不满足返回 undefined，落回普通路径。
4. 普通路径：带 `deliveryId` 时起步 input 换成带 provenance 的草稿；`runs.create` 之后同步 `openMailbox`（起步的 deliveryId 记为见过，`onFinish` 关箱）；`begin` 给 `runLoop` 传 `pullInput: () => mailbox.snapshot()`，生成器经 `claiming` 包一层再进 `observed`。

**停止**（`handleStop`，2026-11-05）

1. `denyBySessionAuthz(..., method:"STOP", isNew:false)`；只认 "POST" 放行写的宿主因此拒掉停止（fail-closed）。
2. 本进程有 run（`runs.get`）→ `controller.abort(new RunStop())`，立即回 200 `{ status: "stopping", sessionId }`，不等 `run.done`；结果帧照常从原流推出。
3. 没有 run：日志无 pending → 200 `{ status: "idle" }`；有 pending → 用预先 abort(RunStop) 的 controller `runs.create`（409 照常）→ `waitUntil(run.done)` → 自己 `drive(runLoop(...))`（同样经 `observed` 包 onEvent）→ 200 `stopping`。收尾 run 在一轮开头即暂停，只收尾不问模型。

## 4 核心设计决策

- **POST 请求体上限由库管，缺省 16 MiB**（2026-11-30，全量开放前加固 H7）— 单实例部署时一个超大 POST 能撑爆整个进程、影响所有会话，不是"人工恢复一杯咖啡"的量级。判据始终是真正读到的字节，`Content-Length` 只用来提前拒（超了不读）；不信它偏小的声明。16 MiB 的依据：图片走 blob 引用时正文很小、内联十来张也够，Anthropic 单请求上限 32MB 之外的本来也送不出去。宿主可传更大或 `Infinity`。`principal` 钩子在它之前、`authorizeSession` 在它之后（读 body 才知道 sessionId）。

- **进行中投递：handler 内存信箱，取出不删、写入才删**（2026-11-06）— 取舍见全景图「核心设计决策 · 服务端」同名条目；盘点只记实现约束：信箱挂模块级 WeakMap 不上 `ActiveRun`（公开形状、宿主自建登记表也构造它），共用 `runs` 的任一开了 `midRunInput` 的 handler 都能投递（AdRate 建议 7：按请求新建 handler 的宿主靠这个），表别挪回 handler 闭包；`deliver` 不能有 await。

- **T12 缺省推原始时间线事件，AG-UI 只是可插编码器** — SSE 的 `id:` 直接用事件 `seq`，控制帧不带 id，所以 `Last-Event-ID` 永远指向真实事件。理由是宪法二：时间线是唯一真源，前端协议只是翻译，server 不该绑死一种。边界：编码器与请求体形状 DECISIONS 标注"发布前可调"。
- **T12 重连补发零额外状态** — 客户端记住最后一个 `id`，服务端从 EventLog 读 `(lastSeq, 末尾]`。不需要 Redis、不需要消息队列。边界：只在 EventLog 里的东西补得回来，`delta` 补不回（补发期间攒下的 delta 直接丢弃，因为它们所属的内容块要么已在补发里完整出现，要么不久后会完整到达；同一块随后的 delta 也由增量闸门挡掉，不转发半截块）。
- **T12 POST 先补发再起 run，GET 先订阅再补发** — 两条路都保证"补发的和实时的不重不漏"：POST 的 run 在补发完成后才 `begin()`，GET 靠 `maxSeq` 去重。
- **T12 / D4 同会话同时只允许一个 run** — 缺省 `InMemoryRunRegistry` 只管本进程；多实例部署用 `leasedRunRegistry(store.runLease)`（`createAgent` 见 `store.runLease` 自动装）。租约语义放 server 一份（心跳、丢租约中止、失败告警是登记表的行为，与数据库无关），store 只做三条语句；`get` 刻意不跨进程（转发别的实例的事件流要引入消息通道，不值，补发本就从日志读）；丢租约后 abort 是"少浪费一次模型调用"，正确性仍靠 EventLog 的 `seq_conflict`。`ActiveRun.onFinish` 同步启动、`done` 等异步部分，是为了删项立刻生效而 Workers `waitUntil` 又覆盖到 release。
- **T12 发起者断开缺省不中止 run** — `onDisconnect: "continue"`，理由是"模型的工作不应因用户关掉标签页而丢"，重连带 lastSeq 即接上；Workers 靠 `ctx.waitUntil(run.done)` 不被回收。想要旧行为传 `"abort"` → `paused(host)`。
- **T12 resume / decisions 开流前预校验** — 目的只是把 409 提前给出来，"4xx 比 200 + error 帧对客户端友好"。**fail-closed 不靠这里**：循环内部照旧再校验一次。边界：预校验的 `configHash` 必须与循环同一份算法 —— B6 修过的坑，只用宿主工具算会让装了任何带静态贡献的 Socket（compact / memory）的会话续跑时误判配置漂移而 409。
- **R6 鉴权拆两层，`authorizeSession` fail-closed 且拒绝回 404** — `principal(request)` 只解析"谁在问"，`authorizeSession({sessionId, principal, request, method, isNew, decisions})` 决定"他能碰哪条会话"，在解析出 sessionId 之后、读写该会话任何日志之前调用。为什么不合成一个：POST 的 sessionId 在**请求体**里，宿主想在 `principal` 里判归属就得 `clone()` 读 body 而 handler 随后还要再读一次 —— 对 POST 来说宿主做不到。只有显式 `true` 放行，`undefined`（漏写 `return`）与 `false` 一样拒，因为"漏写该当场锁死而不是安静放行"；用 404 而非 403 是因为 403 等于确认这条会话存在，与外溢 blob "未被引用的 id 一律当不存在"同一规则。**边界：不设这个钩子时 handler 不做任何会话归属检查**（缺省不检查而非默认拒绝，是因为单租户与本地开发是主流用法），多租户宿主必须设它，README Security notes 明示。
- **R6 顺带：`SESSION_ID_RE = /^[\x21-\x7e]+$/`**（2026-12-07 起正则本体在 core `events/session-id.ts`，server 导入、只用正则不加长度限制）— sessionId 要回写进 `X-Reins-Session` 头，越界值会让 `new Response(...)` 抛 TypeError 冒出 handler，把一个该 400 的请求变成 500（实测中文 / emoji / CRLF / 裸 LF / NUL / 空格全中）。**CRLF 被 Response 构造器挡住，不构成注入漏洞**。取比运行时真实边界（latin1）更严：`é` 实测能过也照拒 —— 一句"可打印 ASCII 不含空格"说得清、各处一致，且 header 值首尾空格会被 trim 会让回写值与传入值不是同一字符串。边界：uuid / nanoid / hex / `user:42/sess-7` 一律通过；放宽只需改一条正则。
- **上线前审查：input 草稿两道白名单，server 层更严** — 网络端点原样接受任何草稿是实测过的洞（伪造 `approval_decision(approved=true)` 让 pending 调用免审批执行，伪造 `system_note` 带 system 信任，伪造 `compaction` 能藏历史）。审批结论只能走 `decisions`（走 T10 校验）。分两层是因为循环在进程内也可能被宿主拿不可信输入直接调用。
- **`encode` 是按流的工厂而不是编码器本身** — AG-UI 编码器要把流式增量与随后的完整事件接成同一条消息，是有状态的；多条流会并发交错，状态必须按流隔离。
- **补发与预校验读日志都经注册表升级（P9）** — `readEvents` / `readTimeline` 都传 `agent.registry ?? createCoreRegistry()`，让流里的事件形状与循环看到的一致；宿主有 `ext.*` 事件时在 definition 里给自己的注册表。
- **D2 `onEvent` 是消费者侧的旁路，不进 `runLoop`** — `runLoop` 是可整个复制的普通生成器，"观测"本就是消费者拿到每条 yield 这件事；进程内 `agent.run()` 的宿主 `for await` 就是观测，只有 HTTP 路径的消费者是 handler 自己，才需要一个口子。三条边界都是为"旁路"二字：只 live 不 replay（否则同一事件观测两次）、先广播再调钩子且不等它（观测者慢不拖模型）、出错只告警不上抛（观测者挂了不该让模型的工作跟着挂）。唯一等它的地方是 run 收尾——不等的话 Workers 的 `waitUntil(run.done)` 覆盖不到观测者最后一次写入。钩子拿到的是日志里同一个对象的引用，改它改不了日志，只会让 SSE 与日志不一致，文档明说"只观测不改"。
- **`./node` 子路径是唯一允许 `node:*` 的位置** — 主入口保持纯 Web 标准（工程硬约束）。Hono / TanStack Start / Fastify 自带同类适配，这十几行只给"只想 `node server.ts` 跑起来"的人。
