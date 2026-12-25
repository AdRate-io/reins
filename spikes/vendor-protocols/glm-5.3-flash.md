# 智谱 GLM-5.3-Flash 三种协议对照（2026-12-25）

> 运行：`node spikes/vendor-protocols/probe.mjs --vendor zhipu [--repeats 2] [--cells 名字片段]`，密钥 `ZHIPU_API_KEY`。官方直连 `https://open.bigmodel.cn/api`：Chat `/paas/v4/chat/completions`、Anthropic `/anthropic/v1/messages`、Responses `/v1/responses`。账号限同时在途 50 个。欠费也回 429（code 1113），看状态码会误当限流。

| 项 | Chat | Anthropic | Responses |
| --- | --- | --- | --- |
| `defer_loading` | 忽略：看得见、照计费 | **支持**：看不见、不计费 | **支持**，带不带 `tool_search` 都行 |
| 取回后调用 | 协议没有 | `tool_reference`，参数名正确 | 客户端 `tool_search_output`，参数名正确 |
| 思考回传 | `reasoning_content`，进提示词 | 带 `signature`，进提示词 | 按原生 `content` 形状回传才进；用 `summary` 形状会被静默丢掉 |
| `encrypted_content` | — | — | 请求了也不给 |
| `previous_response_id` | — | — | 真的记得上文 |

- 三条线都通：中途 system、图片（含工具结果里的）、去掉思考或外来 id 的工具往返、两条结果之间夹说明、一轮多个调用。
- 关思考一律 400，只收 `low` / `high` / `max`；强制 `tool_choice` 回 200 但不照做。
- `clear_thinking` 真假与缺省，输入 token 都一样，更早一问的思考都算进去。
- 殿后的 system 送到了。用"暗号"问时模型常答没有，换成状态提醒 12/12 读到。
- **缓存要带固定会话标识**，`X-Session-Id` 请求头是唯一三条线都有效的。同一会话接着聊、每轮隔 1.2～1.5 秒、系统提示约 6,000 token 且各会话不同，非首请求大段命中次数（一次性脚本，未入库）：

| 线 | 不带 | `X-Session-Id` | `prompt_cache_key` | 其它 |
| --- | --- | --- | --- | --- |
| Chat | 12/36 | 20/20 | 36/36 | `session-id` 头 20/20，`user_id` 9/36 |
| Anthropic | 2/20 | 20/20 | 5/20 | `metadata.user_id` 8/20，`cache_control` 不起作用 |
| Responses | 6/20 | 19/20 | 20/20 | |

- **分支要沿用主会话的标识**（Chat 线，主会话先暖两轮）：分支首请求同标识 8/8，换新标识 0/8。30 个分支共用一个标识同时起步、各 4 轮不停顿（15 秒 120 次）：首请求 30/30，之后 71/90，未命中的原因没查。
- **走库复测**（`affinity.mjs`，标识由 lowering-fetch 缺省带上，系统提示约 4,900 token，341 个请求全 200，约 ¥0.54）：三条线非首请求各 20/20，分支首请求 8/8。
- **30 个分支同时跑，未命中多半是上一轮缓存还没存好**：各轮不停顿，命中 27、17、27、29（各 /30）；每轮隔 2 秒，30、30、30、28。后者 15 秒 120 次，与上面 71/90 那组一样密，所以不像是请求太密。各臂只跑一遍。
- 巡检一格（disable、brain-lean）命中 74%，逐轮形状与手工加标识的 12 遍相同：开头一两轮上下文猛增时不命中，之后每轮都命中。
- Responses 线的 `developer` 角色：放开头与殿后各 4/4 送达，与 `system` 一样

对本库的含义：Anthropic 线最全，`anthropic.deferredTools: true` 可以声明；会话标识由库缺省带上（`X-Session-Id`，2026-12-25 起，复跑见 `affinity.mjs`）。Responses 线没有加密内容，按代码思考不会回传。

行为对照见 `examples/eval/results/2026-12-25-glm-5.3-flash/`。
