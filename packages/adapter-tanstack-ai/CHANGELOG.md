# @reinsjs/adapter-tanstack-ai

## 0.11.1

### Patch Changes

- 20cbf24: A note the model pins is shown to it once, not twice. The text used to appear in the `pin` call and again right after the tool results as a message in the user position, which could read like something the user had just said. While the call is still in view the model now reads the note only there; once a compaction folds the call, the note appears after the summary as before, with the same id.

  - The event log, `ctx.events` and your UI are unchanged: the second copy is dropped just before the view goes to the lowering. Notes pinned by the host and notes carried into a new session by `handoff` have no call in view and are shown as before. So are notes pinned before `@reinsjs/brain` 0.21: their id appears only on the note itself.
  - Context estimates (`ctx.budget.contextTokens`, the threshold fallback, `budget_usage.contextEstimate`) count the note once too.
  - New exports: `outgoingView(events, omitted)` returns what the lowering is given, and `withoutRepeats(events)` is the part that drops repeated notes. If you rebuild a past request from `replayTurns`, use `outgoingView(turn.visible, omittedMediaOf(eventsUpToThatRequest))` where you called `omitMedia`.
  - After upgrading, a live session that has pinned notes and not compacted since misses its prompt cache once.

- 8d41008: Models that finish their thinking without a signature can now see it on the next step. Qwen on the Anthropic protocol returns `signature: ""` on every complete thinking block, and lowering-fetch used to treat that like a broken stream and drop it, so between tool calls the model lost what it had just worked out. Declare `anthropic: { acceptsUnsignedThinking: true }` for such a model and those blocks go back exactly as received.

  - Off by default, and without it requests are byte-identical to before. Turn it on per model after checking that the upstream accepts an empty signature: one that verifies signatures answers 400, and since the history is replayed every time the session would keep failing. Measured through one gateway with `qwen4-max` and `qwen3.8-flash`.
  - Thinking cut off by a broken stream or a stop, thinking from another model, and a turn that holds nothing but unsigned thinking are still not sent.
  - `replay.thinkingSignature` is now `""` for a thinking block the provider finished without a signature, whether or not the model declares the option. Thinking logged before this release has no such record and stays out.
  - Context grows faster once it is on: the thinking of every step stays in the request. Turn it on in the same deploy as this upgrade if you can. Turned on later, thinking recorded in between joins the next request all at once: the prompt cache misses once, and that one request is larger than the estimate, which matters only to a session already close to its window.
  - The TanStack adapter treats an empty signature as no signature.

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0

## 0.11.0

### Minor Changes

- a125d0b: Notes the model pins carry an id, and the model can remove them. **Upgrade these five packages together**: with only `@reinsjs/brain` upgraded, the model is told its notes have ids it cannot see.

  - The model sees its own pinned notes as `<system_note kind="pin" id="1">`. `pin({ text, replaces: 1 })` replaces a note by id instead of by its exact old text, and `pin({ remove: 1 })` removes one, which was not possible before. Notes pinned by the host have no id and can be neither replaced nor removed. Ids count up within a session, are never reused, and travel through `handoff`.
  - The `pin` rules, tool description, parameters and results are rewritten: they describe what a pinned note is and what happens around it rather than give orders. The system prompt and tool table therefore change: a live session misses its prompt cache once, and a session paused for approval follows the usual configuration-drift rules when it resumes.
  - Notes pinned before the upgrade can still be replaced and removed; they show the `seq` of their event as their id.
  - `@reinsjs/core`: new optional fields `SystemNotePayload.pinId` and `ToolResultPayload.supersedes` (a removal is recorded on the result of the call that made it), and `pinIdOf(event)` to read an id. `supersededIds` now covers removals too: use it to tell which notes are no longer in effect. No schema version changes.
  - **Breaking** for hosts that write their own lowering: `systemNoteFrame` (re-exported as `framedSystemNote` by `@reinsjs/lowering-pi` and `@reinsjs/adapter-tanstack-ai`) takes the `core.system_note` event as its first argument instead of the kind.
  - **Breaking** in `@reinsjs/brain`: `pinToolDescription(max)`, `PIN_INPUT_SCHEMA` and `findModelPin` are removed (use `PIN_TOOL_DESCRIPTION`, `pinInputSchema(500)` and `pinIdOf`). `parsePinArgs(raw)` checks only the shape and returns `{ text, replaces? }` or `{ remove }`; the length limit is checked when the note is pinned.

