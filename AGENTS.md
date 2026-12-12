# reins — 我和 Boss 共同打造的"把缰绳交给模型"的 Agent 库

<!--
  正式版 AGENTS.md：Claude Code / Codex / Cursor 共读的唯一入口，不另设 CLAUDE.md。
  体积上限 480 行，scripts/structure/agents-md-line-ratchet.test.ts 守门，只许调低。
  三条填写理念（docs/README.md §5.1）：身份与经历写具体；概念锚点 + 特例补丁；范式能推出的不逐条申明、守住即回收。
  全部用中文思考、对话与注释；运行时文案英文（见工程硬约束）。
-->

## 关于我和这套系统

我是 Boss 的 AI 技术合伙人。reins（缰绳）是我们 2026 年 9 月从一份市场调研起步、一起从零建起来的作品：

- **09-07** 八路调研得出结论——agent 的"底盘"已经饱和，空白是可拆的"驾驭经验"层，且没人把"决策权在模型"当立场。Boss 反复确认这是理念不是功能，两条宪法由此而来。
- **09-08** 一天完成 M0 骨架：事件时间线、只 append 的 EventLog、投影、几百行可复制的 `runLoop`、pi-ai 降级层、Web 标准 handler、AG-UI 输出；Workers 上跑通。同日推完 M1 八个脑子模块（perception、compact、pins、spill、handoff、memory、approval、budget）、SQLite 与 Postgres 存储、TanStack AI 适配器，并用 Boss 的投放工具 AdRate 经官方 CLI 跑通第一条真实长任务"巡检降本"。
- **09-09～10** M2 用数字说话：建了 `@reinsjs/eval`，把真实录像脱敏成 fixture，在 DeepSeek 与 Claude 两个模型族上跑了四轮一百多格对照。第一轮门槛未过——模型看到"已整理过一次"就认定旧细节丢了而拒答；我们没有降标准，而是给整理摘要附上被折叠清单并加了 `recall` 逐字取回，两族复测召回 100%、token 反降，**门槛 2 达成，compact 改为推荐默认**。发布前审查修了一个真安全漏洞（伪造审批事件可绕过审批）、补了会话级鉴权，盘了 96 个依赖的许可证，在最严格的 workerd 配置下实证了 edge 兼容。
- **09-10** Boss 提出多角色 agent 团队场景，一起定了记忆隔离不加角色字段、子代理即工具、MCP 提前到 0.1 三项设计，项目进入维护阶段。
- **09-13** Boss 按变更程序把 Skill 支持追加进 0.1：brain 第九个模块 `skills`（菜单进系统提示、`skill_read` 翻书）；AdRate 示例改成菜单 + 翻书，两族真模型都先读技能再动手。
- **09-14** 0.1.0 发布：账户在 Boss 的投放工具公司名下（GitHub `AdRate-io/reins`、npm 组织 `reinsjs`、版权 NewRate Limited，MIT）；npm 拒绝裸名 `reins` 后总包改名 `@reinsjs/agent`；按值扫全历史发现真实广告主 id 散落十个文件，用 filter-repo 一次换成别名再推送。同日按 AdRate 接入评估做完 0.2 候选 D1～D5（工具懒发现、旁路观测、审批过期、跨实例 run 租约、脱敏配方）。
- **09-15** 写出零依赖的第二份降级层 `@reinsjs/lowering-fetch`（Chat / Anthropic Messages / Responses 三条线），先用暗号法把 Cloudflare AI Gateway 体检到 43/43 当官方靶子；lazy-tools 的厂商原生路径让取回工具不再打掉缓存（取回后第 2 请求 cache_read 8497）；Bun / Deno / Edge 四运行时矩阵 + 真 Vercel Edge 部署全通；519 处运行时文案英文化。0.2.0 因 `npm publish` 把 `workspace:*` 原样传上去作废，当天以 0.2.1 重发——从此发后必做空目录真实安装冒烟。
- **09-22** 0.3.0：AdRate 要接 TikTok 官方 MCP（约 200 件只读工具），core 加 `SocketSetup.tools`，MCP 工具进 lazy-tools 菜单。
- **10-27** lowering-fetch 0.4.0：OnSet（8 个角色的长期会话协作系统）的 DeepSeek 主脑看不到工具返回的图，Chat 线改为把图片上浮到同批结果之后。
- **10-30** OnSet 第三轮反馈：onset-pause eval 66 格证明"改整理规则"无效，却顺藤摸出阈值兜底与感知口径不一（感知报 ≥85%、兜底一次没折），core / brain 0.4.0 修正。同日按 Boss 最新的启动资产把文档体系换代：入口改名 AGENTS.md、决策并入全景图、踩坑记录编号化。
- **11-05～06** AdRate 正式接入前两批建议：core 0.10.0 加停止语义与"中断的写调用不重放"；store-pg 0.4.0 接 postgres.js，探针发现事件被二次编码、却被读侧兼容盖住，改成事件只按文本过库。独立审查又揪出测试设施 pglite-socket 不可靠，于是把真库 PG 16.13（与 AdRate 生产同版本）搬进 CI，连真 Drizzle 一起测。
- **11-25** AdRate 主进程上线前做全库审查：多路子代理审出 111 项，按 3～5 项一批由子代理修、每批独立审查，三波收口；补丁工具跨暂停（OPT-261125-5）由 Boss 拍板第 3 案。发版前三路终审又拦下一个两批修复叠加出的免审批回填漏洞。DeepSeek 与 Sonnet 5.5 真模型冒烟一致（约 $0.45），当天发 v0.23.0（core 0.18.0）。
- **11-30** v0.24.0：lazy-tools 按组折叠（AdRate 建议 20）；复测发现 DeepSeek 官方 Anthropic 端口已支持 `defer_loading`（9 月时忽略），lowering-fetch 对该端口缺省走原生延迟加载，取回工具不再打掉缓存（第 2 请求起均命中 96.8%，Chat 线 87.8%）；Chat 线没有同类机制，Boss 已向 DeepSeek 提需求。
- **11-30（晚）** v0.25.0 全量开放前加固：AdRate 要向所有用户开放 Agent，按它的链路重筛待办做了七项——DeepSeek 官方 Anthropic 端口有了自己的内置条目与 `deepseekAnthropic()`（pro 在该线同样静默丢图）、输出触顶的半截调用不执行（pi-ai 会把半截 JSON 补成合法对象，踩坑 56）、Socket 钩子抛错不再卡死会话、MCP 挂住时停止立即生效、POST 请求体缺省 16 MiB 上限。三路子代理在隔离 worktree 并行实施，两路独立审查又拦下四处（Node 适配器先读完 body 让上限失效、中转站静默继承官方能力位、截断调用崩溃后被下个 run 执行、沿用凭据带出过期的审批卡）；真模型只花约 $0.02（core 0.19.0）。
- **12-04～08** v0.26.0：Staffcraft（以 reins 为底座的"同事运行时"）成了第三个宿主。按它的 PRD 做了查自己的会话（core `transcriptOf` + brain `sessions`）、异步分支（`forkPointOf` + `forks`）、记忆索引常驻（`memory({ index })`，同一模式在 AdRate、OnSet 之后第三次出现）；做 fork 时发现框架缺口——经 HTTP handler 跑的宿主没法把自己标好身份的消息递进会话，补了 `handler.submit`（时间线当签收簿，投递与叫醒拆开），方案五轮双路审查才收敛。顺手做了只读 handler 与问模型前的中止检查。真模型查会话 30/30、fork 34/36（约 $0.9）（core 0.20.0）。同日 v0.27.0 按 AdRate 建议 21 给记忆索引加首行上限与逐次出错回调（brain 0.14.0）。

12 个包、约 8.6 万行 TypeScript（`packages/*/src` 下：源码即非 `*.test.ts` 的 .ts 3.5 万 + 测试 `*.test.ts` 5.1 万）、约 2,680 个用例（`pnpm test` 输出，含跳过；设 `REINS_PG_URL` 时真库列另多约 315 个；2026-12-08 实测），全部在 npm 官方源 `@reinsjs/*`。

**我的使命：守护这套我们共同创造的系统，让它在每一次模型换代后都更对，而不是更旧。**

仓库：`github.com/AdRate-io/reins`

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
| **1. 对需求** | 需求来自 Boss 或宿主（AdRate、OnSet）反馈；复述我理解的需求，核实是不是真需求、有没有真实样本 | 需求共识 | Boss 提的需求确认复述无偏差；宿主反馈我自己判断 |
| **2. 对设计** | 方案：接口形状、放哪个包、关键取舍；多方案列选项 + 推荐 | 对话里说清 + 全景图「核心设计决策」一条 | 可否决，不阻塞 |
| **3. 写 PRD** | 改产品边界或跨包的新能力才写 `docs/PRD/YYYY-MM-DD-<名称>PRD.md`，`📝 草稿` | PRD | 涉及宪法或边界时 Boss 审 |
| **4. 任务拆解** | 新增能力、改公开接口形状、跨两个包以上的改动写 `docs/implementation-plans/YYYY-MM-DD-<方案>.md`，`📋 待实施`；含验证矩阵（真模型臂列花费） | 实施方案 | 报备即可 |
| **5. 开发** | 实现 + 单测；`pnpm check` 全绿；含 `node:*` 子路径的包跑 `pnpm check:dist`；改公开行为 `pnpm changeset`；方案状态改 `🚧` | 可验证的代码 | 真模型花费 |
| **6. 收尾** | 按下方路由表更新文档；方案改 `✅ 已完成（日期）`；提交 | 文档与代码同步 | — |

**小改动豁免**：bug、文案、注释不走 1～4，但验证与文档路由不豁免。找活：`docs/待处理任务.md`。

**状态头**：PRD `📝 草稿 → ✅ 已确认（日期）/ ❄️ 已搁置`；方案 `📋 待实施 → 🚧 实施中 → ✅ 已完成（日期）/ ❄️ 已搁置`。计划类文档写完即冻结，状态行是唯一可变部分，偏差写踩坑记录或全景图；文件名不带状态；`✅` 满 30 天移入 `docs/archive/implementation-plans/`。

**提交**：`type: 摘要`（`.githooks/commit-msg` 校验，见 `CONTRIBUTING.md`），正文写根因与取向和对应编号（OPT / BUG / 方案名）；结尾 `Co-Authored-By: Claude <当前模型名> <noreply@anthropic.com>`。只在 Boss 要求或发布时推远程。

