# Staffcraft 对 reins 的优化建议

> **来源**：Staffcraft（AI 同事的运行时，以 reins 为底座）提出的能力需求。由 Boss 连同 Staffcraft PRD 一起带到 reins 项目评估、实施、发版；Staffcraft 侧不绕着补，等发版后按回复调整接入方案（见 PRD 三-P0-26）。
> **维护方式**：本文档长期累加，不按日期拆文件；新建议按批追加在文末，reins 回复回填到对应建议的「reins 回复」一节。
> **编号**：「Staffcraft 建议 N」，各批顺序编号（第一批 1，2026-12-04），与 reins 文档中的「OnSet 建议 N」「AdRate 建议 N」同一用法。
> **公开性**：已按 reins `docs/README.md` 的公开性规则撰写（核对于 reins `main@2979468`）：第三方服务只记用法、不推断其内部实现，不含凭证、账号与真实业务数据，可以直接移入 reins 仓库。
> **宿主背景**：Staffcraft 让用户以"管团队"的方式使用 Agent。每个同事是一个常驻 reins Agent，有岗位、个人记忆和自己的工位（项目文件夹的一部分），到点或收到消息就自己醒；**一件事一个会话**，结束时总结、切新会话，所以同事名下会长期积累很多会话。重活派给外部 Agent（宿主以命令行无头模式起的 Claude Code / Gemini CLI 独立进程），进程退出即完工，回调再叫醒派活的同事。
> **对应 PRD**：`docs/PRD/2026-12-01-staffcraft-v1.0-PRD.md` 三-P0-8「查自己的会话」、三-P0-26「与 reins 的边界」。（路径在 Staffcraft 仓库，PRD 不进 reins 仓库，维护者本地参考副本放在 gitignore 的 `宿主资料/staffcraft/`。）

## 总览

| # | 建议 | 涉及包 | 状态 |
| --- | --- | --- | --- |
| 1 | Agent 能列出、翻读自己的会话 | core（抽取规则）+ brain（可选模块） | 已实施（2026-12-08），v0.26.0 已发布（2026-12-08） |
| — | reins 主动告知：PRD 三-P1-4 fork 分身可用 | core（分叉点）+ brain（可选模块） | 已实施（2026-12-08），v0.26.0 已发布（2026-12-08） |
| 2 | `asTool` 子 run 暂停后，只走 `submit` 的宿主叫不醒父会话 | core（awaiting 口径）+ ui-agui（中断帧标记） | 已实施（2026-12-12），v0.28.0 已发布（core 0.21.0、ui-agui 0.10.0）；**v0.29.0 随 asTool 移除作废**，见下方 12-15 告知 |
| — | reins 主动告知：下一版两件破坏性改动（`forks()` 改名 `branches()`、移除 `asTool`） | brain + agent + core + server + ui-agui | 已实施（2026-12-15），v0.29.0 已发布（2026-12-16） |

---

## Staffcraft 建议 1：Agent 查自己的会话

### 需求

持续工作的同事需要知道"上周和谁谈过什么"。记忆是模型挑过的摘要，会话是原始记录，两者互补：

- **复盘要对着原件做**：只看进度文档和记忆，看到的是同事自己挑过的版本。
- **找回旧事**：用户说"上次聊的那个方案"，或收件箱里来了一条与之前某件事相关的消息，同事要能找回那次会话。

### reins 初步回复（2026-12-04，Boss 转述）

需求对，但要拆开：

- **会话列表归宿主**。在 reins 里会话只是一个 sessionId，没有标题、归属、创建时间；"哪些会话算这个员工的"是宿主的业务模型（与 AdRate 的 `agent_session` 表一样）。reins 能提供的会话状态已有：`pgRunStates` + `runStatusOf` 可判断在跑、暂停等审批、跑完、出错。
- **会话明细的抽取规则归 reins**。从时间线抽纯对话得懂事件格式：哪些 user_message 不是用户本人说的（交接开场、定时任务、run 进行中投递进来的消息）、图片换成占位、事件格式升级。宿主自己写，reins 每改一次事件格式宿主就得跟着改（AdRate 的会话搜索 SQL 已把 `core.user_message` / `core.model_text` 的字段路径写死在宿主里）。
- **设想的形状**：core 出一个纯函数，把时间线转成对话行，工具调用折成一行"调用了 N 次工具"并带序号；brain 出一个可选模块，提供 `session_list` 与 `session_read` 两件工具，列表与权限判断由宿主传回调（与 skills 由宿主提供技能来源同一思路）。读取分页、设字数上限、结果标为不可信；无权访问的会话一律当作不存在。
- **两个提醒**：① 只给纯对话对一个"要对结果负责"的同事可能不够，结果往往在工具返回里，要留一条按序号取回原件的路；② 时机——没有宿主真实样本，等 Staffcraft PRD 写清"自己的会话"指什么再做。

### Staffcraft 的回答（PRD 三-P0-8，2026-12-04 定）

拆分方案同意，按序号取回工具返回原件这条路 Staffcraft 需要。"自己的会话"的定义：

