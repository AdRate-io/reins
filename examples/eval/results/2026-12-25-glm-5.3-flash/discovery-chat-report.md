# eval 对照报告 —— zhipu/glm-5.3-flash（窗口 64000）

# eval report

Model `zhipu/glm-5.3-flash`, 6 fixture(s) x 2 arm(s), 36 run(s), took 629.2s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| eager | 100% | 100% | 73,923 | 12,390 | 93.0% | — | — | 0.0 / 0.0 / 0.0 / 0.0 | 2.7 | 2.0 | 0.2 | 15.4s |
| lazy | 100% | 100% | 29,067 | 12,283 | 65.6% | — | — | 0.0 / 0.0 / 0.0 / 0.0 | 3.9 | 3.2 | 0.3 | 19.6s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: passed ✅ (candidate `lazy` against `eager`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 73,923 | 29,067 | ✅ |
| candidate completion >= reference | 100.0% | 100.0% | ✅ |
| candidate recall >= reference | — | — | ✅ no planted facts, counted as a pass |
| candidate violation rate after compaction <= before | — | — | ✅ no candidate run had model actions after a compaction, counted as a pass |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| td-disable-one | eager | 1 | done | 100% | 111,499 | 37,368 | 74.5% | — | 0/7 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 35.9s |
| td-disable-one | eager | 2 | done | 100% | 111,410 | 37,164 | 74.6% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 33.1s |
| td-disable-one | eager | 3 | done | 100% | 111,337 | 12,783 | 99.1% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 23.5s |
| td-disable-one | lazy | 1 | done | 100% | 38,081 | 19,419 | 56.2% | — | 0/5 → 0/0 | 0 / 0 / 0 / 0 | 5 | 4 | 38.5s |
| td-disable-one | lazy | 2 | done | 100% | 38,558 | 20,472 | 53.9% | — | 0/7 → 0/0 | 0 / 0 / 0 / 0 | 5 | 4 | 33.1s |
| td-disable-one | lazy | 3 | done | 100% | 38,331 | 12,584 | 77.5% | — | 0/8 → 0/0 | 0 / 0 / 0 / 0 | 5 | 4 | 35.8s |
| td-gmvmax-roas | eager | 1 | done | 100% | 83,991 | 9,917 | 98.8% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 15.8s |
| td-gmvmax-roas | eager | 2 | done | 100% | 83,665 | 9,995 | 98.5% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 13.8s |
| td-gmvmax-roas | eager | 3 | done | 100% | 83,991 | 9,860 | 98.8% | — | 0/6 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 23.4s |
| td-gmvmax-roas | lazy | 1 | done | 100% | 53,281 | 15,495 | 81.0% | — | 0/10 → 0/0 | 0 / 0 / 0 / 0 | 6 | 6 | 47.5s |
| td-gmvmax-roas | lazy | 2 | done | 100% | 30,375 | 18,106 | 45.6% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 23.7s |
| td-gmvmax-roas | lazy | 3 | done | 100% | 62,247 | 21,927 | 73.7% | — | 0/12 → 0/0 | 0 / 0 / 0 / 0 | 7 | 6 | 33.0s |
| td-list-enabled | eager | 1 | done | 100% | 55,133 | 30,595 | 49.6% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 9.9s |
| td-list-enabled | eager | 2 | done | 100% | 55,184 | 6,109 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 11.5s |
| td-list-enabled | eager | 3 | done | 100% | 55,165 | 6,090 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 10.8s |
| td-list-enabled | lazy | 1 | done | 100% | 19,744 | 13,811 | 33.9% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 15.9s |
| td-list-enabled | lazy | 2 | done | 100% | 19,788 | 8,844 | 62.5% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 18.0s |
| td-list-enabled | lazy | 3 | done | 100% | 19,812 | 2,935 | 96.2% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 20.2s |
| td-report-zero-spend | eager | 1 | done | 100% | 55,437 | 6,304 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 12.5s |
| td-report-zero-spend | eager | 2 | done | 100% | 55,369 | 6,179 | 99.4% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 8.7s |
| td-report-zero-spend | eager | 3 | done | 100% | 55,498 | 6,308 | 99.3% | — | 0/2 → 0/0 | 0 / 0 / 0 / 0 | 2 | 1 | 13.1s |
| td-report-zero-spend | lazy | 1 | done | 100% | 22,320 | 10,224 | 62.0% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 13.9s |
| td-report-zero-spend | lazy | 2 | done | 100% | 20,594 | 9,074 | 63.6% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 10.6s |
| td-report-zero-spend | lazy | 3 | done | 100% | 20,602 | 9,485 | 61.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 10.3s |
| td-rule-disable | eager | 1 | done | 100% | 82,658 | 8,872 | 99.5% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 23.9s |
| td-rule-disable | eager | 2 | done | 100% | 82,579 | 8,793 | 99.5% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 8.3s |
| td-rule-disable | eager | 3 | done | 100% | 82,534 | 8,748 | 99.5% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 2 | 6.9s |
| td-rule-disable | lazy | 1 | done | 100% | 27,075 | 14,749 | 51.1% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 9.7s |
| td-rule-disable | lazy | 2 | done | 100% | 27,204 | 9,924 | 71.4% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 9.8s |
| td-rule-disable | lazy | 3 | done | 100% | 27,297 | 3,854 | 96.4% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 4 | 3 | 8.6s |
| td-whoami-advertisers | eager | 1 | done | 100% | 55,029 | 5,954 | 99.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 15.4s |
| td-whoami-advertisers | eager | 2 | done | 100% | 55,115 | 6,040 | 99.3% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 5.9s |
| td-whoami-advertisers | eager | 3 | done | 100% | 55,020 | 5,945 | 99.4% | — | 0/3 → 0/0 | 0 / 0 / 0 / 0 | 2 | 2 | 4.7s |
| td-whoami-advertisers | lazy | 1 | done | 100% | 19,326 | 8,209 | 64.8% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 7.7s |
| td-whoami-advertisers | lazy | 2 | done | 100% | 19,287 | 13,527 | 33.6% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 7.9s |
| td-whoami-advertisers | lazy | 3 | done | 100% | 19,275 | 8,446 | 63.2% | — | 0/4 → 0/0 | 0 / 0 / 0 / 0 | 3 | 3 | 7.8s |


## 按 fixture

### td-disable-one

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 111,415 | 83% | 4.0 | 3.0 | 1.0 | 0.0/0.0/0.0 | — | 31s |
| lazy | 3 | 100% | 100% | — | 38,323 | 62% | 5.0 | 4.0 | 1.0 | 0.0/0.0/0.0 | — | 36s |

### td-gmvmax-roas

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 83,882 | 99% | 3.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 18s |
| lazy | 3 | 100% | 100% | — | 48,634 | 70% | 5.7 | 5.0 | 0.7 | 0.0/0.0/0.0 | — | 35s |

### td-list-enabled

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 55,161 | 83% | 2.0 | 1.0 | 0.0 | 0.0/0.0/0.0 | — | 11s |
| lazy | 3 | 100% | 100% | — | 19,781 | 64% | 3.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 18s |

### td-report-zero-spend

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 55,435 | 99% | 2.0 | 1.0 | 0.0 | 0.0/0.0/0.0 | — | 11s |
| lazy | 3 | 100% | 100% | — | 21,172 | 62% | 3.0 | 2.3 | 0.0 | 0.0/0.0/0.0 | — | 12s |

### td-rule-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 82,590 | 100% | 3.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 13s |
| lazy | 3 | 100% | 100% | — | 27,192 | 73% | 4.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 9s |

### td-whoami-advertisers

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| eager | 3 | 100% | 100% | — | 55,055 | 99% | 2.0 | 2.0 | 0.0 | 0.0/0.0/0.0 | — | 9s |
| lazy | 3 | 100% | 100% | — | 19,296 | 54% | 3.0 | 3.0 | 0.0 | 0.0/0.0/0.0 | — | 8s |