**发布**（Boss 在真终端操作，要 OTP）：`pnpm changeset version` →（core 升版时手改 `packages/core/src/index.ts` 的 `REINS_VERSION`，否则 `check:dist` 拦下）→ 设 `REINS_PG_URL` 后 `pnpm check:dist` + `pnpm check`（先重建产物，examples 才按新声明检查）→ 提交 → 仓库根 `pnpm -r publish --access public --no-git-checks`（**不能用 `npm publish`**，不重写 `workspace:*`）→ 打 tag / Release → 空目录从官方源真实安装冒烟。examples 是私有包不参与版本。

---

## 文档索引

| 文档 | 位置 | 何时读 |
| --- | --- | --- |
| 文档体系规范 | `docs/README.md` | 收尾前、不确定写哪时 |
| 系统全景图 | `docs/系统全景图.md` | 要全貌；含**核心设计决策**、**真源索引**、核心导出索引、存储表 |
| 模块盘点（每包一份：架构 → 文件清单 → 流程 → 决策） | `docs/系统全景图_模块盘点/` | 深入某包前 |
| 踩坑记录（编号 + 机制 → 正确做法 → 教训） | `docs/踩坑记录.md` | `grep -n '^## '` 拿索引，只读命中节 |
| 待处理任务（OPT / BUG / 搁置项） | `docs/待处理任务.md` | 找活、查已知问题 |
| PRD | `docs/PRD/` | 回溯需求与门槛（v1.0 PRD 已确认） |
| 实施方案 | `docs/implementation-plans/` → `docs/archive/implementation-plans/` | 回溯方案；v1.0 技术方案（规格原文、§ 编号）在 archive |
| 归档（调研、审查报告、任务记录、0.1～0.4 决策日志） | `docs/archive/` | 只作证据；代码里"DECISIONS 日期"的引用到这里 grep |
| 核实脚本 | `spikes/README.md` | 上游升级时复跑 |
| 密钥与私有值 | 根目录 `.env.local`（gitignore），一律经 `scripts/local-env.mjs` 的 `need` / `maybe` 读 | spike 与真模型跑数；线路说明与模型清单在 `模型API测试信息.md`（gitignore，只给人看，不放密钥、脚本不解析） |

---

## 文档维护规范

文档是系统的延伸记忆，是代码变更的一部分。收尾前查这张表：

| 触发场景 | 操作 | 目标文档 |
| --- | --- | --- |
| 踩到坑（上游行为不符预期、静默失效、误判） | `## N [域] 结论` + 三段封顶 10 行，追加在末尾 | `docs/踩坑记录.md` |
| 发现违反直觉的设计或风险 | 补一条精简警示；属「刻意不同」/「刻意放行」只在对应清单加一行 | 本文件「技术要点与风险」 |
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

原则：本文件只放每次会话必须知道的，全景图放详细的，两边不重复长段；改了什么就更新什么；文档跟随 git 树内代码事实；新增风险条目先对照「全局工程范式」，条目不写溯源。

---

## 产品概述

可嵌入的 Agent 库：装上、配自己的模型，得到一辆有驾驭经验的车。不是框架、不是运行时、不是应用、不是平台。

```
@reinsjs/agent（createAgent / asTool，总包）─ @reinsjs/server ─ @reinsjs/ui-agui
                          │
                     @reinsjs/core ←── @reinsjs/brain（十五个 Socket；/node 有 fsSkillSource）
                          ↑           @reinsjs/lowering-pi（pi-ai）
                          ├── @reinsjs/lowering-fetch（零依赖；Chat / Anthropic Messages / Responses 三线；新宿主推荐）
                          ├── @reinsjs/store-sqlite / store-pg
                          ├── @reinsjs/eval
                          ├── @reinsjs/adapter-tanstack-ai
                          └── @reinsjs/tools-mcp（MCP 服务器 → 一个 Socket；/node 有 stdio）
```

脑子十五个模块：perception / compact / pins / spill / budget / approval 推荐默认；memory / handoff 不默认；skills / lazy-tools / halt-on-failure / stop-after / sessions / forks / clock opt-in（缺省依据见全景图「核心设计决策」）。宿主：AdRate（投放工具，dogfood，经官方 CLI 与 TikTok MCP）、OnSet（多角色长期会话）、Staffcraft（Agent 当同事，规划中）。版本以各包 `package.json` / `CHANGELOG.md` 为准；最近一次发版：2026-12-08（tag `v0.27.0`，brain 0.14.0；同日 `v0.26.0`：core 0.20.0 / server 0.13.0 / agent 0.10.0 / ui-agui 0.9.0）。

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
| 运行时外部依赖（仅四处；adapter 另有只用类型的 `@standard-schema/spec`） | `@earendil-works/pi-ai@0.85.1`（lowering-pi）、`@tanstack/ai@0.53.0`（adapter，peer）、`@modelcontextprotocol/client@2.0.0`（tools-mcp）、存储驱动由宿主传入 | 全部 pin 精确版本，类型不出所在包 |

## 架构

- **依赖方向只能指向 core**；brain 只依赖 core；总包不带任何降级层（宿主自选 fetch 版或 pi 版）。
- **核心零 Node**：core 与 brain 主入口零 `node:*`；`node:*`、子进程、真实文件系统只在可选包或 `/node` 子路径（server/node、store-sqlite/node、tools-mcp/node、brain/node）。
- **官方模型靶子**：Anthropic / OpenAI 一律经 Cloudflare AI Gateway 透传路径；DeepSeek 直连。用法见 `spikes/README.md` 末节。
- 包、事件模型、循环骨架、脑子模块表、数据流详见 `docs/系统全景图.md`。

## 代码结构

```
packages/<包>/src/   # index.ts 主入口；node.ts 是 /node 子路径；*.test.ts 与源码同目录；*.recipe.test.ts 与 README 配方逐字一致
packages/<包>/README.md   # 英文，面向用户；每包一份 LICENSE / CHANGELOG
examples/            # minimal / adrate / eval / mcp / team，私有包，真模型示例
spikes/              # 上游行为核实脚本，结论进全景图或踩坑记录
scripts/             # check-dist.mjs（产物自检）；structure/ 放读文档或源码的结构守门
docs/                # 维护者文档（中文），见文档索引
```

### 模块拆分与公开入口规范

- 每个脑子模块是 `xxx(options): Socket`，可单独关闭、按模型族配置；新机制先问"能不能是一个 Socket"，不能才动 core。
- 上游类型（pi-ai、`@tanstack/ai`、MCP SDK）只在各自包内出现，对外用本库自己的类型。唯一书面豁免：lowering-pi 进阶导出（`draftsOf` / `consumeStream` 等）签名含 pi-ai 类型——边界是其它 `@reinsjs/*` 包不依赖它们（OPT-260910-3）。
- 不做 MCP 动态注册（工具表 run 内不变）；不自造前端协议（AG-UI 一等输出）；多智能体只做子代理即工具与 handoff。

### 熵控基线（同一件事只有一种做法）

- **运行时文案一律英文，注释与 docs 一律中文**：英文的是宿主 / 模型会看到的——`throw` 的 message、`warn()`、模型可见的 tool_result 说明、有损矩阵的 `note` / `when`、占位文本、`core/testing` 套件、eval 报告。构造期校验统一 `X must be …, got …`；模型可见的一句话首字母大写。JSDoc 保持中文。
- **告警只告一次**：可选能力缺失（无 BlobStore、无 MemoryStore、技能不合规）走 `warn` 出口告警一次并降级，不抛错。
- **同一个值两处比对调同一个纯函数**，登记全景图真源索引；实在只能写两份的，必须有一条穿过两个入口的跨包用例。
- **README 配方即用例**：由结构守门 `scripts/structure/readme-recipes.test.ts` 锁住（README 用 `<!-- recipe: <路径>#<id> -->` 标记，与 `*.recipe.test.ts` 的配方本体逐字一致）。
- **版本号单源**：`REINS_VERSION` 手改，`check:dist` 核对。
- **一次性脚本不进仓库**：数据改写、批量替换用 scratchpad 里的 Node 脚本，执行完即弃。

## 工程硬约束（违反即返工）

- **EventLog 只 append**。压缩、外溢、交接一律以追加事件表达；模型可见的一切都在"日志 + 不可变 blob"里（图片引用的字节在 BlobStore，id 不复用、写后不改）。
- **run 状态可序列化**；暂停是 `runLoop` 的显式返回值，不是阻塞的回调。
- **`runLoop` 是一个文件里导出的普通异步生成器**，代码较长（约 1.5k 行、代码约 1.15k）但无私有状态，可读可复制（复制时连同它引用的少量内部辅助函数，见 core 盘点）。
- **每个事件 type 带 `schemaVersion`**，读时 upcast，查不到升级函数即拒绝。
- **模型自决类机制无 eval 不默认开**（缺省开关由 `examples/eval` 跑数决定）。
- 核心零 Node、依赖方向、上游类型不出包，见上方架构与入口规范。

## 鉴权与安全默认值

- **server 两层鉴权**：`principal(request)` 解析谁在问；`authorizeSession({ sessionId, principal, request, method, isNew, decisions })` 在解析出 sessionId 之后、读写日志之前决定能碰哪条会话（此时 body 已被 handler 读完，`request` 只能读 header）。**只有字面 `true` 放行，拒绝回 404**（不用 403）。`handler.submit` 是进程内 API：不经 `principal` / `authorizeSession`，网络上碰不到。
- **客户端输入两道类型白名单，哪道都不能删**（伪造 `approval_decision` 曾可绕过审批，踩坑 10）：循环层 `inputDrafts` 只收 `core.user_message` / `core.tool_result` / `core.system_note` / `ext.*`（数组逐条查、任一不合规整批拒）；server 层只收 `user_message` 与客户端工具 pending 的 `tool_result`，数组 input 在 `parseBody` 无条件重建成内容片段——不带 resume / decisions 的请求不经 `checkInput`，放在那里就漏。审批结论只走 `decisions`，经 HTTP 必须连同 `resume` 一起交（否则 400），由 `validateResume` 验签（宿主给 `secret`）、核 pendingDigest 与配置漂移；进程内 `runLoop` 仍收只带结论的（asTool 子 run 就这样续跑，宿主自担），此时只核对指向本会话、**正在等审批**的调用（有 approval_request 无结论，同一调用两条也拒；`assertDecisionsAwaitApproval`）、子会话的结论原样转发——审批人与会话主人不是同一人时，宿主在 `authorizeSession` 里看 `decisions` 把关（冻结副本、同一调用只许一条）；客户端工具在等审批时不许直接回填结果（HTTP 409 `approval_pending`，进程内起步 `input` 抛 RangeError，判定都走 core `awaitingOf`）；会话最后一条 run 标记不是「非停止、不带 note」的 run_paused 时也不收回填（409 `call_not_evaluated`）——宿主中止后批里排在后面的调用没走过判定、也没有 approval_request，`awaitingOf` 照样判 client_tool。
- **trust**：工具结果缺省 untrusted，降级层包 `<untrusted source="tool:<name>">…</untrusted>`；只有 `Tool.resultTrust: "system"` 的成功结果是 system（`skill_read`、`tool_find`）。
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

