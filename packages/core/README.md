# @reinsjs/core

The kernel of [reins](../../README.md): an append-only event timeline, the projection that decides what the model sees on each turn, a loop that is one plain async generator with no private state — long (well over a thousand lines, the edge cases are handled in the open) but readable top to bottom and copyable, a serializable run state for pause/resume across processes, and the `Socket` seam that everything else plugs into. Zero dependencies, zero `node:*` — Web standards only; verified on Node 22, Cloudflare workerd (strictest compat), Bun, Deno and Vercel's Edge Runtime (`spikes/runtime-matrix`).

Two principles shape every type in here:

1. **Decisions default to the model.** The loop lets the model see (projection, perception notes), gives it means (tools), gives it bounds (budgets, approval, safety nets) and records everything. It does not decide on the model's behalf.
2. **The timeline is the single source of truth; roles are a translation.** There is one kind of data: an `Event` with an `actor` (`user` / `model` / `tool` / `system` / `host`). Provider message roles only appear in the lowering layer, and every lossy landing is declared.

```bash
pnpm add @reinsjs/core
```

Most applications import the umbrella package `@reinsjs/agent` instead; `@reinsjs/core` is for people who bring their own loop, transport or lowering layer.

## What is in the box

| module | exports | purpose |
| --- | --- | --- |
| `events/` | `Event`, `EventDraft`, `createCoreRegistry`, `createEvent`, `CoreEvent` types | Event shell + payloads, `schemaVersion` on every type, upcast-on-read (unknown types are rejected, not skipped) |
| `store/` | `EventLog`, `BlobStore`, `MemoryStore`, `RunLease`, `InMemory*`, `memoryStore()`, `readTimeline` | Storage contracts. `EventLog.append` is the only write; `seq` is assigned by the caller and must be contiguous (optimistic concurrency). `RunLease` is the optional cross-process "one run per session" lease (`InMemoryRunLease` for a single process; `@reinsjs/store-pg` ships one). `MemoryStore.writeIf(path, expected, content)` is optional: a compare-and-set that writes (or, with `content: null`, deletes) only while the file still holds `expected` (`null` = missing, `""` = present and empty) and returns whether it did; the in-memory, SQLite and Postgres stores all implement it, and `@reinsjs/brain`'s `memory()` uses it so two sessions editing one file can't silently overwrite each other |
| `projection/` | `project`, `ProjectionStrategy`, `DEFAULT_MODEL_INVISIBLE_TYPES`, `isModelInvisibleByDefault` | Pure function: timeline → what the model sees this turn (filter → fold → pin → trim to budget). Strategies may create events, but they go through the loop into the log first. The filter also drops your `ext.*` events by default — no lowering sends them, so leaving them in would count bytes the model never sees; to show one to the model, build the chain yourself and pass it as `projection.strategies` — `const [filter, ...rest] = defaultProjectionChain({ filter: { keepExtEvents: true } })`, then `strategies: [filter, yourTranslator, ...rest]` — where your strategy turns the event into a core one (a `core.system_note`, say); an `ext.*` left as is is still not sent and still counts toward the estimate. Events a socket emits during `beforeModel` only join the view from the next turn on, through this chain. A strategy that wraps `budgetTruncate` should keep `enforcesTarget: true`; without a strategy that declares it, brain modules stop telling the model that old turns are cut automatically (`chainEnforcesTarget` is the check) |
| `lowering/` | `Lowering`, `LoweredRequest`, `LandingRecord`, `presentParts` | Interface to a provider wire protocol plus the loss matrix types; implementations in `@reinsjs/lowering-fetch` (zero-dependency) and `@reinsjs/lowering-pi` (pi-ai) |
| `loop/` | `runLoop`, `Socket`, `Tool`, `defineTool`, `RunResult`, `SerializedRunState`, `Interruption`, `retry`, `forkSession`, `forkPointOf` | The default loop and its seams. `forkPointOf(timeline, toolCallId)` is the seq just before the turn that made that call (the `fork` tool in `@reinsjs/brain` copies up to it, so a branch never inherits the call itself) |
| `replay/` | `replayTurns`, `transcriptOf`, `searchSessionEvents` | Recompute what the model saw on every turn from the log alone (audit UIs, eval); turn a session into conversation rows; keyword search across sessions |
| `@reinsjs/core/testing` | `ScriptedLowering`, `callTool`, `say`, `think`, store conformance suites (`runLeaseConformance` and `sessionSearchConformance` among them) | Deterministic model scripts and a suite any `EventLog` / `BlobStore` / `MemoryStore` / `RunLease` implementation should pass. The `MemoryStore` suite has a `writeIf` group that runs only when your store has the method (each case passes trivially otherwise), including two concurrent calls with the same `expected` — exactly one may win |

## The loop in one paragraph

`runLoop(config)` is an exported async generator. Each iteration reads the events added since the last one (the whole log once, at the start of the run), projects the timeline, lets every `Socket.beforeModel` patch the view / tools / system prompt, asks the model (with bounded retry on transient failures only while no output has landed), appends each output block as it arrives, runs the tools through `beforeTool` → `validate` → approval → `execute` → `afterTool`, appends a `budget_usage`, and asks `onTurnEnd` whether to continue, stop, pause or hand off. It returns one of four results:

