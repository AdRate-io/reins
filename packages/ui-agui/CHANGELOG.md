# @reinsjs/ui-agui

## 0.11.7

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0
  - @reinsjs/server@0.14.7

## 0.11.6

### Patch Changes

- Updated dependencies [57cd3cc]
- Updated dependencies [a125d0b]
  - @reinsjs/core@0.28.0
  - @reinsjs/server@0.14.6

## 0.11.5

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0
  - @reinsjs/server@0.14.5

## 0.11.4

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0
  - @reinsjs/server@0.14.4

## 0.11.3

### Patch Changes

- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0
  - @reinsjs/server@0.14.3

## 0.11.2

### Patch Changes

- 2c8acdc: Know the new `core.media_omitted` event. The TanStack AI adapter shows the model the same placeholders `runLoop` does (it does not retry a rejected request itself); AG-UI maps the event to `CUSTOM`; the pi lowering does not send it.
- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0
  - @reinsjs/server@0.14.2

## 0.11.1

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0
  - @reinsjs/server@0.14.1

## 0.11.0

### Minor Changes

- 3e86826: **Breaking:** interrupts no longer have `reason: "subagent"` (sub-agent pause bubbling was removed with `asTool`).

### Patch Changes

- Updated dependencies [3eca307]
- Updated dependencies [d82399a]
- Updated dependencies [cd4a54e]
- Updated dependencies [a24e2d7]
- Updated dependencies [3e86826]
- Updated dependencies [3e86826]
- Updated dependencies [348fb30]
- Updated dependencies [348fb30]
- Updated dependencies [3eca307]
- Updated dependencies [be19570]
- Updated dependencies [6a29ba5]
  - @reinsjs/server@0.14.0
  - @reinsjs/core@0.22.0

## 0.10.0

### Minor Changes

- d73a8f5: A `subagent` interrupt now carries `metadata.awaitsAnswer`: `true` when the nested agent (at any depth) is waiting for an approval or a client tool and needs a decision sent back with `sessionId: childSessionId`; `false` when it was aborted, ran out of budget or was paused by a socket, so there is nothing to answer — a new message resumes it (an HTTP POST, or `submit` with `wake: "always"`; the default `"auto"` only records). It uses the same rule as `run_paused.awaiting` (`awaitsExternalAnswer` from `@reinsjs/core`).

### Patch Changes

- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0
  - @reinsjs/server@0.13.1

## 0.9.0

### Minor Changes

- edb1675: agent: `asTool` records the task it writes into a child session as the parent model's words — `actor: "model"` (trust `model`) with `provenance: { source: SUBAGENT_TASK_SOURCE, ref: parentSessionId }` — instead of a user message from the user. `SUBAGENT_TASK_SOURCE` (`"subagent.task"`) is exported. What the child model sees is unchanged (lowerings only look at `trust: "untrusted"`); existing child sessions are not rewritten.

  ui-agui: a user message not written by the user carries `metadata.reins.actor` (`"model"`, `"host"`, …) on its `TEXT_MESSAGE_START` and `TEXT_MESSAGE_END` frames. Messages from the user, including everything that arrives over HTTP, carry no `actor` and their frames are unchanged. If your client posts back the latest user message as `input`, skip messages that carry `actor`.

### Patch Changes

