# @reinsjs/tools-mcp 模块盘点

> 依据 2026-09-10 的 `packages/tools-mcp/src/` 源码写成（任务 P1）。规格在 `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §10，决策在 `docs/archive/2026-10-30-决策日志DECISIONS-0.1至0.4.md` 2026-09-10 的 MCP 三行。2026-11-19 补按调用选凭据（`route`，AdRate 建议 14，方案 `implementation-plans/2026-11-19-MCP按调用选凭据.md`）。2026-11-25 全库审查修复：HTTP 会话失效（404）作废重建、改写名去撞名、标签缺省不含密钥、无 route 的重建握手中止也说"没发出"。2026-12-24 起两代协议都能连（方案 `implementation-plans/2026-12-24-MCP新版协议兼容.md`）。

## 架构概览

把一台 MCP 服务器接成 reins 的**一个 Socket**。形状刻意最小：只用 Socket 的静态贡献 `tools`（异步函数），一个钩子都不挂 —— run 起步 `tools/list` 一次翻成 `Tool[]`，`execute` 就是 `tools/call`。其余全部交给既有机制：spill 在 afterTool 外溢大结果、approval 在 beforeTool 按 risk 问人、budget 计数、循环把抛错记成 `tool_result(isError)`。服务器不需要知道 reins（P3）。

依赖只有两个：`@reinsjs/core`（workspace）与官方 `@modelcontextprotocol/client@2.6.0`（pin 精确版本）。MCP SDK 的类型**不出本包**：对外只有 reins 的 `Tool` / `Socket` 和本包几个纯数据形状（`McpToolInfo`、`McpToolAnnotations`、`McpTransport`）。

两个入口：
- `@reinsjs/tools-mcp`（主入口）：`mcpTools()`、`httpTransport()`（Streamable HTTP）与翻译纯函数。零 `node:*`；官方 client 主入口实测也零 `node:*`（靠 `_shims` 条件导出在 workerd 选 cf-worker 校验器、Node 选 Ajv）。最严档 workerd（2023 compat date、无 `nodejs_compat`）实测 list + call 通过。
- `@reinsjs/tools-mcp/node`：`stdioTransport()`，起子进程。只有这里牵进 `node:process` / `node:stream` / `cross-spawn`。

```
mcpTools({ transport, route? })           ── Socket { name: "mcp:<label>", tools: async () => Tool[], close(), evict(key) }
   │ tools()（每次 run 起步）                      │
   ▼                                              ▼ Tool.execute(args, ctx)
McpConnection.listTools() ──▶ toToolInfo ──▶ toTool（modelToolNames 去撞名 / riskOf）      McpConnection.callTool() ──▶ toContentParts
   │ ensure()：懒连、复用、断了（onclose、HTTP 404 会话失效、-32022 不收这个版本）下次需要时按配方重建一次
   ▼
handshake()：transport.create() → Client.connect（2025 版 initialize）──被明确拒绝──▶ 新的 create() + Client（auto 协商）

配了 route：execute ──▶ route.keyOf(call, ctx) ──▶ RoutePool.acquire(key)（没有就 transportFor(key) → 新 McpConnection）──▶ callTool ──▶ release
          tools/list 仍只走 transport（目录连接）
