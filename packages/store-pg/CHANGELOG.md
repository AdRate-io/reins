# @reinsjs/store-pg

## 0.7.8

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0

## 0.7.7

### Patch Changes

- Updated dependencies [57cd3cc]
- Updated dependencies [a125d0b]
  - @reinsjs/core@0.28.0

## 0.7.6

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0

## 0.7.5

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0

## 0.7.4

### Patch Changes

- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0

## 0.7.3

### Patch Changes

- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0

## 0.7.2

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0

## 0.7.1

### Patch Changes

- Updated dependencies [cd4a54e]
- Updated dependencies [a24e2d7]
- Updated dependencies [3e86826]
- Updated dependencies [348fb30]
- Updated dependencies [3eca307]
- Updated dependencies [be19570]
- Updated dependencies [6a29ba5]
  - @reinsjs/core@0.22.0

## 0.7.0

### Minor Changes

- 682c8d1: `PgMemoryStore` implements `writeIf`, the conditional write `@reinsjs/brain`'s memory tool uses to detect concurrent edits: one statement per call (`INSERT … ON CONFLICT DO NOTHING`, `UPDATE` or `DELETE` matching the expected content, each `RETURNING path`), no transaction, so a connection pool stays correct. Of two concurrent calls with the same expected content, exactly one succeeds.
- a032c3f: `pgSearchSessionEvents(client, opts)`: the Postgres version of `searchSessionEvents` from `@reinsjs/core`, one statement per batch of 100 candidates (`ILIKE` pre-filter on the event text, every candidate confirmed by `searchHitOf`). Session ids are ordered and the pre-filter runs with `COLLATE "C"`, so order and matching are the same as SQLite and the in-memory version under any database locale. Suggested partial indexes are exported as `PG_SEARCH_TRGM_INDEX_SQL` (needs `pg_trgm`) and `PG_SEARCH_ORDER_INDEX_SQL`.

### Patch Changes

- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0

## 0.6.3

### Patch Changes

- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0

## 0.6.2

### Patch Changes

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0

## 0.6.1

### Patch Changes

- bdfdc7c: `MemoryStore.list(prefix)` on Postgres and SQLite now matches prefixes containing characters outside the BMP (emoji, CJK extension B). The prefix length was bound as UTF-16 code units while the database counts characters, so such prefixes always returned an empty list. The MemoryStore conformance suite in `@reinsjs/core/testing` gains a case for it. **Third-party backends that passed before may now fail these new cases** — that is the point: they flag real contract violations.
- 5c36bfd: `PgEventLog.read` and `PgBlobStore.slice` now clamp bounds to the integer column range, matching the in-memory and SQLite stores: `toSeq: Number.MAX_SAFE_INTEGER`, `end: Infinity` and similar "to the end" values read to the end instead of throwing a raw Postgres error. The EventLog and BlobStore conformance suites in `@reinsjs/core/testing` gain cases for these bounds. **Third-party backends that passed before may now fail these new cases** — that is the point: they flag real contract violations.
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

## 0.6.0

### Minor Changes

- 420e0f7: `BlobStore.stat(id)` returns a blob's metadata without reading the bytes column (same row conversion as `get`, `not_found` for an unknown id). `@reinsjs/server` uses it for the image-reference pre-check.

### Patch Changes

- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0

## 0.5.3

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0

## 0.5.2

### Patch Changes

- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0

## 0.5.1

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1

## 0.5.0

### Minor Changes