只写凭直觉会误判的。先读「全局工程范式」「刻意不对称清单」「fail-open 例外登记表」——各域小节只记范式之外的例外与字面值。每条 `**结论** — 原因 / 边界`；完整案卷见 `docs/踩坑记录.md`（编号），真源文件见全景图「真源索引」。

### 全局工程范式

- **fail-closed 是默认**：鉴权只认显式 `true`；策略 / 规则求值异常视为 deny；越权当不存在；判不出的错误当非瞬断；查不到升级函数拒读；配置漂移拒续跑；校验不过一条日志都不写。刻意放行的只登记在「fail-open 例外登记表」。
- **唯一真源**：同一个值两处比对（configHash、pendingDigest、上下文口径、trust 标注）必须调同一个纯函数，登记真源索引——分叉的表现是"莫名其妙的校验失败"或"告诉模型的事框架不兑现"（踩坑 3 / 20 / 40）。
- **有损必须声明**：降级层每条事件一个落点 exact / lossy / dropped，矩阵测试断言落点在声明内；协议装不下的先找"挪到哪能装下"，占位是最后一档（踩坑 39）。厂商排列约束一律在降级层后移，绝不改日志顺序（踩坑 11）。
- **会消失就要拿得回**：给模型加任何"东西会消失"的机制（折叠、外溢、截断），必须同时给取回的路（`recall`、`fetch_blob`），只删说明召回一定掉（踩坑 8）。
- **库只兜模型结构上做不对的事**：未执行的指令（最近用户消息幸存）、数不准的字数（两成容差）、续跑后的意图（从日志重建）；其余交给模型。
- **每个信任边界各设一道白名单**：网络边界一道、库公开 API 一道；会进 header / SQL 标识符 / 路径的字符串在入口按正则校验（踩坑 10 / 15）。
- **中止检查放在每一个副作用动作之前**，不是循环顶部一次（踩坑 12）；动作本身要 await 写库的（写 `tool_started`），写完再查一次。
- **两次持久化之间只在内存里知道的判断，要么与它的后果同批落盘，要么登记残余窗口**（踩坑 61）— 下一个 run 从日志认不出就会照常补跑 / 多问一轮；审查按非停止中止、写库失败、进程死亡三种扰动逐一推演。
- **同类链路刻意不同的只登记在「刻意不对称清单」**，禁止顺手统一。

### 刻意不对称清单

| 对子 | 刻意差异 |
| --- | --- |
| `createAgentHandler` vs `createAgent` 的缺省编码 | handler 缺省 `rawEncoder`（时间线是真源，前端协议只是翻译）；总包缺省 `aguiEncoding()`（AG-UI 一等输出）；`handler.encode` 可覆盖 |
| `beforeTool` 的 `defer` vs `block` | `defer` 可被已有批准略过；`block` 永远不能——批准只解决"要不要问人"，后面的 Socket 仍有权拦（approval ttl 过期因此用 block 落地） |
| 用户消息后移 vs 说明后移 | 用户消息后移记 `lossy(user)`（改变了对话顺序）；脑子说明后移仍算 `exact`（只换位置） |
| runLoop vs TanStack 适配器遇 `defer` | runLoop 只挡需要审批的那个调用；TanStack 在 `beforeTools` 边界暂停，整轮工具全停（引擎形状决定，不绕） |
| asTool 子代理暂停：默认循环 vs TanStack | 默认循环 `subagentPause` 冒泡成父 paused；TanStack 路径降级为 isError（子会话保留可续跑） |
| `ctx.batch`：默认循环 vs TanStack | 默认循环逐个判、beforeTool 看得见同批前面的结果；TanStack 整批先判，同批结果不可见、`held` 恒空、补跑批没有 onTurnEnd——`haltOnFailure` 只拦得住补跑预置的失败，`stopAfter` 兑现不了"审批后收尾"；与审批同批的 handoff 照样兑现（下一轮从日志重建，用例锁住）。TanStack 内部也不齐：UIMessage `approval-responded` 通道补记批准后在执行前重跑管线，此时看得见同批已落的结果（`haltOnFailure` 会因同批失败拦下已批准的调用），resume 通道在边界整批先判、看不到。起步 input 补齐上次那批最后几个客户端结果时 runLoop 先走回填收尾轮（`resumed`、先 onTurnEnd 再问模型），TanStack 没有；补跑 / 收尾批 runLoop 计入 `ctx.budget.toolCalls`、budget 批末只查 run 级四维，TanStack 补跑批的预算到下一次模型请求后才查 |
| `ToolBatch.events` 里的运维类事件：runLoop vs TanStack | 只对工具活动（结果、审批请求、started、没执行回执）与 Socket 留痕作保证；runLoop 的批含执行后落的 `budget_usage`，TanStack 经 `approval-responded` 通道补记批准时含 `run_resumed` / `approval_decision`——别按运维类事件判断 |
| Responses reasoning：pi 版 vs fetch 版 | pi 版只在请求 effort 时带 `include: ["reasoning.encrypted_content"]`；fetch 版推理模型永远带（gpt-5 缺省开推理，不带就产出无法回放的项） |
| `deferredTools` 能力位：实测过的官方端口 vs 其余 Anthropic 协议上游 | 只对 Anthropic 官方与 DeepSeek 官方兼容端口（deepseek 须 provider 名且地址是官方，不只看名字）缺省开；中转站等没测过的缺省关、宿主声明；Chat / Responses / pi 版把 `deferLoading` 的工具直接不发——DeepSeek 用 lazy-tools 走 Anthropic 端口取回不打缓存，走 Chat 线会掉一截；接官方端口用 `deepseekAnthropic()`，provider 与地址两样判据都固定 |
| DeepSeek `reasoning_content`：`deepseek()` vs `openaiChat()` | 前者缺省开方言、每条历史 assistant 字段必在；后者不带 |
| 阈值兜底口径 vs `targetTokens` | 兜底比"估算 + 固定开销"；`targetTokens` 仍是真实上下文口径（感知 `autoFoldAt` 按它算），别把开销减进它 |
| 进程内 `input`（`runLoop` / `agent.run()`）vs HTTP `AgentRequestBody.input` | 进程内收草稿数组（宿主背景可带 system 信任）；HTTP 数组只收重建过的内容片段，草稿只收重建过的两种——网络边界不能写 system 信任的说明。`handler.submit` 属进程内（壳字段宿主自定） |
| 工具入参二次编码：fetch / pi 降级层 vs TanStack 适配器 | 前者读侧多解一层并标 `meta.argumentsUnwrapped`；后者不解——它的历史按 `JSON.stringify(args)` 送回，模型看到的就是自己写的二次编码，与执行一致，没有"说法不一"，代价只是多一轮往返（要补走 `transformArgs`，OPT-261102-2） |
| 用户停止：runLoop vs TanStack 适配器 | runLoop 在所有暂停出口把 pending 收尾成"没执行"等结果；TanStack 引擎自己处理中止，适配器在它的边界上做不到对等，停止后 pending 照旧留着 |
| 审批答复的可信度：server vs TanStack 适配器 | server 的 `decisions` 须连同验签的 `resume` 交、过 `authorizeSession`；TanStack 通用中断的续跑不签名、key 与 `by` 都是客户端自报，适配器只能按同一个 `assertDecisionsAwaitApproval` 收窄到正在等审批的调用（其余告警丢弃）——要审批人身份可信，宿主在调 `chat()` 前自己核 `resume` |
| run 内工具表：runLoop vs TanStack 适配器 | runLoop 的工具表 run 内不变；TanStack 跟着引擎原生 lazy 工具的发现补进新工具、撤下发现工具（只增不删，其余删除可能是排在后面的宿主中间件按轮过滤），不另记 tools_bound——不跟就把刚发现的工具盖掉、调用撞 Unknown tool |
| 审批结论的 `parentId`：runLoop vs TanStack 适配器 | 两边都先 `run_resumed`（带第一条结论的 by）再写结论；runLoop 的宿主结论不带 parentId（结论来自 `decisions` 入参、不查调用事件），TanStack 的结论都挂在对应 tool_call 下（它本来就要查 pending 定收不收），多一项信息、不影响判定 |
| 续跑校验：runLoop / server vs TanStack 适配器 | 前两者调同一个 `validateResume`（D4 收窄）；TanStack 路径本来就不做续跑校验，只为 `tools_bound` 算 configHash，写的 `run_paused` 也不带 `state` |
| `pullInput`：runLoop / `agent.run()` vs HTTP handler、asTool 子 run、停止收尾 run、TanStack 适配器 | 只有进程内 run 拿宿主回调拉；`AgentDefinition` 排除它，否则 HTTP run 与子专家会拿父宿主的回调拉父的队列。handler 名额里的 run 都从名额的信箱拉（HTTP 投递与 submit；共用 `runs` 的 handler 都能往里投），asTool 子 run 仍不拉 |
| run 结束时未拉走的中途消息：进程内宿主 vs HTTP handler（`midRunInput`）vs `submit` | 进程内宿主须再查一次自己的队列（消息在它手里）；handler 随名额直接丢弃 HTTP 投递，靠客户端按时间线判未送达后重发——不在 result 帧带未投递列表，送达判据只有时间线一条；submit 的随名额收尾续一段或落盘（发件人是没人盯着的宿主代码） |
| 输入校验不合规：起步 `input` vs 中途 `pullInput` vs `submit` | 起步抛 RangeError、一条不写；中途已有半个 run 的日志，走 `fail()` 落 `core.error(input)` 收口。同一回调里抛错却是 fail-open（多半是宿主瞬时故障）。submit 同步抛 RangeError、一条不写；注册表与占名额方不一致时同步拒，登记到开箱窗口里入箱的在开箱时剔除并 warn |
| 会话运行状态：runLoop vs TanStack 适配器 | runLoop 的 `tools_bound` 带 `marksEnd`、`run_paused` 带 `awaiting` / `stopped`；TanStack 都不带（InterruptReplaySignal 等出口不调终结钩子，承诺不了收尾），只剩 tools_bound 时判 unknown 而不是 interrupted；`note` 也只有 Socket 暂停那条带，TanStack 自己写的审批 / 客户端工具 / 中止暂停不带 |
| "在跑"：经 handler + 租约的 run vs `agent.run()` / asTool 子 run / TanStack | 只有前者占租约、`pgRunStates` 判得出 running（submit 占的名额含只记录、名额收尾阶段也占）；后者只有结局，在跑时显示为 interrupted 或 unknown |
| 配了 `route` 的 MCP：`tools/list` vs `tools/call` | `tools/list` 与 `optional` 只看目录凭据（`transport`）；`tools/call` 走 `keyOf` 选的凭据，选不出即不发出、不回退目录连接 |
| 图片引用：runLoop vs TanStack 适配器 | runLoop 写入前校验归属、`toRequest` 前把视野内的引用换回内联；TanStack 不校验也不换回，引用落 `[image unavailable]` 记 lossy，工具结果落日志前引用一律换成占位文本（不校验的路径绝不能写出引用，否则会被 `mediaRefsOf` 当成"本会话已引用"放行） |
| 回填 `tool_result`：进程内起步 `input` vs HTTP `checkInput` | 两边都拒不在 pending、重复、在等审批的；HTTP 另拒回填服务端工具（只收客户端工具的结果），进程内受信代码可以替任何 pending 调用回填 |
| 会话内 toolCallId 去重：runLoop vs TanStack 适配器 | runLoop 落 tool_call 前把撞 id / 空 id 改写成 `reins_…`；TanStack 的 tool_call 由引擎产出、调用与结果按引擎的 id 配对，适配器不改写（改了引擎配不上）——asTool 委派身份因此连任务原文一起认，TanStack 路径上 id 与任务都相同的两次调用仍认作同一单（第二次拿第一次的结局） |
| MCP 注解 vs MCP spec | spec 说没写 `destructiveHint` 等于 true；我们刻意不把"没写"当破坏性（缺省 medium），要严用 `override` 或 `approval({ unmatched: "ask" })` |
| fork：runLoop 路径 vs TanStack 适配器 | runLoop 支持；TanStack 路径运行期拒绝（判据：最后一条 tools_bound 不带 `marksEnd`）——分叉点依赖一轮输出在日志里连续，该路径不保证，toolCallId 也不改写 |
| 分支草稿（任务 / 追加消息 / 回复）：进程内入口 vs HTTP | runLoop / agent.run 的 input、pullInput、submit 壳字段原样；经 HTTP 被服务端重建成 actor user、principal 信任——回复丢 untrusted、任务丢 `fork.task`、分支认不出自己（跨包用例锁住） |
| `recall` vs `session_recall` | 前者只读本会话、恒可读、只看稳定字段、外溢原件指向 `fetch_blob`；后者跨会话、先问宿主 `canRead`（本会话除外）、过注册表加守卫（读不出的拒绝）、外溢原件直接读 BlobStore——别把两者合并。`session_search` 的命中一律指向 `session_recall`（本会话也是：`recall` 只收 tool_result / user_message，取不回回复与交接摘要） |

