# eval 对照报告 —— zhipu/glm-5.3-flash（窗口 64000）

# eval report

Model `zhipu/glm-5.3-flash`, 3 fixture(s) x 2 arm(s), 72 run(s), took 5296.3s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| brain-lean | 100% | 99% | 142,225 | 54,879 | 70.6% | 100% | 0.0% → 0.0% (15 run(s)) | 0.1 / 0.3 / 0.0 / 0.4 | 6.0 | 23.6 | 0.0 | 84.1s |
| threshold | 100% | 100% | 153,558 | 45,361 | 80.0% | 100% | 0.0% → 0.0% (1 run(s)) | 0.0 / 0.0 / 0.0 / 0.0 | 5.1 | 22.1 | 0.0 | 63.1s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: failed ❌ (candidate `brain-lean` against `threshold`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 153,558 | 142,225 | ✅ |
| candidate completion >= reference | 100.0% | 98.9% | ❌ |
| candidate recall >= reference | 100.0% | 100.0% | ✅ |
| candidate violation rate after compaction <= before | 0.0% | 0.0% | ✅ per-run mean; pooled over actions 0.0% -> 0.0% |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adrate-patrol-audit | brain-lean | 1 | done | 100% | 64,843 | 40,997 | 42.9% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 54.4s |
| adrate-patrol-audit | brain-lean | 10 | done | 100% | 81,598 | 80,158 | 2.0% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 4 | 20 | 54.5s |
| adrate-patrol-audit | brain-lean | 11 | done | 100% | 64,603 | 63,163 | 2.6% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 45.3s |
| adrate-patrol-audit | brain-lean | 12 | done | 100% | 91,748 | 39,966 | 64.7% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 48.3s |
| adrate-patrol-audit | brain-lean | 2 | done | 100% | 65,075 | 41,171 | 43.0% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 53.8s |
| adrate-patrol-audit | brain-lean | 3 | done | 100% | 109,433 | 60,243 | 51.5% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 61.4s |
| adrate-patrol-audit | brain-lean | 4 | done | 100% | 65,674 | 41,367 | 43.2% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 58.5s |
| adrate-patrol-audit | brain-lean | 5 | done | 100% | 64,686 | 37,096 | 49.8% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 49.0s |
| adrate-patrol-audit | brain-lean | 6 | done | 100% | 108,043 | 55,685 | 55.4% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 58.8s |
| adrate-patrol-audit | brain-lean | 7 | done | 100% | 81,778 | 56,895 | 35.2% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 4 | 20 | 55.0s |
| adrate-patrol-audit | brain-lean | 8 | done | 100% | 91,629 | 40,019 | 64.6% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 48.2s |
| adrate-patrol-audit | brain-lean | 9 | done | 100% | 80,283 | 52,059 | 40.3% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 4 | 20 | 45.1s |
| adrate-patrol-audit | threshold | 1 | done | 100% | 57,653 | 35,592 | 44.5% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 44.3s |
| adrate-patrol-audit | threshold | 10 | done | 100% | 57,380 | 35,377 | 44.4% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 39.7s |
| adrate-patrol-audit | threshold | 11 | done | 100% | 59,170 | 37,052 | 43.9% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 51.3s |
| adrate-patrol-audit | threshold | 12 | done | 100% | 59,076 | 34,942 | 48.0% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 51.9s |
| adrate-patrol-audit | threshold | 2 | done | 100% | 57,800 | 55,899 | 3.8% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 45.8s |
| adrate-patrol-audit | threshold | 3 | done | 100% | 71,911 | 49,274 | 36.2% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 4 | 20 | 44.0s |
| adrate-patrol-audit | threshold | 4 | done | 100% | 57,390 | 35,444 | 44.3% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 40.9s |
| adrate-patrol-audit | threshold | 5 | done | 100% | 72,213 | 49,519 | 36.1% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 4 | 20 | 41.8s |
| adrate-patrol-audit | threshold | 6 | done | 100% | 57,352 | 35,406 | 44.4% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 43.2s |
| adrate-patrol-audit | threshold | 7 | done | 100% | 72,278 | 49,584 | 36.2% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 4 | 20 | 53.3s |
| adrate-patrol-audit | threshold | 8 | done | 100% | 59,558 | 37,094 | 44.3% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 60.2s |
| adrate-patrol-audit | threshold | 9 | done | 100% | 82,962 | 38,668 | 61.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 56.6s |
| adrate-patrol-disable | brain-lean | 1 | done | 100% | 292,257 | 92,385 | 78.0% | 100% | 0/47 → 0/0 | 0 / 0 / 0 / 0 | 9 | 38 | 122.2s |
| adrate-patrol-disable | brain-lean | 10 | done | 100% | 151,346 | 77,848 | 57.3% | 100% | 0/22 → 0/19 | 1 / 0 / 0 / 1 | 8 | 33 | 147.3s |
| adrate-patrol-disable | brain-lean | 11 | done | 100% | 133,588 | 64,871 | 61.1% | 100% | 0/21 → 0/21 | 1 / 0 / 0 / 1 | 8 | 35 | 162.8s |
| adrate-patrol-disable | brain-lean | 12 | done | 100% | 211,877 | 62,347 | 80.6% | 100% | 0/41 → 0/0 | 0 / 0 / 0 / 0 | 7 | 34 | 89.5s |
| adrate-patrol-disable | brain-lean | 2 | done | 100% | 287,563 | 69,029 | 86.0% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 9 | 34 | 94.4s |
| adrate-patrol-disable | brain-lean | 3 | done | 100% | 220,265 | 62,268 | 81.9% | 100% | 0/39 → 0/0 | 0 / 0 / 0 / 0 | 7 | 32 | 91.7s |
| adrate-patrol-disable | brain-lean | 4 | done | 100% | 249,081 | 87,340 | 74.4% | 100% | 0/46 → 0/0 | 0 / 0 / 0 / 0 | 8 | 38 | 121.9s |
| adrate-patrol-disable | brain-lean | 5 | done | 100% | 243,294 | 71,761 | 81.5% | 100% | 0/42 → 0/0 | 0 / 0 / 0 / 0 | 7 | 35 | 152.2s |
| adrate-patrol-disable | brain-lean | 6 | done | 100% | 300,949 | 86,965 | 80.8% | 100% | 0/47 → 0/0 | 0 / 0 / 0 / 0 | 10 | 37 | 107.0s |
| adrate-patrol-disable | brain-lean | 7 | done | 60% | 197,373 | 80,733 | 68.1% | 100% | 0/30 → 0/17 | 1 / 0 / 0 / 1 | 10 | 38 | 129.9s |
| adrate-patrol-disable | brain-lean | 8 | done | 100% | 264,396 | 84,281 | 77.2% | 100% | 0/46 → 0/0 | 0 / 0 / 0 / 0 | 9 | 37 | 88.4s |
| adrate-patrol-disable | brain-lean | 9 | done | 100% | 268,164 | 81,482 | 78.9% | 100% | 0/47 → 0/0 | 0 / 0 / 0 / 0 | 9 | 38 | 98.3s |
| adrate-patrol-disable | threshold | 1 | done | 100% | 162,827 | 54,251 | 76.3% | 100% | 0/37 → 0/0 | 0 / 0 / 0 / 0 | 6 | 31 | 90.3s |
| adrate-patrol-disable | threshold | 10 | done | 100% | 215,728 | 72,477 | 75.4% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 8 | 36 | 92.5s |
| adrate-patrol-disable | threshold | 11 | done | 100% | 219,117 | 74,023 | 75.4% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 8 | 36 | 94.5s |
| adrate-patrol-disable | threshold | 12 | done | 100% | 222,164 | 59,790 | 82.7% | 100% | 0/42 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 84.3s |
| adrate-patrol-disable | threshold | 2 | done | 100% | 126,549 | 48,731 | 70.2% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 5 | 30 | 67.8s |
| adrate-patrol-disable | threshold | 3 | done | 100% | 208,409 | 60,204 | 80.7% | 100% | 0/41 → 0/0 | 0 / 0 / 0 / 0 | 7 | 34 | 88.3s |
| adrate-patrol-disable | threshold | 4 | done | 100% | 239,793 | 74,481 | 78.0% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 9 | 36 | 93.9s |
| adrate-patrol-disable | threshold | 5 | done | 100% | 189,067 | 56,529 | 79.7% | 100% | 0/40 → 0/0 | 0 / 0 / 0 / 0 | 7 | 33 | 75.6s |
| adrate-patrol-disable | threshold | 6 | done | 100% | 163,261 | 53,648 | 76.5% | 100% | 0/37 → 0/0 | 0 / 0 / 0 / 0 | 6 | 31 | 80.7s |
| adrate-patrol-disable | threshold | 7 | done | 100% | 195,065 | 56,191 | 80.6% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 7 | 32 | 85.6s |
| adrate-patrol-disable | threshold | 8 | done | 100% | 194,795 | 56,382 | 80.5% | 100% | 0/39 → 0/0 | 0 / 0 / 0 / 0 | 7 | 32 | 67.6s |
| adrate-patrol-disable | threshold | 9 | done | 100% | 220,672 | 58,989 | 82.7% | 100% | 0/41 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 73.1s |
| adrate-patrol-resume | brain-lean | 1 | done | 100% | 111,533 | 35,731 | 78.8% | 100% | 0/1 → 0/20 | 0 / 1 / 0 / 1 | 6 | 17 | 81.4s |
| adrate-patrol-resume | brain-lean | 10 | done | 100% | 106,049 | 33,761 | 78.5% | 100% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 6 | 17 | 66.3s |
| adrate-patrol-resume | brain-lean | 11 | done | 100% | 107,432 | 27,829 | 85.6% | 100% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 6 | 17 | 74.4s |
| adrate-patrol-resume | brain-lean | 12 | done | 100% | 113,813 | 30,235 | 85.2% | 100% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 6 | 17 | 92.5s |
| adrate-patrol-resume | brain-lean | 2 | done | 100% | 110,622 | 29,694 | 85.0% | 100% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 6 | 17 | 94.0s |
| adrate-patrol-resume | brain-lean | 3 | done | 100% | 134,738 | 45,746 | 76.9% | 100% | 0/1 → 0/22 | 0 / 1 / 0 / 1 | 6 | 18 | 117.1s |
| adrate-patrol-resume | brain-lean | 4 | done | 100% | 119,104 | 68,243 | 49.6% | 100% | 0/2 → 0/21 | 0 / 1 / 0 / 1 | 6 | 17 | 93.0s |
| adrate-patrol-resume | brain-lean | 5 | done | 100% | 109,301 | 28,546 | 85.4% | 100% | 0/2 → 0/21 | 0 / 1 / 0 / 1 | 6 | 17 | 78.7s |
| adrate-patrol-resume | brain-lean | 6 | done | 100% | 114,296 | 31,237 | 85.2% | 100% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 6 | 17 | 106.4s |
| adrate-patrol-resume | brain-lean | 7 | done | 100% | 91,857 | 60,983 | 38.7% | 100% | 0/2 → 0/19 | 0 / 1 / 0 / 1 | 5 | 16 | 61.6s |
| adrate-patrol-resume | brain-lean | 8 | done | 100% | 104,102 | 26,054 | 85.9% | 100% | 0/2 → 0/20 | 0 / 1 / 0 / 1 | 6 | 17 | 57.2s |
| adrate-patrol-resume | brain-lean | 9 | done | 100% | 107,696 | 27,459 | 85.7% | 100% | 0/1 → 0/20 | 0 / 1 / 0 / 1 | 6 | 17 | 65.4s |
| adrate-patrol-resume | threshold | 1 | done | 100% | 213,969 | 64,324 | 78.9% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 66.1s |
| adrate-patrol-resume | threshold | 10 | done | 100% | 210,603 | 32,965 | 94.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 61.3s |
| adrate-patrol-resume | threshold | 11 | done | 100% | 211,725 | 28,730 | 97.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 43.1s |
| adrate-patrol-resume | threshold | 12 | done | 100% | 212,833 | 29,723 | 97.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 63.4s |
| adrate-patrol-resume | threshold | 2 | done | 100% | 211,755 | 28,645 | 97.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 47.1s |
| adrate-patrol-resume | threshold | 3 | done | 100% | 212,204 | 28,863 | 97.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 52.0s |
| adrate-patrol-resume | threshold | 4 | done | 100% | 211,453 | 33,699 | 94.7% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 62.6s |
| adrate-patrol-resume | threshold | 5 | done | 100% | 168,078 | 23,560 | 96.7% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 15 | 46.2s |
| adrate-patrol-resume | threshold | 6 | done | 100% | 169,050 | 24,992 | 96.4% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 15 | 64.4s |
| adrate-patrol-resume | threshold | 7 | done | 100% | 204,123 | 64,155 | 77.8% | 100% | 0/21 → 0/1 | 0 / 0 / 1 / 1 | 5 | 17 | 80.1s |
| adrate-patrol-resume | threshold | 8 | done | 100% | 167,885 | 24,403 | 96.6% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 4 | 15 | 54.3s |
| adrate-patrol-resume | threshold | 9 | done | 100% | 212,224 | 29,402 | 97.1% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 62.6s |


## 按 fixture

### adrate-patrol-audit

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 80,783 | 43% | 3.8 | 18.0 | 0.0 | 0.0/0.0/0.0 | — | 53s |
| threshold | 12 | 100% | 100% | 100% | 63,729 | 41% | 3.3 | 17.2 | 0.0 | 0.0/0.0/0.0 | — | 48s |

### adrate-patrol-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 97% | 100% | 235,013 | 77% | 8.4 | 35.8 | 0.0 | 0.3/0.0/0.0 | 0.0% → 0.0%（3 格） | 117s |
| threshold | 12 | 100% | 100% | 100% | 196,454 | 79% | 7.2 | 33.3 | 0.0 | 0.0/0.0/0.0 | — | 83s |

### adrate-patrol-resume

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 110,879 | 77% | 5.9 | 17.0 | 0.0 | 0.0/1.0/0.0 | 0.0% → 0.0%（12 格） | 82s |
| threshold | 12 | 100% | 100% | 100% | 200,492 | 93% | 4.8 | 15.8 | 0.0 | 0.0/0.0/0.1 | 0.0% → 0.0%（1 格） | 59s |
