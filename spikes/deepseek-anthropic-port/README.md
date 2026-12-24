# deepseek-anthropic-port — DeepSeek 官方 Anthropic 端口的能力位（2026-11-30，全量开放前加固 H1）

> 目的：给 lowering-fetch 内置表的三款 DeepSeek `anthropic-messages` 条目定 `midConversationSystem` 与 `images`，不照抄 Chat 线（pro 在 Chat 线带图回 200 但静默丢图，BUG-261105-1），并核实带工具时的 thinking 回放。
> 运行：`node spikes/deepseek-anthropic-port/probe.mjs`（裸 HTTP）；仓库根 `pnpm build` 后 `node spikes/deepseek-anthropic-port/smoke.mjs`（`deepseekAnthropic()` + runLoop）。都需要本机 ImageMagick；密钥从仓库根 `.env.local` 读（`DEEPSEEK_API_KEY`）；`MODELS=a,b` 选型号。原始请求 / 响应落系统临时目录。
> 端点 `https://api.deepseek.com/anthropic/messages`（与 `endpointOf` 拼出的一致），不带 `thinking` 参数（端口缺省就思考）。

## probe.mjs（暗号法：随机码只出现在被测位置，判据是回答里有没有码）

| 格 | deepseek-v4-flash | deepseek-flash | deepseek-v4-pro |
| --- | --- | --- | --- |
| M1 中途 system 殿后（user → assistant → user(问) → system(码)） | ✓ | ✓ | ✓ |
| M2 中途 system 在历史中段（user → system(码) → assistant → user(问)） | ✓ | ✓ | ✓ |
| I1 user 带图（输入 token：无图基线 → 带图） | ✓（53 → 247） | ✓（53 → 247） | **✗ 200 但答不出码（106 → 111）：静默丢图** |
| I2 tool_result 里带图 | ✓ | ✓ | ✗ 同上 |
| T1 带工具首轮：`stop_reason: tool_use` + 带 signature 的 thinking 块 | ✓（flash 两个 id 这轮 thinking 正文为空、签名在） | ✓ | ✓（正文非空） |
| T2 原样回放 T1 的 thinking + tool_use，tool_result 里写码 | ✓ | ✓ | ✓ |
| T3 去掉 thinking 块再发（信息项；**只因沿用了端口自己发的 id 才过**，外来 id 会 400，见文末） | 200、答出码 | 200、答出码 | 200、答出码 |
| T4 篡改 signature（信息项） | 200、答出码 | 200、答出码 | 200、答出码 |

- 所有请求 200；`stop_reason` 除 T1 为 `tool_use` 外均 `end_turn`；`cache_creation_input_tokens` 恒 0、同前缀第二次起 `cache_read_input_tokens` 128 / 256 / 384（128 token 粒度的自动缓存）。
- 响应 `model` 与请求 id 逐字一致（`deepseek-flash` 不被改写成 `deepseek-v4-flash`），回放同源判据不受影响（另见 `spikes/pi-reported-model`）。
- 签名是 UUID 形状的不透明串，端口不校验：篡改照收。整块去掉则只对它自己发的调用 id 照收，外来的会 400（见文末，2026-12-24 订正），所以 lowering-fetch 会补空思考块。
- 花费（峰值价估算）：三型号合计约 $0.01。

## smoke.mjs（库路径，`deepseekAnthropic()` 缺省配置，max_tokens 取条目的 384000，端口照收）

| 判据 | deepseek-flash | deepseek-v4-pro |
| --- | --- | --- |
| run `done`，两次请求（调过工具） | ✓ | ✓ |
| 起步宿主说明落 `exact/system`，答出说明里的码 | ✓ | ✓ |
| 第二请求里的 thinking 落 `exact/thinking-block`，答出工具结果文本里的码 | ✓ | ✓ |
| 工具结果图片：flash `exact/tool_result` 且答出图中码；pro `lossy/tool_result` 占位、答 NONE（反向对照） | ✓ | ✓ |

16/16，花费约 $0.002。

## 结论（已写进内置表）

- 三款 `anthropic-messages` 条目一律 `midConversationSystem: true`、`reasoning: true`；`images`：`deepseek-flash` / `deepseek-v4-flash` 真、`deepseek-v4-pro` 假。窗口、输出上限、价目同 Chat 那份。
- 表外新型号经 `deepseekAnthropic()` 按"推理、收图、中途 system"起（与 `deepseek()` 同一取向，这条端口上测过的型号中途 system 全都接受）；新型号上线时复跑本探针。

## 历史里的工具调用缺思考块（2026-12-24，BUG-261224-1）

`node spikes/deepseek-anthropic-port/missing-thinking.mjs [--model deepseek-flash] [--repeats 2]`。flash、v4-flash、v4-pro 结果一致：

| 形状 | 结果 |
| --- | --- |
| `tool_use` 的 id 是端口自己发的，思考块在 / 去掉 | 200 / 200 |
| 端口自己的 id，换成空思考块（只测 flash） | 200 |
| 外来 id，思考块在 | 200 |
| 外来 id，无思考块（带不带 `tools` 都一样） | **400** `content[].thinking … must be passed back` |
| 外来 id，无思考块，但关思考 / 结果后面有用户新的话 / 在更早一问里 | 200 |
| 外来 id，补空思考块（带不带空签名、关思考、更早一问也补） | 200 |
| 同一次往返里两次调用，只补前一次 / 都补 | **400** / 200 |
| 调用前另有一条只有正文的 assistant：只补调用 / 只补正文 / 都补 | **400** / **400** / 200 |
| 纯聊天历史里的正文也补 | 200 |
| `redacted_thinking` | 422，端口不认这种块 |

最后两类只测 flash 与 v4-pro。端到端（真 `runLoop`，别家调用做到一半切过来）：fetch 版 14/14、pi 版 7/7；修之前 pi 版 0/7。合计约 $0.06。
