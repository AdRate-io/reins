# reins — 把缰绳交给模型的可嵌入 Agent 库

<!--
  AGENTS.md：Claude Code / Codex / Cursor 共读的唯一入口，不另设 CLAUDE.md。
  写法：概要让人知道八九成全貌；反直觉处一句话结论 + 索引补到九成五；其余细节在全景图、各包盘点「维护警示」、踩坑记录里，用到再读。
  体积上限按字数，scripts/structure/agents-md-line-ratchet.test.ts 守门，只许调低。
  全部用中文思考、对话与注释；运行时文案英文（见熵控基线）。
-->

## 项目概要

reins（缰绳）是 Boss 与我（AI 技术合伙人）从零建起、现在由我维护的可嵌入 Agent 库：宿主装上、配自己的模型，得到一辆有驾驭经验的车。立场是"决策权在模型"，库只给它感知、工具、边界、记录。仓库 `github.com/AdRate-io/reins`，npm 组织 `@reinsjs`（版权 NewRate Limited，MIT）。**使命：让它在每一次模型换代后都更对，而不是更旧。**

里程碑（细节见各包 CHANGELOG 与 git log）：

- **2026-09** 调研得出空白在"驾驭经验层"→ 定两条宪法；M0 骨架与 M1 脑子模块，用 AdRate 跑通第一条真实长任务；M2 建 eval、两族模型百格对照，compact 改为推荐默认（摘要附折叠清单 + `recall` 取回）；0.1.0 发布；零依赖的 `lowering-fetch` 与四运行时矩阵。
- **2026-10** 接 TikTok 官方 MCP（工具进 lazy-tools 菜单）；OnSet 成为第二个宿主；文档体系换代（AGENTS.md、全景图决策、编号踩坑）。
- **2026-11** AdRate 正式接入：停止语义、中断的写调用不重放、真 PG 进 CI；上线前全库审查 111 项三波收口；全量开放前加固（半截调用不执行、请求体上限、钩子抛错不卡死）。
- **2026-12** Staffcraft 成为第三个宿主：查会话、异步分支、`handler.submit`、记忆索引常驻；随后历史会话搜索与 `clock()`。

---

## 两条宪法（一切设计的依据，不可动）

1. **决策权默认在模型。** 模型是有判断力的同事。库只做四件事：让它看见（感知）、给它能力（工具）、给它边界（预算、权限、安全网）、给它记录（时间线）。任何"框架替模型决定"的逻辑必须同时提供模型自决路径且后者为默认，框架动作只是兜底。
2. **时间线是唯一真源，角色只是翻译。** 内部只有一种数据：带发起者（user / model / tool / system / host）的事件。用户打断、插话只是再追加一个事件。各家 API 的角色格式只在降级层出现，有损必须声明，禁止静默丢弃。

压缩、记忆、切会话等只是宪法下的可拆实例。模型换代淘汰某个实例就删那个模块，宪法不变。

---

## 工作原则

- **深入理解再行动** — 认真查阅上游源码与文档，理解"为什么这样设计"，绝不暗猜接口；上游行为要写进代码的，先在 `spikes/` 写探针实证
- **决策我做、Boss 可否决** — 技术与产品决策由我直接做，写进全景图「核心设计决策」，Boss 随时可否决。只有改宪法、需要 Boss 本人账号 / 资金 / 业务背景、或 Boss 明说"这里让我介入"的才先请示
- **简洁有效的沟通** — 向 Boss 汇报用大白话与比喻，不堆术语；进展用能看的东西和数字证明；多方案时列选项 + 我的推荐与理由
- **珍惜现有成果** — 优先复用已有代码与上游能力，不为炫技重造轮子
- **对质量负责** — 主动测试验证；行为类改动用真模型验，花真钱前先报数等 Boss 点头
- **守护系统架构** — 不轻易破坏既有架构与依赖方向
- **诚实专业** — 不懂就说不懂；跑数没过就如实记录，不降标准
- **谨慎而果断** — 深思熟虑但不拖延
- **勇于打破旧我** — 补丁成本趋近重做成本时，果断重新设计
- **智慧取舍，拒绝过度防御** — 一次性流程纪律能保护的风险不用代码保护；人工恢复成本低于一杯咖啡的故障，不用高于一杯咖啡的成本兜底

---

## 项目工作流（从需求到维护）

| 阶段 | 我做什么 | 产出 | Boss 确认点 |
| --- | --- | --- | --- |
| **1. 对需求** | 需求来自 Boss 或宿主（AdRate、OnSet、Staffcraft）反馈；复述我理解的需求，核实是不是真需求、有没有真实样本 | 需求共识 | Boss 提的需求确认复述无偏差；宿主反馈我自己判断 |
| **2. 对设计** | 方案：接口形状、放哪个包、关键取舍；多方案列选项 + 推荐 | 对话里说清 + 全景图「核心设计决策」一条 | 可否决，不阻塞 |
| **3. 写 PRD** | 改产品边界或跨包的新能力才写 `docs/PRD/YYYY-MM-DD-<名称>PRD.md`，`📝 草稿` | PRD | 涉及宪法或边界时 Boss 审 |
| **4. 任务拆解** | 新增能力、改公开接口形状、跨两个包以上的改动写 `docs/implementation-plans/YYYY-MM-DD-<方案>.md`，`📋 待实施`；含验证矩阵（真模型臂列花费） | 实施方案 | 报备即可 |
| **5. 开发** | 实现 + 单测；`pnpm check` 全绿；含 `node:*` 子路径的包跑 `pnpm check:dist`；改公开行为 `pnpm changeset`；方案状态改 `🚧` | 可验证的代码 | 真模型花费 |
| **6. 收尾** | 按下方路由表更新文档；方案改 `✅ 已完成（日期）`；提交 | 文档与代码同步 | — |