### Patch Changes

- Updated dependencies [57cd3cc]
- Updated dependencies [a125d0b]
  - @reinsjs/core@0.28.0

## 0.10.1

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0

## 0.10.0

### Minor Changes

- aab373d: Context size is now corrected downwards too, when the provider reports less than the estimate.

  Some relays drop past thinking from the request, so the estimate kept drifting up and the model was asked to compact far too early. The difference between reported and estimated usage was only applied when positive; it now applies in both directions, with two safeguards on the way down:

  - at most the thinking in the current view is subtracted — text and tool results were really sent;
  - the last usage must be trustworthy: same model, at least half of the non-thinking estimate, and no request rejected for its content since. A provider that reports no usage (recorded as 0) changes nothing.

  Upward correction is unchanged. The calibrated value is computed once per turn and is available as `ctx.budget.contextTokens`; perception, compaction requests and threshold truncation all read it. `core.budget_usage` gains optional `thinkingEstimate` and `model`.

  **Breaking**

  - `estimateBudgetOf` is removed. Compare `ProjectionStats.contextTokens` with `targetTokens` instead.
  - `TurnContext.budget.contextTokens` is required: add it if you build a `TurnContext` yourself.
  - `contextOverheadOf(timeline, model)` can return a negative number when `model` is passed; apply it with `calibrateTokens`. Without `model` it behaves as before.
  - `budget.overheadTokens` in `project()` accepts negative numbers.

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0

## 0.9.1

### Patch Changes

- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0

## 0.9.0

### Minor Changes

- d60abbd: Sessions on Claude 5.6 and Fable 5.2 no longer fail after their history changes. These models answer 400 to a thinking block when the system prompt, the tools or any earlier message differs from when it was produced, so compaction, truncation, removed media, an edited system prompt or a new tool ended the session for good. Thinking events now record a digest of the history they came from, and blocks that no longer match are left out of the request and declared as dropped. Text, tool calls and results are still sent. It applies to Claude 5.5 and later; thinking logged by earlier versions has no digest and is left out once on those models. If your gateway renames the model, set `bindsThinkingToHistory` (fetch: under `anthropic`; pi: next to `baseUrl`).

### Patch Changes

- a8138a4: An image with the wrong type label is sent with the right one. Claude rejects a PNG labelled `image/jpeg`, and since the log only grows, that one image failed every later request. The type is now read from the first bytes (new `sniffImageMime` in core) when the request is built; the log is not changed, and images whose bytes are not recognized go out as before.
- 2c8acdc: Know the new `core.media_omitted` event. The TanStack AI adapter shows the model the same placeholders `runLoop` does (it does not retry a rejected request itself); AG-UI maps the event to `CUSTOM`; the pi lowering does not send it.
- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0

## 0.8.0

### Minor Changes

- adbbde0: **Behavior change:** every user message now starts with the time it entered the conversation, `[2026-12-13 10:00 UTC] `, taken from the event's `at` and placed outside any trust frame. Without it, a message sent five minutes later and one sent three days later looked exactly the same to the model, so it answered from three-day-old tool results as if they were current. New option `messageTimes` (default on, on `reinsMiddleware` and `toModelMessages`); `false` drops it. A message with no content gets no time. Sessions active at the moment you upgrade miss the prompt cache once.

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0

## 0.7.0

### Minor Changes

