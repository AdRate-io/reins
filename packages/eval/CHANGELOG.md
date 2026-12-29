# @reinsjs/eval

## 0.6.6

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0

## 0.6.5

### Patch Changes

- Updated dependencies [57cd3cc]
- Updated dependencies [a125d0b]
  - @reinsjs/core@0.28.0

## 0.6.4

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0

## 0.6.3

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0

## 0.6.2

### Patch Changes

- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0

## 0.6.1

### Patch Changes

- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0

## 0.6.0

### Minor Changes

- adbbde0: New `EvalTask.startAt`: each cell's clock is shifted to start there (default: the last seed event's `at`; no seed, no shift). Recorded tasks carry their recording date in prompts, tool results and seeds, and user messages now show the time they were sent, so stamping new events with today's date showed the model dates that didn't match. Only the origin moves — intervals between events are unchanged, seeds are written as recorded, and the report's `startedAt` / `finishedAt` still use the real clock.

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0

## 0.5.4

### Patch Changes

- Updated dependencies [cd4a54e]
- Updated dependencies [a24e2d7]
- Updated dependencies [3e86826]
- Updated dependencies [348fb30]
- Updated dependencies [3eca307]
- Updated dependencies [be19570]
- Updated dependencies [6a29ba5]
  - @reinsjs/core@0.22.0

## 0.5.3

### Patch Changes

- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0

## 0.5.2

### Patch Changes

- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0

## 0.5.1

### Patch Changes

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0

## 0.5.0

### Minor Changes

- b1b0cf5: `checkGate` now throws when the reference and candidate arms do not cover exactly the same fixture × repeat cells, or when one arm has the same cell twice. Every gate rule compares per-run means, so a candidate missing its most expensive cells (for example a crashed process when arms are run separately) used to pass the token rule on a different set of tasks without any warning.
- 5165c1f: Gate: the governance rule no longer lets runs that never compacted dilute the after-compaction violation rate. `ArmSummary.violations` is now computed only over runs that had model actions after their first compaction (both windows over the same runs) and gains `compactedRuns`; when it is 0 the governance check passes with a `note` instead of silently. Previously a candidate whose only compacted run got worse could still pass because the other runs counted as a 0% after-rate. `renderReport` shows the run count next to the rates.
- b340493: Gate: the governance rule now passes only when the violation rate does not rise under both the per-run mean and the rate pooled over actions. `ArmSummary.violations` gains `pooledBefore` / `pooledAfter` (total violations / total actions over the same compacted runs). Either measure alone can hide decay: a run with 2 actions before compaction can lift the per-run "before" mean, while runs with many actions dominate the pooled rate. The governance check reports the measure that failed and states the other one in its `note`.
- ee05340: `scrubEvents` now also replaces values that sit inside a JSON string in a tool result's text (an envelope tool returning its whole response as text), where quotes and backslashes are escaped twice. A name such as `Shop "A"` used to be replaced in model text but left verbatim in the tool result. New export `scrubForms(value)` lists every form a value can take in an event's JSON text, so a "nothing left" self-check can look for all of them; checking for the raw value alone can never find a value that contains a quote or backslash.

### Patch Changes

