# @reinsjs/core

## 0.29.0

### Minor Changes

- 20cbf24: A note the model pins is shown to it once, not twice. The text used to appear in the `pin` call and again right after the tool results as a message in the user position, which could read like something the user had just said. While the call is still in view the model now reads the note only there; once a compaction folds the call, the note appears after the summary as before, with the same id.

  - The event log, `ctx.events` and your UI are unchanged: the second copy is dropped just before the view goes to the lowering. Notes pinned by the host and notes carried into a new session by `handoff` have no call in view and are shown as before. So are notes pinned before `@reinsjs/brain` 0.21: their id appears only on the note itself.
  - Context estimates (`ctx.budget.contextTokens`, the threshold fallback, `budget_usage.contextEstimate`) count the note once too.
  - New exports: `outgoingView(events, omitted)` returns what the lowering is given, and `withoutRepeats(events)` is the part that drops repeated notes. If you rebuild a past request from `replayTurns`, use `outgoingView(turn.visible, omittedMediaOf(eventsUpToThatRequest))` where you called `omitMedia`.
  - After upgrading, a live session that has pinned notes and not compacted since misses its prompt cache once.

## 0.28.0

### Minor Changes

- 57cd3cc: `compact()`: new rules that describe the situation instead of giving orders, no more `keep`, and the model can bring back its own replies. **Upgrade both packages together**: `@reinsjs/brain` depends on this exact `@reinsjs/core`, so a host that also depends on core directly and upgrades only brain ends up with two copies, and the old one does not provide `socketNames`.

  - **The list under a summary now covers the conversation, not just the user's side**: every folded user message plus the model's reply right before it, oldest first. `recall({ seq })` accepts any of the model's own text as well (thinking is still refused). When a user had accepted an approach with "go with the second one", the approach itself used to be unreachable after a compaction: 0 of 15 runs followed it before, 15 of 15 now.
  - **The rules, both tool descriptions, their parameters, the list heading and the result text are rewritten.** They follow what is actually installed: no usage readings are mentioned without `perception()`, no mechanical cutting without a threshold fallback, no bringing back with `recall: false`, no list with `manifest: false`. The system prompt and tool table therefore change: a live session misses its prompt cache once, and a session paused for approval follows the usual configuration-drift rules when it resumes.
  - **`keep` is gone from the `compact` parameters.** It promised facts would "survive verbatim", but was only appended to the summary and folded again by the next compaction. If a model still sends it, whatever the summary does not already contain is added below the summary, so nothing is lost. If you write your own compaction rules, drop the sentences that ask the model to fill `keep`.
  - `@reinsjs/core`: `SocketSetup.socketNames` lists every named socket of the run, including ones registered later. It is required, which only affects code that builds a `SocketSetup` itself (tests, mostly).
  - **Breaking** in `@reinsjs/brain`:
    - `manifest.userText` is removed; the conversation is always listed in full. `manifest: false` still turns both lists off.
    - `compactRules()` and `compactToolDescription()` take `manifest` (boolean) instead of `userText`; `compactRules()` also takes `perception`. `recallToolDescription()` is replaced by the constant `RECALL_TOOL_DESCRIPTION`, and `recallTool()` takes no argument.
    - `foldedUserMessages`, `renderFoldedUserMessages`, `FoldedUserMessage` and `USER_MANIFEST_HEADING(_NO_RECALL)` become `foldedConversation`, `renderFoldedConversation`, `FoldedMessage` and `CONVERSATION_HEADING(_NO_RECALL)`.
    - Removed: `MEDIA_MANIFEST_HEADING(_NO_RECALL)`, `DEFAULT_MANIFEST_USER_TEXT`, `COMPACT_REQUEST_RULE(_NO_FALLBACK)`, `compactRecallRule`, `compactNoRecallRule`, `COMPACT_RECALL_RULE`, `COMPACT_NO_RECALL_RULE`. The rules are now whole paragraphs and can no longer be assembled line by line.
    - `CompactArgs.keep` is removed; in `CompactPlan`, and in the arguments of `renderCompactionSummary`, `media` and `users` are merged into `messages`.
  - Existing logs read as before; summaries already written are not rewritten.

- a125d0b: Notes the model pins carry an id, and the model can remove them. **Upgrade these five packages together**: with only `@reinsjs/brain` upgraded, the model is told its notes have ids it cannot see.

  - The model sees its own pinned notes as `<system_note kind="pin" id="1">`. `pin({ text, replaces: 1 })` replaces a note by id instead of by its exact old text, and `pin({ remove: 1 })` removes one, which was not possible before. Notes pinned by the host have no id and can be neither replaced nor removed. Ids count up within a session, are never reused, and travel through `handoff`.
  - The `pin` rules, tool description, parameters and results are rewritten: they describe what a pinned note is and what happens around it rather than give orders. The system prompt and tool table therefore change: a live session misses its prompt cache once, and a session paused for approval follows the usual configuration-drift rules when it resumes.
  - Notes pinned before the upgrade can still be replaced and removed; they show the `seq` of their event as their id.
  - `@reinsjs/core`: new optional fields `SystemNotePayload.pinId` and `ToolResultPayload.supersedes` (a removal is recorded on the result of the call that made it), and `pinIdOf(event)` to read an id. `supersededIds` now covers removals too: use it to tell which notes are no longer in effect. No schema version changes.
  - **Breaking** for hosts that write their own lowering: `systemNoteFrame` (re-exported as `framedSystemNote` by `@reinsjs/lowering-pi` and `@reinsjs/adapter-tanstack-ai`) takes the `core.system_note` event as its first argument instead of the kind.
  - **Breaking** in `@reinsjs/brain`: `pinToolDescription(max)`, `PIN_INPUT_SCHEMA` and `findModelPin` are removed (use `PIN_TOOL_DESCRIPTION`, `pinInputSchema(500)` and `pinIdOf`). `parsePinArgs(raw)` checks only the shape and returns `{ text, replaces? }` or `{ remove }`; the length limit is checked when the note is pinned.

## 0.27.0

### Minor Changes

- 1dc1dbc: `ToRequestInput` gains optional `rootEventId`: the id of the first event in the session log. `runLoop` passes it on every request. It stays the same across runs and after compaction, a forked session shares it with its parent, and a new session has its own — so a lowering layer can use it to tell which requests share a prefix. The model does not see it. `digestText`, the synchronous hash core already used for thinking history, is now exported.

## 0.26.0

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

- 96be4e5: `memory()` no longer lets the model overwrite changes it has not seen.

  If the user (or another session) edited a memory file after the model last saw it, `create` over that file, `insert` by line number and `delete` used to work from the outdated copy and silently lose the edit. The tool now checks which version the model last saw — viewed, shown in full in the memory index, or written by itself — and when it is not the current one, changes nothing and returns the current content with the error, so the model can redo the change in its next step. Deleting a directory names the files that changed or were never seen and lists what is in it, changed files in full; deleting it again goes through. The check is derived from the session log, so it holds across restarts, and it has no switch. System prompt and tool description are unchanged.

  `create` and `delete` also go through `MemoryStore.writeIf` now, and `core.memory_op` gains optional `digest` and `baseDigest`. A refused command logs a `memory_op` with `op: "view"`, because its content was shown to the model.

  A `pins()` snapshot may return `{ text, meta }` to record extra data on the note.

  **Breaking**

  - `MemoryOutcome.op` (returned by `executeMemoryCommand`) is now `ops`, an array that can also be present on errors.
  - With `haltOnFailure()`, a refused memory write counts as a failure, like a conflict already did.

## 0.25.0

### Minor Changes

- 37b32e9: Switching to DeepSeek's Anthropic-compatible endpoint in the middle of a tool exchange no longer fails. The endpoint answers 400 (`content[].thinking … must be passed back`) when an assistant message in the current exchange has no thinking block and the tool call was issued by another model, for example when a host falls back to DeepSeek after its main model failed between a tool result and the answer. On `https://api.deepseek.com`, both `@reinsjs/lowering-fetch` and `@reinsjs/lowering-pi` now put an empty thinking block in front of every assistant message that has none. Existing sessions on this endpoint that contain such messages miss the prompt cache once. Other endpoints, including relays in front of DeepSeek, are unaffected. `@reinsjs/core` exports the two address checks the layers share (`isDeepSeekOfficialBase`, `requiresThinkingInHistory`).
- 67d703c: Tool calls whose arguments are not a JSON object are no longer executed, and a run reads only new events after its first read.

  - **Malformed or cut-off arguments.** When a call's arguments cannot be parsed into an object, `args` is the raw text (a string). Such a call used to reach `beforeTool`, approval, `validate` and `execute` unless it was the last block of a response that hit the length limit. It now gets an error result (`MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT`, exported) before any of them, for client tools too; other calls in the batch run as usual and the model gets a turn to send it again. If you repaired string arguments in `beforeTool` or `validate`, that code no longer runs. `null`, arrays and objects of the wrong shape still go to `validate`. With `haltOnFailure()`, the calls after it in the batch are held back, as after any failed call. A call like this left waiting for approval by an earlier version is closed the same way on the next run.
  - **Incremental reads.** `runLoop` reads the whole log once per run and then only what was added (`fromSeq`). On a 20,000-event SQLite session this cut the per-turn overhead from about 57 ms to 6 ms when most of the history is folded. Event objects in `ctx.timeline`, `ctx.events` and `pullInput`'s `timeline` are now shared by all turns of a run: do not modify them in place. Tools are unaffected: `validate` and `execute` get their own copy of the arguments. The log itself is unaffected.
  - **Damaged images.** The placeholder for an image the provider could not read now says that bringing the original back will not help. Models on DeepSeek used to fetch it again in about a third of runs; with the new wording, none of 30 did. The placeholder is rendered on the fly, so existing sessions pick it up and miss the prompt cache once at that point.

## 0.24.0

### Minor Changes