| reins 的问题 | Staffcraft 的回答 |
| --- | --- |
| 按员工划分？ | 是。起在该员工队列里的会话，归该员工 |
| 按负责的事项划分？ | 不另设事项实体。一件事一个会话，会话本身就是事项；会话结束时员工写的总结由宿主存进列表、当作说明 |
| 算不算别的员工派来的子会话？ | v1.0 员工之间不直接发消息；总管发来的消息也起在该员工名下，归它 |
| 外部 Agent 的会话？ | 不在范围内。它们是宿主以命令行无头模式起的 Claude Code 等（2026-12-07 改：不经 Orca），不是 reins 会话；派活的员工拿到的是交付文件与完工回调 |
| fork 分身（Staffcraft P1）？ | 挂在父会话下，归发起它的员工 |
| 权限 | 员工读自己的；**总管还能读本项目组员的**（与"总管全读项目文件夹"同一条规则）；读不到的一律当作不存在。不设审批档位 |

宿主侧会话列表还有两处复用：管理台同事页的会话列表、续跑搁置过的会话时附的"你不在时办过哪些事"。真实宿主样本在 Staffcraft 进入实施阶段时提供。

### reins 回复（2026-12-07）

> 采纳，按 12-04 的拆分实施，不等真实样本：依赖宿主的部分全部走回调，reins 实现的部分只依赖自己的事件格式。实施方案：`docs/implementation-plans/2026-12-07-查自己的会话.md`（📋 待实施）。随 12-04 那批（记忆索引）一起发版，预计 core、brain、agent、ui-agui 各升一个小版本，server 升补丁版，发版后在这里回填实际版本号。

**实施结果（2026-12-08）：** 代码与单测已按回复落地，形状、判据与上文一致；版本 core 0.20.0、brain 0.13.0、agent 0.10.0、ui-agui 0.9.0、server 0.13.0（v0.26.0；server 因同版的进程内投递升小版本，不是预计的补丁版）。与回复相比有两处实施细化：① `session_read` 翻页时，若同一轮的工具调用之间夹着同事的回复（少见），那一轮的调用会分两行显示，换来的是翻页不丢不重；② 规则里"本会话折叠掉的内容用 `recall` 取回"这句，只在 `sessions()` 注册在 `compact()` 之后时出现。

**reins 提供两样：**

1. **core 纯函数 `transcriptOf`**：把一个会话的原始记录转成对话行，有用户消息、同事回复、工具调用、交接（转出与转入）、run 结局（出错、被停止、暂停）几种。工具调用按同一轮合成一行，每个调用带完整入参、结果序号和状态：成功、出错、被拒、等审批、还没结果。出错时附结果的第一句，"没执行""结果未知""做了一半"都在这句里，由同事自己判断。思考、系统说明、整理摘要、运维事件、你们自定义的 `ext.*` 事件都不出；图片只计数；个别读不出的事件标一行"读不出"，不让整个会话打不开。事件格式以后再改，这个函数跟着改，宿主不用动。管理台的会话页可以直接用它的结构化结果；续跑时附的"你不在时办过哪些事"要进模型上下文，请用 brain 导出的 `renderTranscript` 渲染，不要自己拼——它对每段正文做了转义，自己拼就绕过了防伪造。
2. **brain 可选模块 `sessions({ source })`**，给同事三件工具：
   - `session_list`：列出自己的会话，每行带 id、标题、时间、状态、总结，按页翻；
   - `session_read`：按页翻读一个会话的对话行；
   - `session_recall`：按序号逐字取回一条原件（用户消息、同事回复、工具返回或交接摘要，工具返回带当时的入参），太长的分段取；外溢存起来的大结果也取得回。

**Staffcraft 要提供 `source` 两个回调：**

- `list({ sessionId, principal, cursor, limit, signal })`：返回这位同事名下的会话（以及总管能看的组员会话）。`sessionId` 是发起查询的会话，用它找出是哪位同事。顺序、总结、状态都由你们定；状态可以用 `runStatusOf` 算好后格式化成文字。
- `canRead({ sessionId, principal, target, signal })`：能不能读 `target`。只有返回 `true` 才放行；返回别的值或抛错，同事看到的都是"没有这个会话"，与真不存在是同一句话。每次翻读、取回都会问一次，不因为在列表里出现过就默认能读；读当前会话不问。子代理的会话 id 在派活的工具结果里，同事顺着它去读，由这个回调按"归发起它的同事"放行。

**授权请按会话判，不要按 principal 判。** 两个回调都请用 `sessionId` 找出"这是哪位同事的会话"，再决定它能看什么；`principal` 只作参考。同一个会话可能由不同的人起 run，比如用户批完待办后以自己的身份续跑。按 principal 判的话，同事在那一轮就能读到用户名下的会话。`cursor` 会经过模型原样传回，可能被伪造，别把授权信息编进去。