- bb17775: server: `handler.submit({ sessionId, drafts, wake?, principal?, request?, waitUntil? })` — in-process delivery for hosts behind the handler. Your drafts (`core.user_message`, `core.system_note`, `ext.*`) keep the shell fields you give them, take the same run slot, lease and `onEvent` as HTTP runs, and reach a run already going before its next model call. Each draft needs `provenance: { source, ref }`; that identity is checked against the target session's timeline while the session is held, so resubmitting is safe. Outcomes: `queued` (with `written`), `started` (with `written` and `done`), `recorded`, `busy` (`other_instance` / `unavailable`). `wake` (`"auto"` default, `"always"`, `"never"`) decides whether a run starts; a session waiting for approval, a client tool or a sub-agent is never woken, and a stop always wins. Drafts left in the mailbox when a run ends start a follow-up run in the same slot or are written without a run — they are not dropped (HTTP mid-run messages still are). New exports: `SubmitInput`, `SubmitOutcome`, `WakePolicy`, `SlotOrigin`, `AgentHandlerWithSubmit`, `IN_PROCESS_REQUEST_URL`. See "In-process delivery" in the server README.

  agent: `Agent.submit` forwards to the handler's `submit`.

  core: `checkPulledDrafts(value, registry, label?)` is exported; `PullInputContext` has `timeline` (the session as read for this turn, before the pull); new `lastModelOutputSeq` and `needsTurn`; `draftShellProblem` is exported, and `input` / `pullInput` drafts now have their shell fields checked (`trust`, `parentId`, `provenance`, `replay`) with the same rules the log applies on read — a bad value used to be written and then make every later read of the session fail.

  Compatibility:

  - Compile time: `Agent.submit` and `EventObserverInput.origin` are required — a hand-built `Agent` object (including one passed to `asTool`) or a hand-written `EventObserverInput` literal no longer compiles. `PullInputContext` gained `timeline`: literals you build yourself (for example in tests calling your own `pullInput`) need it, and tests asserting the callback argument with deep equality must change. `RunSignal` has a new `{ kind: "end" }` and `ActiveRun.drive` accepts a generator that returns `undefined`: add a branch if you switch over `RunSignal.kind`.
  - Server behaviour: a replay `end` frame now carries the resume `state` when the last run marker is a paused run, even if messages written outside a run follow it. Every POST run (and the stop clean-up) now has a `pullInput` installed; the only visible difference is that an abort landing exactly in the pull gap pauses at the start of the turn, writing slightly less. Once a `submit` has touched a session, a live stream may end with an `end` frame (AG-UI: `RUN_FINISHED` with `replayed`), the starter's stream ends with the last run's result, and that `result` frame's `lastSeq` can be lower than the last event on the stream. `onDisconnect: "abort"` only aborts while the client's own run is going. Stop: an idle session that started a run and never finished (interrupted, no pending calls) now answers `stopping` and records `run_paused(stopped)` (it used to answer `idle`); a stop that runs into a session just taken by `submit` stops it; a stop that runs into another instance's lease or an HTTP run keeps the old answer (`idle` without pending calls, `409` with them). One held session may run several times, reusing Sockets and tools built per request — reset per-run state when a run starts. A throwing `waitUntil` is now only reported through `warn`; `onEvent` failures are reported once per held session; a run that throws is also reported through `warn`.
  - Core: drafts with a malformed shell field are now rejected (`RangeError` at start, `error(input)` mid-run).

  ui-agui: documentation and comments only — a live stream can also end with `RUN_FINISHED` (`replayed`), and the replay `state` follows the last run marker.

- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [9ad7cd6]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0
  - @reinsjs/server@0.13.0

## 0.8.2

### Patch Changes

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0
  - @reinsjs/server@0.12.0

## 0.8.1

### Patch Changes

- 067238b: A tool call's `parentMessageId` now only points at assistant text from the same model response. Before, it was reset only by a user message, so when a later turn of the same run (or a run resumed after approval) emitted a tool call without text, the call was attached to the previous turn's message: clients that build `messages` from the stream (CopilotKit, `@ag-ui/client`) merged it into the earlier bubble, ahead of that turn's tool results. Any event that is not model output (tool result, user message, pause or resume marker) now ends the response.
- b4f5322: `TOOL_CALL_ARGS` now carries a tool call's arguments as the model wrote them when the timeline stores them as a string (arguments that did not parse, kept as the raw wire text). Before, the string was JSON-encoded once more, so the client saw a quoted string literal such as `"{\"a\":1"` instead of `{"a":1`. Object arguments are unchanged.
- Updated dependencies [fddefac]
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
- Updated dependencies [62435d5]
- Updated dependencies [246c457]
- Updated dependencies [5a88d1b]
- Updated dependencies [fde8da4]
- Updated dependencies [252764c]
- Updated dependencies [8a1c005]
- Updated dependencies [14b316f]
- Updated dependencies [0639b3a]
- Updated dependencies [7ac3586]
- Updated dependencies [3d15ec1]
- Updated dependencies [bdfdc7c]
- Updated dependencies [5c36bfd]
  - @reinsjs/server@0.11.0
  - @reinsjs/core@0.18.0