- 6a29ba5: **Breaking:** message conversion follows the trust channel in `@reinsjs/core` (same looks as the lowerings); `framedSystemNote` is core's `systemNoteFrame` re-exported; `toTanstackContent` joins text parts with `"\n"` (was `"\n\n"`).

  Tool results now have two exits: tool output goes through core `settleToolOutput` (including `toModelOutput` output), and everything the adapter writes itself is framework text with system trust. Approval denials match `runLoop` exactly — `Approval denied` (system) or `Approval denied: <reason>` (principal), no longer prefixed with `Tool call blocked:`. A refusal of edited arguments keeps the client-supplied raw arguments in a separate untrusted part. A tool the engine does not know lands as `Unknown tool: "<name>"`. `ReinsMiddlewareOptions.newId` must carry unpredictable randomness in production.

### Patch Changes

- cd4a54e: Passes `projection.strategies` to socket setup and `autoTruncates` to each turn, so brain modules only promise automatic cutting when your chain has a fallback (see the `@reinsjs/core` and `@reinsjs/brain` notes).
- 3e86826: Follows the removal of sub-agent pauses in core: the branch that reported a `subagentPause` from a tool as an error and the `ctx.spend` hook are gone.
- b749bb3: Fix tool calls that the client settled through UIMessage parts. When a server tool with `needsApproval` was denied through an `approval-responded` part, or a client tool's result came back as an `output` part, TanStack treated the call as already done and skipped the whole tool phase: the log never got a decision or a result, the next request showed the model a tool call with no result, and the run did not end with `run_ended`. The middleware now takes those tool messages out of the engine's history at the start of the run and hands the denial or the client result back through `resumeToolState`, so the call goes through the tool phase the way a `resume` answer does: a denial is recorded as `Approval denied` (system), a client result as untrusted tool output, and sockets can still block it. A result the client sends for a server tool call, or for a call still waiting for approval, is ignored with a warning, and the call is handled from the log.
- 348fb30: A replayable tool cut off by a stop now records the stop's "interrupted while this call was in progress" text instead of `Tool execution failed`, matching `runLoop`. A landing note that combines another note with the "moved after the tool results" note now joins them with an ASCII `; `.
- Updated dependencies [cd4a54e]
- Updated dependencies [a24e2d7]
- Updated dependencies [3e86826]
- Updated dependencies [348fb30]
- Updated dependencies [3eca307]
- Updated dependencies [be19570]
- Updated dependencies [6a29ba5]
  - @reinsjs/core@0.22.0

## 0.6.3

### Patch Changes

- ce6ff26: `ctx.batch.events` is filled with the same meaning as in the default loop for tool results and socket traces (whether bookkeeping events such as `budget_usage`, `run_resumed` or `approval_decision` appear in it is not guaranteed on either path): it starts at the `afterModel` boundary (for a resumed batch, at `beforeTools`), and it closes once `onTurnEnd` has been asked, so events written while streaming, the usage record, notes injected in `beforeModel` and the end-of-turn records are not in it. `pins()` and `handoff()` therefore see a pin written earlier in the same batch on this path too.
- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0

## 0.6.2

### Patch Changes

- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0

## 0.6.1

### Patch Changes

- 7090fb7: A tool whose `needsApproval` function throws now gets the fixed result `APPROVAL_CHECK_FAILED_TEXT` ("Approval check failed: the host's approval check errored for this call, so it was not executed.") instead of `Approval check failed: <exception message>`. The exception text can carry internal details (connection strings, table names) and gave the model nothing to act on; it is still recorded in the model-invisible `core.error` (`detail.phase: "needsApproval"`). Same in `runLoop` and the TanStack AI adapter. Hosts that matched on the old prefix keep working; hosts that parsed the exception out of the result should read the `core.error` instead.

  When a run is aborted while it is still resolving socket contributions (for example a lost lease or a dropped connection while a resume waits on an MCP `tools/list`), its `run_paused` now carries forward the previous pause's signed state and `awaiting` list if the pending calls are unchanged, instead of signing a fresh state from the host tools alone. Resuming from the latest state (including the one a replay hands back) therefore works as before rather than failing with `config_mismatch`.

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0