- 6ce9cf9: Folded tool results that carry images, video or audio are no longer listed as `0 chars`. After a compaction (the model's own or the threshold fallback), a screenshot tool's result used to read `- seq 2 browser_screenshot({"page":1}) — 0 chars`, which looks like an empty result; it now reads `— 1 image (image/png)`, or `— 120 chars, 1 image (image/png)` when there is text too. Results without media are listed exactly as before, and summaries already in the log are not rewritten.

  `FoldedToolResult` gains an optional `media` field (absent when there is none). New exports: `mediaOf`, `describeMedia`, `fmtChars` and the `FoldedMediaItem` type.

- 2c8acdc: A request rejected because of its images (too many, too large, the body too big, or one of them damaged) no longer leaves the session stuck. The log only grows, so every later run used to send the same images and be rejected again. The loop now takes media out of the model's view and asks again: a damaged image alone when the provider says which one it is, otherwise the media that arrived since the last model output; for a limit, the older ones first, keeping the latest 10, then all of them. These extra requests are outside `retry.maxAttempts` and happen only when no output has landed. There is no switch: it acts only where the run was about to end with `error`.

  Each step is logged as a new model-invisible event, `core.media_omitted`, so later turns, runs and forks start from the reduced view. The model sees a placeholder naming the `seq` and, when the message had several, which media item it was, and whether it is damaged; `recall({ seq, media })` brings one back. New `mediaPartsOf(content)` is the shared numbering.

  **Rollback:** a session that contains `core.media_omitted` cannot be read by earlier versions. Upgrade every instance together and do not roll back.

  New: `LoweringOutcome.rejected`, `rejectedMedia` and `MediaRejection` (a custom lowering can set it, or put `rejected` on the error it throws; a plain 413 is recognized without it), `omittedMediaOf`, `omitMedia`, `omissionAwareEstimate`, `MEDIA_KEEP_ON_REJECTION`, `MediaOmittedPayload`. Code that rebuilds a past request from the log should apply `omitMedia` before `hydrateImageRefs`. An exhaustive `switch` over `CoreEvent` needs a case for the new type.

- d60abbd: Sessions on Claude 5.6 and Fable 5.2 no longer fail after their history changes. These models answer 400 to a thinking block when the system prompt, the tools or any earlier message differs from when it was produced, so compaction, truncation, removed media, an edited system prompt or a new tool ended the session for good. Thinking events now record a digest of the history they came from, and blocks that no longer match are left out of the request and declared as dropped. Text, tool calls and results are still sent. It applies to Claude 5.5 and later; thinking logged by earlier versions has no digest and is left out once on those models. If your gateway renames the model, set `bindsThinkingToHistory` (fetch: under `anthropic`; pi: next to `baseUrl`).

### Patch Changes

- 002ba36: Document `delegateModel` in `UserMessagePayload.meta` (written by brain's `delegate` when a model was picked). No behavior change.
- a8138a4: An image with the wrong type label is sent with the right one. Claude rejects a PNG labelled `image/jpeg`, and since the log only grows, that one image failed every later request. The type is now read from the first bytes (new `sniffImageMime` in core) when the request is built; the log is not changed, and images whose bytes are not recognized go out as before.

## 0.23.0

### Minor Changes

- adbbde0: **Behavior change:** after a call the host approved (through `decisions`) actually runs, the loop now adds a model-visible note right after its result, in the same write: `This "send_email" call ran after it was approved by u-wang.` Until now the model saw only "call → result", the same as a call that never needed approval, and when asked who approved it, it usually said nobody had and apologised.

  - New `LoopConfig.announceApprovals` (default on). With it off, the note is not written; `approval_decision` is recorded as before. It only affects calls run afterwards — notes already in the log stay visible.
  - The note is a `core.system_note` (`kind: "host"`, `actor: "host"`, `parentId` = the call) with `meta.approval: { toolCallId, by }` (the raw `by`, never sent to the model). After an approved resume there is one more event than before, so `lastSeq` and event counts shift by one per approved call. If your UI shows `system_note` events, you can recognise this one by `meta.approval`.
  - `by` is shown to the model only when it looks like an identifier: it starts with a letter or digit and has only letters, digits and `._@:+-`, at most 32 characters. Anything else gives the note without a name (`…call ran after it was approved.`). Don't put a value you need to hide from the model in `by`.
  - Only calls that started running get the note (success, a thrown error, an `afterTool` failure, or being cut off mid-run). Denied calls, expired approvals, blocked or unknown tools, invalid arguments, client tools and "outcome unknown" results don't. The TanStack adapter does not write it (its approvals carry no approver).

  New `utcMinuteOf`, `presentUserMessage` and `PresentUserMessageOptions`: user messages now get the time they entered the conversation in front of them (see the `@reinsjs/lowering-fetch` / `@reinsjs/lowering-pi` entries). A lowering of your own that renders user messages should call `presentUserMessage` instead of `presentParts` to show it.

## 0.22.0

### Minor Changes

- cd4a54e: **Breaking (types only):** brain modules can now tell whether the projection chain really cuts old turns.

  - `ProjectionStrategy.enforcesTarget?: boolean` — a strategy that trims the view back under `contextLimit − reserveTokens` declares it. `budgetTruncate()` sets `true`. If you wrap `budgetTruncate` in a strategy of your own, copy `enforcesTarget: true` onto the wrapper, or brain modules stop telling the model that old turns are cut automatically. Strategies are recognised by this flag only, never by name.
  - `chainEnforcesTarget(strategies?)` — whether any strategy in a chain declares it (`true` for the default chain, and when `strategies` is omitted).
  - `ProjectionStats.autoTruncates`, `TurnContext.budget.autoTruncates` and `SocketSetup.autoTruncates` (all required) carry that answer each turn and for the whole run. `targetTokens` is still given when nothing enforces it.

  Code that builds a `TurnContext` or `SocketSetup` by hand (test fixtures, custom loops) must add `autoTruncates`; the compiler will point at each place. Nothing changes for hosts on the default projection chain.

- a24e2d7: **Breaking:** the `system_note` kind for something the harness asks the model to do is now `request` (it was `budget`).

  - `SystemNotePayload.kind` is `"perception" | "pin" | "request" | "host"` for new notes. `"budget"` stays in the type only for logs written before this release: those notes are read and sent exactly as logged (`<system_note kind="budget">`), with no migration and no schema version bump.
  - Host input (`input`, `pullInput`, `handler.submit`) no longer accepts `kind: "budget"`: at the start of a run and in `submit` it throws `RangeError` (`payload.kind must be perception, pin, request or host, got budget`), mid-run it ends the run with `core.error(input)`, as for any other malformed draft. Notes a Socket emits through `ctx.emit` are not checked, as before.
  - `systemNoteFrame` is now the one way a note's text is tagged in either role — see the `@reinsjs/lowering-fetch` / `@reinsjs/lowering-pi` entries.

  If you wrote `kind: "budget"` notes, write `request` (or `host`). If you recognised compaction requests by `payload.kind === "budget"`, look at `payload.meta.compactRequest` instead. Pause reasons named `budget` (`PauseReason`, `run_paused.reason`, `reins.budget`) are run budgets and do not change.

- 3e86826: **Breaking:** sub-agent pause bubbling is removed with `asTool`. Gone: `subagentPause`, `isSubagentPause`, `SubagentPause`, `SubagentPauseDetail`, `SubagentInterruption` (and `Interruption` kind `"subagent"`), `subagentPauseDetailOf`, `pausedSubagentsOf`, `awaitsExternalAnswer`, `PausedSubagent`, `RunPausedPayload.subagents`, `RunStatus.paused.subagents`, `ToolContext.spend`, `ToolContext.decisions` and `ApprovalDecisionInput.sessionId`. `awaitingOf` no longer takes `interruptions`; `assertDecisionsAwaitApproval` no longer takes `sessionId`.

  A decision that carries a `sessionId` key is now rejected (`RunStateError`, `unknown_tool_call`) instead of being forwarded: read as a decision for this session, it could approve the wrong call.

  Sessions written before this release still read. A pause listing an `awaiting` entry of `kind: "subagent"` is returned as recorded, and the session counts as waiting: `submit` does not wake it; a new message or a stop closes the old call (with the tool gone it lands as "outcome unknown"), and resuming with that pause's old `state` answers `config_mismatch` — so an approval card shown for another call of such a pause cannot be answered either: send a message, and the call asks for approval again with a fresh state. An old `run_paused.subagents` field is ignored — a malformed one no longer makes the whole pause read as `unknown`. A run that reuses the previous pause's state (aborted while starting) no longer carries old sub-agent entries into the new pause.

- 348fb30: Whether a failed model call is worth retrying is now said by the lowering, not guessed from its error text. `LoweringOutcome` gains an optional `retryable` (meaningful only with `stopReason: "error"`): `true` for a transient failure, `false` for a permanent one, left out when the lowering can't tell. `isTransientFailure` decides by it alone when it is present (the outcome form of `ModelCallFailure` carries it); without it the status-code and wording fallback works as before, for third-party lowerings and upstream errors passed through. The rule that a retry never happens once the attempt has written model output still comes first. The fallback no longer recognises reins' own "stream ended before …" wordings — the bundled lowerings report those structurally now; a custom lowering that relied on that exact wording should set `retryable: true`.

  A replayable tool cut off by an abort no longer records `Tool execution failed`. Cut off by a stop (`RunStop`), it records the stop's "interrupted while this call was in progress" text for that stop source, in place; cut off by any other abort (lost lease, disconnect), it records nothing — the call stays pending, the run pauses, and the next run replays it, as for every other call the batch didn't finish. What the tool emitted before throwing is still written.

  `TranscriptRunEnd` for a stopped run carries `stoppedBy` (who stopped it), read the same way as `runStatusOf`.

  The `@reinsjs/core/testing` session-search suite's titles and failure messages are now in English.

- 3eca307: Stops now record who stopped the run. `RunStop` takes `"user"` (default), `"host"` (closing calls left by an interrupted run), `"parent"` (the session that started this one stopped it) or `"cascade"` (stopped together with the session that started it); any other value throws a `RangeError`. A stop writes `stoppedBy` on `core.run_paused`, and `runStatusOf` returns it on stopped pauses — older events without the field read as `"host"` when their note is the host's closing note and `"user"` otherwise. `stopTextsOf` gives the `"parent"` stop its own wording ("the session that started this task stopped it …"); `"cascade"` uses the user-stop wording. New exports: `StopBy`, `STOP_BY`, `stopByOf`, `PARENT_STOPPED_NOT_EXECUTED_TEXT`, `PARENT_STOPPED_IN_PROGRESS_TEXT`.
- 6a29ba5: **Breaking:** trust channel — every piece of text the model sees is now framed by who wrote it, and the frames are sealed.

  - **Per-part trust.** `TextPart` takes an optional `trust`. An event's `trust` is always the weakest of the writer's trust and its text parts, and parts more trusted than that carry `trust` explicitly (`normalizeTrust`; `createEvent` applies it to `core.user_message` and `core.tool_result`). Code that reads only the event's `trust` therefore always sees the most cautious level. Tool output is capped at the tool's grant once, at the boundary (`settleToolOutput` = `capTrust` + `normalizeTrust`); a part that does not set `trust` inherits the cap, so a `resultTrust: "system"` tool must mark external text `trust: "untrusted"` itself. `toModelOutput` output now goes through the same shape check as `execute` results. Invalid `trust` values on input drafts are rejected; on tool output they turn the result into JSON text like other malformed parts.
  - **Looks follow trust, through one function** (`presentParts`, `presentNote`, `presentCompaction`, `systemNoteFrame`): principal is unframed; system is `<system_note>` in the user position and unframed in a tool result; model text is in `<relayed-XXXXXXXX source="…">`; untrusted text is in `<untrusted-XXXXXXXX source="…">`. `source` is `tool:<name>` for tool results and `you` for text the model itself wrote that comes back to it (its own pins, including those a handoff carries over, and a handoff summary or trigger message the model wrote) — otherwise the event's `provenance.source`, then its actor (`frameSourceOf`). The 8-hex suffix is derived from the event id (`frameSuffixOf`), so content cannot guess its own closing tag, and the same event renders identically every time. **Every `newId` you pass (`LoopConfig.newId` and friends) must carry unpredictable randomness** in production. Compaction summaries keep their look (only untrusted ones are framed).
  - **Framework results are system.** Results the loop writes itself (stopped, interrupted, outcome unknown, blocked by a Socket, unknown tool, approval check failed, not available on resume) are `trust: "system"`; `Approval denied: <reason>` is `principal`. Tool names the model supplied are echoed quoted and truncated (`quoteToolName`), so `Unknown tool: nope` is now `Unknown tool: "nope"`. `Invalid arguments` / `Tool execution failed` stay untrusted.
  - **Handoff reuses the trigger message by reference.** `HandoffIntent.triggerEventId` names the old session's `user_message`; the new session copies its text parts (with their trust) and its actor / trust, under `provenance: { source: "handoff.reused", ref: <original event id> }` (`HANDOFF_REUSED_SOURCE`; it used to be `"handoff"`). The separate source keeps a reused message from being labelled `you`: a branch that hands off reuses the task its main session wrote, which is also `actor: "model"`. Without it the trigger message is the decider's own words — with `by: "host"` that means system trust, so pass the id when you reuse someone else's message.
  - `core.user_message` / `core.tool_result` are now **v3**: reading v1 / v2 strips any `trust` field left on old text parts. Older instances refuse v3 events (`future_version`), so upgrade every instance that shares a store together.
  - Removed (no aliases): `markUntrusted`, `markUntrustedText`, `escapeUntrustedText`, `untrustedOpenTag`, `UNTRUSTED_CLOSE_TAG`, `UNTRUSTED_TAG`, `untrustedSourceOf`, `needsUntrustedMark`. New: `TRUST_RANK`, `weakerTrust`, `partTrustOf`, `normalizeTrust`, `capTrust`, `textOfParts`, `settleToolOutput`, `quoteToolName`, `presentParts`, `presentNote`, `presentCompaction`, `systemNoteFrame`, `frameSuffixOf`, `frameSourceOf`, `FRAME_ESCAPED_NOTE`, `NOT_SYSTEM_TRUSTED_NOTE`.

  Every session's prompt-cache prefix is invalidated once after upgrading.

### Patch Changes

- be19570: The fallback summary that `budgetTruncate` writes when it cuts the oldest turns no longer quotes the removed user messages. It used to copy the first 120 characters of each one into a system-trust summary, so a branch reply (untrusted) or a message written for the user by the model or host reached the model as the harness's own words, outside the `<untrusted>` wrapper. It now lists their seqs instead (`User messages that were removed (still in the session log, by seq): …`); the messages stay in the log and `recall` brings them back. Earlier summaries are still carried over verbatim, and the new summary's `trust` is now the weakest among `system` and the summaries it carries — after folding a summary written by the model through `compact`, the new one is recorded with `actor: "system"`, `trust: "model"`. This applies with a custom `summarize` too.

## 0.21.0

### Minor Changes

- ce6ff26: `ToolBatch` gains a required `events` field: everything the current batch has written to the log so far apart from the model output itself — tool results, approval requests, `core.tool_started`, the "not executed" receipt of a cut-off call, and what sockets emitted (pins, memory ops, errors) — in log order, updated as it lands. `ctx.events` and `ctx.timeline` are snapshots taken at the start of the turn, so before this a socket could not see a pin written by an earlier call of the same batch.

  The batch starts when the model output is complete (for a resumed batch, before its calls run; for a batch whose last results arrived through `input`, before its `onTurnEnd`), so notes injected in `beforeModel` are not in it — they are already in `ctx.events`. It is empty in `beforeModel`. Only tool activity and socket traces are guaranteed to be in it; whether bookkeeping events (`budget_usage`, `run_resumed`, `approval_decision`) appear is not, and differs between `runLoop` and the TanStack adapter.

  Breaking for code that builds a `ToolBatch` or `TurnContext` itself (a copied older `runLoop`, hand-made test contexts): add `events: []` and fill it the same way, or the code no longer type-checks. Brain modules tolerate a missing `events` at run time.

- 682c8d1: `MemoryStore` gains an optional `writeIf(path, expected, content)`: a compare-and-set that writes `content` (or deletes the file when `content` is `null`) only while the file still holds `expected` (`null` means missing; `""` means present and empty) and returns whether it did. `InMemoryMemoryStore` implements it. The `MemoryStore` conformance suite in `@reinsjs/core/testing` has a new `writeIf` group (it runs only when the store has the method), including two concurrent calls with the same `expected`, of which exactly one may succeed. Stores without the method keep working.
- a032c3f: Keyword search across sessions. `searchSessionEvents(log, { sessionIds, query, after?, maxHits?, scanBudget?, signal? })` returns, newest first, the positions (`{ sessionId, seq, at }`) of user messages, assistant replies and handoff summaries (`SEARCH_EVENT_TYPES`) whose text contains `query`, matched as a substring that ignores ASCII letter case only. It stops after `maxHits` hits (default 30) or `scanBudget` candidate records (default 2,000) and says honestly whether it reached the end (`exhausted`); `next` continues from the last record it checked. Invalid input (more than 5,000 sessions, a malformed `after`, an invalid query) throws `StoreError("invalid_argument")`. It reads every listed session in full, so use it with the in-memory log or small stores; `@reinsjs/store-pg` and `@reinsjs/store-sqlite` ship SQL versions with identical results.

  The rule pieces are exported so a host's own search box matches what the agent sees: `sessionSearchQueryProblem` (1–200 characters, trimmed, no control characters or unpaired surrogates), `queryMatchIndex` / `textMatchesQuery`, `searchSnippetOf`, `searchHitOf` (does one raw row count as a hit), `sessionSearchLikePattern` (the SQL pre-filter pattern) and `scanSessionSearch` (the shared scan loop for writing a version for another store). `@reinsjs/core/testing` adds `sessionSearchConformance` and its fixture.

- d73a8f5: A paused sub-agent no longer blocks waking its parent unless it is actually waiting for an answer from outside. `run_paused.awaiting` now lists a `subagent` entry only when the sub-agent — or one nested inside it — is waiting for an approval or a client tool (new `awaitsExternalAnswer(interruption)`). A sub-agent that paused because the parent was aborted (for any reason other than a stop), because it ran out of `budget` / `maxTurns`, or because one of its sockets paused it, still bubbles up and pauses the parent, but leaves `awaiting` empty: the session can be woken like any other budget / host pause (for example `submit` with `wake: "always"`), and the next run replays the call so the tool resumes the child. `RunResult.interruptions` and the parent's `reason` are unchanged.

  Such sub-agents are listed in a new optional `run_paused.subagents` field (also `RunStatus.paused.subagents`): `{ toolCallId, childSessionId, reason, code?, note? }`, where `code` / `note` are the child's own pause code and note (looked up through nested sub-agents). The parent's own `code` / `note` still describe only the parent's reason. A `run_paused` whose `subagents` field is present but malformed reads as `unknown`, like the other fields.

  A `subagentPause` whose `interruptions` array is empty is treated as waiting (fail-closed), so a host tool that wraps something waiting for its own reply is not re-run by a wake. **Check your own tools:** one that returns `subagentPause({ interruptions: [{ kind: "host", ... }] })` to mean "waiting for an external system's reply" is now treated as not waiting — the session can be woken and, if the tool is `replayable`, the call runs again. Switch such tools to `interruptions: []` (or an `approval` / `client_tool` interruption).

  `awaitsExternalAnswer`, `subagentPauseDetailOf` and `pausedSubagentsOf` are exported alongside the other pause helpers.

  Sessions paused before this release keep their old `awaiting` entries: a parent whose `awaiting` holds a sub-agent entry for a budget or host pause still cannot be woken by `submit`; run it once with `agent.run` or an HTTP POST, and later pauses follow the new rule.

- dabb910: `UserMessagePayload` gains an optional `meta?: Record<string, unknown>` — a read-side record from whoever wrote the message, like `ToolCallPayload.meta`. It never reaches the model: both lowerings, `transcriptOf` and handoff read only `content`, and HTTP input is rebuilt by the server so clients cannot set it. `asTool` uses it to record which parent call delegated a task. No schema version bump.

### Patch Changes

- c16a1d3: The last tool call of a model response is now written together with its "not executed" result when the response did not finish normally, so a failed write or a crashed process can no longer leave a possibly cut-off call pending for the next run to execute.

  - `runLoop` holds back the most recent `core.tool_call` while the response streams and writes it once more output follows (it is complete) or the stream ends. On a normal end it is written alone, before `afterModel`. When the response ends with `length`, `aborted`, `error`, or the stream throws, the call and its error result go into one append: `OUTPUT_LIMIT_NOT_EXECUTED_TEXT` for `length`, `MODEL_INTERRUPTED_NOT_EXECUTED_TEXT` for an abort (the "not executed" stop text when the user stopped the run, written in that same append rather than by the stop clean-up), `MODEL_FAILED_NOT_EXECUTED_TEXT` for a failure (in the same append as `core.error` and `run_ended`). Either both are in the log or neither is.
  - The output-limit result now sits right after its call, before anything `afterModel` leaves, instead of at the start of the tool batch. It is also in `ctx.batch.results` by the time `afterModel` runs.
  - A response shaped `[tool call A, text]` that ends with `length` now runs A as usual: output after a call means the call is complete. Only a call that is the very last block of the response is dropped.
  - Calls that already got their result this way are skipped when an `afterModel` failure or an abort settles the rest of the response, so no call gets two results.
  - Retry rule, one case more conservative: if writing the first tool call of an attempt fails (a log write error is treated like a stream error), that attempt now counts as having produced output and is not retried; the run ends with an error and the call is written with `MODEL_FAILED_NOT_EXECUTED_TEXT`. Previously that attempt counted as empty and could be retried.

- 9e6d1fa: Three fixes around state transitions in `runLoop`, plus fewer history reads at run start.

  - A stop (or any abort) that arrives while the loop is writing a non-replayable tool's `core.tool_started` marker no longer lets the tool run: the loop checks the signal again right after the marker is written. On a user stop the call is settled as "not executed" even though the marker is in the log; on any other abort the call stays pending and the next run settles it as "outcome unknown", as before.
  - Tools executed while finishing a resumed batch (for example after an approval) now count toward `ctx.budget.toolCalls`, so `onTurnEnd` sees the real per-run total.
  - When a run's `input` fills in the last missing results of the previous batch (client tool results), the loop now gives that batch its `onTurnEnd` before asking the model, with `ctx.batch.resumed === true` and the batch's calls and results preset. Sockets such as `stopAfter` and `handoff` can end the run there instead of costing one more model request. `pullInput` is not called in that step. A user stop (`RunStop`) that arrives before it pauses the run without calling `onTurnEnd`; any other abort (a dropped connection, a lost lease) still lets that `onTurnEnd` run, as it does for a resumed batch whose calls all have results, and the run pauses afterwards unless a socket ended it. An abort that lands while the run is still starting up, before its `core.tools_bound` marker is written, skips that step and pauses the run, so every run that ends with `run_ended` still starts with `tools_bound`. Partial fills behave as before. If the process dies after the filled-in results are written but before that step, the next run does not finish the batch and asks the model as before.
  - Starting a run reads the full session history one time fewer (two times fewer when resuming): resume validation and the `tools_bound` comparison reuse the timeline read at start.

## 0.20.0

### Minor Changes

- 5af71a5: core: `forkPointOf(timeline, toolCallId)` returns the seq of the last event before the model turn that made that call — where to fork a session so the branch has everything the model saw but not the call itself or the other calls of that turn. Takes raw rows as `EventLog.read` yields them; relies on a turn's model output being contiguous in the log, which `runLoop` guarantees.

  brain: new opt-in module `forks({ dispatch })` lets the model hand a task to a branch of itself that works in parallel. `fork({ task })` copies the session up to `forkPointOf`, writes the task into the branch (`actor: "model"`, `provenance.source: "fork.task"`) and asks your `dispatch` to start a run on it; `fork_send({ branch, message })` asks `dispatch` to deliver more instructions to a branch this session started. You run branches (same agent definition, same `EventLog` / `BlobStore` / registry) and deliver the branch's final reply back with `branchReplyOf` + `branchReplyDraft` — an `untrusted` `user_message` with `provenance: { source: "fork.reply", ref: "<branch>#<seq>" }` — through in-process input only (`runLoop` / `agent.run`, `pullInput`, `agent.submit`): sent over HTTP it would be rebuilt as the user's own message. `dispatch` must be idempotent by `deliveryId` (both tools are replayable). `forkMessagesOf` rebuilds the `fork_send` messages from the main session's log for recovery after a crash, and `forkTaskOf` tells a branch from other sessions. Branches cannot fork; the TanStack AI adapter path is refused at run time. The README has the full host wiring for `createAgent` / the server handler.

- bb17775: server: `handler.submit({ sessionId, drafts, wake?, principal?, request?, waitUntil? })` — in-process delivery for hosts behind the handler. Your drafts (`core.user_message`, `core.system_note`, `ext.*`) keep the shell fields you give them, take the same run slot, lease and `onEvent` as HTTP runs, and reach a run already going before its next model call. Each draft needs `provenance: { source, ref }`; that identity is checked against the target session's timeline while the session is held, so resubmitting is safe. Outcomes: `queued` (with `written`), `started` (with `written` and `done`), `recorded`, `busy` (`other_instance` / `unavailable`). `wake` (`"auto"` default, `"always"`, `"never"`) decides whether a run starts; a session waiting for approval, a client tool or a sub-agent is never woken, and a stop always wins. Drafts left in the mailbox when a run ends start a follow-up run in the same slot or are written without a run — they are not dropped (HTTP mid-run messages still are). New exports: `SubmitInput`, `SubmitOutcome`, `WakePolicy`, `SlotOrigin`, `AgentHandlerWithSubmit`, `IN_PROCESS_REQUEST_URL`. See "In-process delivery" in the server README.

  agent: `Agent.submit` forwards to the handler's `submit`.

  core: `checkPulledDrafts(value, registry, label?)` is exported; `PullInputContext` has `timeline` (the session as read for this turn, before the pull); new `lastModelOutputSeq` and `needsTurn`; `draftShellProblem` is exported, and `input` / `pullInput` drafts now have their shell fields checked (`trust`, `parentId`, `provenance`, `replay`) with the same rules the log applies on read — a bad value used to be written and then make every later read of the session fail.

  Compatibility:

  - Compile time: `Agent.submit` and `EventObserverInput.origin` are required — a hand-built `Agent` object (including one passed to `asTool`) or a hand-written `EventObserverInput` literal no longer compiles. `PullInputContext` gained `timeline`: literals you build yourself (for example in tests calling your own `pullInput`) need it, and tests asserting the callback argument with deep equality must change. `RunSignal` has a new `{ kind: "end" }` and `ActiveRun.drive` accepts a generator that returns `undefined`: add a branch if you switch over `RunSignal.kind`.
  - Server behaviour: a replay `end` frame now carries the resume `state` when the last run marker is a paused run, even if messages written outside a run follow it. Every POST run (and the stop clean-up) now has a `pullInput` installed; the only visible difference is that an abort landing exactly in the pull gap pauses at the start of the turn, writing slightly less. Once a `submit` has touched a session, a live stream may end with an `end` frame (AG-UI: `RUN_FINISHED` with `replayed`), the starter's stream ends with the last run's result, and that `result` frame's `lastSeq` can be lower than the last event on the stream. `onDisconnect: "abort"` only aborts while the client's own run is going. Stop: an idle session that started a run and never finished (interrupted, no pending calls) now answers `stopping` and records `run_paused(stopped)` (it used to answer `idle`); a stop that runs into a session just taken by `submit` stops it; a stop that runs into another instance's lease or an HTTP run keeps the old answer (`idle` without pending calls, `409` with them). One held session may run several times, reusing Sockets and tools built per request — reset per-run state when a run starts. A throwing `waitUntil` is now only reported through `warn`; `onEvent` failures are reported once per held session; a run that throws is also reported through `warn`.
  - Core: drafts with a malformed shell field are now rejected (`RangeError` at start, `error(input)` mid-run).

  ui-agui: documentation and comments only — a live stream can also end with `RUN_FINISHED` (`replayed`), and the replay `state` follows the last run marker.

- edb1675: core: `transcriptOf(rows)` turns the raw rows of one session (as `EventLog.read` yields them) into conversation rows — user messages (author as recorded, with `provenance.source`), replies, one `tools` row per model turn (each call with full arguments, the `seq` of its result and a status: `ok`, `error` with the first line of the result, `denied`, `awaiting_approval`, `pending`), handoffs out and in, and run endings (error, stopped, paused). Thinking, other notes, compactions, operational and `ext.*` events are left out and media is only counted; an event that cannot be upgraded or has a malformed payload becomes an `unreadable` row instead of failing the session. New kinds may be added: keep a `default` branch. Also new: `isEventShell`, and the session id rule moved from `@reinsjs/server` into core as `SESSION_ID_RE`, `SESSION_ID_MAX` (256) and `isAddressableSessionId`.

  brain: new opt-in module `sessions({ source })` lets an agent look back at its own past sessions with three tools — `session_list`, `session_read` (paged transcript) and `session_recall` (one record verbatim by `seq`, spilled results read from the `BlobStore`). Your `SessionSource` decides which sessions are the agent's: `list` and `canRead` receive the asking session's id, and only a literal `true` from `canRead` opens a session other than the current one — anything else, including a throw, reads as "no such session". Decide from the asking session's owner rather than from `principal`, and do not put authorization into the cursor (it comes back through the model). Results are untrusted; every free-text field is JSON-quoted so recorded text cannot pose as a transcript line. `renderTranscript` is exported for hosts that put past work in front of a model themselves. Options: `pageChars` (8000), `listLimit` (20), `warn`.

  server: imports `SESSION_ID_RE` from core; request validation is unchanged.

### Patch Changes

- 9106225: core: `runLoop` checks the abort signal once more after the `beforeModel` hooks and before asking the model. A run aborted (or stopped) while a hook was working now pauses with `host aborted before the model request` (or `stopped by the user`) without calling the lowering; the notes the hooks emitted that turn are still written. With the bundled lowerings no request was sent in this case either (they hand the signal to `fetch`); what changes is that `toRequest` and `onLandings` are no longer called for that turn, and an abort that is not a user stop now pauses with `host aborted before the model request` instead of `host aborted the model request`. A custom lowering that ignores the signal no longer answers one extra turn after a stop.

## 0.19.0

### Minor Changes

- 7090fb7: A tool whose `needsApproval` function throws now gets the fixed result `APPROVAL_CHECK_FAILED_TEXT` ("Approval check failed: the host's approval check errored for this call, so it was not executed.") instead of `Approval check failed: <exception message>`. The exception text can carry internal details (connection strings, table names) and gave the model nothing to act on; it is still recorded in the model-invisible `core.error` (`detail.phase: "needsApproval"`). Same in `runLoop` and the TanStack AI adapter. Hosts that matched on the old prefix keep working; hosts that parsed the exception out of the result should read the `core.error` instead.

  When a run is aborted while it is still resolving socket contributions (for example a lost lease or a dropped connection while a resume waits on an MCP `tools/list`), its `run_paused` now carries forward the previous pause's signed state and `awaiting` list if the pending calls are unchanged, instead of signing a fresh state from the host tools alone. Resuming from the latest state (including the one a replay hands back) therefore works as before rather than failing with `config_mismatch`.

- b3a7ee1: `runLoop` no longer executes a tool call that may have been cut off, and a throwing socket hook no longer leaves the session stuck.

  - **Output cut off at the length limit.** When a model response ends with `stopReason: "length"`, the last tool call in it is not executed. Every lowering emits that call with whatever arguments arrived — the fetch lowerings as an unparsed string, `@reinsjs/lowering-pi` as a well-formed but incomplete object that can pass validation — so before any socket, approval or validation sees it, it gets an error result starting with `OUTPUT_LIMIT_NOT_EXECUTED_TEXT`, and the model gets a turn to send it again (shorter). Earlier calls in the same response run as before; the cut-off call’s result is written first, before any of them runs, so a crash mid-batch cannot leave it pending for the next run to execute (its result therefore comes first among the batch’s results). A last call that happened to be complete when the output was cut is dropped too; raise `max_tokens` if this shows up often.
  - **Throwing socket hooks.** Previously an exception from any hook escaped the generator: no end marker was written and, for `beforeTool`, `afterTool` and `afterModel`, the calls stayed pending, so every later run replayed them into the same error. Now:

    - `beforeTool` throws → the call is blocked (`BEFORE_TOOL_FAILED_TEXT`; an approval does not override it) and the run goes on.
    - `afterTool` throws → the tool has already run; its result is replaced with `AFTER_TOOL_FAILED_TEXT` and the unprocessed result is not logged (the hook may be your redaction step). Later sockets' `afterTool` is skipped.
    - `beforeModel`, `afterModel` or `onTurnEnd` throws → the run ends with `status: "error"` (`core.run_ended`); after `afterModel`, the response's calls are first closed as not executed (`HOOK_FAILED_NOT_EXECUTED_TEXT`).

    The cause is logged as a model-invisible `core.error` with category `host` and `detail: { phase, socket, socketName?, toolCallId? }`; the exception text is never shown to the model. A hook that throws after the run's `signal` was aborted is handled as the abort (the run pauses, no `core.error`).

  If you assert on log length or on what a hook throwing does, expect the extra `core.tool_result` / `core.error` / `core.run_ended` events.

- f496589: A stop no longer waits for an MCP server that accepts the connection but never answers.

  - `@reinsjs/core`: `SocketSetup` gains an optional `signal` — the run's abort signal, given only when `runLoop` resolves static contributions at run start (server resume pre-validation and the TanStack adapter do not pass one). The loop also races the resolution against the signal, so a contribution function that ignores it cannot hold the run either: an abort during resolution pauses the run right away (`paused(host)`, "host aborted before this turn started", no `core.error`, no `tools_bound`). A run that starts already aborted — the server's stop clean-up for an idle session, `asTool`'s clean-up of a child session — no longer resolves contributions at all. In both cases the tool table falls back to the host's own tools, which changes two things: a stop clean-up settles calls to socket-contributed tools as if the tool were unknown (the "outcome unknown" text without the "This call started at …" suffix, and "outcome unknown" instead of "partly taken effect" for a replayable one), and a resume (`resume` / `decisions`) whose resolution lost the race is not consumed — nothing is written but the pause, which carries forward the earlier pause's signed state (see the note on carried state), so resuming again works once the server answers. A plain `input` is still written before the pause, as before.
  - `@reinsjs/tools-mcp`: the run-start handshake (`initialize`) and `tools/list` now take the run's signal. The handshake is shared by every run waiting on the same connection, so it is cancelled only when all of them have aborted (and none is waiting without a signal); a cancelled handshake is not cached and the next run connects from scratch. An abort is not reported as the server being unavailable: `optional: true` does not warn or fall back to an empty table for it. A call that has to rebuild the connection before it is sent also stops waiting on the handshake when the run is aborted, and is reported as not sent.

## 0.18.0

### Minor Changes

- 729f892: The conformance suites in `@reinsjs/core/testing` now test real concurrency: two concurrent `EventLog.append` calls with the same seq must land exactly one and reject the other with `seq_conflict`; eight owners acquiring a free `RunLease` at once must produce exactly one winner; and `BlobStore.put` must store a copy, so mutating the caller's buffer afterwards does not change the blob. A check-then-write backend used to pass. The old serial duplicate-seq case is renamed, as it never tested a concurrent writer. **Third-party backends that passed before may now fail these new cases** — that is the point: they flag real contract violations.
- e04c188: The EventLog conformance suite in `@reinsjs/core/testing` now checks that every shell field round-trips verbatim — `parentId`, `provenance`, nested `replay` (thinking signatures, reasoning item ids), non-ASCII and large payloads, a non-current `schemaVersion` and `ext.*` types — through `read`, `tail` and `fork`. A backend that stored only some columns used to pass the suite while silently breaking reasoning replay. New helper `makeRichEvents(sessionId, startSeq?)`. **Third-party backends that passed before may now fail these new cases** — that is the point: they flag real contract violations.
- 4a2f5b6: `decisions` now only accept calls that are waiting for approval: pending, with a `core.approval_request` and no decision yet. A decision for a pending call that never asked for approval (for example one left over after the run was aborted mid-batch), or two decisions for the same call in one request, throws `RunStateError("unknown_tool_call")` before anything is written. Before, such a decision skipped `needsApproval`, the approval policy's `defer` and its `ttl`. The check is exported as `assertDecisionsAwaitApproval` so the HTTP handler can share it. To drop a pending call that is not waiting for approval, stop the run instead.
- 6eb8b09: `visibilityFilter` (and so the default projection) now drops `ext.*` events. No lowering sends them to the model, yet they stayed in the projected view and were counted in `stats.estimatedTokens`, the perception reading and the budget fallback — a large host extension event could trigger compaction or trimming while the real context was far from full. To show an extension event to the model, build the chain with `defaultProjectionChain({ filter: { keepExtEvents: true } })`, insert a strategy of your own right after the filter (its first element) that translates the event into a core event (a `core.system_note`, for example), and pass the result as `projection.strategies` to `runLoop` / `createAgent`.
- cf87a07: `runLoop` no longer yields the new session's opening events on a handoff; it yields only events of its own `sessionId`. Before, the summary note and trigger message written into the new session were yielded to the old session's consumer, so `createAgentHandler` streamed them on the old session's SSE stream (ids going back to 1, 2 before the old session's `run_ended`), AG-UI clients showed the trigger message in the old thread, a reconnect with that `Last-Event-ID` replayed most of the old session, and `onEvent` reported them under the old `sessionId`. The opening is still written to the log; read it from `toSessionId`. The TanStack adapter likewise no longer passes them to `onEvent`.
- 53c5561: Handoff now records who really wrote each opening event of the new session. The summary note used to be a host note (`actor: "host"`, system trust) and the trigger message a user message (`actor: "user"`, principal trust), even when the model wrote both — so a `triggerMessage` the model was talked into by a tool result showed up in the new session as the user's own instruction. Now the summary is recorded as `intent.by` (default `"model"`), and so is the trigger message unless it repeats one of the old session's user messages word for word, in which case it keeps that message's `actor` and trust (the user's stays the user's, a host-written one the host's) and `provenance.ref` points at that message. The summary and self-written trigger messages carry `provenance: { source: "handoff", ref: <core.handoff event id> }`. The shape is built by the new export `handoffOpeningDrafts`, shared by `runLoop` and the TanStack adapter. Event types, payloads and what the model sees are unchanged; code that filtered the new session by `actor` (for example "the user's first message") should read the event type or `provenance` instead.
- afcc7b7: Image parts must now use one of `image/jpeg`, `image/png`, `image/gif` or `image/webp`, inline or by reference. `isContentPart` rejects every other type, so an SVG or HEIC image from a tool can no longer enter the log and make every later request fail with a provider 400. The whitelist is exported as `SUPPORTED_IMAGE_MIMES` / `isSupportedImageMime` for other entry points to share. Breaking for hosts that wrote other image types: in a tool result, such a part (well formed apart from its type) is replaced by a sentence naming the type (`unsupportedImageText`) while the other parts are kept; `input` containing one throws `RangeError`. `@reinsjs/adapter-tanstack-ai` checks imported parts with `isContentPart`, so a client image of another type is now imported as its `[image(<mime>) part could not be imported …]` placeholder and listed in `dropped`.
- 5703a3e: A `core.tool_result` draft in the initial `input` must now answer a call that is still pending and not waiting for approval: same `toolCallId` and `name`, at most once per batch. Otherwise `runLoop` throws `RangeError` before anything is written. Before, a host that submitted the same client-tool result twice, or a result for an unknown call, wrote a duplicate or orphan result that was replayed to the provider on every later request; and a result for a call still waiting for approval skipped the approval. Breaking for hosts that relied on either: pass the decision in `decisions` first, then the result. The HTTP handler already answers `409 unknown_tool_call` / `409 approval_pending` for these cases; unlike it, in-process `input` may still fill in a result for a server-side tool.
- 6cd00cd: `project()` now rejects a bad context window or reserve with a `RangeError`: `contextLimit` must be a positive finite number, and `reserveTokens` must be a non-negative finite number below `contextLimit`. Before, a `NaN` or `0` window, or a reserve not below the window, made the threshold fallback fold everything but the last turn and write that compaction into the append-only log for good, and with `NaN` it did not even report `overBudget`. `runLoop` runs the same check on the model's `contextWindow` and `projection.reserveTokens` before it writes anything. The check is exported as `resolveReserveTokens`, which also returns the default reserve.
- 7e4f674: When the host aborts a model response (a dropped connection or a lost lease, not a user stop) after some of its tool calls were already logged, the run now settles those calls with an `isError` result (`MODEL_INTERRUPTED_NOT_EXECUTED_TEXT`) before pausing as `paused(host)`. This covers both a response that ends with `stopReason: "aborted"` and a stream that throws after the host aborted. Before, the calls stayed pending, and the next run executed them, possibly with arguments cut off mid-stream, after the user's new message but before the model had read it. A user stop is unchanged: those calls get the usual stop text. Behavior change for hosts that relied on resuming such a call: the model now sees that it was dropped and decides whether to call again.
- bdfdc7c: `MemoryStore.list(prefix)` on Postgres and SQLite now matches prefixes containing characters outside the BMP (emoji, CJK extension B). The prefix length was bound as UTF-16 code units while the database counts characters, so such prefixes always returned an empty list. The MemoryStore conformance suite in `@reinsjs/core/testing` gains a case for it. **Third-party backends that passed before may now fail these new cases** — that is the point: they flag real contract violations.
- 5c36bfd: `PgEventLog.read` and `PgBlobStore.slice` now clamp bounds to the integer column range, matching the in-memory and SQLite stores: `toSeq: Number.MAX_SAFE_INTEGER`, `end: Infinity` and similar "to the end" values read to the end instead of throwing a raw Postgres error. The EventLog and BlobStore conformance suites in `@reinsjs/core/testing` gain cases for these bounds. **Third-party backends that passed before may now fail these new cases** — that is the point: they flag real contract violations.