## 0.8.0

### Minor Changes

- eb89c5d: User messages and tool results that contain images, video or audio now carry `metadata.reins.parts`: the content in its original order without bytes, with `blobId` for an image stored by reference, so a front end can show the pictures a user sent. `displayPartsOf(content)` is exported for custom encoders. A user message's `TEXT_MESSAGE_END` now carries the same full `metadata.reins` as its `TEXT_MESSAGE_START` (`provenance`, `dropped`, `parts`); AG-UI clients merge message metadata with the last write winning, so these fields used to be lost when the message was assembled. Text-only messages without `provenance` are unchanged.

## 0.7.2

### Patch Changes

- Updated dependencies [420e0f7]
- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0
  - @reinsjs/server@0.10.0

## 0.7.1

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0
  - @reinsjs/server@0.9.0

## 0.7.0

### Minor Changes

- f8a3550: A `budget` / `host` interrupt now carries the socket’s pause code in `metadata.code` when there is one. Interrupts without a code are unchanged.

### Patch Changes

- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0
  - @reinsjs/server@0.8.2

## 0.6.1

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1
  - @reinsjs/server@0.8.1

## 0.6.0

### Minor Changes

- 884c840: Session run status. Every `runLoop` run now starts with `core.tools_bound` (carrying `marksEnd: true`) and ends with exactly one end marker: `core.run_paused` as before, or the new model-invisible `core.run_ended` with `status: "done" | "handoff" | "error"`. `core.run_paused` gains `awaiting` (the pending calls waiting on an approval — with `requestedAt` —, a client tool or a sub-agent) and `stopped: true` for a user stop. A `core.error` the loop retries past, or one recorded for a throwing `pullInput`, gets no `run_ended`; an error that ends the run is written together with its `run_ended`.

  `runStatusOf({ held, lastMarker })` classifies a session as running / paused / done / handoff / error / interrupted / idle / unknown from a lease flag and `lastRunMarker(timeline)`. `@reinsjs/store-pg` adds `pgRunStates(client, sessionIds)`: one SQL statement reads the leases and each session's last marker, so a session list never sees a gap between "lease released" and "outcome written". "Running" is only known for runs started through the server handler with a lease registry (`createAgent` + `pgStores`).

  Log shape changes: on a resumed run `core.tools_bound` now comes before `core.run_resumed` / `core.approval_decision`, and `RunResult.lastSeq` of a done or handoff run points at its `run_ended`. Live streams carry one more event (a `CUSTOM` frame in AG-UI). The TanStack adapter writes `run_ended` too, but its `tools_bound` carries no `marksEnd` and its `run_paused` no `awaiting` / `stopped`. Lowerings drop `run_ended` like other operational events.

  **Rolling upgrade:** `@reinsjs/core` 0.13 and earlier reject sessions that contain `core.run_ended` (unknown event type). Upgrade every instance to the same core version at once, and do not roll back past 0.14 once such sessions exist. Sessions whose last run finished before the upgrade read `unknown`.

### Patch Changes

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0
  - @reinsjs/server@0.8.0

## 0.5.2

### Patch Changes

- Updated dependencies [fba2410]
  - @reinsjs/core@0.13.0
  - @reinsjs/server@0.7.2

## 0.5.1

### Patch Changes

