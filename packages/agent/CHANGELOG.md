# @reinsjs/agent

## 0.12.7

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0
  - @reinsjs/server@0.14.7
  - @reinsjs/ui-agui@0.11.7

## 0.12.6

### Patch Changes

- Updated dependencies [57cd3cc]
- Updated dependencies [a125d0b]
  - @reinsjs/core@0.28.0
  - @reinsjs/server@0.14.6
  - @reinsjs/ui-agui@0.11.6

## 0.12.5

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0
  - @reinsjs/server@0.14.5
  - @reinsjs/ui-agui@0.11.5

## 0.12.4

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0
  - @reinsjs/server@0.14.4
  - @reinsjs/ui-agui@0.11.4

## 0.12.3

### Patch Changes

- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0
  - @reinsjs/server@0.14.3
  - @reinsjs/ui-agui@0.11.3

## 0.12.2

### Patch Changes

- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0
  - @reinsjs/ui-agui@0.11.2
  - @reinsjs/server@0.14.2

## 0.12.1

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0
  - @reinsjs/server@0.14.1
  - @reinsjs/ui-agui@0.11.1

## 0.12.0

### Minor Changes

- 3eca307: `agent.stop({ sessionId, by })` forwards to `handler.stop`: stop a session from your own code and say who stopped it. The `Agent` type gains this method, so hand-written implementations or mocks of `Agent` need it too.
- cd4a54e: **Breaking (types only):** re-exports the new `autoTruncates` fields on `TurnContext.budget` and `SocketSetup`, plus `ProjectionStrategy.enforcesTarget` and `chainEnforcesTarget`. Hand-built `TurnContext` / `SocketSetup` objects must add `autoTruncates`. See the `@reinsjs/core` and `@reinsjs/brain` notes.
- 3e86826: **Breaking:** the synchronous sub-agent `asTool` is removed, together with `AsToolOptions`, `SubagentTask`, `SubagentUsage`, `SubagentOutcome`, `SUBAGENT_TASK_SCHEMA`, `SUBAGENT_TASK_SOURCE`, `SUBAGENT_SUPERSEDED_TEXT`, `defaultChildSessionId`, `usageOf` and `subagentOutcomesOf`. It overlapped with `branches()` and could not be made to hand off mid-call: the parent run waited inside the tool, the user could only interrupt by stopping it, and a stopped expert could not be picked up again.

  Migrate work you hand off to `branches()` from `@reinsjs/brain` (`fork` sends a copy of the current agent, `delegate` sends an agent defined per kind; both asynchronous, each in its own session). For a one-off offline script that just asks an expert and waits, the README ("Delegating work") has a hand-written tool of a dozen lines; unlike `asTool` it does not bubble the expert's approvals to your host (a paused expert comes back to the parent model as an error) and its spend is not added to the parent's budget.

- 6a29ba5: **Breaking:** re-exports follow `@reinsjs/core`'s trust channel (the `markUntrusted` family is gone; `presentParts`, `normalizeTrust` and friends are new). See the core changelog for what the model now sees.

### Patch Changes

- Updated dependencies [3eca307]
- Updated dependencies [d82399a]
- Updated dependencies [cd4a54e]
- Updated dependencies [a24e2d7]
- Updated dependencies [3e86826]
- Updated dependencies [3e86826]
- Updated dependencies [3e86826]
- Updated dependencies [348fb30]
- Updated dependencies [348fb30]
- Updated dependencies [3eca307]
- Updated dependencies [be19570]
- Updated dependencies [6a29ba5]
  - @reinsjs/server@0.14.0
  - @reinsjs/core@0.22.0
  - @reinsjs/ui-agui@0.11.0

## 0.11.0

### Minor Changes

- dabb910: `asTool` no longer delegates the same task twice when the parent replays a call. The task written into the child session now carries `payload.meta.parentToolCallId`, and on every call `asTool` first looks that delegation up in the child log: if the expert already finished (the parent's result was not saved, or the parent process died before saving it), the outcome is rebuilt from the child log and returned without running the expert again; if the expert is mid-task (waiting for approval, or cut off by a crash), the child run resumes without re-sending the task and without closing its calls as "interrupted"; if later input reached the same child session first, the call returns `isError` with the new `SUBAGENT_SUPERSEDED_TEXT` instead of resuming into someone else's conversation. Child sessions written by earlier versions keep the previous rule (resume when the parent log has `core.tool_started` for the call).

  The outcome JSON is now always computed from the delegation's segment of the child log, so first execution and recovery return byte-identical results. Two visible differences: `answer` is the text after the last tool call in the whole delegation, so a delegation that paused and was resumed may now include text written before the pause (previously only the resumed run's output counted); `usage` counts the child session up to the end of the delegation rather than everything in the session at the time of reading.