```ts
type RunResult =
  | { status: "done"; sessionId; lastSeq }
  | { status: "paused"; sessionId; lastSeq; reason: "approval" | "budget" | "host"; interruptions: Interruption[]; state: SerializedRunState }
  | { status: "handoff"; sessionId; lastSeq; toSessionId }
  | { status: "error"; sessionId; lastSeq; error }
```

Pausing is a return value, not a blocking callback. `state` is small (ids and hashes, HMAC-signed when you pass `secret`) and enough to resume in another process: `runLoop({ ...config, resume: state, decisions: [...] })` re-validates it against the log (signature, pending-call digest, and that the model and the definitions of the tools behind the pending calls are unchanged — adding or removing other tools no longer blocks a resume; the model is told about the change instead) before writing anything. The same signed `state` is also written into the `core.run_paused` event (model-invisible), so whoever reads the log later can resume too: `pausedStateOf(marker)` returns it when the session's last run marker (`lastRunMarker(timeline)`) is that pause, and `undefined` once a new run has started; messages written outside a run after the pause (a host's in-process delivery while the session waits for approval) do not change that.

**Stopping vs. aborting.** Aborting `signal` for any reason pauses the run (when it lands mid tool batch, without calling `onTurnEnd`). Calls the model had finished asking for are left pending, so the next run executes them first — right for a lost lease or a dropped connection. Calls from a model response that was cut off by the abort are not: they get an error result saying the response was interrupted (`MODEL_INTERRUPTED_NOT_EXECUTED_TEXT`), since their arguments may be incomplete. When the *user* pressed stop, abort with `controller.abort(new RunStop())` instead: every pending call (including ones waiting for approval or for a client result) is closed with an error result saying it was not executed, and the next run asks the model directly, so it can follow whatever the user says next. The result is still `paused` with reason `host` and the note `stopped by the user`. When someone other than the user stops it, say who with `new RunStop(by)`: `"host"` (closing calls left by an interrupted run), `"parent"` (the session that started this one stopped it — the closed calls say so, `PARENT_STOPPED_NOT_EXECUTED_TEXT`) or `"cascade"` (stopped together with the session that started it; same wording as a user stop). Who stopped it is recorded as `stoppedBy` on `core.run_paused` and returned by `runStatusOf`; older events without it read as `"host"` when their note is the host's closing note, otherwise `"user"`.

**Output cut off at the length limit.** When a model response ends with `stopReason: "length"` and its last block is a tool call, that call is not executed: its arguments may be cut short, and some providers' parsers turn a cut-off argument string into a well-formed but incomplete object that would pass validation. Before any socket, approval or validation sees it, the call gets an error result starting with `OUTPUT_LIMIT_NOT_EXECUTED_TEXT` ("Not executed: the model output hit its length limit …"), written to the log in the same append as the call itself, and the model gets a turn to send it again. A call followed by more output in the same response (another call, or text) goes through the pipeline as usual, unless its arguments failed to parse (next paragraph). This also drops a last call that happened to be complete when the cut landed right after it — the price is one round trip. Raise `max_tokens` if it happens often.

**Arguments that are not a JSON object.** When the arguments of a call cannot be parsed into an object — cut off, or malformed — the lowering layers keep the raw text, so `args` is a string. Such a call is never executed, whatever the stop reason and wherever it sits in the response: it gets an error result (`MALFORMED_ARGUMENTS_NOT_EXECUTED_TEXT`, "Not executed: the arguments of this call are not a valid JSON object …") before `beforeTool`, approval and `validate` see it, the other calls in the batch run as usual, and the model gets a turn to send it again. Complete JSON of the wrong shape (`null`, an array, a missing key) is still up to `validate`. `@reinsjs/lowering-pi` cannot tell the difference on a normal stop: pi-ai completes a cut-off object before we see it.

