# @reinsjs/brain

## 0.21.1

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0

## 0.21.0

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

### Patch Changes

- Updated dependencies [57cd3cc]
- Updated dependencies [a125d0b]
  - @reinsjs/core@0.28.0

## 0.20.0

_Not published on its own; these changes ship in 0.21.0._

### Minor Changes

- d8f820f: `memory()` rules are rewritten and the part about what to record can be swapped.

  - **New built-in rules.** They now describe the model's situation instead of giving it orders. With progress kept in a project document, the old rules made the model copy it into memory as well (with `index: true`: DeepSeek 16 of 20 runs, Claude Sonnet 5.6 10 of 10); with the new ones neither did. Without the index, DeepSeek did so in 1 of 20. The read-only rules are reworded to match.
  - **`memory({ guidance })`** replaces only the part about what is worth keeping: a string for your own text, `false` to leave it out. How memory and the index work stays maintained by this package, and so does one line about secrets. It cannot be combined with `rules` or `readOnly`. `memoryRules({ index, guidance })` and `MEMORY_GUIDANCE` are exported.
  - **The index lists every file by its first line**, whatever its length. It used to show short files in full. A file with more than its first line now has to be opened before the model can overwrite it.
  - **Compaction resets what counts as seen.** A memory file the model viewed or wrote before a compaction no longer counts as seen afterwards, because its text is out of view: the first `create` over it, `insert` below line 0 or `delete` is refused with the current content attached, and the retry goes through. Before, the model could rewrite the file from what it remembered and lose the rest.

  **Breaking:** `index.fullFileTokens`, `MemoryIndexLimits.fullFileTokens` and `DEFAULT_MEMORY_INDEX_FULL_FILE_TOKENS` are removed; delete the option. If you pass your own `rules` with `index`, check whether they say short files are shown in full, and correct that.

  The system prompt changes for sessions using the built-in rules, so each one misses the prompt cache once after upgrading.

## 0.19.1

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0

## 0.19.0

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

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0

## 0.18.2

### Patch Changes

- a5cf41c: The built-in rules of `memory()` teach the model to write memories that are more useful later. Only the prompt text changes.

  - **First lines (with `index`).** A longer file shows only its first line in the index. The rules used to ask for a line that "says what the file is about", and models wrote titles such as "Project conventions". They now ask for a line that is useful on its own: the conclusion, or what is inside and when to open it. In tests with six facts noted during a longer task (Chinese), the index showed about 4 of them, up from fewer than 1, on both DeepSeek and Claude Sonnet 5.6; in English on DeepSeek the gain was small (2.6 instead of 2.3). Existing files keep their first line, also when the model adds to them.
  - **Working habits (with and without `index`).** A one-time request ("just three lines this time") was often stored as a standing preference without a word to the user. The model is now asked to judge whether it holds beyond the task, to note the user's words and the situation, and to tell them in its reply, giving them a chance to correct it. Expect a sentence such as "I noted that you prefer…" in replies; Claude usually adds an invitation to correct it, DeepSeek often just says what it noted. One-time requests can still be over-applied, but the user has been told.

  If you pass your own `rules` or use `readOnly`, nothing changes. The system prompt is different, so running sessions miss the prompt cache once.

## 0.18.1

### Patch Changes

- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0

## 0.18.0

### Minor Changes

- 002ba36: `branches({ models })`: let the model pick which model runs a delegated task. Give aliases with a one-line description next to `kinds`, and `delegate` gets an optional `model`; leaving it out keeps the kind's own model. The alias is written on the branch's task (`payload.meta.delegateModel`) and reaches the host as `model` in `dispatch` (start and message) and `stop`, and from `branchTaskOf`, so a branch stays on the model it was opened with across messages, stops and restarts, even after the alias is taken off the list. `fork` takes no model: a fork is the model itself with this conversation.

  Without `models` nothing changes: tool definition, rules and result texts are the same. If you copied the README wiring, you need the new version only when you turn `models` on: agents are then looked up by kind _and_ model (`agentFor(kind, model)`, `routeByKind(agentFor, branchOf)`), because a branch's run state is signed with that definition.

  The recipe also gains `recoverBranches`, which recovers each branch on its own at boot so one failure no longer stops the rest, and `branchDispatch` now looks up the agent before registering the branch. Both are worth taking even without `models`.

- 1fc226d: After a compaction the model now sees every folded user message in the list under its summary, not only the ones that carried images, video or audio: `- seq 41 user message — "Column names in English from now on, amounts in cents"`. The start of what the user wrote (up to 80 characters) is shown, so a short request stays readable and a long one can be brought back with `recall({ seq })`. Messages written by the host or a branch are listed by author and size only. The latest 40 are listed this way, older ones by `seq`.

  Why: a summary is the model's own selection, and a request it left out was gone without a trace. In our comparison (a request folded away and not in the summary) the model followed it 0 times out of 60 without the list and 60 out of 60 with it, on DeepSeek and Claude Sonnet 5.6; it did not repeat finished instructions.

  The system prompt and the `compact` / `recall` descriptions change with it, so the prompt cache misses once after upgrading. `compact({ manifest: { userText: false } })` keeps the old list.

### Patch Changes

- 2c8acdc: After media was taken out of the view because the provider rejected it, the `perception()` note no longer claims that everything above is verbatim: it adds the exception, and `PerceptionReading` has a new `mediaOmitted` flag. Without such an event the note is unchanged. `recall` takes an optional `media` (1 = the first): it brings back just that image, video or audio instead of the whole message. Without it, asking for one picture out of fifteen brought all fifteen back and got the request rejected again. The default `compact()` rules explain this, so the system prompt changes and the prompt cache misses once after upgrading.
- 8b1f7bb: `recall({ seq, media })` returns an image from a tool result whose text was spilled. Only the text goes to the blob, so neither `recall` nor `fetch_blob` could bring the image back before; the pointer now says how to get it.
- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0

## 0.17.0

### Minor Changes

- adbbde0: `recall` and `session_recall` now say when a recalled user message was sent: `[Recalled user message seq 12, sent at 2026-12-13 10:00 UTC. Original content follows verbatim.]` (for `session_recall`, after `from session "<id>"`). The lowerings put that time in front of every user message; once a message is folded away by compaction its time went with it, and recalling it now brings both back. Headers for tool results, replies and handoffs are unchanged.

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0

## 0.16.0

### Minor Changes