- cb77214: Fix: when a single model response streamed both thinking and text, the live AG-UI stream sent each of them twice — once from the deltas (ended without `metadata.reins`) and again in full when the timeline events were committed. Every lowering hands over its drafts only after the whole response has streamed, so the encoder now keeps every streamed block open until a committed `core.model_thinking` / `core.model_text` whose text matches the streamed text claims it, and ends it with `metadata.reins`. Each streamed segment now has exactly one `_START` / `_CONTENT…` / `_END`, and a thinking block and a text block may be open at the same time (AG-UI tracks messages by id; all are ended before `RUN_FINISHED`). A committed event that matches no streamed block (for example the redacted-thinking placeholder) is sent in full as before; blocks no event claims are ended, without metadata, before any non-model event and at the end of the run.

  `@reinsjs/server`: a stream that attaches to a run already in progress (`GET`) now skips deltas until the next event signal. Before, it forwarded the rest of the block being streamed at that moment, so the client got a block missing its first half.

- Updated dependencies [cb77214]
  - @reinsjs/server@0.7.1

## 0.5.0

### Minor Changes

- e820efb: A paused run can now be resumed from a replay, not only from the stream that saw it pause. The signed resume state is written into the `core.run_paused` event (`payload.state`, model-invisible — the same object as `RunResult.state`), and a replay-only stream whose session ends at that pause carries it in the `end` frame (`state`); with `@reinsjs/ui-agui` it is `RUN_FINISHED.result.state` next to `status: "replayed"`. A page reloaded, reopened or opened on another device can therefore still approve or reject. The state is the one signed at the moment of the pause — never recomputed when read — so configuration drift is still caught. The frame carries the state of the latest pause whatever its reason (approval, budget, abort, stop); decide whether to show an approval card from `state.pendingToolCallIds` and the replayed `core.approval_request` events — after a stop the list is empty. New helper `pausedStateOf(lastEvent)` in `@reinsjs/core` returns the state when the given (last) event is such a pause.

### Patch Changes

- Updated dependencies [e820efb]
  - @reinsjs/core@0.12.0
  - @reinsjs/server@0.7.0

## 0.4.1

### Patch Changes

- Updated dependencies [61eacbb]
  - @reinsjs/server@0.6.1

## 0.4.0

### Minor Changes

- 720a809: HTTP mid-run input. `createAgentHandler(agent, { midRunInput: true })` queues a user message that arrives while the session's run is active in this process — sent by the run's own principal, without `resume` / `decisions` — into a per-run in-memory mailbox and answers `202 { status: "queued", sessionId, deliveryId }`; the run writes it into the timeline before its next model call. New request field `deliveryId` (also accepted when a `POST` starts a run) becomes the message's `provenance.ref` with `source: USER_DELIVERY_SOURCE`; delivery is judged by that event appearing in the timeline. Undelivered messages are dropped when the run ends; other cases still answer `409`, a full mailbox (16 waiting) answers `429 mailbox_full`. `@reinsjs/ui-agui` now copies a user message's `provenance` onto its `TEXT_MESSAGE_START` as `metadata.reins.provenance`; other events are unchanged.

### Patch Changes

- Updated dependencies [720a809]
  - @reinsjs/server@0.6.0

## 0.3.8

### Patch Changes

- Updated dependencies [b79d193]
  - @reinsjs/core@0.11.0
  - @reinsjs/server@0.5.1

## 0.3.7

### Patch Changes