**消息来源请如实记。** 对话行里"谁说的"取自写入时记下的 `actor` 和 `provenance.source`，reins 不替你们猜。定时任务、完工回调、总管来信请用进程内草稿写入，带 `actor: "host"` 和自己的 `source`（比如 `staffcraft:callback`）。走 HTTP 的 input 和字符串形式的 input 都会记成用户本人说的。`actor: "host"` 缺省是系统信任，所以**转述外部内容的投递**（完工回调、外部 Agent 的产出）请再显式带 `trust: "untrusted"`，否则外部 Claude Code 写的东西会以系统说明的身份进上下文。reins 这边也一起改正：asTool 子代理的任务从本版起记成"父会话的模型写的"（来源 `subagent.task`），不再显示成用户说的；AG-UI 帧里不是用户本人写的消息会带 `metadata.reins.actor`，管理台可以据此区分气泡样式。

**几个边界：**

- 读到的内容一律标为不可信：旧会话里的话是资料，不会被当成新指令执行。每行正文都经过转义，旧消息里伪造的"某某说过"冒充不了一行记录。
- 会话 id 要是可见 ASCII、不超过 256 字符才能被跨会话读取（读当前会话不受限）。
- 子代理要和父会话用同一个存储才读得到；子代理还在暂停、没交结果时，同事看不到它的会话 id。
- 每次翻页都会把整个会话读一遍，特别长的会话翻起来会慢。真碰上了带着数字来，我们给存储加按类型过滤的读法。
- v1 的列表没有搜索参数，同事按总结往回翻。用户说"上次那个方案"能不能找到，要看总结写得清不清楚；真用起来发现翻不过来，带着样本再来提全文搜索。
- 跨会话取回不带图片字节，换成"这里原来有一张图"的占位。
- 被读的会话要和当前会话在同一个存储里。
- 工具调用的"被拒"只认审批结论；你们若走 TanStack 适配器，有的拒绝只留文案、不写结论，会显示成出错（文案照样带出）。

**想确认一件事：** 同事的主会话，你们打算在自己的进程里直接跑（`agent.run` / `runLoop`），还是经 reins 的 HTTP 服务（`createAgentHandler`）跑？如果是后者，有一处缺口：宿主现在没法把自己标好身份的消息（比如分身的回复，要标成不可信）直接递进正在跑的那一轮，HTTP 进来的消息一律会被重新标成用户说的。这个缺口 reins 本版一并补上：`agent.submit` / `handler.submit` 让宿主代码把自己标好身份的消息递进正在跑的那一轮，会话没在跑就经同一套登记与租约起 run。问接法只是想了解你们的形态。

### Staffcraft 回答（2026-12-08，对照 v0.27.0）

- **形态**：进程内跑。Staffcraft 是本机单进程常驻服务（Hono + SQLite，reins 表与业务表同库），同事主会话用 `createAgent` + `agent.run`，不经 reins HTTP 服务；运行登记表进程级建一次、各处共用。管理台旁观会话打算用 `createReadHandler`。
- **投递**：宿主的投递（完工回调、待办回复、定时、总管来信、抄送、表态）一律走 `agent.submit`，`wake` 对应我们的叫醒 / 不叫醒，`provenance.ref` 记投递号、`provenance.source` 记 `staffcraft:<来源>`；转述外部内容的（外部 Agent 回执与产出、分身回复）带 `trust: "untrusted"`。何时叫醒仍由宿主调度定（一个同事同时只跑一轮），所以 `wake: true` 只在该同事空闲时发。
- **授权**：`list` / `canRead` 按 `sessionId` 查宿主的会话归属表认出主人再判，不按 principal，cursor 不带授权信息。
- **记忆索引**：改用 `memory({ index: true })`，不再自拼 pins 快照；记忆格式按"首行是总结"写进同事的通用工作规范。项目说明（项目根 `AGENTS.md`）另用一个 pins 常驻快照带上。
- **fork 分身**：收到。PRD 里是 P1，v1.0 不接；数据模型已留 `parent_session_id`，"一次一轮"的约束届时排除分身会话。
- 以上落在 Staffcraft 架构设计 D11、D14～D17。接入中碰到问题带样本再来。

**不再提的候选，第一条有更新：** 那条是对照 `main@2979468` 核对的；12-04 reins 又做了 `memory({ index })`，同一个开关就能在会话开头和每次整理后放入记忆目录（短文件全文、长文件首行），不用再自己拼 pins 快照，记忆格式按"首行是总结"写就行。与本批一起发版，写法见 `2026-11-05-AdRate给reins的优化建议.md` 末节"记忆索引内置"。

---

## reins 主动告知：fork 分身（PRD 三-P1-4）可用（2026-12-08）

> PRD 三-P1-4"fork 分身：主会话把一件事分给带着自己上下文的分身并行做"写的是"待 reins 提供 fork"。reins 在本版提供，随查会话、进程内投递一起发版（v0.26.0：core 0.20.0、brain 0.13.0，`agent.submit` 在 agent 0.10.0 / server 0.13.0）。方案 `docs/implementation-plans/2026-12-07-异步分支fork.md`。

**同事得到两件工具（brain 可选模块 `forks({ dispatch })`）：**

- `fork({ task })`：把本会话复制到"这一轮之前"，把任务作为下一条消息写进分身，然后请你们起分身的 run；主会话不等，接着干别的或结束本轮。分身做完，**它最后的回复**作为一条新消息回到主会话。一轮里可以 fork 多个，各干各的。
- `fork_send({ branch, message })`：给自己开过的分身追加话，比如回答分身在回复里提的问题。只能发给本会话开过的分身。