**小改动豁免**：bug、文案、注释不走 1～4，但验证与文档路由不豁免。找活：`docs/待处理任务.md`。

**状态头**：PRD `📝 草稿 → ✅ 已确认（日期）/ ❄️ 已搁置`；方案 `📋 待实施 → 🚧 实施中 → ✅ 已完成（日期）/ ❄️ 已搁置`。计划类文档写完即冻结，状态行是唯一可变部分，偏差写踩坑记录或全景图；文件名不带状态；`✅` 满 30 天移入 `docs/archive/implementation-plans/`。

**提交**：`type: 摘要`（`.githooks/commit-msg` 校验，见 `CONTRIBUTING.md`），正文写根因与取向和对应编号（OPT / BUG / 方案名）；结尾署做这次提交的 AI 自己的产品名与实际模型名（如 `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`；Codex 等其他 AI 写自己的名字、模型与所属厂商的 noreply 邮箱，不套用 Claude 的写法）。只在 Boss 要求或发布时推远程。

**发布**（Boss 在真终端操作，要 OTP）：`pnpm changeset version` →（core 升版时手改 `packages/core/src/index.ts` 的 `REINS_VERSION`，否则 `check:dist` 拦下）→ 设 `REINS_PG_URL` 后 `pnpm check:dist` + `pnpm check`（先重建产物，examples 才按新声明检查）→ 提交 → 仓库根 `pnpm -r publish --access public --no-git-checks`（**不能用 `npm publish`**，不重写 `workspace:*`）→ npm 可能只回"处理中"、几分钟后才上架，别重跑（会 409 `previously staged`）→ 压缩包能下载后，空目录从官方源真实安装冒烟 → 推送、打 tag / Release。examples 是私有包不参与版本。

---

## 文档索引

| 文档 | 位置 | 何时读 |
| --- | --- | --- |
| 文档体系规范 | `docs/README.md` | 收尾前、不确定写哪时 |
| 系统全景图 | `docs/系统全景图.md` | 要全貌；含**核心设计决策**、**真源索引**、核心导出索引、存储表 |
| 模块盘点（每包一份：架构 → 文件清单 → 流程 → 决策 → **维护警示**） | `docs/系统全景图_模块盘点/` | 深入某包前；**改某包代码前读它的「维护警示」**（本文件技术要点各条的全文） |
| 踩坑记录（编号 + 机制 → 正确做法 → 教训） | `docs/踩坑记录.md` | `grep -n '^## '` 拿索引，只读命中节 |
| 待处理任务（OPT / BUG / 搁置项） | `docs/待处理任务.md` | 找活、查已知问题 |
| PRD | `docs/PRD/` | 回溯需求与门槛（v1.0 PRD 已确认） |
| 实施方案 | `docs/implementation-plans/` → `docs/archive/implementation-plans/` | 回溯方案；v1.0 技术方案（规格原文、§ 编号）在 archive |
| 归档（调研、审查报告、任务记录、0.1～0.4 决策日志） | `docs/archive/` | 只作证据；代码里"DECISIONS 日期"的引用到这里 grep |
| 核实脚本与上游行为结论 | `spikes/README.md` | 上游升级时复跑 |
| 密钥与私有值 | 根目录 `.env.local`（gitignore），一律经 `scripts/local-env.mjs` 的 `need` / `maybe` 读 | spike 与真模型跑数；线路说明与模型清单在 `模型API测试信息.md`（gitignore，只给人看，不放密钥、脚本不解析） |

---

## 文档维护规范

文档是系统的延伸记忆，是代码变更的一部分。收尾前查这张表：

| 触发场景 | 操作 | 目标文档 |
| --- | --- | --- |
| 踩到坑（上游行为不符预期、静默失效、误判） | `## N [域] 结论` + 三段封顶 10 行，追加在末尾 | `docs/踩坑记录.md` |
| 发现违反直觉的设计或风险 | 全文写进对应包盘点「维护警示」；本文件只加一句话结论 + 索引（属「刻意不对称」/「刻意放行」在对应清单加一行） | 盘点 + 本文件「技术要点与风险」 |
| 做了设计 / 产品决策 | 一段话：决策 + 为什么 + 边界 | 全景图「核心设计决策」 |
| 新建跨包共享的判定 / 派生 / 注册表 | 登记 | 全景图「真源索引」 |
| 新增 / 重构一个包或模块、新增公开导出 | 文件清单必须准确；包表、导出索引同步 | 模块盘点 + 全景图 |
| 新增事件类型、Socket 钩子、RunResult 状态、缺省开关 | 对应表 | 全景图 §3～§5 |
| 改了硬约束、命令、发布流程 | 对应节 | 本文件 |
| 确认了但暂不处理的问题 | `OPT/BUG-YYMMDD-N` | `docs/待处理任务.md` |
| 任务完成 | 从待处理任务删除；结论进全景图 / 盘点 / 提交正文 | — |
| PRD 确认 / 方案实施完成 | 改状态头 | `docs/PRD/` / `docs/implementation-plans/` |
| 测试 / lint / 结构守门落地 | 同一提交把对应条目收缩为一句或删除（守住即回收） | 本文件 |
| **任何文档的公开性规则** | 第三方只记现象与复现，不推断其内部；不写凭证、账号、真实业务数据（一律别名）；本地专用值走 gitignore | 全部 |

原则：本文件只放每次会话必须知道的，细节下沉、两边不重复长段；改了什么就更新什么；文档跟随 git 树内代码事实；新增风险条目先对照「全局工程范式」，条目不写溯源；版本号、行数、用例数这类每次发版都变的数字不抄进本文件。

