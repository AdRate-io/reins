# @reinsjs/server

A Web-standard `(Request) => Promise<Response>` handler around the [reins](../../README.md) loop. `POST` starts or resumes a run and streams the timeline as SSE (`id:` = event `seq`); `GET` replays from `lastSeq` and joins a run in progress. No framework, no private runtime dependency — written against Web standards only; verified on Node 22 and Cloudflare workerd (strictest compat, no `nodejs_compat`), Bun / Deno / Vercel Edge not yet tested.

```bash
pnpm add @reinsjs/server
```

```ts
import { createAgentHandler } from "@reinsjs/server"

export const POST = createAgentHandler(agentDefinition, {
  principal: (req) => verifyToken(req.headers.get("authorization")),
  authorizeSession: async ({ sessionId, principal, isNew }) => {
    if (!principal) throw new Response("unauthorized", { status: 401 })
    return isNew ? true : ownsSession(principal.id, sessionId)
  },
})
```

Node's `http` module needs a tiny adapter, which is the only place `node:*` appears:

```ts
import { nodeListener } from "@reinsjs/server/node"
createServer(nodeListener(handler)).listen(8787)
```

The umbrella package `@reinsjs/agent` wraps this as `createAgent(...).handler` with the AG-UI encoder as default; used directly, this package streams raw timeline events (`rawEncoder`).

## Protocol

