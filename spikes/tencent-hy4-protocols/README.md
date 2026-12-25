# tencent-hy4-protocols — 腾讯云 TokenHub 的 hy4-flash 三种协议对照（2026-12-25）

> 运行：`node spikes/tencent-hy4-protocols/probe.mjs [--repeats 2] [--only chat,anthropic,responses] [--cells 名字片段]`，裸 HTTP，不经本库。需要本机 ImageMagick；`.env.local` 要有 `TENCENT_API_KEY`（`TENCENT_BASE_URL` 可选）。
> 端点 `https://tokenhub.tencentmaas.com/v1/{chat/completions,messages,responses}`。判据是随机码，不是状态码。合计花费按输入 0.5 / 命中 0.02 / 输出 2 元每百万估算，不到 1 元。

## 三条线一致的

| 项 | 结果 |
| --- | --- |
| 系统提示、中途 system（殿后与历史中段） | 都送达；最小请求三条线都是 22 个输入 token |
| 图片（用户消息、工具结果） | 都看得到，Chat 的 `role:"tool"` 里直接放图也行 |
| 工具往返 | 原样回放、去掉思考、外来 id 且无思考，都 200 且答对（没有 DeepSeek 那条"缺思考就 400"） |
| 强制指定工具、历史里的工具已不在工具表 | 都行 |
| 关思考 | Chat `reasoning_effort:"no_think"` 或 `thinking.type:"disabled"`；Anthropic `thinking.type:"disabled"`；Responses `reasoning.effort:"none"` 或 `"no_think"` |
| 回传的思考 | 三条线去掉它输入都少约 18 token，说明进了提示词；模型多半答"没看到"，所以只能说送到了，不能说会用 |
| 自动缓存 | 接着说命中约 99%；**工具表末尾多一件工具，命中归零**（一次剩 64），换回原表又命中 |

## 不一致的

| 项 | Chat | Anthropic | Responses |
| --- | --- | --- | --- |
| `defer_loading` | 200，忽略：模型照样看见、照样计费 | 200，忽略，同左 | 单独带 400；配 `tool_search` 才 200，仍忽略 |
| 取回写法 | 协议没有 | `tool_reference` 收，但工具本来就看得见，"能调"不说明支持 | 客户端 `tool_search` 400 |
| 两条工具结果之间夹说明 | 400 | 200 | 200 |
| 思考的签名 / 加密内容 | 无此概念，`reasoning_content` | 没有 `signature` | 请求了 `encrypted_content` 也不给 |
| 显式缓存断点 | — | 收下但读写都是 0 | — |
| `previous_response_id` | — | — | 200，但模型不记得上文 |

## 模型本身的两个毛病（与协议无关）

- 点名要它"同一轮发两个调用"时，30 次有 15 次把调用写成正文（`<tool_call>…`、`assistant to=functions.read_file` 等），结束原因是正常结束。自然问法与单个调用各 24 次没出现。
- 关思考后，"比较三个文件"这类没点名工具的问法，24 次只有 3 次去调工具，抽看的回答都说自己看不到文件；开着思考 24/24。

## 缓存命中条件（Chat，每臂 4 次；一次性脚本，未入库）

一模一样再发、接着说、同一段历史换最后一条：都命中。同一份系统提示换第一条用户消息：隔 5 秒、隔 40 秒、带 `prompt_cache_key` 都是 0。探针"换问题"格三条线共 42 次非首次请求，只有一次大段命中（12096），其余 0～128。

## 对本库的含义

- `anthropic.deferredTools` 不能声明为 true：标了也不隐藏，等于每次发全表。
- lazy-tools 在三条线上取回新工具后都会丢掉整段缓存。定义只写在工具结果文字里、工具表不带它，模型 6/6 能按正确参数名调用，但这是协议外行为。
- 读代码得出、未端到端验：fetch 版 Anthropic 线丢弃没有签名的思考、Responses 线丢弃没有加密内容的思考，在这里等于思考不回传；Chat 线开 `chat.reasoningContent` 就能带上。

## 行为对照

`model.mjs` 是 Chat 线模型定义（含跨进程限速 `HY4_PACE_DIR`、留底 `HY4_TRACE`），`leaks.mjs` 从留底里数"调用写成正文"。`forks-live` 等共用 `common.mjs` 的探针用 `hy4` 作模型名，eval 用 `REINS_PROVIDER=tencent`。账号限每分钟 300 次，多进程并行必须设 `HY4_PACE_DIR`。结果见 `examples/eval/results/2026-12-25-hy4-flash/`。