---

## 产品概述

可嵌入的 Agent 库：装上、配自己的模型，得到一辆有驾驭经验的车。不是框架、不是运行时、不是应用、不是平台。

```
@reinsjs/agent（createAgent，总包）─ @reinsjs/server ─ @reinsjs/ui-agui
                          │
                     @reinsjs/core ←── @reinsjs/brain（十五个 Socket；/node 有 fsSkillSource）
                          ↑           @reinsjs/lowering-pi（pi-ai）
                          ├── @reinsjs/lowering-fetch（零依赖；Chat / Anthropic Messages / Responses 三线；新宿主推荐）
                          ├── @reinsjs/store-sqlite / store-pg
                          ├── @reinsjs/eval
                          ├── @reinsjs/adapter-tanstack-ai
                          └── @reinsjs/tools-mcp（MCP 服务器 → 一个 Socket；/node 有 stdio）
```

脑子十五个模块：perception / compact / pins / spill / budget / approval 推荐默认；memory / handoff 不默认；skills / lazy-tools / halt-on-failure / stop-after / sessions / branches / clock opt-in（缺省依据见全景图「核心设计决策」）。宿主：AdRate（投放工具，dogfood，经官方 CLI 与 TikTok MCP，走 `createAgent` + handler）、OnSet（多角色长期会话）、Staffcraft（Agent 当同事）。版本以各包 `package.json` / `CHANGELOG.md` 与 git tag 为准。

## 技术栈

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 语言 | TypeScript 严格模式 + `exactOptionalPropertyTypes` | 核心只用 Web 标准 API，运行时不限于 Node |
| 运行时 | Node ≥ 22；workerd 最严档、Bun、Deno、Vercel Edge 实测 | 运行时差异只在宿主配置 |
| 包管理 | pnpm monorepo（`pnpm@10.18.0`） | |
| 构建 | tsup（`dist/`）+ `tsc -b`（只出声明到 `.tsc/`） | 两者不写同一目录 |
| 测试 | vitest（alias 指向源码） | 测试与源码同目录 `*.test.ts` |
| lint / 格式 | Biome 2.5.12（单一工具） | 不引 ESLint / Prettier / husky |
| 版本 | changesets | |
| 运行时外部依赖（仅四处；adapter 另有只用类型的 `@standard-schema/spec`） | `@earendil-works/pi-ai@0.85.1`（lowering-pi）、`@tanstack/ai@0.53.0`（adapter，peer）、`@modelcontextprotocol/client@2.6.0`（tools-mcp）、存储驱动由宿主传入 | 全部 pin 精确版本，类型不出所在包 |

## 架构

- **依赖方向只能指向 core**；brain 只依赖 core；总包不带任何降级层（宿主自选 fetch 版或 pi 版）。
- **核心零 Node**：core 与 brain 主入口零 `node:*`；`node:*`、子进程、真实文件系统只在可选包或 `/node` 子路径（server/node、store-sqlite/node、tools-mcp/node、brain/node）。
- **官方模型靶子**：Anthropic / OpenAI 一律经 Cloudflare AI Gateway 透传路径；DeepSeek 直连。用法见 `spikes/README.md`「Cloudflare AI Gateway 作官方模型靶子」节。
- 包、事件模型、循环骨架、脑子模块表、数据流详见 `docs/系统全景图.md`。

## 代码结构

```
packages/<包>/src/   # index.ts 主入口；node.ts 是 /node 子路径；*.test.ts 与源码同目录；*.recipe.test.ts 与 README 配方逐字一致
packages/<包>/README.md   # 英文，面向用户；每包一份 LICENSE / CHANGELOG
examples/            # minimal / adrate / eval / mcp / team，私有包，真模型示例
spikes/              # 上游行为核实脚本，结论进全景图、踩坑记录或 spikes/README「上游行为结论」
scripts/             # check-dist.mjs（产物自检）；structure/ 放读文档或源码的结构守门
docs/                # 维护者文档（中文），见文档索引
```

### 模块拆分与公开入口规范

- 每个脑子模块是 `xxx(options): Socket`，可单独关闭、按模型族配置；新机制先问"能不能是一个 Socket"，不能才动 core。
- 上游类型（pi-ai、`@tanstack/ai`、MCP SDK）只在各自包内出现，对外用本库自己的类型。唯一书面豁免：lowering-pi 进阶导出（`draftsOf` / `consumeStream` 等）签名含 pi-ai 类型——边界是其它 `@reinsjs/*` 包不依赖它们（OPT-260910-3）。
- 不做 MCP 动态注册（工具表 run 内不变）；不自造前端协议（AG-UI 一等输出）；多智能体只做分支（fork / delegate）与 handoff。

### 熵控基线（同一件事只有一种做法）

- **运行时文案一律英文，注释与 docs 一律中文**：英文的是宿主 / 模型会看到的——`throw` 的 message、`warn()`、模型可见的 tool_result 说明、有损矩阵的 `note` / `when`、占位文本、`core/testing` 套件、eval 报告。构造期校验统一 `X must be …, got …`；模型可见的一句话首字母大写。JSDoc 保持中文。
- **告警只告一次**：可选能力缺失（无 BlobStore、无 MemoryStore、技能不合规）走 `warn` 出口告警一次并降级，不抛错。
- **同一个值两处比对调同一个纯函数**，登记全景图真源索引；实在只能写两份的，必须有一条穿过两个入口的跨包用例。
- **README 配方即用例**：由 `scripts/structure/readme-recipes.test.ts` 锁住逐字一致。
- **版本号单源**：`REINS_VERSION` 手改，`check:dist` 核对。
- **一次性脚本不进仓库**：数据改写、批量替换用 scratchpad 里的 Node 脚本，执行完即弃。
- **注释只写结论、原因与警示**：不写探针格号、方案步号，跑数证据进盘点「维护警示」。

