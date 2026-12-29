# @reinsjs/lowering-pi

## 0.10.1

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0

## 0.10.0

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

## 0.9.3

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0

## 0.9.2

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0

## 0.9.1

### Patch Changes

- 37b32e9: Switching to DeepSeek's Anthropic-compatible endpoint in the middle of a tool exchange no longer fails. The endpoint answers 400 (`content[].thinking … must be passed back`) when an assistant message in the current exchange has no thinking block and the tool call was issued by another model, for example when a host falls back to DeepSeek after its main model failed between a tool result and the answer. On `https://api.deepseek.com`, both `@reinsjs/lowering-fetch` and `@reinsjs/lowering-pi` now put an empty thinking block in front of every assistant message that has none. Existing sessions on this endpoint that contain such messages miss the prompt cache once. Other endpoints, including relays in front of DeepSeek, are unaffected. `@reinsjs/core` exports the two address checks the layers share (`isDeepSeekOfficialBase`, `requiresThinkingInHistory`).
- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0

## 0.9.0

### Minor Changes

- 175206f: `anthropic("claude-sonnet-5-6", { apiKey, baseUrl })` works with the default options. Newer Claude models reject the token-budget form of thinking, which was sent to every model reached through `baseUrl`, so the first message failed with a 400. The form is now chosen by model id (adaptive for Opus 4.7 and later and for all Claude 5 models). If a gateway renames the model, set the new `adaptiveThinking` option (also on `ModelDefinition`).
- d60abbd: Sessions on Claude 5.6 and Fable 5.2 no longer fail after their history changes. These models answer 400 to a thinking block when the system prompt, the tools or any earlier message differs from when it was produced, so compaction, truncation, removed media, an edited system prompt or a new tool ended the session for good. Thinking events now record a digest of the history they came from, and blocks that no longer match are left out of the request and declared as dropped. Text, tool calls and results are still sent. It applies to Claude 5.5 and later; thinking logged by earlier versions has no digest and is left out once on those models. If your gateway renames the model, set `bindsThinkingToHistory` (fetch: under `anthropic`; pi: next to `baseUrl`).

### Patch Changes

- 9ecc772: Know Claude Opus 5.6 and Sonnet 5.6: built-in entries with prices and limits (fetch), and mid-conversation `system` messages and task budgets for Sonnet 5.6 (both). Before this, Sonnet 5.6 fell back to conservative defaults and notes were sent as user messages.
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

- adbbde0: **Behavior change:** every user message now starts with the time it entered the conversation, `[2026-12-13 10:00 UTC] `, taken from the event's `at` and placed outside any trust frame. Without it, a message sent five minutes later and one sent three days later looked exactly the same to the model, so it answered from three-day-old tool results as if they were current. New option `messageTimes` (default on); `false` drops it. A message with no content gets no time. Sessions active at the moment you upgrade miss the prompt cache once.

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0

## 0.7.0

### Minor Changes

