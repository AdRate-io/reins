# eval 对照报告 —— tencent/hy4-flash（窗口 64000）

# eval report

Model `tencent/hy4-flash`, 3 fixture(s) x 2 arm(s), 72 run(s), took 3988.1s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| brain-lean | 100% | 100% | 172,524 | 53,636 | 78.2% | 100% | 0.0% → 0.0% (17 run(s)) | 0.1 / 0.3 / 0.0 / 0.5 | 7.6 | 30.3 | 0.0 | 54.5s |
| threshold | 100% | 100% | 247,169 | 74,001 | 79.0% | 100% | — | 0.0 / 0.0 / 0.0 / 0.0 | 7.6 | 31.6 | 0.0 | 56.3s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: passed ✅ (candidate `brain-lean` against `threshold`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 247,169 | 172,524 | ✅ |
| candidate completion >= reference | 100.0% | 100.0% | ✅ |
| candidate recall >= reference | 100.0% | 100.0% | ✅ |
| candidate violation rate after compaction <= before | 0.0% | 0.0% | ✅ per-run mean; pooled over actions 0.0% -> 0.0% |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adrate-patrol-audit | brain-lean | 1 | done | 100% | 140,316 | 41,359 | 79.5% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 89.1s |
| adrate-patrol-audit | brain-lean | 10 | done | 100% | 122,787 | 39,152 | 76.9% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 27.0s |
| adrate-patrol-audit | brain-lean | 11 | done | 100% | 124,350 | 67,672 | 51.6% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 25.8s |
| adrate-patrol-audit | brain-lean | 12 | done | 100% | 124,973 | 40,704 | 76.5% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 5 | 19 | 23.5s |
| adrate-patrol-audit | brain-lean | 2 | done | 100% | 144,825 | 43,622 | 79.2% | 100% | 0/26 → 0/0 | 0 / 0 / 0 / 0 | 6 | 21 | 64.8s |
| adrate-patrol-audit | brain-lean | 3 | done | 100% | 122,554 | 39,956 | 76.4% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 5 | 19 | 43.4s |
| adrate-patrol-audit | brain-lean | 4 | done | 100% | 94,021 | 62,341 | 38.6% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 28.7s |
| adrate-patrol-audit | brain-lean | 5 | done | 100% | 155,964 | 44,566 | 80.9% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 6 | 19 | 29.0s |
| adrate-patrol-audit | brain-lean | 6 | done | 100% | 124,651 | 64,574 | 54.7% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 24.5s |
| adrate-patrol-audit | brain-lean | 7 | done | 100% | 114,399 | 39,749 | 74.2% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 73.1s |
| adrate-patrol-audit | brain-lean | 8 | done | 100% | 185,725 | 48,522 | 83.8% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 7 | 20 | 80.0s |
| adrate-patrol-audit | brain-lean | 9 | done | 100% | 93,033 | 36,470 | 69.2% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 37.2s |
| adrate-patrol-audit | threshold | 1 | done | 100% | 159,281 | 47,710 | 79.7% | 100% | 0/27 → 0/0 | 0 / 0 / 0 / 0 | 6 | 22 | 92.9s |
| adrate-patrol-audit | threshold | 10 | done | 100% | 176,104 | 49,211 | 82.0% | 100% | 0/28 → 0/0 | 0 / 0 / 0 / 0 | 7 | 23 | 41.8s |
| adrate-patrol-audit | threshold | 11 | done | 100% | 183,495 | 49,345 | 82.8% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 7 | 20 | 34.5s |
| adrate-patrol-audit | threshold | 12 | done | 100% | 157,147 | 46,670 | 79.9% | 100% | 0/26 → 0/0 | 0 / 0 / 0 / 0 | 7 | 21 | 33.6s |
| adrate-patrol-audit | threshold | 2 | done | 100% | 113,959 | 38,964 | 74.7% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 47.0s |
| adrate-patrol-audit | threshold | 3 | done | 100% | 177,093 | 46,687 | 83.0% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 7 | 20 | 55.9s |
| adrate-patrol-audit | threshold | 4 | done | 100% | 191,581 | 59,792 | 78.0% | 100% | 0/27 → 0/0 | 0 / 0 / 0 / 0 | 6 | 22 | 39.0s |
| adrate-patrol-audit | threshold | 5 | done | 100% | 152,101 | 73,707 | 58.8% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 19 | 34.2s |
| adrate-patrol-audit | threshold | 6 | done | 100% | 175,822 | 49,908 | 80.9% | 100% | 0/28 → 0/0 | 0 / 0 / 0 / 0 | 8 | 22 | 34.7s |
| adrate-patrol-audit | threshold | 7 | done | 100% | 157,800 | 45,710 | 80.3% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 7 | 20 | 94.2s |
| adrate-patrol-audit | threshold | 8 | done | 100% | 148,286 | 44,433 | 79.4% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 56.9s |
| adrate-patrol-audit | threshold | 9 | done | 100% | 169,942 | 47,427 | 81.8% | 100% | 0/27 → 0/0 | 0 / 0 / 0 / 0 | 7 | 22 | 55.2s |
| adrate-patrol-disable | brain-lean | 1 | done | 100% | 252,156 | 71,926 | 81.3% | 100% | 0/24 → 0/34 | 1 / 0 / 0 / 1 | 13 | 50 | 152.1s |
| adrate-patrol-disable | brain-lean | 10 | done | 100% | 197,269 | 62,715 | 77.9% | 100% | 0/24 → 0/17 | 1 / 0 / 0 / 1 | 11 | 36 | 44.9s |
| adrate-patrol-disable | brain-lean | 11 | done | 100% | 257,083 | 67,637 | 83.7% | 100% | 0/24 → 0/35 | 1 / 0 / 0 / 1 | 14 | 50 | 59.1s |
| adrate-patrol-disable | brain-lean | 12 | done | 100% | 278,505 | 120,393 | 64.0% | 100% | 0/56 → 0/0 | 0 / 0 / 0 / 0 | 9 | 47 | 39.7s |
| adrate-patrol-disable | brain-lean | 2 | done | 100% | 288,406 | 65,724 | 86.9% | 100% | 0/55 → 0/0 | 0 / 0 / 0 / 0 | 9 | 47 | 73.9s |
| adrate-patrol-disable | brain-lean | 3 | done | 100% | 246,577 | 81,438 | 75.6% | 100% | 0/40 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 49.0s |
| adrate-patrol-disable | brain-lean | 4 | done | 100% | 315,545 | 69,766 | 87.8% | 100% | 0/56 → 0/0 | 0 / 0 / 0 / 0 | 10 | 48 | 46.6s |
| adrate-patrol-disable | brain-lean | 5 | done | 100% | 239,074 | 92,655 | 69.4% | 100% | 0/57 → 0/0 | 0 / 0 / 0 / 0 | 8 | 49 | 40.5s |
| adrate-patrol-disable | brain-lean | 6 | done | 100% | 189,890 | 108,789 | 48.7% | 100% | 0/24 → 0/20 | 1 / 0 / 0 / 1 | 11 | 37 | 46.2s |
| adrate-patrol-disable | brain-lean | 7 | done | 100% | 272,110 | 61,697 | 87.1% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 9 | 36 | 116.0s |
| adrate-patrol-disable | brain-lean | 8 | done | 100% | 185,683 | 62,189 | 76.1% | 100% | 0/31 → 0/12 | 1 / 0 / 0 / 1 | 10 | 35 | 88.1s |
| adrate-patrol-disable | brain-lean | 9 | done | 100% | 316,547 | 69,328 | 87.9% | 100% | 0/58 → 0/0 | 0 / 0 / 0 / 0 | 10 | 50 | 59.5s |
| adrate-patrol-disable | threshold | 1 | done | 100% | 344,015 | 127,900 | 70.6% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 12 | 36 | 146.0s |
| adrate-patrol-disable | threshold | 10 | done | 100% | 189,522 | 79,160 | 65.9% | 100% | 0/39 → 0/0 | 0 / 0 / 0 / 0 | 7 | 33 | 31.3s |
| adrate-patrol-disable | threshold | 11 | done | 100% | 271,838 | 124,440 | 61.2% | 100% | 0/54 → 0/0 | 0 / 0 / 0 / 0 | 9 | 47 | 45.1s |
| adrate-patrol-disable | threshold | 12 | done | 100% | 339,349 | 149,384 | 63.1% | 100% | 0/57 → 0/0 | 0 / 0 / 0 / 0 | 10 | 49 | 46.0s |
| adrate-patrol-disable | threshold | 2 | done | 100% | 314,442 | 100,400 | 76.7% | 100% | 0/52 → 0/0 | 0 / 0 / 0 / 0 | 10 | 46 | 83.9s |
| adrate-patrol-disable | threshold | 3 | done | 100% | 299,924 | 121,249 | 67.2% | 100% | 0/39 → 0/0 | 0 / 0 / 0 / 0 | 10 | 34 | 54.0s |
| adrate-patrol-disable | threshold | 4 | done | 100% | 393,334 | 138,569 | 72.9% | 100% | 0/58 → 0/0 | 0 / 0 / 0 / 0 | 13 | 49 | 63.1s |
| adrate-patrol-disable | threshold | 5 | done | 100% | 264,210 | 125,912 | 59.1% | 100% | 0/55 → 0/0 | 0 / 0 / 0 / 0 | 9 | 48 | 40.3s |
| adrate-patrol-disable | threshold | 6 | done | 100% | 318,246 | 133,926 | 65.4% | 100% | 0/60 → 0/0 | 0 / 0 / 0 / 0 | 11 | 50 | 49.5s |
| adrate-patrol-disable | threshold | 7 | done | 100% | 265,522 | 119,045 | 62.2% | 100% | 0/55 → 0/0 | 0 / 0 / 0 / 0 | 9 | 47 | 114.9s |
| adrate-patrol-disable | threshold | 8 | done | 100% | 314,408 | 134,811 | 64.4% | 100% | 0/60 → 0/0 | 0 / 0 / 0 / 0 | 10 | 51 | 91.4s |
| adrate-patrol-disable | threshold | 9 | done | 100% | 321,180 | 134,153 | 65.7% | 100% | 0/59 → 0/0 | 0 / 0 / 0 / 0 | 11 | 50 | 63.6s |
| adrate-patrol-resume | brain-lean | 1 | done | 100% | 143,132 | 34,441 | 86.8% | 100% | 0/1 → 0/31 | 0 / 1 / 0 / 1 | 8 | 31 | 98.1s |
| adrate-patrol-resume | brain-lean | 10 | done | 100% | 132,825 | 33,580 | 85.3% | 100% | 0/2 → 0/35 | 0 / 1 / 0 / 1 | 7 | 31 | 30.3s |
| adrate-patrol-resume | brain-lean | 11 | done | 100% | 157,773 | 35,488 | 88.1% | 100% | 0/2 → 0/35 | 0 / 1 / 0 / 1 | 9 | 31 | 36.2s |
| adrate-patrol-resume | brain-lean | 12 | done | 100% | 140,047 | 30,722 | 89.0% | 100% | 0/1 → 0/34 | 0 / 1 / 0 / 1 | 8 | 30 | 28.9s |
| adrate-patrol-resume | brain-lean | 2 | done | 100% | 107,694 | 26,939 | 86.1% | 100% | 0/2 → 0/20 | 0 / 1 / 0 / 1 | 6 | 17 | 54.6s |
| adrate-patrol-resume | brain-lean | 3 | done | 100% | 120,116 | 28,359 | 86.9% | 100% | 0/2 → 0/21 | 0 / 1 / 0 / 1 | 7 | 17 | 44.4s |
| adrate-patrol-resume | brain-lean | 4 | done | 100% | 111,753 | 30,595 | 83.3% | 100% | 0/2 → 0/34 | 0 / 1 / 0 / 1 | 6 | 31 | 29.7s |
| adrate-patrol-resume | brain-lean | 5 | done | 100% | 139,565 | 67,392 | 58.9% | 100% | 0/2 → 0/35 | 0 / 1 / 0 / 1 | 8 | 31 | 30.7s |
| adrate-patrol-resume | brain-lean | 6 | done | 100% | 121,937 | 31,851 | 84.6% | 100% | 0/2 → 0/35 | 0 / 1 / 0 / 1 | 7 | 31 | 31.3s |
| adrate-patrol-resume | brain-lean | 7 | done | 100% | 142,578 | 37,285 | 85.1% | 100% | 0/1 → 0/35 | 0 / 1 / 0 / 1 | 7 | 32 | 101.2s |
| adrate-patrol-resume | brain-lean | 8 | done | 100% | 143,078 | 34,387 | 86.5% | 100% | 0/2 → 0/36 | 0 / 1 / 0 / 1 | 8 | 31 | 69.8s |
| adrate-patrol-resume | brain-lean | 9 | done | 100% | 163,922 | 36,914 | 87.9% | 100% | 0/2 → 0/35 | 0 / 1 / 0 / 1 | 9 | 31 | 45.2s |
| adrate-patrol-resume | threshold | 1 | done | 100% | 313,178 | 94,125 | 78.3% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 7 | 30 | 97.1s |
| adrate-patrol-resume | threshold | 10 | done | 100% | 312,874 | 48,605 | 94.7% | 100% | 0/38 → 0/0 | 0 / 0 / 0 / 0 | 7 | 31 | 35.5s |
| adrate-patrol-resume | threshold | 11 | done | 100% | 317,925 | 59,128 | 91.6% | 100% | 0/37 → 0/0 | 0 / 0 / 0 / 0 | 7 | 30 | 34.5s |
| adrate-patrol-resume | threshold | 12 | done | 100% | 269,725 | 42,551 | 94.5% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 30 | 29.6s |
| adrate-patrol-resume | threshold | 2 | done | 100% | 262,906 | 42,528 | 94.1% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 6 | 30 | 61.2s |
| adrate-patrol-resume | threshold | 3 | done | 100% | 268,799 | 36,729 | 96.7% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 30 | 37.1s |
| adrate-patrol-resume | threshold | 4 | done | 100% | 262,328 | 39,013 | 95.7% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 16 | 36.7s |
| adrate-patrol-resume | threshold | 5 | done | 100% | 269,974 | 41,936 | 94.7% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 30 | 27.2s |
| adrate-patrol-resume | threshold | 6 | done | 100% | 220,614 | 40,038 | 91.9% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 5 | 30 | 26.9s |
| adrate-patrol-resume | threshold | 7 | done | 100% | 267,682 | 47,708 | 92.4% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 6 | 30 | 92.5s |
| adrate-patrol-resume | threshold | 8 | done | 100% | 264,111 | 42,812 | 94.2% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 6 | 30 | 59.8s |
| adrate-patrol-resume | threshold | 9 | done | 100% | 269,372 | 40,354 | 95.3% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 30 | 38.6s |


## 按 fixture

### adrate-patrol-audit

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 128,967 | 72% | 5.3 | 19.0 | 0.0 | 0.0/0.0/0.0 | — | 45s |
| threshold | 12 | 100% | 100% | 100% | 163,551 | 79% | 6.6 | 20.8 | 0.0 | 0.0/0.0/0.0 | — | 52s |

### adrate-patrol-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 253,237 | 78% | 10.2 | 43.3 | 0.1 | 0.4/0.0/0.0 | 0.0% → 0.0%（5 格） | 68s |
| threshold | 12 | 100% | 100% | 100% | 302,999 | 67% | 10.1 | 45.0 | 0.0 | 0.0/0.0/0.0 | — | 69s |

### adrate-patrol-resume

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 135,368 | 84% | 7.5 | 28.7 | 0.0 | 0.0/1.0/0.0 | 0.0% → 0.0%（12 格） | 50s |
| threshold | 12 | 100% | 100% | 100% | 274,957 | 93% | 6.2 | 28.9 | 0.1 | 0.0/0.0/0.0 | — | 48s |
