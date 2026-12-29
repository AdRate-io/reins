# @reinsjs/brain

Pre-packaged driving experience for [reins](../../README.md) agents: fifteen `Socket` modules that make a model good at long tasks — seeing its own context, tidying it, keeping constraints, spilling large results, handing off, remembering, asking before dangerous actions, stopping at a budget, reading the host's skills when a task calls for them, loading tools from a large table only when it needs them, holding back the rest of a batch when an earlier call failed, ending a run when the model calls its wrap-up tool, looking back at its own past sessions, handing a task to a branch of itself that works in parallel, and checking the current date and time when a task depends on it. Each module is optional, individually configurable, and only depends on the contracts in `@reinsjs/core`. None of them decides *for* the model; they let it see, give it means, set bounds, and leave a record.

```bash
pnpm add @reinsjs/brain
```

```ts
import { fileURLToPath } from "node:url"
import { approval, budget, compact, memory, perception, pins, skills, spill } from "@reinsjs/brain"
import { fsSkillSource } from "@reinsjs/brain/node"
import { createAgent } from "@reinsjs/agent"

const agent = createAgent({
  model,
  store,
  tools,
  sockets: [
    perception(),                       // "you have used 61% of your context" — as a note, not an action
    compact(),                          // a `compact` tool the model calls when it decides to tidy
    pins({ pins: ["Never touch prod without approval"] }),
    spill(),                            // big tool results go to the BlobStore; the model gets a preview + fetch_blob
    memory({ namespace: () => "/roles/analyst" }),
    // a menu of SKILL.md names in the prompt; the model reads one with skill_read.
    // fsSkillSource resolves relative paths against process.cwd(): pass an absolute path
    skills({ source: fsSkillSource(fileURLToPath(new URL("./skills", import.meta.url))) }),
    budget({ limits: { turns: 30, totalTokens: 400_000 } }),
    approval({ ask: ["deploy", "delete_*"] }),   // keep approval last: it judges the input other sockets may have rewritten
  ],
})
```

## The modules

