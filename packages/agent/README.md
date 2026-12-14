# @reinsjs/agent

**Hand the reins to the model.** `@reinsjs/agent` is the umbrella package: `createAgent()` plus everything from `@reinsjs/core`, `@reinsjs/server` and `@reinsjs/ui-agui` re-exported, so one install gives you an agent with a Web-standard handler and an AG-UI stream. Bring a lowering layer (`@reinsjs/lowering-fetch`, recommended, or `@reinsjs/lowering-pi`) and, optionally, the brain (`@reinsjs/brain`) and a store (`@reinsjs/store-sqlite`, `@reinsjs/store-pg`).

```bash
pnpm add @reinsjs/agent @reinsjs/lowering-fetch @reinsjs/brain
```

```ts
import { anthropic } from "@reinsjs/lowering-fetch" // or "@reinsjs/lowering-pi" — same call, see its README
import { approval, compact, perception } from "@reinsjs/brain"
import { createAgent, defineTool, memoryStore } from "@reinsjs/agent"

const deploy = defineTool<{ env: "staging" | "prod" }>({
  name: "deploy",
  description: "Ship the current build",
  inputSchema: { type: "object", properties: { env: { type: "string", enum: ["staging", "prod"] } }, required: ["env"] },
  needsApproval: true,
  execute: ({ env }) => `deployed to ${env}`,
})

export const agent = createAgent({
  model: anthropic("claude-opus-5", { apiKey: process.env.ANTHROPIC_API_KEY! }),
  tools: [deploy],
  store: memoryStore(),                 // sqliteStores(...) / pgStores(...) for anything real
  sockets: [perception(), compact(), approval()],
  systemPrompt: "Be brief and direct.",
  secret: process.env.REINS_SECRET,     // signs the pause state so it can round-trip through a client
})

export const POST = agent.handler        // (Request) => Promise<Response>, AG-UI over SSE
```

Without HTTP:

```ts
for await (const event of agent.run({ input: "Ship staging" })) console.log(event.type)
```

`run()` yields every event of this session as it is appended (a handoff's opening events are in the new session — read them from `toSessionId`) and returns `done | paused | handoff | error`. A `paused` result carries a small signed `state`; resume from any process with `agent.run({ sessionId, resume: state, decisions: [{ toolCallId, approved: true, by: "alice" }] })`.

Messages that reach your host while a run is going can be handed to the model before its next call: pass `agent.run({ input, pullInput })` (see "Input that arrives mid-run" in `@reinsjs/core`). It is a per-run option — `createAgent` does not take it, and `asTool` sub-agents never pull. Over HTTP, `handler: { midRunInput: true }` queues a message that arrives while the session's run is active into that run instead of answering `409` (see "Messages during a run" in `@reinsjs/server`). Words of your own host (a finished background job, a scheduled task) go through `agent.submit({ sessionId, drafts, wake, principal })`: same run slot, lease and `onEvent` as HTTP runs, shell fields kept as you wrote them, deduplicated by `provenance` — see "In-process delivery" in `@reinsjs/server`. `agent.stop({ sessionId, by })` stops a session from your code and records who stopped it (`"user"`, `"host"`, `"parent"` or `"cascade"`); it returns `settled` to wait on, or `busy` when it could not stop — see "In-process stop" in `@reinsjs/server`.

## Agents as tools

```ts
import { asTool } from "@reinsjs/agent"

const lead = createAgent({
  model, store,
  tools: [
    asTool(analyst, { name: "ask_analyst", description: "Ask the inventory analyst. Give a self-contained question." }),
    asTool(writer,  { name: "ask_writer",  description: "Ask the copywriter for customer-facing copy.", abort: "detached" }),
  ],
  sockets: [approval(), budget({ limits: { totalTokens: 500_000 } })],
})
```

Whether to call an expert, what to ask, and whether to trust the answer are the parent model's decisions; there is no orchestrator. `asTool` handles what a hand-rolled wrapper gets wrong: when the child pauses for approval the **parent pauses too** (`Interruption { kind: "subagent" }` carries the child's interruptions), the host answers with `decisions: [{ toolCallId, sessionId: childSessionId, approved, by }]`, and the child's tokens count against the parent's budget. With the default `abort: "linked"`, stopping the parent (`abort(new RunStop())`) stops the child too and closes its pending calls; a later call to the same expert starts a fresh task instead of resuming the stopped one. Only a child waiting for an approval or a client tool puts the call into the parent's `run_paused.awaiting`; a child that was aborted (any reason other than a stop), ran out of `budget` / `maxTurns`, or was paused by a socket leaves the parent paused with an empty `awaiting` and the child listed in `run_paused.subagents` — `submit` with `wake: "always"` resumes the parent, which replays the call and resumes the child with a fresh per-run budget of its own. Bound what one wake may spend with the child's own `budget` / `maxTurns`; the parent's budget cannot interrupt a child run in progress (see the server README, "Waking"). The task is recorded in the child session as written by the parent model — `actor: "model"`, `provenance: { source: SUBAGENT_TASK_SOURCE, ref: parentSessionId }` (since 0.10; older child sessions keep `actor: "user"`); what the child model sees is unchanged. `examples/team` in the repository is a complete three-role setup on Postgres.