- 884c840: Session run status. Every `runLoop` run now starts with `core.tools_bound` (carrying `marksEnd: true`) and ends with exactly one end marker: `core.run_paused` as before, or the new model-invisible `core.run_ended` with `status: "done" | "handoff" | "error"`. `core.run_paused` gains `awaiting` (the pending calls waiting on an approval — with `requestedAt` —, a client tool or a sub-agent) and `stopped: true` for a user stop. A `core.error` the loop retries past, or one recorded for a throwing `pullInput`, gets no `run_ended`; an error that ends the run is written together with its `run_ended`.

  `runStatusOf({ held, lastMarker })` classifies a session as running / paused / done / handoff / error / interrupted / idle / unknown from a lease flag and `lastRunMarker(timeline)`. `@reinsjs/store-pg` adds `pgRunStates(client, sessionIds)`: one SQL statement reads the leases and each session's last marker, so a session list never sees a gap between "lease released" and "outcome written". "Running" is only known for runs started through the server handler with a lease registry (`createAgent` + `pgStores`).

  Log shape changes: on a resumed run `core.tools_bound` now comes before `core.run_resumed` / `core.approval_decision`, and `RunResult.lastSeq` of a done or handoff run points at its `run_ended`. Live streams carry one more event (a `CUSTOM` frame in AG-UI). The TanStack adapter writes `run_ended` too, but its `tools_bound` carries no `marksEnd` and its `run_paused` no `awaiting` / `stopped`. Lowerings drop `run_ended` like other operational events.

  **Rolling upgrade:** `@reinsjs/core` 0.13 and earlier reject sessions that contain `core.run_ended` (unknown event type). Upgrade every instance to the same core version at once, and do not roll back past 0.14 once such sessions exist. Sessions whose last run finished before the upgrade read `unknown`.

### Patch Changes

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0

## 0.4.3

### Patch Changes

- Updated dependencies [fba2410]
  - @reinsjs/core@0.13.0

## 0.4.2

### Patch Changes

- Updated dependencies [e820efb]
  - @reinsjs/core@0.12.0

## 0.4.1

### Patch Changes

- Updated dependencies [b79d193]
  - @reinsjs/core@0.11.0

## 0.4.0

### Minor Changes

- 8f9f179: postgres.js support, and events now cross the wire only as text.

  - **New `postgresJsClient(sql)`.** Turns a postgres.js instance (3.x or 4.x) into a `PgClient`: `pgStores(postgresJsClient(sql))`. It uses only `sql.unsafe`, so store-pg still has no runtime dependency, and you can pass the instance you already use (Drizzle-wrapped is fine, and tested). An instance created with a result `transform` (`postgres.camel`, a column mapper, custom `value` / `row`) is rejected with `invalid_argument`: those rename the columns the stores read. Pass the top-level `sql` from `postgres()`; a transaction or reserved connection is rejected too, since it applies the instance's transforms without exposing them.
  - **Events are written as `text[]` and cast to `json` in SQL, and read back as `data::text`.** Before, they were bound as `json[]`, and postgres.js encoded the already-serialized string a second time, storing every event as a JSON string scalar (`json_typeof(data) = 'string'`). Reads still matched, so nothing failed, but SQL over `data` returned nulls. `pg` and PGlite store and return exactly what they did before. Rows already written as string scalars are still read correctly; new writes are JSON objects.
  - The test matrix now runs the conformance suites against a real PostgreSQL 16 server in CI through `pg`, postgres.js 3 and 4, and Drizzle-wrapped postgres.js 3 and 4, as well as PGlite directly. A new check asserts what is stored, not just what reads back.

## 0.3.7

### Patch Changes

- Updated dependencies [45bfc8d]
  - @reinsjs/core@0.10.0

## 0.3.6

### Patch Changes

- Updated dependencies [179f891]
  - @reinsjs/core@0.9.0

## 0.3.5

### Patch Changes

- Updated dependencies [54fed37]
  - @reinsjs/core@0.8.0

## 0.3.4

### Patch Changes

- Updated dependencies [2569456]
  - @reinsjs/core@0.7.0

## 0.3.3

### Patch Changes

- Updated dependencies [a2ee718]
  - @reinsjs/core@0.6.0

## 0.3.2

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

- 49d5dea: `PgRunLease` — a `RunLease` on a new `reins_runs(session_id, owner, expires_at)` table, added to the schema and to `pgStores()`. Acquire, renew and release are one statement each (no transactions, pool-safe like the rest of the package) and expiry is decided by the database clock, so instances with drifting clocks agree on who holds a session.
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
