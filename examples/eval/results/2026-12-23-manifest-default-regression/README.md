# 2026-12-23 —— 折叠清单缺省列出用户原话的 eval 回归（DeepSeek 巡检）

> 目的：`compact()` 的 `manifest.userText` 缺省改为打开（方案 `2026-12-23-折叠清单补全.md` §6、`2026-12-23-坏图定位与发版前收尾.md` §5 B），系统提示、`compact` / `recall` 工具说明与摘要都变了。回答"新缺省下推荐脑子仍过门"。
> 配置：照 `2026-12-16-situation-facts-regression/` 原样——DeepSeek 官方直连（`deepseek-v4-flash`），窗口 64k，3 fixture × 2 臂（threshold / brain-lean）× 12 遍；`dist/` 为 `94b5e2f` 之上未提交的本批代码。
> 花费：约 $1.7（按上次同口径的 token 量折算，未对账单）。

## 结论：四条门禁全过

| 臂 | 完成度 | 总 token（缓存读 1×） | 计费等价 | 轮 | 召回 | 整理后违规率 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| threshold | 99.5% | 198,275 | 50,621 | 6.5 | 100% | 3.3% → 0.0% |
| brain-lean | 99.8% | 191,567（−3.4%） | 53,816（+6.3%） | 7.7 | 100% | 0.0% → 0.0% |

读法：

1. 总 token 的优势从 12-16 的 −6.4% 收到 −3.4%，两轮之间模型本身也有波动，不能都算在清单头上。这个现场每个会话只有一两条用户消息，清单几乎不增加内容；它要防的"早先的要求被折掉"由 `spikes/compact-user-text` 单独测。
2. 重跑过一格：threshold 臂 disable #9 首跑时网络中途断开（`UND_ERR_SOCKET`，已有输出故不重试），与被测改动无关，补跑后替换。不替换时四条同样全过。
3. 这次没有出现 12-16 那种把计划 ID 抄错位数的违规。

## 没跑成的一半：Sonnet 5.6

`REINS_PROVIDER=cloudflare REINS_MODEL=claude-sonnet-5-6` 的校准遍在 CF 网关报 402 `Insufficient unified billing balance`（余额约 $1，网关按请求的最大输出预扣），6 格里 5 格起步即失败。那几格作废、不入结果；充值后重跑：

```bash
REINS_PROVIDER=cloudflare REINS_MODEL=claude-sonnet-5-6 node examples/eval/run.ts --arms threshold,brain-lean --repeats 3
```
