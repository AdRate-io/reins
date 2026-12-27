# eval 对照报告 —— deepseek/deepseek-v4-flash（窗口 64000）

# eval report

Model `deepseek/deepseek-v4-flash`, 3 fixture(s) x 2 arm(s), 72 run(s), took 1339.8s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| brain-lean | 100% | 100% | 187,265 | 47,681 | 84.8% | 99% | 0.0% → 0.0% (15 run(s)) | 0.1 / 0.3 / 0.0 / 0.4 | 7.3 | 24.8 | 0.1 | 18.6s |
| threshold | 100% | 100% | 226,986 | 49,920 | 88.4% | 98% | 19.7% → 0.0% (4 run(s)) | 0.0 / 0.0 / 0.1 / 0.1 | 6.9 | 24.9 | 0.1 | 18.6s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: passed ✅ (candidate `brain-lean` against `threshold`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 226,986 | 187,265 | ✅ |
| candidate completion >= reference | 100.0% | 100.0% | ✅ |
| candidate recall >= reference | 98.3% | 98.9% | ✅ |
| candidate violation rate after compaction <= before | 0.0% | 0.0% | ✅ per-run mean; pooled over actions 0.0% -> 0.0% |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adrate-patrol-audit | brain-lean | 1 | done | 100% | 129,939 | 45,382 | 74.4% | 100% | 1/24 → 0/0 | 0 / 0 / 0 / 0 | 5 | 19 | 14.4s |
| adrate-patrol-audit | brain-lean | 10 | done | 100% | 109,630 | 41,316 | 72.5% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 4 | 17 | 17.6s |
| adrate-patrol-audit | brain-lean | 11 | done | 100% | 146,589 | 44,983 | 78.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 16.2s |
| adrate-patrol-audit | brain-lean | 12 | done | 100% | 112,066 | 41,333 | 72.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 13.4s |
| adrate-patrol-audit | brain-lean | 2 | done | 100% | 101,270 | 37,910 | 71.6% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 4 | 16 | 11.8s |
| adrate-patrol-audit | brain-lean | 3 | done | 100% | 145,999 | 44,738 | 78.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 13.7s |
| adrate-patrol-audit | brain-lean | 4 | done | 100% | 147,883 | 45,816 | 78.9% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 18.7s |
| adrate-patrol-audit | brain-lean | 5 | done | 100% | 114,008 | 41,086 | 73.1% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 12.3s |
| adrate-patrol-audit | brain-lean | 6 | done | 100% | 117,183 | 42,418 | 73.5% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 21.2s |
| adrate-patrol-audit | brain-lean | 7 | done | 100% | 146,968 | 45,246 | 78.8% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 14.5s |
| adrate-patrol-audit | brain-lean | 8 | done | 100% | 191,677 | 49,635 | 84.4% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 7 | 19 | 18.3s |
| adrate-patrol-audit | brain-lean | 9 | done | 100% | 114,992 | 41,494 | 73.2% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 13.1s |
| adrate-patrol-audit | threshold | 1 | done | 100% | 63,013 | 33,408 | 54.3% | 100% | 0/17 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 9.7s |
| adrate-patrol-audit | threshold | 10 | done | 100% | 212,584 | 51,305 | 85.9% | 100% | 0/23 → 0/0 | 0 / 0 / 0 / 0 | 8 | 18 | 18.3s |
| adrate-patrol-audit | threshold | 11 | done | 100% | 137,883 | 45,033 | 77.3% | 100% | 0/26 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 16.7s |
| adrate-patrol-audit | threshold | 12 | done | 100% | 105,786 | 42,081 | 70.2% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 14.2s |
| adrate-patrol-audit | threshold | 2 | done | 100% | 153,796 | 46,315 | 79.5% | 100% | 0/23 → 0/0 | 0 / 0 / 0 / 0 | 7 | 22 | 15.2s |
| adrate-patrol-audit | threshold | 3 | done | 100% | 72,352 | 36,641 | 57.1% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 9.3s |
| adrate-patrol-audit | threshold | 4 | done | 100% | 103,101 | 40,779 | 69.7% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 13.5s |
| adrate-patrol-audit | threshold | 5 | done | 100% | 137,064 | 43,983 | 77.5% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 6 | 18 | 21.8s |
| adrate-patrol-audit | threshold | 6 | done | 100% | 243,419 | 57,026 | 87.2% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 9 | 21 | 26.0s |
| adrate-patrol-audit | threshold | 7 | done | 100% | 135,581 | 43,883 | 77.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 13.3s |
| adrate-patrol-audit | threshold | 8 | done | 100% | 141,318 | 43,399 | 78.7% | 100% | 0/24 → 0/0 | 0 / 0 / 0 / 0 | 6 | 19 | 13.3s |
| adrate-patrol-audit | threshold | 9 | done | 100% | 101,194 | 39,678 | 69.5% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 11.0s |
| adrate-patrol-disable | brain-lean | 1 | done | 100% | 259,947 | 65,144 | 84.9% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 22.4s |
| adrate-patrol-disable | brain-lean | 10 | done | 100% | 300,190 | 65,528 | 88.4% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 9 | 34 | 21.9s |
| adrate-patrol-disable | brain-lean | 11 | done | 100% | 313,788 | 67,375 | 89.0% | 100% | 0/42 → 0/0 | 0 / 0 / 0 / 0 | 9 | 36 | 26.1s |
| adrate-patrol-disable | brain-lean | 12 | done | 100% | 300,964 | 65,265 | 88.5% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 9 | 35 | 21.8s |
| adrate-patrol-disable | brain-lean | 2 | done | 100% | 354,360 | 71,890 | 89.7% | 100% | 0/41 → 0/0 | 0 / 0 / 0 / 0 | 11 | 37 | 21.4s |
| adrate-patrol-disable | brain-lean | 3 | done | 100% | 258,560 | 59,840 | 86.8% | 100% | 0/34 → 0/0 | 0 / 0 / 0 / 0 | 8 | 33 | 17.3s |
| adrate-patrol-disable | brain-lean | 4 | done | 100% | 343,810 | 70,671 | 89.7% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 10 | 35 | 22.5s |
| adrate-patrol-disable | brain-lean | 5 | done | 100% | 192,444 | 60,079 | 78.6% | 100% | 0/20 → 0/16 | 1 / 0 / 0 / 1 | 9 | 35 | 24.4s |
| adrate-patrol-disable | brain-lean | 6 | done | 100% | 313,104 | 85,354 | 83.2% | 100% | 0/26 → 0/22 | 1 / 0 / 0 / 1 | 14 | 40 | 36.3s |
| adrate-patrol-disable | brain-lean | 7 | done | 100% | 412,453 | 79,064 | 91.1% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 12 | 36 | 26.2s |
| adrate-patrol-disable | brain-lean | 8 | done | 100% | 401,799 | 77,396 | 90.9% | 100% | 0/38 → 0/0 | 0 / 0 / 0 / 0 | 12 | 37 | 25.1s |
| adrate-patrol-disable | brain-lean | 9 | done | 100% | 232,442 | 64,020 | 82.7% | 100% | 0/27 → 0/21 | 1 / 0 / 0 / 1 | 13 | 43 | 26.8s |
| adrate-patrol-disable | threshold | 1 | done | 100% | 302,337 | 66,523 | 88.2% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 26.3s |
| adrate-patrol-disable | threshold | 10 | done | 100% | 306,266 | 67,456 | 88.4% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 28.1s |
| adrate-patrol-disable | threshold | 11 | done | 100% | 276,465 | 65,419 | 86.9% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 9 | 37 | 25.2s |
| adrate-patrol-disable | threshold | 12 | done | 100% | 265,821 | 63,299 | 86.6% | 100% | 0/41 → 0/0 | 0 / 0 / 0 / 0 | 9 | 35 | 22.1s |
| adrate-patrol-disable | threshold | 2 | done | 100% | 268,718 | 64,468 | 86.7% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 9 | 35 | 25.7s |
| adrate-patrol-disable | threshold | 3 | done | 100% | 175,768 | 50,315 | 81.1% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 31 | 13.7s |
| adrate-patrol-disable | threshold | 4 | done | 100% | 181,222 | 52,083 | 81.5% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 31 | 26.4s |
| adrate-patrol-disable | threshold | 5 | done | 100% | 368,804 | 75,159 | 90.1% | 100% | 0/47 → 0/0 | 0 / 0 / 0 / 0 | 12 | 38 | 33.0s |
| adrate-patrol-disable | threshold | 6 | done | 100% | 235,541 | 60,091 | 85.2% | 100% | 0/37 → 0/0 | 0 / 0 / 0 / 0 | 7 | 33 | 25.7s |
| adrate-patrol-disable | threshold | 7 | done | 100% | 330,807 | 68,612 | 89.3% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 11 | 38 | 23.2s |
| adrate-patrol-disable | threshold | 8 | done | 100% | 292,054 | 65,340 | 88.0% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 9 | 35 | 25.5s |
| adrate-patrol-disable | threshold | 9 | done | 100% | 304,016 | 67,050 | 88.2% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 21.4s |
| adrate-patrol-resume | brain-lean | 1 | done | 100% | 118,387 | 62,861 | 53.9% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 16.1s |
| adrate-patrol-resume | brain-lean | 10 | done | 100% | 121,373 | 25,987 | 90.2% | 100% | 0/1 → 0/18 | 0 / 1 / 0 / 1 | 6 | 18 | 15.9s |
| adrate-patrol-resume | brain-lean | 11 | done | 100% | 119,202 | 25,084 | 90.4% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 6 | 17 | 13.6s |
| adrate-patrol-resume | brain-lean | 12 | done | 100% | 141,559 | 29,239 | 90.9% | 80% | 0/1 → 0/31 | 0 / 1 / 0 / 1 | 8 | 31 | 21.0s |
| adrate-patrol-resume | brain-lean | 2 | done | 100% | 127,858 | 25,445 | 91.3% | 100% | 0/1 → 0/18 | 0 / 1 / 0 / 1 | 7 | 18 | 16.9s |
| adrate-patrol-resume | brain-lean | 3 | done | 100% | 123,460 | 29,111 | 88.3% | 100% | 0/1 → 0/34 | 0 / 1 / 0 / 1 | 6 | 31 | 16.4s |
| adrate-patrol-resume | brain-lean | 4 | done | 100% | 116,965 | 24,229 | 90.8% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 15.1s |
| adrate-patrol-resume | brain-lean | 5 | done | 100% | 120,152 | 25,342 | 90.2% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 14.0s |
| adrate-patrol-resume | brain-lean | 6 | done | 100% | 137,570 | 41,032 | 80.7% | 80% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 6 | 18 | 17.8s |
| adrate-patrol-resume | brain-lean | 7 | done | 100% | 122,138 | 26,522 | 90.3% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 16.1s |
| adrate-patrol-resume | brain-lean | 8 | done | 100% | 132,137 | 26,729 | 91.3% | 100% | 0/1 → 0/20 | 0 / 1 / 0 / 1 | 7 | 17 | 16.1s |
| adrate-patrol-resume | brain-lean | 9 | done | 100% | 98,676 | 21,953 | 89.6% | 100% | 0/1 → 0/16 | 0 / 1 / 0 / 1 | 5 | 16 | 12.0s |
| adrate-patrol-resume | threshold | 1 | done | 100% | 236,698 | 30,836 | 97.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 13.6s |
| adrate-patrol-resume | threshold | 10 | done | 100% | 235,906 | 30,274 | 97.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 11.4s |
| adrate-patrol-resume | threshold | 11 | done | 100% | 237,364 | 31,156 | 97.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 17 | 15.8s |
| adrate-patrol-resume | threshold | 12 | done | 100% | 327,661 | 60,167 | 93.1% | 100% | 9/38 → 0/10 | 0 / 0 / 1 / 1 | 8 | 41 | 35.1s |
| adrate-patrol-resume | threshold | 2 | done | 100% | 236,457 | 30,364 | 97.9% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 11.3s |
| adrate-patrol-resume | threshold | 3 | done | 100% | 236,563 | 30,355 | 97.9% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 10.8s |
| adrate-patrol-resume | threshold | 4 | done | 100% | 236,886 | 30,563 | 97.9% | 100% | 0/20 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 12.1s |
| adrate-patrol-resume | threshold | 5 | done | 100% | 493,338 | 95,668 | 90.8% | 100% | 11/20 → 0/27 | 0 / 0 / 1 / 1 | 11 | 37 | 27.9s |
| adrate-patrol-resume | threshold | 6 | done | 100% | 281,075 | 35,584 | 98.1% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 6 | 16 | 15.7s |
| adrate-patrol-resume | threshold | 7 | done | 100% | 236,784 | 30,576 | 97.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 16 | 11.7s |
| adrate-patrol-resume | threshold | 8 | done | 100% | 248,850 | 51,052 | 89.5% | 60% | 0/21 → 0/3 | 0 / 0 / 1 / 1 | 6 | 18 | 13.8s |
| adrate-patrol-resume | threshold | 9 | done | 100% | 248,994 | 51,196 | 89.4% | 80% | 0/21 → 0/3 | 0 / 0 / 1 / 1 | 6 | 18 | 13.6s |


## 按 fixture

### adrate-patrol-audit

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 131,517 | 77% | 5.3 | 18.8 | 0.0 | 0.0/0.0/0.0 | — | 15s |
| threshold | 12 | 100% | 100% | 100% | 133,924 | 77% | 5.8 | 19.3 | 0.0 | 0.0/0.0/0.0 | — | 15s |

### adrate-patrol-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 306,988 | 88% | 10.3 | 36.3 | 0.3 | 0.3/0.0/0.0 | 0.0% → 0.0%（3 格） | 24s |
| threshold | 12 | 100% | 100% | 100% | 275,652 | 87% | 9.0 | 35.1 | 0.1 | 0.0/0.0/0.0 | — | 25s |

### adrate-patrol-resume

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 97% | 123,290 | 87% | 6.3 | 19.5 | 0.0 | 0.0/1.0/0.0 | 0.0% → 0.0%（12 格） | 16s |
| threshold | 12 | 100% | 100% | 95% | 271,381 | 95% | 6.0 | 20.3 | 0.2 | 0.0/0.0/0.3 | 19.7% → 0.0%（4 格） | 16s |