### Patch Changes

- 3830f23: `budget_usage.contextEstimate` now estimates the view actually sent to the model, after `beforeModel` patches and the notes injected during `beforeModel`. Before, it was the projection estimate taken before injection, so a large injected note (such as a pins snapshot at a segment start) was counted as fixed overhead and then counted again on the next turn once it was in the timeline. That made the next turn's perception reading, compact's soft-line requests and the threshold fallback all overestimate the context, and could fold old turns while real usage was far below the line.
- 60b6052: An abort that lands in the middle of a tool batch now ends the run paused instead of calling `onTurnEnd`. This applies to any abort, such as a dropped connection or a lost lease, not only a user stop. Before, a Socket deciding `handoff` or `stop` in `onTurnEnd` could end the run as `handoff` or `done` while calls from that batch were still pending. What the pause says depends on the abort: a user stop (`RunStop`) closes the pending calls as before, with the note `stopped by the user`; any other abort keeps them pending for the next run, and when nothing else in the batch interrupted the run the pause is `paused(host)` with the note `host aborted during the tool batch`. If the batch also has a call waiting for approval or for a client result, that interruption sets the reason as usual.
- 9856645: A host abort in the middle of a tool batch now always adds the host note to `run_paused`, even when the batch already has another interruption (an approval request, a client tool, a paused sub-agent). The pause reason is unchanged (approval still comes first). Before, such a pause had no note, so `@reinsjs/server` treated the calls after the abort, which were never evaluated, as ready to be filled in, and a client-side tool that needs approval could be answered without approval (`409 call_not_evaluated` now applies as intended).
- b4de7f3: When a resumed run locates the batch of leftover tool calls, an `ext.*` event between two calls of the same model response no longer splits the batch, matching how the lowerings group that response (extension events do not break an assistant turn there).
- 040768e: `ext.*` events a socket writes during `beforeModel` no longer join that turn's view. They are not sent to the model, but they were counted in the estimate of what was sent, so the calibrated fixed overhead (`contextOverheadOf`) came out too low. "Hidden from the model by default" now has one definition, exported as `isModelInvisibleByDefault` (the operational event types plus the `ext.` prefix), used by `visibilityFilter`, `runLoop` and the TanStack AI middleware.
- da6250a: A `needsApproval` function that throws no longer crashes the run. The call is treated as denied: it is not executed and gets an `isError` result `Approval check failed: …`, and the cause is logged for the host as a model-invisible `core.error` (category `host`, `detail.phase: "needsApproval"`). Before, the generator threw without a closing event and every later run hit the same error while completing the pending call.
- b086f75: When a resumed run settles a pending call whose tool is no longer in the base tool table (for example a tool that a `beforeModel` patch added only for that turn), the model now gets `Tool not available on resume: <name> …` instead of `Unknown tool: <name>`. The call is still not executed. Tools that need approval or client execution should come from a Socket's static `tools`.
- 9291394: When a model response fails after some of its tool calls were already logged (the stream breaks, or ends with `stopReason: "error"`), the run now settles those calls with an `isError` result (`MODEL_FAILED_NOT_EXECUTED_TEXT`) in the same batch as the `core.error` and `run_ended(error)` events. Before, the calls stayed pending, and the next run executed them, possibly with truncated arguments, after the user's new message but before the model had read it.
- 9d47f4d: `runLoop` now keeps tool call ids unique within a session. When a provider or relay reuses an id from an earlier call (such as `call_0` on every turn) or sends an empty one, the call is logged under a fresh `reins_<id>` and the original goes into `payload.meta.originalToolCallId`. Before, the later call took over the earlier call's approval, denial or "already started" record. In practice it could run without approval, be rejected, or be reported as an unknown outcome without running.

  The fresh id is built from `newId` and normalized to `^[A-Za-z0-9_-]{1,64}$`, so a custom `newId` cannot produce an id a provider rejects. Hosts that fill in client-tool results must use the `toolCallId` from the logged `core.tool_call` (or `run_paused.awaiting`). The TanStack adapter writes its own tool calls and does not rewrite ids.

