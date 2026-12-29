# @reinsjs/lowering-fetch

## 0.16.0

### Minor Changes

- 8d41008: Models that finish their thinking without a signature can now see it on the next step. Qwen on the Anthropic protocol returns `signature: ""` on every complete thinking block, and lowering-fetch used to treat that like a broken stream and drop it, so between tool calls the model lost what it had just worked out. Declare `anthropic: { acceptsUnsignedThinking: true }` for such a model and those blocks go back exactly as received.

  - Off by default, and without it requests are byte-identical to before. Turn it on per model after checking that the upstream accepts an empty signature: one that verifies signatures answers 400, and since the history is replayed every time the session would keep failing. Measured through one gateway with `qwen4-max` and `qwen3.8-flash`.
  - Thinking cut off by a broken stream or a stop, thinking from another model, and a turn that holds nothing but unsigned thinking are still not sent.
  - `replay.thinkingSignature` is now `""` for a thinking block the provider finished without a signature, whether or not the model declares the option. Thinking logged before this release has no such record and stays out.
  - Context grows faster once it is on: the thinking of every step stays in the request. Turn it on in the same deploy as this upgrade if you can. Turned on later, thinking recorded in between joins the next request all at once: the prompt cache misses once, and that one request is larger than the estimate, which matters only to a session already close to its window.
  - The TanStack adapter treats an empty signature as no signature.

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0

## 0.15.0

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

## 0.14.0

### Minor Changes

- 1dc1dbc: Requests to Zhipu's own endpoint (`https://open.bigmodel.cn…`) now carry a stable `X-Session-Id`, on all three protocols. Without it the provider's prompt cache hits only now and then (12 of 36 follow-up requests on Chat Completions, 20 of 20 with it). A forked session shares its parent's key, so its first request hits the cache too. The request body is unchanged, and so is everything sent to other providers.

  The new `sessionAffinityHeader` option names the header for other endpoints, or turns it off with `false`. A header of the same name that you set yourself wins.

  Upgrade `@reinsjs/core` together with this package: the key comes from `rootEventId`, which only the new core passes. With an older core no key is sent.

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0

## 0.13.2

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0

## 0.13.1

### Patch Changes

- 37b32e9: Switching to DeepSeek's Anthropic-compatible endpoint in the middle of a tool exchange no longer fails. The endpoint answers 400 (`content[].thinking … must be passed back`) when an assistant message in the current exchange has no thinking block and the tool call was issued by another model, for example when a host falls back to DeepSeek after its main model failed between a tool result and the answer. On `https://api.deepseek.com`, both `@reinsjs/lowering-fetch` and `@reinsjs/lowering-pi` now put an empty thinking block in front of every assistant message that has none. Existing sessions on this endpoint that contain such messages miss the prompt cache once. Other endpoints, including relays in front of DeepSeek, are unaffected. `@reinsjs/core` exports the two address checks the layers share (`isDeepSeekOfficialBase`, `requiresThinkingInHistory`).
- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0

## 0.13.0

### Minor Changes

- 9ecc772: Know Claude Opus 5.6 and Sonnet 5.6: built-in entries with prices and limits (fetch), and mid-conversation `system` messages and task budgets for Sonnet 5.6 (both). Before this, Sonnet 5.6 fell back to conservative defaults and notes were sent as user messages.
- 2c8acdc: Rejections caused by a request's images or size are now reported as `rejected: "media_limit" | "request_too_large" | "media_invalid"`, on `HttpError` and on the outcome of an `error` frame, so `runLoop` can take media out and ask again. For a damaged image, `rejectedMedia` carries the base64 of the images the provider pointed at (Claude and DeepSeek do, OpenAI does not), so only those are taken out. Recognized by the wording recorded from DeepSeek, Claude and OpenAI, also when a gateway wraps it in a 200 or a 5xx. Other errors are unchanged.
- d60abbd: Sessions on Claude 5.6 and Fable 5.2 no longer fail after their history changes. These models answer 400 to a thinking block when the system prompt, the tools or any earlier message differs from when it was produced, so compaction, truncation, removed media, an edited system prompt or a new tool ended the session for good. Thinking events now record a digest of the history they came from, and blocks that no longer match are left out of the request and declared as dropped. Text, tool calls and results are still sent. It applies to Claude 5.5 and later; thinking logged by earlier versions has no digest and is left out once on those models. If your gateway renames the model, set `bindsThinkingToHistory` (fetch: under `anthropic`; pi: next to `baseUrl`).