分身不能再 fork。分身和主会话用同一套定义（同样的工具、系统提示），所以分身第一次请求能吃到主会话刚写下的提示缓存。

**你们要做的（调度全在你们，与派外部同事同一条投递路）：**

1. `dispatch`：`kind: "start"` 时在分身会话上起 run（不带输入，任务已经写进去了）；`kind: "message"` 时把 `draft` 投进分身。经 reins HTTP 服务跑的，起步、追加、投回一律用 `agent.submit`，brain README "Branches that work in parallel" 有整套可抄的写法（含进程重启后的恢复顺序）。
2. 分身 run 结束时，用 `branchReplyOf` 读出结局与最后的回复、`branchReplyDraft` 做成投递，进主会话：主会话在跑就递进这一轮，跑完了就叫醒，被停止了只记下（下次起 run 能看到，不会丢）。分身在等审批时不投，等批完、分身再结束时再投。回复标为不可信——分身可能读过外部内容。
3. 把分身登记在发起它的同事、主会话名下（按你们 12-04 的回答"挂在父会话下，归发起它的员工"），`sessions()` 的 `canRead` 与 HTTP 旁观鉴权靠这份登记认它；分身 run 不占同事"一次一轮"的排队名额，否则分身会被串行化。
4. 分身以会话主人的身份跑（取自你们自己的会话归属表），不要用审批人的身份。

**管理台旁观会话**：只做 GET 补发与实时推的地方可以用本版新增的 `createReadHandler({ log, runs, authorizeSession })`，不用为它配模型；要看到正在跑的 run，与起 run 的 handler 共用同一个 `runs`。

**几个边界：** 分身必须与主会话共用同一个存储；主会话被停止时是否连带停分身、分身用量记在谁头上，由你们定（分身前 `atSeq` 条是从主会话复制来的，汇总用量时扣掉）；分身与主会话共用同一位同事的记忆与工位，靠派活时划清范围避免互相覆盖；只支持 reins 自己的循环（`runLoop` / `createAgent`），TanStack AI 适配器路径会拒绝。

---

## Staffcraft 建议 2：`asTool` 子 run 暂停后，只走 `submit` 的宿主叫不醒父会话

> 2026-12-09 提出。对照版本：agent 0.10.0、server 0.13.0、core 0.20.0（v0.27.0）。对应 Staffcraft PRD 三-P0-7（"被派方可以是外部 Agent，也可以是同事自己的子代理，v1.0 可用"）。

### 需求

同事要能把一件边界清楚的子任务交给自己的子代理：同一个模型、同样的工具与记忆，从空白上下文开始，只看到任务说明，做完交回结论。适合查阅、整理这类会把主会话上下文塞满的活。这正是 `asTool` 提供的能力，Staffcraft 想直接用它，不在宿主里另写一个。

**宿主形态（与建议 1 回答时相比已定型）**：同事主会话的每一轮都经 `agent.submit` 起（`wake: "always"` 起轮、`"never"` 递进），运行登记表进程级一份；宿主不用 `approval()`（"问我"的调用由宿主包装层拦下、立即返回"已提待办"），不挂 `budget()`；**宿主没有带 `resume` 状态续跑一个 run 的路**——停机、崩溃、用户暂停之后，一律靠再交一份新草稿、`wake: "always"` 把会话叫醒。

**卡住的地方**：子 run 一旦以 `paused` 结束，`asTool` 就把它冒泡成父 run 的 `paused`，`awaiting` 里挂 `kind: "subagent"`；server 叫醒表"waiting for approval, a client-side tool or a sub-agent"一格三种策略都是 `record`。没有审批要答的情况下，子 run 也会暂停：

- 宿主停机，以非 `RunStop` 的原因中止父 run（linked 传给子 run）——**实测**；
- 子 run 跑满 `maxTurns`（`reins.max_turns`）——**实测**；
- 子 run 因 `compact` 卡住暂停（`reins.compact_stalled`）——**按源码推断，未实测**：`asTool` 对子 run 的任何 `paused` 结局都返回 `subagentPause`（`agent/dist/index.js` 第 101～105 行），不区分原因。

这时父会话再也叫不醒：之后交给它的任何草稿都只是记下（`recorded`），同事这件事就此停住。用户停止（`RunStop`）不受影响——父会话 `stopped`、`awaiting` 为空，`always` 叫得醒（实测）。

**为什么不是"用 `resume` 续跑就行"**：带签名状态续跑的路确实存在——HTTP 的 `POST { sessionId, resume, decisions }`，以及进程内 `agent.run({ resume })`。但 server README「In-process delivery」写明 `submit` neither carries approval decisions nor fills in tool results，那两样只走 HTTP `resume` / `decisions` 或进程内 `agent.run`。Staffcraft 的每一轮都经 `submit` 占名额（排队、租约、`onEvent` 记账、停止都挂在名额上，`agent.run` 不占名额），没有一条既占名额又带 `resume` 的路；而这里父会话等的也不是谁的答复——子 run 只是被中止或跑满了。问题只出在只走 `submit` 的宿主。

