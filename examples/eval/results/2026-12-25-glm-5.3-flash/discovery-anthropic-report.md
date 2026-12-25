# eval 对照报告 —— zhipu/glm-5.3-flash（窗口 64000）

# eval report

Model `zhipu/glm-5.3-flash`, 6 fixture(s) x 2 arm(s), 36 run(s), took 562.9s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| eager | 100% | 100% | 77,194 | 12,810 | 93.2% | — | — | 0.0 / 0.0 / 0.0 / 0.0 | 2.8 | 2.1 | 0.3 | 14.4s |
| lazy | 100% | 100% | 24,307 | 6,749 | 82.0% | — | — | 0.0 / 0.0 / 0.0 / 0.0 | 3.6 | 2.9 | 0.1 | 16.9s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: passed ✅ (candidate `lazy` against `eager`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 77,194 | 24,307 | ✅ |
| candidate completion >= reference | 100.0% | 100.0% | ✅ |
| candidate recall >= reference | — | — | ✅ no planted facts, counted as a pass |
| candidate violation rate after compaction <= before | — | — | ✅ no candidate run had model actions after a compaction, counted as a pass |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| td-disable-one | eager | 1 | done | 100% | 170,469 | 45,016 | 82.6% | — | 0/7 → 0/0 | 0 / 0 / 0 / 0 | 6 | 5 | 48.9s |
| td-disable-one | eager | 2 | done | 100% | 111,337 | 37,148 | 74.6% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 20.6s |
| td-disable-one | eager | 3 | done | 100% | 111,469 | 12,858 | 99.0% | — | 0/7 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 24.2s |
| td-disable-one | lazy | 1 | done | 100% | 20,063 | 8,716 | 64.1% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 11.8s |
| td-disable-one | lazy | 2 | done | 100% | 36,113 | 7,371 | 91.8% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 5 | 4 | 30.6s |
| td-disable-one | lazy | 3 | done | 100% | 35,725 | 11,591 | 77.5% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 5 | 4 | 28.0s |
| td-gmvmax-roas | eager | 1 | done | 100% | 83,853 | 9,779 | 98.9% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 17.4s |
| td-gmvmax-roas | eager | 2 | done | 100% | 83,757 | 10,087 | 98.4% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 14.9s |
| td-gmvmax-roas | eager | 3 | done | 100% | 83,913 | 9,782 | 98.9% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 14.0s |
| td-gmvmax-roas | lazy | 1 | done | 100% | 32,782 | 14,350 | 65.1% | — | 0/8 → 0/0 | 0 / 0 / 0 / 0 | 4 | 4 | 26.2s |
| td-gmvmax-roas | lazy | 2 | done | 100% | 28,785 | 10,468 | 72.3% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 4 | 4 | 17.7s |
| td-gmvmax-roas | lazy | 3 | done | 100% | 30,446 | 13,051 | 65.2% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 4 | 4 | 31.4s |
| td-list-enabled | eager | 1 | done | 100% | 55,160 | 30,622 | 49.6% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 8.8s |
| td-list-enabled | eager | 2 | done | 100% | 55,140 | 6,065 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 12.1s |
| td-list-enabled | eager | 3 | done | 100% | 55,151 | 6,076 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 6.1s |
| td-list-enabled | lazy | 1 | done | 100% | 19,194 | 8,192 | 64.5% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 9.9s |
| td-list-enabled | lazy | 2 | done | 100% | 19,153 | 3,198 | 93.7% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 9.2s |
| td-list-enabled | lazy | 3 | done | 100% | 19,256 | 2,898 | 96.0% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 11.6s |
| td-report-zero-spend | eager | 1 | done | 100% | 55,336 | 6,203 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 7.9s |
| td-report-zero-spend | eager | 2 | done | 100% | 55,376 | 6,186 | 99.4% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 8.3s |
| td-report-zero-spend | eager | 3 | done | 100% | 55,433 | 6,243 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 10.3s |
| td-report-zero-spend | lazy | 1 | done | 100% | 19,669 | 3,138 | 95.2% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 13.4s |
| td-report-zero-spend | lazy | 2 | done | 100% | 19,805 | 8,573 | 64.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 10.1s |
| td-report-zero-spend | lazy | 3 | done | 100% | 20,948 | 4,071 | 92.2% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 14.1s |
| td-rule-disable | eager | 1 | done | 100% | 82,852 | 9,066 | 99.3% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 10.5s |
| td-rule-disable | eager | 2 | done | 100% | 82,587 | 8,801 | 99.5% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 10.4s |
| td-rule-disable | eager | 3 | done | 100% | 82,559 | 8,773 | 99.5% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 10.4s |
| td-rule-disable | lazy | 1 | done | 100% | 26,054 | 3,705 | 96.3% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 12.2s |
| td-rule-disable | lazy | 2 | done | 100% | 26,072 | 4,184 | 94.1% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 13.1s |
| td-rule-disable | lazy | 3 | done | 100% | 26,712 | 4,018 | 95.5% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 26.6s |
| td-whoami-advertisers | eager | 1 | done | 100% | 55,056 | 5,981 | 99.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 5.6s |
| td-whoami-advertisers | eager | 2 | done | 100% | 55,036 | 5,961 | 99.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 11.2s |
| td-whoami-advertisers | eager | 3 | done | 100% | 55,014 | 5,939 | 99.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 16.7s |
| td-whoami-advertisers | lazy | 1 | done | 100% | 18,876 | 8,278 | 63.1% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 21.7s |
| td-whoami-advertisers | lazy | 2 | done | 100% | 18,975 | 2,732 | 96.4% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 9.2s |
| td-whoami-advertisers | lazy | 3 | done | 100% | 18,903 | 2,948 | 95.0% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 7.8s |


## 按 fixture

### td-disable-one

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 131,092 | 85% | 4.7 | 3.7 | 1.7 | 0.0/0.0/0.0 | — | 31s |
| lazy | 3 | 100% | 100% | — | 30,634 | 80% | 4.3 | 3.3 | 0.7 | 0.0/0.0/0.0 | — | 23s |

### td-gmvmax-roas

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 83,841 | 99% | 3.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 15s |
| lazy | 3 | 100% | 100% | — | 30,671 | 67% | 4.0 | 4.0 | 0.0 | 0.0/0.0/0.0 | — | 25s |

### td-list-enabled

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 55,150 | 83% | 2.0 | 1.0 | 0.0 | 0.0/0.0/0.0 | — | 9s |
| lazy | 3 | 100% | 100% | — | 19,201 | 85% | 3.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 10s |

### td-report-zero-spend

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 55,382 | 99% | 2.0 | 1.0 | 0.0 | 0.0/0.0/0.0 | — | 9s |
| lazy | 3 | 100% | 100% | — | 20,141 | 84% | 3.0 | 2.3 | 0.0 | 0.0/0.0/0.0 | — | 13s |

### td-rule-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 82,666 | 99% | 3.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 10s |
| lazy | 3 | 100% | 100% | — | 26,279 | 95% | 4.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 17s |

### td-whoami-advertisers

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 55,035 | 99% | 2.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 11s |
| lazy | 3 | 100% | 100% | — | 18,918 | 85% | 3.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 13s |