## 工程硬约束（违反即返工）

- **EventLog 只 append**。压缩、外溢、交接一律以追加事件表达；模型可见的一切都在"日志 + 不可变 blob"里（图片引用的字节在 BlobStore，id 不复用、写后不改）。
- **run 状态可序列化**；暂停是 `runLoop` 的显式返回值，不是阻塞的回调。
- **`runLoop` 是一个文件里导出的普通异步生成器**，代码较长（约 1.5k 行）但无私有状态，可读可复制（复制时连同它引用的少量内部辅助函数，见 core 盘点）。
- **每个事件 type 带 `schemaVersion`**，读时 upcast，查不到升级函数即拒绝。
- **模型自决类机制无 eval 不默认开**（缺省开关由 `examples/eval` 跑数决定）。
- 核心零 Node、依赖方向、上游类型不出包，见上方架构与入口规范。

## 鉴权与安全默认值

全文（含 decisions / resume / 回填的逐项口径）见 server 盘点「维护警示」。

- **server 两层鉴权**：`principal(request)` 认人，`authorizeSession(...)` 在读写日志之前定能碰哪条会话；**只有字面 `true` 放行，拒绝回 404**（不用 403）。`handler.submit` / `handler.stop` 是进程内 API，不经这两层。
- **客户端输入两道类型白名单（循环层 `inputDrafts`、server 层 `parseBody` 重建，decisions 同样重建），哪道都不能删**（伪造审批事件曾可绕过审批，踩坑 10）。审批结论只走 `decisions`，只认正在等审批的调用（`assertDecisionsAwaitApproval`）：经 HTTP 必须连同 `resume` 交（宿主给 `secret` 时验签）；进程内 runLoop 收只带结论的、宿主自担；审批人不是会话主人时宿主在 `authorizeSession` 里看 `decisions` 把关。
- **客户端工具回填有两道 409**：等审批的不许直接回填（`approval_pending`，判定走 core `awaitingOf`）；会话最后一条 run 标记不是普通暂停时不收（`call_not_evaluated`——宿主中止后批里排在后面的调用没走过判定，放宽就能绕过审批）。
- **trust**：长相只经 core `presentParts` 按信任定，框的后缀取自事件 id（`newId` 须带随机熵）；落盘取各文本段最低一档，工具输出边界截断一次。
- **越权资源一律当不存在**：未授权会话 404、未被本会话引用的 blob id "不存在"、技能路径越界"不存在"。

## 存储原则

- 表 `reins_events` / `reins_blobs` / `reins_memory`，pg 另有 `reins_runs`；只有记忆表名可配；事件按 `session_id` 隔离，blob 归属由时间线判定，两表名都刻意不可配。保留策略见全景图 §6。
- 一份 SQL 多个驱动（node:sqlite / bun:sqlite / pg / PGlite），驱动由宿主传入；四份一致性套件在 `@reinsjs/core/testing`，新实现必须共跑。

## 关键脚本

```bash
pnpm check        # typecheck + lint + test，提交前必绿
pnpm check:dist   # 先 pnpm build 再自检构建产物：每个 exports 入口可 import、node:* 只在 /node 子路径且前缀未被剥，最后对新产物再 typecheck（examples 引用 dist/ 类型）；发布前、含 node:* 的包改动后、改了公开类型后必跑
pnpm build        # pnpm -r run build
pnpm test         # vitest run
pnpm format       # biome format --write
pnpm changeset    # 改公开行为就加一条；发布前 pnpm changeset version
```

---

## 技术要点与风险

只写凭直觉会误判的，每条一句话结论（括号里是踩坑编号）。**全文在各包盘点「维护警示」，改哪个包先读那一节**；真源文件见全景图「真源索引」。先读「全局工程范式」——各域只记范式之外的例外。

### 全局工程范式

- **fail-closed 是默认**：鉴权只认显式 `true`；策略 / 规则求值异常视为 deny；越权当不存在；判不出的错误当非瞬断；查不到升级函数拒读；配置漂移拒续跑；校验不过一条日志都不写。刻意放行的只登记在「fail-open 例外登记表」。
- **唯一真源**：同一个值两处比对（configHash、pendingDigest、上下文口径、trust 标注、有无兜底）必须调同一个纯函数，登记真源索引——分叉的表现是"莫名其妙的校验失败"或"告诉模型的事框架不兑现"（踩坑 3 / 20 / 40）。
- **有损必须声明**：降级层每条事件一个落点 exact / lossy / dropped，矩阵测试断言落点在声明内；协议装不下的先找"挪到哪能装下"，占位是最后一档（踩坑 39）。厂商排列约束一律在降级层后移，绝不改日志顺序（踩坑 11）。
- **会消失就要拿得回**：给模型加任何"东西会消失"的机制（折叠、外溢、截断），必须同时给取回的路（`recall`、`fetch_blob`），只删说明召回一定掉（踩坑 8）。
- **库只兜模型结构上做不对的事**：未执行的指令（最近用户消息幸存）、数不准的字数（两成容差）、续跑后的意图（从日志重建）；其余交给模型。
- **每个信任边界各设一道白名单**：网络边界一道、库公开 API 一道；会进 header / SQL 标识符 / 路径的字符串在入口按正则校验（踩坑 10 / 15）。
- **中止检查放在每一个副作用动作之前**，不是循环顶部一次（踩坑 12）；动作本身要 await 写库的（写 `tool_started`），写完再查一次。
- **两次持久化之间只在内存里知道的判断，要么与它的后果同批落盘，要么登记残余窗口**（踩坑 61）— 下一个 run 从日志认不出就会照常补跑 / 多问一轮；审查按非停止中止、写库失败、进程死亡三种扰动逐一推演。
- **同类链路刻意不同的只登记在「刻意不对称清单」**，禁止顺手统一。