| module | what the model gets | what it costs you |
| --- | --- | --- |
| `perception()` | A `system_note` at the end of the timeline with context usage (and, when the projection chain has the threshold fallback, where the harness starts cutting the oldest turns), compactions so far, budget headroom and spilled results, in coarse tiers so it does not change every turn (cache-friendly). Calibrated against the last real `budget_usage`. Unfolded turns and session tokens are measured too but only kept in `meta.reading` (pass your own `render` to show them). | nothing |
| `compact()` | A `compact` tool: the model summarizes a range of old turns itself; the summary carries a manifest of the folded tool results and a list of the folded conversation — every user message (the start of what the user wrote, the size of the rest, any media) and the model's reply right before it, so an approach the user accepted with "go with the second one" is still findable — and a `recall({ seq })` tool fetches any of them back verbatim (a recalled message comes back as an `untrusted` tool result, media included, its header naming who wrote it — `your reply`, `user`, or the actor and source such as `host("fork.reply")`); `media: n` brings back only the n-th image, video or audio of it. `manifest: false` lists nothing; `manifest: { maxItems, exclude }` tunes the tool-result part. When the window passes 75% and the model has not compacted since the last fold, it appends a note asking the model to compact first, and asks once more, more bluntly, at 80% (`decidedBy: "forced"`; `force: false` turns this off, `force: { at, render, directive }` tunes it — `at` takes one ratio or an ascending list). The percentages are of the model's `contextWindow`; set it lower to have compaction start earlier. The request is marked as a directive, so lowerings deliver it as a tagged user note even where mid-conversation system messages are accepted: some upstreams accept those but do not act on instructions inside them. If the model still does not compact, the threshold fallback (part of the default projection chain) folds the oldest turns down to 60% once the window passes 85%. With a custom chain that has no fallback, the rules, requests and status notes stop promising one. The rules mention usage readings only when `perception()` is installed (in any position), and then refer to the line where cutting starts — keep that line (`autoFoldAt`) if you pass your own `render`; install it too, or the model cannot see how full its window is and only learns when it is asked to compact. Compacting `maxConsecutive` (default 3) times in a row without a turn of progress pauses the run with `reason: "budget"` and `code: "reins.compact_stalled"`. **Recommended on** since 2026-09-10: measured on DeepSeek and Claude, recall stayed at 100% while tokens went down. | a `BlobStore` is not required |
| `pins()` | Host-declared constraints (static text or extracted from the conversation) plus a `pin` tool. Each note the model pins carries an id it can see (`<system_note kind="pin" id="1">`): `pin({ text, replaces: 1 })` puts a new note, with a new id, in place of that one, and `pin({ remove: 1 })` takes it away. While the `pin` call is still in view the model reads the note there, and it is not shown a second time; once a compaction folds the call, the note appears after the summary. A replaced or removed note stays in the history until the next compaction and does not survive it; `supersededIds(events)` from `@reinsjs/core` tells which ones are out of effect, `pinIdOf(event)` reads an id. Host pins have no id, so the model can neither replace nor remove them. A note pinned earlier in the same reply counts at once: a second `replaces` of the same old note is refused, and pinning the same text twice is a no-op. Pinned notes survive compaction and are re-injected when they scroll out. A host spec can also be a **resident snapshot** (`{ name, snapshot, trust? }`, sync or async, returning the text or `{ text, meta }` — `meta` is recorded on the note and never shown to the model; `trust: "untrusted"` when it carries text the model or a third party wrote): taken at the start of each segment — the session's first turn and the first turn after every compaction — and appended only when it differs from the copy in view, so an index of the model's memory stays at hand without being rewritten mid-task (see below). | nothing |
| `spill()` | Tool results above a size limit are stored whole in the `BlobStore`; the model sees head + tail + a blob id and pages through with `fetch_blob`. Without a `BlobStore` the module warns once and passes results through unchanged (no silent truncation). | a `BlobStore` |
| `handoff()` | A `handoff` tool: the model writes a summary and next steps and moves to a fresh session; the pins still in effect at the end of that turn travel along, ids included — and so do the effects of ones pinned, replaced or removed in the same reply, before or after the `handoff` call — which is why its result says "any pinned notes still in effect at the end of this turn" rather than a count. The mechanics (new session, opening note) are in the core loop. In the new session the summary note is recorded as the model's (`actor: "model"`), and so is a `triggerMessage` the model wrote itself; a message that repeats one of the session's user messages word for word keeps that message's author (the user's stays the user's), with `provenance.ref` pointing at the original. **Off by default** — turn it on when tasks routinely outlive one context window. | host must rebind the UI to the new session (`onHandoff`) |
| `memory()` | A `memory` tool shaped like Anthropic's `memory_20250818` (view / create / str_replace / insert / delete / rename under `/memories`). Every operation leaves a `memory_op` event. The rules describe the model's situation rather than give it orders, in two halves: how memory works and how a later session finds things in it, then what is worth keeping. The second half says that code, documents and the places the user and the project agreed on are there for later sessions too, so progress kept in a project document is not copied into memory; and that a one-off request may or may not be a habit — if the model records it as one, it keeps the user's words and tells them, so they can correct it. `guidance` swaps only the second half: pass your own text if your product records differently (only preferences belong in memory, say), or `false` to leave it out; the first half keeps following this package, and one line about secrets always stays. `MEMORY_GUIDANCE` is the default text, `memoryRules({ index, guidance })` the assembled rules. `rules` replaces everything, so your copy of the first half goes stale; it cannot be combined with `guidance`, and neither can `readOnly`, whose rules have no second half. Isolation is by `namespace`, invisible to the model: keys are stored as `<namespace>/memories/…`, and the namespace must be `""` or a canonical path (`/users/alice`: leading `/`, no trailing `/`, no empty, `.`, `..` or `memories` segments) so that no two namespaces nest — anything else makes the memory call fail (fail-closed), with one warning per `memory()` instance for the first invalid value (on the index path, `index.onError` gets it instead when set). If your store routes memory into layers (`/memories/personal`, `/memories/project`, …), declare them as `directories` so an empty layer views as an empty directory instead of "does not exist", and shows up when the model views `/memories`. With `index: true` the model also gets an index of its memory at the start of the session and after every compaction — every file by its first line, whatever its length — so it no longer has to `view` before every task, and the rules explain that the first line is what a later session goes by, so it is best when useful unopened: the thing itself, or what specifically is inside. The index is untrusted content by default (the model wrote it, possibly from what it read); pass `index: { trust: "system" }` if your memories only hold what the user asked for. First lines longer than 300 characters are cut; set `index: { firstLineMaxChars }` to change that, or `Infinity` to keep them whole (the index is filled in path order and stops at the first file that doesn't fit, so one huge single-line file then pushes out every file after it). If the memory can't be read, the index says so and the model views `/memories` itself; empty layers you declared in `directories` are listed too. Failures to build the index are warned once per `memory()` instance; pass `index: { onError(error, scope) }` to get each one instead, with the `{ sessionId, principal }` it happened for (at most once per attempt to build the index; that is normally once per segment, but a run that is cut off before the model says anything in the segment tries again in the next run, and each failed attempt is reported). `namespace` receives `{ sessionId, principal }` on both the tool and the index path — if several principals share a session, derive it from the session's owner (build `memory()` per request with the owner closed over, or encode the owner in the session id). The user may also edit a memory file by hand between two steps. So before a command that could overwrite, misplace or remove what others wrote — `create` over an existing file, `insert` below line 0, `delete` — the tool checks the session log for the version the model last saw (viewed, written by itself, or a one-line file the index already shows whole; after a compaction only what it has seen since). If the file has changed since, or the model never saw it, nothing happens and the error carries the current content, so the model can redo the change right away; deleting a directory lists its files instead, and a second `delete` goes through. This works across restarts, since it is read from the log, and there is no switch for it. A memory index you build with your own `pins()` snapshot does not count as seen. Two sessions may edit the same file at once (one user in two tabs, a shared namespace): every write, delete and single-file rename goes through the store's `writeIf` and only takes effect if the file is still what the command read, and otherwise fails with `Error: The file … was changed or removed by another session after it was read; nothing was written. View it again and redo the edit.` (a rename says it renamed nothing, and removes the copy it had just written) — nothing is retried automatically, since line numbers may have moved. Deleting a directory removes its files one by one, leaves any that changed in the meantime and says which; renaming a directory is still several separate writes and can interleave with another session's edit. A store without `writeIf` — including a wrapper of your own that forwards only `list` / `read` / `write` / `delete` — falls back to plain overwrites, where the later write silently wins, and `memory()` warns once. `readOnly: true` makes the whole memory read-only — for a reviewer-like agent that should know what the project recorded but not change it: the tool offers only `view` (its own description and schema), any other command is refused without touching the store, the rules say it is read-only, and the missing-`writeIf` warning is not raised. (A shared read-only layer plus a private writable one is not offered.) **Off by default.** | a `MemoryStore` (with `writeIf` for conflict detection; the in-memory, SQLite and Postgres stores have it) |
| `approval()` | A deny → ask → allow policy pipeline in `beforeTool`. `deny` leaves an `approval_decision` and blocks; `ask` pauses the run for a human; `allow` leaves no event. Default policy `byRisk`: tools without a declared `risk` are treated as medium and **ask** — mark read-only tools `risk: "low"`. Policy evaluation errors deny (fail-closed). `ttlMs` gives approvals a lifetime: one that arrives later than that (measured between the `approval_request` and the host's `approval_decision` on the timeline) is not honoured — the call is denied with `by: "approval.expired"` and a message telling the model it may re-issue the call for a fresh approval. | nothing |
| `budget()` | Four per-run limits — `totalTokens`, `turns`, `toolCalls`, `wallMs` — checked in `onTurnEnd`. Hitting one while the model wants to continue — or at the end of a batch finished on resume (calls run after an approval, or the last client result filled in; default loop only, since the TanStack AI adapter does not call `onTurnEnd` for a batch finished on resume) — pauses the run with `reason: "budget"` and code `"reins.budget"` (`BUDGET_PAUSE_CODE`; pass `code: (hits) => string` to compute your own, and `note: (hits) => string` to customize the pause note — pause codes are lowercase, so lowercase a dimension name before using it). Resuming starts a fresh run budget. Context size is not a budget: to cap how large a request gets, set the model's `contextWindow` lower — compaction requests, auto-folding and `perception()` all follow it. | nothing |
| `skills()` | [Agent Skills](https://agentskills.io) with progressive disclosure: the system prompt carries only a menu (each `SKILL.md`'s `name` + `description`); the model reads a skill, or one of its supporting files, with `skill_read({ name, path?, range? })`, and the text lands in the timeline as a `tool_result` — so compaction, `recall` and spill apply to it unchanged. Skills are host-authored, so `skill_read` results are trusted like the system prompt (no untrusted frame). Skills that fail the spec (bad `name`, missing `description`) are skipped with one warning; no `source`, no valid skill, or a tool already named `skill_read` (from the host or a socket registered before `skills()`, such as an MCP server; see [Tool name clashes](#tool-name-clashes)) means nothing is registered (one warning). **Opt-in**: give it a `source`. | a `SkillSource` — the read-only half of any `MemoryStore` (see below), `fsSkillSource(dir)` from `@reinsjs/brain/node` for a folder of `<name>/SKILL.md`, or `inlineSkills({ "code-review": "---\nname: code-review\ndescription: How we review PRs.\n---\n\n1. …" })` for bundled strings (Workers) — the object key must equal the frontmatter `name` |
| `lazyTools()` | Tool discovery for large tool tables — the consumer of `Tool.lazy`. Tools marked `lazy: true` appear in the system prompt only as a menu (`name: one-line summary`, first line of the description by default); the model loads the ones a task needs with `tool_find({ names })`, which returns each tool's full description and input schema, and from the next turn on those tools are in the request's tool list. Which tools are loaded is rebuilt from the timeline (the `tool_find` calls and their non-error results), so pause / resume, later runs on the same session and process restarts agree. Calling a listed-but-unloaded tool is blocked with a pointer to `tool_find`. The menu is built from the tools bound *before* this socket — the host's and those of sockets registered earlier, e.g. `mcpTools({ override: (t, info) => info.annotations?.readOnlyHint ? { ...t, lazy: true } : false })` — so register `lazyTools()` after every socket whose tools it should hide, and before `approval()` (which stays last): sockets are asked in order and the first to block or defer decides, so behind `approval()` an unloaded tool would go to a human, or be reported unknown, instead of being pointed at `tool_find`. `lazy` tools from later sockets are never hidden, one warning names them. No `lazy` tool bound before it, or a tool already named `tool_find`: nothing registered, one warning. **Opt-in**: install it. | `summarize(tool)` to replace the default summary, `summaryChars` (160), `maxPerCall` (20), `rules`, `warn`; `groups` / `groupOf` / `collapsed` to fold groups of tools into one menu line each (see [Folding tool groups](#folding-tool-groups)) |
| `branches({ dispatch })` | A `fork({ task })` tool that starts a **branch**: a copy of this session up to the current turn (core `forkPointOf`), with the task written into it as the next message, working in parallel while the main session goes on or ends its turn. With `kinds`, a `delegate({ task, to })` tool hands a task to a **fresh agent of one of your kinds** instead — it sees only the task, not this conversation; you describe each kind in one line (what it carries, what it can't see) and run it with its own agent definition. Add `models` and the model can also pick which model runs a delegated task. Either way the branch's final reply comes back later as a new message in the main session, `branch_send({ branch, message })` adds instructions to a branch this session started, and with `stop` a `branch_stop({ branch, note? })` tool lets the model stop one it no longer needs (the result says where it stopped). Where and when a branch runs, how it queues with other deliveries, whose budget it spends and whether stopping the main session stops it are yours: `dispatch` is asked to start a branch run (`kind: "start"`) or deliver a message (`kind: "message"`), and you deliver the reply with `branchReplyOf` + `branchReplyDraft` (see [Branches that work in parallel](#branches-that-work-in-parallel)). Branches cannot fork, delegate, message or stop other branches. runLoop path only (the TanStack AI adapter is refused at run time). Renamed from `forks()` in 0.16 (see the migration table there). **Opt-in.** | a `dispatch` that runs branch sessions (and a `stop` for `branch_stop`); every branch shares the main session's `EventLog`, `BlobStore`, event registry and slot registry — fork branches also its agent definition |
| `haltOnFailure()` | Models put several calls in one reply to save round trips, and the order is often a dependency: update the item, *then* tell the team it is ready. The model cannot make the second call conditional on the first — it does not see results inside one reply. With this module, once a call in the batch has failed (or is still waiting for approval or a client result), the calls after it are not run: each gets an error result naming the earlier call and asking the model to handle it first. Tool call ids stay one-to-one, nothing is executed, nothing counts toward the `toolCalls` budget. `counts(result)` picks which failures matter, `applies(call, tool)` which later calls to hold back (e.g. let `risk: "low"` reads run). Register it **first**. **Opt-in.** | nothing |
| `sessions({ source })` | Lets a long-lived agent look back at its own past sessions: `session_list` lists them (your `source.list` decides which and in what order), `session_read` pages through one as a transcript (core `transcriptOf` rendered by `renderTranscript`; tool calls show the `seq` of their results), `session_recall` returns one user message, reply, tool result or handoff summary verbatim by its `seq` (a spilled result is read from the `BlobStore`; media is replaced by a placeholder; a recalled message names its author the way `session_read` does). `source.canRead` must return literally `true` for any session other than the current one; anything else — including a throw — reads as "no such session". All three results are `untrusted`: what the model reads is a record of past work, not instructions. `pageChars` (8000) bounds every page and recalled chunk, `listLimit` (20) the list. **Opt-in.** | a `SessionSource` (`list` and `canRead`, see below); the sessions must live in the same `EventLog` |
| `clock()` | A `current_time` tool the model calls when a task depends on today's date: it returns the current UTC time and, for each IANA time zone the model passes (`timeZones`, up to 10), the local date, weekday, time and UTC offset there. The model picks the time zone — typically one it learned from your tools, such as an ad account's — since "yesterday" depends on it. Unknown zones get a line saying so, never an error. Nothing is injected into the prompt. **Opt-in.** | `defaultTimeZone` to add one zone when the model passes none, `now` to share a clock with the loop (tests, replay) |
| `stopAfter({ tools })` | Ends the run (`done`) at the end of a turn in which the model successfully called one of `tools` — a wrap-up tool such as `end_run({ note })` placed in the same reply as the last actions, which saves the extra request for a closing message. It does not stop if anything in that batch failed or is still pending (the model sees the failure next turn), and a call left over from a paused run does not end a resumed run that brought new user input. Register it **after `handoff()` and before `compact()` / `budget()`**: the first socket with an opinion decides the turn. **Opt-in.** | nothing |

### Tool name clashes

`compact()` (`compact`, `recall`), `spill()` (`fetch_blob`), `pins()` (`pin`), `handoff()`, `memory()`, `skills()` (`skill_read`), `lazyTools()` (`tool_find`), `sessions()` (`session_list`, `session_read`, `session_recall`), `branches()` (`fork`, `branch_send`, plus `delegate` with `kinds` and `branch_stop` with `stop`) and `clock()` (`current_time`) bring their own tools, and their rules and hooks refer to them by name (`clock()` has neither, but follows the same rule). When a tool of the same name is already bound before the module — a host tool, or a tool from a socket registered earlier, such as an MCP server — the loop keeps the first one, so the module's rules would send the model to someone else's tool (a spilled result fetched from an MCP server, a successful MCP `handoff` call ending the session). Instead the module registers nothing for that run, its hooks stay idle, and it warns once (each of these modules takes a `warn` option): `spill()` then stops spilling, as without a `BlobStore`; `pins()` keeps the host's pins and drops only the `pin` tool, as with `tool: false`. Passing the module's own tool object in the host's `tools` is not a clash, and neither is a `beforeModel` patch that copies the tool table (`ctx.tools.map((t) => ({ ...t }))`): a copy that keeps the same `execute` function still counts as the module's tool. A same-name tool with a different or wrapped `execute` does not, and the module's hooks stay idle for it. To keep both tools, rename the other one — `mcpTools({ prefix })` does that for an MCP server — or register the MCP socket after these modules (its clashing tool is then the one dropped, and `@reinsjs/tools-mcp` warns).

### Act, then announce

`haltOnFailure` and `stopAfter` read `ctx.batch` — the calls of the current batch, the results logged so far, the calls left waiting, and whether this is a resumed batch — and work together:

<!-- recipe: packages/brain/src/act-then-announce.recipe.test.ts -->
```ts
const sockets = [
  haltOnFailure({ applies: (_call, tool) => tool?.risk !== "low" }), // first: a held-back call never reaches the others
  handoff(),
  stopAfter({ tools: ["end_run"] }), // after handoff, before compact / budget
  compact(),
  budget({ limits: { turns: 30 } }),
  approval({ ask: ["deploy"], allow: ["board_update", "chat_send", "end_run"] }), // last, as always
]
```

If `board_update` fails in `[board_update, chat_send, end_run]`, `chat_send` and `end_run` are held back, so the run does not stop and the model sees the failure on the next turn. With TanStack AI (`@reinsjs/adapter-tanstack-ai`) the engine checks a whole batch before running any of it, so `haltOnFailure` only sees failures from earlier runs of a resumed batch; and a resumed batch gets no `onTurnEnd` there, so a wrap-up tool left waiting behind an approval or a client result costs one more model request.

### Skills from a database

Any `MemoryStore` (in-memory, `@reinsjs/store-sqlite`, `@reinsjs/store-pg`) is also a `SkillSource`: write `/skills/<name>/SKILL.md` (frontmatter with `name` equal to `<name>` and a `description`) and, optionally, `/skills/<name>/<file>` for supporting files, then pass the same store as `source`. The model's `memory` tool only reaches `/memories` (stored as `<namespace>/memories/…`), so one table holds writable private notes and read-only shared skills at once; `memory({ namespace })` prefixes apply to memories only, skills are shared by every principal. A skill the model could write itself must never be trusted like the system prompt, so a `memories` path segment is reserved: `skills()` refuses a `root` containing one, and a skill folder or supporting file whose key contains one is skipped from the menu and reads as nonexistent — whatever your `namespace` returns.

### Folding tool groups

A large tool table often splits into lines of business that rarely meet — say, manual ad campaigns and GMV Max — and most users only work with one. Give `lazyTools()` the groups, say which group each menu tool belongs to, and decide per run which groups to fold. A folded group takes one menu line (`- gmv_max (352 tools): summary`); the model lists its tools with `tool_find({ groups: ["gmv_max"] })` (names and summaries only) and then loads the ones it needs with `tool_find({ names })`. Folding is only about what the menu shows: the bound tools, `tools_bound`, how loaded tools are tracked and hidden, and the block for unloaded calls are the same as without groups, and a tool in a folded group can be loaded by name without listing the group first. Which groups were listed is rebuilt from the timeline (`expandedLazyGroups`); listing never changes the system prompt or the next run's folding — that is up to you:

<!-- recipe: packages/brain/src/lazy-tools/lazy-groups.recipe.test.ts -->
```ts
import { expandedLazyGroups, lazyTools } from "@reinsjs/brain"
import type { Event, EventLog, Tool } from "@reinsjs/core"

const LINES = {
  ads: "Manual and Smart+ campaigns: create, edit, pause, report.",
  gmv_max: "GMV Max campaigns for e-commerce: stores, products, ROI targets.",
}

/** Which business line a tool belongs to, by name prefix; anything else stays on the menu line by line */
const lineOf = (tool: Tool) =>
  tool.name.startsWith("gmv_max_") ? "gmv_max" : tool.name.startsWith("ads_") ? "ads" : undefined

/** principal id → lines the user has opened (keep this in your own database) */
const usedLines = new Map<string, Set<string>>()

const lazyByLine = lazyTools({
  groups: LINES,
  groupOf: lineOf,
  // Fold the lines this user has not worked with yet
  collapsed: (setup) => {
    const used = usedLines.get(setup.principal?.id ?? "") ?? new Set()
    return Object.keys(LINES).filter((line) => !used.has(line))
  },
})

/** After a run: remember the lines the model opened, so the next run lists them in full */
async function rememberLines(log: EventLog, sessionId: string, principalId: string) {
  const events: Event[] = []
  for await (const e of log.read(sessionId)) events.push(e)
  const used = usedLines.get(principalId) ?? new Set()
  for (const line of expandedLazyGroups(events, new Set(Object.keys(LINES)))) used.add(line)
  usedLines.set(principalId, used)
}
```

`SocketSetup` has no session id, so per-user folding goes by `setup.principal`. `collapsed` may be async and may be called twice for one request (the server's resume pre-check and the loop each resolve the sockets); it must give the same answer both times — read your state there, don't change it — or the pre-check and the loop can disagree about whether a paused run may resume. `expandedLazyGroups` counts a group when the model asked to list it in a `tool_find` call that succeeded, which is the signal you want ("this user started on that line"). Notes:

- Group names match `LAZY_GROUP_RE` (lowercase letters, digits, `_`, `-`, up to 64 characters); a tool belongs to at most one group — leave tools both lines need ungrouped. `groupOf` is only called for menu tools; `undefined` or `null` means ungrouped.
- `groupOf` returning an undeclared name lists that tool line by line, and `collapsed` returning one is ignored — each warns once, so a new kind of tool on an MCP server never stops sessions from starting. `collapsed` returning something other than an array of strings makes the run fail before anything is logged.
- With no folded group in a run (no `groups`, `collapsed` empty, or the folded groups have no tools this run) the system prompt and `tool_find`'s description, schema and messages are exactly what they are without groups, so the prompt cache and `configHash` do not change. Changing the folded set changes the system prompt once; a paused run still resumes, unless `tool_find` itself is one of the pending calls and the run switches between having folded groups and not (its schema differs, so the resume is refused as configuration drift).
- A listing stays in the conversation, as every tool result does, until `compact()` folds it away; the menu line is still there and the model can list the group again or `recall` the listing. The saving is in sessions that never touch the folded line.
- On Anthropic's native path (`capabilities.deferredTools`), a `tool_find` that both loads tools and lists a group puts the listing right after the tool results in the same user message instead of inside the result (recorded as lossy); the expected use, list first and load next, is unaffected.

### Looking back at past sessions

Which sessions count as the agent's own is your business model, so `sessions()` asks you. Decide from the session that is asking — the `sessionId` passed to both callbacks — not from `principal`: the same session may be resumed under another principal (an approver, another member of a shared session), and a check on `principal` would let the agent read the approver's sessions.

<!-- recipe: packages/brain/src/sessions/sessions.recipe.test.ts -->
```ts
import { type SessionPage, type SessionSource, sessions } from "@reinsjs/brain"

interface SessionDb {
  /** Who the session belongs to (the teammate), or undefined if unknown */
  ownerOf(sessionId: string): Promise<string | undefined>
  /** One page of that owner's sessions; `after` is where the previous page stopped */
  sessionsOf(owner: string, after: string | undefined, limit: number): Promise<SessionPage>
}

/**
 * Decide from the session that is asking, not from `principal`: an approver may resume
 * someone else's session under their own principal. The cursor comes back through the model,
 * so it only says where to continue; ownership is checked again on every page.
 */
function teammateSessions(db: SessionDb): SessionSource {
  return {
    async list({ sessionId, cursor, limit }) {
      const owner = await db.ownerOf(sessionId)
      return owner ? db.sessionsOf(owner, cursor, limit) : { sessions: [] }
    },
    async canRead({ sessionId, target }) {
      const owner = await db.ownerOf(sessionId)
      return owner !== undefined && owner === (await db.ownerOf(target))
    },
  }
}

const lookBack = sessions({ source: teammateSessions(db) })
```

List entries may carry `title`, `summary` (what the agent wrote when the session ended), `startedAt`, `lastActiveAt` and a `status` you format (e.g. from `runStatusOf`). Things to know:

- The current session is always readable and never sent to `canRead`. Other sessions can only be read when their id passes `isAddressableSessionId` (printable ASCII, at most 256 characters); the list marks the others `"readable": false`.
- Another agent's session (a branch, or an expert your own tool ran) must be in the same `EventLog` to be readable.
- Register `sessions()` after `compact()`: its rules then also point the model to `recall` for what was folded out of the current session.
- Every page reads the whole session again. Fine for sessions of normal length; very long sessions paged end to end cost quadratic reads. `session_recall` reads only the record it returns, except for tool calls and results, which it pairs by reading the session.
- To show past work to a model yourself (a "while you were away" note on resume), render it with `renderTranscript(transcriptOf(rows), { sessionId, pageChars })` instead of formatting it by hand: it quotes every free-text field, so recorded text cannot pose as a transcript line.

### Searching past sessions

Give the source a `search` and the agent gets a fourth tool, `session_search({ query, cursor? })`: when the user asks for something by a literal value — a plan ID, an account name, a passphrase — the model finds which session said it instead of paging through every one. You only decide **which sessions** to search (the same ownership as `list`, decided from the asking session); reins decides what text counts and how it matches, finds the hits, reads the text itself and checks `canRead` again before showing any of it. The reference implementations take the session ids and return hit positions: `searchSessionEvents(log, …)` from `@reinsjs/core` for any `EventLog`, `pgSearchSessionEvents` from `@reinsjs/store-pg` and `sqliteSearchSessionEvents` from `@reinsjs/store-sqlite` for those stores — same options, same result.

<!-- recipe: packages/brain/src/sessions/search.recipe.test.ts -->
```ts
import type { SessionSource } from "@reinsjs/brain"
import { type EventLog, searchSessionEvents } from "@reinsjs/core"

interface OwnerDb {
  /** Who the session belongs to (the teammate), or undefined if unknown */
  ownerOf(sessionId: string): Promise<string | undefined>
  /** Every session id of that owner (at most 5,000 per search; split larger sets yourself) */
  sessionIdsOf(owner: string): Promise<string[]>
}

/**
 * Add keyword search to a SessionSource. You decide which sessions to search (the same
 * ownership as `list`, decided from the asking session); reins finds the hits, reads the
 * text itself and checks `canRead` again before showing anything.
 */
function withSearch(base: SessionSource, db: OwnerDb, log: EventLog): SessionSource {
  return {
    ...base,
    async search({ sessionId, query, cursor, limit, signal }) {
      const owner = await db.ownerOf(sessionId)
      if (owner === undefined) return { hits: [] }
      const page = await searchSessionEvents(log, {
        sessionIds: await db.sessionIdsOf(owner),
        query,
        maxHits: limit,
        ...(cursor !== undefined ? { after: cursor } : {}),
        ...(signal !== undefined ? { signal } : {}),
      })
      return {
        hits: page.hits,
        ...(page.next !== undefined ? { cursor: page.next } : {}),
        incomplete: !page.exhausted,
      }
    },
  }
}

const lookBack = sessions({ source: withSearch(teammateSessions(db), db, log) })
```

What the search covers and how it reports:

- **What is searched**: user messages, assistant replies and handoff summaries (`SEARCH_EVENT_TYPES`). Tool calls, tool results and the handoff note at the start of a new session are not; the tool says so, and an empty result never claims a value was "never mentioned".
- **How it matches**: a substring match that ignores ASCII letter case only (`P-42` finds `p-42`; `école` does not find `ÉCOLE`). Queries are trimmed, 1–200 characters, no control characters.
- **Order and paging**: newest first; each call confirms up to `limit` hits or scans 2,000 candidate records, whichever comes first, and returns a cursor (an opaque position, not an authorization) when it stopped early. The tool shows at most `searchHitsShown` hits per page (default 30, max 50) — hits you return beyond that are dropped and not shown on the next page.
- **Hits are positions only**: return `{ sessionId, seq }`, optionally with `sessions` entries (same fields as `list`) for the group headers. reins reads each record itself; a position that no longer contains the text is listed by seq without text. A custom search (semantic, your own index) can return any positions it likes under the same shape.
- **Search only sessions `canRead` allows.** The second `canRead` check protects the text, not everything else: the reference cursor holds the id and time of the last record scanned, and the "N more hits not shown" count is taken before the check, so a wider search scope lets the model see that other sessions exist.
- **Do not run `searchSessionEvents` over a database-backed `EventLog`**: it reads every listed session in full on every call. Use the store's own function.
- Enabling `search` adds the tool and one sentence to the rules, which changes the configuration hash for new runs. Without `search`, nothing changes: no tool, no rules text, and a `session_search` tool of your own does not collide.
- Hits in the current session include the conversation asking for them; the tool says so. A forked session shares its parent's early records, so the same message can appear once in each.

### Branches that work in parallel

The model hands work off in two ways. **`fork`** sends *a copy of itself* — the context matters and is large, or several things need its own judgement at once. **`delegate`** sends *someone without this context*: the task is unrelated and the conversation is long, it needs an independent judgement (a review shouldn't be judged by its author), or it doesn't need this persona or this model (looking up public information). You define the kinds; the model picks one per task and writes the brief itself. Describe what each kind carries, not rules: in a live test (DeepSeek and Sonnet 5.5, 20/20) a roster that only said what a reviewer knows was enough for the model to send review work to the reviewer with the full plan attached and without its own verdict.

```ts
branches({
  dispatch,
  stop,
  kinds: {
    fresh: "a new session of you: same persona, project knowledge and memory, but none of this conversation.",
    reviewer: "knows the project's docs, rules and accepted decisions (read-only memory); none of this conversation.",
    researcher: "a general researcher on a smaller model with web search; knows nothing about this project or this conversation.",
  },
})
```

`fork({ task })` copies the session up to just before the current turn's output, so the branch has everything the model saw when it decided to fork — not the `fork` call itself, nor the other calls of that turn. `delegate({ task, to })` copies nothing: the branch session starts with the task. With `models` it takes an optional `model` too ([below](#letting-the-model-pick-the-model)). Either way the task is written into the branch as a `user_message` with `actor: "model"`, `trust: "model"` and `provenance.source: "fork.task"` (`BRANCH_TASK_SOURCE`; a delegated task also carries `payload.meta.delegateKind`, and `delegateModel` when a model was picked), in two text parts: the library's opening (`trust: "system"`, so lowerings show it as a `<system_note>`) and the task the model wrote (shown in a `relayed` frame). A `branch_send` message has the same two-part shape (`fork.message`). Sessions written before this shape have the opening in brackets and the task in one part; they are still recognised. `branchTaskOf(rows)` tells a branch from any other session (with `agentKind` for a delegated one, and `model` when one was picked). A fork branch runs with the same agent definition as the main session (same tools and system prompt, so the provider's prompt cache is reused and no tool-change note appears); a delegated branch runs with the definition of its kind — its system prompt and tools are yours, and nothing of the main session is copied into it. Every branch must use the same `EventLog`, `BlobStore` and event registry as the main session (the task is written into the branch by the main session's tool; spilled results and image references are authorized by "this session referenced it"; a registry that misses an `ext.*` type refuses to read copied history), and every agent must share one slot registry (below).

`dispatch` and `stop` must be idempotent per `deliveryId`: the tools are replayable, so a process that dies after the call and before the tool result is logged calls again with the same id on resume. Returning from `dispatch` means you accepted it (queueing is enough); throwing tells the model the branch could not be started. To make a fork synchronous, await the branch inside `dispatch` (and honour `signal`).

With `createAgent` / the server handler, start branches, add messages and deliver replies through `agent.submit`, and stop them through `agent.stop` — both take the same slot and lease as HTTP runs and go through `onEvent`; `submit` dedupes by `provenance` (`source` + `ref`), so delivering twice writes once. Don't call `agent.run` for a branch yourself: it does not hold the handler's slot, so a user POST at that moment collides on `seq_conflict`. The wiring:

<!-- recipe: packages/brain/src/branches/branches.recipe.test.ts#branch-host -->
```ts
import { createAgent } from "@reinsjs/agent"
import {
  approvalCommentDraft,
  type BranchesOptions,
  branchApprovalCommentsOf,
  branches,
  branchMessagesOf,
  branchReplyDraft,
  branchReplyOf,
  memory,
} from "@reinsjs/brain"
import type { EventLog, Principal } from "@reinsjs/core"
import type { AgentHandler, AgentHandlerWithSubmit, HandlerOptions, SubmitInput } from "@reinsjs/server"
import { InMemoryRunRegistry, leasedRunRegistry, routeBySession } from "@reinsjs/server"

/** 一类 agent：`createAgent` 的结果即可（宿主各类共用同一个 store 与名额登记表） */
type KindAgent = Pick<AgentHandlerWithSubmit, "submit" | "stop"> & { handler: AgentHandler }
/** 按（类, 模型）取 agent：类 undefined（主会话与 fork 分支）是主 agent，其余是 kinds 里的那一类；模型 undefined 用那一类自己的 */
type AgentFor = (kind: string | undefined, model?: string) => KindAgent
type RetryLater = (again: () => Promise<void>) => void
interface BranchRecord {
  id: string
  parent: string
  owner?: Principal
  /** delegate 的类；fork 分支没有 */
  agentKind?: string
  /** delegate 单次指定的模型别名；没指定的没有 */
  model?: string
}

/** 交一次；busy 或没写进去就交给 retryLater 稍后（退避）原样再交。只 await submit() 本身，dispatch 与 onEvent 里都能调 */
async function submitOrRetry(agent: KindAgent, input: SubmitInput, retryLater: RetryLater): Promise<void> {
  const again = () => submitOrRetry(agent, input, retryLater)
  const outcome = await agent.submit(input)
  if (outcome.status === "busy") retryLater(again)
  else if (outcome.status !== "recorded") void outcome.written.then((ok) => ok || retryLater(again))
}

/** branches({ dispatch }) 的实现：登记分支（连同类与模型）；分支以主会话的主人执行；起步只叫醒（缺省 auto），追加消息用 always */
function branchDispatch(
  agentFor: AgentFor,
  register: (branch: BranchRecord) => void | Promise<void>,
  ownerOf: (sessionId: string) => Principal | undefined,
  retryLater: RetryLater,
): BranchesOptions["dispatch"] {
  return async (d) => {
    const owner = ownerOf(d.parentSessionId)
    const as = owner ? { principal: owner } : {}
    // 先取 agent 再登记：取不到（抛错）时模型会被告知没开成，不能留下一条开机恢复时又被拉起的登记
    const agent = agentFor(d.agentKind, d.model)
    if (d.kind === "start")
      await register({
        id: d.branchSessionId,
        parent: d.parentSessionId,
        ...(owner ? { owner } : {}),
        ...(d.agentKind ? { agentKind: d.agentKind } : {}),
        ...(d.model ? { model: d.model } : {}),
      })
    await submitOrRetry(
      agent,
      {
        sessionId: d.branchSessionId,
        drafts: d.kind === "start" ? [] : [d.draft],
        ...(d.kind === "message" ? { wake: "always" as const } : {}),
        ...as,
      },
      retryLater,
    )
  }
}

/** branches({ stop }) 的实现：以 parent 来源停分支；等不到停稳时 afterLate 把回复只落盘地补投回主会话 */
function branchStop(
  agentFor: AgentFor,
  log: EventLog,
  branchOf: (sessionId: string) => BranchRecord | undefined,
  retryLater: RetryLater,
): NonNullable<BranchesOptions["stop"]> {
  return async (s) => {
    const out = await agentFor(s.agentKind, s.model).stop({ sessionId: s.branchSessionId, by: "parent" })
    if (out.status === "busy") return out
    const branch = branchOf(s.branchSessionId)
    const afterLate = async () => {
      if (branch) await deliverBranchReply(agentFor, log, branch, retryLater, { parentStop: true })
    }
    return { status: out.status, settled: out.settled, afterLate }
  }
}

async function readRaw(log: EventLog, sessionId: string): Promise<unknown[]> {
  const raw: unknown[] = []
  for await (const event of log.read(sessionId)) raw.push(event)
  return raw
}

/**
 * 分支收尾时投回主会话：还没结束、在等外部答复的不投；主会话自己停的不投（结果已回在 branch_stop 里），afterLate 的补投除外。
 * 主会话自停与连带停的只落盘（wake: "never"）：用户停了主会话，不能被分支的回复再叫醒
 */
async function deliverBranchReply(
  agentFor: AgentFor,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
  opts: { parentStop?: boolean } = {},
): Promise<void> {
  const reply = branchReplyOf(await readRaw(log, branch.id))
  if (reply.status === "unknown" || (reply.status === "paused" && (reply.awaiting?.length ?? 0) > 0)) return
  const stoppedBy = reply.status === "paused" ? reply.stoppedBy : undefined
  if (stoppedBy === "parent" && !opts.parentStop) return
  const as = branch.owner ? { principal: branch.owner } : {}
  const quiet = stoppedBy === "parent" || stoppedBy === "cascade" ? { wake: "never" as const } : {}
  await submitOrRetry(
    agentFor(undefined),
    { sessionId: branch.parent, drafts: [branchReplyDraft(branch.id, reply)], ...quiet, ...as },
    retryLater,
  )
}

/** 分支里人交的带意见的审批结论，只落盘地同步给主会话（给了 seq 只交那一条；isPerson 滤掉计时拒绝等非人的结论） */
async function deliverApprovalComments(
  agentFor: AgentFor,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
  isPerson: (by: string) => boolean,
  seq?: number,
): Promise<void> {
  const comments = branchApprovalCommentsOf(await readRaw(log, branch.id)).filter(
    (c) => (seq === undefined || c.seq === seq) && isPerson(c.by),
  )
  if (comments.length === 0) return
  const as = branch.owner ? { principal: branch.owner } : {}
  await submitOrRetry(
    agentFor(undefined),
    {
      sessionId: branch.parent,
      drafts: comments.map((c) => approvalCommentDraft(branch.id, c)),
      wake: "never",
      ...as,
    },
    retryLater,
  )
}

/** 每一类 agent 的 handler.onEvent：分支的 run 收尾时投回回复，人交了带意见的审批结论时同步意见 */
function branchReplyHook(
  agentFor: AgentFor,
  log: EventLog,
  branchOf: (sessionId: string) => BranchRecord | undefined,
  retryLater: RetryLater,
  isPersonDecision: (by: string) => boolean = () => true,
): NonNullable<HandlerOptions["onEvent"]> {
  return async (event, { sessionId }) => {
    const branch = branchOf(sessionId)
    if (branch === undefined) return
    if (event.type === "core.run_ended" || event.type === "core.run_paused")
      await deliverBranchReply(agentFor, log, branch, retryLater)
    else if (event.type === "core.approval_decision" && event.actor === "host")
      await deliverApprovalComments(agentFor, log, branch, retryLater, isPersonDecision, event.seq)
  }
}

/**
 * 每一类 agent 的 handler.onStop：用户停了会话（没停成就不连带），它派出的分支随之停下。只 await stop() 本身。
 * 每条分支各自隔离：一条抛错或 busy 只经 warn 记下、其余照停。不进 retryLater：busy 多半是别的实例占着（连带停够不着），
 * 延迟重试的连带停可能在分支被 branch_send 或用户重新唤醒之后才到，把合法续跑的分支停掉
 */
function cascadeStop(
  agentFor: AgentFor,
  branchesOf: (parentSessionId: string) => readonly BranchRecord[],
  warn: (message: string) => void,
): NonNullable<HandlerOptions["onStop"]> {
  return async ({ sessionId, by, status }) => {
    if (by !== "user" || status === "busy") return
    for (const branch of branchesOf(sessionId)) {
      try {
        const outcome = await agentFor(branch.agentKind, branch.model).stop({
          sessionId: branch.id,
          by: "cascade",
        })
        if (outcome.status === "busy") warn(`cascade stop of branch ${branch.id}: busy (${outcome.reason})`)
      } catch (err) {
        warn(
          `cascade stop of branch ${branch.id} failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }
}

/**
 * HTTP 入口：分支会话的请求（交审批、停止、观看）交给跑它的那份 agent（类与模型都要对上）——续跑状态的 configHash 是那份定义签的。
 * 取 sessionId 经 server 的 `routeBySession`（POST 先按请求体上限读，别自己 `request.clone().json()`：路由在鉴权之前）
 */
function routeByKind(
  agentFor: AgentFor,
  branchOf: (sessionId: string) => { agentKind?: string; model?: string } | undefined,
): AgentHandler {
  return routeBySession((sessionId) => {
    const branch = sessionId === undefined ? undefined : branchOf(sessionId)
    return agentFor(branch?.agentKind, branch?.model).handler
  })
}

/** 对一个登记过的分支，只在开机调一次：先按此刻的结局投回、同步审批意见，再交起步与追加消息，都有查重兜着 */
async function recoverBranch(
  agentFor: AgentFor,
  log: EventLog,
  branch: BranchRecord,
  retryLater: RetryLater,
  isPersonDecision: (by: string) => boolean = () => true,
): Promise<void> {
  await deliverBranchReply(agentFor, log, branch, retryLater)
  await deliverApprovalComments(agentFor, log, branch, retryLater, isPersonDecision)
  const agent = agentFor(branch.agentKind, branch.model)
  const as = branch.owner ? { principal: branch.owner } : {}
  await submitOrRetry(agent, { sessionId: branch.id, drafts: [], ...as }, retryLater)
  const messages = branchMessagesOf(await readRaw(log, branch.parent), branch.id)
  if (messages.length > 0)
    await submitOrRetry(agent, { sessionId: branch.id, drafts: messages, wake: "always", ...as }, retryLater)
}

/** 开机恢复全部登记过的分支：逐条隔离，一条出错（如它的模型已经没了）只经 warn 记下，其余照常恢复 */
async function recoverBranches(
  agentFor: AgentFor,
  log: EventLog,
  registered: Iterable<BranchRecord>,
  retryLater: RetryLater,
  warn: (message: string) => void,
  isPersonDecision: (by: string) => boolean = () => true,
): Promise<void> {
  for (const branch of registered) {
    try {
      await recoverBranch(agentFor, log, branch, retryLater, isPersonDecision)
    } catch (err) {
      warn(`recovery of branch ${branch.id} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

// Wiring it up (`saveBranch`, `branchOf`, `branchesOf`, `ownerOf`, `retryLater`, `warn` and the reviewer's prompt are yours):
// one slot registry shared by every agent — `createAgent` would otherwise build its own per agent, lease-backed or not
const runs = store.runLease ? leasedRunRegistry(store.runLease) : new InMemoryRunRegistry()
const hooks: HandlerOptions = {
  runs,
  onEvent: branchReplyHook(agentFor, store.log, branchOf, retryLater),
  onStop: cascadeStop(agentFor, branchesOf, warn),
}
const main = createAgent({
  model,
  store,
  tools,
  sockets: [
    ...yourSockets,
    branches({
      dispatch: branchDispatch(agentFor, saveBranch, ownerOf, retryLater),
      stop: branchStop(agentFor, store.log, branchOf, retryLater),
      kinds: { reviewer: "knows the project's docs, rules and accepted decisions (read-only memory); none of this conversation." },
    }),
  ],
  handler: hooks,
})
const reviewer = createAgent({ model, store, systemPrompt: reviewerPrompt, sockets: [memory({ readOnly: true })], handler: hooks })
function agentFor(kind: string | undefined): KindAgent {
  return kind === "reviewer" ? reviewer : main
}
export const handle = routeByKind(agentFor, branchOf)
// on boot: await recoverBranches(agentFor, store.log, await allBranches(), retryLater, warn)
```

`agentFor` is a function so the hooks can be built before the agents exist. Serve HTTP through `routeByKind`: a branch's requests (an approval, a stop, watching it) must reach the agent of its kind — the run state was signed with that kind's definition, and the main agent's handler refuses it with `config_mismatch`. It picks the agent with the server's `routeBySession`, which reads a POST body under the same size limit as the handler (pass `maxBodyBytes` if you changed it); don't route by `request.clone().json()` yourself — routing runs before authorization, so an unbounded read there lets anyone fill your memory. The session id it hands you comes from the request and is untrusted (`__proto__` is a valid id): look it up in a `Map` (as the tests do) or check `Object.hasOwn`, never index a plain object with it. Branches run, and replies are delivered, as the **session's owner** — from your own ownership table (`ownerOf`), not `d.principal`: a run resumed over HTTP by an approver runs as the approver, and using that principal would make the owner's own in-run deliveries 409. On Workers, pass `waitUntil` to `submit` and `stop` (left out above). Things to know:

- **One slot registry for every agent.** Every agent shares the one `runs`, lease-backed or not: `createAgent` otherwise builds a registry of its own for each agent (its own lease owner and local slots), so a stop or a delivery through one agent won't find a run held by another. Use the same `onEvent` and `onStop` on every agent — branch sessions run under their kind's handler.
- **Branch runs don't take a slot in your per-agent queue** — if your agent runs one turn at a time, that queue would serialize the branches. Register the branch under the agent and its main session so `sessions().canRead` and `authorizeSession` (watching a branch over HTTP) recognise it.
- **When to deliver a reply:** not while the branch waits on someone (`awaiting` non-empty: an approval or a client tool) — the approval goes straight to the person, the main session's model doesn't handle it; deliver when the branch ends again. Every other outcome (done, error, handoff, a budget or host pause, a stop) right away. A branch that hit a per-run limit (`code === BUDGET_PAUSE_CODE`) is reported as exactly that: the limit caps each run, it did not fail, `branch_send` continues it with a fresh run budget, which time this is on the task (`reply.budgetPauses`) — and if the model continues it, it should cc the user (an FYI, not a request for approval). The main session's model decides; if you want a person to make that call, hold back replies with that code in your `onEvent` hook. Other pause codes keep the short `paused (<reason>)` notice. Don't decide by `reason`: a client-tool pause is also `"host"`. The default `wake: "auto"` delivers into a main session that is running, wakes one that finished or failed, and only records into one that was stopped, paused or handed off — the next run sees it.
- **Who stopped a branch is recorded, and the reply says it** (`run_paused.stoppedBy`, read back as `reply.stoppedBy`). The user (over HTTP): the reply says the user chose to stop it, that it did not fail, and that the user's intent may have changed — so the model confirms what the user wants before continuing, whether by itself or in a branch — and deliberately does not say it can be resumed. In live tests that is what makes the model check with the user first (20/20 and 10/10 across two model families; without the intent sentence one family redid the branch's work itself about a third of the time). The main session's model (`branch_stop`): the outcome comes back in the tool result itself — `branchStop` waits up to `stopWaitMs` (default 10 s) for the branch to settle; if it doesn't, the result says the stop was requested and `afterLate` delivers the reply later with `wake: "never"`, so stopping never wakes the model again. Stopped together with the main session (`cascade`): the reply says so, that it did not fail, and that `branch_send` resumes it — said at the moment of decision, the model resumes the original branch instead of starting over. Both are delivered with `wake: "never"`. `RunStop("host")` (closing calls left by an interrupted run) is not reported as anyone's decision.
- **Stopping the main session stops its branches** through `onStop` (`cascadeStop`): every accepted stop calls it, including a stop while the main session is idle and only a branch is running. A stop that didn't take (`busy`: held by another instance) doesn't cascade. Cascading also settles any approval card the branch was waiting on as not executed. Leave `onStop` out if you don't want this. Stops only reach runs in this process: a branch running on another instance returns `busy` to `branch_stop` and is not reached by the cascade.
- **`branch_send` uses `wake: "always"`**: it is an instruction the main session's model just gave, so it wakes a stopped branch — as a new message after a stop would. It never wakes a branch waiting on an approval, and re-submitting an already-written message does not override a later stop.
- **Approval comments:** when the person who answers a branch's approval card writes a comment (deny or approve with a note — whether your card takes notes is up to you), `branchReplyHook` passes it to the main session with `wake: "never"`, saying the branch received it and is handling it (without that sentence the model relayed it to the branch again, 20/20). A standing preference written there ("never mass-mail") is then carried into later tasks. Policy denials (`approval()` rules) are not comments; filter non-human decisions of your own — such as an approval timeout — with `isPersonDecision`. An approval timeout is yours to run: deny with `{ approved: false, reason }` when your timer fires (`approval({ ttlMs })` only rejects an approval that arrives too late; nobody answering never denies by itself).
- **On boot, and only on boot,** call `recoverBranches` with every branch you registered. Each one is recovered on its own, so a branch that fails (its agent can no longer be built, say) is reported through `warn` and the rest still recover. For each branch it delivers the reply and the approval comments first, then re-submits the start and the `branch_send` messages (`branchMessagesOf` rebuilds them from the main session's log exactly as they were dispatched, including `fork_send` calls from before the rename). The order matters: waking first would start a new run, the branch would read as running, and the finished reply would never be delivered. A reply of a branch the main session stopped is not redelivered on boot.
- **Inside `dispatch`, `stop`, `onEvent` and `onStop`, await `submit()` / `stop()` only** — never `written`, `done` or `settled`, which wait for the slot to wind down, and the slot waits for its hooks and running tools. Hand a `submit` that is `busy` or `written: false` to your retry-later path. A cascading `stop` that is `busy` or throws: log it, don't retry — `busy` is usually another instance (the cascade can't reach it), and a late retry could stop a branch that `branch_send` or the user has since woken. A branch stopped before its first run (its start was `busy` and is in your retry path) stays stopped: the stop is recorded, and the retried start only records.
- **Resume scanning:** a session with your branch-id shape that you never registered in `dispatch` is a branch the host never accepted — its task write failed (`branchTaskOf` is `undefined`; resumed without input it would redo the main session's turn, side effects included), or the run was stopped between writing the task and `dispatch`. Either way the model was told the branch did not start: discard it, don't resume it. In the wiring above `agentFor` runs before `register`, so a kind or model you refuse leaves nothing registered; `register` runs before `submit`, so a `submit` that throws leaves a registered branch the model was told failed; `recoverBranch` will start it on boot and its reply still arrives, naming the branch.
- **The reply keeps the library's words apart from the branch's**, written as `actor: "host"` with `provenance.source: "fork.reply"` and `ref: "<branch>#<seq>"`, in up to three text parts: the outcome notice (`trust: "system"`, e.g. `Reply from branch "<id>":` or the stop notice ending in `Its last words:`), the branch's own last words (no `trust` of their own, so they take the event's `untrusted`: the branch may have read outside content), and, if they were cut, where the full reply is (`trust: "system"`). A reply with no words from the branch is all notice, so the event's `trust` is `"system"`: to recognise a branch reply, check `provenance.source`, not `trust === "untrusted"`. `branch_stop`'s result is shaped the same way (the stop notice, then the last words marked `untrusted`). An approval comment is the approver's own words (`trust: "principal"`, `source: "fork.approval_comment"`). Write these drafts only in-process (`runLoop` / `agent.run` input, your own `pullInput`, `agent.submit`): sent over HTTP, the server rebuilds them as the user's own message and drops the per-part trust.
- If the main session hands off, deciding whether to deliver to `toSessionId` is yours; `branch_send` and `branch_stop` do not work from the new session (the branch is not in its log). If the main session runs in-process (`agent.run()`, not in a handler slot), `submit` cannot deliver into it — use your own `pullInput`.
- A fork branch copies the main session's `budget_usage`, so `perception()` in a branch counts the main session's spend too; when you total usage per session, subtract events with `seq <= atSeq` (in `kind: "start"`; `0` for a delegated branch). Branches share the agent's memory and workspace; parallel writes are kept apart by how the task is scoped, not by locks.
- **Known limits:** if `branch_stop` didn't see the branch settle and the process dies before `afterLate`, that late record is lost (the model already knows it asked for the stop); on Workers, hand `settled` to `waitUntil`. If the main run is aborted for a reason other than a stop (lost lease, disconnect) while `branch_stop` waits, the call is replayed on resume and the model may see the same outcome twice.

#### Letting the model pick the model

A kind says what an agent knows and which tools it has; which model does the thinking is a separate choice. Give `models` (alias to a one-line description) and `delegate` gets an optional `model`, for a second opinion from a different model, or to hand a well-defined job to a stronger or cheaper one:

```ts
branches({
  dispatch,
  stop,
  kinds: { reviewer: "knows the project's docs and rules; none of this conversation. Runs on opus by default." },
  models: {
    opus: "strongest reasoning, slow and expensive. You run on this one.",
    "gpt-5.5": "strong reasoning from a different vendor; good for an independent second opinion.",
    flash: "fast and cheap; fine for lookups and mechanical work.",
  },
})
```

Say in the descriptions which model the main session and each kind run on; otherwise the model can't tell which one would be "another" model. Leaving `model` out means the kind's own model.

The alias reaches you as `model` in `dispatch` (start and message), in `stop`, and from `branchTaskOf`; it is absent when none was picked. The wiring above already stores it and passes it to `agentFor(kind, model)`. The `agentFor(kind)` in that wiring ignores the model, though, and still type-checks: once you turn `models` on, replace it (and `const reviewer`) with the one below, or branches quietly run on the kind's own model while the main session was told otherwise. Build one agent per (kind, model) pair, once, sharing the same `store` and `hooks`:

```ts
const boundModels = new Map([["opus", opus], ["gpt-5.5", gpt], ["flash", flash]]) // alias → what createAgent takes as `model`
const kindAgents = new Map([["reviewer", { model: opus, systemPrompt: reviewerPrompt, sockets: [memory({ readOnly: true })] }]])
const agents = new Map<string, KindAgent>()
function agentFor(kind: string | undefined, alias?: string): KindAgent {
  if (kind === undefined) return main
  const key = JSON.stringify([kind, alias ?? null])
  const cached = agents.get(key)
  if (cached) return cached
  const spec = kindAgents.get(kind)
  const model = alias === undefined ? spec?.model : boundModels.get(alias)
  if (!spec || !model) throw new Error(`no agent for kind ${kind} on model ${alias ?? "(its own)"}`)
  const agent = createAgent({ ...spec, model, store, handler: hooks })
  agents.set(key, agent)
  return agent
}
```

- **An alias must keep meaning the same model.** A branch stays on the model it was opened with: its run state is signed with that definition, and resuming it on another is refused with `config_mismatch`. For the same reason HTTP requests must be routed by kind *and* model, which `routeByKind` does.
- **Removing an alias from `models` only stops offering it.** Branches opened on it still report it, so `agentFor` must keep recognising it. If you throw instead, `branch_send` and `branch_stop` fail with your message, and HTTP requests for that branch (watching it included) throw too. The library never falls back to the default model behind your back.
- **`fork` takes no `model`:** a fork is the model itself with this conversation. Another model could not read its thinking and would start with a cold prompt cache. For a second opinion, delegate with the material written into the task.
- `models` needs `kinds`. If you have no roles, one general kind is enough: `{ helper: "a general assistant; knows nothing of this conversation." }`.
- Not using `models`? Nothing changes: the tool, the rules and your existing wiring stay as they are.

**Migrating from `forks()`** (0.16): the names follow what things are, now that a branch may not be a copy of the model. Stored values are unchanged, so existing sessions keep working.

| before | now |
| --- | --- |
| `forks({ dispatch })`, socket `forks`, warnings `[reins/forks]` | `branches({ dispatch })`, socket `branches`, `[reins/branches]` |
| `fork_send` tool, `FORK_SEND_TOOL_NAME` | `branch_send`, `BRANCH_SEND_TOOL_NAME` (old `fork_send` calls in a session's log are still recognised) |
| `ForksOptions`, `ForkDispatch`, `ForkDispatch.forkToolCallId` | `BranchesOptions`, `BranchDispatch`, `BranchDispatch.startToolCallId` |
| `forkTaskOf`, `forkMessagesOf` | `branchTaskOf`, `branchMessagesOf` |
| `FORK_TASK_SOURCE`, `FORK_MESSAGE_SOURCE`, `FORK_REPLY_SOURCE` | `BRANCH_TASK_SOURCE`, `BRANCH_MESSAGE_SOURCE`, `BRANCH_REPLY_SOURCE` (values still `fork.task`, `fork.message`, `fork.reply`) |
| `fork`, `FORK_TOOL_NAME`, `branchReplyOf`, `branchReplyDraft` | unchanged |

Let sessions settle before upgrading: a `fork_send` call still pending when the new version resumes is closed as not executed ("Tool not available on resume"), and the model can send it again with `branch_send`.

### Resident context that survives compaction

Compaction folds the conversation, not the system prompt or the tool list, so the model keeps who it is and what it can do. What it loses is context you attached to the conversation — an index of its memory, the item it is working on. For the model's own memory, `memory({ index: true })` does this for you (its snapshot is named `memory-index`; don't declare another one with that name). For anything else, declare a resident snapshot — here, the ticket the agent is working on:

<!-- recipe: packages/brain/src/resident-context.recipe.test.ts -->
```ts
interface Ticket {
  id: string
  title: string
  status: string
}

/** The ticket the agent is working on, in one line. The model reads the thread with its own tools. */
function currentTicket(lookup: () => Promise<Ticket | undefined>) {
  return async (): Promise<string | undefined> => {
    const t = await lookup()
    return t && `Current ticket ${t.id}: ${t.title} (status: ${t.status}).`
  }
}

const residentContext = (lookup: () => Promise<Ticket | undefined>) =>
  pins({ pins: [{ name: "current-ticket", snapshot: currentTicket(lookup) }], tool: false })
```

The snapshot is taken when a segment starts: the first turn of the session, and the first turn after each compaction (the model's own, a requested one, or the threshold fallback). Within a segment it is not refreshed — whatever the model changed is already in its context; after a compaction folds that away, the snapshot is taken again and the old copy disappears in the same turn. If nothing changed, nothing is appended. If `snapshot` returns nothing, nothing is appended and it is asked again at the next segment start — or, while the session has never had a copy, at the first turn of the next run — never turn by turn, so data that first appears mid-segment waits like any other change. Changes made by someone else mid-segment show up after the next compaction; use `extract` if you need them live. A snapshot is a pin and occupies context permanently: keep it to an index and short status, and let the model open the details. Two snapshots with the same name (from two `pins()` instances) replace each other, so there are never more live copies than instances, but declare each name once. Pass `trust: "untrusted"` when the text comes from the model or a third party. It is not carried through `handoff` — the new session takes its own. If `snapshot` throws, the run fails; catch inside it and return `undefined` to keep the previous copy instead.

### Knowing the current time

Models do not know today's date, and their guess can be off by days or years. A task like "yesterday's report" in a scheduled run, with no user around to ask, needs a reliable clock. Install `clock()` and the model gets a `current_time` tool:

```ts
sockets: [clock()]                                   // UTC only, unless the model passes time zones
sockets: [clock({ defaultTimeZone: "Asia/Shanghai" })] // also this zone when the model passes none
```

```
Now: 2026-12-09T03:30:00Z (UTC)
America/Los_Angeles: 2026-12-08 Tuesday 19:30 (GMT-08:00)
```

The time zone is the model's call: the instant is absolute, but "today" and "yesterday" depend on whose day it is — for ad reports, the ad account's time zone, not the user's. Return the time zone where your tools describe the thing the date is for (an account's details, say), and the model will pass it. Each line starts with the name the model passed (`US/Pacific` stays `US/Pacific`), so it can match the answer to its question.

Two things to avoid or add:

- **Don't put the date in the system prompt.** It changes every day (or every minute), and each change invalidates the provider's prompt cache for the whole conversation. A `current_time` result is appended at the end like any tool result, and it stays on the timeline, so a replay shows what time the model saw.
- **Let date-based tools take relative dates.** A report tool that accepts `yesterday`, `today` or "the last N days" and resolves them on the server in the account's time zone spares the model the arithmetic altogether. `current_time` is the general fallback; the two work well together.

## Things that are deliberate

- **Sockets run in order, and order matters.** `approval()` belongs last so it judges the arguments after any `rewrite`; `lazyTools()` goes right before it, after the sockets whose tools it hides (`mcpTools()` → `lazyTools()` → `approval()`); `perception()` appends its note at the end of the visible events so the model reads it last; `haltOnFailure()` goes first; in `onTurnEnd` the first socket with an opinion decides, so `handoff()` → `stopAfter()` → `compact()` / `budget()`.
- **Nothing is hidden from the log.** A note the model sees, a summary it wrote, a memory it changed — each is an event you can replay.
- **Defaults come from measurements, not taste.** `compact` is recommended-on and `memory` / `handoff` are off because `examples/eval` says so. If you change a default, rerun the eval.
- **Skills are read, not executed.** A skill's `scripts/` are not run by the library — a child process would break the zero-Node-builtins rule of `@reinsjs/brain` — expose what a skill needs as ordinary tools. Only `@reinsjs/brain/node` touches the file system.
- **The skill menu is part of the run's config hash.** The menu is read once when a run starts and stays fixed for that run. Adding, removing or renaming a skill (or editing its `description`) while a run is paused makes the resume fail as config drift — editing a skill's *body* does not. Deploy skill changes between runs, or pass `allowConfigDrift`. With `rules: false` the menu is not contributed at all, so this protection is gone unless your own system prompt carries the menu.
- **Skills are trusted because you wrote them.** `skill_read` results carry `trust: "system"` and skip the untrusted frame, so whatever fills the source (a folder you deploy, a database row, a CLI's `skills read` output) is trusted like your system prompt. Do not give the model a tool that can write into the skill source. A skill body brought back later by `recall` or `fetch_blob` is `untrusted` again — deliberate, conservative.
- **Loading a tool keeps the prompt cache on the native path (Anthropic, DeepSeek's Anthropic-compatible endpoint), re-warms it once elsewhere.** When the lowering layer reports `capabilities.deferredTools` (`@reinsjs/lowering-fetch` on official Anthropic models, Haiku 4.5 and later, and on DeepSeek's own Anthropic-compatible endpoint), `lazyTools()` sends the whole tool table on every request with the menu tools marked `defer_loading: true`; the `tool_find` result carries `tool_reference` parts that the provider expands in place, so the tool list never changes and the cache prefix survives (measured: the request after a `tool_find` reads 8.5k cached tokens on Haiku 4.5 instead of rewriting them; `spikes/l1-deferred-tools/`). Without that capability the request's tool list changes on the turn after a `tool_find`, which invalidates the tools / system / messages prefix once — the rules text asks the model to load everything a task needs in one call; numbers in `spikes/d1-lazy-tools-cache/`. `tool_find` results are trusted like the system prompt (`trust: "system"`): tool descriptions and schemas are host configuration, and only system-trusted results are translated into native `tool_reference` blocks.
- **Exports beyond this table** (`loadSkillMenu`, `parseSkillMarkdown`, `parseMemoryCommand`, `previewOf`, …) exist for hosts that replace a module's prompt or tool. They follow semver but are documented only in the type declarations.
- **Compaction never makes information unreachable.** Early runs showed models refusing to answer once they saw "this was summarized", even when the detail was still visible. Attaching the lists and giving them `recall` fixed it. The model's own replies are listed too: when an agreed approach exists only in what the model wrote, a list of user messages alone was not enough (0 of 15 runs followed the approach, 15 of 15 with the replies listed). The default rules, the `compact` tool description, the list headings and the result text follow your options — `recall: false` (you give the model another way to read the log) and `manifest: false` swap in versions that do not promise what is not there; custom `rules` are yours to keep consistent.

## Documentation

`docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §9 (module specs and measurements), `docs/系统全景图_模块盘点/brain.md` (file map), `docs/踩坑记录.md` (pitfalls) — in Chinese, at the repository root.

MIT © 2026 NewRate Limited.