### Patch Changes

- a8138a4: An image with the wrong type label is sent with the right one. Claude rejects a PNG labelled `image/jpeg`, and since the log only grows, that one image failed every later request. The type is now read from the first bytes (new `sniffImageMime` in core) when the request is built; the log is not changed, and images whose bytes are not recognized go out as before.
- 70890be: OpenAI Responses: the reason for a rejected request is no longer lost. The official endpoint answers an invalid streaming request with status 200 and an `error` event whose details are nested under `error`; the parser read the top level, so the run ended with an empty `error: `. The provider's message is now reported, transient errors sent this way are retried, and rejected images are recognized.
- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0

## 0.12.0

### Minor Changes

- adbbde0: **Behavior change:** every user message now starts with the time it entered the conversation, `[2026-12-13 10:00 UTC] `, taken from the event's `at` and placed outside any trust frame. Without it, a message sent five minutes later and one sent three days later looked exactly the same to the model, so it answered from three-day-old tool results as if they were current. New option `messageTimes` (default on); `false` drops it. A message with no content gets no time. Sessions active at the moment you upgrade miss the prompt cache once.

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0

## 0.11.0

### Minor Changes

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

## 0.10.2

### Patch Changes

- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0

## 0.10.1

### Patch Changes

- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0

## 0.10.0

### Minor Changes