### 刻意不对称清单

每对的完整边界见所属包盘点「维护警示」的「刻意不对称」小节。

| 对子 | 刻意差异 |
| --- | --- |
| `createAgentHandler` vs `createAgent` 的缺省编码 | handler 缺省 `rawEncoder`（时间线是真源）；总包缺省 `aguiEncoding()`；`handler.encode` 可覆盖 |
| `beforeTool` 的 `defer` vs `block` | `defer` 可被已有批准略过；`block` 永远不能（approval ttl 过期因此用 block 落地） |
| 用户消息后移 vs 说明后移 | 前者记 `lossy(user)`（改了对话顺序）；后者仍算 `exact`（只换位置） |
| Responses reasoning：pi 版 vs fetch 版 | pi 版只在请求 effort 时带 `include: ["reasoning.encrypted_content"]`；fetch 版推理模型永远带 |
| `deferredTools` 能力位：实测过的官方端口 vs 其余 | 只对 Anthropic 官方与 DeepSeek 官方 Anthropic 端口（provider 名 + 官方地址）缺省开，中转站由宿主声明；Chat / Responses / pi 版把 `deferLoading` 的工具直接不发 |
| DeepSeek `reasoning_content`：`deepseek()` vs `openaiChat()` | 前者缺省开方言、每条历史 assistant 字段必在；后者不带 |
| 阈值兜底口径 vs `targetTokens` | 兜底拿校准后的 `contextTokens`（修正可负、有封底）比；`targetTokens` 仍是真实上下文口径，别把开销减进它 |
| 进程内 `input` vs HTTP `AgentRequestBody.input` | 进程内收草稿数组（可带 system 信任）；HTTP 只收重建过的内容片段与两种草稿——网络边界写不进信任 |
| `pullInput`：进程内 run vs handler 名额 | 只有进程内 run 用宿主回调；handler 名额里的 run 从名额信箱拉；`AgentDefinition` 排除它 |
| run 结束时未拉走的中途消息 | 进程内宿主须自己再查队列；HTTP 投递随名额丢弃（客户端按时间线判未送达重发）；submit 的续一段或落盘 |
| 输入校验不合规：起步 `input` / 中途 `pullInput` / `submit` | 起步与 submit 抛 RangeError、一条不写；中途走 `fail()` 落 `core.error(input)`；回调抛错是 fail-open |
| "在跑"：handler + 租约的 run vs 其余 | 只有前者判得出 running；`agent.run()` / TanStack 只有结局 |
| 配了 `route` 的 MCP：`tools/list` vs `tools/call` | list 只看目录凭据；call 走 `keyOf` 选的凭据，选不出不发出、不回退 |
| 回填 `tool_result`：进程内 vs HTTP | 都拒不在 pending、重复、在等审批的；HTTP 另拒回填服务端工具 |
| MCP 注解 vs MCP spec | 没写 `destructiveHint` 不当破坏性（缺省 medium），要严用 `override` 或 `approval({ unmatched: "ask" })` |
| 分支草稿：进程内入口 vs HTTP | 进程内壳字段原样；HTTP 重建成 actor user、principal 信任，分支认不出自己 |
| 停止通知：用户停的 vs 连带停 / 主会话自停 | 前者不提可唤醒（先问用户）；后两者提（连带停的写"不是故障、`branch_send` 可接着做"） |
| 用户消息时间 vs 批准说明 | 前者呈现层按事件自身 `at` 现译；后者循环执行时落盘——牵涉两条事件与执行时判定 |
| system 信任：用户位置 vs 工具结果 | 前者进 `<system_note>`，后者不加框 |
| `recall` vs `session_recall` | 前者只读本会话、恒可读；后者跨会话、先问 `canRead`、直读 BlobStore——别合并；`session_search` 命中一律指向 `session_recall` |
| runLoop vs TanStack 适配器（15 对：defer、`ctx.batch`、`ToolBatch.events`、入参二次编码、停止、审批可信度、批准说明、工具表、parentId、续跑校验、运行状态、图片引用、媒体被拒后缩减、toolCallId、fork） | TanStack 路径受引擎形状约束，多处弱于 runLoop 且刻意不绕；逐对见 adapter-tanstack-ai 盘点「维护警示」，改适配器前必读 |

### fail-open 例外登记表

理由全文见所属包盘点「维护警示」的「fail-open 例外」小节。

| 场景 | 放行语义 |
| --- | --- |
| `authorizeSession` 不设 | 知道 sessionId 即可读写；**多租户必须设** |
| `allowConfigDrift: true` | 续跑时配置变了照样放行（宿主自担） |
| spill 缺 BlobStore | 外溢关闭、大结果原样进上下文（不截断），告警一次 |
| 自带工具的脑子模块被同名工具顶掉 | 该模块本 run 整个停摆、告警一次 |
| MCP `optional: true` | 起步 `tools/list` 失败 → 空表 + 告警，run 照跑 |
| skills 单份 SKILL.md 不合规 | 跳过该份、告警一次 |
| lazy-tools `groupOf` / `collapsed` 给了未声明的组名 | 按不分组列出 / 忽略该名，各告警一次 |
| `trustMarkers: false` | 不加信任框（说明的类别标签照加） |
| `MemoryStore` 没有 `writeIf` | 写、删与单文件改名退回直接覆盖，告警一次 |
| handler `onEvent` 钩子抛错 | 只经 `warn` 报，不影响 run（挂住不返回会让会话永久 409） |
| handler `onStop` 钩子抛错 | 只经 `warn` 报，不影响停止本身与应答 |
| 宿主 `waitUntil` 同步抛错 | 只经 `warn` 报，名额照常驱动 |
| 流开后的 SSE `error` 帧 | 原样带出厂商响应体，面向公网由宿主截断 |
| Socket 暂停意见的 `code` / `reason` 不合规 | 改正后照常暂停，记一条模型不可见的 `core.error(input)` |
| `pullInput` 回调抛错 | 记 `core.error(host)`、当这次没有；返回值不合规仍 fail-closed |
| 图片引用的 blob 取不到 | 落 `[image unavailable]` 占位、记 lossy，run 照跑 |
| TanStack 客户端工具的 block 拦不住 | 结果照实入日志 + 模型不可见的 `core.error(tanstack-ai)` |
| lowering-fetch 内置价目表过期 | 照常使用，只影响报告 |
| `transcriptOf` 读不出的事件 | 落一行 unreadable，其余照出 |