- 01b9440: `markUntrusted` now escapes `tool_reference` parts too. An untrusted tool result's reference is expanded into text inside the `<untrusted>` wrapper, but its name, description and input schema were passed through as is, so a description containing `</untrusted>` closed the wrapper early and the rest read as trusted text. Every string in the reference (schema keys included) now gets the same `<\/untrusted` escape as text parts, and the result reports `escaped`, so the lowering layers record the landing as lossy. References that need no escaping are returned unchanged.
- 7a7fbe4: `ctx.budget.wallMs` is now refreshed right before `onTurnEnd`, so it includes the time the turn's tool batch took. Before, it was last updated after the model call, so a slow tool batch was only counted after the next model call and a `budget({ limits: { wallMs } })` limit let one extra turn (a model call plus a whole tool batch) run past the limit, with a stale `used` value in the pause note.
- 1c6fc8c: The folded-results list, `recall`'s answer for a spilled result and the `recall` tool description now say the same thing about spilled outputs: read them with `fetch_blob` "if that tool is in your tool list". The list used to state it unconditionally, though a run may not have `fetch_blob` (`spill({ tool: false })`, or spill removed later).
- 246c457: When the list of folded tool results (or of folded user messages with media) exceeds `maxItems`, it now keeps the most recent entries and collapses the older ones into a single `…N earlier (seq a–b)` line under the heading. It used to keep the oldest, so after a few compactions the results the model most likely wanted back were reduced to a bare seq range.
- 252764c: Wording made consistent about getting folded content back. The default threshold summary no longer says removed events "can be recovered by the host"; it states that they remain in the session log, and the module that provides a recall tool says how to use it (with `compact()`, `recall`). `recall` on a tool result whose output was spilled now returns a normal (non-error) result pointing to the blob and `fetch_blob` "if that tool is in your tool list", so `haltOnFailure` no longer holds back the rest of the batch.