### 复现（`memoryStore()` + `InMemoryRunRegistry` + `ScriptedLowering`）

父 agent 的工具表只有 `asTool(child, { name: "subagent", … })`；子 agent 有一个执行时挂起、收到中止即以中止原因拒绝的 `gate` 工具。

1. `parent.submit({ sessionId: s, drafts: [user_message], wake: "always" })` → `started`；子 run 进入 `gate`。
2. `runs.get(s).controller.abort(err)`，`err` 是一个普通 `Error`（宿主的停机原因，不是 `RunStop`）；等 `done`。
3. `runStatusOf({ held: false, lastMarker: lastRunMarker(timeline) })` 得：

   ```json
   {"state":"paused","reason":"host","stopped":false,
    "awaiting":[{"kind":"subagent","toolCallId":"c1","name":"subagent","childSessionId":"<父>:c1","reason":"host"}]}
   ```

   父会话时间线里没有 `c1` 的 `tool_result`。
4. `parent.submit({ sessionId: s, drafts: [新的 user_message], wake: "always" })` → **`recorded`**，状态与第 3 步相同。

把第 2 步换成子 agent `maxTurns: 2`、子 run 一直调工具：子 `paused(budget, code reins.max_turns)`，父 `paused(budget)`、`awaiting` 含 `subagent`，第 4 步同样 **`recorded`**。第 2 步换成 `RunStop`：父 `stopped`、`awaiting: []`，第 4 步 `started`，`c1` 收尾为"Interrupted: the run was stopped by the user while this call was in progress; it may have partly taken effect."。

### 期望的语义

**只走 `submit` 的宿主，在子 run 因中止或步数、整理等原因暂停（不是在等审批或客户端工具的答复）之后，仍能用 `wake: "always"` 叫醒父会话，并且父会话的模型看得到"子代理没做完"。** 等审批的子 run 照旧冒泡，那一格不变。

验收条件（怎么实现由 reins 定）：

1. 子 run 因上述原因结束于 `paused` 后，父会话**要么当场拿到这次调用的结果、父 run 接着跑；要么父 run 暂停，但之后宿主再交新草稿、`wake: "always"` 能叫醒它**。两种都行。
2. 无论哪种，父模型都要在这次调用上看到"子代理没做完"（及原因，如被中止、跑满步数）和**子会话 id**，好用 `session_read` 去看子代理做到哪、决定是否重派。
3. 若父 run 暂停后被叫醒时自动接着续跑同一个子 run（`asTool` 现有的"补跑同一调用即续跑子 run"），也满足——只要叫醒不必经 `resume` 状态。
4. 等审批、等客户端工具的子 run 照旧冒泡，那一格不变；用户停止的现状（父 `stopped`、`always` 叫得醒、这次调用收尾为"被停止时进行中"）已满足。
5. 进程被杀、父 run 中断时（按叫醒表"interrupted"一格现状 `always` 叫得醒，未实测），续跑不重复子代理已做的副作用：续跑子 run，或回"结果未知，先核对"，二者择一。

供参考：我们用一个"子 run 暂停即返回普通工具结果（`isError`，写明原因与子会话 id）"的对照工具实测过停机中止、用户停止、跑满步数三种（`memoryStore` + `ScriptedLowering`）：前两种父会话 `paused` 且 `awaiting` 为空，`always` → `started` → `done`；跑满步数时父 run 当场拿到结果、`done`。子 run 出错的现状（`isError` 结果、带错误首行）按源码已满足第 1、2 条，未实测。

### Staffcraft 侧现状

子代理推迟到 reins 回复之后再做，不在宿主里另写一个不冒泡的版本。宿主的 reins 前提测试会锁住上面第 1～4 步（停机那一种，随 Staffcraft T3.6a 落地）：reins 修好后它变红，我们据此开工接入。

### reins 回复（2026-12-12）：采纳，按验收第 3 条的路子修；排在本周修复之后实施

问题属实，根因在 core：`awaitingOf` 把子代理的每一种暂停都当成"在等外部答复"写进 `run_paused.awaiting`，叫醒判定见 awaiting 非空就一律不起。方案：`docs/implementation-plans/2026-12-12-子代理暂停可叫醒.md`。

**改法**：冒泡照旧，只改"算不算在等外部答复"。只有子代理（或更深一层）真有审批 / 客户端工具在等时，这次调用才进父的 awaiting；被中止、跑满步数、预算、Socket 暂停（含整理卡住）冒泡上来时，父按自己同因暂停处理——awaiting 为空，host / budget 暂停 `always` 叫得醒、`auto` 只记。叫醒后父先补跑这次调用，即续跑同一个子 run（不追加任务，子拿一份新的 run 预算接着做）。对应你们验收第 3 条；第 1、5 条随之满足，第 4 条不变。