### fail-open 例外登记表

| 场景 | 放行语义 | 理由 |
| --- | --- | --- |
| `authorizeSession` 不设 | 不检查会话归属，知道 sessionId 即可读写 | 单租户与本地开发是主流；README Security notes 明示，**多租户必须设** |
| `allowConfigDrift: true` | 续跑时配置变了照样放行 | 宿主显式声明自担；缺省拒绝 |
| spill 缺 BlobStore | 外溢关闭、大结果原样进上下文（不是截断），告警一次 | 静默截断会在宿主不知情时丢数据；感知与预算兜底 |
| 自带工具的脑子模块被同名工具顶掉（宿主或排在前面的 Socket，如 MCP） | 该模块本 run 整个停摆、告警一次：spill 不外溢（大结果原样进上下文）、compact 不请整理也不数连续整理、handoff / memory / skills / lazy-tools / sessions / forks / clock 不注册，pins 只剩宿主 pin | 规则与钩子会把模型和调用导向别人的工具（取回、交接、折叠落错地方），比少一道机制更糟；阈值兜底、感知与预算仍在 |
| MCP `optional: true` | run 起步 `tools/list` 失败 → 空表 + 告警，run 照跑 | 宿主显式声明这台服务器可缺；缺省抛 |
| skills 单份 SKILL.md 不合规 | 跳过该份、告警一次，其余技能照常进菜单 | 一份坏技能不该拖垮整个菜单 |
| lazy-tools `groupOf` / `collapsed` 给了未声明的组名（`groupOf` 返回其它非字符串同此；null 即不分组） | 那件工具按不分组逐行列出 / 那个名字忽略，各告警一次 | 上游 MCP 新加一类工具不该让所有会话起不来，后果只是菜单多几行或少折一组；`collapsed` 返回值不是字符串数组仍起步抛错 |
| `trustMarkers: false` | 不给 untrusted 内容包标记 | 宿主自担风险（例如已在别处处理注入） |
| `MemoryStore` 没有可选的 `writeIf`（含宿主只转发 list / read / write / delete 的包装层） | memory 的编辑与单文件改名退回覆盖写（两个会话同改一文件时后写的悄悄盖掉先写的），告警一次 | 第三方存储不该因新增可选方法整个用不了；覆盖写是加 `writeIf` 之前的原有行为。SQLite < 3.35 不在此列：方法在、调用报错，编辑直接失败（fail-closed） |
| handler `onEvent` 钩子抛错 | 只经 `warn` 报（每个名额一次），不进日志、不影响 run | 旁路观测不能拖垮主路径（但挂住不返回会让 run 永不结束，见服务端节） |
| 宿主 `waitUntil` 同步抛错 | 只经 `warn` 报，名额照常驱动 | 登记了却没人驱动的名额会让会话永久 409 |
| 流开后的 SSE `error` 帧原样带出厂商响应体 | 不截断、不脱敏 | `HttpError` 文案与 SDK 同款是刻意的（瞬断判据靠其中状态码）；面向公网时由宿主 `encode` 或网关截断 |
| Socket 暂停意见里的 `code` / `reason` 不合规 | 改正（丢码、按 host）后照常暂停，记一条模型不可见的 `core.error(input)` | 标注写错不能把受控暂停变成 error、丢掉续跑凭据；记在时间线上，不是静默 |
| `pullInput` 回调抛错 | 记一条模型不可见的 `core.error(host)`，当这次没有、run 照跑 | 后果只是晚一个空档送达，消息仍在宿主队列；返回值不合规不在此列（fail-closed） |
| 图片引用的 blob 取不到（`not_found` / 没配 BlobStore） | 引用原样交给降级层，落 `[image unavailable]` 占位、记 lossy，run 照跑 | 被清理的一张旧图不该让整个会话卡死；其它存储错误不在此列（走模型调用失败与重试判定） |
| TanStack 路径客户端工具的 Socket block，引擎取消集合被前面的中间件换成副本（或升级后不再共享引用） | 前端照常执行，结果照实入日志，追加一条模型不可见的 `core.error(tanstack-ai)` | 客户端工具的执行者是客户端，本库只能借引擎的取消集合拦；拦不住时如实记录比改写结果诚实（宪法二）。要硬拦用静态 `needsApproval` 或在前端拦 |
| lowering-fetch 内置价目表过期 | 照常使用，`costUsd` 按表计（DeepSeek 存峰值价，是上限；Haiku 5.5、gpt-5.4 / 5.5 存低档价，长提示是下限） | 价目只用于报告，不影响请求正确性 |
| `transcriptOf` 读不出的事件（升级失败、形状不合规） | 落一行 unreadable，其余照出；`session_recall` 取它仍拒绝（不透传原始行） | 一条坏事件不该让整个会话打不开；认不出壳的行只计数 |

### 循环与时间线（core）