- 45bfc8d: Stop semantics, no replay of interrupted writes, a stop request in the server, and narrower resume validation.

  - **Stop is a kind of abort.** `controller.abort(new RunStop())` makes every pause point close the pending tool calls with an error result ("Not executed: the run was stopped by the user…"; calls that had already started get "outcome unknown" or "interrupted"), so the next run asks the model directly instead of re-running what the user stopped. Approval-pending and client-tool calls are closed too. The result is still `paused` / `host` with the note `stopped by the user`. `new RunStop("host")` is for a host closing calls left by an interrupted run: the same closing, but the texts say an earlier run was interrupted instead of blaming the user (`stopTextsOf`). A run whose signal is already aborted when it starts no longer writes `core.tools_bound` or the tool-change note. Other abort reasons keep the old behaviour (pending calls are replayed on resume). An abort that lands while the request is still connecting now ends as `paused(host)` instead of `error`.
  - **Interrupted writes are not replayed.** New `Tool.replayable` (default: only `risk: "low"` tools) and `isReplayable()`. Non-replayable tools get a model-invisible `core.tool_started` event before `execute`; on resume, a started call without a result is closed with "outcome unknown, check the current state before retrying" instead of running again. A signal-aware write tool cut off by an abort gets the same result instead of "Tool execution failed". Tools that do not declare `risk` now write one extra event per call.
  - **Server stop request.** `POST { sessionId, stop: true }` answers JSON `{ status: "stopping" | "idle", sessionId }` without waiting for the run. `SessionAuthzInput.method` gains `"STOP"` — hooks that allow writes only for `"POST"` will refuse stop requests until they accept `"STOP"`.
  - **`asTool`** declares `replayable: true`, resumes a child only when the parent already recorded `tool_started` for that call (a stopped expert's next task is no longer swallowed), and closes a child's leftover pending calls with `RunStop("host")` before starting a new task.
  - **Narrower resume validation.** `SerializedRunState` gains optional `modelDigest` / `pendingToolsDigest` (included in the signature when present). States carrying them only check the model and the definitions of the tools behind the pending calls, so adding an unrelated tool no longer makes paused sessions answer `409 config_mismatch`; older states still compare the whole configuration hash.
  - Lowerings and the AG-UI encoder declare landings for `core.tool_started` (dropped / `CUSTOM`). The TanStack adapter writes `tool_started` in `onBeforeToolCall` and applies the same no-replay rule; stop handling and resume validation stay out of its scope.

  **Rollback risk:** sessions that contain `core.tool_started` cannot be read by `@reinsjs/core` 0.9 or earlier. Sessions paused inside a sub-agent before upgrading resume the child as a new task after upgrading; let them finish first.

- Updated dependencies [45bfc8d]
  - @reinsjs/core@0.10.0
  - @reinsjs/server@0.5.0

## 0.3.6

### Patch Changes

- 179f891: Video and audio content parts.

  - core: `ContentPart` gains `VideoPart` (`type: "video"`) and `AudioPart` (`type: "audio"`): `mime` must start with `video/` / `audio/`, base64 `data`, optional `durationSec` (finite, positive). `LoweringCapabilities` gains optional `video` / `audio`; absent means the model does not take them. Token estimates follow duration (100 / s for video, 32 / s for audio); without `durationSec` the byte size is converted at 1 Mbps / 64 kbps with a 30-second floor. `isContentPart` checks the new parts and is now also what `runLoop` uses to validate input — which also means `runLoop` input now rejects a `tool_reference` part whose `inputSchema` is an array (tool results already did). A tool returning an array of video / audio-shaped parts now yields media parts instead of JSON text. The budget-truncation summary writes `[video]` / `[audio]` / `[tool <name>]` instead of `[image]` for non-image parts. No `schemaVersion` bump: existing logs read unchanged, but a log containing video or audio parts cannot be read by an older version.
  - lowering-fetch: new `video` / `audio` model options (default `false`, including every built-in model). When on, video and audio travel in each protocol's image slot — a relay dialect official endpoints reject; `input_audio` is deliberately not used. When off, they become placeholder text and the event is `lossy`. Chat lifts video / audio from tool results like images; a result with images only lowers byte-for-byte as before. Fix: `deepseek-v4-pro` is text-only (`images: false`) — the built-in table and `deepseek()` used to claim images, which the provider silently dropped.
  - lowering-pi: video / audio parts become placeholder text (`lossy`); pi-ai has no such content.
  - server: the HTTP whitelist accepts `video` / `audio` parts with the same shape rules as core.
  - adapter-tanstack-ai: data-sourced video / audio parts translate both ways (TanStack has no duration field). URL-sourced parts are now reported in `dropped` as `audio(url)` / `video(url)` instead of `audio` / `video`, and data parts whose mime type does not match their kind as `video(<mime>)` / `audio(<mime>)`. Imported client parts are now checked with core's `isContentPart`: a malformed one (missing `mimeType`, non-string `value`, non-string text) becomes a placeholder reported in `dropped` instead of throwing or reaching the log.
  - ui-agui: video / audio parts become `[video <mime>]` / `[audio <mime>]` placeholders, recorded in `dropped`.
  - tools-mcp: MCP `audio` blocks and `video/*` / `audio/*` embedded resources become audio / video parts instead of descriptions.

- Updated dependencies [179f891]
  - @reinsjs/core@0.9.0
  - @reinsjs/server@0.4.3

## 0.3.5

### Patch Changes

- Updated dependencies [54fed37]
  - @reinsjs/core@0.8.0
  - @reinsjs/server@0.4.2

## 0.3.4

### Patch Changes

- Updated dependencies [2569456]
  - @reinsjs/core@0.7.0
  - @reinsjs/server@0.4.1

## 0.3.3

### Patch Changes

- Updated dependencies [a2ee718]
- Updated dependencies [a2ee718]
  - @reinsjs/core@0.6.0
  - @reinsjs/server@0.4.0

## 0.3.2

### Patch Changes

- Updated dependencies [0455c28]
- Updated dependencies [24ba407]
- Updated dependencies [4a57a7a]
  - @reinsjs/core@0.5.0
  - @reinsjs/server@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [fb032c1]
  - @reinsjs/core@0.4.0
  - @reinsjs/server@0.3.1

## 0.3.0

### Minor Changes

- Version alignment: every `@reinsjs/*` package ships as 0.3.0 together with `@reinsjs/core` and `@reinsjs/brain` (MCP tools on the `lazyTools()` menu via `SocketSetup.tools`). No behaviour change in these packages beyond the dependency bump.

### Patch Changes

- Updated dependencies [a3afbf9]
- Updated dependencies
  - @reinsjs/core@0.3.0
  - @reinsjs/server@0.3.0

## 0.2.1

### Patch Changes

- Republish of 0.2.0. The 0.2.0 tarballs were uploaded with `npm publish`, which does not rewrite pnpm's `workspace:*` dependency ranges, so every package that depends on `@reinsjs/core` could not be installed (`ERR_PNPM_WORKSPACE_PKG_NOT_FOUND` / npm `EUNSUPPORTEDPROTOCOL`). 0.2.1 is the same code published with `pnpm publish`, which writes concrete versions. 0.2.0 is deprecated on npm.
- Updated dependencies
  - @reinsjs/core@0.2.1
  - @reinsjs/server@0.2.1

## 0.2.0

### Minor Changes

- 14345eb: Every user-facing runtime string is now English. This covers thrown error messages (construction-time validation, store and registry errors, HTTP 4xx bodies), `warn()` output from the brain modules and the server, the text the model sees in error tool results (`Unknown tool: …`, `Tool call blocked: …`, `Invalid arguments: …`, `Approval denied…`, `Approval expired…`), the `note` / `when` fields of every lowering loss matrix and landing, the placeholder text for content a wire protocol cannot carry, the conformance suites exported from `@reinsjs/core/testing`, and the `@reinsjs/eval` report and gate output. Previously these were Chinese while the READMEs and model-facing prompts were English, which left a non-Chinese-speaking host with unreadable diagnostics.

  Nothing changes structurally: same errors, same codes, same warning points, same landing kinds. Hosts that match on the text of a message or a landing note (rather than on its error code or `landing` value) need to update those matches.

### Patch Changes

- a082a0c: `partsToText` renders `tool_reference` content parts (new in `@reinsjs/core`) as text instead of reporting them as dropped.
- Updated dependencies [5955d45]
- Updated dependencies [49d5dea]
- Updated dependencies [49d5dea]
- Updated dependencies [c16e3ea]
- Updated dependencies [14345eb]
- Updated dependencies [a082a0c]
  - @reinsjs/server@0.2.0
  - @reinsjs/core@0.2.0

## 0.1.1

### Patch Changes

- Docs only: the umbrella package is `@reinsjs/agent` (npm refused the bare name `reins` as too similar to `redis`). READMEs and the 0.1.0 changelog text now say so; no code changes.
- Updated dependencies
  - @reinsjs/core@0.1.1
  - @reinsjs/server@0.1.1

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
  - @reinsjs/server@0.1.0