- d00461b: New `deepseekAnthropic(id, { apiKey })` factory for DeepSeek's own Anthropic-compatible endpoint. It always uses `provider: "deepseek"` and `https://api.deepseek.com/anthropic`, the two things the native deferred-tools default checks, so `lazyTools()` gets `defer_loading` without extra flags. Passing `baseUrl` throws; for a relay, use `anthropicMessages()`.

  The built-in table now has `anthropic-messages` entries for `deepseek-flash`, `deepseek-v4-flash` and `deepseek-v4-pro`. They use the same context window, output limit and prices as the Chat entries. Their capabilities were measured on that endpoint: mid-conversation `system` is delivered, signed thinking is replayed, the two flash ids read images, and `deepseek-v4-pro` does not (`images: false`). Previously `anthropicMessages("deepseek-flash", { provider: "deepseek", baseUrl })` silently fell back to conservative defaults: no reasoning, no images, no prices and a 128k window. It now gets these entries, so the context window, the default `max_tokens` (the model's `maxOutputTokens`) and `costUsd` change for hosts that did not set them explicitly. A bare `{ provider: "deepseek", id }` on a `FetchLowering` you construct yourself still resolves to the Chat entry. The entries apply only at DeepSeek's own endpoint: `anthropicMessages(id, { provider: "deepseek", baseUrl })` with any other `baseUrl` (a relay) keeps the conservative defaults, as before, because a relay may rewrite mid-conversation `system` or reject a large `max_tokens`; declare what you have verified there.

  The `system_note` landing description in `ANTHROPIC_LOSS_MATRIX` now lists the full set of Claude models that accept mid-conversation system: Sonnet 5.5, Haiku 5.5 and Opus 5.5 were missing from the text. Behaviour is unchanged.

### Patch Changes

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0

## 0.9.0

### Minor Changes

- 7424d7a: `capabilities.deferredTools` now defaults to on for `provider: "deepseek"` at DeepSeek's own Anthropic-compatible endpoint (`baseUrl` on `https://api.deepseek.com`). DeepSeek ignored `defer_loading` when this was first measured; it now honours both `defer_loading` and `tool_reference` (verified 2026-11-30 with deepseek-v4-flash and deepseek-flash), so `lazyTools()` sends the whole tool list with menu tools deferred and loading a tool no longer changes `tools`. Measured with deepseek-flash on the same six tasks: 96.8% cache hit from the second request on, against 87.6% for the filtered path on the same endpoint and 87.8% on the Chat line. Other providers on the Anthropic Messages line keep their previous default (on only for `provider: "anthropic"`, whatever its `baseUrl`), so `provider: "deepseek"` behind a relay stays off until you set `anthropic: { deferredTools: true }`; `anthropic: { deferredTools: false }` restores the previous behaviour at DeepSeek's endpoint.

## 0.8.0

### Minor Changes

- a644dcd: The built-in table now has `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` and `claude-fable-5-2` with their 1M context window, 128K output and official prices. Before, these ids fell back to the conservative defaults for unknown models (128k window, 16k output, no `costUsd`), so context management folded far too early and the default `max_tokens` was 16 384. `claude-haiku-5-5` is priced by prompt length; the table stores the rate for prompts up to 100K tokens, so `costUsd` is a lower bound above that.

  Mid-conversation `system` now also covers Sonnet 5.5 and Haiku 5.5 (Sonnet 5 still does not), and `capabilities.taskBudget` follows the provider's current list: Fable 5.x, Mythos 5.x, Opus 5 / 5.5 / 4.8 / 4.7, Sonnet 5.5 and Haiku 5.5.

- d095d03: `timeoutMs` (default 600 000 ms) no longer caps the whole streamed response. It now covers the wait for response headers and every gap between two stream frames, so a long answer or a long tool input that keeps streaming is not cut off at ten minutes. Before, with Anthropic's default `max_tokens` of 128 000, a slow turn could be aborted mid-stream and, because part of the output had already arrived, the run ended in an error without a retry. The official SDKs also only time the wait for headers; to cap the total time, abort with your own `signal`. `requestSignals()` now also returns `touch()` and `dispose()`, and the timeout message reads `request timed out: no data for <n>ms (…)`.

### Patch Changes

- 13cc1ff: `costUsd` on Anthropic now prices 1-hour cache writes at the 1-hour rate. Before, every cache write was priced at the 5-minute rate (1.25× input), so with `anthropic.cacheTtl: "1h"` the cache-write part was under-reported by about 40%. The split comes from the provider's `usage.cache_creation` (`ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`); when the upstream does not send it, writes count as 1-hour only if every cache breakpoint in the sent request is 1-hour; if your `requestOptions.cache_control` uses a different TTL from `cacheTtl`, they are priced at the 5-minute rate, so the cost may be under-reported but never over-reported. The 1-hour price is the new optional `ModelCost.cacheWrite1h`, defaulting to twice the input price. `costOf()` takes an optional third argument with the number of 1-hour write tokens.
- 2a58f9b: Provider errors that arrive with status 200 are no longer reported as a retryable "stream ended before finish_reason". An `error` frame inside a Chat Completions stream (`data: {"error": {...}}`, common on OpenAI-compatible relays) now ends the turn with `"<code>: <message>"` carrying the provider's text, like the Anthropic and Responses lines. A 2xx response whose `content-type` is JSON (a gateway answering an auth or quota error with status 200) now throws `HttpError` with the raw body on all three lines, and is not retried. A body labelled JSON that actually starts like an event stream (`data:`, `event:`, a `:` comment) is still read as a stream, so a relay that mislabels its stream keeps working.
- bc5f8b9: Chat Completions: when an OpenAI-compatible upstream omits `index` on streamed `tool_calls`, parallel calls are no longer merged into one. A delta with a new, different `id` starts a new call; a delta without an `id` continues the current one. Before, every such delta went to slot 0, so the earlier call disappeared and the last tool received both argument strings joined together.
- 891e29c: Tool call ids recorded by another lowering layer are now translated on the way out, so a timeline written by `@reinsjs/lowering-pi` keeps working after switching to this package. On Anthropic, `tool_use.id` and `tool_result.tool_use_id` are mapped to the provider's character set and cut to 64 characters, the same rule pi-ai applies; before, pi's OpenAI Responses ids such as `call_x|fc_y` were sent as is and every later request of that session was rejected. On OpenAI Responses, pi's composite id is split back into `call_id` and the `fc_` item id. On Chat Completions, ids that contain `|` or are longer than 40 characters (the OpenAI limit) are shortened the way pi-ai does it: invalid characters become `_`, and an id still too long becomes a prefix plus an 8-character hash of the full id, so parallel calls that share a `call_id` stay distinct. Ids produced by this package are unchanged.
- a186f5f: Anthropic: when a breakpoint slot is free, a fourth cache breakpoint now goes where the previous request ended (the last block of the `user` message before the latest assistant turn). The provider looks back only about 20 blocks from each breakpoint, so after a turn with ten or more parallel tool calls the whole conversation history used to miss the cache and be written again. The system, tools and last-user breakpoints keep priority, and the total never exceeds four.
- 3443735: A turn that contains a tool call no longer hides how it ended. On all three lines the stop reason is now decided in a fixed order: errors in the stream first, then a stream that never reached its terminal event, then truncation and refusals, and only last `toolUse`. Before, any tool call made the outcome `toolUse`, so a tool call cut off by `max_tokens` / `finish_reason: "length"` / `status: "incomplete"` reported `toolUse` instead of `length`, an Anthropic `refusal` or Chat `content_filter` after a tool call was swallowed, and a Chat or Anthropic stream that closed without `[DONE]` / `message_stop` (and without a finish reason) was treated as a normal tool turn instead of an `error`.

  What this means for `@reinsjs/core`: with `length` the run still executes every tool call of the turn as before, including the cut-off one. With `error` the core retries only when the attempt produced no output; once tool call drafts were streamed it does not retry, and the run ends with `error` after closing those calls as not executed (see the `@reinsjs/core` changelog), so the next run on the session does not execute them.

- cb44e80: An image whose type is outside `image/jpeg`, `image/png`, `image/gif` and `image/webp` (`isSupportedImageMime` in `@reinsjs/core`) is no longer sent to the provider. Such images can still sit in logs written before core started rejecting them, and every request replays them, so one SVG made the whole session fail with a provider 400. All three wire protocols and the pi-ai lowering now put the core `unsupportedImageText` sentence in its place and record the event `lossy` (declared in each loss matrix); on Chat, such an image in a tool result is not lifted into the follow-up user message. Requests with only supported images are byte-identical to before.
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

## 0.7.1

### Patch Changes

- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0

## 0.7.0

### Minor Changes

- c47e62b: An image reference that reaches the lowering unhydrated (its blob was deleted, or no `BlobStore` is configured) is replaced with `[image unavailable]` and the event is recorded `lossy`, instead of sending a broken image. When the model takes no images the usual "this model does not accept images" placeholder is used, as for inline images. Loss matrices mention the new case.

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0

## 0.6.8

### Patch Changes

- 6a03481: Loss matrix: the note for `core.run_paused` / `core.run_resumed` no longer claims the perception module relays them to the model (it only reads `core.budget_usage`). Wording only; landings are unchanged.
- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0

## 0.6.7

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1

## 0.6.6

### Patch Changes

- b4ab2b8: Chat Completions: a turn that holds only thinking (cut off by a stop or a broken stream before any text or tool call) is no longer sent as an assistant message with neither `content` nor `tool_calls`. DeepSeek and OpenAI reject that message with 400, and because the timeline is replayed whole, every later request in the session failed. The whole turn is now left out and its thinking is declared `dropped` in the landings. Sessions already stuck on such a turn recover on the next request with no data repair.

## 0.6.5

### Patch Changes

- 884c840: Session run status. Every `runLoop` run now starts with `core.tools_bound` (carrying `marksEnd: true`) and ends with exactly one end marker: `core.run_paused` as before, or the new model-invisible `core.run_ended` with `status: "done" | "handoff" | "error"`. `core.run_paused` gains `awaiting` (the pending calls waiting on an approval — with `requestedAt` —, a client tool or a sub-agent) and `stopped: true` for a user stop. A `core.error` the loop retries past, or one recorded for a throwing `pullInput`, gets no `run_ended`; an error that ends the run is written together with its `run_ended`.

  `runStatusOf({ held, lastMarker })` classifies a session as running / paused / done / handoff / error / interrupted / idle / unknown from a lease flag and `lastRunMarker(timeline)`. `@reinsjs/store-pg` adds `pgRunStates(client, sessionIds)`: one SQL statement reads the leases and each session's last marker, so a session list never sees a gap between "lease released" and "outcome written". "Running" is only known for runs started through the server handler with a lease registry (`createAgent` + `pgStores`).

  Log shape changes: on a resumed run `core.tools_bound` now comes before `core.run_resumed` / `core.approval_decision`, and `RunResult.lastSeq` of a done or handoff run points at its `run_ended`. Live streams carry one more event (a `CUSTOM` frame in AG-UI). The TanStack adapter writes `run_ended` too, but its `tools_bound` carries no `marksEnd` and its `run_paused` no `awaiting` / `stopped`. Lowerings drop `run_ended` like other operational events.

  **Rolling upgrade:** `@reinsjs/core` 0.13 and earlier reject sessions that contain `core.run_ended` (unknown event type). Upgrade every instance to the same core version at once, and do not roll back past 0.14 once such sessions exist. Sessions whose last run finished before the upgrade read `unknown`.

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0

## 0.6.4

### Patch Changes

- Updated dependencies [fba2410]
  - @reinsjs/core@0.13.0

## 0.6.3

### Patch Changes

- Updated dependencies [e820efb]
  - @reinsjs/core@0.12.0

## 0.6.2

### Patch Changes

- Updated dependencies [b79d193]
  - @reinsjs/core@0.11.0

## 0.6.1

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

## 0.6.0

### Minor Changes

- 179f891: Video and audio content parts.

  - core: `ContentPart` gains `VideoPart` (`type: "video"`) and `AudioPart` (`type: "audio"`): `mime` must start with `video/` / `audio/`, base64 `data`, optional `durationSec` (finite, positive). `LoweringCapabilities` gains optional `video` / `audio`; absent means the model does not take them. Token estimates follow duration (100 / s for video, 32 / s for audio); without `durationSec` the byte size is converted at 1 Mbps / 64 kbps with a 30-second floor. `isContentPart` checks the new parts and is now also what `runLoop` uses to validate input — which also means `runLoop` input now rejects a `tool_reference` part whose `inputSchema` is an array (tool results already did). A tool returning an array of video / audio-shaped parts now yields media parts instead of JSON text. The budget-truncation summary writes `[video]` / `[audio]` / `[tool <name>]` instead of `[image]` for non-image parts. No `schemaVersion` bump: existing logs read unchanged, but a log containing video or audio parts cannot be read by an older version.
  - lowering-fetch: new `video` / `audio` model options (default `false`, including every built-in model). When on, video and audio travel in each protocol's image slot — a relay dialect official endpoints reject; `input_audio` is deliberately not used. When off, they become placeholder text and the event is `lossy`. Chat lifts video / audio from tool results like images; a result with images only lowers byte-for-byte as before. Fix: `deepseek-v4-pro` is text-only (`images: false`) — the built-in table and `deepseek()` used to claim images, which the provider silently dropped.
  - lowering-pi: video / audio parts become placeholder text (`lossy`); pi-ai has no such content.
  - server: the HTTP whitelist accepts `video` / `audio` parts with the same shape rules as core.
  - adapter-tanstack-ai: data-sourced video / audio parts translate both ways (TanStack has no duration field). URL-sourced parts are now reported in `dropped` as `audio(url)` / `video(url)` instead of `audio` / `video`, and data parts whose mime type does not match their kind as `video(<mime>)` / `audio(<mime>)`. Imported client parts are now checked with core's `isContentPart`: a malformed one (missing `mimeType`, non-string `value`, non-string text) becomes a placeholder reported in `dropped` instead of throwing or reaching the log.
  - ui-agui: video / audio parts become `[video <mime>]` / `[audio <mime>]` placeholders, recorded in `dropped`.
  - tools-mcp: MCP `audio` blocks and `video/*` / `audio/*` embedded resources become audio / video parts instead of descriptions.

### Patch Changes

- Updated dependencies [179f891]
  - @reinsjs/core@0.9.0

## 0.5.3

### Patch Changes

- Updated dependencies [54fed37]
  - @reinsjs/core@0.8.0

## 0.5.2

### Patch Changes

- 2569456: Tool call arguments that the model double-encoded as a JSON string are now unwrapped one level on the read side when the inner value is a plain object (tolerating raw control characters such as unescaped newlines inside string literals), and the `core.tool_call` payload records `meta: { argumentsUnwrapped: true }`. Arguments that do not decode to an object are stored as the original wire text, so `args` is a string only when it is exactly what the model sent; previously the tool could receive a string while the replayed history showed a different value. The Anthropic Messages line no longer replaces a string `content_block_start.input` with `{}`. core adds `decodeToolArgumentsText` / `unwrapToolArguments` / `toolCallArgumentsMeta` and the optional `ToolCallPayload.meta` field.
- Updated dependencies [2569456]
  - @reinsjs/core@0.7.0

## 0.5.1

### Patch Changes

- Updated dependencies [a2ee718]
  - @reinsjs/core@0.6.0

## 0.5.0

### Minor Changes

- 0455c28: Deliver `compact`'s request as a directive and ask twice. `SystemNotePayload` gains an optional `directive: true` for notes that ask the model to act; `@reinsjs/lowering-fetch` (all three protocols) and `@reinsjs/lowering-pi` send those as a framed `<system_note>` user message even when the model accepts mid-conversation system messages, and record the landing as `lossy(user-role)`. Measured on a pooled DeepSeek relay, the same request was ignored 4 of 4 times as a mid-conversation system message and followed 5 of 6 times as a framed user note; the official DeepSeek endpoint followed it 6 of 6 either way. Other notes (perception, pins) keep their current landing, and notes already in a log keep theirs, so cached prefixes do not change on upgrade. `compact({ force })` now asks at two lines by default (`at: [0.75, 0.8]`; a single number still works), uses blunter wording on the second request (`CompactRequestInfo.attempt`), skips the turn right after a compaction until the model has acted, and marks requests as directives unless `force.directive` is `false`.

### Patch Changes

- Updated dependencies [0455c28]
- Updated dependencies [24ba407]
- Updated dependencies [4a57a7a]
  - @reinsjs/core@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies [fb032c1]
  - @reinsjs/core@0.4.0

## 0.4.0

### Minor Changes

- 90c2120: Chat Completions: images in tool results now reach the model. A `role: "tool"` message carries text only, so when the model takes images (`images: true`, as `deepseek()` declares) each image leaves a pointer in the tool message (`[image n attached in the next user message]`) and the images go into one `user` message right after the whole batch of tool messages, before any user message that was moved after the batch. Each result gets a line naming the tool, the call id and the image count and stating it is tool output, not the user; untrusted results keep their `<untrusted>` marking. The landing is `lossy(tool+lifted-images)`. Set `chat: { liftToolImages: false }` for an upstream that rejects this shape to get the previous placeholder text. The wire shape changes (one more `user` message when tool results carry images); the event log does not.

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

- f3e3427: New package: a zero-dependency lowering layer on `fetch` with a hand-written SSE parser — no provider SDK, no `node:*`, the same `dist/index.js` on Node ≥ 22 and Cloudflare Workers (verified at the strictest workerd tier, 2023 `compatibility_date`, no `nodejs_compat`, each protocol against a live provider). Three wire protocols, each with a declared `LOSS_MATRIX` comparable cell for cell with `@reinsjs/lowering-pi`:

  - **OpenAI Chat Completions** — `deepseek()`, `openaiChat()`, generic `chatCompletions()` for any OpenAI-compatible endpoint. Mid-conversation `system` for `system_note`, deferred user messages recorded `lossy(user)`, thinking `dropped` on the official API and replayed as `reasoning_content` under the DeepSeek dialect (always sent there, because DeepSeek requires the field whenever `tools` is present).
  - **Anthropic Messages** — `anthropic()`, generic `anthropicMessages()`. Mid-conversation `system` placed by the encoder (held until the next assistant turn or the end; framed as user text when the provider's placement rule cannot be met), signed thinking replayed and unsigned thinking `dropped` (declared, never turned into text), three cache breakpoints placed by the layer (system / tools / last user; a trailing note becomes a top-level `cache_control`), `anthropic-beta` only when you set `anthropic.betas`.
  - **OpenAI Responses** — `openai()`, generic `openaiResponses()`. `store: false` forced and `previous_response_id` dropped (the timeline is the only state), `developer` / `system` messages at any position, reasoning items stored whole in `replay.thinkingSignature` and replayed verbatim with `include: ["reasoning.encrypted_content"]` requested by default, `call_id` and the `fc_` item id kept apart.

  `LoweredRequest.payload.body` is exactly the JSON that is POSTed. `auth: "none"` for gateways that carry their own credential header. Non-2xx responses throw `HttpError` (`"<status> <body>"`) so `runLoop`'s retry rule applies unchanged; `timeoutMs` covers the whole stream. The README carries a side-by-side comparison with `@reinsjs/lowering-pi`; both layers stay supported and a timeline written through one replays through the other.

  Responses line: the `phase` of an assistant message item recorded by the stream decoder (`replay.phase`) is now sent back on replay alongside the bare `msg_` id, matching what the `{"v":1,"id","phase"}` signature from `@reinsjs/lowering-pi` already replayed. Loss-matrix notes are joined with `; `.

  All five `examples/` (minimal, mcp, team, adrate, eval) now use this package; the eval gate (PRD §7 threshold 2) was re-run on it for both model families before 0.2.

  Thinking / reasoning replay requires the same provider, API **and model**: a `thinking` signature or an encrypted reasoning item produced by one model is `dropped` (declared in the loss matrix) when the request targets another model of the same provider, instead of being sent and rejected with a 400. Found by re-running the eval gate: the resume fixture's seed history was recorded on one model and replayed to another.

- 14345eb: Every user-facing runtime string is now English. This covers thrown error messages (construction-time validation, store and registry errors, HTTP 4xx bodies), `warn()` output from the brain modules and the server, the text the model sees in error tool results (`Unknown tool: …`, `Tool call blocked: …`, `Invalid arguments: …`, `Approval denied…`, `Approval expired…`), the `note` / `when` fields of every lowering loss matrix and landing, the placeholder text for content a wire protocol cannot carry, the conformance suites exported from `@reinsjs/core/testing`, and the `@reinsjs/eval` report and gate output. Previously these were Chinese while the READMEs and model-facing prompts were English, which left a non-Chinese-speaking host with unreadable diagnostics.

  Nothing changes structurally: same errors, same codes, same warning points, same landing kinds. Hosts that match on the text of a message or a landing note (rather than on its error code or `landing` value) need to update those matches.

- a082a0c: Anthropic Messages line: native deferred tool loading. `ToolSpec.deferLoading` becomes `defer_loading: true` (the cache breakpoint moves to the last non-deferred tool; if every tool would be deferred none is), and a system-trusted `tool_result` made of `tool_reference` parts whose tools are in this request's `tools` is sent as `tool_reference` blocks the API expands in place — the tool list stays identical across the run, so the cache prefix survives a `tool_find` (measured on Haiku 4.5: the next request reads 8.5k cached tokens instead of rewriting them). Text parts of such a result are placed after the batch of `tool_result` blocks and recorded `lossy` / `tool-reference` in the loss matrix; references to tools absent from this request, or inside untrusted results, are rendered as text. New dialect flag `anthropic.deferredTools` and capability `deferredTools` (default on for `provider: "anthropic"`, off for third-party Anthropic-protocol endpoints — DeepSeek's ignores `defer_loading`). Chat Completions and Responses lines render `tool_reference` parts as text and do not send deferred tools.

### Patch Changes

- Updated dependencies [49d5dea]
- Updated dependencies [c16e3ea]
- Updated dependencies [14345eb]
- Updated dependencies [a082a0c]
  - @reinsjs/core@0.2.0
