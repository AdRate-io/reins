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

Messages that reach your host while a run is going can be handed to the model before its next call: pass `agent.run({ input, pullInput })` (see "Input that arrives mid-run" in `@reinsjs/core`). It is a per-run option — `createAgent` does not take it. Over HTTP, `handler: { midRunInput: true }` queues a message that arrives while the session's run is active into that run instead of answering `409` (see "Messages during a run" in `@reinsjs/server`). Words of your own host (a finished background job, a scheduled task) go through `agent.submit({ sessionId, drafts, wake, principal })`: same run slot, lease and `onEvent` as HTTP runs, shell fields kept as you wrote them, deduplicated by `provenance` — see "In-process delivery" in `@reinsjs/server`. `agent.stop({ sessionId, by })` stops a session from your code and records who stopped it (`"user"`, `"host"`, `"parent"` or `"cascade"`); it returns `settled` to wait on, or `busy` when it could not stop — see "In-process stop" in `@reinsjs/server`.

## Delegating work

Hand work off with `branches()` from `@reinsjs/brain`: `fork` sends a copy of the current agent with everything it knows right now, `delegate` sends an agent you defined per kind. Branches run asynchronously in their own sessions, with their own budgets and approvals; the user can keep talking to the main agent while they work and stop any of them. See "Branches" in the `@reinsjs/brain` README.

For a one-off offline script that just needs to ask an expert and wait, wrap the expert agent in a tool yourself:

<!-- recipe: packages/agent/src/subagent-tool.recipe.test.ts -->
```ts
import { type Agent, createAgent, defineTool, type Tool } from "@reinsjs/agent"

function expertTool(expert: Agent, name: string, description: string): Tool {
  return defineTool<{ task: string }>({
    name,
    description,
    inputSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
    risk: "low",
    async execute({ task }, ctx) {
      const run = expert.run({
        input: task,
        ...(ctx.principal ? { principal: ctx.principal } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}), // the expert stops with the parent
      })
      let answer = ""
      let step = await run.next()
      while (!step.done) {
        if (step.value.type === "core.model_text") answer = (step.value.payload as { text: string }).text
        step = await run.next()
      }
      // aborted: let the loop record it (a stop as stopped, a dropped connection as a call to replay)
      if (step.value.status === "paused") ctx.signal?.throwIfAborted()
      const outcome = { childSessionId: step.value.sessionId, status: step.value.status, answer }
      return {
        content: [{ type: "text", text: JSON.stringify(outcome) }],
        isError: step.value.status !== "done",
      }
    },
  })
}

const lead = createAgent({
  model, store,
  tools: [expertTool(analyst, "ask_analyst", "Ask the inventory analyst. Give a self-contained question.")],
})
```

The child session id is in the result, so you can find the expert's session later. When the parent is aborted mid-call the wrapper hands the abort back to the loop instead of writing a result: a stop is recorded as stopped (not as a failure), and a dropped connection or lost lease leaves the call pending, so resuming asks the expert again from scratch. This wrapper has three limits; use `branches()` when any of them matters:

- the parent run waits on the call until the expert finishes;
- the user cannot talk to the parent meanwhile — `pullInput` is only consulted before a model call, so the only way in is to stop the run;
- when the expert pauses (approval, budget, an abort) the pause does not reach your host: the call returns `isError` and the parent model decides what to do.

Its spend is not counted against the parent's budget; every session's `budget_usage` is in the log if you need a total. `examples/team` in the repository is a complete three-role setup on Postgres built this way.

## What you get for free

- An append-only timeline you can replay, fork and audit — the model reads what actually happened, in order.
- A loop that is one plain async generator with no private state — long, because the edge cases are handled in the open, but readable and copyable — with pause/resume as a return value.
- Brain modules that let the model tidy its own context, keep constraints, spill big results, remember, ask before dangerous actions, and stop at a budget — each optional, each measured before it became a default.
- Fail-closed defaults: unknown events are rejected, forged approval decisions cannot enter through the input, sessions are `404` to anyone not explicitly authorized.
- One run per session across processes when the store provides a `RunLease` (`pgStores()` does): `createAgent` installs `leasedRunRegistry` with its defaults (30 s lease, random owner). To tune `ttlMs` / `owner`, build it yourself and pass `handler: { runs }` — see "Multiple instances" in `@reinsjs/server`. If you call `createAgent` per request (tools assembled per session), build the registry once at process level and pass the same `handler: { runs }` every time; each call otherwise gets its own: stop requests, mid-run input and `agent.submit` (use it for in-process delivery) do not reach a run started by another call, and a second request on a busy session answers `409` saying the run is "on another instance" — or, without a `RunLease`, starts a second run on the same session.

## Documentation

The design documents are in Chinese under `docs/` at the repository root: `docs/系统全景图.md` (overview), `docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` (spec), `docs/archive/2026-10-30-决策日志DECISIONS-0.1至0.4.md` (why). Package READMEs are in English.

MIT © 2026 NewRate Limited.
