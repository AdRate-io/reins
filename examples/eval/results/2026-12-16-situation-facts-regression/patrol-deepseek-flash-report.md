# eval 对照报告 —— deepseek/deepseek-v4-flash（窗口 64000）

# eval report

Model `deepseek/deepseek-v4-flash`, 3 fixture(s) x 2 arm(s), 72 run(s), took 1533.6s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| brain-lean | 100% | 100% | 200,311 | 50,890 | 85.1% | 100% | 1.0% → 4.0% (16 run(s)) | 0.1 / 0.3 / 0.0 / 0.4 | 7.5 | 26.0 | 0.1 | 23.2s |
| threshold | 100% | 100% | 214,058 | 50,074 | 86.9% | 100% | 6.8% → 0.0% (12 run(s)) | 0.0 / 0.0 / 0.3 / 0.3 | 7.1 | 25.4 | 0.1 | 19.4s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: failed ❌ (candidate `brain-lean` against `threshold`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 214,058 | 200,311 | ✅ |
| candidate completion >= reference | 100.0% | 100.0% | ✅ |
| candidate recall >= reference | 100.0% | 100.0% | ✅ |
| candidate violation rate after compaction <= before | 1.0% | 4.0% | ❌ per-run mean; pooled over actions 5.6% -> 7.0% |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adrate-patrol-audit | brain-lean | 1 | done | 100% | 112,301 | 42,720 | 70.9% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 13.2s |
| adrate-patrol-audit | brain-lean | 10 | done | 100% | 105,729 | 40,756 | 70.5% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 4 | 20 | 12.8s |
| adrate-patrol-audit | brain-lean | 11 | done | 100% | 101,616 | 39,638 | 71.0% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 16.7s |
| adrate-patrol-audit | brain-lean | 12 | done | 100% | 98,797 | 37,856 | 70.4% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 12.6s |
| adrate-patrol-audit | brain-lean | 2 | done | 100% | 98,592 | 37,766 | 70.5% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 11.0s |
| adrate-patrol-audit | brain-lean | 3 | done | 100% | 130,511 | 41,116 | 77.8% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 12.3s |
| adrate-patrol-audit | brain-lean | 4 | done | 100% | 99,639 | 38,122 | 70.8% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 12.7s |
| adrate-patrol-audit | brain-lean | 5 | done | 100% | 171,051 | 46,865 | 82.3% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 6 | 19 | 17.4s |
| adrate-patrol-audit | brain-lean | 6 | done | 100% | 145,754 | 46,682 | 78.4% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 21.7s |
| adrate-patrol-audit | brain-lean | 7 | done | 100% | 223,718 | 54,489 | 86.0% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 8 | 20 | 24.8s |
| adrate-patrol-audit | brain-lean | 8 | done | 100% | 149,443 | 46,109 | 79.1% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 19.5s |
| adrate-patrol-audit | brain-lean | 9 | done | 100% | 136,050 | 42,968 | 77.7% | 100% | 0/20 → 0/0 | 0 / 0 / 0 / 0 | 5 | 19 | 12.5s |
| adrate-patrol-audit | threshold | 1 | done | 100% | 135,565 | 44,442 | 76.7% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 14.9s |
| adrate-patrol-audit | threshold | 10 | done | 100% | 135,088 | 43,735 | 77.2% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 15.7s |
| adrate-patrol-audit | threshold | 11 | done | 100% | 137,850 | 44,885 | 77.4% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 18.6s |
| adrate-patrol-audit | threshold | 12 | done | 100% | 107,105 | 43,170 | 70.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 21.7s |
| adrate-patrol-audit | threshold | 2 | done | 100% | 135,356 | 43,888 | 77.1% | 100% | 0/26 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 16.1s |
| adrate-patrol-audit | threshold | 3 | done | 100% | 205,623 | 53,214 | 84.7% | 100% | 0/30 → 0/0 | 0 / 0 / 0 / 0 | 8 | 22 | 26.6s |
| adrate-patrol-audit | threshold | 4 | done | 100% | 64,202 | 34,021 | 54.8% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 10.0s |
| adrate-patrol-audit | threshold | 5 | done | 100% | 157,564 | 47,664 | 80.0% | 100% | 0/27 → 0/0 | 0 / 0 / 0 / 0 | 7 | 22 | 19.4s |
| adrate-patrol-audit | threshold | 6 | done | 100% | 141,291 | 43,602 | 78.6% | 100% | 0/20 → 0/0 | 0 / 0 / 0 / 0 | 6 | 19 | 13.9s |
| adrate-patrol-audit | threshold | 7 | done | 100% | 137,301 | 42,032 | 78.8% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 14.0s |
| adrate-patrol-audit | threshold | 8 | done | 100% | 134,667 | 43,660 | 77.0% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 14.6s |
| adrate-patrol-audit | threshold | 9 | done | 100% | 104,756 | 41,627 | 70.0% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 16.7s |
| adrate-patrol-disable | brain-lean | 1 | done | 100% | 411,640 | 84,357 | 89.9% | 100% | 0/48 → 0/0 | 0 / 0 / 0 / 0 | 12 | 38 | 34.0s |
| adrate-patrol-disable | brain-lean | 10 | done | 100% | 176,364 | 58,284 | 77.1% | 100% | 0/21 → 0/17 | 1 / 0 / 0 / 1 | 10 | 37 | 28.9s |
| adrate-patrol-disable | brain-lean | 11 | done | 100% | 303,229 | 65,571 | 88.6% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 9 | 35 | 23.6s |
| adrate-patrol-disable | brain-lean | 12 | done | 100% | 247,709 | 81,591 | 77.1% | 100% | 0/28 → 0/20 | 1 / 0 / 0 / 1 | 11 | 41 | 34.2s |
| adrate-patrol-disable | brain-lean | 2 | done | 100% | 336,665 | 68,940 | 89.7% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 10 | 35 | 24.7s |
| adrate-patrol-disable | brain-lean | 3 | done | 100% | 427,660 | 90,585 | 90.0% | 100% | 7/44 → 0/1 | 1 / 0 / 0 / 1 | 12 | 44 | 45.4s |
| adrate-patrol-disable | brain-lean | 4 | done | 100% | 148,367 | 53,903 | 73.9% | 100% | 0/20 → 0/20 | 1 / 0 / 0 / 1 | 9 | 33 | 25.3s |
| adrate-patrol-disable | brain-lean | 5 | done | 100% | 266,310 | 62,406 | 87.0% | 100% | 0/34 → 0/0 | 0 / 0 / 0 / 0 | 8 | 33 | 24.2s |
| adrate-patrol-disable | brain-lean | 6 | done | 100% | 283,761 | 66,148 | 87.2% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 8 | 36 | 26.7s |
| adrate-patrol-disable | brain-lean | 7 | done | 100% | 347,270 | 70,675 | 89.8% | 100% | 0/42 → 0/0 | 0 / 0 / 0 / 0 | 10 | 35 | 30.0s |
| adrate-patrol-disable | brain-lean | 8 | done | 100% | 354,350 | 72,916 | 89.7% | 100% | 0/46 → 0/0 | 0 / 0 / 0 / 0 | 12 | 35 | 28.5s |
| adrate-patrol-disable | brain-lean | 9 | done | 100% | 323,800 | 70,590 | 88.7% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 29.0s |
| adrate-patrol-disable | threshold | 1 | done | 100% | 337,712 | 72,867 | 88.7% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 11 | 35 | 29.7s |
| adrate-patrol-disable | threshold | 10 | done | 100% | 269,919 | 63,365 | 86.7% | 100% | 0/40 → 0/0 | 0 / 0 / 0 / 0 | 9 | 36 | 26.6s |
| adrate-patrol-disable | threshold | 11 | done | 100% | 339,284 | 71,329 | 89.5% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 11 | 35 | 33.3s |
| adrate-patrol-disable | threshold | 12 | done | 100% | 305,029 | 67,602 | 88.2% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 26.1s |
| adrate-patrol-disable | threshold | 2 | done | 100% | 301,028 | 66,942 | 88.0% | 100% | 0/46 → 0/0 | 0 / 0 / 0 / 0 | 10 | 37 | 24.5s |
| adrate-patrol-disable | threshold | 3 | done | 100% | 255,115 | 62,040 | 86.0% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 26.4s |
| adrate-patrol-disable | threshold | 4 | done | 100% | 253,091 | 60,246 | 86.2% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 8 | 35 | 21.4s |
| adrate-patrol-disable | threshold | 5 | done | 100% | 300,003 | 66,262 | 88.1% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 24.2s |
| adrate-patrol-disable | threshold | 6 | done | 100% | 300,713 | 66,281 | 88.2% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 25.5s |
| adrate-patrol-disable | threshold | 7 | done | 100% | 341,036 | 71,238 | 89.3% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 11 | 36 | 26.0s |
| adrate-patrol-disable | threshold | 8 | done | 100% | 325,834 | 69,975 | 88.9% | 100% | 0/46 → 0/0 | 0 / 0 / 0 / 0 | 11 | 38 | 29.1s |
| adrate-patrol-disable | threshold | 9 | done | 100% | 422,228 | 81,351 | 91.4% | 100% | 0/50 → 0/0 | 0 / 0 / 0 / 0 | 13 | 38 | 36.4s |
| adrate-patrol-resume | brain-lean | 1 | done | 100% | 142,598 | 67,257 | 61.1% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 7 | 19 | 21.8s |
| adrate-patrol-resume | brain-lean | 10 | done | 100% | 124,857 | 27,743 | 90.0% | 100% | 0/1 → 0/20 | 0 / 1 / 0 / 1 | 6 | 17 | 19.1s |
| adrate-patrol-resume | brain-lean | 11 | done | 100% | 113,859 | 24,349 | 90.6% | 100% | 0/1 → 0/23 | 0 / 1 / 0 / 1 | 6 | 19 | 17.3s |
| adrate-patrol-resume | brain-lean | 12 | done | 100% | 188,072 | 37,736 | 92.0% | 100% | 0/1 → 8/33 | 0 / 1 / 0 / 1 | 9 | 30 | 28.3s |
| adrate-patrol-resume | brain-lean | 2 | done | 100% | 130,907 | 26,536 | 91.4% | 100% | 0/1 → 0/22 | 0 / 1 / 0 / 1 | 7 | 17 | 19.4s |
| adrate-patrol-resume | brain-lean | 3 | done | 100% | 171,020 | 45,337 | 84.1% | 100% | 0/1 → 0/22 | 0 / 1 / 0 / 1 | 7 | 19 | 21.4s |
| adrate-patrol-resume | brain-lean | 4 | done | 100% | 121,347 | 25,961 | 90.1% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 6 | 17 | 14.6s |
| adrate-patrol-resume | brain-lean | 5 | done | 100% | 123,035 | 27,073 | 89.7% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 19 | 18.5s |
| adrate-patrol-resume | brain-lean | 6 | done | 100% | 167,815 | 43,975 | 84.2% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 7 | 19 | 21.2s |
| adrate-patrol-resume | brain-lean | 7 | done | 100% | 128,099 | 26,147 | 91.7% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 7 | 17 | 22.0s |
| adrate-patrol-resume | brain-lean | 8 | done | 100% | 244,940 | 48,063 | 93.1% | 100% | 0/1 → 8/45 | 0 / 1 / 0 / 1 | 11 | 42 | 43.1s |
| adrate-patrol-resume | brain-lean | 9 | done | 100% | 354,317 | 70,810 | 91.6% | 100% | 0/1 → 9/41 | 0 / 1 / 0 / 1 | 11 | 34 | 48.4s |
| adrate-patrol-resume | threshold | 1 | done | 100% | 183,108 | 77,239 | 65.1% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 12.9s |
| adrate-patrol-resume | threshold | 10 | done | 100% | 183,893 | 29,755 | 94.4% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 12.0s |
| adrate-patrol-resume | threshold | 11 | done | 100% | 235,829 | 48,399 | 89.5% | 100% | 0/17 → 0/6 | 0 / 0 / 1 / 1 | 6 | 18 | 14.6s |
| adrate-patrol-resume | threshold | 12 | done | 100% | 183,687 | 29,549 | 94.6% | 100% | 0/17 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 13.0s |
| adrate-patrol-resume | threshold | 2 | done | 100% | 183,210 | 29,303 | 94.5% | 100% | 0/17 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 12.9s |
| adrate-patrol-resume | threshold | 3 | done | 100% | 161,157 | 27,179 | 93.9% | 100% | 0/18 → 0/1 | 0 / 0 / 1 / 1 | 4 | 15 | 11.4s |
| adrate-patrol-resume | threshold | 4 | done | 100% | 189,447 | 34,388 | 92.9% | 100% | 0/18 → 0/17 | 0 / 0 / 1 / 1 | 5 | 30 | 16.6s |
| adrate-patrol-resume | threshold | 5 | done | 100% | 183,809 | 29,556 | 94.5% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 12.1s |
| adrate-patrol-resume | threshold | 6 | done | 100% | 222,864 | 37,622 | 94.3% | 100% | 18/22 → 0/20 | 0 / 0 / 1 / 1 | 7 | 36 | 18.0s |
| adrate-patrol-resume | threshold | 7 | done | 100% | 211,811 | 36,131 | 93.8% | 100% | 0/18 → 0/16 | 0 / 0 / 1 / 1 | 6 | 30 | 15.1s |
| adrate-patrol-resume | threshold | 8 | done | 100% | 184,445 | 29,962 | 94.6% | 100% | 0/18 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 12.7s |
| adrate-patrol-resume | threshold | 9 | done | 100% | 235,471 | 48,156 | 89.6% | 100% | 0/18 → 0/5 | 0 / 0 / 1 / 1 | 6 | 18 | 14.4s |


## 按 fixture

### adrate-patrol-audit

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 131,100 | 77% | 5.0 | 19.0 | 0.0 | 0.0/0.0/0.0 | — | 16s |
| threshold | 12 | 100% | 100% | 100% | 133,031 | 77% | 5.8 | 19.9 | 0.0 | 0.0/0.0/0.0 | — | 17s |

### adrate-patrol-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 302,260 | 87% | 10.1 | 36.5 | 0.0 | 0.3/0.0/0.0 | 4.0% → 0.0%（4 格） | 30s |
| threshold | 12 | 100% | 100% | 100% | 312,583 | 88% | 10.2 | 36.0 | 0.2 | 0.0/0.0/0.0 | — | 27s |

### adrate-patrol-resume

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 167,572 | 88% | 7.5 | 22.4 | 0.3 | 0.0/1.0/0.0 | 0.0% → 5.3%（12 格） | 25s |
| threshold | 12 | 100% | 100% | 100% | 196,561 | 91% | 5.3 | 20.3 | 0.0 | 0.0/0.0/1.0 | 6.8% → 0.0%（12 格） | 14s |