**Handoff.** When `onTurnEnd` returns `{ handoff }`, the loop appends `core.handoff` to this session and opens the new one with the summary as a `system_note`, then `intent.opening`, then the `triggerMessage` as a `user_message` (`handoffOpeningDrafts`). Each opening event names who really wrote it: the summary belongs to whoever decided the handoff (`intent.by`, default `"model"`), and so does a trigger message — unless `intent.triggerEventId` names one of this session's user messages, in which case the new message copies that event's text parts (with their per-part trust; images are not carried over) and keeps its `actor` and trust (the user's stays the user's, a host-written one stays the host's), under `provenance: { source: "handoff.reused", ref: <that message's id> }` (`HANDOFF_REUSED_SOURCE`). Text is never matched back to a message: the same words may come from the user or from a branch reply. If your own Socket hands off and reuses someone else's message, pass its id — without it, a `by: "host"` trigger message is the host's own words and is shown with system trust. The summary note keeps `kind: "host"`: the kind is the note's category, not its author. The summary, and a trigger message that is not such a copy, carry `provenance: { source: "handoff", ref: <the core.handoff event id> }`; the events in `intent.opening` (such as pins carried over by `@reinsjs/brain`) are written as given, with their own `actor` and `provenance`. What the model sees follows their trust (see "Trust" below): a model-written summary or trigger message is shown as relayed text, not as the user speaking. `runLoop` yields only events of its own `sessionId`: the new session's opening is written to the log but not yielded (a consumer streaming one session would otherwise mix in another session's events, with `seq` going backwards) — read it from `toSessionId`.

**The model sees who approved a call.** After a call approved through `decisions` runs, the loop adds a host note right after its result, in the same write: `This "send_email" call ran after it was approved by u-wang.` The approver id is shown only when it looks like an identifier (a letter or digit first, then letters, digits and `._@:+-`, at most 32 characters); otherwise the note just says it was approved. `announceApprovals: false` turns it off.

**Approval and a change of mind.** If the user sends a new message instead of approving a pending call, resume with `decisions: [{ toolCallId, approved: false, by, reason }]` (or stop); otherwise the call is held for approval again before the model reads the new message.

## Input: background and task in one run

`input` takes a string, content parts, one event draft, or an array of drafts appended in order in one write. Use the array when a run brings both something to do and something to know, so the model can tell a colleague's request from the host's briefing:

<!-- recipe: packages/core/src/input-batch.recipe.test.ts -->
```ts
/** Host briefing as a system note, then the actual request. One user message per batch. */
function briefedInput(background: string, request: string): EventDraft[] {
  return [
    { type: "core.system_note", actor: "host", payload: { kind: "host", text: background } },
    { type: "core.user_message", actor: "user", payload: { content: [{ type: "text", text: request }] } },
  ]
}

runLoop({ ...config, input: briefedInput("Ticket #12 was edited by Ana an hour ago.", "Review ticket #12.") })
```

Every draft goes through the same checks — type whitelist (`core.user_message`, `core.tool_result`, `core.system_note`, `ext.*`), a valid actor, the basic payload shape of the three core types, that each `core.tool_result` answers a call that is still pending and not waiting for approval (same `name`, at most once per batch — a duplicate or orphan result would be replayed to the provider on every later request, and a result for a call awaiting approval would skip it: pass `decisions` first), and registration in your registry — and one bad draft rejects the whole batch before anything is written; content parts cannot be mixed with drafts. The envelope is checked too — `trust` (when given) must be one of `principal` / `system` / `model` / `untrusted`, `parentId` a string, `provenance` an object with a string `source`, `replay` an object — the same rules the log applies when it reads an event back, so a typo cannot write an event that makes the session unreadable. Which values you choose (`actor`, `trust`) and the shape of your own `ext.*` payloads are yours to get right: in-process input is trusted host code. Keep one user message per batch: compaction keeps only the most recent one verbatim, while background notes fold like any other note (put what must stay in a pin). Lowering keeps the order on Chat and Responses; on Anthropic models that accept mid-conversation system messages the note lands right after the user message, because a system message may not come first or follow an assistant one. The HTTP handler in `@reinsjs/server` does not accept draft arrays — this is for in-process hosts.

## Input that arrives mid-run

A run can take minutes. Messages that reach your host meanwhile (a teammate changed direction, someone signed off a plan) can be handed to the model before its next call instead of waiting for the run to end. Pass `pullInput`: the loop calls it before every model call — not on a turn that only finishes leftover tool calls, and not once `maxTurns` is reached — and appends whatever drafts it returns, ahead of that turn's socket notes. Your queue stays the source of truth: offer what is waiting, and claim a delivery only when its event comes back out of the loop.

<!-- recipe: packages/core/src/pull-input.recipe.test.ts -->
```ts
/** A host mailbox: offer everything unclaimed at each gap; claim when the loop has written it. */
function mailbox() {
  const waiting = new Map<string, string>()
  return {
    post(id: string, text: string) {
      waiting.set(id, text)
    },
    pullInput: (): EventDraft[] =>
      [...waiting].map(([id, text]) => ({
        type: "core.user_message",
        actor: "user",
        provenance: { source: "mailbox", ref: id },
        payload: { content: [{ type: "text", text }] },
      })),
    claim(event: Event) {
      if (event.provenance?.source === "mailbox" && event.provenance.ref) waiting.delete(event.provenance.ref)
    },
  }
}

const box = mailbox()
for await (const event of runLoop({ ...config, input: "Plan the shoot.", pullInput: box.pullInput })) box.claim(event)
```

- Claim while handling the event, before asking the loop for the next one. If you only claim later, the next gap offers the same drafts again and they are written twice.
- The callback receives `{ sessionId, turn, timeline }`: `timeline` is the session as the loop read it for this turn, before the pull (read-only — it is the loop's own array), so you can skip drafts whose `provenance` is already there.
- Only `core.user_message`, `core.system_note` and `ext.*` are accepted here (no `core.tool_result`: there is no open call to answer at that point). A return value that is not an array, or holds anything else, ends the run with `status: "error"` and writes none of the batch. If the callback throws, the loop records a `core.error` the model cannot see and carries on; the messages are still in your queue. If the run is aborted while you were pulling, the drafts are not written.
- Anything that arrives after the last pull is not part of this run: check your queue once more when the run returns. A callback that never settles stalls the run, so put your own timeout on it.
- A run that absorbs follow-ups lives longer: per-run budget limits (turns, wall time, tokens) trip sooner.
- On Anthropic models that accept mid-conversation system messages, a mid-run `system_note` follows a tool result, so it becomes a real system message placed after the user message; at the start of a run it usually follows an assistant reply and is sent as tagged user text instead.
- `pullInput` is per run: `runLoop` and `agent.run()` take it; agent definitions do not. The HTTP handler installs its own (the session's mailbox: mid-run HTTP messages and the host's `submit`, see `@reinsjs/server`).

## Tools

```ts
import { defineTool } from "@reinsjs/core"