- a032c3f: Re-exports the new keyword-search helpers from `@reinsjs/core` (`searchSessionEvents`, `searchHitOf`, `searchSnippetOf`, `sessionSearchQueryProblem` and the rest); see the `@reinsjs/core` and `@reinsjs/brain` changelogs.

### Patch Changes

- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0
  - @reinsjs/ui-agui@0.10.0
  - @reinsjs/server@0.13.1

## 0.10.0

### Minor Changes

- bb17775: server: `handler.submit({ sessionId, drafts, wake?, principal?, request?, waitUntil? })` — in-process delivery for hosts behind the handler. Your drafts (`core.user_message`, `core.system_note`, `ext.*`) keep the shell fields you give them, take the same run slot, lease and `onEvent` as HTTP runs, and reach a run already going before its next model call. Each draft needs `provenance: { source, ref }`; that identity is checked against the target session's timeline while the session is held, so resubmitting is safe. Outcomes: `queued` (with `written`), `started` (with `written` and `done`), `recorded`, `busy` (`other_instance` / `unavailable`). `wake` (`"auto"` default, `"always"`, `"never"`) decides whether a run starts; a session waiting for approval, a client tool or a sub-agent is never woken, and a stop always wins. Drafts left in the mailbox when a run ends start a follow-up run in the same slot or are written without a run — they are not dropped (HTTP mid-run messages still are). New exports: `SubmitInput`, `SubmitOutcome`, `WakePolicy`, `SlotOrigin`, `AgentHandlerWithSubmit`, `IN_PROCESS_REQUEST_URL`. See "In-process delivery" in the server README.

  agent: `Agent.submit` forwards to the handler's `submit`.

  core: `checkPulledDrafts(value, registry, label?)` is exported; `PullInputContext` has `timeline` (the session as read for this turn, before the pull); new `lastModelOutputSeq` and `needsTurn`; `draftShellProblem` is exported, and `input` / `pullInput` drafts now have their shell fields checked (`trust`, `parentId`, `provenance`, `replay`) with the same rules the log applies on read — a bad value used to be written and then make every later read of the session fail.

  Compatibility:

  - Compile time: `Agent.submit` and `EventObserverInput.origin` are required — a hand-built `Agent` object (including one passed to `asTool`) or a hand-written `EventObserverInput` literal no longer compiles. `PullInputContext` gained `timeline`: literals you build yourself (for example in tests calling your own `pullInput`) need it, and tests asserting the callback argument with deep equality must change. `RunSignal` has a new `{ kind: "end" }` and `ActiveRun.drive` accepts a generator that returns `undefined`: add a branch if you switch over `RunSignal.kind`.
  - Server behaviour: a replay `end` frame now carries the resume `state` when the last run marker is a paused run, even if messages written outside a run follow it. Every POST run (and the stop clean-up) now has a `pullInput` installed; the only visible difference is that an abort landing exactly in the pull gap pauses at the start of the turn, writing slightly less. Once a `submit` has touched a session, a live stream may end with an `end` frame (AG-UI: `RUN_FINISHED` with `replayed`), the starter's stream ends with the last run's result, and that `result` frame's `lastSeq` can be lower than the last event on the stream. `onDisconnect: "abort"` only aborts while the client's own run is going. Stop: an idle session that started a run and never finished (interrupted, no pending calls) now answers `stopping` and records `run_paused(stopped)` (it used to answer `idle`); a stop that runs into a session just taken by `submit` stops it; a stop that runs into another instance's lease or an HTTP run keeps the old answer (`idle` without pending calls, `409` with them). One held session may run several times, reusing Sockets and tools built per request — reset per-run state when a run starts. A throwing `waitUntil` is now only reported through `warn`; `onEvent` failures are reported once per held session; a run that throws is also reported through `warn`.
  - Core: drafts with a malformed shell field are now rejected (`RangeError` at start, `error(input)` mid-run).

  ui-agui: documentation and comments only — a live stream can also end with `RUN_FINISHED` (`replayed`), and the replay `state` follows the last run marker.