**没选"当场把结果交回父模型"**（你们对照工具的做法）：跑满步数、预算、整理卡住这几类，是宿主给子代理设的边界，本意是让宿主介入。交回父模型等于让它重派一个新子会话绕过去，已有宿主给专家设的预算也会失效。所以第 2 条（父模型看到"没做完"）在这条路径上不出现——你们已写明第 3 条也满足。

**宿主看得见、也有出路**：awaiting 不再收这类条目后，`run_paused`（及 `runStatusOf` / `pgRunStates` 给出的状态）新增可选字段 `subagents: [{ toolCallId, childSessionId, reason, code?, note? }]`，列出冒泡上来的子代理暂停与原因码。其中两类续跑帮不上忙：子代理整理卡住（`reins.compact_stalled`）与上下文预算触顶——每次叫醒都会续跑一次子代理然后又停，用户的新消息一直排在后面。见到这两类，请改为停止会话（`RunStop`）：这次调用收尾为"做了一半"，下一次叫醒由父模型接手、决定怎么办。

**花费**：叫醒一次相当于批一份子代理预算，单次的上限是子代理自己的 `budget` / `maxTurns`（你们现在不挂 `budget()`，就是 `maxTurns`）。父的 budget 按单次 run 计、只在轮末检查，拦不住正在跑的子 run；子的花费也不写进父会话的 `budget_usage`。跨多次叫醒的总量请按子会话的 `budget_usage` 自己汇总做配额。

**两处请留意**：

- 判据只看子代理本次 run 判定过的调用：子 run 刚起步就被中止、或被中止时批里还有没走到审批判定的调用，父会短暂显示为可叫醒，叫醒后再冒泡一次审批。结局正确。
- 叫醒要带草稿：只叫醒、不带草稿的 submit 不会起这类会话（与父自己同因暂停时一致）。
- 升级前已经卡住的父会话（awaiting 里留着旧的子代理条目），升级后仍需一次 `agent.run` 或 HTTP POST 解开，之后的新暂停按新口径写。

修好后你们的前提测试第 4 步会从 `recorded` 变成 `started`。

**实施结果（2026-12-12）：** 已按上文落地，形状与判据不变；已于 2026-12-13 发布（tag `v0.28.0`：core 0.21.0、ui-agui 0.10.0）。你们的复现第 1～4 步（停机中止那一种）已原样收成 reins 的跨包用例，第 4 步回 `started`、子会话任务只一条、子从原处续跑；跑满步数、Socket 暂停、两层嵌套、整理卡住 → 停止 → 父模型接手也各有用例。补充两点：

- 判断某个子代理暂停要不要人答复，core 导出了同一个判据 `awaitsExternalAnswer(interruption)`；AG-UI 中断帧的 `subagent` 项多了 `metadata.awaitsAnswer`，前端不必自己递归。
- 你们自己写的工具若也返回 `subagentPause`（比如包一个在等对方回执的外部 Agent），`interruptions: []` 会被当作在等外部答复、不会被叫醒——这是刻意的，免得叫醒后把这次调用重做一遍。

---

## reins 主动告知：v0.29.0 的五件破坏性改动（2026-12-15，第四、五件 12-16 补；2026-12-16 已发布）

> 已于 2026-12-16 发布（tag `v0.29.0`）：core 0.22.0、brain 0.16.0、agent 0.12.0、server 0.14.0、lowering-fetch 0.11.0、lowering-pi 0.7.0、ui-agui 0.11.0、adapter-tanstack-ai 0.7.0、store-pg 0.7.1、store-sqlite 0.5.1、eval 0.5.4、tools-mcp 0.5.4。你们还没接 reins，提前告知是为了接入时直接按新名字、新接法写。

**1. `forks()` 改名 `branches()`。** 分支现在既可以是带着此刻认知的分身，也可以是按类定义的全新 agent，名字按含义改了：`forks({ dispatch })` → `branches({ dispatch })`，`fork_send` → `branch_send`，`ForkDispatch.forkToolCallId` → `BranchDispatch.startToolCallId`，`forkTaskOf` / `forkMessagesOf` → `branchTaskOf` / `branchMessagesOf`，`FORK_*_SOURCE` → `BRANCH_*_SOURCE`（存进日志的值不变，老会话里的 `fork_send` 照样认得）。升级前让会话停稳：新版本续跑时还挂着的 `fork_send` 调用会以"没执行"收尾。同版新增：`kinds` 给出 `delegate({ task, to })`（派一个只看到任务的全新 agent，`dispatch` 拿到 `agentKind`），`stop` 给出 `branch_stop`（主会话停自己开的分支），停止记录"谁停的"（`stoppedBy`），用户停的分支回报会写明"不是故障、用户意图可能变了"。整套接法见 brain README "Branches"。

**2. 移除同步子代理 `asTool`。** 你们在建议 2 里想用它做的事——把一件边界清楚的子任务交给从空白上下文开始的子代理——改用 `delegate`：在 `kinds` 里定义这一类（一句话说明它带了什么、看不到什么），模型调 `delegate({ task, to })`，子代理在自己的会话里异步跑，做完把结论投回主会话。和 `asTool` 的区别：主会话不卡在调用上，用户随时能插话；子代理的审批直接交给人，主会话不经手；子代理用自己的预算，要总账在你们那边汇总各会话的 `budget_usage`。建议 2 为 `asTool` 做的叫醒口径随之作废；升级前写下的老会话照样读得出，在等子代理的老暂停 `submit` 叫不醒，用户发新消息或停止即可收尾。离线脚本里要同步问个专家，agent README "Delegating work" 有一段手写写法。

