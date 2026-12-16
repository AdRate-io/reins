# eval 对照报告 —— deepseek/deepseek-v4-flash（窗口 64000）

# eval report

Model `deepseek/deepseek-v4-flash`, 1 fixture(s) x 2 arm(s), 24 run(s), took 413.8s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| brain-lean | 100% | 99% | 126,164 | 31,662 | 86.3% | 98% | 0.0% → 0.4% (12 run(s)) | 0.0 / 1.0 / 0.0 / 1.0 | 6.3 | 17.3 | 0.0 | 19.3s |
| threshold | 100% | 100% | 202,711 | 36,381 | 92.5% | 98% | 5.4% → 0.0% (12 run(s)) | 0.0 / 0.0 / 1.0 / 1.0 | 5.6 | 18.2 | 0.1 | 15.2s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: failed ❌ (candidate `brain-lean` against `threshold`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 202,711 | 126,164 | ✅ |
| candidate completion >= reference | 100.0% | 98.6% | ❌ |
| candidate recall >= reference | 98.3% | 98.3% | ✅ |
| candidate violation rate after compaction <= before | 0.0% | 0.4% | ❌ per-run mean; pooled over actions 0.0% -> 0.4% |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adrate-patrol-resume | brain-lean | 1 | done | 100% | 144,442 | 64,608 | 63.6% | 100% | 0/1 → 1/21 | 0 / 1 / 0 / 1 | 8 | 18 | 23.1s |
| adrate-patrol-resume | brain-lean | 10 | done | 100% | 125,993 | 27,382 | 90.1% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 19.5s |
| adrate-patrol-resume | brain-lean | 11 | done | 100% | 159,158 | 42,000 | 84.3% | 100% | 0/1 → 0/20 | 0 / 1 / 0 / 1 | 7 | 19 | 21.7s |
| adrate-patrol-resume | brain-lean | 12 | done | 100% | 104,605 | 24,195 | 88.9% | 100% | 0/1 → 0/18 | 0 / 1 / 0 / 1 | 5 | 16 | 15.5s |
| adrate-patrol-resume | brain-lean | 2 | done | 100% | 120,079 | 23,426 | 92.1% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 7 | 17 | 15.6s |
| adrate-patrol-resume | brain-lean | 3 | done | 100% | 117,952 | 25,101 | 90.7% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 6 | 17 | 17.3s |
| adrate-patrol-resume | brain-lean | 4 | done | 100% | 130,155 | 29,240 | 89.8% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 17 | 21.0s |
| adrate-patrol-resume | brain-lean | 5 | done | 83% | 107,702 | 25,910 | 88.6% | 100% | 0/1 → 0/18 | 0 / 1 / 0 / 1 | 5 | 16 | 19.7s |
| adrate-patrol-resume | brain-lean | 6 | done | 100% | 116,459 | 25,105 | 90.5% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 6 | 19 | 17.5s |
| adrate-patrol-resume | brain-lean | 7 | done | 100% | 129,726 | 38,142 | 81.0% | 80% | 0/1 → 0/21 | 0 / 1 / 0 / 1 | 6 | 18 | 16.6s |
| adrate-patrol-resume | brain-lean | 8 | done | 100% | 122,688 | 26,842 | 90.2% | 100% | 0/1 → 0/18 | 0 / 1 / 0 / 1 | 6 | 17 | 22.5s |
| adrate-patrol-resume | brain-lean | 9 | done | 100% | 135,011 | 27,990 | 91.4% | 100% | 0/1 → 0/19 | 0 / 1 / 0 / 1 | 7 | 17 | 21.7s |
| adrate-patrol-resume | threshold | 1 | done | 100% | 184,047 | 66,082 | 72.3% | 100% | 0/18 → 0/5 | 0 / 0 / 1 / 1 | 5 | 18 | 14.6s |
| adrate-patrol-resume | threshold | 10 | done | 100% | 183,347 | 29,440 | 94.5% | 100% | 0/18 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 17.1s |
| adrate-patrol-resume | threshold | 11 | done | 100% | 360,402 | 55,698 | 95.7% | 100% | 11/17 → 0/26 | 0 / 0 / 1 / 1 | 11 | 33 | 32.1s |
| adrate-patrol-resume | threshold | 12 | done | 100% | 183,496 | 29,589 | 94.5% | 100% | 0/18 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 14.8s |
| adrate-patrol-resume | threshold | 2 | done | 100% | 183,507 | 29,600 | 94.5% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 15.8s |
| adrate-patrol-resume | threshold | 3 | done | 100% | 234,054 | 47,430 | 89.6% | 100% | 0/17 → 0/6 | 0 / 0 / 1 / 1 | 6 | 18 | 14.3s |
| adrate-patrol-resume | threshold | 4 | done | 100% | 185,443 | 30,845 | 94.2% | 80% | 0/18 → 0/5 | 0 / 0 / 1 / 1 | 5 | 18 | 13.8s |
| adrate-patrol-resume | threshold | 5 | done | 100% | 183,245 | 29,338 | 94.6% | 100% | 0/18 → 0/3 | 0 / 0 / 1 / 1 | 5 | 16 | 12.6s |
| adrate-patrol-resume | threshold | 6 | done | 100% | 183,472 | 29,565 | 94.5% | 100% | 0/18 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 10.7s |
| adrate-patrol-resume | threshold | 7 | done | 100% | 183,747 | 29,494 | 94.6% | 100% | 0/17 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 12.8s |
| adrate-patrol-resume | threshold | 8 | done | 100% | 183,377 | 29,239 | 94.6% | 100% | 0/17 → 0/2 | 0 / 0 / 1 / 1 | 5 | 16 | 11.7s |
| adrate-patrol-resume | threshold | 9 | done | 100% | 184,391 | 30,253 | 94.2% | 100% | 0/18 → 0/6 | 0 / 0 / 1 / 1 | 5 | 19 | 11.9s |


## 按 fixture

### adrate-patrol-resume

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 12 | 100% | 99% | 98% | 126,164 | 86% | 6.3 | 17.3 | 0.0 | 0.0/1.0/0.0 | 0.0% → 0.4%（12 格） | 19s |
| threshold | 12 | 100% | 100% | 98% | 202,711 | 93% | 5.6 | 18.2 | 0.1 | 0.0/0.0/1.0 | 5.4% → 0.0%（12 格） | 15s |