- 9ad7cd6: server: `createReadHandler({ log, registry?, runs?, encode?, heartbeatMs?, principal?, authorizeSession? })` — a handler for hosts that only replay sessions and stream runs started elsewhere, without a model or a lowering. `GET` behaves exactly as on `createAgentHandler` (same replay, same `end` frame with the resume state, same live tail when it shares `runs` with the handler that starts runs); every other method answers `405` with `allow: GET`. `authorizeSession` is called with `method: "GET"` and empty `decisions`. New export type `ReadHandlerOptions`. The encoding defaults to raw events — pass `aguiEncoding()` when your clients expect what `createAgent` serves.

  agent: re-exports `createReadHandler` and `ReadHandlerOptions` from `@reinsjs/server`.

- edb1675: agent: `asTool` records the task it writes into a child session as the parent model's words — `actor: "model"` (trust `model`) with `provenance: { source: SUBAGENT_TASK_SOURCE, ref: parentSessionId }` — instead of a user message from the user. `SUBAGENT_TASK_SOURCE` (`"subagent.task"`) is exported. What the child model sees is unchanged (lowerings only look at `trust: "untrusted"`); existing child sessions are not rewritten.

  ui-agui: a user message not written by the user carries `metadata.reins.actor` (`"model"`, `"host"`, …) on its `TEXT_MESSAGE_START` and `TEXT_MESSAGE_END` frames. Messages from the user, including everything that arrives over HTTP, carry no `actor` and their frames are unchanged. If your client posts back the latest user message as `input`, skip messages that carry `actor`.

### Patch Changes

- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [9ad7cd6]
- Updated dependencies [edb1675]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0
  - @reinsjs/server@0.13.0
  - @reinsjs/ui-agui@0.9.0

## 0.9.0

### Minor Changes

- Picks up the pre-launch hardening in `@reinsjs/core` 0.19, `@reinsjs/server` 0.12 and `@reinsjs/tools-mcp`. Behaviour you may notice through `createAgent`: `handler` caps `POST` bodies at 16 MiB by default (`createAgent({ handler: { maxBodyBytes } })` to change it, `413 payload_too_large` above it); a tool call cut off by the output limit is no longer executed; a throwing socket hook no longer leaves the session stuck; a stop no longer waits for an MCP server that accepts the connection but never answers. See those packages' changelogs for details.

### Patch Changes

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0
  - @reinsjs/server@0.12.0
  - @reinsjs/ui-agui@0.8.2

## 0.8.0

### Minor Changes

- 9856645: Carries `@reinsjs/core` 0.18 and `@reinsjs/server` 0.11, which `@reinsjs/agent` re-exports. Those releases contain breaking changes: HTTP `decisions` must be sent together with `resume` (400 otherwise), `decisions` only accept calls that are waiting for approval, `SessionAuthzInput` has a required `decisions` field, and image types outside the supported list (jpeg / png / gif / webp) are rejected with a `RangeError`. See those packages' changelogs before upgrading.

### Patch Changes

- Updated dependencies [067238b]
- Updated dependencies [b4f5322]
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
  - @reinsjs/ui-agui@0.8.1
  - @reinsjs/server@0.11.0
  - @reinsjs/core@0.18.0

## 0.7.5

### Patch Changes

- Updated dependencies [eb89c5d]
  - @reinsjs/ui-agui@0.8.0

## 0.7.4

### Patch Changes

- Updated dependencies [420e0f7]
- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0
  - @reinsjs/server@0.10.0
  - @reinsjs/ui-agui@0.7.2

## 0.7.3

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0
  - @reinsjs/server@0.9.0
  - @reinsjs/ui-agui@0.7.1

## 0.7.2

### Patch Changes

- Updated dependencies [f8a3550]
- Updated dependencies [f8a3550]
  - @reinsjs/ui-agui@0.7.0
  - @reinsjs/core@0.15.0
  - @reinsjs/server@0.8.2