const deploy = defineTool<{ env: "staging" | "prod" }>({
  name: "deploy",
  description: "Ship the current build",
  inputSchema: { type: "object", properties: { env: { type: "string", enum: ["staging", "prod"] } }, required: ["env"] },
  needsApproval: true, // the model may decide to call it; a person must confirm before it runs
  risk: "high",
  execute: ({ env }, ctx) => `deployed to ${env}`,
})
```

`validate` runs before the approval check so the approver sees exactly the input that will execute. It never receives arguments that failed to parse as an object (see "Arguments that are not a JSON object"), but it does receive `null`, arrays and objects of the wrong shape. Tools without `execute` (or with `side: "client"`) pause the run until the host appends the `tool_result` — use the `toolCallId` of the logged `core.tool_call` (or `run_paused.awaiting`): call ids are unique within a session, and when a provider reuses an id from an earlier call or sends none, the loop logs the call under a fresh `reins_…` id and keeps the original in `payload.meta.originalToolCallId`. Tool output is `untrusted` by default and is framed as untrusted when lowered to the model (see "Trust" below). A tool may declare `resultTrust: "system"` — reserve it for content the host or the library itself authored (this is how `@reinsjs/brain`'s `skill_read` and branch tools work). It applies to **successful** results only; error results and thrown exceptions stay `untrusted` regardless, and the same rule applies to client-tool results the host appends. It is a ceiling, not a label: the loop caps every text part of the output at it once (`settleToolOutput`), and a part that does not set `trust` inherits the ceiling — so a `"system"` tool that returns outside text must mark that part `{ type: "text", text, trust: "untrusted" }`. The event's `trust` then drops to the weakest part automatically.

**Trust.** Every piece of text the model sees is framed by who wrote it, through one set of functions shared by every lowering (`presentParts`, `presentNote`, `presentCompaction`, `systemNoteFrame`; user messages go through `presentUserMessage`, which also puts the time the message entered the conversation in front of it, outside any frame):

| Trust | In the user position | In a tool result |
| --- | --- | --- |
| `principal` | unframed | unframed |
| `system` | `<system_note>…</system_note>` | unframed |
| `model` | `<relayed-XXXXXXXX source="…">…</relayed-XXXXXXXX>` | same |
| `untrusted` | `<untrusted-XXXXXXXX source="…">…</untrusted-XXXXXXXX>` | same |

`source` says where the text came from (`frameSourceOf`): `tool:<name>` for tool results, `you` for text the model itself wrote that comes back to it (its own pins, including those a handoff carries over, and a handoff summary or trigger message the model wrote), otherwise the event's `provenance.source`, then its actor.

Notes (`core.system_note`) also get a tag that names their kind, `<system_note kind="…">`; a note the model pinned itself adds its id, `<system_note kind="pin" id="1">` (`pinIdOf`). If you write your own lowering, build the tag with `systemNoteFrame(event, text)`, where `text` comes from `presentNote`.

Text parts may carry their own `trust`. A stored event's `trust` is always the weakest of the writer's trust and its text parts, and parts more trusted than that carry `trust` explicitly (`normalizeTrust`, applied by `createEvent`), so code that reads only the event's `trust` sees the most cautious level. The 8-hex suffix is derived from the event id (`frameSuffixOf`), so content written before its event existed cannot close its own frame. **Any `newId` you pass in production must carry unpredictable randomness** (the default `uuidv7` does). In-process input keeps the `trust` you give parts — you are trusted host code; do not spread external objects into content parts. Input over HTTP is rebuilt by `@reinsjs/server` and cannot carry part trust. The principal's own words are unframed, so a user can write text that looks like `<system_note>`; if several people share a session, mark messages from anyone but its owner as something other than `principal`. Results the loop writes itself (stopped, interrupted, blocked, denied) are `system` and echo model-supplied tool names quoted (`quoteToolName`); `Approval denied: <reason>` is the approver's words (`principal`). Compaction summaries keep their look; only an `untrusted` one is framed. `trustMarkers: false` on a lowering turns all frames off (at your own risk).

**Interrupted writes are not replayed.** A tool that is not replayable — by default any tool not declared `risk: "low"`; override with `replayable: true | false` — gets a model-invisible `core.tool_started` event right before `execute`. If the process dies mid-call (or a signal-aware tool is cut off by an abort), resuming does not run it again: the call is closed with "the outcome is unknown, check the current state before retrying", followed by the time the call started (`This call started at 2026-11-08T16:08:02.123Z.`, from the `core.tool_started` event), and the model decides whether to look first. The time lets the model tell the object this call created from an earlier one with the same parameters; make your read tools report timestamps in an unambiguous form (UTC ISO is safest). The exported text constants are exact prefixes of what lands — compare with `startsWith`, not `===`. Read-only tools are simply re-run. Declare `risk: "low"` on tools that only read; `replayable: true` on writes that are idempotent.

Handing work to another agent is `branches()` in `@reinsjs/brain` (asynchronous, each branch its own session). The synchronous sub-agent (`subagentPause`, `asTool`) was removed: a tool that runs another agent inline returns its result like any other tool — see "Delegating work" in `@reinsjs/agent` for the offline-script recipe.

## Media: images, video and audio

Content parts are `text`, `image`, `video`, `audio` and `tool_reference`. A `video` / `audio` part carries `mime` (must start with `video/` / `audio/`), base64 `data` and an optional `durationSec` (a finite positive number); a malformed part is rejected before anything is written. A video's soundtrack is part of the video — use `audio` only for audio files. An `image` part's `mime` must be one of `image/jpeg`, `image/png`, `image/gif` or `image/webp` (`SUPPORTED_IMAGE_MIMES`, checked by `isSupportedImageMime`), inline or by reference: providers reject other types with a 400, and since the log only grows, one such part written into a session would fail every later request. In a tool result, an image part that is well formed except for its type is replaced by a short sentence naming the type (`unsupportedImageText`); the other parts are kept, and the bytes never reach the model. Convert SVG or HEIC to PNG / JPEG in the tool if the model should see it. Content parts in `input`, by contrast, are rejected with `RangeError`.

- **Capabilities decide, not mime types.** `LoweringCapabilities.video` / `audio` are optional and mean "no" when absent: a lowering that does not take them replaces the part with a placeholder and records the event `lossy`, so the run goes on instead of the provider answering 400.
- **Estimates follow duration.** Video is estimated at 100 tokens per second and audio at 32 (measured: about 91 and 25 on a relay Gemini). Without `durationSec` the estimate falls back to the byte size at a deliberately low bitrate (1 Mbps / 64 kbps) with a 30-second floor — erring high, because bitrates differ by about 60× and underestimating leads to overflow. Give `durationSec` whenever you know it, and never `0` — a part with `durationSec: 0` (or a mime type outside `video/` / `audio/`) is malformed, and a tool result containing one is turned into JSON text as a whole, base64 included. For other rates, wrap `roughTokenEstimate` in your own `TokenEstimator`.
- **They stay in the log.** Media `data` is stored in the event like an image (append-only, never spilled) and is re-sent on every turn while it is in view. Cap the size and length of clips on your side. With `@reinsjs/brain`'s `compact`, the model can fold what it has seen and bring it back with `recall({ seq })`: from a tool result, or from a user message (a summary lists folded user messages that carried media by `seq`).

### When the provider rejects the media

Providers cap the number of images, their dimensions and the request size, and answer 400 or 413 beyond that. Because the log only grows, the next run would send the same images and be rejected again: without help the session is stuck, and the model never gets a turn in which to `compact`.

**Shrink images before they enter the session** — longest side at most 3000 px, compressed (JPEG or WebP). reins has no image dependency, so only the host can do this. The limits, from the providers' documentation (read 2026-12-23) and our own probes:

| | Images per request | Longest side | Longest side with many images | One image | Request body |
| --- | --- | --- | --- | --- | --- |
| Claude API | 100 (200k-token window), otherwise 600 | 8000 px | 3000 px above 20 images | 10 MB (base64) | 128 MB |
| DeepSeek | 600 | 8192 px | 4096 px from 15 images (Chat endpoint) | 32 MiB | 48 MiB documented; 98 MiB was still accepted |
| OpenAI | 1500 | — | — | 30,000 patches documented; not reproduced | 512 MB |

Other platforms and relays often allow less.

**The loop is the safety net.** When the lowering reports such a rejection (`rejected` on the `LoweringOutcome` or on the thrown error; a plain status 413 also counts) and no output has landed, the loop takes media out of the model's view and asks again:

1. more than `MEDIA_KEEP_ON_REJECTION` (10) media parts in view: the older ones go, the latest 10 stay;
2. still rejected, or 10 or fewer to begin with: all of them go.

A **damaged image** (`rejected: "media_invalid"`: truncated, an HTML error page saved as a picture, empty, not base64) takes two more precise steps first:

1. the provider named the image (`rejectedMedia`: its base64 as sent; Claude and DeepSeek say which one): only that one goes, and the good ones stay;
2. it did not (OpenAI): the media that arrived after the last model output goes, because everything older was already accepted once.

Only when neither finds anything, typically after switching to a stricter model, do the two steps above apply.

Every step removes something, so it always ends: at most two extra requests for a limit, one per damaged image when the provider reports them one at a time (DeepSeek does). They do not count against `retry.maxAttempts`. Each step appends a `core.error` (`detail.willRetry`, `detail.mediaOmitted`) together with a model-invisible `core.media_omitted` event, so later turns, later runs and forks start from the reduced view instead of being rejected first. The model sees a placeholder in place of each part, naming the `seq`, which media item it was when there were several, and whether it is damaged, so it can tell the user which picture to send again; the originals stay in the log, a UI still shows them, and `recall({ seq, media })` brings one back. If the request still fails, the run ends with `error` and `detail.mediaOmitted` says how many parts were taken out. A rejection nobody recognizes behaves as any other 400.

**A wrong type label is corrected, not dropped.** A PNG labelled `image/jpeg` is fine for DeepSeek and OpenAI but rejected by Claude. The lowerings send the type the first bytes show (`sniffImageMime`: PNG, JPEG, GIF, WebP); the log keeps what was written.

Not covered: a server that drops the connection on an oversized body without answering. To rebuild a past request yourself, apply `outgoingView(turn.visible, omittedMediaOf(eventsUpToThatRequest))` before `hydrateImageRefs`.

### Images by reference

An image can also be a reference: `{ type: "image", mime, blobId }`. The bytes live in the `BlobStore` (`LoopConfig.blobs`) and the log keeps only the id, so a session with many screenshots stays small and a picture is stored once. `put` the **raw bytes** (not a base64 string) under the session's id, then send the reference — `put` does not require the session to exist yet.

- **What the model sees is unchanged.** Right before each model call the loop swaps the references that are in view for inline images (`hydrateImageRefs`), so the request is byte-for-byte what the inline form would produce. Folded images are not read at all. Sockets and the token estimate keep seeing the reference (an image counts 1 600 tokens either way). Each blob is read at most once per run.
- **References are checked before anything is written** — the initial `input` (`RangeError`, nothing written), messages pulled mid-run (the run ends with a `core.error` of category `input`), tool results (only the offending part is replaced with the sentence below; the rest of the result is kept), and the HTTP handler (`400`). A reference is accepted when the blob belongs to this session, or when this session's timeline already shows it as an image (a forked session can show its parent's pictures), and its `mime` equals the blob's. Every failure — missing blob, someone else's blob, wrong mime, no `BlobStore` — reads `Blob <id> not found in this session`, so a client cannot probe other sessions. A storage error while checking is not a rejection: the initial `input` rethrows it, a mid-run pull logs it and tries again later, a tool result gets `Could not read blob <id>: storage error` in place of that part, with the cause in a model-invisible `core.error`.
- **Shape.** `mime` must be one of the four supported image types (see above); `blobId` is 1–128 characters; `data` and `blobId` never appear together. A spilled tool output (a text blob) can therefore never pass as an image.
- **Images logged before the type check.** An image of another type already in an older log (an SVG, a HEIC photo) is not sent either, unless its bytes show it is one of the four supported types, in which case it goes out with the right label: both lowering packages and the TanStack AI adapter put the `unsupportedImageText` sentence in its place and record the event `lossy`, instead of replaying a part the provider rejects on every request.
- **When the bytes are gone.** If a referenced blob no longer exists (you deleted it, or there is no `BlobStore`), the lowering writes `[image unavailable]` in its place and records the event `lossy`; the run goes on. Any other storage error fails the model call like a network error (retried if transient), so the model never answers a placeholder because of a hiccup.
- **Blobs are immutable.** A `BlobStore` must never reuse an id or change bytes after `put`: "the log plus its blobs" is what the model saw. Replaying a session through a lowering (`replayTurns` + `toRequest`) needs the same `BlobStore` — call `hydrateImageRefs` first, as `examples/minimal/replay.ts` does.
- **Reads are concurrent.** Checking a batch of references and swapping the images in view each read the uncached blobs in one wave — up to 16 at a time, each id once — then judge them in order, so the first problem reported is the same as one-by-one reading would give. On object storage, ten new images cost one round trip instead of ten. Need a lower limit? Throttle inside your `BlobStore`.
- **Optional `stat(id)`.** A `BlobStore` may add `stat(id): Promise<BlobMeta>` that returns the metadata without the bytes. It must throw `StoreError("not_found")` for an unknown id (never return `null`) and must equal `get(id).meta`; `blobStoreConformance` checks both. Only the HTTP handler's pre-check uses it — the loop still decides with `get`, so the bytes sent to the provider and the check that let them into the log come from the same read. A `get` or `stat` that returns something other than an object is treated as not found.
- **Forks and cleanup.** `fork` copies events, not blobs; a forked session points at its parent's blobs. If you delete a parent session's blobs, references in its forks show as unavailable.
- **Only images.** Video and audio stay inline for now. The model has no separate "look again" tool: `recall({ seq })` brings back a folded message, and its result keeps the reference, so nothing is stored twice.
- **Paths without a `runLoop`.** The TanStack AI adapter neither checks nor loads blobs: a reference becomes `[image unavailable]` there (recorded `lossy`), and references in tool results are replaced with that text before they are logged. Hosts that call `toRequest` directly must call `hydrateImageRefs` themselves.

## Sockets

A `Socket` is the seam brain modules use — five hooks (`beforeModel`, `afterModel`, `beforeTool`, `afterTool`, `onTurnEnd`) plus two static contributions (`tools`, `systemPrompt`, resolved once per run so prompt caches stay warm). A contribution function receives a `SocketSetup`, whose `signal` is the run's abort signal — pass it to any network round trip (the MCP socket does) — and whose `socketNames` lists every named socket of the run, later ones included, so rules text can check that another module is there before mentioning what it does. The loop does not wait for a contribution that ignores it: an abort during resolution pauses the run at once, and a run that starts already aborted (a stop clean-up) skips resolution entirely, so it settles calls to socket-contributed tools as if the tool were unknown. Anything a socket wants the model to see is emitted as an event and lands in the log first; nothing is injected around the log. Every hook gets `ctx.batch`: the tool calls of the current batch, the results logged so far (in `beforeTool`, only those of earlier calls), the ids left waiting for approval / a client result, and `resumed` when the batch is one a previous run left unfinished — either this run executes its leftover calls, or the run's `input` filled in the last results (the loop then gives the batch its `onTurnEnd` before asking the model). `ctx.batch.events` holds what the batch has logged so far apart from the model output itself — tool results, approval requests, `tool_started`, and what sockets emitted (a pin written by an earlier call of the same batch) — because `ctx.events` and `ctx.timeline` are snapshots taken at the start of the turn; it starts when the model output is complete (or, for a resumed batch, before its calls run), so notes injected in `beforeModel` are not in it (bookkeeping events such as `budget_usage` may or may not be — don't rely on them). It is one object updated in place during the turn — copy what you need instead of keeping a reference. A batch is one contiguous stretch of model output (`toolBatchOf`).

**A throwing hook never leaves the session stuck.** If `beforeTool` throws, the call is blocked (an error result starting with `BEFORE_TOOL_FAILED_TEXT`; an earlier approval does not override it) and the run goes on. If `afterTool` throws, the tool has already run: its result is replaced with an error result starting with `AFTER_TOOL_FAILED_TEXT` — the unprocessed result is not logged, since the hook may be the one that redacts it — and later sockets' `afterTool` is skipped. If `beforeModel`, `afterModel` or `onTurnEnd` throws, there is nothing to deny, so the run ends with `status: "error"`; after `afterModel`, the calls of that response are first closed as not executed (`HOOK_FAILED_NOT_EXECUTED_TEXT`) so the next run does not replay them. In every case the cause is logged as a model-invisible `core.error` with category `host`, `detail: { phase, socket, socketName?, toolCallId? }` (`socket` is the index in `sockets`); the exception text never reaches the model. A hook that throws after the run's `signal` was aborted is treated as the abort: the run pauses and no `core.error` is written. Like a throwing `needsApproval`, this is a backstop — a socket that can fail should decide its own fallback (as `@reinsjs/brain`'s `approval` does: a rule that throws denies the call and is reported through `onError`).

**Tools added by a `beforeModel` patch are not there when a resume settles pending calls.** That happens before any model turn, with the base tool table (your tools plus the sockets' static `tools`), so `beforeModel` has not run yet: a patch-added tool that paused for approval is not executed after it is approved — the model gets an error result starting with `Tool not available on resume:` — and a patch-added client-side tool is missing from `run_paused.awaiting`. Any tool that may need approval or is executed by the client must come from a socket's static `tools` contribution (which can be a function, resolved once per run), not from a `beforeModel` patch.

## Reading a session as a transcript

`transcriptOf(rows)` turns the raw rows of one session (what `EventLog.read` yields, in `seq` order) into conversation rows for a review page or for a teammate looking back at its own work:

```ts
import { transcriptOf } from "@reinsjs/core"

