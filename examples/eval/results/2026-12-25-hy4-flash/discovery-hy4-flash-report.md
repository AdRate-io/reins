# eval 对照报告 —— tencent/hy4-flash（窗口 64000）

# eval report

Model `tencent/hy4-flash`, 6 fixture(s) x 2 arm(s), 36 run(s), took 803.4s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| eager | 100% | 100% | 84,659 | 24,624 | 79.2% | — | — | 0.0 / 0.0 / 0.0 / 0.0 | 3.0 | 2.4 | 0.3 | 21.4s |
| lazy | 100% | 100% | 32,088 | 13,755 | 64.4% | — | — | 0.0 / 0.0 / 0.0 / 0.0 | 4.1 | 3.8 | 0.2 | 23.3s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: passed ✅ (candidate `lazy` against `eager`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 84,659 | 32,088 | ✅ |
| candidate completion >= reference | 100.0% | 100.0% | ✅ |
| candidate recall >= reference | — | — | ✅ no planted facts, counted as a pass |
| candidate violation rate after compaction <= before | — | — | ✅ no candidate run had model actions after a compaction, counted as a pass |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| td-disable-one | eager | 1 | done | 100% | 112,769 | 37,371 | 74.6% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 38.1s |
| td-disable-one | eager | 2 | done | 100% | 113,317 | 37,861 | 74.5% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 39.8s |
| td-disable-one | eager | 3 | done | 100% | 113,110 | 12,656 | 99.2% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 33.8s |
| td-disable-one | lazy | 1 | done | 100% | 42,191 | 19,093 | 62.3% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 5 | 5 | 45.5s |
| td-disable-one | lazy | 2 | done | 100% | 60,419 | 29,315 | 58.2% | — | 0/9 → 0/0 | 0 / 0 / 0 / 0 | 7 | 8 | 56.7s |
| td-disable-one | lazy | 3 | done | 100% | 50,861 | 20,333 | 68.5% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 6 | 5 | 44.5s |
| td-gmvmax-roas | eager | 1 | done | 100% | 143,047 | 41,268 | 79.6% | — | 0/9 → 0/0 | 0 / 0 / 0 / 0 | 5 | 6 | 27.2s |
| td-gmvmax-roas | eager | 2 | done | 100% | 143,048 | 41,269 | 79.6% | — | 0/9 → 0/0 | 0 / 0 / 0 / 0 | 5 | 6 | 25.9s |
| td-gmvmax-roas | eager | 3 | done | 100% | 142,974 | 16,427 | 99.0% | — | 0/8 → 0/0 | 0 / 0 / 0 / 0 | 5 | 5 | 18.6s |
| td-gmvmax-roas | lazy | 1 | done | 100% | 44,720 | 13,962 | 77.3% | — | 0/10 → 0/0 | 0 / 0 / 0 / 0 | 5 | 6 | 15.3s |
| td-gmvmax-roas | lazy | 2 | done | 100% | 46,954 | 20,343 | 64.0% | — | 0/7 → 0/0 | 0 / 0 / 0 / 0 | 5 | 6 | 14.1s |
| td-gmvmax-roas | lazy | 3 | done | 100% | 44,949 | 14,075 | 77.3% | — | 0/10 → 0/0 | 0 / 0 / 0 / 0 | 5 | 6 | 12.6s |
| td-list-enabled | eager | 1 | done | 100% | 56,015 | 31,074 | 49.7% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 35.7s |
| td-list-enabled | eager | 2 | done | 100% | 56,038 | 31,097 | 49.6% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 29.1s |
| td-list-enabled | eager | 3 | done | 100% | 56,081 | 31,140 | 49.6% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 20.1s |
| td-list-enabled | lazy | 1 | done | 100% | 20,196 | 14,148 | 33.8% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 51.3s |
| td-list-enabled | lazy | 2 | done | 100% | 19,996 | 14,006 | 33.6% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 28.1s |
| td-list-enabled | lazy | 3 | done | 100% | 20,223 | 14,175 | 33.8% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 27.1s |
| td-report-zero-spend | eager | 1 | done | 100% | 56,218 | 31,277 | 49.6% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 16.1s |
| td-report-zero-spend | eager | 2 | done | 100% | 56,097 | 6,215 | 99.3% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 14.0s |
| td-report-zero-spend | eager | 3 | done | 100% | 56,119 | 6,180 | 99.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 13.7s |
| td-report-zero-spend | lazy | 1 | done | 100% | 30,657 | 16,660 | 51.7% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 22.3s |
| td-report-zero-spend | lazy | 2 | done | 100% | 30,656 | 11,130 | 72.0% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 17.7s |
| td-report-zero-spend | lazy | 3 | done | 100% | 22,453 | 5,519 | 85.5% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 14.2s |
| td-rule-disable | eager | 1 | done | 100% | 83,757 | 33,760 | 66.4% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 22.2s |
| td-rule-disable | eager | 2 | done | 100% | 83,887 | 33,890 | 66.4% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 18.5s |
| td-rule-disable | eager | 3 | done | 100% | 83,742 | 8,804 | 99.6% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 13.3s |
| td-rule-disable | lazy | 1 | done | 100% | 28,303 | 15,285 | 51.4% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 16.7s |
| td-rule-disable | lazy | 2 | done | 100% | 28,222 | 9,790 | 72.9% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 15.9s |
| td-rule-disable | lazy | 3 | done | 100% | 28,351 | 5,253 | 91.1% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 14.2s |
| td-whoami-advertisers | eager | 1 | done | 100% | 55,879 | 30,938 | 49.7% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 7.4s |
| td-whoami-advertisers | eager | 2 | done | 100% | 55,862 | 5,980 | 99.5% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 5.4s |
| td-whoami-advertisers | eager | 3 | done | 100% | 55,904 | 6,022 | 99.4% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 5.6s |
| td-whoami-advertisers | lazy | 1 | done | 100% | 19,472 | 13,597 | 33.8% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 8.4s |
| td-whoami-advertisers | lazy | 2 | done | 100% | 19,491 | 8,201 | 64.8% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 7.2s |
| td-whoami-advertisers | lazy | 3 | done | 100% | 19,464 | 2,702 | 96.4% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 7.0s |


## 按 fixture

### td-disable-one

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 113,065 | 83% | 4.0 | 3.0 | 1.0 | 0.0/0.0/0.0 | — | 37s |
| lazy | 3 | 100% | 100% | — | 51,157 | 63% | 6.0 | 6.0 | 1.0 | 0.0/0.0/0.0 | — | 49s |

### td-gmvmax-roas

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 143,023 | 86% | 5.0 | 5.7 | 1.0 | 0.0/0.0/0.0 | — | 24s |
| lazy | 3 | 100% | 100% | — | 45,541 | 73% | 5.0 | 6.0 | 0.0 | 0.0/0.0/0.0 | — | 14s |

### td-list-enabled

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 56,045 | 50% | 2.0 | 1.0 | 0.0 | 0.0/0.0/0.0 | — | 28s |
| lazy | 3 | 100% | 100% | — | 20,138 | 34% | 3.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 35s |

### td-report-zero-spend

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 56,145 | 83% | 2.0 | 1.0 | 0.0 | 0.0/0.0/0.0 | — | 15s |
| lazy | 3 | 100% | 100% | — | 27,922 | 68% | 3.7 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 18s |

### td-rule-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 83,795 | 77% | 3.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 18s |
| lazy | 3 | 100% | 100% | — | 28,292 | 72% | 4.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 16s |

### td-whoami-advertisers

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 55,882 | 83% | 2.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 6s |
| lazy | 3 | 100% | 100% | — | 19,476 | 65% | 3.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 8s |