| request | body / query | behaviour |
| --- | --- | --- |
| `POST` | `{ input }` | new session, id returned in the `start` frame and the `X-Reins-Session` header |
| `POST` | `{ sessionId, input }` | continue a session |
| `POST` | `{ sessionId, resume, decisions }` | resume a paused run with approval decisions (`resume` is the `state` from the `result` frame of the run that paused, or from the `end` frame of a replay — see below; a decision for a sub-agent's call carries `sessionId: childSessionId`) |
| `POST` | `{ sessionId, stop: true }` | the user pressed stop. Answers JSON `{ status: "stopping" | "idle", sessionId }` right away (no stream). A run active in this process is aborted with `RunStop` and its stream still ends with the `result` frame (this includes a session that was just taken by an in-process `submit`); an idle session that has not settled — pending calls, a run that started and never finished (interrupted), or a session that never ran but has unanswered input — gets a short run that closes the calls as not executed and records the stop (`run_paused` with `stopped: true`); a session that ended cleanly (done, error, handoff, paused) answers `idle` and records nothing. Must not be combined with `input` / `resume` / `decisions`. Recorded as stopped by the user (`stoppedBy: "user"`); stopping from your own code with another source is `handler.stop` (see "In-process stop"). Only runs of this process can be stopped |
| `POST` | `{ sessionId, input, deliveryId? }` while a run is active, with `midRunInput: true` | the message is queued into that run and answers JSON `202 { status: "queued", sessionId, deliveryId }` (no stream); see "Messages during a run" |
| `POST` / `GET` | `lastSeq` | replay `(lastSeq, tail]` first, then continue live. `GET` also honours the `Last-Event-ID` header (so a plain `EventSource` reconnects correctly); `POST` reads `body.lastSeq` only |

Frames: `start`, one frame per event, `delta` (optional streaming increments), `result` (the `RunResult`, including a signed `state` when paused), `end` (a replay-only stream; a live stream also ends with `end` when the session was held without running the model — an in-process `submit` that only recorded its drafts), `error`. One run per session at a time: a second `POST` while the session is held answers `409 run_in_progress` unless `midRunInput` queues it — "held" also covers an in-process `submit` that is only recording drafts (see "Multiple instances" for what "held" means across processes).

## Security defaults

- **`authorizeSession` is not optional in multi-tenant deployments.** Without it, anyone who knows a `sessionId` can read that timeline and continue that run. Only an explicit `true` allows; `false` or `undefined` answers `404` (not `403`, which would confirm the session exists). `method` is `"GET"`, `"POST"` or `"STOP"` — a hook that allows writes only when `method === "POST"` therefore refuses stop requests until it names `"STOP"` too. `decisions` is the request's approval decisions as sent (empty for `GET`, `STOP` and requests without any).
- **Input is whitelisted twice.** A `POST` body's `input` may be text, content parts, or a draft of type `core.user_message` or `core.tool_result` (the latter only for a pending client-side tool). Anything else — a forged `approval_decision`, a `system_note` claiming system trust, a `compaction` hiding history — is refused here with `400`, and the loop keeps its own, slightly wider, whitelist as a second line (it is not reachable through this handler). An array `input` must be a non-empty list of `text` / `image` / `video` / `audio` parts (an image may be inline or a reference, see below, and its `mime` must be `image/jpeg`, `image/png`, `image/gif` or `image/webp` — the same check as `isSupportedImageMime` in `@reinsjs/core`: providers reject other types, and one written into a session would fail every later request); every part — and the content of a draft — is rebuilt from its known fields only, so extra fields never reach the loop. Arrays of event drafts (a host briefing plus a task, see `@reinsjs/core`) are for in-process hosts only and are refused here; a host behind this handler delivers its own drafts with `submit` (see "In-process delivery").
- **A replay hands back the resume state.** When a replay-only stream ends (`end` frame, no run in progress) and the session's last run marker (`core.tools_bound` / `core.run_paused` / `core.run_ended`) is the run's pause, the frame carries that pause's signed `state` — even when messages written outside a run (a `submit` recorded while the session waits for approval, events you appended yourself) follow it — — the same object the live `result` frame had — so a page reloaded, reopened or opened on another device can still approve. It is the state from the moment of the pause, never recomputed on read, so a tool changed afterwards still fails the check. The `state` is that of the **latest** pause, whatever its reason: after a resume the frame has none until the run pauses again, and a stop, a budget pause or an abort each end in a pause of their own. So a `state` alone does not mean "ask for approval" — draw an approval card only for the ids in `state.pendingToolCallIds` that have a `core.approval_request` in the replay (after a stop the list is empty). Two clients holding the same state cannot both act on it: while one resume runs the other gets `409 run_in_progress`, afterwards `409 pending_mismatch`. Every `core.run_paused` event carries its state, so an `onEvent` sink or a raw event stream forwarded to a third party carries these signed states too; older ones fail validation, but treat them like any other resume token.
- **Who may approve is your call.** The handler checks that a decision points at a call waiting for approval, not who sent it; `by` is whatever the client wrote. When the approver is not the session's owner, refuse approvals from anyone else in `authorizeSession`, and keep allowing refusals — a client that sends a new message instead of approving rejects the call in the same request:

  ```ts
  authorizeSession: async ({ sessionId, principal, isNew, decisions }) =>
    (isNew || (await canTouch(principal, sessionId))) &&
    (!decisions.some((d) => d.approved) || isApprover(principal)),
  ```

  `decisions` includes entries addressed to sub-agent sessions (with `sessionId`), so a check over the whole array covers them too. It is a frozen copy: changing it does not change the run. A request may carry only one decision per call (`400` otherwise). A client-side tool that also needs approval cannot have its result filled in while it waits for approval (`409 approval_pending`): the decision has to come through `decisions` first. Likewise, a client-side tool result is accepted only after a run has evaluated that call and paused for it: when the last run was aborted by the host (a dropped connection with `onDisconnect: "abort"`, a lost lease) or paused for budget or by a Socket, calls later in the batch may never have been checked, so filling one in answers `409 call_not_evaluated`. `POST { sessionId }` without `input` first; the run evaluates the pending calls again (asking for approval where needed) without calling the model, and the result can be filled in after that pause.

- **Resume is validated before anything is written.** Signature (when `secret` is set) and the digest of pending tool calls must match the log, and the model and the definitions of the tools behind the pending calls must be unchanged (states from before 0.10 still compare the whole configuration hash); drift answers `409 config_mismatch` unless the host passes `allowConfigDrift`. A request carrying `decisions` must carry `resume` as well (`400` otherwise); the state is in the `result` frame of the paused run and in the `end` frame of a replay.
- **Session ids** must be non-empty printable ASCII without spaces (`400` otherwise).
- **Request bodies are capped at 16 MiB by default** (`maxBodyBytes`). A larger `POST` answers `413` with `{ error: "payload_too_large", message }` and is never parsed: a `Content-Length` over the limit is refused before a byte is read, and a body without one (or with one that understates it) is counted as it streams in and the read is cancelled once it passes the limit. One oversized request would otherwise take the whole process — and every other session on it — down. The check runs before `authorizeSession`, so it covers unauthenticated callers too; the `principal` hook runs before it.
- Failures after the stream has opened arrive as a `200` with an `error` frame, and the run slot is released so the session does not stay `409` forever. A follow-up run started for queued `submit` drafts that fails ends the same way.
- **Approval decisions are checked against the right session.** A decision without `sessionId` (or with this session's id) must point at one of this session's calls that is waiting for approval (pending, with an approval request and no decision yet), else `409 unknown_tool_call` — the same check `runLoop` makes, so a pending call that never asked for approval cannot be approved in advance; a decision carrying a sub-agent's `childSessionId` is passed through untouched and checked by the sub-agent's own run.

## Options

| option | default | meaning |
| --- | --- | --- |
| `encode` | raw events | `StreamEncoderFactory`; `aguiEncoding()` from `@reinsjs/ui-agui` |
| `deltas` | `true` | forward streaming text/thinking deltas as `delta` frames. A stream that attaches to a run already in progress (`GET`) skips deltas until the next event, so it never receives the second half of a block whose first half it missed; that block arrives complete with its event |
| `heartbeatMs` | 15 000 | SSE comment heartbeat; `0` disables |
| `maxBodyBytes` | 16 MiB (`DEFAULT_MAX_BODY_BYTES`) | largest `POST` body in bytes; larger ones answer `413 payload_too_large` unread (see "Security defaults"). A positive integer or `Infinity` (no limit). Images sent by reference keep bodies small; raise it only if you inline many images |
| `onDisconnect` | `"continue"` | or `"abort"` the run when the client goes away — only while the client's own run is going; a follow-up run for queued `submit` drafts is not affected |
| `principal(req)` | — | who is asking; passed to the loop and tools |
| `authorizeSession(input)` | — | whether they may touch this session (see above) |
| `onEvent(event, input)` | — | side-channel observer: called once per event appended while the session is held, with `input.origin` telling who took it (`"http"` / `"submit"`); see below |
| `onStop(input)` | — | called once for every accepted stop — an HTTP stop after `authorizeSession`, or `handler.stop()` — whether or not the session was running, with `{ sessionId, by, status, principal }` (`status` is `"stopping"`, `"idle"` or `"busy"`). Not awaited; a returned promise goes to `waitUntil`; throwing only warns. See "In-process stop" |
| `warn(message)` | `console.warn` | where failures that do not break a run are reported: an `onEvent` failure, a throwing `waitUntil`, `submit` failing to write, read or take the session or to check image references, a submitted draft dropped by the holding handler, drafts left unwritten when the session was aborted, a run that threw |
| `midRunInput` | `false` | queue user messages that arrive while a run is active into that run instead of answering `409` (see below) |
| `runs` | `new InMemoryRunRegistry()` | run registry — one run per session at a time. The default only knows this process; multi-instance deployments pass `leasedRunRegistry(store.runLease)` (below) |
| `newSessionId()` | uuidv7 | id factory for new sessions |

## Messages during a run

With `midRunInput: true`, a user who types while the agent is working ("only account A", "keep the budget under 100") does not have to wait for the run or stop it. The message goes into the session's in-memory mailbox (one per held session), and the run writes it into the timeline right before its next model call (the `pullInput` semantics of `@reinsjs/core`). The draft carries `provenance: { source: USER_DELIVERY_SOURCE, ref: deliveryId }`; `@reinsjs/ui-agui` copies that onto the user message's `TEXT_MESSAGE_START` as `metadata.reins.provenance`.

**Delivered means one thing: the timeline holds a `core.user_message` whose `provenance.ref` is your `deliveryId`.** There is no list of undelivered messages in the `result` frame; an HTTP message still in the mailbox when the session is released is dropped (drafts from `submit` are not: they are written or handed to a follow-up run).

A message is queued only when all of these hold: the body has `sessionId` and a user-message `input` (text, content parts or a `core.user_message` draft) and no `resume` / `decisions`; the session's run is active **in this process**, was started by a plain `POST` (or by a `submit`, once it starts the model) through a handler with `midRunInput: true` that shares this handler's `runs`, and has not been aborted; and the sender is the run's starter (same `principal?.id`, or both anonymous) — a run executes as the principal it started with, so someone else's words must not run under that identity. Otherwise the request takes the normal path, so the answer is one of:

| answer | meaning | what the client does |
| --- | --- | --- |
| `202 queued` | in the session's mailbox | watch the stream that carries the run; if it ends (`result` / `end` / `error`) without the message, it was not delivered. If the stream had already ended when the `202` arrived, it was not delivered |
| SSE `200` | the run had just ended, so this message started a new run | read it like any `POST`; the message is the run's input, with the same provenance |
| `409 run_in_progress` | stopping or aborted, another instance, another principal, a stop clean-up run, a run started by a handler without `midRunInput`, a `submit` that holds the session without having started the model, or the instant between the run being registered and its mailbox opening | resend later, or tell the user |
| `429 mailbox_full` | 16 HTTP messages are waiting to be written (drafts from `submit` do not count) | resend later |

- Generate the `deliveryId` before sending and **always** send it with `lastSeq` (`deliveryId`: printable ASCII without spaces, at most 128 characters; it may be omitted, then the server makes one and returns it in the `202`). A plain `POST` that starts a run carries it too, so every message is checked the same way. A retry with the same id is idempotent while the session stays held; across runs, look for the ref in the events you already have before resending.
- `deliveryId` belongs to user messages only. A `core.tool_result` filling in a client-side tool must not carry it (`400`); it is delivered when the timeline holds a result for its `toolCallId`, and resending it is safe — once written the call is no longer pending, so a duplicate is never written twice and answers `409` (`unknown_tool_call`, or `run_in_progress` while the run it resumed is still going).
- A host that builds a handler per request (for example, tools assembled from per-session credentials) gets mid-run input as long as every handler is created with the same `runs` instance — the same requirement as for `409` and stop requests to work across them. The same goes for `submit` through a per-request handler. `createAgent` from `@reinsjs/agent` builds a new registry on every call, so create one at process level (`leasedRunRegistry(store.runLease)` or `new InMemoryRunRegistry()`) and pass it as `handler: { runs }`; otherwise each call has its own and a mid-run message answers `409` — or, without a `RunLease`, starts a second run on the same session (which typically ends in `seq_conflict`).
- Handlers sharing one `runs` form one trust domain: the receiving handler's `principal` and `authorizeSession` decide whether a message is accepted, while the run executes it with the starting handler's tools, log and `onEvent`. Share a registry only between handlers that use the same log, blob store and event registry (equal contents are enough), the same namespace of principal ids and the same authorization rules. `submit` belongs to the same domain: it is in-process code and skips `principal` / `authorizeSession` altogether.
- You need a stream attached to the run to see the message arrive: the `POST` that started it, or `GET ?sessionId&lastSeq` to reconnect.
- If the stream ends with an `error` frame (for example a `seq_conflict` or a storage timeout while writing — including in a follow-up run started for `submit` drafts), whether the message was written is unknown: replay with `GET` and look for the ref before putting the text back in the input box.
- Typical reasons a queued message is not delivered: it arrived after the run's last model call; the run paused (approval, budget, stop, `maxTurns`) or failed; it was aborted right after taking the message; it ended with a **handoff** (send to `toSessionId` instead); a resumed run's catch-up turn does not take new input. When the run paused for approval, send the undelivered text together with your `decisions` — only the client knows how to combine them; the handler never starts a run by itself, unless a host's `submit` asks to be woken.
- Mid-run messages make runs longer: `maxTurns` and budgets are reached sooner, nothing resets them.
- The mailbox lives in this process only: a crash loses undelivered messages (the client sees them missing and resends). Limit request body size at your gateway; the mailbox caps the count, not the size. `authorizeSession` sees `method: "POST"` for a queued message — a host that counts `POST`s as runs counts these too — and `onEvent` keeps reporting the `principal` / `request` / `origin` of whoever took the session.

<!-- recipe: packages/server/src/mid-run-input.recipe.test.ts -->
```ts
/** Send one message; the caller keeps the deliveryId (and reuses it when retrying). */
async function send(endpoint: string, sessionId: string, deliveryId: string, text: string, lastSeq: number) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, input: text, deliveryId, lastSeq }),
  })
  if (res.status === 202) return { kind: "queued" } as const // watch the run's stream for it
  if (res.status === 200) return { kind: "started", stream: res } as const // a new run, read as usual
  if (res.status === 409 || res.status === 429) return { kind: "retry-later" } as const
  throw new Error(`send failed with ${res.status}`)
}

/** Delivered ⟺ the timeline holds the user message carrying this deliveryId. */
const delivered = (events: readonly Event[], deliveryId: string) =>
  events.some(
    (e) =>
      e.type === "core.user_message" &&
      e.provenance?.source === USER_DELIVERY_SOURCE &&
      e.provenance.ref === deliveryId,
  )
```

## In-process delivery

A host serving its agent through this handler sometimes has words of its own for a session: a background job finished, a scheduled task fired, a branch replied. Posting them over HTTP would rebuild them as the user's words, and running `agent.run` beside the handler takes neither the run slot nor its lease and skips `onEvent`. `handler.submit` (also `agent.submit` from `@reinsjs/agent`) is the in-process path: your drafts keep the shell fields you give them (`actor`, `trust`, `provenance`), they go through the same slot, lease and `onEvent` as HTTP runs, and they reach a run that is already going.

```ts
const outcome = await handler.submit({ sessionId, drafts, wake: "auto", principal: owner })
```

**Identity is provenance.** Every draft must carry `provenance: { source, ref }` (non-empty strings); `source + ref` is its identity, checked against the target session's timeline while the session is held. A draft whose identity is already there is not written again, so resubmitting is always safe; to say the same thing twice, use a new `ref`. Two drafts with one identity and different contents: the first one written wins. A forked branch copies its parent's history, provenance included, so identities given to a branch must be unique to that branch. Use your own namespace for `source` (`myapp:report`), never the reserved `USER_DELIVERY_SOURCE`.

| outcome | meaning |
| --- | --- |
| `queued` | the session is held in this process; the drafts are in its mailbox. `written` resolves `true` once all of them are in the timeline, `false` if they could not be written (storage failure, the session was aborted by a dropped connection or a lost lease, a follow-up run failed) |
| `started` | this call took the session and started a run; `written` as above, `done` when the session is released |
| `recorded` | this call took the session without starting a run: the drafts are in the timeline (newly written or already there) and the model sees them the next time the session runs |
| `busy` | another instance holds the session (`other_instance`), or storage is unavailable (`unavailable`, already reported through `warn`) — submit again later |

**Waking.** Delivering and waking are separate. `wake` decides whether a run starts when none is going:

| last state of the session | `"auto"` (default) | `"always"` | `"never"` |
| --- | --- | --- | --- |
| new, interrupted, done, error | run | run | record |
| handoff | record | run | record |
| paused with nothing awaited (stopped, budget, a Socket, aborted) | record | run | record |
| waiting for approval, a client-side tool, or a sub-agent that is itself waiting for one of those | record | record | record |

A sub-agent (`asTool`) that paused because it was aborted along with the parent, hit its own `budget` / `maxTurns`, or was paused by one of its sockets is treated like the parent pausing for the same reason: `"always"` wakes the parent, which first replays that call — the sub-agent resumes where it stopped, with a fresh per-run budget of its own. The child session and the child's own reason and pause code are in `run_paused.subagents` (`RunStatus.paused.subagents`).

Resuming does not help when the sub-agent stalled on compaction (`reins.compact_stalled`) or hit its `contextTokens` limit: every wake spends one more child model call and pauses again, while new messages wait behind it. When `subagents` shows such a code, stop the session (`{ sessionId, stop: true }`): the call is closed as cut off half-way, and the next wake hands the situation to the parent model.

Cost: a single wake is bounded by the sub-agent's own `budget` / `maxTurns`. The parent's `budget` counts one run and is checked at the end of a turn, so it cannot interrupt a child run in progress; the child's spending counts toward the parent's in-memory `tokensSpent` only, not the parent session's `budget_usage`. To cap spending across many wakes, add up the child sessions' `budget_usage` events in your host.

`"auto"` behaves like a new message, except on a session that was stopped, paused or handed off — including the `paused(host)` left by a dropped connection or a lost lease. `"always"` applies only to drafts this call actually brings (still unwritten); resubmitting drafts already written — or an empty wake-only call — counts as `"auto"`, so a resubmission never overrides a later stop. A draft the model has already answered is no reason to wake, and neither is a delivery of `ext.*` drafts only (the model does not see them). An empty `drafts` array is a wake-only call: it starts a run when the session has something unanswered (a user message the model has not answered, or a run that never finished). A session waiting for an external answer is never woken: the drafts are recorded and the next run sees them. Waking needs drafts: an empty wake-only call does not wake a paused session, even one whose sub-agent was only aborted.

**Stop always wins.** When the user stops a session holding queued drafts, they are written without a run, and the stop is recorded (`run_paused` with `stopped: true`) if the session had not settled or anything was written after the stop — so `"auto"` will not wake it again, and resubmitting those drafts will not either.

**What your host still does**: pick `wake`; on `busy`, submit again later (with backoff); when `written` is `false`, or after a crash or a run that threw (reported through `warn`, the session is left interrupted), submit the unconfirmed drafts again later — you need to be able to rebuild them from your own records or from the timeline. Never resubmit in a tight loop inside a hook, tool or dispatch: a deterministic failure (an MCP server marked `optional: false` that is down) would spin.

**Where not to wait.** Releasing a session waits for its own `onEvent` hooks, the tools it is running and its Socket hooks. In that code, `await submit()` itself (it waits for storage only) but never the `written` / `done` of the same session — a hook that never returns keeps the session held, and `written` / `done` never settle. A host that serializes hooks across sessions (one queue per user) can deadlock on another session the same way.

<!-- recipe: packages/server/src/submit.recipe.test.ts#deliver-report -->
```ts
async function deliverReport(
  agent: Pick<AgentHandlerWithSubmit, "submit">,
  sessionId: string,
  owner: Principal,
  job: { id: string; summary: string },
  retryLater: (job: { id: string; summary: string }) => void,
): Promise<SubmitOutcome> {
  const outcome = await agent.submit({
    sessionId,
    drafts: [
      {
        type: "core.user_message",
        actor: "host",
        trust: "untrusted",
        provenance: { source: "myapp:report", ref: job.id },
        payload: { content: [{ type: "text", text: `[Report ready]\n\n${job.summary}` }] },
      },
    ],
    principal: owner,
  })
  if (outcome.status === "busy") retryLater(job)
  else if (outcome.status !== "recorded") void outcome.written.then((ok) => ok || retryLater(job))
  return outcome
}
```

- **On Workers, pass `waitUntil: (p) => ctx.waitUntil(p)`** so the held session outlives the response. Passing `ctx.waitUntil` unbound loses its `this` and can throw (reported through `warn`, and the session is then not covered).
- **Pass the session's owner as `principal`.** The session runs as that principal; without it the run is anonymous, Sockets that build tools per principal (memory namespaces, MCP routes, sessions) see another tool table, and the owner's own mid-run HTTP messages answer `409`. When the drafts join a session already held, its principal is kept.
- **Never forward a network request body to `submit`.** Its drafts are trusted as written; passing a client's draft through skips the rebuilding the HTTP boundary does. `submit` skips `principal` and `authorizeSession`, like `agent.run`: ownership is the host's responsibility.
- Drafts accept the same types as the core `pullInput` (`core.user_message`, `core.system_note`, `ext.*`), must survive a JSON round trip (they are copied that way before queueing), and one call may not repeat an identity. Invalid input throws a `RangeError` and writes nothing. `submit` neither carries approval decisions nor fills in tool results — those go through HTTP `resume` / `decisions` or an in-process `agent.run`.
- Handlers sharing `runs` must share the log, blob store and event registry; a draft is validated against both this handler's registry and that of the handler holding the session.
- Do not `submit` to (or stop over HTTP) a session that an in-process `agent.run` or an `asTool` sub-agent is running: the handler cannot see that run, and the two writers collide on `seq_conflict`.
- Concurrent submits to one session are not ordered; to keep an order, wait for one to return before the next, or pass one array.
- **One held session may run several times.** Drafts that arrive after a run's last model call start a follow-up run in the same slot; a host that submits on every run end keeps the session going, and the HTTP starter's stream stays open until the last run ends. Its `result` frame is that of the last run (possibly a follow-up's `error` or `paused` though the client's own run was `done`) and its `lastSeq` can be lower than the last event on the stream when drafts were written afterwards — resume from the highest `seq` you saw. Sockets and tools built per request are reused across those runs: per-run state (an "already asked once" guard) must be reset when a run starts (each run resolves Socket contributions again).
- `onEvent` reports a session taken by `submit` with `origin: "submit"` (including recorded drafts and the stop clean-up); drafts queued into a session taken over HTTP report that session's `origin: "http"` and request. To tell where an event came from, look at `event.provenance.source`. `GET` joins any held session live, and a stop request stops it.

## In-process stop

`handler.stop({ sessionId, by })` (`agent.stop` in `@reinsjs/agent`) stops a session from your own code — for example when the agent stops a branch it started, or when stopping the main session should stop its branches too. It is handled like an HTTP stop (abort the run held in this process, or close pending calls of an idle session and record the stop), with two differences: you say who stopped it, and you get to wait for it.

| `by` | meaning | how the model is told (brain `branchReplyDraft`) |
| --- | --- | --- |
| `"user"` | the user stopped it (an HTTP stop is always this) | stopped by the user, it did not fail |
| `"host"` | you closed calls left by an interrupted run | stopped before finishing |
| `"parent"` | the session that started it stopped it | stopped at your request |
| `"cascade"` | it was stopped together with the session that started it | stopped together with this session, it did not fail, it can be resumed |

The source is recorded on `core.run_paused` as `stoppedBy` (`runStatusOf` returns it). Only the first reason counts: a slot already aborted for another reason keeps it.

```ts
const out = await handler.stop({ sessionId, by: "parent" })
if (out.status === "busy") {
  // held by another instance (other_instance) or could not be taken (unavailable): not stopped
} else {
  await out.settled // the stopped slot (or the slot closing pending calls) has finished; never rejects
}
```

- `stopping`: a run was aborted, or a short run was started to close pending calls; `settled` resolves when that slot has finished. `idle`: nothing to stop (the session had settled); `settled` is already resolved. `busy`: not stopped — another instance holds the session, or reading the log or taking the session failed (warned).
- **Don't await `settled` in the stopped session's own `onEvent`** — the slot waits for its hooks, and the hook would wait for the slot. Awaiting it in a tool of another session is fine, as long as every hook awaits only `submit()` / `stop()` themselves.
- A session that has never run but has unanswered input (a branch whose first run hasn't started) is recorded as stopped too, so a later retry of its start only records.
- Like `submit`, `stop` skips `principal` and `authorizeSession`; pass `principal` / `request` for the `onEvent` input of the closing slot (its `origin` is `"submit"`), and `waitUntil` on Workers.
- `onStop` sees every accepted stop, including one on an idle session — the place to stop the branches a session started (`brain` `branches()` recipe, `cascadeStop`). A `busy` stop didn't take: don't cascade it.
- Only runs of this process can be stopped.

## Several agents behind one endpoint

When sessions belong to different agent definitions — a main agent and the agents its branches are delegated to — a session's requests must reach the handler that runs it: a resume state is signed with that agent's configuration, and another handler answers `409 config_mismatch`. `routeBySession(handlerFor, { maxBodyBytes? })` returns one `AgentHandler` that picks by `sessionId` (the URL's for `GET`, the body's for `POST`; `undefined` for a new session or an unreadable body) and passes the request, and `ctx`, on. It reads a `POST` body under the same limit as the handler and answers `413` past it: routing runs before `principal` and `authorizeSession`, so a router that reads the body without a limit would let anyone fill your memory. Authorization still happens in the handler it picks.

```ts
const handle = routeBySession((sessionId) => (sessionId && reviewerSessions.has(sessionId) ? reviewer : main).handler)
```

## Images by reference

A user message (or a client-tool result) may carry `{ type: "image", mime, blobId }` instead of inline `data`: `put` the raw bytes into the agent's `BlobStore` under the session's id first, then send the reference. The handler checks every reference **before** it queues a message during a run or starts a run, with the same function the loop uses (`checkImageRefs` from `@reinsjs/core`):

- not this session's blob (and not already shown as an image in this session's timeline), no such blob, a `mime` that differs from the blob's, or no `BlobStore` → `400` with `Blob <id> not found in this session` — the same sentence for all of them, nothing written;
- the `BlobStore` throws while checking → `503 storage_unavailable` (try again), nothing written.

This pre-check only needs ownership and `mime`, so it calls `BlobStore.stat(id)` when your store has one (the in-memory, SQLite and Postgres stores do) and falls back to `get` otherwise. The run then reads each new image's bytes once. If your `stat` reads a separate index, write it together with the object: when the two disagree, the loop's check (which uses `get`) wins and the request ends in a `200` with an `error` frame instead of a `400`.

The handler does not serve blob bytes. To show the pictures in your UI, add your own route, run your session check first (the same one as `authorizeSession`), and decide with `blobUsableBy` — comparing `meta.sessionId` alone would hide a parent's pictures in a forked session. Pass the event registry your agent uses (`createCoreRegistry()`, plus your `ext.*` types if you write any — otherwise the timeline can't be read and the route fails). With a `BlobStore.stat`, the route checks the format and ownership before reading any bytes:

<!-- recipe: packages/server/src/serve-image.recipe.test.ts -->
```ts
/** Raster formats only: an SVG opened from your origin runs its scripts there, with the viewer's credentials. */
const SERVABLE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

/**
 * GET /images?sessionId=…&id=… — call it only after your own session check (the same one as `authorizeSession`).
 * `registry` is the event registry your agent uses: one that misses your `ext.*` types cannot read the timeline.
 */
async function serveImage(
  log: EventLog,
  blobs: BlobStore,
  registry: EventSchemaRegistry,
  sessionId: string,
  id: string,
): Promise<Response> {
  const notFound = () => new Response("not found", { status: 404 })
  const missing = (err: unknown) => err instanceof StoreError && err.code === "not_found"
  // Metadata first when the store has `stat`: a non-image or someone else's blob is refused without reading its bytes.
  // Without `stat`, every request reads the whole blob before it is checked.
  let meta: BlobMeta
  let bytes: Uint8Array | undefined
  try {
    if (blobs.stat) meta = await blobs.stat(id)
    else ({ bytes, meta } = await blobs.get(id))
  } catch (err) {
    if (missing(err)) return notFound()
    throw err
  }
  if (!SERVABLE_IMAGES.has(meta.mime)) return notFound()
  const timeline = await readTimeline(log, sessionId, { registry })
  if (!blobUsableBy(sessionId, meta, id, timeline)) return notFound()
  try {
    bytes ??= (await blobs.get(id)).bytes
  } catch (err) {
    if (missing(err)) return notFound()
    throw err
  }
  return new Response(bytes.slice(), {
    headers: {
      "content-type": meta.mime,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  })
}
```

Blob ids are never reused and bytes never change after `put`, so the response can be cached for good.

Keep the format check: `blobUsableBy` also accepts the session's own non-image blobs, such as spilled tool results, and sessions written before the image type allowlist (jpeg, png, gif, webp) may still reference an `image/svg+xml` blob. An SVG served from your origin and opened directly (a link, a new tab) runs its scripts with the viewer's credentials — for example an approver's, who could then be made to approve a pending call. Serve only raster formats from your origin, keep `nosniff` and the sandboxing `content-security-policy`, and if you must show SVGs, serve them from a separate domain that carries no credentials. With the default AG-UI encoding a client finds the ids in `metadata.reins.parts` of a user message or tool result (`@reinsjs/ui-agui`, "Images and other media").

## Read-only handler

A host that only replays history and streams runs started elsewhere does not need a model or a lowering. `createReadHandler` takes the store and the read-side options only:

```ts
import { createAgentHandler, createReadHandler, InMemoryRunRegistry } from "@reinsjs/server"

const runs = new InMemoryRunRegistry()            // share it to see runs live
const handler = createAgentHandler(agent, { runs, authorizeSession })
export const GET = createReadHandler({ log: agent.log, registry: agent.registry, runs, authorizeSession })
```

`GET` behaves exactly as on `createAgentHandler` — same replay, same `end` frame with the resume state, same live tail when the session is held in a registry it shares (across instances, replay only; see below). Every other method answers `405` with `allow: GET`. Options: `log` (required), `registry` (give the one your agent uses when the session has `ext.*` events, or the replay ends in an `error` frame), `runs`, `encode` (raw events by default — pass `aguiEncoding()` when your clients expect what `createAgent` serves), `heartbeatMs`, `principal`, `authorizeSession` (called with `method: "GET"` and empty `decisions`; the same rules as above apply).

## Multiple instances

The run registry is what turns a second `POST` on a busy session into `409`. The default `InMemoryRunRegistry` is a `Map` in this process, so **two instances behind a load balancer can both start a run on the same session**: the second one spends a model call and then fails with `seq_conflict` when it tries to append (the log stays correct — the seq check in the store is the last gate — but the call was wasted and the client sees an `error` frame instead of a clean `409`).

To make the guard span processes, share a `RunLease` through the store. `@reinsjs/store-pg` provides one (`pgStores()` includes it; the `reins_runs` table, expiry decided by the database clock, not by each instance's own), and `createAgent({ store })` installs it automatically when `store.runLease` is present. Using this package directly:

```ts
import { createAgentHandler, leasedRunRegistry } from "@reinsjs/server"

const runs = leasedRunRegistry(store.runLease, { ttlMs: 30_000 })   // one per process
createAgentHandler(agent, { runs })
```

How it behaves: `POST` (and a `submit` that takes the session) acquires the lease before the run starts (held elsewhere → `409 run_in_progress`); the run renews it every `ttlMs / 3`; if a renewal comes back negative — this process was frozen for longer than `ttlMs` and another instance took over — the run is aborted and returns `paused(host)` so it can be resumed; when the run ends the lease is released (a failed release only warns; the lease expires on its own). A crashed process therefore locks its sessions for at most `ttlMs` (default 30 s). A `submit` for a session held by another instance answers `busy` (`other_instance`); it is not forwarded across instances.

What it does not do: `GET` only joins runs in *this* process. A reconnect that lands on another instance replays from the log up to the current tail and ends (`start.live === false`); use sticky sessions if you need the live tail after a reconnect. Any `RunLease` implementation that passes `runLeaseConformance` from `@reinsjs/core/testing` works — the semantics (heartbeat, abort on loss, release) live in `leasedRunRegistry`, not in the store.

## Observability

A run is an async generator. In-process, iterating `agent.run()` *is* observing it — every event is yielded the moment it is appended, so there is nothing to hook:

```ts
for await (const event of agent.run({ input })) log.info({ seq: event.seq, type: event.type })
```

Over HTTP the consumer of that generator is the handler itself, so it exposes the same stream as a side channel. `onEvent` is called once per event appended while the session is held, in `seq` order, with the session id, the resolved `principal`, the originating `Request` and `origin` (`"http"`, or `"submit"` when an in-process `submit` took the session) — enough to attach a trace id or a user id to your own logs:

```ts
createAgentHandler(agent, {
  onEvent: (event, { sessionId, principal, request }) =>
    logger.info({ trace: request.headers.get("x-trace-id"), user: principal?.id, sessionId, seq: event.seq, type: event.type }),
})
```

It observes, it does not edit: the event is already in the log. Only *live* events are reported — replays (`lastSeq`, `GET` reconnects) are read back from the log and not observed again — and only this session's: a sub-agent started with `asTool` runs in its own session and does not pass through the handler. The hook never slows or breaks the run: the event is pushed to SSE subscribers first, async return values are chained in event order without blocking the loop, and a throw or rejection is reported once per held session through `warn`. The chain is awaited at the end of each run (or recorded batch), so a held session decides its next step only after its hooks have settled, and the `result` frame (and `ActiveRun.done`, hence a Worker's `waitUntil`) comes after the last observation. The flip side: a hook that never settles keeps the session held and `409` — and drafts submitted to it never settle — so wrap slow sinks in your own timeout.

## Documentation

`docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §12, `docs/系统全景图_模块盘点/server.md`, `README.md` at the repository root ("Security notes") — in Chinese unless noted.

MIT © 2026 NewRate Limited.