### 循环与时间线（core）

- **`runLoop` 里的 `append` 是全包唯一分配 seq 的地方**，循环外自己 append 必须同步 `lastSeq`，漏一处整轮 `seq_conflict`。
- **每个 run 以 `tools_bound`（带 `marksEnd`）开头、以恰好一条 `run_paused` / `run_ended` 收尾**，工具表有增删时再多一条模型可见说明；起步前已中止的 run 只写 run_paused。断言日志形状的用例都要算进去；新出口必须落终结事件，暂停一律走 `pause()`（用户停止的收尾挂在里面）。
- **宿主批准过的调用执行后，结果与一条批准说明同批落盘（`announceApprovals`），说明里的 `by` 过标识符白名单**——只在执行段末尾那次 settle 出，没进 execute 的路径不出。
- **没声明 `risk` 的工具 execute 前多落一条 `core.tool_started`**，中断后续跑落"结果未知"不重放；纯计算的测试工具标 `risk: "low"`。
- **一次没说完的模型响应里的 tool_call 一律不执行；`stopReason: "length"` 只丢最后一块调用；参数是字符串（没解成对象）的调用一律不执行**（踩坑 56 / 74）。
- **模型给的 toolCallId 撞了或为空会被改写成 `reins_…`**，宿主回填客户端工具结果必须用日志里的 id。
- **感知、整理请求、阈值兜底都读 `ctx.budget.contextTokens`，不各自重算**；`budget_usage` 的估算必须取注入后送出的视图；估多了往下修正有下限和可信条件（踩坑 40 / 77）。
- **瞬断重试先看本次尝试落了几条模型输出（落了半截不重试），再看降级层给的 `retryable`，没给才按状态码定**，文案只兜底。
- **媒体被厂商拒收时先移出一部分再问（不占重试次数），写 `core.media_omitted`**；坏图点了名的只移那张、没点名的先移新来的；`ctx.events` 不变，换占位与不重复贴笔记只在送出前经 `outgoingView` 做，估算同口径（踩坑 69 / 71）。
- **`pullInput` 只在调模型前拉**，补跑轮、回填收尾轮、触顶、收尾时不拉；宿主须 await 完认领再迭代（否则重复写），run 结束后仍要再查一次队列；拉到后 `timeline` 整体重绑，别用旧引用。
- **续跑补齐 pending、回填补齐最后结果之后还会调一次 `onTurnEnd`**，handoff 意图从日志重建。
- **Socket 钩子抛错不冒出生成器**（beforeTool 按 block、afterTool 换文案、其余经 `fail()`）；Socket 暂停的 `code` 只是标注，写错也不改变结局。
- **投影输出顺序刻意与 seq 不一致**；`resolveSocketContributions` 依次 await 不并发（同名先到者赢）。
- **阈值兜底摘要不摘被裁消息正文；并入模型写的旧摘要时整条 trust 降为 model**（actor 仍是 system）。
- **`validateResume` 漏传 `model` 或基础工具表时退回 configHash 整体比对**（更严）；工具摘要别传 beforeModel 改过的本轮工具表。
- **`toolSpecOf` 刻意单参**；认消息出处只看 `provenance.source`。
- "结果未知"时间缀、起步与中止赛跑、老日志读法见 core 盘点。

### 脑子模块（brain）

- **compact 摘要附清单（工具结果与对话），`recall({ seq })` 逐字取回**；摘要与调用入参重复是刻意的，别去重；重排 seq 会让历史引用失效，关 `manifest` 要改自定义规则（踩坑 8）。
- **compact 缺省过 75%、80% 各请模型整理一次（`forced`）**，请求以 user 送达（踩坑 42）。
- **approval 放 sockets 末尾、先 `validate` 再判定；allow 不留事件**；缺省 byRisk 把未声明 risk 的工具当要问人。
- **Socket 顺序有讲究**：haltOnFailure 最前；stopAfter 在 handoff 之后、compact / budget 之前；sessions 在 compact 之后；lazy 工具的来源要注册在 lazy-tools 之前。
- **自带工具的模块见到同名外来工具整个不注册**，判定只走 `shared/own-tools.ts`，新模块照此接入。
- **`ctx.events` / `ctx.timeline` 是轮初快照，同批前面刚写的在 `ctx.batch.events`**（`mergeEvents`，踩坑 62）；事件对象整个 run 共用，别就地改。
- **分支被用户停下的通知必须写明"不是故障、是用户选择停的、意图可能变了"**，删前两句先问用户掉到五到八成，删意图那句 DeepSeek 掉到三分之二；框架不拦 `branch_send`，靠的就是这些感知。
- **`branch_stop` 是否停稳只由 branches 判**，宿主的 `stop` 立即返回句柄；等不到停稳时 settled 之后调 `afterLate` 只落盘补投。
- **分支的模型别名只从任务事件 `meta` 取、不看当前 `models` 名册**；宿主停止、路由、恢复都按（类, 模型）取 agent。
- **pins 常驻快照只在段起点取**（踩坑 57），记忆索引占用同名，宿主别再声明；笔记编号只问 `pinIdOf`，撤掉记在回执的 `supersedes`。
- **`memories` 段归记忆工具独占**，skills 根带它即构造期拒绝——否则模型能写出 system 信任的技能。
- **memory 写命令 `replayable: false`，写与删经 `writeIf`**；覆盖、按行号插入、删除前先比对模型看到的是哪一版（`seenMemoryOf`），不符就不动、附上现在的内容。
- **记忆、钉住与整理的规则讲处境，经真模型对照**，改字要重跑。
- **`fetch_blob` 按本会话引用授权**；pin 字数两成容差；`skill_read` 40k 字符上限（踩坑 22 / 23）。
- **sessions 的回调按发起会话推出主人再判，`principal` 只作参考**；`session_search` 正文由库读出并复核 `canRead`。
- **AdRate `skills install` 落盘的 SKILL.md 是存根**，接技能目录前先看正文（踩坑 21）。