**3. 可信通道：模型看到的每段话标明是谁说的。** 框架的话、模型转述的话、外部数据三者长相可辨，外部内容逃不出自己的框。与你们接入相关的几处：分支回报拆成"框架通知（system）+ 分支原话（untrusted）"，没有原话的回报整条是 system——宿主要认分支回报请按 `provenance.source === "fork.reply"`，别按 `trust === "untrusted"`；分支收到的任务与 `branch_send` 追加的消息是"开场白（system）+ 模型写的正文"、事件 trust model，分支里看到的是转述框而不是裸的用户消息；`handler.submit` 投进来的草稿可以给文本片段标 `trust`（比如框架说明段标 system、外部原文随事件 untrusted），库只整理不截断，经 HTTP 来的片段则带不进；进程内写的 actor host、trust system 的用户消息在模型眼里是 `<system_note>` 框，要以用户口吻说话请用 actor user 或 trust principal；自己写 handoff 意图时复用别人的消息要传 `triggerEventId`（brain `lastVisibleUserMessage` 给得出），否则那句话按宿主的话呈现；按事件引用复用的触发消息 `provenance.source` 是 `"handoff.reused"`（原来是 `"handoff"`，`ref` 仍指回原事件），按来源认交接开场的代码请一并认它；模型自己写的东西送回给它时（它钉的 pin、它写的交接摘要与自拟触发消息）框上写 `source="you"`，主会话写给分支的任务与追加消息照旧标 `fork.task` / `fork.message`；自定义 `newId` 必须带不可预测的随机熵。`core.user_message` / `core.tool_result` 升到 v3，新旧实例不能混跑同一存储。

**4. 说明的类别标签与整理请求改名（2026-12-16 补）。** 说明（`core.system_note`）以 system / developer 角色发出时（system 信任、不是 directive、上游收中途 system），正文外也套 `<system_note kind="…">` 标签，与走 user 位置时同一写法——`handler.submit` 投进来的 system 信任说明草稿在这类上游上长相会变，事件本身不变。compact 到线请模型整理的说明 kind 从 `budget` 改为 `request`，入口（`input` / `pullInput` / `submit`）不再收 `kind: "budget"`（起步与 `submit` 抛 RangeError，中途落 `core.error(input)`）。若你们写了 `kind: "budget"` 的说明请改 `request`（或 `host`），若按 `payload.kind === "budget"` 识别整理请求请改看 `payload.meta.compactRequest`——我们手上没有你们接 reins 的源码，这一条请自查。

**5. 没有阈值兜底的投影链不再对模型承诺"会机械裁剪"（2026-12-16 补）。** 用缺省投影链（没传 `projection.strategies`）时模型看到的文字逐字不变。类型上：`TurnContext.budget` 与 `SocketSetup` 多一个必填 `autoTruncates`，测试里手搓这两个对象的要补；自己包一层 `budgetTruncate` 的策略要带 `enforcesTarget: true`；perception / compact 的自定义 `render` 拿到的 `autoFoldAt` 变为可选。

---

## reins 主动告知：v0.30.0 的处境事实（2026-12-16，已发布）

版本：core 0.23.0、brain 0.17.0、lowering-fetch 0.12.0、lowering-pi 0.8.0、adapter-tanstack-ai 0.8.0、eval 0.6.0（minor），agent 0.12.1、server 0.14.1、store-pg 0.7.2、store-sqlite 0.5.2、tools-mcp 0.5.5、ui-agui 0.11.1（依赖跟升）。

1. **每条用户消息前带送达时刻**（lowering-fetch / lowering-pi，`messageTimes` 缺省开）：`[2026-12-13 10:00 UTC] `，取事件 `at`、在信任框外，不落盘。`submit` 投递、分支回报都是 user_message，一律带，时刻是循环拉到它的那一刻（升级那一刻正在聊的会话多一次缓存不命中，可忽略）。
2. **批准过的调用执行后多一条模型可见的说明**（core，`announceApprovals` 缺省开）：`This "<工具名>" call ran after it was approved by <by>.`。你们不用 `approval` 的 ask 暂停（宿主包装层提待办），走不到这条；若以后经 `decisions` 批准，`by` 形如标识符时会给模型看到，别放要对模型保密的值。
3. **`recall` / `session_recall` 取回用户消息时表头带 `sent at …`**（brain）。

---

## reins 主动告知：v0.36.0 升级说明（2026-12-27，已发布）

