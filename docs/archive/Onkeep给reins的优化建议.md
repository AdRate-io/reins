# Onkeep 对 reins 的优化建议

> **来源**：Onkeep（macOS 桌面 Agent，以 reins 为底座）提出的能力需求。由 Boss 带到 reins 项目评估、实施和发版。Onkeep 侧不绕着补，等发版后按回复调整接入方案。
> **维护方式**：本文长期累加，新建议按批追加在文末，reins 的回复写进对应建议的"reins 回复"一节。
> **编号**：「Onkeep 建议 N」，各批顺序编号（第一批 1～3，2026-12-23；第二批 4，2026-12-24），与 reins 文档里的「AdRate 建议 N」「Staffcraft 建议 N」同一用法。
> **公开性**：按 reins `docs/README.md` 的公开性规则撰写（核对于 reins `main@d8846a1`，v0.30.0）：第三方只记观察到的行为和公开源码，不含凭证、账号和真实业务数据，可以直接移入 reins 仓库。
> **宿主背景**：Onkeep 是装在用户自己 Mac 上的桌面 Agent，单人使用，用户自己填模型供应商和 Key，数据都在本机。用户选一个项目文件夹就能和它一起干活；用户离开时，它在托付的范围内自己推进，可能连续工作几个小时，期间没人看着。所以**一次运行因为可恢复的原因停下，代价是活停到用户回来**，这是我们提下面几条的共同背景。
> **对应需求**：Onkeep 需求决策 R5-Q03（派工能指定模型）、R7-Q03（压缩后能找回原话）、第十轮第三批（图片太多时的处理）。需求文档在 Onkeep 仓库，不进 reins 仓库。

## 总览

| # | 建议 | 涉及包 | 状态 |
| --- | --- | --- | --- |
| 1 | 派分支时能单次指定模型 | brain（branches） | 已随 v0.31.0 发布（2026-12-23） |
| 2 | 压缩清单可选列出被折叠的纯文字用户消息 | brain（compact）+ core（manifest） | 已随 v0.31.0 发布，默认打开（2026-12-23） |
| 3 | 供应商因图片太多拒收时，减掉旧图再试一次 | lowering-fetch + core（loop） | 已随 v0.31.0 发布（2026-12-23） |
| 4 | 同一条回复里互不相关的工具调用可以并行执行 | core（loop） | 认可方向，暂不排期；等真实会话的耗时数据重启（2026-12-24） |

前三条都是 Onkeep 首版第一步就要用的。第 4 条没有也能开工，只是慢。下文"建议的形状"只是我们的设想，接口怎么定由 reins 决定。

---

## Onkeep 建议 1：派分支时能单次指定模型

### 需求

主助手有时要换一个模型做事：请另一家模型出第二意见，或者把一件明确的重活交给更强（或更便宜）的模型。Onkeep 决定不做"多模型比选"的专门界面，而是让主助手自己派几个子代理、每个指定一个模型，收回来自己对比汇总。这要求派工时能临时指定模型，不必为此先建一个岗位。

### 现状（main@d8846a1）