## 0.7.1

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1
  - @reinsjs/server@0.8.1
  - @reinsjs/ui-agui@0.6.1

## 0.7.0

### Minor Changes

- 884c840: Session run status. Every `runLoop` run now starts with `core.tools_bound` (carrying `marksEnd: true`) and ends with exactly one end marker: `core.run_paused` as before, or the new model-invisible `core.run_ended` with `status: "done" | "handoff" | "error"`. `core.run_paused` gains `awaiting` (the pending calls waiting on an approval — with `requestedAt` —, a client tool or a sub-agent) and `stopped: true` for a user stop. A `core.error` the loop retries past, or one recorded for a throwing `pullInput`, gets no `run_ended`; an error that ends the run is written together with its `run_ended`.

  `runStatusOf({ held, lastMarker })` classifies a session as running / paused / done / handoff / error / interrupted / idle / unknown from a lease flag and `lastRunMarker(timeline)`. `@reinsjs/store-pg` adds `pgRunStates(client, sessionIds)`: one SQL statement reads the leases and each session's last marker, so a session list never sees a gap between "lease released" and "outcome written". "Running" is only known for runs started through the server handler with a lease registry (`createAgent` + `pgStores`).

  Log shape changes: on a resumed run `core.tools_bound` now comes before `core.run_resumed` / `core.approval_decision`, and `RunResult.lastSeq` of a done or handoff run points at its `run_ended`. Live streams carry one more event (a `CUSTOM` frame in AG-UI). The TanStack adapter writes `run_ended` too, but its `tools_bound` carries no `marksEnd` and its `run_paused` no `awaiting` / `stopped`. Lowerings drop `run_ended` like other operational events.

  **Rolling upgrade:** `@reinsjs/core` 0.13 and earlier reject sessions that contain `core.run_ended` (unknown event type). Upgrade every instance to the same core version at once, and do not roll back past 0.14 once such sessions exist. Sessions whose last run finished before the upgrade read `unknown`.

### Patch Changes

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0
  - @reinsjs/server@0.8.0
  - @reinsjs/ui-agui@0.6.0

## 0.6.5

### Patch Changes

- Updated dependencies [fba2410]
  - @reinsjs/core@0.13.0
  - @reinsjs/server@0.7.2
  - @reinsjs/ui-agui@0.5.2

## 0.6.4

### Patch Changes

- Updated dependencies [cb77214]
  - @reinsjs/ui-agui@0.5.1
  - @reinsjs/server@0.7.1

## 0.6.3

### Patch Changes

- Updated dependencies [e820efb]
  - @reinsjs/core@0.12.0
  - @reinsjs/server@0.7.0
  - @reinsjs/ui-agui@0.5.0

## 0.6.2

### Patch Changes

- Updated dependencies [61eacbb]
  - @reinsjs/server@0.6.1
  - @reinsjs/ui-agui@0.4.1

## 0.6.1

### Patch Changes

- 720a809: HTTP mid-run input. `createAgentHandler(agent, { midRunInput: true })` queues a user message that arrives while the session's run is active in this process — sent by the run's own principal, without `resume` / `decisions` — into a per-run in-memory mailbox and answers `202 { status: "queued", sessionId, deliveryId }`; the run writes it into the timeline before its next model call. New request field `deliveryId` (also accepted when a `POST` starts a run) becomes the message's `provenance.ref` with `source: USER_DELIVERY_SOURCE`; delivery is judged by that event appearing in the timeline. Undelivered messages are dropped when the run ends; other cases still answer `409`, a full mailbox (16 waiting) answers `429 mailbox_full`. `@reinsjs/ui-agui` now copies a user message's `provenance` onto its `TEXT_MESSAGE_START` as `metadata.reins.provenance`; other events are unchanged.
- Updated dependencies [720a809]
  - @reinsjs/server@0.6.0
  - @reinsjs/ui-agui@0.4.0

## 0.6.0

### Minor Changes