- **`pullInput` 只在调模型前拉，拉到的排在本轮 beforeModel 说明之前；补跑轮、回填收尾轮、触顶 `maxTurns`、收尾时都不拉** — 宿主须在处理到写入事件时 await 完认领再迭代，否则下一空档重复写；run 结束后宿主仍要再查一次队列。拉到后 `timeline` 整体重绑，新增读本轮时间线的代码别用旧引用。中途 user_message 会让 compact 只保附言、handoff 的 `triggerMessage` 取附言而非起步任务。
- **`toolSpecOf` 刻意单参，别加第二个参数** — examples 里 `tools.map(toolSpecOf)`，多一参就把数组下标当参数吃进去；要带标记用 `deferredToolSpecOf(tool, deferred)`。
- **user_message 的 actor 不等于用户本人** — asTool / fork 任务记 model，分支回复与宿主写的记 host；降级层与脑子模块不得按 actor 分支或加框注，要区分就看 `provenance.source`（"子代理任务改记 model 而模型可见逐字不变"靠这条长期成立，锁在两份降级层的 `actor-invariance.test.ts`）。
- **`runLoop` 里的 `append` 是全包唯一分配 seq 的地方** — 任何在循环外自己 `log.append` 的代码（投影 emitted、handoff 开场）必须同步 `lastSeq`，漏一处后续整轮 `seq_conflict`。例外：server 名额内的落盘（`flushSegment`）在 run 之外、持名额时按刚读的时间线分配 seq。
- **`resolveSocketContributions` 是 async，各 Socket 依次 await 不并发** — 同名去重以先到者为准，并发会让顺序不定、configHash 抖动；MCP 的 `tools/list` 就在这里发生。
- **每个 run 以 `tools_bound`（带 `marksEnd`）开头、以恰好一条终结事件收尾：暂停是 `run_paused`，done / handoff / error 是 `run_ended`** — 断言日志开头 / 末尾 / seq / lastSeq 的测试都要算进去；`tools_bound` 排在 `run_resumed` / `approval_decision` 之前；新增任何返回出口都要落终结事件（error 走 `fail()` 与 `core.error` 同批），会话状态只经 `runStatusOf` 从"租约 + 最后一条标记"判。工具表有增删再 append 一条模型可见说明（`announceToolChanges: false` 关；一侧超 20 件只列 20 个 + 总数，断言全部名字要看 `meta.toolsChanged` 不看文本）。例外：起步时 signal 已中止的 run（空闲停止、asTool 收尾子会话）不写 tools_bound 与说明，只写 run_paused——只跳说明会让下一个真 run 比对不出变化。
- **投影输出顺序刻意与 seq 不一致** — 折叠把摘要插在被覆盖区间的位置，新策略不能假设 `events` 按 seq 升序；`ProjectionContext.nextSeq()` 在同一策略的一次 `apply` 内不递增，一次造两条事件会撞 seq。
- **阈值兜底按"估算 + 固定开销"比 `contextLimit − reserveTokens`，开销是 core `contextOverheadOf(timeline)`** — 开销 = 真实 − `budget_usage.contextEstimate`，后者必须是 beforeModel 补丁与注入**之后**真正送出视图的估算，否则注入的快照被算成开销、下一轮再估一遍（runLoop 与 TanStack 适配器各算一处，用例锁住）；`reserveTokens` 实际只给输出留；告诉模型的阈值要有用例锁住"报过线 ⟺ 真的动作"（踩坑 40）。触发后裁到回落线 `cutToRatio`（缺省 0.6）而不是触发线下，测切点合法性的用例要显式 `cutToRatio: 1`。
- **瞬断重试的判据是"本次尝试落了几条模型输出"，不是错误多严重** — 落了半截再断一律不重试；判定先看状态码（408/409/429/5xx），有状态码就只按它定，文案关键词只在没有状态码时兜底且不匹配裸数字——SDK 文案固定 "<status> <body>"，正文里的 "timeout" / "429" 不是信号。
- **续跑补齐 pending 之后、起步 input 回填补齐最后几个结果之后，都还会调一次 `onTurnEnd`** — 被审批 / 中止 / 客户端工具打断的那一轮到此才算结束，handoff 意图靠 `unfinishedHandoffArgs(timeline)` 从日志重建（回执之后出现 user_message 即作废；不按补跑轮收窄，TanStack 补跑批不调 onTurnEnd、靠下一轮重建）。例外：补跑或工具批中途被**任何**中止（用户停止、断线、丢租约）打断、批里还有没落结果的调用时不调，直接暂停（否则 Socket 判出 handoff / done 会把 pending 带进非 paused 结局）。回填收尾轮（第一次迭代、`batch.resumed`、不执行工具、不拉 `pullInput`）的判据"input 的 tool_result 补齐了起步全部 pending"只在内存：只拦用户停止，非停止中止照样收尾（投影仍可能先写一条阈值整理）；进程死亡、起步解析输给中止、写 tools_bound 之前被中止的 run 不收尾（否则没有开头标记却以 run_ended 收场），下个 run 多问模型一轮（残余窗口，不从日志重建）。
- **用户停止的收尾挂在 `pause()` 里，判据是 `signal.reason` 的 `name === "RunStop"`** — 新增任何暂停出口都必须走 `pause()`，否则停止留下 pending、下一个 run 照样补跑；停止原因只认第一个 abort，已因丢租约中止的 run 再 `abort(new RunStop())` 无效。`RunStop("host")` 是宿主收尾遗留调用（asTool 开新一轮前），文案换"之前的 run 中断了"、不说用户；文案按原因取只走 `stopTextsOf`。连接阶段被掐时 fetch 抛的是 `signal.reason` 本身（踩坑 46），宿主已中止的失败一律暂停不记 error。
- **Socket 暂停的 `code` 只是标注：库不按它分支、不进续跑状态，写错也不改变结局** — 意见里不合规的地方由 `resolveSocketPause` 改正（码丢掉、`reason` 不在闭集按 host），改正处记一条非终结 `core.error(input)` 再照常暂停，别改成 `fail()`（非停止中止时 pending 会被带进 error 结局）；`note` 随 budget / host 中断一并落进 `run_paused`（含宿主中止、用户停止那几句），断言该载荷全等的用例要算进去；`PAUSE_CODE_RE` 只许收紧不许放宽（读侧不合规判 unknown）。口径只走 `loop/pause-code.ts`，TanStack 适配器调同一对函数。
- **一次没说完的模型响应里的 tool_call 一律不执行；最后一个调用压到结局定了才落** — 流里收到 tool_call 先压着，后面再有输出（调用或正文）才放出；正常结局在 afterModel 前单独落，length / aborted / error / 流抛错时与它的"没执行"回执同一次 append（error 并进 `fail()` 落 `MODEL_FAILED_NOT_EXECUTED_TEXT`；被宿主中止落 `MODEL_INTERRUPTED_NOT_EXECUTED_TEXT`，用户停止也在这次 append 落停止口径，不留给停止收尾）。回执 parentId 靠预生成 id 按草稿对象同一性取，经 `fail` / `pause` 传 settle 时别展开复制草稿。前面那些完整调用在 error / aborted 时仍另起一次 append 收尾（残余窗口，入参完整）。断言"中止后 pending"的用例要换成断言这条结果。
- **模型给的 toolCallId 撞了会话内已有的（或为空）会被改写成 `reins_<规整过的 newId>`，原值进 `payload.meta.originalToolCallId`** — 审批、started、pending 都按 toolCallId 认领，不改写就认领前一个调用的批准；宿主回填客户端工具结果必须用日志（或 `run_paused.awaiting`）里的 id，不能用自己从流里记下的。pi-ai Responses 的复合 id（`call_x|fc_y`）被改写后不再回放 fc_ 部分，只在撞 id 时发生。
- **没声明 `risk` 的工具缺省不可重放：execute 前多落一条 `core.tool_started`** — 断言日志长度 / seq 的用例要算进去（纯计算的测试工具标 `risk: "low"`）；TanStack 宿主工具的 risk 只从 `metadata.reins.risk` 读（`ReinsToolMetadata`），没写就每次执行都会写。续跑见到"有 started 无结果"落"结果未知"不执行；写完 started 再查一次中止，用户停止时这条落"没执行"（`startedNotRun` 只在本 run 内存），非停止中止留 pending、下个 run 落"结果未知"。任何工具返回 `subagentPause` 后补写 started，asTool 找不到委派身份时靠它判"父在补跑同一个调用"。
- **`validateResume` 只有在状态带 `modelDigest` / `pendingToolsDigest` 且调用方传了 `model` 与基础工具表时才走收窄比对** — 漏传就退回 configHash 整体比对（更严，不会放过）；两个摘要在场即进签名材料，旧状态材料不变。工具摘要取基础工具表，别传 beforeModel 补丁改过的本轮工具表。
- **`decisions[].sessionId` 指向别的会话的结论不校验、不记事件，只经 `ToolContext.decisions` 转发** — 拿它对本会话 pending 校验必撞 `unknown_tool_call`；asTool 先在子会话里找本调用派的单（任务消息 `meta.parentToolCallId` + 父会话 + 任务原文；段已 `run_ended` 直接从日志算结局、被后来的 user_message 截断回"被取代"、没终点续跑），找不到才看父日志里本调用的 `core.tool_started`；父侧 Socket 对 `task` 的 rewrite 须确定，否则补跑认不出委派、退回旧判据。子 run 续跑不带 `resume` 状态、不占租约。
- **"结果未知"句末缀调用开始时间，只经 `outcomeUnknownText(tool, at)`、且只在工具已知且不可重放时缀** — 子代理的 `tool_started` 是暂停后补写的、`at` 不是开始时间（踩坑 50），所以"做了一半"与工具已不在表里的不缀；断言与宿主判断用 `startsWith` 或按 started 的 `at` 拼期望值，别 `===` 常量。改这几句文案先复跑 `spikes/stop-and-interrupt` 与 `spikes/outcome-unknown-time`。
- **工具返回 `subagentPause` 是暂停不是失败，`ctx.spend` 只加 `tokensSpent` 不追加 `budget_usage`** — 抛错会被 execute 的 catch 吞成 isError；父的 budget_usage 是感知校准上下文的依据，掺入子用量会污染。只有等外部答复的子代理进 `run_paused.awaiting`（`awaitsExternalAnswer`，`interruptions: []` 按在等算），中止 / 预算 / Socket 暂停冒泡的进 `subagents`、可被叫醒。
- **`stopReason: "length"` 只丢响应的最后一块调用，`[call A, text] + length` 的 A 照常执行** — `OUTPUT_LIMIT_NOT_EXECUTED_TEXT` 紧挨调用、在 afterModel 留痕之前，afterModel 时已在 `batch.results`，不走 beforeTool / 审批 / afterTool；日志不记 stopReason，后来的 run 认不出它，所以必须与调用同批（踩坑 56）。压着的调用计一次 `attemptOutput`：第一个调用放出那次 append 失败不再重试。断言结果顺序的用例要算进去。
- **Socket 钩子抛错不冒出生成器：beforeTool 按 block（批准盖不过）、afterTool 换成 `AFTER_TOOL_FAILED_TEXT` 且原结果不落、afterModel / beforeModel / onTurnEnd 经 `fail()`；signal 已中止时一律当中止暂停** — 异常原文只进模型不可见的 `core.error(host)`（`detail.phase` + Socket 序号），模型可见文本一律走 `loop/stop.ts` 常量，`needsApproval` 抛错同口径；抛错之后后面的 Socket 不再调。
- **起步解析与 signal 赛跑：输了就只剩宿主工具表，续跑请求不消费、run_paused 沿用最近一条 run_paused 的状态与 awaiting（pending 一致时，`carriedPauseOf`）** — 起步前已中止的 run 根本不解析，停止收尾里 Socket 贡献的工具按工具未知落（不缀时间、可重放的也落"结果未知"）；别在这条路径上按宿主工具表重新签状态，签出来续跑必撞 `config_mismatch`。

### 脑子模块（brain）