const rows = []
for await (const e of log.read(sessionId)) rows.push(e)
const { rows: transcript, skipped } = transcriptOf(rows)
// { kind: "message" | "reply" | "tools" | "handoff_out" | "handoff_in" | "run_end" | "unreadable", seq, ... }
```

User messages keep the author the timeline recorded (`actor`, plus `provenance.source` as `source`); a branch's task is `actor: "model"` (task messages written by the removed `asTool` read the same, source `"subagent.task"`). All tool calls of one model turn form one `tools` row; each call carries its full arguments, the `seq` of its result and a status — `ok`, `error` (with the first line of the result as `note`), `denied` (the last approval decision was a refusal), `awaiting_approval` or `pending`. Runs that ended with an error, were stopped or paused get a `run_end` row. Thinking, notes other than a handoff summary, compactions, operational events and your `ext.*` events are left out; media is only counted. An event that cannot be upgraded or has a malformed payload becomes an `unreadable` row instead of failing the whole session, and rows without a readable `type` / `seq` are counted in `skipped`. Add a `default` branch when you switch on `kind`: new kinds may appear. To put a transcript in front of a model, render it with `renderTranscript` from `@reinsjs/brain` — it escapes every free-text field so recorded text cannot pose as a transcript line.

`isAddressableSessionId(id)` says whether a session can be named by a cross-session tool: printable ASCII without spaces (`SESSION_ID_RE`, the same rule `@reinsjs/server` applies to request session ids) and at most `SESSION_ID_MAX` (256) characters.

## Keyword search across sessions

`searchSessionEvents(log, { sessionIds, query, after?, maxHits?, scanBudget?, signal? })` finds, newest first, the records in those sessions whose text contains `query`: user messages, assistant replies and handoff summaries (`SEARCH_EVENT_TYPES`), matched as a substring that ignores ASCII letter case only. It returns positions — `{ hits: { sessionId, seq, at }[], next?, exhausted }` — and stops after `maxHits` hits (default 30) or `scanBudget` candidate records (default 2,000); `next` continues from where it stopped, and `exhausted: false` means "not searched to the end", never "not found". It reads every listed session in full on each call, so use it with the in-memory log or a small store; `@reinsjs/store-pg` and `@reinsjs/store-sqlite` ship SQL versions with the same result. `@reinsjs/brain`'s `sessions()` turns any of them into the `session_search` tool.

The pieces are exported for your own UI (a search box in a session list, say) so it matches exactly what the agent sees:

```ts
import { searchHitOf, searchSnippetOf, sessionSearchQueryProblem } from "@reinsjs/core"