- 3eca307: **Breaking rename:** `forks()` is now `branches()`. Now that a branch may be a fresh agent rather than a copy of the model, the names say what things are. Stored values are unchanged (`fork.task`, `fork.message`, `fork.reply`), and `fork_send` calls already in a session's log are still recognised by `branchMessagesOf` and by `branch_send` / `branch_stop` when they look up a branch.

  | before                                                          | now                                                                   |
  | --------------------------------------------------------------- | --------------------------------------------------------------------- |
  | `forks({ dispatch })`, socket `forks`, warnings `[reins/forks]` | `branches({ dispatch })`, socket `branches`, `[reins/branches]`       |
  | `fork_send` tool, `FORK_SEND_TOOL_NAME`                         | `branch_send`, `BRANCH_SEND_TOOL_NAME`                                |
  | `ForksOptions`, `ForkDispatch`, `ForkDispatch.forkToolCallId`   | `BranchesOptions`, `BranchDispatch`, `BranchDispatch.startToolCallId` |
  | `forkTaskOf`, `forkMessagesOf`                                  | `branchTaskOf`, `branchMessagesOf`                                    |
  | `FORK_TASK_SOURCE`, `FORK_MESSAGE_SOURCE`, `FORK_REPLY_SOURCE`  | `BRANCH_TASK_SOURCE`, `BRANCH_MESSAGE_SOURCE`, `BRANCH_REPLY_SOURCE`  |

  Let sessions settle before upgrading: a `fork_send` call still pending when the new version resumes is closed as not executed ("Tool not available on resume").

  New in `branches()`:

  - `kinds` adds a `delegate({ task, to })` tool: hand a task to a fresh agent of one of your kinds (up to 8, each described in one line — what it carries, what it can't see). The branch session starts with the task only (`payload.meta.delegateKind`); `dispatch` gets `agentKind` and `atSeq: 0`, and `branchTaskOf` returns `agentKind`. Branch messages carry `agentKind` too.
  - `stop` adds a `branch_stop({ branch, note? })` tool: the model stops a branch it started. Your `stop` starts the stop with `by: "parent"` and returns at once (`agentFor(kind).stop(...)` with the server handler); `branches()` waits up to `stopWaitMs` (default 10 s) for `settled` and puts the outcome in the tool result, or says the stop was requested and calls your `afterLate` once the branch settles, where you record the reply without waking the main session.
  - `branchReplyDraft` words a stop by who did it (`reply.stoppedBy`, now any core `StopBy`): the user (says it did not fail and that the user's intent may have changed; says nothing about resuming), the host (unchanged), the main session (`branch_stop`), or together with the main session (`cascade`: says it did not fail and that `branch_send` resumes it).
  - `branchApprovalCommentsOf(rows)` and `approvalCommentDraft(branch, comment, { who? })` pass a comment the approver wrote on a branch's approval card to the main session (`source: "fork.approval_comment"`, `trust: "principal"`), saying the branch received it and is handling it.
  - The README recipe now covers agents per kind sharing one store and slot registry, routing a branch's HTTP requests to its kind (`routeByKind`), `branch_stop`, stopping branches with the main session through the server's `onStop` (`cascadeStop`), and approval comments.

  `memory({ readOnly: true })` makes the whole memory read-only: the tool offers only `view` with its own description and schema, other commands are refused without touching the store, the rules say it is read-only, the tool is replayable, and the missing-`writeIf` warning is not raised.

- 76376de: **Breaking:** `budget()` no longer has a `contextTokens` limit. It could only pause a run, never compact, and resuming did not clear it. To cap how large a request gets, set the model's `contextWindow` lower instead: compaction requests (75% / 80%), auto-folding and `perception()` all follow it. Passing `contextTokens` — or any key other than `totalTokens`, `turns`, `toolCalls`, `wallMs` — to `budget({ limits })` or `perception({ limits })` now throws at construction, and `perception()` now rejects a non-positive limit as `budget()` does. `perception()` never reports `contextTokens` as the tightest limit. A batch finished on resume is checked against all limits (they are all per-run now). `budgetUsedOf()` no longer returns `contextTokens`, and `BudgetDimension` is down to the four per-run limits.
- 3368f15: `branchReplyDraft`: the reply of a branch the user stopped now says the user stopped it, that it did not fail, and that the user's intent may have changed — so the main session's model confirms what the user wants before redoing or continuing the work, by itself or in another branch (live tests: 20/20 and 10/10 across two model families; without the last sentence one family redid the work itself about a third of the time once more tools were bound). It deliberately says nothing about resuming. `branchReplyOf` adds `stoppedBy` to stopped replies (read from core `run_paused.stoppedBy`); a branch closed by the host (`RunStop("host")`) keeps the old wording. A `BranchReply` you build by hand with `stopped: true` and no `stoppedBy` is treated as a user stop and gets the new wording; pass `stoppedBy: "host"` for the old one.
- 348fb30: A branch that hit a per-run limit is reported to the main session as exactly that: the limit caps each run, the branch did not fail, `branch_send` continues it with a fresh run budget, which time this is on the task, and — if the model continues it — that it should cc the user (an FYI, not a request for approval). `BranchReply` for such a pause carries `budgetPauses` (how many per-run-limit pauses since the branch's task, this one included). Other pause codes keep the short `paused (<reason>)` notice. To have a person decide instead, hold back replies with `code === BUDGET_PAUSE_CODE` in your delivery hook.

  `approval()`'s standing rules no longer say "Do not repeat the call while it is waiting" (the run pauses while a call waits, so the model is never asked then), and `ttlMs` no longer appends an expiry rule: `APPROVAL_EXPIRY_RULE` is removed. The expired-approval result still tells the model it may call again. The system prompt of every agent with `approval()` changes; a resume checked against the whole config hash (not the narrower model and pending-tool digests) reports a config drift once.

  A rule that throws is denied with `policy <id> threw while being evaluated and is treated as a denial` — the exception message no longer reaches the model (it still goes to `onError` / the warning).

  `renderTranscript` says who stopped a run (`run stopped by the user`, `… by the parent session`, `… together with the parent session`, `… (closing calls left by an interrupted run)`); `session_search` answers a malformed page from your source with `SEARCH_MALFORMED_TEXT` instead of "try again later"; a pin carried across a handoff keeps its `trust`. New export `compactRules({ force, recall })` gives the default compact rules for a given setup (`COMPACT_RULES` is the default combination; the text is unchanged).

- cd4a54e: **Breaking:** when the projection chain has no threshold fallback (a custom `projection.strategies` without `budgetTruncate`), `perception()`, `compact()`'s compaction requests and its default rules no longer tell the model that the harness cuts the oldest turns mechanically. They only drop that claim; nothing new is said in its place. With the default chain every word the model sees is unchanged.

  - `PerceptionReading.autoFoldAt` and `CompactRequestInfo.autoFoldAt` are now optional and only present when the chain has a fallback. A custom `render` that interpolates `${info.autoFoldAt}` straight into a template would print `undefined`; handle the missing case.
  - `compactRules()` takes `autoTruncates` (default `true`); `false` drops the last rule line and the tail of the request line. New constant `COMPACT_REQUEST_RULE_NO_FALLBACK`.
  - Custom `compact({ rules })`, `force.render` and `perception({ render })` are not rewritten; keep them consistent with your chain yourself.

  Resuming a paused run is not affected: resume checks compare the model and the pending calls' tools, not the system prompt. Only paused states from releases before those checks compare the whole config and would see the shorter rules as drift.

- a24e2d7: `compact()`'s request to compact at 75% / 80% of the context window is now a `system_note` of kind `request` (it was `budget`); the model sees `<system_note kind="request">`. `isCompactRequest` still recognises requests by `meta.compactRequest`, so requests in older logs keep counting.
- 3e86826: **Breaking:** `BranchReply.subagents` is removed (sub-agent pauses no longer exist in core).
- 6a29ba5: **Breaking:** branch messages are split by author (wording unchanged, square brackets dropped).

  - A branch reply is now up to three parts: the framework notice (`trust: "system"`, e.g. `Reply from branch "<id>":`), the branch's own words (the event's trust, untrusted), and a truncation note (system). A reply without branch words is a system event. To recognise branch replies, match `provenance.source === "fork.reply"`, not `trust === "untrusted"`.
  - Branch tasks (`fork`, `delegate`) and `branch_send` messages are two parts: the opening line (`trust: "system"`) and the model's text; the event's trust is `model`, so the branch sees them in a relayed frame. Logs written before this release still match for retries and collisions. `BranchDispatch.draft` for `branch_send` changes shape accordingly.
  - `fork`, `delegate`, `branch_send` and `branch_stop` declare `resultTrust: "system"`; `branch_stop` puts the branch's last words in a separate untrusted part.
  - `recall` and `session_recall` headers name who wrote a recalled user message (e.g. `host("fork.reply")`) instead of calling every one a user message.
  - Tool names, tool call ids and branch / session ids echoed in framework text are JSON-quoted (`haltedText`, approval denials).
  - `lastVisibleUserMessage` returns `{ eventId, text }`; `handoff()` passes the id as `triggerEventId`, so a reused trigger message keeps its author and per-part trust.

### Patch Changes

- 40dad54: The `handoff` receipt now ends with when the handoff is cancelled: "If the user sends a new message before the handoff takes effect, it is cancelled and this session continues; call handoff again if a fresh session is still the right move." The rule itself is unchanged (a user message after the receipt has always cancelled a handoff that had not happened yet, e.g. after a stop or when the user speaks while approving another call in the same batch), but the model was never told. Without it, the model often told the user that a new session would carry on with the work, when no new session was coming.
- Updated dependencies [cd4a54e]
- Updated dependencies [a24e2d7]
- Updated dependencies [3e86826]
- Updated dependencies [348fb30]
- Updated dependencies [3eca307]
- Updated dependencies [be19570]
- Updated dependencies [6a29ba5]
  - @reinsjs/core@0.22.0

## 0.15.0

### Minor Changes

- ce6ff26: `pins()` and `handoff()` now see pins written earlier in the same batch (`ctx.batch.events`).

  - `pin`: replacing the same old note twice in one reply no longer leaves both new notes alive — the second call is refused as "already replaced"; pinning the same text twice in one reply is a no-op; replacing a note pinned earlier in the same reply supersedes it.
  - `handoff`: the pins carried to the new session are settled at the end of the turn, so a pin written or replaced in the same reply — before or after the `handoff` call — travels with its current text, not the old one. The tool result no longer counts the pins (the count is only known at the end of the turn); it now promises "any pinned notes still in effect at the end of this turn". With `carryPins: false` it does not mention pins at all, and neither do the `handoff` tool description and the rules prompt (new `handoffToolDescription(carryPins)` / `handoffRules(carryPins)`; the default text is unchanged, so the config hash changes only for `carryPins: false`). The next-steps and trigger-message parts are unchanged.
  - `compact`: a pin that replaces an older one earlier in the same reply is now taken into account when the `compact` call in that reply decides which notes survive, so the replaced note is no longer listed in `pinsKept` and the receipt's "N item(s) carried over verbatim" count is right. What the model sees on the next turn was already correct; `decidedBy` is unaffected.
  - `carriedPins(ctx, extra?)` takes an optional list of extra events (the handoff module passes `ctx.batch.events`): their pins follow the visible ones, deduplicated by `seq` (unique within a session, unlike ids your `newId` produces). Its superseded set now also covers the current turn's projection and `beforeModel` notes, so a host pin that changed in the same turn as a handoff no longer carries both the old and the new text.

- a6ecb1d: New opt-in module `clock()`: a `current_time` tool the model calls when a task depends on today's date. It returns the current UTC time and, for each IANA time zone the model passes (`timeZones`, up to 10), the local date, weekday, time and UTC offset there; each line starts with the name the model passed, and an unknown zone gets a line saying so rather than an error. The model picks the time zone (for example an ad account's, learned from your tools); `defaultTimeZone` adds one zone when it passes none, and `now` lets you share a clock with the loop. Nothing is injected into the system prompt, so installing it leaves the prompt and its cache unchanged. Offsets are computed from the formatted local time rather than read from ICU's `longOffset` name, so the output is identical on Node, Bun, Deno, workerd and Vercel Edge (zero offset is written `GMT+00:00`).
- 682c8d1: Two sessions editing the same memory file no longer silently overwrite each other. When the `MemoryStore` has `writeIf`, the memory tool's `str_replace`, `insert` and single-file `rename` write back only if the file is still what they read; otherwise the call fails with "The file … was changed or removed by another session after it was read; nothing was written. View it again and redo the edit." (a rename renames nothing and removes the copy it had just written), and no `memory_op` is recorded. `create`, single-file `delete` and directory-level `rename` / `delete` are unchanged. A store without `writeIf` — including a wrapper that forwards only `list` / `read` / `write` / `delete` — falls back to plain overwrites and `memory()` warns once. `MemoryFs` gains the matching optional `writeIf`, which `bindMemoryFs` provides when the store has it.
- a032c3f: `sessions()` gets a fourth tool, `session_search({ query, cursor? })`, when the source has an optional `search` callback: the model can find which past session mentioned a literal value instead of reading them one by one. The host only returns hit positions (`{ hits: { sessionId, seq }[], sessions?, cursor?, incomplete? }`) for the sessions the asking session's owner may see; reins reads each record itself, checks `canRead` again for every other session before showing anything, and lists positions that no longer contain the text by seq only. The result says when the search did not reach the end instead of claiming there is no match. New option `searchHitsShown` (default 30, max 50) caps the hits shown per page. Without `search` nothing changes — same tools, same rules text, and a host tool named `session_search` does not collide.

  `session_recall` now reads only the record it returns, except for tool calls and results (which still read the session to pair them); its output is unchanged.

- d73a8f5: `branchReplyOf` now carries `subagents` on a paused reply when the branch's `run_paused` lists them (see `@reinsjs/core`): a sub-agent of the branch that paused without waiting for an answer from outside — aborted, out of budget, stalled on compaction — with the child session and its own pause code, so you can tell it apart from the branch's own budget pause. Such a pause no longer puts the sub-agent into `awaiting`, so a branch in that state is delivered right away like any other budget / host pause.

### Patch Changes

- 9e6d1fa: `budget()` now also checks at the end of a batch finished on resume (`ctx.batch.resumed`: calls run after an approval, or the last client result filled in by `input`), so a resumed run can no longer execute a whole extra batch past `toolCalls` (or `totalTokens` / `turns` / `wallMs`). This applies to the default loop only: the TanStack AI adapter does not call `onTurnEnd` for a batch finished on resume. Only those four per-run limits are checked there: `contextTokens` is still checked only after a model request, since the reading it would see is inherited from the previous run.
- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0

## 0.14.0

### Minor Changes

- a6f96fb: `memory({ index })` gains two options. `firstLineMaxChars` sets how much of a longer file's first line the index keeps (default 300; `Infinity` keeps it whole). `onError(error, scope)` receives every failure to build the index — the store can't be listed or read, some files can't be read, or `namespace` throws or returns an invalid value — with the `{ sessionId, principal }` it happened for, at most once per attempt to build the index; when it is set, those failures are no longer warned. A callback that throws or rejects is warned once and never affects the run. Defaults are unchanged.

## 0.13.0

### Minor Changes

- 5af71a5: core: `forkPointOf(timeline, toolCallId)` returns the seq of the last event before the model turn that made that call — where to fork a session so the branch has everything the model saw but not the call itself or the other calls of that turn. Takes raw rows as `EventLog.read` yields them; relies on a turn's model output being contiguous in the log, which `runLoop` guarantees.

  brain: new opt-in module `forks({ dispatch })` lets the model hand a task to a branch of itself that works in parallel. `fork({ task })` copies the session up to `forkPointOf`, writes the task into the branch (`actor: "model"`, `provenance.source: "fork.task"`) and asks your `dispatch` to start a run on it; `fork_send({ branch, message })` asks `dispatch` to deliver more instructions to a branch this session started. You run branches (same agent definition, same `EventLog` / `BlobStore` / registry) and deliver the branch's final reply back with `branchReplyOf` + `branchReplyDraft` — an `untrusted` `user_message` with `provenance: { source: "fork.reply", ref: "<branch>#<seq>" }` — through in-process input only (`runLoop` / `agent.run`, `pullInput`, `agent.submit`): sent over HTTP it would be rebuilt as the user's own message. `dispatch` must be idempotent by `deliveryId` (both tools are replayable). `forkMessagesOf` rebuilds the `fork_send` messages from the main session's log for recovery after a crash, and `forkTaskOf` tells a branch from other sessions. Branches cannot fork; the TanStack AI adapter path is refused at run time. The README has the full host wiring for `createAgent` / the server handler.

- dee9d5d: memory: new `index` option. With `memory({ index: true })` the model gets an index of its memory directory at the start of each session and after every compaction — files in path order, short ones (≤ 100 tokens) in full, longer ones by their first line, empty layers declared in `directories`, capped at 8000 tokens with "…and N more files" — so it no longer has to `view /memories` before every task. The index is a resident pins snapshot named `memory-index` (taken at segment start, not refreshed mid-segment, replaced after compaction, not carried through handoff), read through the same namespace and key mapping as the `memory` tool. An empty directory gets a one-line note; if the memory can't be read, the note tells the model to view `/memories` itself (it does not fall back to an older index, which may no longer be true); files that fail to read on their own are left out and counted in the closing line, with one warning. With the index on, the rules switch to `MEMORY_INDEX_RULES`: no "view first", and files should be named after their content and open with a one-line summary; without it the rules are unchanged. The index is untrusted content by default, like the result of `view`; pass `index: { trust: "system" }` if your memories only hold what the user asked for. Options: `fullFileTokens`, `maxTokens`, `trust`. Exports `renderMemoryIndex`, `loadMemoryIndex`, `MEMORY_INDEX_PIN_NAME`, `MEMORY_INDEX_RULES`, `MemoryScope`, `MemoryIndexOptions`.

  `memory({ namespace })` is now declared as a method taking `MemoryScope` and receives `{ sessionId, principal }` on both the tool path and the index path, so the two can't disagree. Functions annotated with the full `ToolContext` still compile, but other fields are now undefined. If several principals share a session, derive the namespace from the session's owner: build `memory()` per request with the owner closed over, or encode the owner in the session id.

  pins: a resident snapshot spec accepts `trust: "untrusted"` for content the model or a third party wrote; the default stays `"system"`, and a change of trust counts as a change. A new snapshot now supersedes every live copy of its spec, not just the last one, so two `pins()` instances that declare the same name no longer pile up a copy per compaction (declare each name once all the same).

  The README recipe for resident context now uses the current ticket as its example. If you built your own memory index on a `pins()` snapshot named `memory-index`, remove it when you switch to `index`: sessions that already hold your copy keep it until the next compaction replaces it.

- edb1675: core: `transcriptOf(rows)` turns the raw rows of one session (as `EventLog.read` yields them) into conversation rows — user messages (author as recorded, with `provenance.source`), replies, one `tools` row per model turn (each call with full arguments, the `seq` of its result and a status: `ok`, `error` with the first line of the result, `denied`, `awaiting_approval`, `pending`), handoffs out and in, and run endings (error, stopped, paused). Thinking, other notes, compactions, operational and `ext.*` events are left out and media is only counted; an event that cannot be upgraded or has a malformed payload becomes an `unreadable` row instead of failing the session. New kinds may be added: keep a `default` branch. Also new: `isEventShell`, and the session id rule moved from `@reinsjs/server` into core as `SESSION_ID_RE`, `SESSION_ID_MAX` (256) and `isAddressableSessionId`.

  brain: new opt-in module `sessions({ source })` lets an agent look back at its own past sessions with three tools — `session_list`, `session_read` (paged transcript) and `session_recall` (one record verbatim by `seq`, spilled results read from the `BlobStore`). Your `SessionSource` decides which sessions are the agent's: `list` and `canRead` receive the asking session's id, and only a literal `true` from `canRead` opens a session other than the current one — anything else, including a throw, reads as "no such session". Decide from the asking session's owner rather than from `principal`, and do not put authorization into the cursor (it comes back through the model). Results are untrusted; every free-text field is JSON-quoted so recorded text cannot pose as a transcript line. `renderTranscript` is exported for hosts that put past work in front of a model themselves. Options: `pageChars` (8000), `listLimit` (20), `warn`.

  server: imports `SESSION_ID_RE` from core; request validation is unchanged.

### Patch Changes

- 2979468: brain: tighten the wording of the built-in rules and status notes. The model's own `compact` is "fold" and the harness's mechanical fallback is now consistently "cut" (the perception note and the first compaction request used to say the harness "folds", which reads as if it compacts on the model's behalf); the last compact rule now says the fallback writes no summary, only a list of what was removed. The "check your pins before compacting" reminder lives only in the pins rules (and no longer claims folded results are reachable only through `recall`, which is wrong under `compact({ recall: false })`). The approval rules get a `## Tool permissions` heading like the other modules, and the memory rule now says the session may end at any moment rather than that the context may be reset. The rules sit in the system prompt, so hosts using the default rules will see one prompt-cache miss after upgrading.
- 8189f56: pins: a resident snapshot that returns nothing is no longer re-taken on every turn. When a session had never had a copy of a snapshot, every turn counted as "due", so a `snapshot` returning `undefined` (an empty memory index, a failed read caught inside it) was called once per model turn, and the first data to appear mid-segment — say the first memory file the model wrote — was injected as the snapshot, contradicting "not refreshed within a segment". Now an empty result is retried at the next segment start, and, while the session has never had a copy, at the first turn of the next run (this still covers installing a snapshot into an existing session). Snapshots that return text behave exactly as before.
- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0

## 0.12.1

### Patch Changes

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0

## 0.12.0

### Minor Changes

- 3be9940: `lazyTools()` can fold groups of menu tools into one line each. New options `groups` (group name → one-line summary), `groupOf(tool)` and `collapsed` (which groups to fold this run — an array or a possibly async function of the `SocketSetup`; all declared groups by default). A folded group shows as `- <group> (N tools): <summary>` after the per-tool menu; when a run has folded groups, `tool_find` also takes `groups` and returns the listed groups' tools (names and summaries), and tools in a folded group can still be loaded by name directly. New exports: `LAZY_GROUP_RE`, `expandedLazyGroups(timeline, groupNames)` (the groups the model asked to list in successful `tool_find` calls), `LazyToolGroup`, `LazyMenuGrouping`, and the model-visible texts of the grouped form (`LAZY_COLLAPSED_GROUPS_HEADER`, `TOOL_FIND_GROUPED_TOOL_DESCRIPTION`, `TOOL_FIND_GROUPED_INPUT_SCHEMA`, `renderLazyGroupListing`, `groupInNamesText`, `toolInGroupsText`, `notAGroupText`); `toolFindResultBound` takes an optional `declaredGroups`; `lazyMenuOf` takes an optional third `grouping` argument and returns `groups`, `renderLazyToolMenu` an optional `groups` argument. Runs without a folded group are unchanged byte for byte: same system prompt, same `tool_find` description, schema and messages. Recipe in the README, "Folding tool groups".

## 0.11.0

### Minor Changes

- 90f5bd2: Modules that bring their own tools — `compact()` (`compact`, `recall`), `spill()` (`fetch_blob`), `pins()` (`pin`), `handoff()`, `memory()`, `skills()` (`skill_read`) and `lazyTools()` (`tool_find`) — now stand down when a tool of the same name is already bound before them (a host tool, or one from a socket registered earlier such as an MCP server). The loop keeps the first tool of a name, so before this the module's rules sent the model to someone else's tool and its hooks treated that tool's calls as its own: a spilled result fetched from an MCP server, an MCP `handoff` call ending the session, an MCP `compact` call folding history. Now the module registers neither its tools nor its rules for that run, its hooks stay idle, and it warns once. `spill()` then passes results through unspilled, as without a `BlobStore`; `pins()` keeps the host's pins and drops only the `pin` tool, as with `tool: false`. Passing the module's own tool object in the host's `tools` is not a clash. `compact()`, `pins()` and `handoff()` gain a `warn` option for this. Because the check needs the tool table, these modules' `tools` and `systemPrompt` contributions are now functions of the socket setup: code that read `spill().systemPrompt` or `handoff().tools` as plain values should resolve them with `resolveSocketContributions` from `@reinsjs/core`.
- ff0a333: `compact({ recall: false })`: the default rules, the `compact` tool description and the manifest headings no longer tell the model to use `recall({ seq })`, which it does not have; the manifest is still listed, headed "still in the session log, by seq". New exports `compactToolDescription(recall)`, `COMPACT_RECALL_RULE`, `COMPACT_NO_RECALL_RULE`, `MANIFEST_HEADING_NO_RECALL` and `MEDIA_MANIFEST_HEADING_NO_RECALL`; `renderCompactionSummary` and `planCompaction` take an optional `recall` flag (default `true`, output unchanged).
- 984548c: `memory()`: the value returned by `namespace(ctx)` is now validated before every call. It must be `""` or a canonical path (leading `/`, no trailing `/`, no empty, `.`, `..` or `memories` segments); otherwise the call fails with `isError`, touches no keys, and `warn` reports the first invalid value once per `memory()` instance. Previously any string was used as-is, so prefixes such as `/a` and `/a/memories/x` could nest and let one principal read and write the other's memories.
- 72902cd: `skills()`: a `memories` path segment is now reserved for the memory tool. A `root` containing one (such as `/t/memories`) is refused at construction, and any skill key with one — a skill named `memories`, or a supporting file under a `memories/` folder — is skipped from the menu and reads as nonexistent through `skill_read`. Previously a host whose `memory({ namespace })` returned the skills root (or a skill folder) let the model write a file that `skill_read` then returned with system trust.

### Patch Changes

- 70f2247: `approval()`: a rule's `summary()` that throws is now treated like a throwing `match()` — the call is denied (fail-closed) with the rule id as `by`, instead of the error escaping `runLoop` and leaving the call pending for every later run.
- fa0e6c9: Copies of a module's own tools are no longer mistaken for someone else's. Modules that bring their own tools (`compact()`, `spill()`, `pins()`, `handoff()`, `memory()`, `skills()`, `lazyTools()`) recognised them by object identity, so a `beforeModel` patch that copies the tool table (for example `ctx.tools.map((t) => ({ ...t }))` to reword descriptions) silently switched them off: `spill()` stopped spilling, `handoff()` no longer ended the run, `lazyTools()` sent every lazy tool in full, all without a warning. A host that put a copy of a module's tool in its own `tools` was also treated as a name clash. A tool now counts as the module's own when it is the same object, or has the same name and the same `execute` function; a same-name tool with a different or wrapped `execute` still does not.
- bda7466: The default `budget()` pause note no longer promises a fresh budget for `contextTokens`. That limit is the size of the latest model request, and a resumed run inherits it from the log, so resuming does not reset it. Each turn is checked against the request that turn made, before any compaction in it takes effect, so a resumed run pauses at least once more, and the limit clears only once a later request is smaller (after the model compacts, or the session hands off). The note now says so when `contextTokens` is among the hit limits, and still says resuming starts a fresh budget for `totalTokens`, `turns`, `toolCalls` and `wallMs`. The README and the `BudgetLimits.contextTokens` docs say the same.
- 1c6fc8c: The folded-results list, `recall`'s answer for a spilled result and the `recall` tool description now say the same thing about spilled outputs: read them with `fetch_blob` "if that tool is in your tool list". The list used to state it unconditionally, though a run may not have `fetch_blob` (`spill({ tool: false })`, or spill removed later).
- ac5e3ad: `handoff()`: an interrupted handoff intent is no longer rebuilt from the timeline once a user message follows the handoff receipt. Previously, after a user stop followed by a new message, a plain-text reply still ended the run with `status: "handoff"`. Rebuilding is not limited to the settling turn, so the TanStack adapter (whose settling batch has no `onTurnEnd`) still honours a handoff scheduled alongside a call that needed approval.
- 40c82dc: `memory()`: the `memory` tool now declares `replayable: false`. It stays `risk: "low"` (no approval), but `insert` / `str_replace` / `delete` / `rename` are not idempotent, so a call interrupted after it started is no longer re-run on resume; it settles as "outcome unknown" instead. Each memory call now writes a `core.tool_started` event before it executes.
- 13ec412: The perception reading now counts the threshold compaction that the projection creates in the current turn. Before, it counted only the timeline snapshot taken at the start of the turn, so on the turn where the fallback folded the oldest turns the note still said `Compactions so far: 0 (nothing has been folded; everything above is verbatim)` while the folded summary sat at the top of the same view, and every later count lagged by one. The session token total uses the same up-to-date timeline.
- 7702219: `pins()`: the `pin` tool's "already pinned" check and its `replaces` lookup now only match notes still in effect. Pinning a note back after it was replaced pins it again (instead of answering "Already pinned" while the note would not survive the next compaction), and `replaces` pointing at a note that was already replaced is an error that says so (instead of leaving both the current note and the new one in force).
- 252764c: Wording made consistent about getting folded content back. The default threshold summary no longer says removed events "can be recovered by the host"; it states that they remain in the session log, and the module that provides a recall tool says how to use it (with `compact()`, `recall`). `recall` on a tool result whose output was spilled now returns a normal (non-error) result pointing to the blob and `fetch_blob` "if that tool is in your tool list", so `haltOnFailure` no longer holds back the rest of the batch.
- 84ae969: `skills()`: the "a tool named `skill_read` already exists" check now also covers tools contributed by sockets registered before `skills()` (for example an MCP server exposing `skill_read`), matching `lazyTools()`. Previously only host tools were checked, so the menu pointed the model at another socket's tool.
- e79c6a2: `spill()`: the first-slice `end` suggested in a spill notice is now what one `fetch_blob` call can return (the smaller of the tool's `resultPolicy.maxTokens` and `maxResultTokens`), so following it is never clipped; and the default `previewChars` is derived from the tool's effective limit instead of the module-wide one, so a tool with a small limit no longer gets a preview larger than that limit.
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

## 0.10.1

### Patch Changes

- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0

## 0.10.0

### Minor Changes

- 12d9343: `recall({ seq })` also brings back a folded user message verbatim, media included, so a screenshot the user pasted earlier is no longer lost once `compact` folds it. A compaction summary gets a second list (`MEDIA_MANIFEST_HEADING`) of folded user messages that carried images, video or audio, the receipt counts them, and the `compact` / `recall` tool descriptions and rules text mention them. The recalled message comes back as a tool result and is therefore `untrusted`. Summaries without media are unchanged; `manifest: false` turns the new list off as well. The rules text and tool descriptions changed, so the config hash of runs using `compact()` changes too.

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0

## 0.9.0

### Minor Changes

- f8a3550: `budget()` pauses with `code: "reins.budget"` (`BUDGET_PAUSE_CODE`; pass `code: (hits) => string` to compute your own; pause codes are lowercase, so lowercase a dimension name before using it) and `compact()` pauses on its consecutive-compaction limit with `code: "reins.compact_stalled"` (`COMPACT_STALLED_PAUSE_CODE`). Both still use `reason: "budget"`; the code is what tells them apart afterwards.

### Patch Changes

- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0

## 0.8.8

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1

## 0.8.7

### Patch Changes

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0

## 0.8.6

### Patch Changes

- Updated dependencies [fba2410]
  - @reinsjs/core@0.13.0

## 0.8.5

### Patch Changes

- Updated dependencies [e820efb]
  - @reinsjs/core@0.12.0

## 0.8.4

### Patch Changes

- Updated dependencies [b79d193]
  - @reinsjs/core@0.11.0

## 0.8.3

### Patch Changes

- Updated dependencies [45bfc8d]
  - @reinsjs/core@0.10.0

## 0.8.2

### Patch Changes

- Updated dependencies [179f891]
  - @reinsjs/core@0.9.0

## 0.8.1

### Patch Changes

- fc3dffa: perception: a `contextTokens` limit at or above the model's context window (`contextLimit`) no longer counts toward "Run budget remaining". A single request cannot exceed the window, so that limit's remaining share just restated the context-usage line. Limits below the window are still reported. With only such a context limit configured, the budget line is omitted.

## 0.8.0

### Minor Changes

- 54fed37: Sockets can now see the current tool batch. `TurnContext.batch` (`ToolBatch`) lists the batch's tool calls, the results logged so far (in `beforeTool`, only those of earlier calls), the ids left waiting for approval, a client result or a paused sub-agent, and `resumed` when the batch is one a previous run left unfinished. It is one object updated in place during the turn. core also exports `ToolResultEvent` and `toolBatchOf(timeline, pending)`, which locates the batch of leftover calls. **`batch` is a required field**: a host that builds `TurnContext` objects itself (for example in socket unit tests) or runs its own copy of `runLoop` must fill it.

  brain adds two opt-in sockets. `haltOnFailure({ counts?, applies? })` holds back the later calls of a batch once an earlier one failed or is still waiting: each gets an error result naming that call, and nothing runs. Register it first. `stopAfter({ tools })` ends the run (`done`) at the end of a turn in which the model successfully called one of `tools`, when nothing else in the batch failed or is pending. A batch resumed after an approval also ends the run, unless the resumed run brought new user input. Register it after `handoff()` and before `compact()` / `budget()`.

  adapter-tanstack-ai fills `ctx.batch`. Because the engine checks a whole batch before running any of it, `beforeTool` sees no results from the same batch and `held` stays empty. A resumed batch gets no `onTurnEnd` on this path.

### Patch Changes

- Updated dependencies [54fed37]
  - @reinsjs/core@0.8.0

## 0.7.3

### Patch Changes

- Updated dependencies [2569456]
  - @reinsjs/core@0.7.0

## 0.7.2

### Patch Changes

- Updated dependencies [a2ee718]
  - @reinsjs/core@0.6.0

## 0.7.1

### Patch Changes

- Republish with the built output: 0.7.0 was published from a stale build and does not contain the `memory({ directories })` option.

## 0.7.0

### Minor Changes

- memory: new `directories` option declares standing directories (and their ancestors). An empty one views as an empty directory instead of "does not exist", and is listed when the model views its parent. Writes are unchanged: a standing directory cannot be written as a file or renamed onto, and deleting or renaming an empty one reports that it is empty.

## 0.6.0

### Minor Changes

- 276988e: Resident snapshots in `pins()`: a host spec can be `{ name, snapshot }`, where `snapshot(ctx)` may be async. It is taken when a segment starts — the session's first turn and the first turn after every compaction (model, forced or threshold) — and appended as a host pin only when it differs from the copy in view; within a segment it is not called again. When it changes after a compaction, the old copy is superseded and dropped from that same turn's request, so the model sees exactly one. Snapshot pins carry `meta.pin.snapshot: true` and are not carried through `handoff` (the new session takes its own). Use it for an index of the model's memory or the item it is working on, so compaction folds the work but not the context the model works from; README has a recipe. The segment helpers `modelActedSinceLastCompaction` and `timelineSoFar` moved to a shared file and are still exported from the same place. Also fixes the README example, which passed `pins({ host })` instead of `pins({ pins })`.

## 0.5.0

### Minor Changes

- 0455c28: Deliver `compact`'s request as a directive and ask twice. `SystemNotePayload` gains an optional `directive: true` for notes that ask the model to act; `@reinsjs/lowering-fetch` (all three protocols) and `@reinsjs/lowering-pi` send those as a framed `<system_note>` user message even when the model accepts mid-conversation system messages, and record the landing as `lossy(user-role)`. Measured on a pooled DeepSeek relay, the same request was ignored 4 of 4 times as a mid-conversation system message and followed 5 of 6 times as a framed user note; the official DeepSeek endpoint followed it 6 of 6 either way. Other notes (perception, pins) keep their current landing, and notes already in a log keep theirs, so cached prefixes do not change on upgrade. `compact({ force })` now asks at two lines by default (`at: [0.75, 0.8]`; a single number still works), uses blunter wording on the second request (`CompactRequestInfo.attempt`), skips the turn right after a compaction until the model has acted, and marks requests as directives unless `force.directive` is `false`.
- 24ba407: Ask the model to compact before the mechanical fallback kicks in. When the real context passes a soft line (`compact({ force: { at } })`, default `0.75` of the window) and nothing has been compacted since the last request, `compact` appends one runtime note at the end asking the model to call `compact` before doing anything else. A compaction made after such a request is recorded as `decidedBy: "forced"` (new value on `CompactionPayload.decidedBy`: the harness picked the timing, the model wrote the summary). The request is made once per segment; if the model ignores it, threshold truncation still folds mechanically at `contextLimit - reserveTokens`. Appending at the end keeps the prompt cache intact, unlike forcing `tool_choice` or narrowing the tool list. Pass `force: false` to turn it off (the default rules then drop the sentence that promises the request); `force.render` customizes the wording. `@reinsjs/eval` counts the new value separately (`CompactionCounts.forced`). The default `COMPACT_RULES` text gains one line, so sessions paused under an older version see a config change on resume.

### Patch Changes

- Updated dependencies [0455c28]
- Updated dependencies [24ba407]
- Updated dependencies [4a57a7a]
  - @reinsjs/core@0.5.0

## 0.4.0

### Minor Changes

- 6b390d0: perception: the default render no longer reports session tokens used or unfolded turns (both stay in `meta.reading` and are available to a custom `render`). Session tokens counted cache reads, so a fresh session crossed several tiers within a few steps and each crossing appended another note the model could not act on. The compactions line keeps its "what was folded" note. compact: the default rules no longer name the perception note's title, so they hold when the host renders its own status notes or does not install perception.

### Patch Changes

- fb032c1: core: the projection's threshold fallback now compares the calibrated context size — the estimate plus the fixed overhead the estimate cannot see (system prompt, tool definitions, thinking), measured from the last `budget_usage` — against `contextLimit - reserveTokens`. Before, it compared the raw estimate, so perception could report "≥85%, the harness auto-folds at 85%" while no fold happened, and a system prompt plus tool table larger than the reserve could overflow the window before the fallback ever fired. `contextOverheadOf` moves to core (brain still re-exports it) and returns 0 when the last usage record yields a non-finite value, so a malformed `budget_usage` cannot fail the run at start; `ProjectionStats.overheadTokens` is new; `project({ budget: { overheadTokens: 0 } })` restores the old comparison. The fallback now fires earlier by that overhead, and `reserveTokens` is effectively the output reserve.
- Updated dependencies [fb032c1]
  - @reinsjs/core@0.4.0

## 0.3.0

### Minor Changes

- a3afbf9: `lazyTools()` builds its menu from every tool bound before it (`SocketSetup.tools`), not only the host's — so tools contributed by an earlier socket, such as `mcpTools({ override: (t, info) => info.annotations?.readOnlyHint ? { ...t, lazy: true } : false })`, are disclosed on demand too. Register `lazyTools()` after the sockets that feed it; `lazy` tools from sockets registered later are still never hidden, and the module now warns once naming them. The "already has a tool named tool_find" check likewise looks at everything bound before it. `lazyMenuOf()` keeps its signature (the parameter was renamed).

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

- 19e9820: New module `lazyTools()` — tool discovery for large host tool tables (the consumer of `Tool.lazy`). Host tools marked `lazy: true` appear in the system prompt only as a menu (name + one-line summary); the model loads the ones a task needs with `tool_find({ names })`, which returns their full description and input schema, and from the next turn on those tools are part of the request's tool list. Which tools are loaded is rebuilt from the session timeline (the `tool_find` calls and their non-error results), so pause / resume, later runs on the same session and process restarts all agree; the bound tool table (`tools_bound`, config hash) still holds every tool. Calling a listed-but-unloaded tool is blocked with a message pointing at `tool_find`. Only host tools are affected; tools contributed by other sockets are never hidden. Opt-in: install the socket; with no `lazy` host tool (or a host tool already named `tool_find`) nothing is registered and one warning is emitted.
- bfb49b3: `approval({ ttlMs })` — approvals can now expire. When the host's approval arrives later than `ttlMs` after the `approval_request` (both read from the timeline, not the wall clock), the call is not run: the module appends `approval_decision(approved: false, by: "approval.expired")` and the model receives an error explaining that it may re-issue the call to request a fresh approval. Only calls the policy pipeline would have asked about are affected; calls the policy allows never needed the approval. With the default `rules` text a line about expiry is appended to the system prompt. Unset, behaviour is unchanged.
- 14345eb: Every user-facing runtime string is now English. This covers thrown error messages (construction-time validation, store and registry errors, HTTP 4xx bodies), `warn()` output from the brain modules and the server, the text the model sees in error tool results (`Unknown tool: …`, `Tool call blocked: …`, `Invalid arguments: …`, `Approval denied…`, `Approval expired…`), the `note` / `when` fields of every lowering loss matrix and landing, the placeholder text for content a wire protocol cannot carry, the conformance suites exported from `@reinsjs/core/testing`, and the `@reinsjs/eval` report and gate output. Previously these were Chinese while the READMEs and model-facing prompts were English, which left a non-Chinese-speaking host with unreadable diagnostics.

  Nothing changes structurally: same errors, same codes, same warning points, same landing kinds. Hosts that match on the text of a message or a landing note (rather than on its error code or `landing` value) need to update those matches.

- a082a0c: `lazyTools()` no longer costs a cache rewrite on lowerings that support deferred tools. When `capabilities.deferredTools` is true (`@reinsjs/lowering-fetch` on official Anthropic models) the socket sends the whole tool table on every request and marks the menu tools as deferred, so the tool list never changes; the `tool_find` result now carries one `tool_reference` content part per loaded tool (plus a one-line note and the not-listed names as text) which the provider expands in place. A tool whose loading turn has been compacted out of the current view is sent un-deferred so the model keeps seeing it. On other lowerings the behaviour is unchanged (the tool appears in the next request's list); `renderLoadedTool` now renders the reference through core's `renderToolReference`. Calling a listed-but-unloaded tool is still blocked, on both paths. Public interface of `lazyTools()` unchanged.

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
  - **Brain modules** (`@reinsjs/brain`): perception, compact (with folded-result manifest and `recall`; recommended on after measuring 100% recall at lower token cost on two model families), pins, spill, handoff, memory (`memory_20250818` shape, namespace isolation), approval (deny → ask → allow, fail-closed), budget (five limits, sub-agent usage included), skills (Agent Skills with progressive disclosure: a `SKILL.md` menu in the prompt, `skill_read` to load one on demand; sources are any `MemoryStore`, `inlineSkills`, or `fsSkillSource` from the new `@reinsjs/brain/node` entry).
  - **Lowering** (`@reinsjs/lowering-pi`): Anthropic Messages and OpenAI Responses via pi-ai with a declared loss matrix, trust markers on untrusted content, cache-breakpoint handling.
  - **Serving** (`@reinsjs/server`, `@reinsjs/ui-agui`): Web-standard handler with SSE replay from `lastSeq`, per-session run lock, `authorizeSession` (only `true` allows), AG-UI as the first-class UI protocol.
  - **Stores**: SQLite (`node:sqlite` / `bun:sqlite`) and Postgres (`pg` / PGlite), conformance-tested; configurable memory table for per-role isolation.
  - **Tools**: MCP servers as one socket (`@reinsjs/tools-mcp`, tools bound per run, annotations as defaults not permissions); `asTool(agent)` in `@reinsjs/agent`.
  - **TanStack AI** middleware (`@reinsjs/adapter-tanstack-ai`): the brain on TanStack's loop with the log as the single source of truth; idempotent client-message import; runtime check for the approval interrupt.
  - **Eval harness** (`@reinsjs/eval`): fixtures from real recordings, recorded tools, arm-vs-arm runner, metrics, the four-rule gate.

### Patch Changes

- Updated dependencies
  - @reinsjs/core@0.1.0