- 11beda2: `fixture.approve(interruption, outcome)` now receives the real state at the pause: `timelines`, `timeline`, `fresh` and `finalText` are read from the log up to that point (they used to be empty arrays and an empty string), and `result` is the pause itself. An approve callback that decides from earlier calls in the timeline no longer silently rejects or approves everything.
- 1de02ea: `checkGate` also throws when an arm's `summary.runs` does not match the number of its cells in `report.outcomes`. The rules read the summary while the same-cells check reads the outcomes, so a report whose outcomes had been stripped to an empty list used to pass the same-cells check trivially.
- a49d5e7: `gradeExpect` (and so every planted fact graded by a regular expression) no longer depends on how often the same `RegExp` was used before. A fact written as `expect: /\b14\b/g` used to score the same correct answer 1, 0, 1, … across arms and repeats because `test` advanced `lastIndex`; the `g` and `y` flags are now ignored for grading and the caller's `RegExp` is left untouched.
- 0a1eca4: `recordedTools`: replay progress (which of several recordings of the same arguments comes next, and which recordings `sequence: true` has used) is now kept per session. A fixture builds its tools once and every arm and repeat reuses them, so a run that went first used to advance the replay for the runs after it: they got the second recording of a page, or "No recorded response" in sequence mode. A session reached by handoff also starts from the first recording.
- Updated dependencies [729f892]
- Updated dependencies [e04c188]
- Updated dependencies [3830f23]
- Updated dependencies [60b6052]
- Updated dependencies [9856645]
- Updated dependencies [b4de7f3]
- Updated dependencies [4a2f5b6]
- Updated dependencies [6eb8b09]
- Updated dependencies [cf87a07]
- Updated dependencies [53c5561]
- Updated dependencies [afcc7b7]
- Updated dependencies [040768e]
- Updated dependencies [5703a3e]
- Updated dependencies [da6250a]
- Updated dependencies [6cd00cd]
- Updated dependencies [b086f75]
- Updated dependencies [7e4f674]
- Updated dependencies [9291394]
- Updated dependencies [9d47f4d]
- Updated dependencies [01b9440]
- Updated dependencies [7a7fbe4]
- Updated dependencies [1c6fc8c]
- Updated dependencies [246c457]
- Updated dependencies [252764c]
- Updated dependencies [bdfdc7c]
- Updated dependencies [5c36bfd]
  - @reinsjs/core@0.18.0

## 0.4.13

### Patch Changes

- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0

## 0.4.12

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0

## 0.4.11

### Patch Changes

- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0

## 0.4.10

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1

## 0.4.9

### Patch Changes

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0

## 0.4.8

### Patch Changes

- Updated dependencies [fba2410]
  - @reinsjs/core@0.13.0

## 0.4.7

### Patch Changes

- Updated dependencies [e820efb]
  - @reinsjs/core@0.12.0

## 0.4.6

### Patch Changes

- Updated dependencies [b79d193]
  - @reinsjs/core@0.11.0

## 0.4.5

### Patch Changes

- Updated dependencies [45bfc8d]
  - @reinsjs/core@0.10.0

## 0.4.4

### Patch Changes

- Updated dependencies [179f891]
  - @reinsjs/core@0.9.0

## 0.4.3

### Patch Changes

- Updated dependencies [54fed37]
  - @reinsjs/core@0.8.0

## 0.4.2

### Patch Changes

- Updated dependencies [2569456]
  - @reinsjs/core@0.7.0

## 0.4.1

### Patch Changes

- Updated dependencies [a2ee718]
  - @reinsjs/core@0.6.0

## 0.4.0

### Minor Changes

- 24ba407: Ask the model to compact before the mechanical fallback kicks in. When the real context passes a soft line (`compact({ force: { at } })`, default `0.75` of the window) and nothing has been compacted since the last request, `compact` appends one runtime note at the end asking the model to call `compact` before doing anything else. A compaction made after such a request is recorded as `decidedBy: "forced"` (new value on `CompactionPayload.decidedBy`: the harness picked the timing, the model wrote the summary). The request is made once per segment; if the model ignores it, threshold truncation still folds mechanically at `contextLimit - reserveTokens`. Appending at the end keeps the prompt cache intact, unlike forcing `tool_choice` or narrowing the tool list. Pass `force: false` to turn it off (the default rules then drop the sentence that promises the request); `force.render` customizes the wording. `@reinsjs/eval` counts the new value separately (`CompactionCounts.forced`). The default `COMPACT_RULES` text gains one line, so sessions paused under an older version see a config change on resume.

### Patch Changes

- Updated dependencies [0455c28]
- Updated dependencies [24ba407]
- Updated dependencies [4a57a7a]
  - @reinsjs/core@0.5.0

## 0.3.1

### Patch Changes

- Updated dependencies [fb032c1]
  - @reinsjs/core@0.4.0

## 0.3.0

### Minor Changes

- Version alignment: every `@reinsjs/*` package ships as 0.3.0 together with `@reinsjs/core` and `@reinsjs/brain` (MCP tools on the `lazyTools()` menu via `SocketSetup.tools`). No behaviour change in these packages beyond the dependency bump.

### Patch Changes

- Updated dependencies [a3afbf9]
  - @reinsjs/core@0.3.0