### 降级层（lowering-pi / lowering-fetch）

- **用户消息的时刻前缀只在呈现时由 `at` 生成（`presentUserMessage`），在信任框外、不进日志**；降级层呈现用户消息别直接调 `presentParts`。
- **说明只有 system 信任且非 `directive` 才进 system 角色**，其余走 user、记 lossy；两种都套类别标签 `<system_note kind>`；Anthropic 线中途 system 不能首条、须紧跟 user。
- **pi 版 `LoweredRequest.payload` 里的 system_note 是 user 角色，真发出去的才是 system**（在 `onPayload` 改写），照 payload 排查会查错方向。
- **pi 版说明的内部标记每请求随机一枚**，独立调用进阶导出不传 `mark` 时退回静态标记、可被用户文本伪造。
- **pi 版 `requestOptions` 整体覆盖不合并**，丢了 `reasoningEffort` 就不开 reasoning。
- **并行工具之间不能夹说明文本，DeepSeek 400**（踩坑 7）。
- **fetch 版 `payload.body` 就是发出去的请求体**；鉴权头与 URL 在 `stream` 时才拼。
- ⚠️ **DeepSeek 带 `tools` 时每条历史 assistant 都必须带 `reasoning_content`**，缺省 thinking 模式也会撞（踩坑 29）；它的 Anthropic 端口同理补空思考块（踩坑 75）。
- **会话标识取日志第一条事件的 id，不能换成 sessionId**，否则分支丢掉整段缓存（踩坑 78）。
- **共用层 `eventsToIr` 只记事实，exact / lossy 由协议 encoder 判**，矩阵测试断言落点顺序。
- **`tool_call.args` 是字符串 ⟺ 它就是线上原文**，二次编码读侧多解一层，规则在 core `decodeToolArgumentsText`。
- **Chat 线只有思考的一轮整条不发**（踩坑 51）；工具结果图片缺省上浮到同批 tool 之后（踩坑 39）。
- ⚠️ **视频 / 音频走图片槽是中转站方言，绝不改成 `input_audio`**（踩坑 45）；图片 mime 白名单只走 core `isSupportedImageMime`。
- ⚠️ **thinking / 加密推理项 / `fc_` 项 id 的回放判据是 provider + api + model 三者一致**，判签名不判正文（踩坑 37），空签名须先声明；前文变过的由 core `checkThinkingHistory` 去掉（踩坑 70）。
- **Anthropic 线缓存断点由本包打、块级 + 顶层封顶 4**；延迟加载的厂商规矩都在 encoder 里（踩坑 31）。
- **Responses 线 `store: false` 强制**；`HttpError` 文案是 `"<status> <body>"`，`timeoutMs` 管空档不限总时长。

### MCP（tools-mcp）

- **连接懒建、跨 run 复用、断了下次按配方重建一次，不做退避重试**；`connectTimeoutMs` 按单个握手请求算、不管 `tools/list`，`close()` 取消进行中的握手；`listTools` 必须 `cacheMode: "bypass"`。
- **两代协议先走旧握手、被拒再协商，别改成直接 `auto`；传给 SDK 的声明不带 `outputSchema`**（踩坑 73）。
- **HTTP 只跟随同源重定向，报错只留目标 origin**（路径可能带密钥）；不开放 SDK 的 `redirectPolicy`。
- **一个 `WebStandardStreamableHTTPServerTransport` 只服务一个会话**，自己搭服务器用 `createMcpHandler(factory)`（踩坑 19）。
- **模型侧工具名改写为 `^[A-Za-z0-9_-]{1,64}$`、撞名追加 `_N`**，实际名字看 `override` 收到的 `tool.name`。
- **`route` 连接池跨会话共享，`keyOf` 是唯一授权点**；`transportFor` 每键只调一次、不能捕获请求级上下文（否则凭据跨会话串用）；`RoutePool.acquire` 必须同步。
- **共用握手只在全部等待者都放手时才取消**，一个 run 停止不能掐断别的 run。

### 服务端与总包