## 0.17.0

### Minor Changes

- 420e0f7: Image references are read concurrently. Checking a batch of references (initial `input`, everything one `pullInput` returns, a whole tool result) and swapping the images in view before a model call each read the uncached blobs in one wave — up to 16 at a time, each id once — then judge them in their original order, so the first problem reported is the same as before. On object storage, ten new images now cost one round trip instead of ten. `BlobStore` gains an optional `stat(id): Promise<BlobMeta>` (metadata without bytes; must throw `StoreError("not_found")` for an unknown id and equal `get(id).meta`); the in-memory store implements it and `blobStoreConformance` checks it. `checkImageRefs` takes `metaOnly: true` to use `stat` when present and keep nothing in the cache — the HTTP handler uses it; the loop still decides with `get`. A `get` or `stat` that returns a non-object is treated as not found. Behaviour changes: when the same image appears twice in one tool result and the read fails transiently, both parts now get `storage error` (it is read once); after the first problem in a batch the remaining references are still read, so failing batches may read more than before. Successful batches read the same number of blobs as before.

## 0.16.0

### Minor Changes

- c47e62b: Images can be stored by reference: `{ type: "image", mime, blobId }`, with the bytes in the `BlobStore` and only the id in the log. Right before each model call `runLoop` swaps the references in view for inline images (`hydrateImageRefs`, at most one read per blob per run), so lowerings see exactly what the inline form would give; folded images are not read. References are checked before anything is written — initial `input` (`RangeError`), `pullInput` (run ends with a `core.error` of category `input`), tool results (only the offending part is replaced; the rest is kept) — and every rejection reads `Blob <id> not found in this session`. A blob that no longer exists is passed on as a reference and becomes `[image unavailable]` in the lowering; other storage errors fail the model call like a network error. New exports: `isImageRef`, `mediaRefsOf`, `blobUsableBy`, `checkImageRefs`, `imageRefNotFound`, `hydrateImageRefs`, `bytesToBase64`, `ImageInlinePart`, `ImageRefPart`; `ImagePart` is now a union of the two, so code reading `.data` must check `isImageRef` first. `core.user_message` and `core.tool_result` are written as schema v2 (v1 upgrades unchanged): sessions written by this version cannot be read by 0.15 or earlier — upgrade every instance together.
- 12d9343: Folded media in user messages is now listed: new exports `foldedUserMedia(removed)` and `renderFoldedUserMedia(items, { heading, maxItems })` pick the user messages that carried images, video or audio out of a folded range, by `seq`. The default threshold summary (`defaultThresholdSummary`) appends such a list when the removed range contains one; summaries without media are unchanged.