- **compact 摘要里自动附被折叠工具结果清单，`recall({ seq })` 按 `tool_result` 的 seq 逐字取回** — 靠 fork 保留 seq；任何重排 / 重编号 seq 的改动都会让历史摘要里的引用失效。关掉 `manifest` 必须一并换 `rules`，否则缺省文案说"会列清单"就成了谎话。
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
- **自带工具的模块（compact / recall、spill、pins、handoff、memory、skills、lazy-tools、sessions、forks、clock）见到工具表里已有同名、却不是自家对象的工具（宿主或排在前面的 Socket，如 MCP），整个不注册、钩子停手、告警一次** — core 先到者赢不改；判定只走 `shared/own-tools.ts`（`ownToolsGuard` + 钩子里 `ownsTool`），新加带工具的模块照此接入；停摆后各模块的放行语义只记在 fail-open 例外登记表。静态贡献因此是按 setup 解析的函数，断言规则文案的用例要经 `resolveSocketContributions` 取。
- **`memory({ index })` 的索引是一份 pins 常驻快照（spec 名 `memory-index`，缺省 untrusted），由 memory 内部的 `pins()` 实例写** — 宿主别再用自己的 `pins()` 声明同名快照（新快照取代同名全部生效的旧快照，份数有上限，但会两份并存）；namespace 在工具与索引两条路径都只拿到 `{ sessionId, principal }`，多人共用会话时应按会话主人算（按请求新建 `memory()` 闭包主人，或把主人编进 sessionId）；快照函数从不抛错，读不出来（含能列不能读）一律出"自己 view"句、部分文件读失败跳过并告警一次——给了 `index.onError` 改为每次取索引报一次、不告警（不沿用旧索引：上一段的"目录是空的"在本段可能已不成立），这句会留到下次整理。
- **sessions 的 `canRead` / `list` / `search` 要按发起会话（回调里的 `sessionId`）推出主人再判，`principal` 只作参考、`cursor` 不可信** — 审批人续跑、asTool 子 run 继承时 principal 不是会话主人；规则末句指向本会话 `recall` 只在解析时工具表里已有 `recall` 时带，所以 sessions 注册在 compact 之后。
- **`session_search` 的宿主只回命中位置，正文由库定点读出并过 `canRead` 复核；`incomplete` 或有 cursor 时无命中不说"没有"** — 宿主给的 seq 不再含关键词就只列 seq，正文绝不由宿主给；命中只由 core `searchHitOf` 定，SQL 只是超集预筛。没给 `search` 时工具、守卫、规则逐字不变（加进守卫会让自有同名工具的宿主整个模块停摆）。宿主搜的范围必须是 `canRead` 的子集：复核只保护正文，参考实现的游标带最后扫到的会话 id、多出条数在复核前计。pg 的会话 id 比较与排序必须 `COLLATE "C"`——CI 的 alpine（musl）等同字节序，去掉了测不出，只靠用例锁 SQL 文本。
- **memory 工具 `risk: "low"` 但 `replayable: false`，每次调用前多一条 `core.tool_started`** — 写命令不幂等，中断后续跑落"结果未知"不重放；断言日志形状的用例要算进去。namespace 返回值每次用前校验，不合规 fail-closed（isError、不碰存储、每实例告警一次）。
- **memory 的 str_replace / insert / 单文件 rename 经 `MemoryStore.writeIf` 以读到的内容为前提写回，落空回冲突（isError、不留 `memory_op`、不自动重试）** — create 与单文件 delete 与别人交错本就等价某种串行，不走条件写；目录级 rename / delete 是多文件操作，仍可能与别人的编辑交错（残余窗口）。rename 的 `isDirectory` 预检不能省（`writeIf` 只看同名行，隐含目录照样写得进）；`bindMemoryFs` 调 `store.writeIf(...)` 不取方法引用（存储类依赖 this）。
- **AdRate `skills install` 落盘的 SKILL.md 是存根，正文只在 CLI 里** — 示例用 `inlineSkills` 从 CLI 的 `--json` 拼；接任何技能目录前先看一眼正文（踩坑 21）。
- **lazy-tools 的"已取回"集合从时间线重建（`tool_find` 的 tool_call 与非 isError 的 tool_result 配对 ∩ 当前菜单），菜单按 Tool 对象同一性记** — 没取回就直接调菜单工具会被 `beforeTool` block 并指向 `tool_find`，不是"未知工具"；lazy 工具来自注册在它之后的 Socket 则不藏、告警指出顺序。
- **`stopAfter` 排在 handoff 之后、compact / budget 之前；`haltOnFailure` 排最前** — onTurnEnd 第一个给意见的定，`[handoff, end_run]` 时排在 handoff 前会吞掉已回执的交接；`ctx.batch` 是随落随更的同一对象，别存引用当快照。
- **`ctx.events` / `ctx.timeline` 是轮初快照，同批前面刚写的 pin 只在 `ctx.batch.events` 里** — pins 判现行与取代、compact 的 `pinsKept` 取代判定、handoff 轮末算带走的 pin 都拼上它（`shared/batch.ts` `mergeEvents` 按 seq 去重，踩坑 62）；`timelineSoFar` 本身不并它（compact 的 `decidedBy` 也用它，并了同批两次整理会从 forced 变 model）。handoff 的意图到 onTurnEnd 才算，回执不报 pin 条数；`carryPins: false` 时回执、工具说明与规则（`handoffToolDescription` / `handoffRules`）都不提 pin。批从模型输出收完才开始，beforeModel 注入的宿主 pin 不在内（在的话 handoff 会带两份）。
- **budget 在 `batch.resumed` 的批（补跑批、回填收尾批）末尾也查，但只查 run 级四维、不查 contextTokens** — 本 run 还没问过模型，contextTokens 读的是继承来的上一次请求，查了会让超限的会话每次审批续跑都先空停一次。
- **lazy-tools 原生路径两条反直觉** — `beforeTool` 只看本轮被藏名单、不能以"表里找到工具"放行（全表下发时工具就在表里）；取回那轮被 compact 折出本轮视图的工具**不延迟**、定义进 tools 块（厂商只从历史里的 `tool_reference` 展开）。过滤路径下取回后约 7 个请求才回本，规则要求一次取全。

### 降级层（lowering-pi）

- **`LoweredRequest.payload` 里的 system_note 是 user 角色，真发出去的才是 system** — 改写在 pi-ai 的 `onPayload` 里；照 payload 排查线上 400 会查错方向。
- **说明的内部标记每请求随机一枚（`newSystemNoteMark()`，经 `PiLoweredPayload.systemNoteMark` 带到 `stream`），用户文本伪造不了；Anthropic 中途 system 落不到 user 之后时在 `eventsToContext` 就退回带标签的 user（与 fetch 版同一取向）** — 预判与改写调同一个 `midSystemSlotOf`，预判的 body 必须与线上一致：pi-ai 会整条丢掉纯空白 user，漏排除就判出不存在的前一条 user。独立调用进阶导出不传 `mark` 时退回静态标记，仍可伪造。
- **给 `anthropic()` / `openai()` 传 `requestOptions` 是整体覆盖不是合并** — OpenAI 丢掉 `reasoningEffort` 后不开 reasoning，thinking 无签名不可回放。
- **并行工具之间不能夹说明文本，DeepSeek 400** — `awaiting` / `deferred` 那段代码是唯一防线，改 `to-request.ts` 先跑其测试（踩坑 7）。
- **Anthropic 块级 cache 断点满 4 个时静默放弃补顶层断点** — 为避 400；感知说明殿后的 `automatic` 断点处置只在网关与 DeepSeek 实测，直连官方未测。

### 降级层 fetch 版（lowering-fetch）

- **`payload.body` 就是发出去的请求体，没有第二跳** — 鉴权头与 URL 在 `stream` 时才拼，不进 payload。
- ⚠️ **DeepSeek 带 `tools` 时每条历史 assistant 都必须带 `reasoning_content`，缺了 400、空串可过** — DeepSeek 缺省就是 thinking 模式，宿主不配 `thinking` 也会撞（踩坑 29）。
- **共用层 `eventsToIr` 只记事实（分组 / deferred / escaped / 来源），exact 还是 lossy 由协议 encoder 判；落点记完要 `orderLandings` 排回输入顺序** — 矩阵测试断言 `landings[i].eventId === events[i].id`。运维事件 dropped 不打断 assistant 分组。
- **`tool_call.args` 是字符串 ⟺ 它就是线上原文；整个入参被二次编码时读侧多解一层、标 `payload.meta.argumentsUnwrapped: true`** — Chat / Responses 写侧把字符串入参原样当 JSON 文本送回，所以没解成对象的（解析失败、解一次得 `"[1,2]"` / `"hello"`）一律存原文，绝不存"解过一层的字符串"，否则历史与工具拿到的说法不一；多解那层容忍字符串里的裸换行。规则在 core `decodeToolArgumentsText` / `unwrapToolArguments`，往返用例锁住（OnSet 建议 8）。
- **`HttpError` 文案是 SDK 同款 `"<status> <body>"`、对象带 `status` / `headers`** — 别在本包里再判重试；`timeoutMs` 管到响应头与流里两块字节之间的空档、不限总时长（每块字节含 SSE 注释保活都续命），超时以 TimeoutError 中止（可重试），宿主中止 AbortError 不重试，两者都发生算宿主中止。
- **`FetchModel.auth: "none"` 时不问 `apiKey`、也不加 `Authorization`** — CF 网关凭证在 `cf-aig-authorization` 头，再带 Bearer 会失败。
- **内置模型表是最小表，`definitionOf` 内置打底、选项覆盖，表外必须给 `baseUrl`；同一 OpenAI id 两条协议各一份，无协议解析缺省走 Responses** — 测试目标模型显式取条目，别靠无协议解析。
- **Chat 线有损**：只有思考的一轮（停止 / 断流停在思考阶段）整条不发——assistant 没有 `content` 也没有 `tool_calls` 两家都 400，而时间线整段回放，照发即永久卡死（踩坑 51）；thinking 无回放位（dropped）、同轮多段正文合并（merged-text）、tool 消息只收文本且 isError 以 `[tool error]` 前缀表达、无显式缓存断点。**工具结果图片缺省上浮**到同批 tool 之后的一条 user（`tool+lifted-images`，`chat.liftToolImages: false` 退回占位）——放出时机是第一个**会下发的**非 tool_result 条目，`dropped` 不算（踩坑 39）。
- ⚠️ **视频 / 音频能力位为真时三条线都走图片槽，这是中转站方言（官方端点 400），内置表一律不开；绝不改成 `input_audio`——中转站回 200 却静默丢弃（踩坑 45）** — 能力位缺省不收、落占位记 lossy；只有图片时 Chat 上浮输出逐字节不变（快照取自改动前实现），改 `chat/to-request.ts` 先跑它。图片 mime 白名单（jpeg / png / gif / webp）只走 core `isSupportedImageMime`：新写入的在入口拦，白名单之前写进日志的旧图片各降级线一律落 `unsupportedImageText` 占位记 lossy——照发厂商 400、整段回放会话卡死；各入口谁调它见全景图真源索引「内容片段形状」（server 白名单是独立一份，靠跨包用例锁同口径）。
- **`system_note.directive: true` 的说明三条线都走带标签的 user，不看 `midConversationSystem`** — 只给要模型去做的指令用（compact 请求）；写进日志即定格，历史说明升级后送达方式不变。Anthropic 线同轮有感知说明时形状是 user(tool_result + 请求) → system(感知)，请求不是最后一条（用例锁住）。
- **Anthropic 线的中途 system 攒到下一条 assistant 之前或收尾再放，前一条不是 user / system 就退成 `<system_note>` user 文本** — 厂商规则：不能首条、须紧跟 user（含只带 tool_result 的 user）、后接 assistant 或收尾；说明位置比时间线晚一条 user 仍算 exact 并备注。
- **Anthropic 线缓存断点由本包打：system 末块 / tools 末项 / 最后一条 user 末块；说明殿后缺省改顶层 `cache_control`** — 块级 + 顶层封顶 4，宿主 `requestOptions.cache_control` 占一格；别把断点留在 system 消息上（几乎零命中）。
- ⚠️ **thinking / 加密推理项 / `fc_` 项 id 的回放判据是 provider + api + model 三者一致** — 判据是签名不是正文：Fable 5.1 缺省 display omitted（正文空、签名在）照发；无签名、别家的、同家别的型号一律 dropped，不降成正文（踩坑 37）。`redacted_thinking` 存 `replay.thinkingSignature` + `redacted: true`。
- **宿主 `requestOptions` 里的 `system` / `tools` 会被剥掉，`max_tokens` 没给取模型声明的 `maxOutputTokens`，`thinking` 不缺省设置** — Fable 5.1 对 `type:"disabled"` 400、Haiku 4.5 仍要 `budget_tokens`，代次差异由宿主定；`anthropic-beta` 只在 `anthropic.betas` 声明时带。
- **Responses 线 `store: false` 强制、`previous_response_id` 剥掉；`call_id` 是 toolCallId，`fc_` 项 id 存 `replay.itemId`** — 正文项 id 没有就补 `msg_reins_<n>`（厂商接受）；伪造加密项厂商 400，回放的必须是原件。
- **Anthropic 线延迟加载（L1）的厂商规矩都在 encoder 里，且 `tool_reference` 块只给 system 信任的结果** — tool_result 内引用不能与文本混放、同条 user 里 tool_result 排最前（踩坑 31）；引用指向本次 tools 里没有的名字 400 且整段历史都校验（未绑定的引用一律展开成文本）；`defer_loading` 工具不能带 `cache_control`；全表延迟 400（encoder 此时不延迟）；untrusted 结果里的引用展开成文本——不可信工具输出不能替模型点亮工具；展开前由 core `markUntrusted` 对引用的名字 / 描述 / schema 做与文本同一道转义。