**Recovery.** The task message also carries `payload.meta: { parentToolCallId }` — the parent call that delegated it; it never reaches any model. When the parent run replays that call (its result was not saved, or the parent process died while the expert was working), `asTool` looks the delegation up in the child session instead of starting over:

- the expert already finished (`run_ended`): the outcome is rebuilt from the child log and returned without running the expert again — byte-for-byte the result the first execution produced;
- the expert is still mid-task (waiting for approval, or cut off by the crash): the child run is resumed where it stopped; the task is not sent again;
- later input reached the same child session first (another call to the same expert with a fixed `childSessionId`, or your host ran it directly): the call returns `isError` with `SUBAGENT_SUPERSEDED_TEXT` — its outcome is unknown, and the expert is not resumed into someone else's conversation;
- no delegation found (child sessions written before this release, a call with an empty id, or the same call id with a different task): the previous rule applies — resume if the parent log has `core.tool_started` for the call, otherwise start a new task.

A delegation is identified by the parent session, the parent call id **and** the task text, because the TanStack AI adapter does not rewrite duplicate call ids the way the default loop does. Two calls in one parent session with the same id and the same task are still treated as one delegation: the second returns the first one's outcome. For the same reason the task must be deterministic: if a parent-side socket rewrites the `task` argument in a way that differs between runs (appending a timestamp, say), the replayed call no longer matches its delegation and the previous rule applies, as it did before this release.

The outcome is computed from the delegation's segment of the child log, from its task message to the run that ended it: `answer` is the text after the last tool call in that segment — so a delegation that paused and was resumed also includes text written before the pause — and `usage` counts the child session up to the end of that segment, not runs your host started there afterwards. Child runs do not take the run lease: if another instance takes over the parent while the original process is still running the expert, both can run the child and one fails with `seq_conflict`.

## What you get for free

- An append-only timeline you can replay, fork and audit — the model reads what actually happened, in order.
- A loop that is one plain async generator with no private state — long, because the edge cases are handled in the open, but readable and copyable — with pause/resume as a return value.
- Brain modules that let the model tidy its own context, keep constraints, spill big results, remember, ask before dangerous actions, and stop at a budget — each optional, each measured before it became a default.
- Fail-closed defaults: unknown events are rejected, forged approval decisions cannot enter through the input, sessions are `404` to anyone not explicitly authorized.
- One run per session across processes when the store provides a `RunLease` (`pgStores()` does): `createAgent` installs `leasedRunRegistry` with its defaults (30 s lease, random owner). To tune `ttlMs` / `owner`, build it yourself and pass `handler: { runs }` — see "Multiple instances" in `@reinsjs/server`. If you call `createAgent` per request (tools assembled per session), build the registry once at process level and pass the same `handler: { runs }` every time; each call otherwise gets its own: stop requests, mid-run input and `agent.submit` (use it for in-process delivery) do not reach a run started by another call, and a second request on a busy session answers `409` saying the run is "on another instance" — or, without a `RunLease`, starts a second run on the same session.

## Documentation

The design documents are in Chinese under `docs/` at the repository root: `docs/系统全景图.md` (overview), `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` (spec), `docs/archive/2026-10-30-决策日志DECISIONS-0.1至0.4.md` (why). Package READMEs are in English.

MIT © 2026 NewRate Limited.
