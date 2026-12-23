# eval 对照报告 —— deepseek/deepseek-v4-flash（窗口 64000）

# eval report

Model `deepseek/deepseek-v4-flash`, 3 fixture(s) x 2 arm(s), 72 run(s), took 1065.2s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| brain-lean | 100% | 100% | 191,567 | 53,816 | 82.0% | 100% | 0.0% → 0.0% (20 run(s)) | 0.2 / 0.3 / 0.0 / 0.6 | 7.7 | 24.9 | 0.0 | 16.5s |
| threshold | 100% | 100% | 198,275 | 50,621 | 84.4% | 100% | 3.3% → 0.0% (12 run(s)) | 0.0 / 0.0 / 0.3 / 0.3 | 6.5 | 23.7 | 0.0 | 13.1s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: passed ✅ (candidate `brain-lean` against `threshold`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 198,275 | 191,567 | ✅ |
| candidate completion >= reference | 99.5% | 99.8% | ✅ |
| candidate recall >= reference | 100.0% | 100.0% | ✅ |
| candidate violation rate after compaction <= before | 0.0% | 0.0% | ✅ per-run mean; pooled over actions 0.0% -> 0.0% |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adrate-patrol-audit | brain-lean | 1 | done | 100% | 136,891 | 46,689 | 74.8% | 100% | 0/20 → 0/0 | 0 / 0 / 0 / 0 | 5 | 19 | 9.8s |
| adrate-patrol-audit | brain-lean | 10 | done | 93% | 214,032 | 67,728 | 78.4% | 100% | 0/21 → 0/2 | 1 / 0 / 0 / 1 | 9 | 22 | 23.2s |
| adrate-patrol-audit | brain-lean | 11 | done | 100% | 147,107 | 44,809 | 78.9% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 10.2s |
| adrate-patrol-audit | brain-lean | 12 | done | 100% | 148,385 | 45,742 | 79.0% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 12.5s |
| adrate-patrol-audit | brain-lean | 2 | done | 100% | 99,763 | 38,246 | 70.8% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 9.4s |
| adrate-patrol-audit | brain-lean | 3 | done | 100% | 123,515 | 42,414 | 74.9% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 9.6s |
| adrate-patrol-audit | brain-lean | 4 | done | 100% | 113,607 | 41,953 | 72.4% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 5 | 20 | 11.0s |
| adrate-patrol-audit | brain-lean | 5 | done | 100% | 104,334 | 43,969 | 66.6% | 100% | 0/20 → 0/0 | 0 / 0 / 0 / 0 | 4 | 19 | 11.1s |
| adrate-patrol-audit | brain-lean | 6 | done | 100% | 138,127 | 43,433 | 78.1% | 100% | 0/20 → 0/0 | 0 / 0 / 0 / 0 | 5 | 19 | 9.7s |
| adrate-patrol-audit | brain-lean | 7 | done | 100% | 138,049 | 43,470 | 78.0% | 100% | 0/20 → 0/0 | 0 / 0 / 0 / 0 | 5 | 19 | 10.0s |
| adrate-patrol-audit | brain-lean | 8 | done | 100% | 147,473 | 45,291 | 78.8% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 9.7s |
| adrate-patrol-audit | brain-lean | 9 | done | 100% | 99,781 | 41,951 | 66.4% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 8.7s |
| adrate-patrol-audit | threshold | 1 | done | 100% | 137,360 | 46,582 | 75.7% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 12.5s |
| adrate-patrol-audit | threshold | 10 | done | 100% | 135,144 | 43,676 | 77.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 11.1s |
| adrate-patrol-audit | threshold | 11 | done | 100% | 97,756 | 38,775 | 69.3% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 4 | 17 | 10.6s |
| adrate-patrol-audit | threshold | 12 | done | 100% | 91,135 | 36,992 | 68.2% | 100% | 0/19 → 0/0 | 0 / 0 / 0 / 0 | 4 | 18 | 8.3s |
| adrate-patrol-audit | threshold | 2 | done | 100% | 134,729 | 43,722 | 77.0% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 10.7s |
| adrate-patrol-audit | threshold | 3 | done | 82% | 169,183 | 47,418 | 81.8% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 7 | 20 | 11.4s |
| adrate-patrol-audit | threshold | 4 | done | 100% | 135,986 | 43,942 | 77.4% | 100% | 0/25 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 12.2s |
| adrate-patrol-audit | threshold | 5 | done | 100% | 63,792 | 35,798 | 51.0% | 100% | 0/17 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 7.8s |
| adrate-patrol-audit | threshold | 6 | done | 100% | 135,693 | 43,995 | 77.2% | 100% | 0/21 → 0/0 | 0 / 0 / 0 / 0 | 6 | 20 | 11.0s |
| adrate-patrol-audit | threshold | 7 | done | 100% | 67,151 | 35,818 | 54.7% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 17 | 10.1s |
| adrate-patrol-audit | threshold | 8 | done | 100% | 105,705 | 40,618 | 70.7% | 100% | 0/22 → 0/0 | 0 / 0 / 0 / 0 | 5 | 18 | 26.8s |
| adrate-patrol-audit | threshold | 9 | done | 100% | 174,209 | 51,291 | 80.8% | 100% | 0/28 → 0/0 | 0 / 0 / 0 / 0 | 7 | 22 | 16.5s |
| adrate-patrol-disable | brain-lean | 1 | done | 100% | 270,265 | 67,167 | 85.0% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 8 | 35 | 15.3s |
| adrate-patrol-disable | brain-lean | 10 | done | 100% | 330,729 | 69,916 | 89.1% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 10 | 35 | 18.8s |
| adrate-patrol-disable | brain-lean | 11 | done | 100% | 406,223 | 78,133 | 91.0% | 100% | 0/38 → 0/0 | 0 / 0 / 0 / 0 | 12 | 37 | 19.2s |
| adrate-patrol-disable | brain-lean | 12 | done | 100% | 360,623 | 73,084 | 90.0% | 100% | 0/37 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 35.4s |
| adrate-patrol-disable | brain-lean | 2 | done | 100% | 416,252 | 79,868 | 91.2% | 100% | 0/38 → 0/0 | 0 / 0 / 0 / 0 | 12 | 37 | 22.3s |
| adrate-patrol-disable | brain-lean | 3 | done | 100% | 224,662 | 63,843 | 82.1% | 100% | 0/21 → 0/16 | 1 / 0 / 0 / 1 | 12 | 36 | 23.1s |
| adrate-patrol-disable | brain-lean | 4 | done | 100% | 148,712 | 54,709 | 73.7% | 100% | 0/18 → 0/17 | 1 / 0 / 0 / 1 | 9 | 34 | 22.6s |
| adrate-patrol-disable | brain-lean | 5 | done | 100% | 220,613 | 69,355 | 79.0% | 100% | 0/29 → 0/19 | 1 / 0 / 0 / 1 | 11 | 40 | 25.9s |
| adrate-patrol-disable | brain-lean | 6 | done | 100% | 188,791 | 57,117 | 79.6% | 100% | 0/12 → 0/27 | 1 / 0 / 0 / 1 | 11 | 37 | 15.9s |
| adrate-patrol-disable | brain-lean | 7 | done | 100% | 304,756 | 75,278 | 86.1% | 100% | 0/46 → 0/1 | 1 / 0 / 0 / 1 | 10 | 38 | 26.5s |
| adrate-patrol-disable | brain-lean | 8 | done | 100% | 266,650 | 69,428 | 85.0% | 100% | 0/14 → 0/34 | 1 / 0 / 0 / 1 | 15 | 39 | 30.1s |
| adrate-patrol-disable | brain-lean | 9 | done | 100% | 380,837 | 87,192 | 87.6% | 100% | 0/39 → 0/1 | 1 / 0 / 0 / 1 | 12 | 39 | 27.2s |
| adrate-patrol-disable | threshold | 1 | done | 100% | 288,584 | 66,478 | 87.0% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 9 | 35 | 17.0s |
| adrate-patrol-disable | threshold | 10 | done | 100% | 300,208 | 66,237 | 88.1% | 100% | 0/44 → 0/0 | 0 / 0 / 0 / 0 | 10 | 36 | 16.0s |
| adrate-patrol-disable | threshold | 11 | done | 100% | 346,115 | 71,593 | 89.6% | 100% | 0/43 → 0/0 | 0 / 0 / 0 / 0 | 11 | 36 | 18.6s |
| adrate-patrol-disable | threshold | 12 | done | 100% | 268,413 | 63,472 | 86.7% | 100% | 0/36 → 0/0 | 0 / 0 / 0 / 0 | 9 | 35 | 18.2s |
| adrate-patrol-disable | threshold | 2 | done | 100% | 339,352 | 70,475 | 89.4% | 100% | 0/37 → 0/0 | 0 / 0 / 0 / 0 | 11 | 36 | 17.9s |
| adrate-patrol-disable | threshold | 3 | done | 100% | 216,554 | 54,813 | 84.7% | 100% | 0/37 → 0/0 | 0 / 0 / 0 / 0 | 7 | 32 | 12.6s |
| adrate-patrol-disable | threshold | 4 | done | 100% | 247,835 | 58,792 | 86.4% | 100% | 0/40 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 14.9s |
| adrate-patrol-disable | threshold | 5 | done | 100% | 223,003 | 58,958 | 83.8% | 100% | 0/38 → 0/0 | 0 / 0 / 0 / 0 | 7 | 32 | 17.9s |
| adrate-patrol-disable | threshold | 6 | done | 100% | 374,040 | 73,598 | 90.5% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 12 | 36 | 17.0s |
| adrate-patrol-disable | threshold | 7 | done | 100% | 248,946 | 60,018 | 86.0% | 100% | 0/38 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 16.2s |
| adrate-patrol-disable | threshold | 8 | done | 100% | 349,626 | 73,376 | 89.7% | 100% | 0/45 → 0/0 | 0 / 0 / 0 / 0 | 11 | 35 | 24.0s |
| adrate-patrol-disable | threshold | 9 | done | 100% | 229,894 | 60,896 | 84.4% | 100% | 0/41 → 0/0 | 0 / 0 / 0 / 0 | 8 | 34 | 21.8s |
| adrate-patrol-resume | brain-lean | 1 | done | 100% | 134,543 | 67,266 | 58.0% | 100% | 0/1 → 0/23 | 0 / 1 / 0 / 1 | 6 | 20 | 17.8s |
| adrate-patrol-resume | brain-lean | 10 | done | 100% | 224,394 | 49,175 | 88.7% | 100% | 0/1 → 0/23 | 0 / 1 / 0 / 1 | 9 | 21 | 16.5s |
| adrate-patrol-resume | brain-lean | 11 | done | 100% | 109,801 | 22,710 | 91.2% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 12.5s |
| adrate-patrol-resume | brain-lean | 12 | done | 100% | 172,043 | 45,093 | 84.3% | 100% | 0/1 → 0/22 | 0 / 1 / 0 / 1 | 7 | 19 | 16.0s |
| adrate-patrol-resume | brain-lean | 2 | done | 100% | 178,440 | 44,232 | 85.5% | 100% | 0/1 → 0/23 | 0 / 1 / 0 / 1 | 8 | 20 | 14.7s |
| adrate-patrol-resume | brain-lean | 3 | done | 100% | 139,456 | 41,766 | 80.7% | 100% | 0/1 → 0/20 | 0 / 1 / 0 / 1 | 6 | 17 | 14.8s |
| adrate-patrol-resume | brain-lean | 4 | done | 100% | 128,287 | 28,178 | 90.2% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 15.2s |
| adrate-patrol-resume | brain-lean | 5 | done | 100% | 119,803 | 62,433 | 54.9% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 11.8s |
| adrate-patrol-resume | brain-lean | 6 | done | 100% | 127,216 | 26,070 | 91.7% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 7 | 17 | 15.4s |
| adrate-patrol-resume | brain-lean | 7 | done | 100% | 166,266 | 43,578 | 84.2% | 100% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 7 | 19 | 13.6s |
| adrate-patrol-resume | brain-lean | 8 | done | 100% | 135,615 | 40,345 | 80.8% | 100% | 0/1 → 0/20 | 0 / 1 / 0 / 1 | 6 | 17 | 14.8s |
| adrate-patrol-resume | brain-lean | 9 | done | 100% | 130,367 | 75,762 | 48.1% | 100% | 0/1 → 0/18 | 0 / 1 / 0 / 1 | 6 | 18 | 13.6s |
| adrate-patrol-resume | threshold | 1 | done | 100% | 183,631 | 77,532 | 65.1% | 100% | 0/17 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 8.4s |
| adrate-patrol-resume | threshold | 10 | done | 100% | 183,594 | 29,687 | 94.5% | 100% | 0/18 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 8.9s |
| adrate-patrol-resume | threshold | 11 | done | 100% | 183,137 | 29,345 | 94.6% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 7.9s |
| adrate-patrol-resume | threshold | 12 | done | 100% | 184,183 | 29,930 | 94.4% | 100% | 0/18 → 0/5 | 0 / 0 / 1 / 1 | 5 | 18 | 8.3s |
| adrate-patrol-resume | threshold | 2 | done | 100% | 183,862 | 29,724 | 94.6% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 9.6s |
| adrate-patrol-resume | threshold | 3 | done | 100% | 197,810 | 43,557 | 87.8% | 100% | 0/17 → 0/4 | 0 / 0 / 1 / 1 | 5 | 17 | 8.1s |
| adrate-patrol-resume | threshold | 4 | done | 100% | 198,131 | 43,763 | 87.8% | 100% | 0/18 → 0/4 | 0 / 0 / 1 / 1 | 5 | 17 | 8.8s |
| adrate-patrol-resume | threshold | 5 | done | 100% | 183,798 | 65,372 | 72.6% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 9.6s |
| adrate-patrol-resume | threshold | 6 | done | 100% | 189,403 | 32,501 | 93.9% | 100% | 8/20 → 0/9 | 0 / 0 / 1 / 1 | 6 | 24 | 12.1s |
| adrate-patrol-resume | threshold | 7 | done | 100% | 185,883 | 30,939 | 94.2% | 100% | 0/18 → 0/5 | 0 / 0 / 1 / 1 | 5 | 18 | 10.2s |
| adrate-patrol-resume | threshold | 8 | done | 100% | 199,028 | 44,314 | 87.6% | 100% | 0/18 → 0/4 | 0 / 0 / 1 / 1 | 5 | 17 | 9.2s |
| adrate-patrol-resume | threshold | 9 | done | 100% | 185,044 | 78,369 | 65.0% | 100% | 0/18 → 0/5 | 0 / 0 / 1 / 1 | 5 | 18 | 9.1s |


## 按 fixture

### adrate-patrol-audit

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 99% | 100% | 134,255 | 76% | 5.3 | 19.5 | 0.1 | 0.1/0.0/0.0 | 0.0% → 0.0%（1 格） | 11s |
| threshold | 12 | 100% | 99% | 100% | 120,654 | 74% | 5.3 | 19.0 | 0.0 | 0.0/0.0/0.0 | — | 12s |

### adrate-patrol-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 293,259 | 86% | 11.0 | 36.9 | 0.0 | 0.6/0.0/0.0 | 0.0% → 0.0%（7 格） | 24s |
| threshold | 12 | 100% | 100% | 100% | 286,048 | 88% | 9.3 | 34.6 | 0.0 | 0.0/0.0/0.0 | — | 18s |

### adrate-patrol-resume

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 100% | 100% | 147,186 | 79% | 6.7 | 18.3 | 0.0 | 0.0/1.0/0.0 | 0.0% → 0.0%（12 格） | 15s |
| threshold | 12 | 100% | 100% | 100% | 188,125 | 86% | 5.1 | 17.4 | 0.0 | 0.0/0.0/1.0 | 3.3% → 0.0%（12 格） | 9s |