- `fork` 只收 `task`，沿用主会话的 agent 定义，换不了模型。[rules.ts L56](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/brain/src/branches/rules.ts#L56)
- `delegate` 只收 `task` 和 `to`（类名），宿主按类选 agent。[rules.ts L211](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/brain/src/branches/rules.ts#L211)
- 交给宿主的 `BranchDispatch` 只带 `agentKind`，没有模型信息。[branches.ts L111](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/brain/src/branches/branches.ts#L111)
- 宿主现在能做的只有"一类人绑一个模型"。想让同一类人临时换模型，就得把"岗位 × 模型"都建成类，而 `kinds` 最多 8 项。[rules.ts L205](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/brain/src/branches/rules.ts#L205)

### 建议的形状

- `branches()` 新增可选的 `models`：模型别名到说明（写这个模型擅长什么、贵不贵），校验规则可以照 `kinds`。
- 给了 `models`，`delegate`（以及 reins 认为合适时的 `fork`）多一个可选的 `model` 参数，取值限定在别名里；不填就是现在的行为。由模型决定要不要换、换哪个，框架不替它挑（宪法一）。
- 选中的别名记在任务事件上（同 `delegateKind` 的做法），`BranchDispatch` 的 start 和 message 都带上 `model`，宿主据此用对应的模型起 run。`branch_send`、`branch_stop` 和重放都从开分支那次调用取，保证同一个分支一直是同一个模型。
- 没给 `models` 时工具定义完全不变，现有宿主无感。

**请 reins 评估**：`fork` 换模型会复制带思考内容的历史到另一个模型，可能涉及跨供应商回放有损和缓存全失。如果 reins 判断 `fork` 不宜换模型，只做 `delegate` 也满足 Onkeep 的需要。

### 怎么算做好

- 模型调 `delegate` 带一个合法别名，宿主的 `dispatch` 收到同一个别名；之后对这个分支的 `branch_send` 也带同一个别名。
- 别名不在列表里时，调用失败，返回的说明里列出可选项。
- 不给 `models` 的宿主，工具定义和行为与 v0.30.0 一致。

### reins 回复（2026-12-23）：采纳，只做 `delegate`

方案：`docs/implementation-plans/2026-12-23-委派时指定模型.md`。形状按你们的设想，`branches({ models })` 给别名和说明，`delegate` 多一个可选的 `model`，不填就用这个岗位自己的模型。

- **`fork` 不换模型**：分身的含义是"带着此刻对话的你自己"。换模型后，历史里的思考内容不能回放，提示缓存也全部失效。
- **比建议多补两处**：`stop` 回调也会带 `model`；`branchTaskOf` 能从分支日志读出别名，进程重启后续跑仍用原来的模型。续跑状态绑定模型，换了会被拒收。
- **`models` 要和 `kinds` 一起给**：`delegate` 是有了 `kinds` 才注册的。不想设岗位时，配一个通用类即可，例如 `{ helper: "a general assistant; knows nothing of this conversation." }`。
- **发版前可以先这样用**："岗位 × 模型"不超过 8 种时，直接建成 `kinds`（如 `helper-a`、`helper-b`），v0.30.0 就能跑。
- **进度（2026-12-23）**：已完成，随 v0.31.0 发布；DeepSeek 与 Sonnet 5.6 的真模型对照都通过。接法见 brain README「Letting the model pick the model」：按（类, 模型）取 agent，HTTP 路由、停止、开机恢复都要带上模型；从 `models` 拿掉别名只表示不再提供，`agentFor` 要继续认得它开过的分支。

---

## Onkeep 建议 2：压缩清单可选列出被折叠的纯文字用户消息

### 需求

Onkeep 的会话会很长，用户的要求散落在很多条消息里。比如很早说过"表格一律用中文列名"，后来才开始做表。模型压缩后，这条原话只剩摘要里的转述，摘要也可能把它漏掉。

`recall` 本来就能按 seq 取回任何用户消息的原话，缺的只是让模型知道"有哪些原话还能取"。Onkeep 决定不强行保留全部原话：重要的要求由模型自己用 `pin` 钉住。但我们希望模型钉漏了的时候，还有一条找回的路。

### 现状（main@d8846a1）

- 模型压缩时，被折叠范围里只保留最近一条用户消息和钉住的内容。[plan.ts L209](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/brain/src/compact/plan.ts#L209)
- 清单只列带图片、视频、音频的用户消息。注释写明这是刻意的："纯文本用户消息的要点由摘要承载……全列只会让清单变长。"[manifest.ts L146](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/core/src/projection/manifest.ts#L146)
- 但机械裁剪的兜底摘要会列出**全部**被删用户消息的 seq。[truncate.ts L114](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/core/src/projection/truncate.ts#L114) 结果是模型自己压缩时知道得反而比被机械裁剪时少。
- `recall` 接受任何用户消息的 seq，取回能力已经有了。[recall.ts L17](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/brain/src/compact/recall.ts#L17)

### 建议的形状

我们理解并尊重"清单不要变长"这个取舍，所以建议做成**可选项，默认不变**：

- 比如 `compact({ manifest: { userText: true } })`。打开后，被折叠的纯文字用户消息也进清单，每条一行：seq、开头几十个字、总长度。例：`- seq 41 user message — "以后表格一律用中文列名，金额保留两位…" (120 chars)`。
- 条数上限沿用清单现有的"只留最近 N 条，其余写省略了几条"。
- 只列用户本人说的（`actor: "user"`），宿主代写的投递不列。

带开头几十个字，是为了让模型判断哪条值得取回，不用逐条去试。如果 reins 认为只列 seq 就够（和兜底摘要一致），我们也接受。

### 怎么算做好

- 打开选项后压缩，摘要后的清单里出现被折叠纯文字用户消息的条目，模型用 `recall` 按 seq 能取回原话。
- 不打开时，清单内容与 v0.30.0 一致。
- 第二次压缩吸收第一次时，第一次列过的条目仍在清单上（与工具结果清单的现有行为一致）。

### reins 回复（2026-12-23）：采纳，并修一个相关缺陷

方案：`docs/implementation-plans/2026-12-23-折叠清单补全.md`。

- **这是 reins 自己的缺口**：我们的原则是"会消失就要拿得回"，规则文案也告诉模型"折叠的都没真丢"，但纯文字用户消息的 seq 没有告诉它。
- **形状**：每条一行，含 seq、开头最多 80 个字；没显示完的写明总长度。短要求会整句留在清单里，不用取回。最近 40 条这样列，更早的逐个列出 seq。再次压缩时，之前列过的仍在。
- **宿主投递的消息也列，但不给摘录**：只写作者和字数。分支会话里的原始任务就是模型写的，不列的话，分支压缩后就找不到自己的任务了。
- **默认打开**（对照跑完后定，见下面的进度）。对照会专门测副作用：早先的要求后来改过、一次性的指令已经做完时，模型会不会照着清单又做一遍。
- **机械兜底的摘要仍只列 seq**：那份摘要的信任级别是"框架的话"，把用户原话放进去等于给它提权。模型自己写的摘要没有这个问题。
- **顺带修的缺陷**：工具返回的图片被折叠后，清单现在写成 `browser_screenshot(...) — 0 chars`，模型会以为结果是空的。改为写明有几张图。你们的浏览器截图会直接受益。
- **进度（2026-12-23）**：已完成，随 v0.31.0 发布，**默认打开**，不用传 `userText: true`。真模型对照（DeepSeek、Sonnet 5.6）：摘要漏掉的要求，不列时一次都没照做（0/60），列出后每次都照做（60/60）；改过的要求按后一次的做；已经做完的指令没有重复执行。升级后系统提示有变，正在聊的会话提示缓存失效一次。要保持旧样子用 `compact({ manifest: { userText: false } })`。

---

## Onkeep 建议 3：供应商因图片太多拒收时，减掉旧图再试一次

### 需求

Onkeep 的用户会贴截图，内置浏览器在长任务里也会不断截图。会话越长图越多，某次请求可能因为图片张数或请求体超限被供应商拒收。现在这会让本次运行以错误结束。用户在场时还能手动处理，用户离开时，活就停到他回来，而这正是 Onkeep 要解决的问题。

按 token 估算的投影裁剪管的是上下文长度，管不到图片张数这类限制。

### 现状（main@d8846a1）

- core 的重试只认 408、409、429 和 5xx，其余 4xx 不重试。[retry.ts L56](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/core/src/loop/retry.ts#L56)
- lowering-fetch 把 `request_too_large`、`invalid_request_error`、`context_length_exceeded` 判为永久失败。[retryable.ts L23](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/lowering-fetch/src/retryable.ts#L23) [retryable.ts L48](https://github.com/AdRate-io/reins/blob/d8846a10d4e36058658eb112befdfef271318001/packages/lowering-fetch/src/retryable.ts#L48)
- 在 core、brain、lowering-fetch 里没有找到针对图片张数的处理，也没有"拒收后先缩减再重试"的路径。

### 别家怎么做

- DeepSeek Harness：模型明确报图片预算不足时，把最早的图换成占位再重试。[cordis.patch.yml L462](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/bundle/base/cordis.patch.yml#L462) [compaction-image-offload L25](https://github.com/deepseek-ai/deepseek-harness/blob/181d6850adc0aee018af2e4d66def7f42f23e3be/packages/compaction/compaction-image-offload/src/index.ts#L25)
- OpenCode：收到能识别的媒体或请求大小错误时，先缩减旧媒体再试。[step.ts L246](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/session/runner/step.ts#L246) [compaction.ts L711](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/session/compaction.ts#L711)

### 建议的形状

- 降级层在能认出时，给失败附一个结构化原因，比如"媒体太多""请求太大"；认不出就不给，和现在的 `retryable` 同一个思路。
- 循环收到这类失败，并且本次尝试还没写进任何模型输出时（和现有重试同一条边界），做一次缩减：把视图里最早的图片换成占位，这些图片进"可取回媒体"清单。然后重试**一次**。缩减后还是被拒，就照常以错误结束。
- 缩减要在时间线上留下记录，模型下一轮能看到"较早的图片已移出，按 seq 可取回"。
- 这是框架兜底：请求根本没到模型那里，模型没有机会自己决定，符合宪法一"框架动作只是兜底"。

缩减的方式（换占位、压缩，还是按供应商上限提前裁）由 reins 定，Onkeep 只要求不因为图片太多让运行直接停掉。

### 样本

我们还没有抓到真实的拒收响应。Onkeep 开发中遇到时会把脱敏后的请求概况和响应补到这里；如果 reins 要先做探针实证，请先报花费。

### 怎么算做好

- 用模拟的降级层返回"媒体太多"失败：循环缩减一次后重试成功，时间线上有缩减记录，模型能看到被移出的图片清单，`recall` 能取回。
- 缩减后仍失败：只重试一次，以错误结束，错误里如实写明已经缩减过。
- 认不出原因的 400：行为与 v0.30.0 一致，不重试。

### reins 回复（2026-12-23）：采纳，问题比描述的更严重，做法有调整

方案：`docs/implementation-plans/2026-12-23-媒体被拒后缩减重试.md`。

**为什么更严重**：时间线只追加，被拒的那批图下一次还会原样发出。用户回来再说一句，照样被拒；模型轮不到说话，也没法自己压缩。所以不只是这次运行停下，而是整个会话卡死。

**更容易先撞上的是尺寸和体积，不是张数**（两家官方文档，2026-12-23 查阅）：

| | 张数 | 图多时的单边上限 | 请求体上限 |
| --- | --- | --- | --- |
| Claude | 200k 窗口的模型 100 张，其余 600 张 | 超过 20 张图后 3000 像素 | 128 MB |
| DeepSeek | 600 张 | 满 15 张图后 4096 像素（平时 8192） | 48 MiB |

**请 Onkeep 现在就做**：截图和贴图在进会话前缩到**单边不超过 3000 像素**，并压缩体积（如转 JPEG 或 WebP）。这样两家的尺寸限制都碰不到，张数和体积的余量也大得多。reins 不带图像处理依赖，这一步只能在宿主做。

**reins 做兜底**，与建议的不同：

- **一次收到只剩最近 10 张**，而不是只减最早几张。10 张低于两家的收紧线，还留有余量，不会每多一张图就再被拒一次。
- **仍被拒就把图片全部移出，再试最后一次**。出问题的可能正是最新那张。
- **写进时间线，之后每轮都生效**，不会下一轮又先被拒一次。
- 被移出的图在原位换成占位，写明 seq；装了 `compact` 的模型可以用 `recall` 取回。
- 缩减后仍失败就以错误结束，错误里写明移出了多少张。认不出原因的 400 行为不变。
- 请求体太大时，有的服务器会直接断开连接，客户端收不到 413。**探针结果（2026-12-23）：不覆盖。** 49～98 MiB 的请求体发给 DeepSeek 和中转站都照收，137 MiB 发给 Claude 时网关回的是正常的 413，一次断连都没出现。

**进度（2026-12-23）**：已完成，随 v0.31.0 发布；真模型对照通过。另外补上了你们没提、但后果一样的一种情况：图片本身坏了（下载到一半、存成了网页、空文件）。DeepSeek 与 Claude 会说是哪一张，只移那一张，占位里写明它坏了，模型会请用户重发；类型标错的图（PNG 标成 JPEG）自动纠正后照发。升级要注意：会话里一旦写入过 `core.media_omitted` 事件，就不能退回旧版本。

**样本**：我们先写探针实测拒收响应。你们如果遇到真实样本，特别是经中转站的，仍然请补到这里，中转站的报错文字可能和官方不同。

---

## Onkeep 建议 4：同一条回复里互不相关的工具调用可以并行执行

### 需求

模型常在一条回复里同时发出几个互不相关的动作：读五个文件、搜三个关键词、跑类型检查的同时跑测试。它把这些放在一起，就是想省时间。Onkeep 的用户会坐在旁边看着它干活，也会让它离开后连续工作几个小时，排队执行的时间会一直累加。

### 现状（v0.31.1，main@a025a69）

- `executeToolCalls` 用一个 `for` 循环逐个 `await tool.execute(...)`，前一个返回后才开始下一个。[run-loop.ts L1797](https://github.com/AdRate-io/reins/blob/a025a6968535617a20014e6bfa90336f4341152c/packages/core/src/loop/run-loop.ts#L1797) [run-loop.ts L1988](https://github.com/AdRate-io/reins/blob/a025a6968535617a20014e6bfa90336f4341152c/packages/core/src/loop/run-loop.ts#L1988)
- 实测（脚本模型，core 0.24.0）：一条回复里三个各等 300 毫秒的工具，起止时间是 0～301、302～603、603～905 毫秒，共约 0.9 秒。
- 没找到让宿主打开并行的选项。
- 宿主能想到的绕法是在第一个调用的 `beforeTool` 里提前启动后面几个。这会绕过它们各自的 `beforeTool`、审批和参数检查，所以我们不这样做。

### 别家怎么做

- Pi：默认并行；一批里只要有一个工具声明要串行，整批串行。[agent-loop.ts L526](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/agent/src/agent-loop.ts#L526)
- Kimi Code：工具按这次的入参声明能不能同时跑；能的互相重叠，不能的等前面全部做完、自己独占，后面的再等它。[toolScheduler.ts](https://github.com/MoonshotAI/kimi-code/blob/a0315bcad0ffa29985da02296cf2f2f53a1a45b4/packages/agent-core-v2/src/agent/toolExecutor/toolScheduler.ts)

### 建议的形状

- `Tool` 新增可选的 `parallel?: boolean | ((input) => boolean)`，**默认不并行**，不声明的宿主行为不变。用函数是因为同一个命令工具，跑测试可以并行，装依赖不行。
- 相邻的、都声明可并行的调用一起执行。遇到没声明的，等前面的都做完再单独执行，后面的等它。这样"先改文件再跑测试"的顺序不会乱。
- **每个调用自己的检查都不省**：`beforeTool`、审批、参数校验和 `tool_started` 照旧按顺序做，只有 `execute` 重叠。
- 模型看到的结果仍和它发出的调用一一对应。先做完的先写日志，还是按原顺序写，由 reins 定。

要不要并行仍由模型决定：它把动作放进同一条回复，工具只声明"我和别人一起跑是安全的"。

**请 reins 评估这几处交叉**

- `haltOnFailure` 靠前一个的结果决定后一个跑不跑。并行的几个已经一起开始，我们的理解是它们互不拦截，只拦这一组之后的。
- `ctx.batch.results` 在并行组里看不到同组其他调用的结果。
- `ctx.emit` 的留痕现在由 `settle` 统一落下，并行后要能分清是哪个调用留的。
- 停止时，几个在途的调用都要收到信号、各自落结果，`settled` 等它们全部结束。
- 进程中途死亡时，每个已经开始的不可重跑调用都要有自己的 `tool_started`，续跑时分别落"结果未知"。
- 要不要设同时执行的上限。我们没有强需求，有的话希望宿主能调。

### 怎么算做好

- 三个声明可并行、各等 300 毫秒的工具在一条回复里，总时间接近 300 毫秒，三条结果和三次调用一一对应。
- 顺序是"可并行、可并行、没声明、可并行"时，前两个重叠，第三个等前两个做完，第四个等第三个做完。
- 并行组里一个失败，其他照常完成并各有结果。
- 组里一个被 `beforeTool` 拦下，它不执行，其他照常。
- 并行途中停止：都收到中止信号，`settled` 在全部结束后才完成，时间线上没有缺结果的调用。
- 没有工具声明 `parallel` 时，行为和 v0.31.1 一致。

### reins 回复（2026-12-24）：认可方向，暂不排期，等真实耗时数据

**现状属实**：`executeToolCalls` 逐个执行，没有并行开关。要不要并行由模型决定、工具只声明安全，这个分工我们认同。

**为什么先不做**：我们拿现成记录估算了"能并行的全并行"最多省多少。

| 来源 | 总活跃时间 | 最多能省 | 占比 |
| --- | --- | --- | --- |
| 一个编程 Agent 的本地会话（形态最接近 Onkeep） | 约 42.6 小时 | 约 18 分钟 | 0.7% |
| OnSet 样本 | 约 1.7 小时 | 15 秒 | 0.2% |
| AdRate 巡检录像（只有一条） | 约 6 分钟 | 61 秒 | 16%，含不一定能并行的写操作 |

- 第一行里，一半的可并行批次省不到 0.07 秒，一半以上的收益来自 10 个批次。这是粗略估算，换个模型或工具组合会不同。
- `delegate` 与 `fork` 本来就是异步的，不受串行影响。
- 要改的是审批、停止、崩溃恢复交汇的地方，风险不小；`parallel` 是可选的新字段，晚做不影响任何宿主。

**重启条件（满足任一条）**

- Onkeep 的真实会话里，并行能省下总时长的 10% 以上。
- 有一类常见操作，用户每次都要多等 5 秒以上，例如同时抓几个网页。

**请你们提供**：真实会话里同一条回复有多个调用的批次，每个调用的工具名、耗时、能否并行，以及会话总活跃时长。耗时可以用时间线事件的 `at` 估算：现在是串行，一个调用的耗时约等于它的结果减去上一条结果（第一个减去调用本身），等审批的要剔除。只要这些数，不要会话内容。

**真做时，形状在你们的设想上调整四处**

1. **先做完的先写日志**，不按原顺序。否则快的做完了还要等慢的，中途崩溃就白丢已完成的结果。结果按 `toolCallId` 对应，不靠顺序。
2. **分组时机要另定**。能否并行看的是最终入参，而入参可能被 `beforeTool` 改写；没声明并行的调用，它的 `beforeTool` 必须等前一组落完结果再问，否则 `haltOnFailure` 会漏拦。
3. **只有 `execute` 重叠**。`afterTool` 与写日志仍逐个来；`ctx.emit` 的留痕按调用分开存，随各自的结果落下。
4. **停止时分清"没开始"与"结果未知"**。组里写了 `tool_started` 却没进 `execute` 的，用户停止时要落"没执行"。

**你们问的几处交叉**：`haltOnFailure` 的理解正确，同组互不拦截，只拦这一组之后的；`ctx.batch.results` 在组内看不到同组结果；停止与进程死亡的要求照你们写的做；并发上限等重启时再定。