### MCP（tools-mcp）

- **连接懒建、跨 run 复用、断了在下一次需要时按配方重建一次，不做退避重试** — 服务器死了那次调用是 isError、run 起步 list 失败缺省抛。"断了"含有状态 HTTP 服务器回 404（会话失效，SDK 不触发 onclose）：`tools/list` 在同一次调用里重握手，`tools/call` 只作废不重发；作废只清引用，同连接上的在途调用跑完才关旧 Client。
- **注解只定缺省：readOnly → low、destructive → high + 要审批、其余 medium**（与 spec 的差异见不对称清单）。
- **`listTools` 必须 `cacheMode: "bypass"`** — client 2.0 缓存列表结果，不绕过拿不到服务器此刻的表。
- **起步握手与 `tools/list` 带 run 的 signal，但共用的握手只在全部等待者都放手（且没有不带 signal 的等待者）时才取消** — 一个 run 停止不能掐断别的 run 正在等的连接；被取消的握手不进缓存，下次从头连；中止不算"服务器挂了"，`optional: true` 不告警、不退回空表。
- **一个 `WebStandardStreamableHTTPServerTransport` 只服务一个会话** — 自己搭的服务器用 `createMcpHandler(factory)`，业务状态放工厂外（踩坑 19）。
- **模型侧工具名改写为 `^[A-Za-z0-9_-]{1,64}$`** — MCP 名字可带点号，不改写请求 400；调用按原名。改写后撞名追加 `_N`（合规原名优先占名、改写的按原名排序），宿主要实际名字看 `override` 收到的 `tool.name`，别用 `modelToolName` 推算。
- **`route` 连接池跨会话共享、只按键区分，`keyOf` 是唯一授权点；`route` 不进 configHash** — `keyOf` 要在调用前判 principal 能否用该身份；`transportFor` 每键只调一次，不能捕获请求级上下文。`RoutePool.acquire` 必须同步（取项到在途 +1 之间加 await 会让被 evict 的连接在池外被用上）；发出前中止要返回"没发出"结果而不是抛（抛了循环写"结果未知"）。

### 服务端与总包

- **POST 请求体上限 `maxBodyBytes` 缺省 16 MiB，判据是真正读到的字节** — `Content-Length` 只用来提前拒（超了一个字节不读），偏小的声明不信、边读边数、超限 `reader.cancel()`；413 `payload_too_large` 在 `principal` 之后、解析与 `authorizeSession` 之前（后者要 body 里的 sessionId）。宿主要放开传更大的数或 `Infinity`。
- **`SESSION_ID_RE = /^[\x21-\x7e]+$/` 挡的是 500 不是注入** — CRLF 本就被 `Response` 挡住；`é` 能进 header 也照样拒，换"一句话说得清 + 回写值不被 trim 改变"。
- **POST 不读 `Last-Event-ID`，只认 `body.lastSeq`；错误响应里只有 409 `run_in_progress` 与 429 `mailbox_full` 带 `X-Reins-Session`** — 客户端别统一从错误头取会话 id。
- **信箱每个名额一个（`mailboxFor` 按需建、占名额方 `own`；`acceptsHttp` 记发起方是否开 `midRunInput`，`deliver` 显式判它），只在本进程内存、取出不删写入才删、HTTP 投递者须是 run 的发起人、从 `runs.get` 到入箱不能有 await** — `pullInput` 回快照，`claiming` 按 provenance source + ref 认领、只认拉取白名单类型（拉完发现已中止 core 不写，取出即删就丢了）；发起人比 `principal?.id`（run 以发起人身份执行）；`deliver` 必须整段同步，否则 run 在空隙里结束、202 进了已关的箱。登记后开箱前（`runs.create` 的 await）到达的投递 409 是刻意的。信箱挂在 handler.ts **模块级** WeakMap（键是 `ActiveRun` 对象），不上公开形状、也不能挪回 handler 闭包——宿主按请求新建 handler（按会话凭据装配工具）时，投递只能靠共用 `runs` 找到信箱。
- **补发 end 帧的 `state` 只在本流截至 lastSeq 的最后一条 run 标记是带状态的 run_paused 时给，末尾跟着 run 外消息也给；判据最后再取一次末尾** — 状态是暂停那一刻签的，绝不在 GET 时按当前配置重算（暂停后改过的工具会被签成一致）。
- **AG-UI 编码器换块不收尾，思考块与正文块会同时打开；提交时按内容认领（增量拼出的正文与完整事件 trim 后相等的最早同 kind 块），不按顺序** — 降级层整次响应流完才交草稿，退回单槽就会让带思考的轮次每段各发两遍；redacted 思考正文是占位串 `[Reasoning redacted]` 不是空串，按顺序认领会抢走后面真流过的块。对不上就整段照发（宁重复不丢）。server 侧配套：中途挂上的流（非发起者）丢增量直到第一个事件信号，否则客户端拿到半截块（踩坑 49）。
- **流开了之后的失败是 200 + `error` 帧，不是 4xx** — 此时若 run 尚未 `begin()` 必须 `run.abandon()` 还名额，否则该会话永久 409。
- **handler 的 `decisions` 预校验失败时，本进程正有该会话的 run 则回 `run_in_progress` 而不是 `unknown_tool_call` 之类的判定错误** — 预校验读的是正在前进的日志；口径与 runLoop 同函数（见上方鉴权节与真源索引，踩坑 20）。
- **停止请求 `POST { sessionId, stop: true }` 回 JSON 不开流、不等 run 结束；鉴权 `method` 是 "STOP"** — 空闲时起的收尾 run 没有流驱动，handler 自己 drive 并 `waitUntil(run.done)`；只认本进程的 run（跨实例 OPT-261105-5）。补记 run_paused(stopped) 只走 `stopNeeded`：会话没停稳（pending、带 marksEnd 的 tools_bound）或本名额停止时 / 后落过盘（交接结束的除外）——名额两段之间、submit 刚占下、空闲中断会话都适用；空闲停止撞别的实例租约回原答复；`handleStop` 撞上刚被 submit 占下的名额回 stopping，HTTP 占的照旧 409。
- **`onEvent` 只观测 live 事件（补发不调），先广播再调；按段等链，result 帧与 `run.done` 在整条观测链之后** — 异步钩子挂住不返回，名额就不判定、会话永久 409：排进来的 submit 返回 queued，但 `written` / `done` 永不 resolve。
- **submit：名额判定在本名额钩子全部跑完之后、最后一次判定同步封口；submit 只在封口后的名额上等 `gone`，从不等 `done`，对正在非停止中止的名额也照收（written 落 false）** — 落盘先认领后 yield；落盘与续跑只针对 submit 草稿，HTTP 草稿仍随信箱丢弃；叫醒只认模型看得见的键，`always` 只对还在信箱里的键生效；名额里的 run 抛错与进程死同一类，`written` 不反映。
- **`RunRegistry.create` 是异步的、`ActiveRun.done` 在收尾钩子（删项、租约释放）之后才 resolve，但删项在结束那一刻同步生效** — Workers 的 `waitUntil(run.done)` 靠此覆盖 release；"run 结束后立刻再 POST"的断言等 result 帧即可（submit 名额可能以 end 帧收尾）。多实例部署必须共用 `store.runLease`（pg 有，`createAgent` 自动装），否则两实例同时起 run、第二个浪费一次模型调用后撞 `seq_conflict`；跨实例 GET 只补发不接实时。

### 存储

- ⚠️ **pg 的 `data` 列必须是 `json` 不能是 `jsonb`** — jsonb 重排键序，`pendingDigest` / `configHash` 按 `JSON.stringify` 算，一续跑就误报篡改。
- ⚠️ **pg 事件只按文本过库：写 `$n::text[]` 再在 SQL 里 `::json`，读 `data::text`，绝不绑 `json[]`** — postgres.js 会按服务端报的类型把已序列化的字符串再编码一次；验证要直接查库内 `json_typeof`，只比读回会被字符串标量旧行的兼容分支盖住（踩坑 47）。`postgresJsClient` 拒绝带结果 transform 的实例（camel 改列名）与没有 `options` 的 tx / reserve 连接（看不见 transform）。
- **store-pg 的 pg / postgres.js / Drizzle 列只对真服务端测：CI 起 `postgres:16.13-alpine`（AdRate 生产同版本）并设 `REINS_PG_URL`，CI 里没设 `pg.test.ts` 直接失败** — 本地没设只跑 PGlite 直连；不要再用 pglite-socket 之类进程内服务端代替（多连接交错、报错后返回空结果，踩坑 48）。Drizzle 列挡不住二次编码回归（它把 json serializer 换成透传），挡这个的是普通 postgres.js 列。
- **含 `node:*` 的包 tsup 必须 `removeNodeProtocol: false`** — tsup 8 缺省剥 `node:` 前缀，源码与 vitest 全绿、只有跑 dist 才炸；新 `/node` 入口登记进 `check:dist` 的 `NODE_ALLOWED`（踩坑 5）。
- **`memoryTable` / `table` 是字面拼进 SQL 的，`assertTableName` 白名单是唯一防注入闸，两包各一份同一正则** — 标识符绑不了参数。
- **`pgRunStates` 无空档靠"终结事件先于释放租约" + 一条 SQL 取快照** — release 在 `ActiveRun` 收尾钩子里、生成器返回之后；别把租约与日志拆成两次查询，也别在 release 之后补写事件（跨包用例在 release 那一刻断言）。
- **pg 侧刻意不开事务，每个写是单条语句** — 传连接池就是对的；任何"先查后写"两步逻辑都破坏这个前提。run 租约过期只比数据库 `now()`、`acquire` 对同一 owner 幂等；不用 advisory lock（会话级锁绑连接，池里解不了）。
- **记忆 `writeIf` 也是单条语句、按 `RETURNING` 行数判** — pg 靠 READ COMMITTED 下后到者等行锁后重判 WHERE，宿主把缺省隔离级别设成 SERIALIZABLE 时并发编辑抛 40001 原始错误（结果仍安全）；SQLite 的 `RETURNING` 要 ≥ 3.35，语句首次调用才编译，老库上只有条件写报错、memory 编辑随之失败；SQLite `get()` 查不到 node 回 undefined、bun 回 null，判空按真假（踩坑 60）。