```

## 文件清单

| 文件路径 | 职责 |
| --- | --- |
| `packages/tools-mcp/package.json` | `@reinsjs/tools-mcp`，exports `.` 与 `./node`；依赖 `@reinsjs/core` + `@modelcontextprotocol/client` 2.6.0（精确）；devDeps 官方 server、zod、brain（测试用） |
| `packages/tools-mcp/tsup.config.ts` | 两个入口，`removeNodeProtocol: false`，dts 清 paths |
| `packages/tools-mcp/README.md` | 对外说明（英文）：用法、按 run 绑定、注解映射、连接生命周期、免重启原理与漂移三选一、网关型服务器审批配方、大而平工具表配方（只读 → `lazy` 进 lazy-tools 菜单、业务错误信封转 isError，2026-09-22）、一台服务器多份凭据（`route`，2026-11-19）、上游实测 |
| `packages/tools-mcp/src/index.ts` | 主入口门面：`mcpTools`、`ROUTE_NOT_SENT_TEXT`、`httpTransport`、翻译纯函数、公开类型 |
| `packages/tools-mcp/src/types.ts` | `McpToolInfo` / `McpToolAnnotations`（纯数据）、`McpTransport`（配方：`kind` / `label` / `create(): unknown`）、`McpAuth`（`token()` / `onUnauthorized?()`，结构兼容 SDK 的 `AuthProvider` 但不引用其类型）、`McpToolsOptions`（含 `route?`）、`McpRoute`（`keyOf(call, ctx)` / `transportFor(key)`）、`McpRoutedCall`、`McpToolsSocket`（Socket + `close()` + `evict(key)`）、`McpToolsError` |
| `packages/tools-mcp/src/mcp-tools.ts` | `mcpTools(options): McpToolsSocket`：`tools` 异步贡献（list → `modelToolNames` 定全表模型侧名字 → 翻译 → `override` → 去掉 `false`；改写与撞名分别告警，按"原名 → 改写名"去重；模型侧名字已被 `setup.tools` 里先到的工具占用（宿主、排在前面的 Socket 如 brain 的 fetch_blob）时按名字告警一次并建议 `prefix`——core 先到者赢、这件到不了模型，全库审查 #51）；`optional` 决定 list 失败是抛还是空表 + 告警一次；`execute` = `callTool` + `toContentParts`，`isError` 直通；execute 分"发出前"（有无 route 都有：route 时 keyOf 校验非空字符串、`RoutePool.acquire`；然后 `ready(ctx.signal)` 握手——断线后重建也在这里，中止即放手；任一步出错或已中止返回 `ROUTE_NOT_SENT_TEXT` 而不抛）与"发出"（route 时在途计数包住 callTool）两段；`close` 连池一起关 |
| `packages/tools-mcp/src/route-pool.ts` | `RoutePool`：键 → `McpConnection`。`acquire` 同步（取项与在途 +1 之间无 await）、`transportFor` 返回值校验后才入池；`evict` 先移出、记进 draining、等在途归零再关（SDK `close()` 会掐断在途 fetch）；`closeAll` 收摊不等在途，连 draining 一起关；`kindOf` 给报错文案的 got |
| `packages/tools-mcp/src/connection.ts` | `McpConnection`：`ensure()` 懒建 / 并发合流 / `onclose` 清引用 / 下次需要时重建；`handshake` 先旧握手、被明确拒绝（`isRejectedHandshake`）再用 SDK `auto` 协商一次，结果记在 `modern`（2026-12-24）；HTTP 404（有状态服务器会话失效，SDK 不触发 onclose）或 `-32022`（服务器不再收这个协议版本）由 `isConnectionStale` 判、经 `track` 认出后 `discard` 作废——只清引用，旧 Client 按在途数等归零再关（不掐断同连接上的其它调用，与 `RoutePool.evict` 同一不变式）；`listTools`（`cacheMode: "bypass"`，绕过 SDK 列表缓存；撞 404 在同一次调用里重握手再 list 一次）；`callTool`（timeout + 总预算 + signal + 本 run 的 `inputSchema`；撞失效只作废、照常抛、不重发；服务器要求补充信息的错误由 `inputRequiredText` 换成给模型看的话）；`close`（建连进行中调用：取消这次握手、等它收尾，还在等的调用方拿到"was closed while connecting"；先取走 `this.client` 再等，期间新来的调用自己开的连接不归它关；连同已作废等关的旧 Client 一起关）；`ready(signal?)`（只握手，route 把握手放进发出前一段，2026-11-19；2026-11-30 起带 `ctx.signal`，中止即放手）。中止（2026-11-30，BUG-261125-2）：`listTools(signal)` 把 signal 传给握手与 `tools/list`；进行中的握手是 `PendingConnect { promise, controller, waiters, pinned }`，被并发调用方共用，只有全部带 signal 的等待者都放手且没有不带 signal 的等待者才取消，取消即从缓存摘掉 |
| `packages/tools-mcp/src/translate.ts` | 纯函数：`modelToolName`（单个名字：前缀 + 非法字符改写 + 截 64，不知道撞名）、`modelToolNames`（一台服务器全表：合规原名先占名，改写过的按原名码元序依次取名、被占追加 `_2`、`_3`…且仍 ≤ 64；不公开导出，宿主要实际名字看 `override` 收到的 `tool.name`）、`riskOf`（readOnly → low，destructive → high，其余 medium）、`toToolInfo`（声明 → 纯数据，形状不对抛错）、`toContentParts`（text / image / audio 原样（audio 须 `audio/*` mime；image 块与 `image/*` 二进制 resource 的 mime 调 core `isSupportedImageMime`，不在白名单换成 core `unsupportedImageText`，BUG-261125-1）；二进制 resource 按 mime 前缀成 image / video / audio 片段（MCP 没有 video 块、也没有时长），其余二进制与 resource_link → 说明文字；文本 resource 带 uri 头；空 content 用 structuredContent） |
| `packages/tools-mcp/src/label.ts` | `transportLabel(label, fallback)`：传输标签唯一出口，宿主显式给的优先（须非空字符串，构造期校验），否则用配方算出的不含密钥的缺省值 |
| `packages/tools-mcp/src/http.ts` | `httpTransport({ url, headers?, auth?, fetch?, requestInit?, label? })`：标签缺省只留 origin（路径与查询串都可能带密钥，标签会进报错、tool_result 与日志），`label` 显式覆盖；`auth` 包一层交给 SDK 的 `authProvider`（我们的签名收 `MaybePromise`），与 `headers.Authorization` 互斥、构造期即拒 |
| `packages/tools-mcp/src/node.ts` | `stdioTransport({ command, args?, env?, cwd?, stderr?, label? })`，`/node` 子路径；标签缺省只留 `command`（参数里常有 `--api-key`），`label` 显式覆盖 |
| `packages/tools-mcp/src/test-utils.ts` | 测试夹具：四个工具（echo 只读 / drop_table 破坏性 / flaky 按需 isError / big 大结果）的内存 McpServer，`transport.create()` 每次造新 linked pair，可 `down` 模拟服务器死掉；`unresponsive`（2026-11-30）是同一台服务器"连得上但不回应"的版本：`hang: "handshake"` 时服务端那一半不接上（initialize 排队无回音，`release()` 放行）、`"list"` 时吞掉 `tools/list` 请求，`creates` 记 create 次数 |
| `packages/tools-mcp/src/connection.test.ts` | 握手时限（到点报错、慢启动、signal 先到、缺省 60000）。`McpConnection.close` 边界：建连进行中 close 取消握手、不漏连接、之后重建；建连失败时 close 不抛；空操作。中止（BUG-261125-2）：握手挂住时中止立即拒绝、握手被取消不缓存、下次重新 create 且成功；共用握手一个中止不连累另一个（放行后另一个拿到连接）、全部放手才取消；不带 signal 的等待者在时不取消；`tools/list` 挂住时中止立即拒绝、连接复用；起步前已中止不建连 |
| `packages/tools-mcp/src/negotiation.test.ts` | 两代协议（2026-12-24）：只收新版的 HTTP / stdio 服务列表 + 调用、协商结果的记住与清除、各种拒绝 `initialize` 的错误；新旧都收与四种不规矩的旧服务（500 / HTML / 202 / 不回应）不受影响；不该协商的失败只建一次传输；两次都失败的报错与脱敏；探测挂住时到点结束、握手挂住时 close 与中止（HTTP、stdio 无残留子进程）、close 收尾期间新调用建的连接不被误关、共用握手、被拒同刻中止；连接期间换成只收新版；参数头（含 `route`）；`outputSchema` 不符照常返回；补充信息三种错误与总时长 |
| `packages/tools-mcp/src/translate.test.ts` | 纯函数用例：名字改写、全表去撞名（合规原名优先、`_N` 后缀、截断让位、不随列出顺序变）、风险档、声明解析、七种内容块翻译 |
| `packages/tools-mcp/src/mcp-tools.test.ts` | 端到端（内存传输 × runLoop）：list 翻译与懒连复用、prefix / override / 改名告警、改写后撞名（两件都在表里各调各的、告警说明撞了谁）、isError 直通、服务器删工具后调用 → isError、服务器死掉 → isError 且回来后重建、连接断而服务器在 → 同 run 内重建、断线后重建握手期间被中止（握手成功 / 重建失败两种）落"没发出"不是"结果未知"、run 中 listChanged 不改本 run 表且下次 run 出说明、暂停中换表 → `config_mismatch` / `allowConfigDrift` 放行且出说明、× spill × approval 同装、起步连不上 fail-closed / optional；起步接中止（BUG-261125-2）：握手 / tools/list 不回应时中止 → run 及时暂停、optional 不告警，服务器恢复后下一个 run 正常拿到工具（握手被取消的重新 create、list 被中止的复用连接）；用户停止落在起步握手里照常收尾 pending |
| `packages/tools-mcp/src/readonly-lazy.recipe.test.ts` | 大而平工具表配方的可执行版本（与 README 逐字一致）：`override` 只留 `readOnlyHint` 工具并标 `lazy: true`、`withBusinessErrors` 把 `{code≠0}` 成功结果翻成 isError；用例 ① mcpTools 在前 + lazyTools 在后（菜单只列只读、首轮只有 tool_find、取回后可调、写工具是未知工具、trust=system）② 反面：顺序反了退化为全表下发 + 两处告警 ③ 纯函数边界 |
| `packages/tools-mcp/src/route.test.ts` | `route` 机制（真 Streamable HTTP + 记录令牌的 fetch 垫片）：按入参路由与目录连接只做 list、keyOf 抛错 / 不合规不发出不回退、发出前四个阶段中止都落"没发出"、transportFor 坏不入池、并发首调用一条连接、按键 401、evict 与在途（含漏关检测）、evict 等待中 close、close、审批续跑才路由、两个 principal 并发、override 组合、构造期校验 |
| `packages/tools-mcp/src/multi-credential.recipe.test.ts` | 多凭据配方的可执行版本（与 README 逐字一致）：按 `advertiser_id` / `bc_id` 路由、网关 `tool_execute` 取 `params` 里的账户、只有白名单工具走目录身份、认不出账户 / 无身份可用 / 多账户跨身份都拒绝、授权点拿 principal |
| `packages/tools-mcp/src/http.test.ts` | Streamable HTTP 走 `createMcpHandler().fetch`：list + call、鉴权头、标签缺省只留 origin 与显式 `label`、第二个客户端先后初始化；有状态服务器（按 `mcp-session-id` 路由、未知会话回 404）：`tools/list` 撞 404 同次重握手、`tools/call` 撞 404 是 isError 且服务器只执行一次、一个调用在途时另一个撞 404 在途那个照常拿到结果 |
| `packages/tools-mcp/src/node.test.ts` | stdio：起 `test-fixtures/stdio-server.mjs` 子进程 list + call；标签缺省只留命令、不含参数里的密钥 |
| `packages/tools-mcp/test-fixtures/stdio-server.mjs` | 测试用 stdio MCP 服务器（一个 echo 工具） |
| `packages/tools-mcp/test-fixtures/stdio-modern-server.mjs` | 同上，只收 2026-07-28 版协议 |
| `packages/tools-mcp/test-fixtures/stdio-hanging-probe.mjs` | 拒绝 `initialize`（`argv[3]` 为 `silent` 时不回应）、对协商探测不回应的 stdio 进程，把 pid 与收到的方法写进文件，供查残留子进程 |

## 核心流程

### 一、run 起步：静态贡献解析里 `tools/list`

1. `resolveSocketContributions`（core，P1 起 **async**）按注册顺序 `await` 每个 Socket 的 `tools`；本 Socket 的 `tools()` 调 `McpConnection.listTools(setup.signal)`（signal 只有 runLoop 起步给，server 预校验与 TanStack 适配器不给，2026-11-30 BUG-261125-2）。
2. `ensure(signal)`：有活连接直接用；已中止即以 `signal.reason` 拒绝、不建连；正在连就等同一次握手（`PendingConnect`）；没有（首次，或上次 `onclose` / 作废清掉了）就 `handshake(握手自己的 controller.signal)`：先 2025 版 `initialize`；服务器回了话明确拒绝（任何 JSON-RPC 错误，或 4xx 但不含 401 / 403 / 407 / 408 / 429）才换新的 Client 与传输、用 SDK `auto` 再连一次；上次协商出新版的直接走 `auto`，失败则清掉记录、下次从旧握手开始。失败抛 `McpToolsError`，两次都失败时两段错误都写上。握手被并发调用方共用，所以不拿某一个调用方的 signal 去掐：带 signal 的等待者被中止时各自立即拒绝、计数减一，**所有**等待者都放手且没有不带 signal 的等待者（`pinned`）时才取消握手，并立刻从缓存摘掉（紧接着来的调用方开新握手，不撞这次注定失败的）；握手结束（成功 / 失败 / 取消）都从缓存摘掉，取消那一刻恰好完成的连接没人认领、直接关。旧握手里 `connect` 第二参是 RequestOptions，signal 落到 `initialize` 请求上，中止时 SDK 自己 close 那个 Client；协商的 `server/discover` 探测不看 signal，由我们在中止时关掉这次的传输。每个握手请求的超时是 `connectTimeoutMs`（缺省 60 秒，本包常量 `DEFAULT_CONNECT_TIMEOUT_MS`），两条路都传。
3. `client.listTools({}, { cacheMode: "bypass", signal })`：中止时以 `signal.reason` 原样抛（不包成"tools/list 失败"），`tools()` 见 signal 已中止即原样抛——不当"服务器不可用"、`optional` 也不告警不吞成空表；被中止的 list 不作废连接，下一次复用。SDK 会翻完分页；bypass 缓存是因为每次 run 要的就是服务器此刻的表。撞 HTTP 404（有状态服务器重启或会话过期）或 `-32022`（服务升级成只收新版）时作废旧连接、在同一次调用里重新握手再 list 一次（只读，重放无副作用），再失败照常抛。
4. 先对全表 `modelToolNames(names, prefix)` 定模型侧名字（合规原名先占名，改写过的按原名排序取名、撞名追加 `_2`、`_3`…；否则 core 对同名先到者赢、后到者静默丢），再每项 `toToolInfo` → `toTool`：改写或撞名改过就 `warn` 一次（撞名的告警说明被谁占了）、`description ?? title ?? name`、`inputSchema` 原样、`risk = riskOf(annotations)`、high 时 `needsApproval: true`；再过 `override`。
5. 失败：`optional` 为 false（缺省）原样抛 → runLoop 在写任何日志前失败；true → 返回 `[]` 并告警一次，随后循环的 tools_bound 比对会把这些工具列为 Removed 告诉模型。

### 二、模型调用：`execute` → `tools/call`

1. 发出前先 `ready()`：连接断了在这里重建一次（服务器还在就成功，模型无感；服务器死了抛错）；此段出错或之后 run 已中止返回 `ROUTE_NOT_SENT_TEXT`（见第 4 步，无 route 时同样适用）。然后 `callTool(原名, args, { timeoutMs, inputSchema: info.inputSchema, signal: ctx.signal })`（声明来自目录连接，SDK 据此放 `Mcp-Param-*` 头）；撞 HTTP 404 或 `-32022` 时本次照常抛（isError，不重发，写操作重放与否交给模型），连接作废、下一次调用重建，同连接上其它在途调用跑完再关旧连接。
2. 结果 `toContentParts` + `isError === true` → `{ content, isError }`，循环按 `normalizeToolOutput` 原样入 `tool_result`。
3. 抛错（服务器已删该工具 `ProtocolError -32602`、`Not connected`、超时）由循环记成 `tool_result(isError, "工具执行失败：…")`，run 不崩。
4. 配了 `route`：先 `keyOf({ name: 原名, args }, ctx)` 要凭据键（不是非空字符串就抛，绝不回退目录连接），再按键从 `RoutePool` 取连接调用。发出前（keyOf、取池项、`McpConnection.ready()` 握手；无 route 时只有握手）任何一步出错或之后 run 已中止，返回 `ROUTE_NOT_SENT_TEXT`（名字沿用 route 引入时的叫法，2026-11-25 起无 route 也用）（前缀 `Not executed:`，与 core 没执行文案同口径；不复用 `stopTextsOf`，它对丢租约等非 RunStop 中止也说被用户停止）而不抛——MCP 工具缺省不可重放、已写 `tool_started`，抛错会被循环写成"结果未知"，而调用其实没发出。

### 三、工具表变化怎么被看见（core 侧，本包不做事）

服务器 `listChanged` 只影响下一次 run。下一次起步 list 到新表 → `resolveSocketContributions` 结果不同 → runLoop 的 `toolsBoundDrafts` 比对上一条 `core.tools_bound` 有增删 → 追加 `system_note(kind=host)` "Your available tools changed…"（凭据过期 / 恢复一次增删几百件时只列 20 个名字 + 总数，本会话出现过的排前，2026-11-20）。暂停中的 run 续跑会因 configHash 变化被 `validateResume` 拒绝（`config_mismatch`），`allowConfigDrift` 放行后同样出说明。

## 核心设计决策

- **Socket 形态而非 ToolSource** — 与进程内工具走同一条路进循环，spill / approval / budget 自动生效；`mcpTools()` 就是普通 Socket，`createAgent({ sockets })` 放进去即可。
- **静态贡献异步化**（core 小改）— `tools/list` 是网络调用，同步解析不可能成立；改 `StaticContribution` 允许返回 Promise、`resolveSocketContributions` 变 async，三处调用点（循环、server 预校验、TanStack 适配器）都在异步上下文。各 Socket 仍**依次**解析而非并发：同名去重以先到者为准，顺序变 configHash 就变。
- **传输是"配方"不是"连接"** — `McpTransport.create()` 可重复调用，连接由 `mcpTools()` 懒建、跨 run 复用、断了下次需要时重建一次。SDK 的 `Transport` 类型对外按 `unknown`，MCP 类型不出本包。不做退避重试：一次调用失败就让模型看到 isError 自己定（宪法一）。
- **注解只定缺省** — spec 说注解是提示、不可信服务器的注解不能当权限依据。readOnly → low、destructive → high + 要审批、其余 medium 交给 approval 的策略；刻意不把"没写 destructiveHint"当破坏性（spec 缺省为 true），否则每个 MCP 工具都要审批，要严的宿主用 `override` 或 `approval({ unmatched: "ask" })`。
- **run 起步 list 失败缺省抛** — fail-closed，宿主一定知道；`optional: true` 才降级成空表，且模型会从工具变化说明看到工具没了，不是静默少一批。
- **模型侧工具名改写** — Anthropic / OpenAI 要求 `^[A-Za-z0-9_-]{1,64}$`，MCP 没这限制；不改写请求会 400。改写只在模型侧，调用按原名。改写会撞名（`a.b` 与 `a_b`、前 64 位相同），2026-11-25 起全表去撞名：合规原名优先占名（加一件改写工具不挤走已有名字），改写过的按原名排序追加 `_N`（不随列出顺序变）；仍不保证跨服务器变更稳定（新增合规名恰等于某改写名时挤走原占用者），续跑有 `pendingToolsDigest` 兜底。
- **会话失效作废不掐断在途**（2026-11-25）— SDK 对有状态 HTTP 服务器的 404 只抛错、不触发 onclose 也不重新 initialize，所以本包认 404 作废连接；作废只清引用，旧 Client 等在途请求归零再关，否则 `Client.close()` 会以 "Connection closed" 拒掉同连接上已被服务器接收的写调用、模型重试即重复写。`tools/list` 同次重握手，`tools/call` 不重发。
- **标签缺省不含密钥**（2026-11-25）— 标签进 Socket.name、告警与建连报错，run 中途重建失败时报错会成为 tool_result 写进日志并发给厂商；所以 HTTP 只留 origin、stdio 只留命令，可读名由宿主显式 `label`（同 origin 多台服务器应各给一个）。
- **按调用选凭据，路由归宿主**（2026-11-19，AdRate 建议 14）— 同一台服务器多份凭据（一个用户多个 TikTok 身份）：工具表仍由 `transport` 在 run 起步取一次，`route.keyOf` 每次调用定凭据键、`RoutePool` 按键懒建连接。不进 configHash（换路由规则不算漂移）。否决"一条连接按调用换令牌"：取决于服务器是否把 MCP 会话绑到初始化令牌，客户端保证不了。否决"每身份一个 Socket"：用哪个身份是宿主的权限边界，不该交给模型选。池跨会话共享，`keyOf` 是唯一授权点。
- **起步握手与 list 接中止，共用的握手按"全部放手"才取消**（2026-11-30，BUG-261125-2）— 服务器连得上却不回应时，停止原要等 SDK 两次 60 秒请求超时才生效。signal 经 core `SocketSetup.signal` 传到握手与 `tools/list`；但一条 `McpConnection` 跨 run、跨会话共用，进行中的握手也被并发 run 共用，直接拿某个 run 的 signal 去掐会让同时在等的别的 run 起步失败，所以握手用自己的 controller，只在所有带 signal 的等待者都中止、且没有不带 signal 的等待者（server 预校验、直接调用）时取消，取消即摘缓存。中止不是服务器不可用：`optional` 不告警、不吞成空表。
- **握手时限可配，`close()` 取消进行中的握手**（2026-12-26，Onkeep 建议 11）— `npx -y 某个包` 第一次要先下载，SDK 固定的 60 秒不够，加 `connectTimeoutMs`。缺省仍是 60 秒：调大的代价由每次 run 起步承担（多台服务器依次连、失败不缓存），该由知道自己装了什么的宿主决定。`close()` 原来等握手有结果才关，时限放宽后删掉一台起不来的服务要干等几分钟，所以改成取消。
- **先走旧握手，被拒再协商**（2026-12-24，Onkeep 建议 5）— 理由与边界见全景图「核心设计决策」同名条。结果只记在 `McpConnection` 上，不持久化；不用 SDK 的 `prior` 直连（它不发请求，`ready()` 会失去"已握手"的含义）。已知不覆盖：服务从只收新版退回只收旧版，拒绝没有固定形状，重建 Socket 即可。
- **服务器要补充信息时回错误结果，不关 SDK 的自动续上**（2026-12-24）— 只带 `requestState` 要求稍后重试的由 SDK 续上是对的；要用户或模型输入的我们给不了，换成说得清的 `McpToolsError`，原错误在 `cause`。能力名来自服务器，只放长得像标识符的。
- **0.1 不做** sampling / elicitation / resources / prompts / MCP Apps / OAuth 流程（`headers` 或自带 `fetch` 即可接简单鉴权）。


---

## 维护警示（反直觉细节全文）

> AGENTS.md「技术要点与风险」只留一句话结论并指向这里；这里是全文（2026-12-13 从 AGENTS.md 逐字下沉）。新增警示：全文写这里，AGENTS.md 加一句话索引。

### MCP

- **连接懒建、跨 run 复用、断了在下一次需要时按配方重建一次，不做退避重试** — 服务器死了那次调用是 isError、run 起步 list 失败缺省抛。"断了"含有状态 HTTP 服务器回 404（会话失效，SDK 不触发 onclose）与服务器说不收这个协议版本（`-32022`）：`tools/list` 在同一次调用里重握手，`tools/call` 只作废不重发；作废只清引用，同连接上的在途调用跑完才关旧 Client。
- **不要把建连改成直接用 SDK 的 `auto`** — 它先发 `server/discover`，HTTP 上旧服务对未知请求回 500 / 网页 / 202 / 不回应时直接报错、不退回旧版，现在能连的服务会连不上（踩坑 73）。先旧握手、被明确拒绝再协商；两次各用新的 Client 与传输。
- **传给 SDK 的 `toolDefinition` 只有 `name` 与 `inputSchema`，别加 `outputSchema`** — 加了 SDK 就会校验结果，不合格就抛错；而工具已经执行，模型会以为失败而重做。也别去掉它、改靠 SDK 的列表缓存放参数头：缓存里的声明带 `outputSchema`，同样会校验。代价：带了它 SDK 不再自动重试 `-32020`，run 中途服务改了参数头声明，该工具报错到下个 run 重新列表为止（服务器在执行前拒绝，没有副作用）。
- **协商的探测阶段不看 `signal`，靠关传输放手** — 去掉那个监听，停止与 `close()` 要等满一份 `connectTimeoutMs`；旧握手末尾的 `notifications/initialized` 同样不看 signal，且连超时都没有，所以两种握手共用这个监听（时限仍管不到这一步，OPT-261226-1）。没人中止时照样要等：拒绝 `initialize`、又不回应 `server/discover` 的服务，报错从立即变成一份 `connectTimeoutMs` 之后。只波及本来就连不上的服务，接受；刻意不缩短探测超时，否则启动慢的新版服务会连不上。
- **`close()` 要等所有正在关的传输关完才返回，靠 `trackClosing` 包住每个传输的 `close`**（2026-12-26，独立审查用真 npx 复现）— SDK 关 stdio 先结束 stdin、2 秒后才发 SIGTERM，而旧握手失败时它调 `close()` 却不等；只等握手失败就返回的话，宿主接着退出，SIGTERM 发不出去，下载途中的 npx 变成孤儿进程。不能只在自己调 `close` 的地方记：超时那条是 SDK 自己关的，再调一次是空操作、立刻返回。
- **`connectTimeoutMs` 是单个握手请求的，不是整次建连的，也不管 `tools/list`** — 旧握手被拒后协商再用一份；stdio 上探测超时后 SDK 还会再试一次旧握手，又一份，所以最坏 2～3 倍。`tools/list` 仍是 SDK 的 60 秒：握手通了说明程序已经起来，没有样本说明它不够。上限 2_147_483_647（与 `callTimeoutMs` 共用一个校验）：再大 `setTimeout` 溢出成 1 毫秒，宿主想"多等会儿"，得到的是立刻超时。
- **`callTimeoutMs` 对新版服务最坏约 2 倍** — 服务器要求稍后重试时 SDK 自动续上，单次超时按每轮算；`maxTotalTimeout` 只在两轮之间检查，最后一轮仍有完整的超时。
- **注解只定缺省：readOnly → low、destructive → high + 要审批、其余 medium**（与 spec 的差异见不对称清单）。
- **`listTools` 必须 `cacheMode: "bypass"`** — client 2.x 缓存列表结果，不绕过拿不到服务器此刻的表。
- **起步握手与 `tools/list` 带 run 的 signal，但共用的握手只在全部等待者都放手（且没有不带 signal 的等待者）时才取消** — 一个 run 停止不能掐断别的 run 正在等的连接；被取消的握手不进缓存，下次从头连；中止不算"服务器挂了"，`optional: true` 不告警、不退回空表。
- **HTTP 只跟随同源、不改方法的重定向，其余报错** — SDK 2.3.0 起如此（GHSA-6prh-2h8m-c8cw：之前跨域重定向会把自定义头、`mcp-session-id` 与请求体发给对方）。刻意不暴露 `redirectPolicy: "follow"`，服务器搬家由宿主改 `url`。SDK 的报错带目标完整地址，路径可能有密钥，`messageOf` 只留 origin、原错误放 `cause`；升级 SDK 后要确认这段文案仍被盖住（`http.test.ts` 的重定向用例）。宿主自定义的 `fetch` 若自己跟随重定向，不在保护内。
- **`auth` 不走 SDK 的 OAuth 客户端** — 我们只交 `{ token, onUnauthorized }`，SDK 靠 `tokens` + `clientInformation` 两个方法认 OAuth provider，所以 GHSA-6qxp-vccf-f47h 不波及 `httpTransport`；别把 `McpAuth` 扩成那个形状。
- **分页游标为空串时 SDK 2.2.0 起不当结束** — 末页回 `nextCursor: ""` 且把空游标当首页的服务器（不合规范）会翻到 64 页后报 `exceeded listMaxPages`，run 起步失败；2.0.0 会停下但首页工具重复。
- **一个 `WebStandardStreamableHTTPServerTransport` 只服务一个会话** — 自己搭的服务器用 `createMcpHandler(factory)`，业务状态放工厂外（踩坑 19）。
- **模型侧工具名改写为 `^[A-Za-z0-9_-]{1,64}$`** — MCP 名字可带点号，不改写请求 400；调用按原名。改写后撞名追加 `_N`（合规原名优先占名、改写的按原名排序），宿主要实际名字看 `override` 收到的 `tool.name`，别用 `modelToolName` 推算。
- **`route` 连接池跨会话共享、只按键区分，`keyOf` 是唯一授权点；`route` 不进 configHash** — `keyOf` 要在调用前判 principal 能否用该身份；`transportFor` 每键只调一次，不能捕获请求级上下文。`RoutePool.acquire` 必须同步（取项到在途 +1 之间加 await 会让被 evict 的连接在池外被用上）；发出前中止要返回"没发出"结果而不是抛（抛了循环写"结果未知"）。

### 刻意不对称（本包相关行）

| 对子 | 刻意差异 |
| --- | --- |
| 配了 `route` 的 MCP：`tools/list` vs `tools/call` | `tools/list` 与 `optional` 只看目录凭据（`transport`）；`tools/call` 走 `keyOf` 选的凭据，选不出即不发出、不回退目录连接 |
| MCP 注解 vs MCP spec | spec 说没写 `destructiveHint` 等于 true；我们刻意不把"没写"当破坏性（缺省 medium），要严用 `override` 或 `approval({ unmatched: "ask" })` |

### fail-open 例外（本包相关行）

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| MCP `optional: true` | run 起步 `tools/list` 失败 → 空表 + 告警，run 照跑 | 宿主显式声明这台服务器可缺；缺省抛 |