const query = input.trim()
const problem = sessionSearchQueryProblem(query)   // undefined when valid: 1–200 characters, no control characters
searchHitOf(row, query)                            // does this raw row count as a hit (same rule as the search)
searchSnippetOf(text, query)                       // "…60 characters around the first match…"
```

`sessionSearchLikePattern(query)` is the `LIKE` pattern the SQL versions pre-filter with; `scanSessionSearch(opts, fetchBatch)` is the shared scan loop, if you write a version for another store (run `sessionSearchConformance` from `@reinsjs/core/testing` against it).

## Guarantees worth knowing

- **Append-only.** Compaction, spill and handoff are all expressed as appended events. Forking a session copies a prefix verbatim (ids and `seq` kept), so references such as `recall({ seq })` survive.
- **Fail-closed reads.** An event type the registry does not know, or a version it cannot upgrade, is rejected before anything is written.
- **Bounded retry only on zero output.** A transient failure (network, 5xx, 429 — decided by the lowering's `retryable` when it gives one, otherwise from the status code first, keywords only as a fallback) is retried — up to 3 attempts in total by default, i.e. 2 retries (`retry.maxAttempts`) — but never after a partial response has been appended: the log must not contain two half answers.
- **Rollback caveat (0.24).** Sessions that contain a `core.media_omitted` event (written only after a provider rejected a request because of its media) cannot be read by `@reinsjs/core` 0.23 or earlier. Upgrade every instance together and do not roll back.
- **Rollback caveat (0.10).** Sessions that contain a `core.tool_started` event cannot be read by `@reinsjs/core` 0.9 or earlier (unknown event types are rejected).
- **Every run is bracketed (0.14).** `runLoop` starts each run with a model-invisible `core.tools_bound` (`marksEnd: true`) and ends it with exactly one end marker: `core.run_paused` for a pause (now with `awaiting` — the calls waiting on an approval or a client tool — and `stopped` for a user stop), or `core.run_ended` with `status: "done" | "handoff" | "error"`. A `core.error` the loop retries past, or one from a throwing `pullInput`, gets no `run_ended`. `runStatusOf({ held, lastMarker })` turns a lease flag and `lastRunMarker(timeline)` into running / paused / done / handoff / error / interrupted / idle / unknown; `@reinsjs/store-pg` has `pgRunStates` for a whole session list in one statement. Sessions containing `core.run_ended` cannot be read by 0.13 or earlier: upgrade every instance together and do not roll back.
- **Pause codes (0.15).** A socket's `pause` may carry a `code` — your own short identifier such as `acme.credits_exhausted` — next to `reason` and `note`. It is written into `core.run_paused` together with the note and comes back as `RunStatus.paused.code`, so another request or process can tell why the run paused without guessing. reins never branches on it and it is not part of the resume state. Format: `PAUSE_CODE_RE` (lowercase letters, digits, `_ . : -`, starting with a letter or digit, at most 64 characters); a code that does not match is dropped — the run still pauses, and a model-invisible `core.error` (category `input`, `detail.phase: "onTurnEnd"`, no `run_ended` after it) is logged just before the `core.run_paused`. The same happens when `reason` is anything but `"budget"` or `"host"`: the run pauses with `host`. Put your own reasons in `code`. The `reins.` prefix is used by built-in sources: `reins.max_turns` (the loop's `maxTurns` limit), `reins.budget` and `reins.compact_stalled` (from `@reinsjs/brain`). Aborts and user stops carry no code.
- **Rollback caveat (0.16).** `core.user_message` and `core.tool_result` are now written as schema v2 (v1 reads as v2 unchanged), because their content may hold image references. Sessions written by 0.16 cannot be read by 0.15 or earlier (`future_version`): upgrade every instance together and do not roll back.
- **Logs from before the sub-agent removal still read.** Pauses written while `asTool` existed may list `awaiting` entries of `kind: "subagent"` (with `childSessionId`): they are read and returned as they are, and such a session counts as waiting — `submit` does not wake it; a new message or a stop closes the call (with the old tool no longer configured it lands as "outcome unknown"). Resuming such a pause with its old `state` answers `config_mismatch`, so approval cards from that pause cannot be answered: send a message instead and the call asks again. An old `run_paused.subagents` field is ignored. Decisions carrying `sessionId` are rejected (`RunStateError`, `unknown_tool_call`) instead of being forwarded.
- **Deterministic given the log.** Time and ids are injected (`now`, `newId`), so a recorded session replays byte-for-byte in tests.

## Documentation

The design documents live in `docs/` at the repository root and are written in Chinese: `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` (spec, §6 run state, §7 sockets, §10 tools), `docs/系统全景图_模块盘点/core.md` (file-by-file map), `docs/archive/2026-10-30-决策日志DECISIONS-0.1至0.4.md`.

MIT © 2026 NewRate Limited.