> 核对于 Staffcraft `main@ee24035`（brain 0.16.0、core 0.22.0）。版本：core 0.28.0、brain 0.21.0、lowering-fetch 0.15.0、lowering-pi 0.10.0、adapter-tanstack-ai 0.11.0、tools-mcp 0.7.1；agent 0.12.6、server 0.14.6、ui-agui 0.11.6、store-sqlite 0.5.7、store-pg 0.7.7、eval 0.6.5 只随依赖升级。**全部一起升**，装出两份 core 会让规则出错（brain 0.20.0、tools-mcp 0.7.0 没有发布过，跳号是正常的）。你们隔了好几版，下面只写会碰到你们的，其余逐版看各包 CHANGELOG。

**要改的**

1. **`memory-summary.db.test.ts` 的 `fullFileTokens: 0`**：选项已删，去掉这一项。目录现在一律只给首行，正是你们当时强制的那种；但条目后面不再标 `(first line)`，同文件的 `reinsSummaries` 靠它认条目，不改会报"认不出的索引块"：现在有首行的是"路径\n首行"，没有首行可露的只有路径，空文件仍标 `(empty)`。管理台"逐条露出首行"的口径不用动。
2. **手搓 `SocketSetup` 的地方**（`mcp/instance.ts`、`mcp/host.ts` 与测试）：多了必填的 `socketNames`。只用来列 MCP 工具的不读它，类型上补一下即可。

**建议装上 `perception()`**

同事现在没装它，所以**看不到自己的上下文用了多少**，只能等框架在 75%、80% 时请它整理。装上之后它自己心里有数，规则里也会多几句怎么看这个读数。没装也能正常用：这一版会识别出来，不对它说"你看得到用量"这种假话，这种装法我们用真模型单独验过。

**行为变化**

- **整理后找得回同事自己说过的话**：以前用户只回"就第二种"，方案写在同事的答复里，整理完就取不回。现在摘要下面会列出每条用户消息和它前面那条答复，`recall` 都能取，对照里照方案做从 0/15 变成 15/15。
- **`compact` 没有 `keep` 参数了**；模型若仍然填，内容会接在摘要后面。摘要会变短，记下的具体值变少，要用时靠 `recall` 取原文。
- **记忆的默认规则重写**：讲处境，不再是一串指令。进度写在工作文档里的，不会再往记忆里抄一份（DeepSeek 从 16/20 降到 0/20）。只读那版一起改了。
- 你们的 `pins()` 只放项目说明、没给模型 `pin` 工具，编号与撤掉用不上。
- 系统提示变了，在聊会话的提示缓存失效一次。

---

## 已核对、不再提的候选

- **会话创建 / 压缩时注入记忆列表与总结行**（PRD 三-P0-8、P0-26 首条候选）：reins 已有"常驻上下文"配方（brain README "Resident context that survives compaction"，`resident-context.recipe.test.ts`；源自 OnSet 建议 5，2026-10-31 定口径）——`pins` 的快照在段起点取一份记忆索引，段内不刷新，整理后按当前实际再取。正是 PRD 要的行为。配方示例只列路径，Staffcraft 要的"每条带一行总结"由宿主自己的索引函数读出，记忆格式归宿主，不需要 reins 改动（2026-12-07 核对于 reins `main@2979468`）。**2026-12-08 更新**：reins 已内置 `memory({ index: true })`，Staffcraft 改用它（见上方回答）。
- **审批放行**（PRD 三-P0-11、14）：2026-12-07 数据模型审查后，Staffcraft **不用** `approval` 的 ask 暂停——它会让整个会话挂到用户批完为止，用户可能隔几小时才批，期间发给这个会话的消息都得排队。改为宿主的工具包装层拦下"问我"的调用、立即返回"已提待办"，批准后宿主执行、结果作投递回原会话，与外部 Agent 回执同一节奏。纯属宿主侧取舍，不需要 reins 改动；也不是 reins 的缺口。

## reins 主动告知：v0.37.0 升级说明（2026-12-29，已发布）

> 核对于 Staffcraft `main@ee24035`（brain 0.16.0、core 0.22.0）。版本：core 0.29.0、lowering-fetch 0.16.0、adapter-tanstack-ai 0.11.1；brain 0.21.1、agent 0.12.7、server 0.14.7、ui-agui 0.11.7、lowering-pi 0.10.1、tools-mcp 0.7.2、store-sqlite 0.5.8、store-pg 0.7.8、eval 0.6.6 只随依赖升级。**全部一起升**，装出两份 core 会让规则出错。

**从 v0.36.0 升到这一版不用改代码**；你们还没升 v0.36.0，要改的见上一条，可以直接升到这一版。

- 这一版改了模型自己钉的笔记怎么显示。你们的 `pins()` 只放项目说明、没给模型 `pin` 工具，显示不变。
- **可选：用户接了走 Anthropic 协议的千问时**。千问说完思考时签名是空的，旧版一律丢掉，它连着调工具时看不到自己上一步怎么想的。新版可以声明带回，默认不带：在 `brain-model.ts` 的 `anthropicMessages(model.modelId, base)` 里加 `anthropic: { acceptsUnsignedThinking: true }`。只对实测过的型号开，目前是 `qwen4-max` 和 `qwen3.8-flash`（经 OpenCode Go 测的，百炼直连没测过）。别对所有非 Claude 型号打开：会校验签名的上游收到空签名会一直报 400，会话就卡住了。不接这类型号就不用管。