- b79d193: Add `pullInput` for input that arrives while a run is going. The loop calls it before every model call (not on a turn that only finishes leftover tool calls, not once `maxTurns` is reached) and appends the returned drafts ahead of that turn's socket notes. Only `core.user_message`, `core.system_note` and `ext.*` are accepted; a malformed return value ends the run with `status: "error"` (`core.error` category `input`) and writes none of the batch; a throwing callback is recorded as a model-invisible `core.error` (category `host`) and the run carries on; drafts pulled after an abort are not written. `agent.run()` passes it through. It is per run: `AgentDefinition` (and so `createAgent` options) now omits `pullInput`, so the HTTP handler and `asTool` sub-agents never pull.

### Patch Changes

- Updated dependencies [b79d193]
  - @reinsjs/core@0.11.0
  - @reinsjs/server@0.5.1
  - @reinsjs/ui-agui@0.3.8

## 0.5.0

### Minor Changes

- 45bfc8d: Stop semantics, no replay of interrupted writes, a stop request in the server, and narrower resume validation.

  - **Stop is a kind of abort.** `controller.abort(new RunStop())` makes every pause point close the pending tool calls with an error result ("Not executed: the run was stopped by the user…"; calls that had already started get "outcome unknown" or "interrupted"), so the next run asks the model directly instead of re-running what the user stopped. Approval-pending and client-tool calls are closed too. The result is still `paused` / `host` with the note `stopped by the user`. `new RunStop("host")` is for a host closing calls left by an interrupted run: the same closing, but the texts say an earlier run was interrupted instead of blaming the user (`stopTextsOf`). A run whose signal is already aborted when it starts no longer writes `core.tools_bound` or the tool-change note. Other abort reasons keep the old behaviour (pending calls are replayed on resume). An abort that lands while the request is still connecting now ends as `paused(host)` instead of `error`.
  - **Interrupted writes are not replayed.** New `Tool.replayable` (default: only `risk: "low"` tools) and `isReplayable()`. Non-replayable tools get a model-invisible `core.tool_started` event before `execute`; on resume, a started call without a result is closed with "outcome unknown, check the current state before retrying" instead of running again. A signal-aware write tool cut off by an abort gets the same result instead of "Tool execution failed". Tools that do not declare `risk` now write one extra event per call.
  - **Server stop request.** `POST { sessionId, stop: true }` answers JSON `{ status: "stopping" | "idle", sessionId }` without waiting for the run. `SessionAuthzInput.method` gains `"STOP"` — hooks that allow writes only for `"POST"` will refuse stop requests until they accept `"STOP"`.
  - **`asTool`** declares `replayable: true`, resumes a child only when the parent already recorded `tool_started` for that call (a stopped expert's next task is no longer swallowed), and closes a child's leftover pending calls with `RunStop("host")` before starting a new task.
  - **Narrower resume validation.** `SerializedRunState` gains optional `modelDigest` / `pendingToolsDigest` (included in the signature when present). States carrying them only check the model and the definitions of the tools behind the pending calls, so adding an unrelated tool no longer makes paused sessions answer `409 config_mismatch`; older states still compare the whole configuration hash.
  - Lowerings and the AG-UI encoder declare landings for `core.tool_started` (dropped / `CUSTOM`). The TanStack adapter writes `tool_started` in `onBeforeToolCall` and applies the same no-replay rule; stop handling and resume validation stay out of its scope.

  **Rollback risk:** sessions that contain `core.tool_started` cannot be read by `@reinsjs/core` 0.9 or earlier. Sessions paused inside a sub-agent before upgrading resume the child as a new task after upgrading; let them finish first.

### Patch Changes

- Updated dependencies [45bfc8d]
  - @reinsjs/core@0.10.0
  - @reinsjs/server@0.5.0
  - @reinsjs/ui-agui@0.3.7

## 0.4.3

### Patch Changes

- Updated dependencies [179f891]
  - @reinsjs/core@0.9.0
  - @reinsjs/server@0.4.3
  - @reinsjs/ui-agui@0.3.6

## 0.4.2

### Patch Changes

- Updated dependencies [54fed37]
  - @reinsjs/core@0.8.0
  - @reinsjs/server@0.4.2
  - @reinsjs/ui-agui@0.3.5

## 0.4.1

### Patch Changes

- Updated dependencies [2569456]
  - @reinsjs/core@0.7.0
  - @reinsjs/server@0.4.1
  - @reinsjs/ui-agui@0.3.4

## 0.4.0

### Minor Changes

- a2ee718: `agent.run({ input })` takes the same input type as `runLoop`, including arrays of event drafts.

### Patch Changes

- Updated dependencies [a2ee718]
- Updated dependencies [a2ee718]
  - @reinsjs/core@0.6.0
  - @reinsjs/server@0.4.0
  - @reinsjs/ui-agui@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [0455c28]
- Updated dependencies [24ba407]
- Updated dependencies [4a57a7a]
  - @reinsjs/core@0.5.0
  - @reinsjs/server@0.3.2
  - @reinsjs/ui-agui@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [fb032c1]
  - @reinsjs/core@0.4.0
  - @reinsjs/server@0.3.1
  - @reinsjs/ui-agui@0.3.1

## 0.3.0

### Minor Changes

- Version alignment: every `@reinsjs/*` package ships as 0.3.0 together with `@reinsjs/core` and `@reinsjs/brain` (MCP tools on the `lazyTools()` menu via `SocketSetup.tools`). No behaviour change in these packages beyond the dependency bump.

### Patch Changes

- Updated dependencies [a3afbf9]
- Updated dependencies
  - @reinsjs/core@0.3.0
  - @reinsjs/server@0.3.0
  - @reinsjs/ui-agui@0.3.0

## 0.2.1

### Patch Changes

- Republish of 0.2.0. The 0.2.0 tarballs were uploaded with `npm publish`, which does not rewrite pnpm's `workspace:*` dependency ranges, so every package that depends on `@reinsjs/core` could not be installed (`ERR_PNPM_WORKSPACE_PKG_NOT_FOUND` / npm `EUNSUPPORTEDPROTOCOL`). 0.2.1 is the same code published with `pnpm publish`, which writes concrete versions. 0.2.0 is deprecated on npm.
- Updated dependencies
  - @reinsjs/core@0.2.1
  - @reinsjs/server@0.2.1
  - @reinsjs/ui-agui@0.2.1

## 0.2.0

### Minor Changes

- 49d5dea: `createAgent({ store })` installs `leasedRunRegistry(store.runLease)` on the handler when the store provides a `RunLease` (as `pgStores()` now does), so multi-instance deployments get the cross-process "one run per session" guard without extra wiring. A `handler.runs` you pass yourself still wins.
- 14345eb: Every user-facing runtime string is now English. This covers thrown error messages (construction-time validation, store and registry errors, HTTP 4xx bodies), `warn()` output from the brain modules and the server, the text the model sees in error tool results (`Unknown tool: …`, `Tool call blocked: …`, `Invalid arguments: …`, `Approval denied…`, `Approval expired…`), the `note` / `when` fields of every lowering loss matrix and landing, the placeholder text for content a wire protocol cannot carry, the conformance suites exported from `@reinsjs/core/testing`, and the `@reinsjs/eval` report and gate output. Previously these were Chinese while the READMEs and model-facing prompts were English, which left a non-Chinese-speaking host with unreadable diagnostics.

  Nothing changes structurally: same errors, same codes, same warning points, same landing kinds. Hosts that match on the text of a message or a landing note (rather than on its error code or `landing` value) need to update those matches.

### Patch Changes

- c16e3ea: README only: point to `@reinsjs/lowering-fetch` as the second lowering layer (the umbrella README's install line and import now show it; `@reinsjs/lowering-pi`'s README links to the side-by-side comparison; `@reinsjs/core`'s module table lists both implementations). No code changes.
- Updated dependencies [5955d45]
- Updated dependencies [49d5dea]
- Updated dependencies [49d5dea]
- Updated dependencies [c16e3ea]
- Updated dependencies [14345eb]
- Updated dependencies [a082a0c]
- Updated dependencies [a082a0c]
  - @reinsjs/server@0.2.0
  - @reinsjs/core@0.2.0
  - @reinsjs/ui-agui@0.2.0

## 0.1.1

### Patch Changes

- Docs only: the umbrella package is `@reinsjs/agent` (npm refused the bare name `reins` as too similar to `redis`). READMEs and the 0.1.0 changelog text now say so; no code changes.
- Updated dependencies
  - @reinsjs/core@0.1.1
  - @reinsjs/server@0.1.1
  - @reinsjs/ui-agui@0.1.1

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
  - @reinsjs/ui-agui@0.1.0