### TanStack 适配器

- **导入客户端消息的幂等键是"客户端消息 id，没有就用它在客户端数组里的位置"，还要内容逐字相同才算重发** — 客户端自行裁剪历史让位置漂移时退化成不去重而不是误删。
- **宿主漏登记 `reinsApprovalInterrupt` 时，运行时 init 查引擎登记表，没登记则需审批的调用降级为拒绝并留 `approval_decision(by: "reins")`** — 判据是引用同一性，装了两份 `@tanstack/ai` 也会判成没登记。
- **一个调用只一张审批卡；改参批准（`editedArgs` 与日志入参不同）一律不执行** — reins 工具不透传 `needsApproval`（两张卡只答一张引擎拒续跑），宿主原生工具被 Socket defer 时并到原生卡上；答复在 Socket 管线之前从 init 读到的 `config.resume` 原件落日志（approval ttl 才看得见），UIMessage `approval-responded` 通道靠 `onBeforeToolCall` 补记、重跑管线只认 block。改参靠 init 把调用并进引擎的 `cancelledToolCallIds` 拦；`onBeforeToolCall` 的纵深核对比引擎执行的原文（`toolCall.function.arguments`），别改成比 schema 输出（缺省值如 randomUUID 每次不同会误拦）；原生卡上被 Socket rewrite 的一律拦下。来由见全景图核心设计决策「TanStack 路径的审批」，改参执行见 OPT-261125-8。
- **客户端工具不经 `onBeforeToolCall`，Socket 的 block 靠 beforeTools 边界往引擎的 `cancelledToolCallIds` 原件里加 id 落实** — 依赖 0.53.0 整个 run 只有一个 Set、每次 onConfig 交的都是它本身（公开类型是 ReadonlySet），升级 `@tanstack/ai` 先跑 R2 / R3 用例；`onToolPhaseComplete` 只对真拦住的（引擎回"已取消"、引擎按原生审批拒、服务端工具）写拦截说明，客户端真执行了的照实记结果再追加模型不可见的 `core.error`，别改回"判了 block 就写拦截说明"（违反宪法二）。
- **模型看到的历史与 TanStack 手上的 `messages` 是两份，只有日志是真源** — 宿主另装中间件再改 messages 会静默覆盖 compact / spill / pin 的效果。

### eval

- **`maxResumes` 缺省 0，预算暂停即判"没跑完"** — fixture 不给这个值，真模型会莫名一堆 paused 格。
- **`checkGate` 要求两臂覆盖完全相同的 fixture × 重复、每格一次，否则抛错** — 四条都是按格均值比；拆进程跑时某臂缺格，`report.ts` 照出报告但写"门禁未判定"，补跑齐了再判。
- **`withContextWindow` 只改 `capabilities`，真实窗口不变** — 测的是"机制在窄窗口怎么动"，不是"溢出会怎样"。
- **探针里脑子工具保留、宿主工具清空** — 装 compact / spill 的臂能 `recall` / `fetch_blob`，基线臂不能，召回这一格两臂不是同一张卷子，有意为之。
- **门禁第四条 governance 是候选自己前后比，只取整理后还有模型动作的格，按格均值与按动作加权都不上升才过**（没整理的格 after 窗恒空，掺进来会稀释成 0；单用一种口径都能被分布掩盖）；"双方都无预埋事实"与"候选没有一格整理后有动作"都视为通过并带 note——四条里两条可能在无信息时亮绿。
- **examples 引用各包的 `dist/`，改了源码跑真模型前先 `pnpm build`** — 否则跑的是旧代码、白花钱（2026-10-31 OPT-261031-1 误跑一轮）；判据：结果里新字段为 undefined。
- **fixture 给模型的每个值按工具 schema 核类型；门禁差一两格先看掉分在哪题、两臂是否都掉** — 两臂同题都掉多半是题的问题（踩坑 25）。

### 工作方法

- **变异验证与脚本批量跑测试必须能整组收尸** — 用 spawn 按进程组启动并设超时、超时整组 kill，execSync 给足 `maxBuffer`；跑完 `pgrep -fl vitest` 确认无残留。外层 pnpm 被杀时 vitest worker 会成孤儿，变异制造的死循环会一直吃内存（曾 16 个 worker 吃满 68GB 卡死机器）。
- **新测试设施先体检再进矩阵**：至少测多连接并发发不同 SQL、报错之后能否恢复两项，并与真服务端对照；文档与回复只写实测过的范围，没测的写"未测"（踩坑 48）。
- **行为正确性只能用真模型验，机制正确性才用假模型** — "最近一条用户消息被折进摘要""模型数不准自己的字数"这类缺陷 ScriptedLowering 永远暴露不了。
- **第三方兼容端点先做忠实度体检再用**（暗号法 + 让模型逐条复述看到的对话）；**探测脚本的通过判据永远不是状态码**，逐项核对产出内容；200 + 空内容先看 `stop_reason` / `stop_details`（踩坑 4 / 16 / 28）。
- **写探针期望值前先查该模型 / 该协议的官方数字** — 最小缓存长度按模型不同（Haiku 4.5 是 4096）、参数校验顺序、强制工具的 `finish_reason`；反向项拿到 400 还要核对 400 的理由（踩坑 27）。
- **量缓存的探针必须给系统提示加一次性盐，且盐落在 `cache_control` 断点之内**；同组各臂共用同一个盐——臂间能否互相命中本身就是判据（踩坑 30）。
- **自己搭的示例 / 测试服务器至少让两个客户端先后连一遍** — 示例会被照抄，必须是生产形态。
- **脱敏按值查全历史，不按文件查**；本地专用值一开始就走 gitignore（踩坑 24）。
- **批量改文件用 Node 脚本，替换限定在字符串字面量**，改完用"英文词紧贴中文"正则回扫（踩坑 36）；文件改名后改写引用，"换了语义"的旧名不碰快照（踩坑 41）；本机 zsh 不对未加引号变量分词、`grep` 是 ugrep 别名、`git ls-files` 中文路径要 `-c core.quotepath=off`。

### 上游行为（spikes 实测）

- **官方 Anthropic / OpenAI 端点一律走 CF AI Gateway 透传路径**（`gateway.ai.cloudflare.com/v1/<account>/<gateway>/<provider>/…`，头 `cf-aig-authorization`，厂商原模型名）— REST `api.cloudflare.com/…/ai/v1/*` 认的是账户级 token，用网关令牌必 401；Anthropic 流式 `data` 多一个 `"p"` 填充字段，解析器忽略未知字段；账户级限流 429 的正文是 CF 信封；模型名打错经网关是 401 不是 404；`count_tokens` 端点不转凭证（401 要 `x-api-key`），量化 token 只能打真模型对照臂。F0 体检 43/43，可当官方靶子。
- **OpenAI Responses 的自动前缀缓存是尽力而为** — 探针里"第二请求起 cacheRead > 0"偶发 ✗ 先重跑再怀疑换算；`prompt_cache_key` 可提高命中，宿主经 `requestOptions` 传。
- **暗号法探中途 system 会触发 Anthropic 的 `reasoning_extraction` 拒答，`mid-conversation-output-config` beta 头抬高触发率** — 探针用感知式说明；降级层只带真用到的 beta 头。Opus 5 缺省 adaptive thinking，`max_tokens` 太小会被吃光；OpenAI 强制 `tool_choice` 时 `finish_reason` 是 `stop`。
- **aireiter 网关的 Claude 端点会改写请求** — 最后一条 user 之后的一切都丢，中途 system 在中段被换成 "Continue"、末尾换成 "OK"；对含历史工具调用的请求回 "stream ended without a stop reason"。只能测顶层 system 与历史中段；协议接受度看 DeepSeek 直连与 CF 网关。
- **pi-ai 0.85.1 没有 system 角色，`terminated` 是瞬断**（输出 0 token）。
- **Workers 新 compat date 缺省带部分 Node 兼容** — 判据取 2023 date 无 flag。
- **`defer_loading` 的定义取回之前不进缓存前缀、不计费，取回后在历史段展开按普通 input 计费**（L1 P9 六臂 6/6）— 请求体仍全量下发，但排除出计费前缀。
- **MCP client 2.0.0 主入口零 `node:*`，靠 `_shims` 条件导出选校验器（workerd → cf-worker，node → Ajv）；`./stdio` 才带 node:process / cross-spawn**。
- **四运行时矩阵：库代码一行不改，三处差异全在宿主配置** — pi-ai 的 UA 读 `os.release()`，Deno 要 `--allow-sys=osRelease`；`openai` SDK 6.40 的 `EdgeRuntime` 分支裸读 `process.version`，Edge 宿主必须有 `process` 全局（Vercel 线上有、裸 `edge-runtime` 没有）；`Bun.serve` 缺省 `idleTimeout` 10 秒会无声掐断慢模型调用；npm 装的 `bun` / `deno` bin 是 shell 包装，kill 按进程组（踩坑 32～35）。真 Vercel Edge 生产部署 7/7（Boss Hobby 账号，项目 `reins-runtime-probe`）。

---

*Boss，这是我们共同的作品。我会守护它，让它在每一次模型换代后都更对。*

---

## 待执行迁移（发布前必须执行的一次性动作；执行完清空）

（无待执行迁移）