- 76376de: `contextWindow` works without `baseUrl`: it overrides the window reins works with (pi-ai's built-in table otherwise), so you can cap how large a request gets on official endpoints too. `new PiAiLowering({ contextWindow: (model) => … })` does the same per model. It does not change the request sent through pi-ai. An invalid `contextWindow` (not a positive finite number) now throws when the model is created, with or without `baseUrl`, instead of when a run starts.
- a24e2d7: **Breaking:** a `system_note` sent in the `system` / `developer` role now carries the same `<system_note kind="…">` tag as one sent in the user position. Before, only the body went out and the kind was lost, so a pin the host wrote was a bare system message the model could not recognise as a pin. The tag is the note's category; the role only says how it travels. It stays when `trustMarkers` is `false` (it is not a trust frame), and landings are still `exact`. Which notes get the system role does not change.

  On upstreams that accept mid-conversation system, everything the host or the framework writes as a system-trusted note (host notes, host pins, tool-list change notes, perception readings, `by: "host"` handoff summaries) gains the tag, and the prompt-cache prefix after the first such note is invalidated once.

- 348fb30: Failed responses now say whether they are worth retrying (`LoweringOutcome.retryable`). `lowering-fetch`: a stream that ends before its finish event and an idle timeout are retryable on all three wire protocols; an error frame is mapped by its protocol error type (Anthropic `overloaded_error`, `rate_limit_error`, `api_error`, `timeout_error` → retryable; `invalid_request_error`, `authentication_error`, `permission_error` and the like → not; OpenAI-style `rate_limit_exceeded`, `server_error` → retryable; `insufficient_quota`, `invalid_api_key`, `context_length_exceeded` and the like → not); content-filter cut-offs and refusals are not retryable; anything else is left for core's fallback. Anthropic `api_error` frames are now retried, which they weren't before. `lowering-pi`: a pi-ai stream that ends before `done` / `error` is retryable, and so are pi-ai's own "stream ended before …" / "stream closed before …" errors (it raises them when the upstream stream ends early); other upstream errors passed through from pi-ai are left for core's fallback.

  `lowering-pi`: a landing note that combines another note with the "moved after the tool results" note now joins them with an ASCII `; `.

- 6a29ba5: **Breaking:** what the model sees now follows the trust channel in `@reinsjs/core` (`presentParts` and friends) on every line.

  - Untrusted and model-written text sit in id-suffixed frames (`<untrusted-XXXXXXXX …>`, `<relayed-XXXXXXXX …>`); a closing tag of the content's own frame is escaped and recorded as lossy (`FRAME_ESCAPED_NOTE`). The bare `</untrusted` is no longer escaped — it cannot close a suffixed frame.
  - A `system_note` goes out in the system role only when it is system-trusted (and the model takes mid-conversation system, and it is not a directive). Model-written pins and handoff summaries, and the untrusted memory index, now go in the user position inside `<system_note kind="…">`, recorded lossy with `NOT_SYSTEM_TRUSTED_NOTE`.
  - Tool results are presented where they finally land: text moved next to an Anthropic native `tool_reference`, and Chat's lifted tool images, are framed as user-position content.
  - Chat: an all-text user message is sent as one string (parts joined with `"\n"`); a user message that is empty after framing is not sent (`dropped`). Responses: when grouping text before images moves a frame's closing tag ahead of an image, the landing is lossy.
  - `trustMarkers: false` now turns off every trust frame (untrusted, relayed, the user-position `<system_note>`); a note keeps its `<system_note kind>` tag in either role.
  - lowering-pi: `framedSystemNote` is now core's `systemNoteFrame` re-exported; a user message with nothing left after framing is not sent and is recorded `dropped` (it was recorded `exact` while pi-ai dropped it). lowering-fetch: `ESCAPED_NOTE` is replaced by core's `FRAME_ESCAPED_NOTE`, and `IrItem` changed shape.

### Patch Changes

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

- 1785a49: Anthropic capability inference now follows the current official support list, the same as `@reinsjs/lowering-fetch`: Sonnet 5.5 and Haiku 5.5 (and Opus 5.5 / Fable 5.2 / Mythos 5) accept mid-conversation `system` messages, so `system_note` events reach them as real system content instead of a framed user message; `taskBudget` is reported for the same families plus Opus 4.7. pi-ai's built-in table does not list the 5.5 generation yet, so declare those models through a `ModelDefinition` (or `anthropic(id, { baseUrl })`) and leave `midConversationSystem` unset to get the inferred value.

  `core.tools_bound` events (kept by a custom projection) now have a declared `dropped` landing in `LOSS_MATRIX` instead of falling through to the generic "no general landing" branch.

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0

## 0.6.0

### Minor Changes

- 816199a: `anthropic()` / `openai()` now throw a `RangeError` when `contextWindow`, `maxOutputTokens`, `reasoning`, `images` or `midConversationSystem` is passed without `baseUrl`. These fields only describe the model behind a `baseUrl`; without one they were silently ignored and the capabilities still came from pi-ai's built-in table, so a host shrinking the window or declaring capabilities believed it had done so. The README now says this, and the `unsupported_model` error for a model the built-in table does not know points to `baseUrl` as well as the `models` option of `PiAiLowering`.
- cf1b7f9: A user message (or any user text) that starts with `[[reins:system_note]]` is no longer promoted to a `system` / `developer` message. Previously the internal marker that tags mid-conversation `system_note` messages was a fixed string, so user text beginning with it was rewritten into a system message on the wire: on OpenAI Responses the user's words arrived with developer authority, and on Anthropic a session whose first message carried it got a 400 on every request. `PiAiLowering` now tags notes with a fresh random marker per request (`newSystemNoteMark()`), carried to `stream` in the new optional `PiLoweredPayload.systemNoteMark`; user text is always sent as written with the `user` role.

  `markSystemNote`, `rewriteAnthropicPayload`, `rewriteOpenAIResponsesPayload`, `rewritePayload` and `eventsToContext` accept the marker as an optional argument (`mark` / `systemNoteMark`); without it they keep the fixed `SYSTEM_NOTE_MARK`, which is only safe when the caller guarantees user text cannot start with it.

### Patch Changes

- cb44e80: An image whose type is outside `image/jpeg`, `image/png`, `image/gif` and `image/webp` (`isSupportedImageMime` in `@reinsjs/core`) is no longer sent to the provider. Such images can still sit in logs written before core started rejecting them, and every request replays them, so one SVG made the whole session fail with a provider 400. All three wire protocols and the pi-ai lowering now put the core `unsupportedImageText` sentence in its place and record the event `lossy` (declared in each loss matrix); on Chat, such an image in a tool result is not lifted into the follow-up user message. Requests with only supported images are byte-identical to before.
- b47e1f8: Images sent to a model whose capabilities say it takes none (`images: false`, which is also what a `ModelDefinition` without `images` means) are now replaced with `[image omitted: this model does not accept images]` by this layer and the landing is declared `lossy`, with the reason in its note. Previously the image was handed to pi-ai, which silently swapped it for its own placeholder text while the landing still said `exact`. The placeholder text is the same as in `@reinsjs/lowering-fetch`, and the loss matrix declares the new case.
- 7de3284: On the Anthropic line, a mid-conversation `system_note` whose place on the wire would not follow a user turn is now wrapped in a `<system_note>` tag and sent with the `user` role, declared `lossy` (`user-role`). Previously it was still sent as a `system` message right after an assistant message (for example when a run starts with only a note after the model's last plain-text answer, or a note sits between two assistant messages) and declared `exact`; Anthropic rejects that shape with a 400, and since the timeline is replayed every turn the session kept failing until a new user message arrived. This matches `@reinsjs/lowering-fetch`.

  The check runs against the messages pi-ai actually sends: a whitespace-only user message (which pi-ai drops on the Anthropic line) no longer counts as the user turn a note may follow.

- 2328528: A signed thinking block recorded by a different model of the same provider and API is now declared `lossy` (`as-text`) instead of `exact`: pi-ai replays thinking only for the exact same provider, API and model, and turns the rest into plain text. Redacted or empty thinking from another model is declared `dropped`, since pi-ai removes it. The request itself is unchanged; only the declared landings now match what is sent.

  On the OpenAI Responses line the same switch also loses what pi-ai replays only for the same model, and this is now declared too: text recorded with a `textSignature` lands `lossy` (its message id and phase are not replayed), a tool call carrying a `namespace` lands `lossy` (the namespace is dropped), and a tool call with an `fc_` item id stays `exact` with a note that the item id is not replayed.

- d198aa7: `LOSS_MATRIX` now declares the landing of a `system_note` the host marked `trust: "untrusted"` whose text holds an early-closing `</untrusted`: `lossy` `system` on Anthropic, and `lossy` `developer` / `system` on OpenAI Responses (the tag is escaped). The request was already correct and the landing already said `lossy`; only the declaration was missing, so checks against the matrix failed on it.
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

## 0.5.1

### Patch Changes

- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0

## 0.5.0

### Minor Changes

- c47e62b: An image reference that reaches the lowering unhydrated (its blob was deleted, or no `BlobStore` is configured) is replaced with `[image unavailable]` and the event is recorded `lossy`, instead of sending a broken image. When the model takes no images the usual "this model does not accept images" placeholder is used, as for inline images. Loss matrices mention the new case.

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0

## 0.4.11

### Patch Changes

- 6a03481: Loss matrix: the note for `core.run_paused` / `core.run_resumed` no longer claims the perception module relays them to the model (it only reads `core.budget_usage`). Wording only; landings are unchanged.
- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0

## 0.4.10

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1

## 0.4.9

### Patch Changes

- 884c840: Session run status. Every `runLoop` run now starts with `core.tools_bound` (carrying `marksEnd: true`) and ends with exactly one end marker: `core.run_paused` as before, or the new model-invisible `core.run_ended` with `status: "done" | "handoff" | "error"`. `core.run_paused` gains `awaiting` (the pending calls waiting on an approval — with `requestedAt` —, a client tool or a sub-agent) and `stopped: true` for a user stop. A `core.error` the loop retries past, or one recorded for a throwing `pullInput`, gets no `run_ended`; an error that ends the run is written together with its `run_ended`.

  `runStatusOf({ held, lastMarker })` classifies a session as running / paused / done / handoff / error / interrupted / idle / unknown from a lease flag and `lastRunMarker(timeline)`. `@reinsjs/store-pg` adds `pgRunStates(client, sessionIds)`: one SQL statement reads the leases and each session's last marker, so a session list never sees a gap between "lease released" and "outcome written". "Running" is only known for runs started through the server handler with a lease registry (`createAgent` + `pgStores`).

  Log shape changes: on a resumed run `core.tools_bound` now comes before `core.run_resumed` / `core.approval_decision`, and `RunResult.lastSeq` of a done or handoff run points at its `run_ended`. Live streams carry one more event (a `CUSTOM` frame in AG-UI). The TanStack adapter writes `run_ended` too, but its `tools_bound` carries no `marksEnd` and its `run_paused` no `awaiting` / `stopped`. Lowerings drop `run_ended` like other operational events.

  **Rolling upgrade:** `@reinsjs/core` 0.13 and earlier reject sessions that contain `core.run_ended` (unknown event type). Upgrade every instance to the same core version at once, and do not roll back past 0.14 once such sessions exist. Sessions whose last run finished before the upgrade read `unknown`.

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

## 0.4.4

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

## 0.4.3

### Patch Changes

- Updated dependencies [54fed37]
  - @reinsjs/core@0.8.0

## 0.4.2

### Patch Changes

- 2569456: Tool call arguments that the model double-encoded as a JSON string are now unwrapped one level on the read side when the inner value is a plain object (tolerating raw control characters such as unescaped newlines inside string literals), and the `core.tool_call` payload records `meta: { argumentsUnwrapped: true }`. Arguments that do not decode to an object are stored as the original wire text, so `args` is a string only when it is exactly what the model sent; previously the tool could receive a string while the replayed history showed a different value. The Anthropic Messages line no longer replaces a string `content_block_start.input` with `{}`. core adds `decodeToolArgumentsText` / `unwrapToolArguments` / `toolCallArgumentsMeta` and the optional `ToolCallPayload.meta` field.
- Updated dependencies [2569456]
  - @reinsjs/core@0.7.0

## 0.4.1

### Patch Changes

- Updated dependencies [a2ee718]
  - @reinsjs/core@0.6.0

## 0.4.0

### Minor Changes

- 0455c28: Deliver `compact`'s request as a directive and ask twice. `SystemNotePayload` gains an optional `directive: true` for notes that ask the model to act; `@reinsjs/lowering-fetch` (all three protocols) and `@reinsjs/lowering-pi` send those as a framed `<system_note>` user message even when the model accepts mid-conversation system messages, and record the landing as `lossy(user-role)`. Measured on a pooled DeepSeek relay, the same request was ignored 4 of 4 times as a mid-conversation system message and followed 5 of 6 times as a framed user note; the official DeepSeek endpoint followed it 6 of 6 either way. Other notes (perception, pins) keep their current landing, and notes already in a log keep theirs, so cached prefixes do not change on upgrade. `compact({ force })` now asks at two lines by default (`at: [0.75, 0.8]`; a single number still works), uses blunter wording on the second request (`CompactRequestInfo.attempt`), skips the turn right after a compaction until the model has acted, and marks requests as directives unless `force.directive` is `false`.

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

- c16e3ea: README only: point to `@reinsjs/lowering-fetch` as the second lowering layer (the umbrella README's install line and import now show it; `@reinsjs/lowering-pi`'s README links to the side-by-side comparison; `@reinsjs/core`'s module table lists both implementations). No code changes.
- a082a0c: `tool_reference` content parts (new in `@reinsjs/core`) are rendered as text and tools marked `deferLoading` are not sent — pi-ai's request shaping has no place for Anthropic's `defer_loading`; capabilities report `deferredTools: false`.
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