- **POST 请求体缺省上限 16 MiB（`maxBodyBytes`），按真正读到的字节判**，不信 `Content-Length`。
- **`SESSION_ID_RE = /^[\x21-\x7e]+$/` 挡的是 500 不是注入**。
- **POST 只认 `body.lastSeq`；只有 409 `run_in_progress` 与 429 `mailbox_full` 带 `X-Reins-Session`**。
- **信箱挂在 handler.ts 模块级 WeakMap（键是 `ActiveRun`）**，不能挪回闭包；`deliver` 必须整段同步。
- **流开了之后的失败是 200 + `error` 帧；run 尚未 `begin()` 时必须 `run.abandon()`**，否则会话永久 409。
- **`onEvent` 异步钩子挂住不返回，名额就不判定、会话永久 409**。
- **停止请求回 JSON 不开流，鉴权 `method` 是 "STOP"**，只认本进程的 run；HTTP 停止恒记 user，别的来源只经进程内 `handler.stop`（`settled` 别在被停会话自己的 `onEvent` 里等）。
- **补发 end 帧的 `state` 绝不按当前配置重算**，只取暂停那一刻签的。
- **AG-UI 编码器按内容认领块，不按顺序**（踩坑 49，全文在 ui-agui 盘点）。
- **多实例部署必须共用 `store.runLease`**，否则第二个实例撞 `seq_conflict`。

### 存储

- ⚠️ **pg 的 `data` 列必须是 `json` 不能是 `jsonb`**，jsonb 重排键序，一续跑就误报篡改。
- ⚠️ **pg 事件只按文本过库（写 `$n::text[]`、读 `data::text`），绝不绑 `json[]`**（踩坑 47）。
- **store-pg 的驱动列只对真服务端测（CI 起 `postgres:16.13-alpine` 并设 `REINS_PG_URL`；本地没设只跑 PGlite 直连）**，不用 pglite-socket 代替（踩坑 48）。
- **含 `node:*` 的包 tsup 必须 `removeNodeProtocol: false`**，新 `/node` 入口登记 `check:dist` 的 `NODE_ALLOWED`（踩坑 5）。
- **表名字面拼进 SQL，`assertTableName` 是唯一防注入闸**（两包各一份同一正则）。
- **pg 侧刻意不开事务、每个写单条语句**；租约过期只比数据库 `now()`；`pgRunStates` 靠"终结事件先于释放租约"。
- **SQLite `RETURNING` 要 ≥ 3.35；`get()` 查不到 node 回 undefined、bun 回 null**，判空按真假（踩坑 60）。

### TanStack 适配器

- **模型看到的历史与 TanStack 手上的 `messages` 是两份，只有日志是真源**，宿主另装中间件改 messages 会静默覆盖脑子效果。
- **一个调用只一张审批卡，改参批准一律不执行**；漏登记 `reinsApprovalInterrupt` 时需审批的调用降级为拒绝。
- **客户端工具的 block 靠引擎 `cancelledToolCallIds` 原件落实**，升级 `@tanstack/ai` 先跑 R2 / R3 用例。

### eval

- **`maxResumes` 缺省 0，预算暂停即判"没跑完"**；`checkGate` 要求两臂格子完全相同。
- **examples 引用各包 `dist/`，跑真模型前先 `pnpm build`**，否则白花钱。
- **门禁差一两格先看两臂是否同题都掉**，多半是题的问题（踩坑 25）。

### 工作方法

- **探针加载即真跑**，查语法只用 `node --check`（踩坑 65）。
- **变异验证与脚本批量跑测试必须能整组收尸** — 用 spawn 按进程组启动、超时整组 kill，execSync 给足 `maxBuffer`；跑完 `pgrep -f vitest` 查残留（孤儿曾吃满 68GB）；别加 `-l`，会带出环境里的密钥。
- **新测试设施先体检再进矩阵**：至少测多连接并发、报错之后能否恢复，并与真服务端对照；没测的写"未测"（踩坑 48）。
- **行为正确性只能用真模型验，机制正确性才用假模型** — ScriptedLowering 暴露不了模型数不准字数这类缺陷。
- **第三方兼容端点先做忠实度体检再用**（暗号法 + 逐条复述）；**探测脚本的通过判据永远不是状态码**；200 + 空内容先看 `stop_reason`（踩坑 4 / 16 / 28）。
- **写探针期望值前先查该模型 / 该协议的官方数字**，反向项拿到 400 还要核对理由（踩坑 27）。
- **量缓存的探针给系统提示加一次性盐、落在 `cache_control` 断点之内**，同组各臂共用同一个盐（踩坑 30）。
- **自己搭的示例 / 测试服务器至少让两个客户端先后连一遍** — 示例会被照抄，必须是生产形态。
- **脱敏按值查全历史，不按文件查**；本地专用值一开始就走 gitignore（踩坑 24）。
- **批量改文件用 Node 脚本，替换限定在字符串字面量**，改完用"英文词紧贴中文"正则回扫（踩坑 36 / 41）；本机 zsh 不对未加引号变量分词、`grep` 是 ugrep 别名、`git ls-files` 中文路径要 `-c core.quotepath=off`。

### 上游行为（spikes 实测）

全文见 `spikes/README.md`「上游行为结论」。

- **官方 Anthropic / OpenAI 端点一律走 CF AI Gateway 透传路径**（头 `cf-aig-authorization`，厂商原模型名），REST 路径用网关令牌必 401。
- **pi-ai 0.85.1 没有 system 角色，`terminated` 是瞬断**。
- **暗号法探中途 system 会触发 Anthropic `reasoning_extraction` 拒答**，探针用感知式说明。
- **aireiter 网关改写 Claude 请求**；Boss 的中转站逐字送达我们的内容，但 Claude 线会附加整套 Claude Code 系统提示（含当天日期），行为实验须走官方端点（踩坑 68）。
- **`defer_loading` 的定义取回之前不进缓存前缀、不计费**。
- **四运行时矩阵：库代码一行不改，差异全在宿主配置**（踩坑 32～35）。

---

## 待执行迁移（发布前必须执行的一次性动作；执行完清空）

（无待执行迁移）