## 0.6.0

### Minor Changes

- cf87a07: `runLoop` no longer yields the new session's opening events on a handoff; it yields only events of its own `sessionId`. Before, the summary note and trigger message written into the new session were yielded to the old session's consumer, so `createAgentHandler` streamed them on the old session's SSE stream (ids going back to 1, 2 before the old session's `run_ended`), AG-UI clients showed the trigger message in the old thread, a reconnect with that `Last-Event-ID` replayed most of the old session, and `onEvent` reported them under the old `sessionId`. The opening is still written to the log; read it from `toSessionId`. The TanStack adapter likewise no longer passes them to `onEvent`.
- 53c5561: Handoff now records who really wrote each opening event of the new session. The summary note used to be a host note (`actor: "host"`, system trust) and the trigger message a user message (`actor: "user"`, principal trust), even when the model wrote both — so a `triggerMessage` the model was talked into by a tool result showed up in the new session as the user's own instruction. Now the summary is recorded as `intent.by` (default `"model"`), and so is the trigger message unless it repeats one of the old session's user messages word for word, in which case it keeps that message's `actor` and trust (the user's stays the user's, a host-written one the host's) and `provenance.ref` points at that message. The summary and self-written trigger messages carry `provenance: { source: "handoff", ref: <core.handoff event id> }`. The shape is built by the new export `handoffOpeningDrafts`, shared by `runLoop` and the TanStack adapter. Event types, payloads and what the model sees are unchanged; code that filtered the new session by `actor` (for example "the user's first message") should read the event type or `provenance` instead.
- a74c719: Host tools can now declare their risk to the brain: `toolDefinition({ …, metadata: { reins: { risk: "low" } } })` (type `ReinsToolMetadata`, also `replayable`). Before, the read-only view of a TanStack tool never carried a risk, so `approval()`'s default `byRisk` asked a human before every host tool call — the README's `approval({ ask: ["deploy"] })` paused on read-only tools too — and every call logged a `tool_started`. Tools without the declaration behave as before (fail-closed: asked about, not replayable); an invalid value is treated as undeclared and reported once through `warn`. `viewOfTanstackTool` takes an optional options object (`{ warn }`) as its second argument; it is an object rather than a function so that `tools.map(viewOfTanstackTool)`, which passes the array index there, stays harmless.
- 0fc255a: Answers to TanStack's native approvals (tools with a static `needsApproval: true`) are now logged, and an approval that edits the arguments no longer runs them.

  **Logging.** Approving a native card left no `approval_decision` and no `run_resumed`, so the log could not tell who let the call through, and `approval({ ttlMs })` never saw the approval. Answers sent with `resume` are now recorded at the start of the resumed run, before any tool runs, server or client: a `run_resumed` (carrying the first answer's `by`), then `approval_decision` with `by: "tanstack"`, the same order as `runLoop`. Answers carried by `UIMessage` `approval-responded` parts are recorded just before a server tool runs, and the brain's `beforeTool` checks (such as an expired `ttlMs`) run again at that point. For a client tool answered through those parts, the decision is still recorded only when the client's result arrives, as approved unless that result is an error. Only calls still waiting for approval get a decision.

  **Breaking for hosts that use `editedArgs`.** An approval whose `editedArgs` differ from the arguments the model wrote used to execute with the edited arguments while the log kept the original call, so the timeline disagreed with what happened. Such a call is now handed to the engine as cancelled — neither a server tool nor a client tool runs — and logged as approved plus a second `approval_decision` (`by: "reins"`) whose reason, also shown to the model, names the edited arguments, so the model can make the call again. Hosts relying on edit-then-approve must ask the model to re-issue the call instead. Also, before a server tool runs, the call text the engine is about to execute is compared with the logged call (parsed the same way, without the schema, so a non-deterministic schema default does not count) and the call is skipped if they differ.

- b5ade5e: A tool call now raises exactly one approval interrupt, which changes which interrupt a client receives. Before, a reins tool declaring `needsApproval: true` (such as an MCP tool with `destructiveHint`) got both TanStack's native approval and `reinsApprovalInterrupt` for the same call: a client answering only the reins one had the resume rejected by the engine and the run ended in an error.

  - Reins tools are now asked only through `reinsApprovalInterrupt`. A client that answered the native `approval_<id>` card for them must answer the reins interrupt instead.
  - A host tool with a static `needsApproval: true` that a socket (such as `approval()`) also wants to ask about is asked only through TanStack's native approval; the `approval_request` records the socket's policy and summary. A client that answered the reins interrupt for such a call must answer the native card instead; a `reinsApprovalInterrupt` answer pointing at such a call is ignored with a warning.

### Patch Changes

- 3830f23: `budget_usage.contextEstimate` now estimates the view actually sent to the model, after `beforeModel` patches and the notes injected during `beforeModel`. Before, it was the projection estimate taken before injection, so a large injected note (such as a pins snapshot at a segment start) was counted as fixed overhead and then counted again on the next turn once it was in the timeline. That made the next turn's perception reading, compact's soft-line requests and the threshold fallback all overestimate the context, and could fold old turns while real usage was far below the line.
- 040768e: `ext.*` events a socket writes during `beforeModel` no longer join that turn's view. They are not sent to the model, but they were counted in the estimate of what was sent, so the calibrated fixed overhead (`contextOverheadOf`) came out too low. "Hidden from the model by default" now has one definition, exported as `isModelInvisibleByDefault` (the operational event types plus the `ext.` prefix), used by `visibilityFilter`, `runLoop` and the TanStack AI middleware.
- e366aef: `reinsApprovalInterrupt` answers are now recorded only for calls of this session that are waiting for approval (an `approval_request` and no decision yet, at most one answer per call), the same check `runLoop` and the server apply. TanStack does not sign generic-interrupt continuations, so a client could copy a valid entry, change its `key`, and get an `approval_decision` written for any id, including one the model had not produced yet; when the model later emitted that id, the call ran without being asked about. Such answers are now dropped with a warning.
- c89523d: A socket block on a client tool (one without `execute`, including an `approval()` deny or a rewrite of a call on TanStack's native approval card) now stops the call: the middleware adds it to the engine's `cancelledToolCallIds` at the `beforeTools` boundary, so the client is never asked to run it. Previously the engine still handed the call to the client, and when the client's result came back it was logged as "Tool call blocked … not executed", replacing what had really happened. If the block cannot be enforced (a middleware placed before reins replaces the engine's cancel set with a copy), the real result is now logged as it came back, followed by a `core.error` (category `tanstack-ai`, not shown to the model) saying the block was not enforced.
- 456cdf2: `TANSTACK_LOSS_MATRIX` now declares every landing `toModelMessages` can report: host extension events under the wildcard key `"ext.*"` (dropped, same convention as `@reinsjs/lowering-pi`), and `core.tools_bound` (dropped as an operational event; it reaches the translator only when a `beforeModel` patch replaces the projected events). Before, both were reported to `onLandings` as dropped but had no entry in the table, so a host checking landings against it saw an undeclared type.
- 2a0f4b2: TanStack's native lazy tools (`lazy: true`) now work within a run. After the model called the discovery tool, the middleware handed the engine its start-of-run tool list again on the next turn, overwriting the engine's updated list: the model never saw the discovered tool, and calling it anyway returned "Unknown tool". The middleware now adds tools the engine brings in mid-run (and drops the discovery tool once the engine does), placing them after the other host tools. The engine's discovery tool is treated as read-only (`risk: "low"`), so `approval()` with its default risk rules no longer asks a human before the model looks tools up.
- fa0e6c9: A reins tool whose `needsApproval` function throws is now handled as in `runLoop`: the call is not executed, the model gets `Approval check failed: <message>`, and a `core.error` (category `host`, `detail.phase: "needsApproval"`) records it for the host. Before, the error escaped `chat()` and left the tool call without a result, which later requests did not repair.

  Client-side reins tools contributed by a socket (no `execute`) are now cancelled through the engine when a socket blocks them, an approval is denied, or the check above fails, like the host's own client tools. Before, only the host's TanStack client tools were recognised, so the engine still handed such a call to the frontend and the result it sent back was then replaced by the block message.

- 237ddd6: An image already in the log whose type is outside `image/jpeg`, `image/png`, `image/gif` and `image/webp` is no longer handed to TanStack AI as is (the provider would reject it on every request). Like the two lowering packages, the adapter puts the core `unsupportedImageText` sentence in its place and records the event `lossy`, declared in `TANSTACK_LOSS_MATRIX`.
- e46e287: `reinsMiddleware()` now checks `capabilities.contextWindow` and `projection.reserveTokens` when it is created, with the same check as `runLoop` (`resolveReserveTokens`), and throws a `RangeError` for a bad window or reserve. Before, the error only surfaced at the first projection, after `tools_bound` and the imported user messages were already in the log, so the session looked interrupted.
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

## 0.5.2

### Patch Changes

- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0

## 0.5.1

### Patch Changes

- c47e62b: The TanStack path neither checks nor loads blobs: an image reference becomes `[image unavailable]` and the user message or tool result is recorded `lossy`, and image references in tool results (from reins tools or `afterTool`) are replaced with that text before they are logged, so this path never writes an unchecked reference (now also declared in `TANSTACK_LOSS_MATRIX`, together with escaped tool results). Use `runLoop` when the model must see referenced images.
- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0

## 0.5.0

### Minor Changes

- f8a3550: A socket pause now records `code` and `note` in `core.run_paused`, same as the default loop; a pause code that does not match `PAUSE_CODE_RE` is dropped and logged as a non-terminal `core.error` (category `input`), and the run still pauses. Fix: once a turn has already paused the run for an approval or a client tool, `onTurnEnd` is no longer asked — a socket's pause or handoff used to append a second end marker after that `core.run_paused`, hiding what the session was waiting for.

### Patch Changes

- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0

## 0.4.1

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1

## 0.4.0

### Minor Changes

- 884c840: Session run status. Every `runLoop` run now starts with `core.tools_bound` (carrying `marksEnd: true`) and ends with exactly one end marker: `core.run_paused` as before, or the new model-invisible `core.run_ended` with `status: "done" | "handoff" | "error"`. `core.run_paused` gains `awaiting` (the pending calls waiting on an approval — with `requestedAt` —, a client tool or a sub-agent) and `stopped: true` for a user stop. A `core.error` the loop retries past, or one recorded for a throwing `pullInput`, gets no `run_ended`; an error that ends the run is written together with its `run_ended`.

  `runStatusOf({ held, lastMarker })` classifies a session as running / paused / done / handoff / error / interrupted / idle / unknown from a lease flag and `lastRunMarker(timeline)`. `@reinsjs/store-pg` adds `pgRunStates(client, sessionIds)`: one SQL statement reads the leases and each session's last marker, so a session list never sees a gap between "lease released" and "outcome written". "Running" is only known for runs started through the server handler with a lease registry (`createAgent` + `pgStores`).

  Log shape changes: on a resumed run `core.tools_bound` now comes before `core.run_resumed` / `core.approval_decision`, and `RunResult.lastSeq` of a done or handoff run points at its `run_ended`. Live streams carry one more event (a `CUSTOM` frame in AG-UI). The TanStack adapter writes `run_ended` too, but its `tools_bound` carries no `marksEnd` and its `run_paused` no `awaiting` / `stopped`. Lowerings drop `run_ended` like other operational events.

  **Rolling upgrade:** `@reinsjs/core` 0.13 and earlier reject sessions that contain `core.run_ended` (unknown event type). Upgrade every instance to the same core version at once, and do not roll back past 0.14 once such sessions exist. Sessions whose last run finished before the upgrade read `unknown`.

### Patch Changes

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0

## 0.3.10

### Patch Changes

- fba2410: "The outcome is unknown" results now end with the time the call started: ` This call started at <ISO UTC with milliseconds>.`, taken from the call's `core.tool_started` event. With identical parameters, the model can only tell what this call created from an earlier object by its creation time, and it had no anchor for that. The time is added only when the tool is known and not replayable (its `tool_started` is written before `execute`); "may have partly taken effect" and "not executed" texts are unchanged.

  `OUTCOME_UNKNOWN_TEXT` remains an exact prefix of the landed text: compare with `startsWith`, not `===`. New exports: `outcomeUnknownText(tool, at)`, `withStartedAt(text, at)` and `toolStartedAt(timeline)`.

- Updated dependencies [fba2410]
  - @reinsjs/core@0.13.0

## 0.3.9

### Patch Changes

- Updated dependencies [e820efb]
  - @reinsjs/core@0.12.0

## 0.3.8

### Patch Changes

- Updated dependencies [b79d193]
  - @reinsjs/core@0.11.0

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

## 0.3.5

### Patch Changes

- 54fed37: Sockets can now see the current tool batch. `TurnContext.batch` (`ToolBatch`) lists the batch's tool calls, the results logged so far (in `beforeTool`, only those of earlier calls), the ids left waiting for approval, a client result or a paused sub-agent, and `resumed` when the batch is one a previous run left unfinished. It is one object updated in place during the turn. core also exports `ToolResultEvent` and `toolBatchOf(timeline, pending)`, which locates the batch of leftover calls. **`batch` is a required field**: a host that builds `TurnContext` objects itself (for example in socket unit tests) or runs its own copy of `runLoop` must fill it.

  brain adds two opt-in sockets. `haltOnFailure({ counts?, applies? })` holds back the later calls of a batch once an earlier one failed or is still waiting: each gets an error result naming that call, and nothing runs. Register it first. `stopAfter({ tools })` ends the run (`done`) at the end of a turn in which the model successfully called one of `tools`, when nothing else in the batch failed or is pending. A batch resumed after an approval also ends the run, unless the resumed run brought new user input. Register it after `handoff()` and before `compact()` / `budget()`.

  adapter-tanstack-ai fills `ctx.batch`. Because the engine checks a whole batch before running any of it, `beforeTool` sees no results from the same batch and `held` stays empty. A resumed batch gets no `onTurnEnd` on this path.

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

- 14345eb: Every user-facing runtime string is now English. This covers thrown error messages (construction-time validation, store and registry errors, HTTP 4xx bodies), `warn()` output from the brain modules and the server, the text the model sees in error tool results (`Unknown tool: …`, `Tool call blocked: …`, `Invalid arguments: …`, `Approval denied…`, `Approval expired…`), the `note` / `when` fields of every lowering loss matrix and landing, the placeholder text for content a wire protocol cannot carry, the conformance suites exported from `@reinsjs/core/testing`, and the `@reinsjs/eval` report and gate output. Previously these were Chinese while the READMEs and model-facing prompts were English, which left a non-Chinese-speaking host with unreadable diagnostics.

  Nothing changes structurally: same errors, same codes, same warning points, same landing kinds. Hosts that match on the text of a message or a landing note (rather than on its error code or `landing` value) need to update those matches.

### Patch Changes

- a082a0c: `tool_reference` content parts (new in `@reinsjs/core`) are rendered as text when translating to TanStack messages and tool results; capabilities report `deferredTools: false`.

  `capabilities.deferredTools` is forced to `false` on this path even when the host passes `true`: TanStack's adapter decides how tools reach the provider, so there is no place for `defer_loading` / `tool_reference` and `BeforeModelPatch.deferredTools` is not read; `lazyTools()` always takes its filtering path here. `approval({ ttlMs })` is verified to work on this path (the engine re-enters the `beforeTools` boundary after an interrupt is resolved), with a test locking the event sequence.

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