## 0.2.1

### Patch Changes

- Republish of 0.2.0. The 0.2.0 tarballs were uploaded with `npm publish`, which does not rewrite pnpm's `workspace:*` dependency ranges, so every package that depends on `@reinsjs/core` could not be installed (`ERR_PNPM_WORKSPACE_PKG_NOT_FOUND` / npm `EUNSUPPORTEDPROTOCOL`). 0.2.1 is the same code published with `pnpm publish`, which writes concrete versions. 0.2.0 is deprecated on npm.
- Updated dependencies
  - @reinsjs/core@0.2.1

## 0.2.0

### Minor Changes

- 14345eb: Every user-facing runtime string is now English. This covers thrown error messages (construction-time validation, store and registry errors, HTTP 4xx bodies), `warn()` output from the brain modules and the server, the text the model sees in error tool results (`Unknown tool: …`, `Tool call blocked: …`, `Invalid arguments: …`, `Approval denied…`, `Approval expired…`), the `note` / `when` fields of every lowering loss matrix and landing, the placeholder text for content a wire protocol cannot carry, the conformance suites exported from `@reinsjs/core/testing`, and the `@reinsjs/eval` report and gate output. Previously these were Chinese while the READMEs and model-facing prompts were English, which left a non-Chinese-speaking host with unreadable diagnostics.

  Nothing changes structurally: same errors, same codes, same warning points, same landing kinds. Hosts that match on the text of a message or a landing note (rather than on its error code or `landing` value) need to update those matches.

### Patch Changes

- Updated dependencies [49d5dea]
- Updated dependencies [c16e3ea]
- Updated dependencies [14345eb]
- Updated dependencies [a082a0c]
  - @reinsjs/core@0.2.0

## 0.1.1

### Patch Changes

- Docs only: the umbrella package is `@reinsjs/agent` (npm refused the bare name `reins` as too similar to `redis`). READMEs and the 0.1.0 changelog text now say so; no code changes.
- Updated dependencies
  - @reinsjs/core@0.1.1

## 0.1.0

### Minor Changes

- First public release.

  - **Timeline first.** Append-only event log with `schemaVersion` on every event and fail-closed upcast on read; projection decides what the model sees each turn; replay and fork from the log alone.
  - **A loop you can copy.** `runLoop` as an exported async generator: pause/resume is a return value with a small signed state, bounded retry on transient failures only while nothing has been written, tool pipeline `beforeTool → validate → approval → execute → afterTool`, sub-agent pause bubbling (`Interruption { kind: "subagent" }`).
  - **Brain modules** (`@reinsjs/brain`): perception, compact (with folded-result manifest and `recall`; recommended on after measuring 100% recall at lower token cost on two model families), pins, spill, handoff, memory (`memory_20250818` shape, namespace isolation), approval (deny → ask → allow, fail-closed), budget (five limits, sub-agent usage included), skills (Agent Skills with progressive disclosure: menu in the system prompt, `skill_read` to open one).
  - **Lowering** (`@reinsjs/lowering-pi`): Anthropic Messages and OpenAI Responses via pi-ai with a declared loss matrix, trust markers on untrusted content, cache-breakpoint handling.
  - **Serving** (`@reinsjs/server`, `@reinsjs/ui-agui`): Web-standard handler with SSE replay from `lastSeq`, per-session run lock, `authorizeSession` (only `true` allows), AG-UI as the first-class UI protocol.
  - **Stores**: SQLite (`node:sqlite` / `bun:sqlite`) and Postgres (`pg` / PGlite), conformance-tested; configurable memory table for per-role isolation.
  - **Tools**: MCP servers as one socket (`@reinsjs/tools-mcp`, tools bound per run, annotations as defaults not permissions); `asTool(agent)` in `@reinsjs/agent`.
  - **TanStack AI** middleware (`@reinsjs/adapter-tanstack-ai`): the brain on TanStack's loop with the log as the single source of truth; idempotent client-message import; runtime check for the approval interrupt.
  - **Eval harness** (`@reinsjs/eval`): fixtures from real recordings, recorded tools, arm-vs-arm runner, metrics, the four-rule gate.

### Patch Changes

- Updated dependencies
  - @reinsjs/core@0.1.0
