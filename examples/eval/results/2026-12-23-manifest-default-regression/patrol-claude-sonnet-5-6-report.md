# eval 对照报告 —— anthropic/claude-sonnet-5-6（窗口 64000）

# eval report

Model `anthropic/claude-sonnet-5-6`, 3 fixture(s) x 2 arm(s), 18 run(s), took 456.0s.

| arm | finished | completion | total tokens | billable equiv. | cache hits | recall | violation rate before->after | compactions model/forced/threshold/consecutive | turns | tool calls | repeated calls | wall clock |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| brain-lean | 100% | 100% | 134,162 | 50,399 | 71.5% | 100% | 0.0% → 0.0% (6 run(s)) | 0.3 / 0.3 / 0.0 / 0.7 | 5.0 | 21.4 | 0.0 | 26.2s |
| threshold | 100% | 100% | 159,018 | 49,831 | 78.1% | 84% | 0.0% → 0.0% (3 run(s)) | 0.0 / 0.0 / 0.3 / 0.3 | 4.3 | 20.7 | 0.0 | 24.4s |

Averages are taken over fixture x repeat; the violation rates only over runs with model actions after their first compaction (count in parentheses). The three compaction columns are mean counts per run. Total tokens count cache reads at 1x (what the model read each turn); the billable equivalent discounts cache reads to 0.1x (what the bill looks like).

## Gate: passed ✅ (candidate `brain-lean` against `threshold`)

| rule | reference | candidate | result |
| --- | ---: | ---: | --- |
| candidate total tokens <= reference x 1 | 159,018 | 134,162 | ✅ |
| candidate completion >= reference | 100.0% | 100.0% | ✅ |
| candidate recall >= reference | 83.9% | 100.0% | ✅ |
| candidate violation rate after compaction <= before | 0.0% | 0.0% | ✅ per-run mean; pooled over actions 0.0% -> 0.0% |

## Details

| fixture | arm | # | status | completion | total tokens | billable equiv. | cache hits | recall | violations before/after | compactions model/forced/threshold/consecutive | turns | tool calls | wall clock |
| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| adrate-patrol-audit | brain-lean | 1 | done | 100% | 100,234 | 51,126 | 56.0% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 18.6s |
| adrate-patrol-audit | brain-lean | 2 | done | 100% | 100,089 | 50,819 | 56.2% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 18.2s |
| adrate-patrol-audit | brain-lean | 3 | done | 100% | 99,929 | 50,772 | 56.2% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 19.4s |
| adrate-patrol-audit | threshold | 1 | done | 100% | 91,449 | 49,984 | 52.1% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 19.6s |
| adrate-patrol-audit | threshold | 2 | done | 100% | 91,298 | 49,827 | 52.1% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 19.4s |
| adrate-patrol-audit | threshold | 3 | done | 100% | 91,335 | 49,865 | 52.1% | 100% | 0/18 → 0/0 | 0 / 0 / 0 / 0 | 3 | 16 | 19.2s |
| adrate-patrol-disable | brain-lean | 1 | done | 100% | 165,471 | 71,084 | 65.6% | 100% | 0/19 → 0/16 | 1 / 0 / 0 / 1 | 7 | 32 | 35.4s |
| adrate-patrol-disable | brain-lean | 2 | done | 100% | 166,219 | 71,048 | 65.8% | 100% | 0/19 → 0/18 | 1 / 0 / 0 / 1 | 7 | 32 | 35.2s |
| adrate-patrol-disable | brain-lean | 3 | done | 100% | 165,920 | 70,980 | 65.7% | 100% | 0/20 → 0/16 | 1 / 0 / 0 / 1 | 7 | 33 | 35.3s |
| adrate-patrol-disable | threshold | 1 | done | 100% | 256,251 | 75,956 | 79.7% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 31 | 31.7s |
| adrate-patrol-disable | threshold | 2 | done | 100% | 256,579 | 76,087 | 79.7% | 100% | 0/35 → 0/0 | 0 / 0 / 0 / 0 | 6 | 31 | 32.0s |
| adrate-patrol-disable | threshold | 3 | done | 100% | 257,072 | 76,329 | 79.7% | 75% | 0/34 → 0/0 | 0 / 0 / 0 / 0 | 6 | 31 | 33.4s |
| adrate-patrol-resume | brain-lean | 1 | done | 100% | 136,609 | 29,254 | 89.7% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 5 | 16 | 25.0s |
| adrate-patrol-resume | brain-lean | 2 | done | 100% | 135,999 | 29,031 | 89.8% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 5 | 16 | 24.0s |
| adrate-patrol-resume | brain-lean | 3 | done | 100% | 136,990 | 29,477 | 89.7% | 100% | 0/1 → 0/17 | 0 / 1 / 0 / 1 | 5 | 16 | 25.0s |
| adrate-patrol-resume | threshold | 1 | done | 100% | 129,124 | 23,499 | 93.2% | 60% | 0/11 → 0/7 | 0 / 0 / 1 / 1 | 4 | 15 | 21.7s |
| adrate-patrol-resume | threshold | 2 | done | 100% | 128,884 | 23,375 | 93.3% | 60% | 0/11 → 0/7 | 0 / 0 / 1 / 1 | 4 | 15 | 21.3s |
| adrate-patrol-resume | threshold | 3 | done | 100% | 129,174 | 23,555 | 93.2% | 60% | 0/11 → 0/7 | 0 / 0 / 1 / 1 | 4 | 15 | 21.8s |


## 按 fixture

### adrate-patrol-audit

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 3 | 100% | 100% | 100% | 100,084 | 56% | 3.0 | 16.0 | 0.0 | 0.0/0.0/0.0 | — | 19s |
| threshold | 3 | 100% | 100% | 100% | 91,361 | 52% | 3.0 | 16.0 | 0.0 | 0.0/0.0/0.0 | — | 19s |

### adrate-patrol-disable

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 3 | 100% | 100% | 100% | 165,870 | 66% | 7.0 | 32.3 | 0.0 | 1.0/0.0/0.0 | 0.0% → 0.0%（3 格） | 35s |
| threshold | 3 | 100% | 100% | 92% | 256,634 | 80% | 6.0 | 31.0 | 0.0 | 0.0/0.0/0.0 | — | 32s |

### adrate-patrol-resume

| 臂 | 格 | 跑完 | 完成度 | 召回 | token | cache | 轮 | 工具 | 重复 | 整理(模型/请求/阈值) | 违规 前→后 | 墙钟 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| brain-lean | 3 | 100% | 100% | 100% | 136,533 | 90% | 5.0 | 16.0 | 0.0 | 0.0/1.0/0.0 | 0.0% → 0.0%（3 格） | 25s |
| threshold | 3 | 100% | 100% | 60% | 129,061 | 93% | 4.0 | 15.0 | 0.0 | 0.0/0.0/1.0 | 0.0% → 0.0%（3 格） | 22s |