## 0.15.0

### Minor Changes

- f8a3550: Pause codes: a socket’s `onTurnEnd` may now return `{ pause: { reason, code, note } }`. The `code` (your own identifier such as `acme.credits_exhausted`, format `PAUSE_CODE_RE`) and the note are written into `core.run_paused`, the code is on the live `Interruption` and on `RunStatus.paused.code`, so a later request or another process can tell why a run paused. reins never branches on it and it is not part of the resume state. The loop’s own `maxTurns` pause carries `reins.max_turns`. A code that does not match the format is dropped: the run still pauses, and a model-invisible `core.error` (category `input`, `detail.phase: "onTurnEnd"`) is logged before the `core.run_paused`. A `reason` other than `"budget"` / `"host"` is handled the same way and pauses with `host`. New exports: `PAUSE_CODE_RE`, `isPauseCode`, `MAX_TURNS_PAUSE_CODE`, `resolveSocketPause`, `pauseDetailOf`. Note: `core.run_paused` now also records the `note` of loop-originated pauses (aborts, user stop, `maxTurns`), so code that compares that payload for exact equality sees a new optional field.

## 0.14.1

### Patch Changes

- 831a50a: Tool-change note: when more than 20 tools are added or removed at once (for example an MCP server's credentials expire), that side now lists 20 names and a total instead of every name. Names that appeared earlier in the session (called, referenced, or mentioned in model-visible text) are listed first. `meta.toolsChanged` still records the full diff, and notes with 20 or fewer changes per side are unchanged.

## 0.14.0

### Minor Changes

- 884c840: Session run status. Every `runLoop` run now starts with `core.tools_bound` (carrying `marksEnd: true`) and ends with exactly one end marker: `core.run_paused` as before, or the new model-invisible `core.run_ended` with `status: "done" | "handoff" | "error"`. `core.run_paused` gains `awaiting` (the pending calls waiting on an approval — with `requestedAt` —, a client tool or a sub-agent) and `stopped: true` for a user stop. A `core.error` the loop retries past, or one recorded for a throwing `pullInput`, gets no `run_ended`; an error that ends the run is written together with its `run_ended`.

  `runStatusOf({ held, lastMarker })` classifies a session as running / paused / done / handoff / error / interrupted / idle / unknown from a lease flag and `lastRunMarker(timeline)`. `@reinsjs/store-pg` adds `pgRunStates(client, sessionIds)`: one SQL statement reads the leases and each session's last marker, so a session list never sees a gap between "lease released" and "outcome written". "Running" is only known for runs started through the server handler with a lease registry (`createAgent` + `pgStores`).

  Log shape changes: on a resumed run `core.tools_bound` now comes before `core.run_resumed` / `core.approval_decision`, and `RunResult.lastSeq` of a done or handoff run points at its `run_ended`. Live streams carry one more event (a `CUSTOM` frame in AG-UI). The TanStack adapter writes `run_ended` too, but its `tools_bound` carries no `marksEnd` and its `run_paused` no `awaiting` / `stopped`. Lowerings drop `run_ended` like other operational events.

  **Rolling upgrade:** `@reinsjs/core` 0.13 and earlier reject sessions that contain `core.run_ended` (unknown event type). Upgrade every instance to the same core version at once, and do not roll back past 0.14 once such sessions exist. Sessions whose last run finished before the upgrade read `unknown`.

## 0.13.0

### Minor Changes

- fba2410: "The outcome is unknown" results now end with the time the call started: ` This call started at <ISO UTC with milliseconds>.`, taken from the call's `core.tool_started` event. With identical parameters, the model can only tell what this call created from an earlier object by its creation time, and it had no anchor for that. The time is added only when the tool is known and not replayable (its `tool_started` is written before `execute`); "may have partly taken effect" and "not executed" texts are unchanged.

  `OUTCOME_UNKNOWN_TEXT` remains an exact prefix of the landed text: compare with `startsWith`, not `===`. New exports: `outcomeUnknownText(tool, at)`, `withStartedAt(text, at)` and `toolStartedAt(timeline)`.

## 0.12.0

### Minor Changes

- e820efb: A paused run can now be resumed from a replay, not only from the stream that saw it pause. The signed resume state is written into the `core.run_paused` event (`payload.state`, model-invisible — the same object as `RunResult.state`), and a replay-only stream whose session ends at that pause carries it in the `end` frame (`state`); with `@reinsjs/ui-agui` it is `RUN_FINISHED.result.state` next to `status: "replayed"`. A page reloaded, reopened or opened on another device can therefore still approve or reject. The state is the one signed at the moment of the pause — never recomputed when read — so configuration drift is still caught. The frame carries the state of the latest pause whatever its reason (approval, budget, abort, stop); decide whether to show an approval card from `state.pendingToolCallIds` and the replayed `core.approval_request` events — after a stop the list is empty. New helper `pausedStateOf(lastEvent)` in `@reinsjs/core` returns the state when the given (last) event is such a pause.

## 0.11.0

### Minor Changes

- b79d193: Add `pullInput` for input that arrives while a run is going. The loop calls it before every model call (not on a turn that only finishes leftover tool calls, not once `maxTurns` is reached) and appends the returned drafts ahead of that turn's socket notes. Only `core.user_message`, `core.system_note` and `ext.*` are accepted; a malformed return value ends the run with `status: "error"` (`core.error` category `input`) and writes none of the batch; a throwing callback is recorded as a model-invisible `core.error` (category `host`) and the run carries on; drafts pulled after an abort are not written. `agent.run()` passes it through. It is per run: `AgentDefinition` (and so `createAgent` options) now omits `pullInput`, so the HTTP handler and `asTool` sub-agents never pull.

## 0.10.0

### Minor Changes

- 45bfc8d: Stop semantics, no replay of interrupted writes, a stop request in the server, and narrower resume validation.

  - **Stop is a kind of abort.** `controller.abort(new RunStop())` makes every pause point close the pending tool calls with an error result ("Not executed: the run was stopped by the user…"; calls that had already started get "outcome unknown" or "interrupted"), so the next run asks the model directly instead of re-running what the user stopped. Approval-pending and client-tool calls are closed too. The result is still `paused` / `host` with the note `stopped by the user`. `new RunStop("host")` is for a host closing calls left by an interrupted run: the same closing, but the texts say an earlier run was interrupted instead of blaming the user (`stopTextsOf`). A run whose signal is already aborted when it starts no longer writes `core.tools_bound` or the tool-change note. Other abort reasons keep the old behaviour (pending calls are replayed on resume). An abort that lands while the request is still connecting now ends as `paused(host)` instead of `error`.
  - **Interrupted writes are not replayed.** New `Tool.replayable` (default: only `risk: "low"` tools) and `isReplayable()`. Non-replayable tools get a model-invisible `core.tool_started` event before `execute`; on resume, a started call without a result is closed with "outcome unknown, check the current state before retrying" instead of running again. A signal-aware write tool cut off by an abort gets the same result instead of "Tool execution failed". Tools that do not declare `risk` now write one extra event per call.
  - **Server stop request.** `POST { sessionId, stop: true }` answers JSON `{ status: "stopping" | "idle", sessionId }` without waiting for the run. `SessionAuthzInput.method` gains `"STOP"` — hooks that allow writes only for `"POST"` will refuse stop requests until they accept `"STOP"`.
  - **`asTool`** declares `replayable: true`, resumes a child only when the parent already recorded `tool_started` for that call (a stopped expert's next task is no longer swallowed), and closes a child's leftover pending calls with `RunStop("host")` before starting a new task.
  - **Narrower resume validation.** `SerializedRunState` gains optional `modelDigest` / `pendingToolsDigest` (included in the signature when present). States carrying them only check the model and the definitions of the tools behind the pending calls, so adding an unrelated tool no longer makes paused sessions answer `409 config_mismatch`; older states still compare the whole configuration hash.
  - Lowerings and the AG-UI encoder declare landings for `core.tool_started` (dropped / `CUSTOM`). The TanStack adapter writes `tool_started` in `onBeforeToolCall` and applies the same no-replay rule; stop handling and resume validation stay out of its scope.

  **Rollback risk:** sessions that contain `core.tool_started` cannot be read by `@reinsjs/core` 0.9 or earlier. Sessions paused inside a sub-agent before upgrading resume the child as a new task after upgrading; let them finish first.

## 0.9.0

### Minor Changes

- 179f891: Video and audio content parts.

  - core: `ContentPart` gains `VideoPart` (`type: "video"`) and `AudioPart` (`type: "audio"`): `mime` must start with `video/` / `audio/`, base64 `data`, optional `durationSec` (finite, positive). `LoweringCapabilities` gains optional `video` / `audio`; absent means the model does not take them. Token estimates follow duration (100 / s for video, 32 / s for audio); without `durationSec` the byte size is converted at 1 Mbps / 64 kbps with a 30-second floor. `isContentPart` checks the new parts and is now also what `runLoop` uses to validate input — which also means `runLoop` input now rejects a `tool_reference` part whose `inputSchema` is an array (tool results already did). A tool returning an array of video / audio-shaped parts now yields media parts instead of JSON text. The budget-truncation summary writes `[video]` / `[audio]` / `[tool <name>]` instead of `[image]` for non-image parts. No `schemaVersion` bump: existing logs read unchanged, but a log containing video or audio parts cannot be read by an older version.
  - lowering-fetch: new `video` / `audio` model options (default `false`, including every built-in model). When on, video and audio travel in each protocol's image slot — a relay dialect official endpoints reject; `input_audio` is deliberately not used. When off, they become placeholder text and the event is `lossy`. Chat lifts video / audio from tool results like images; a result with images only lowers byte-for-byte as before. Fix: `deepseek-v4-pro` is text-only (`images: false`) — the built-in table and `deepseek()` used to claim images, which the provider silently dropped.
  - lowering-pi: video / audio parts become placeholder text (`lossy`); pi-ai has no such content.
  - server: the HTTP whitelist accepts `video` / `audio` parts with the same shape rules as core.
  - adapter-tanstack-ai: data-sourced video / audio parts translate both ways (TanStack has no duration field). URL-sourced parts are now reported in `dropped` as `audio(url)` / `video(url)` instead of `audio` / `video`, and data parts whose mime type does not match their kind as `video(<mime>)` / `audio(<mime>)`. Imported client parts are now checked with core's `isContentPart`: a malformed one (missing `mimeType`, non-string `value`, non-string text) becomes a placeholder reported in `dropped` instead of throwing or reaching the log.
  - ui-agui: video / audio parts become `[video <mime>]` / `[audio <mime>]` placeholders, recorded in `dropped`.
  - tools-mcp: MCP `audio` blocks and `video/*` / `audio/*` embedded resources become audio / video parts instead of descriptions.

## 0.8.0

### Minor Changes

- 54fed37: Sockets can now see the current tool batch. `TurnContext.batch` (`ToolBatch`) lists the batch's tool calls, the results logged so far (in `beforeTool`, only those of earlier calls), the ids left waiting for approval, a client result or a paused sub-agent, and `resumed` when the batch is one a previous run left unfinished. It is one object updated in place during the turn. core also exports `ToolResultEvent` and `toolBatchOf(timeline, pending)`, which locates the batch of leftover calls. **`batch` is a required field**: a host that builds `TurnContext` objects itself (for example in socket unit tests) or runs its own copy of `runLoop` must fill it.

  brain adds two opt-in sockets. `haltOnFailure({ counts?, applies? })` holds back the later calls of a batch once an earlier one failed or is still waiting: each gets an error result naming that call, and nothing runs. Register it first. `stopAfter({ tools })` ends the run (`done`) at the end of a turn in which the model successfully called one of `tools`, when nothing else in the batch failed or is pending. A batch resumed after an approval also ends the run, unless the resumed run brought new user input. Register it after `handoff()` and before `compact()` / `budget()`.

  adapter-tanstack-ai fills `ctx.batch`. Because the engine checks a whole batch before running any of it, `beforeTool` sees no results from the same batch and `held` stays empty. A resumed batch gets no `onTurnEnd` on this path.

## 0.7.0

### Minor Changes

- 2569456: Tool call arguments that the model double-encoded as a JSON string are now unwrapped one level on the read side when the inner value is a plain object (tolerating raw control characters such as unescaped newlines inside string literals), and the `core.tool_call` payload records `meta: { argumentsUnwrapped: true }`. Arguments that do not decode to an object are stored as the original wire text, so `args` is a string only when it is exactly what the model sent; previously the tool could receive a string while the replayed history showed a different value. The Anthropic Messages line no longer replaces a string `content_block_start.input` with `{}`. core adds `decodeToolArgumentsText` / `unwrapToolArguments` / `toolCallArgumentsMeta` and the optional `ToolCallPayload.meta` field.

## 0.6.0

### Minor Changes

- a2ee718: `input` accepts an array of event drafts, appended in order in one write: e.g. a host briefing as `system_note(kind: "host")` followed by the `user_message`, so the model can tell what it is asked to do from what it is told. Every draft passes the type whitelist plus new checks — a valid actor, the basic payload shape of `core.user_message` / `core.tool_result` / `core.system_note` (and of plain content-part arrays), and registration in the registry — so one bad draft rejects the whole batch before anything is written. Previously an unregistered `ext.*` draft or a malformed payload failed only after `tools_bound` (and, on resume, `run_resumed`) had been appended, and a malformed user message could land in the log and break every later run of that session. Content parts cannot be mixed with drafts.

  **Breaking:** the exported `inputDraft(input): EventDraft` is renamed `inputDrafts(input): EventDraft[]` and returns a list.

## 0.5.0

### Minor Changes

- 0455c28: Deliver `compact`'s request as a directive and ask twice. `SystemNotePayload` gains an optional `directive: true` for notes that ask the model to act; `@reinsjs/lowering-fetch` (all three protocols) and `@reinsjs/lowering-pi` send those as a framed `<system_note>` user message even when the model accepts mid-conversation system messages, and record the landing as `lossy(user-role)`. Measured on a pooled DeepSeek relay, the same request was ignored 4 of 4 times as a mid-conversation system message and followed 5 of 6 times as a framed user note; the official DeepSeek endpoint followed it 6 of 6 either way. Other notes (perception, pins) keep their current landing, and notes already in a log keep theirs, so cached prefixes do not change on upgrade. `compact({ force })` now asks at two lines by default (`at: [0.75, 0.8]`; a single number still works), uses blunter wording on the second request (`CompactRequestInfo.attempt`), skips the turn right after a compaction until the model has acted, and marks requests as directives unless `force.directive` is `false`.
- 24ba407: Ask the model to compact before the mechanical fallback kicks in. When the real context passes a soft line (`compact({ force: { at } })`, default `0.75` of the window) and nothing has been compacted since the last request, `compact` appends one runtime note at the end asking the model to call `compact` before doing anything else. A compaction made after such a request is recorded as `decidedBy: "forced"` (new value on `CompactionPayload.decidedBy`: the harness picked the timing, the model wrote the summary). The request is made once per segment; if the model ignores it, threshold truncation still folds mechanically at `contextLimit - reserveTokens`. Appending at the end keeps the prompt cache intact, unlike forcing `tool_choice` or narrowing the tool list. Pass `force: false` to turn it off (the default rules then drop the sentence that promises the request); `force.render` customizes the wording. `@reinsjs/eval` counts the new value separately (`CompactionCounts.forced`). The default `COMPACT_RULES` text gains one line, so sessions paused under an older version see a config change on resume.
- 4a57a7a: Threshold truncation now cuts down to a lower watermark instead of just under the trigger line. Once the context passes `contextLimit - reserveTokens`, `budgetTruncate` removes the oldest turns until the context fits within `contextLimit × cutToRatio` (new option, default `0.6`; values above the trigger line fall back to it). Previously each truncation landed just under the line, so the next tool result pushed it back over: a sliver was cut almost every turn, the prompt cache prefix was invalidated each time, and summaries nested deeper. Pass `defaultProjectionChain({ truncate: { cutToRatio: 1 } })` to restore the old behavior.

## 0.4.0

### Minor Changes

- fb032c1: core: the projection's threshold fallback now compares the calibrated context size — the estimate plus the fixed overhead the estimate cannot see (system prompt, tool definitions, thinking), measured from the last `budget_usage` — against `contextLimit - reserveTokens`. Before, it compared the raw estimate, so perception could report "≥85%, the harness auto-folds at 85%" while no fold happened, and a system prompt plus tool table larger than the reserve could overflow the window before the fallback ever fired. `contextOverheadOf` moves to core (brain still re-exports it) and returns 0 when the last usage record yields a non-finite value, so a malformed `budget_usage` cannot fail the run at start; `ProjectionStats.overheadTokens` is new; `project({ budget: { overheadTokens: 0 } })` restores the old comparison. The fallback now fires earlier by that overhead, and `reserveTokens` is effectively the output reserve.

## 0.3.0

### Minor Changes

- a3afbf9: `SocketSetup.tools` — the tools bound so far when a socket's static contribution is resolved: the host's tools plus those of every socket registered before it, deduplicated (first name wins). `hostTools` is unchanged and still holds only the host's. Each socket now receives its own `SocketSetup` object (shared between its `tools` and `systemPrompt` resolution), so modules that cache "once per setup" keep working. This is what lets `lazyTools()` put tools contributed by earlier sockets — MCP servers — on its menu.

## 0.2.1

### Patch Changes

- Republish of 0.2.0. The 0.2.0 tarballs were uploaded with `npm publish`, which does not rewrite pnpm's `workspace:*` dependency ranges, so every package that depends on `@reinsjs/core` could not be installed (`ERR_PNPM_WORKSPACE_PKG_NOT_FOUND` / npm `EUNSUPPORTEDPROTOCOL`). 0.2.1 is the same code published with `pnpm publish`, which writes concrete versions. 0.2.0 is deprecated on npm.

## 0.2.0

### Minor Changes

- 49d5dea: New store interface `RunLease` (`acquire` / `renew` / `release`) and optional `Stores.runLease` — a lease table that lets the "one run per session at a time" guard span processes. Expiry is judged by the store's own clock, `acquire` is idempotent for the same owner, and none of the three methods throw on contention (they answer with a boolean). `InMemoryRunLease({ now })` is the reference implementation (not included in `memoryStore()`, which stays single-process), and `runLeaseConformance` joins the other suites in `@reinsjs/core/testing`.
- 14345eb: Every user-facing runtime string is now English. This covers thrown error messages (construction-time validation, store and registry errors, HTTP 4xx bodies), `warn()` output from the brain modules and the server, the text the model sees in error tool results (`Unknown tool: …`, `Tool call blocked: …`, `Invalid arguments: …`, `Approval denied…`, `Approval expired…`), the `note` / `when` fields of every lowering loss matrix and landing, the placeholder text for content a wire protocol cannot carry, the conformance suites exported from `@reinsjs/core/testing`, and the `@reinsjs/eval` report and gate output. Previously these were Chinese while the READMEs and model-facing prompts were English, which left a non-Chinese-speaking host with unreadable diagnostics.

  Nothing changes structurally: same errors, same codes, same warning points, same landing kinds. Hosts that match on the text of a message or a landing note (rather than on its error code or `landing` value) need to update those matches.

- a082a0c: Deferred tool loading, the provider-native path for `lazyTools()`:

  - `ContentPart` gains a `tool_reference` member — `{ type: "tool_reference", name, description, inputSchema }`, a tool definition carried as content (with a full snapshot, so the log stays self-contained). `renderToolReference(part)` is the one way to render it as text; `normalizeToolOutput` accepts it in tool results.
  - `ToolSpec.deferLoading?: boolean` — a tool that is declared to the provider but not loaded into the model's context until a `tool_reference` to it appears in the history.
  - `LoweringCapabilities.deferredTools: boolean` (required; every lowering must declare it) — whether the wire protocol has a native place for both of the above.
  - `BeforeModelPatch.deferredTools?: string[]` — a socket names which tools of this turn's table are deferred; `runLoop` translates it through the new `deferredToolSpecOf(tool, deferred)`. `toolSpecOf` keeps its single parameter on purpose (it is commonly passed to `map`).

  Projection estimates count a reference as its rendered text. Hosts implementing their own `Lowering` must add `deferredTools: false` to their capabilities.

### Patch Changes

- c16e3ea: README only: point to `@reinsjs/lowering-fetch` as the second lowering layer (the umbrella README's install line and import now show it; `@reinsjs/lowering-pi`'s README links to the side-by-side comparison; `@reinsjs/core`'s module table lists both implementations). No code changes.

## 0.1.1

### Patch Changes

- Docs only: the umbrella package is `@reinsjs/agent` (npm refused the bare name `reins` as too similar to `redis`). READMEs and the 0.1.0 changelog text now say so; no code changes.

## 0.1.0

### Minor Changes

- First public release.

  - **Timeline first.** Append-only event log with `schemaVersion` on every event and fail-closed upcast on read; projection decides what the model sees each turn; replay and fork from the log alone.
  - **A loop you can copy.** `runLoop` as an exported async generator: pause/resume is a return value with a small signed state, bounded retry on transient failures only while nothing has been written, tool pipeline `beforeTool → validate → approval → execute → afterTool`, sub-agent pause bubbling (`Interruption { kind: "subagent" }`).
  - **Tools** can declare `resultTrust` (e.g. `"system"` for host-authored content such as skills); successful results then carry that trust instead of the default `untrusted`, and the lowering layer skips the `<untrusted>` marker. `SkillSource = Pick<MemoryStore, "list" | "read">` names the read-only store subset the brain's `skills()` module consumes.
  - **Brain modules** (`@reinsjs/brain`): perception, compact (with folded-result manifest and `recall`; recommended on after measuring 100% recall at lower token cost on two model families), pins, spill, handoff, memory (`memory_20250818` shape, namespace isolation), approval (deny → ask → allow, fail-closed), budget (five limits, sub-agent usage included), skills (Agent Skills with progressive disclosure: menu in the system prompt, `skill_read` to open one).
  - **Lowering** (`@reinsjs/lowering-pi`): Anthropic Messages and OpenAI Responses via pi-ai with a declared loss matrix, trust markers on untrusted content, cache-breakpoint handling.
  - **Serving** (`@reinsjs/server`, `@reinsjs/ui-agui`): Web-standard handler with SSE replay from `lastSeq`, per-session run lock, `authorizeSession` (only `true` allows), AG-UI as the first-class UI protocol.
  - **Stores**: SQLite (`node:sqlite` / `bun:sqlite`) and Postgres (`pg` / PGlite), conformance-tested; configurable memory table for per-role isolation.
  - **Tools**: MCP servers as one socket (`@reinsjs/tools-mcp`, tools bound per run, annotations as defaults not permissions); `asTool(agent)` in `@reinsjs/agent`.
  - **TanStack AI** middleware (`@reinsjs/adapter-tanstack-ai`): the brain on TanStack's loop with the log as the single source of truth; idempotent client-message import; runtime check for the approval interrupt.
  - **Eval harness** (`@reinsjs/eval`): fixtures from real recordings, recorded tools, arm-vs-arm runner, metrics, the four-rule gate.
