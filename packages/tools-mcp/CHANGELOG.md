# @reinsjs/tools-mcp

## 0.7.2

### Patch Changes

- Updated dependencies [20cbf24]
  - @reinsjs/core@0.29.0

## 0.7.1

### Patch Changes

- Updated dependencies [57cd3cc]
- Updated dependencies [a125d0b]
  - @reinsjs/core@0.28.0

## 0.7.0

_Not published on its own; these changes ship in 0.7.1._

### Minor Changes

- faebb8e: `mcpTools({ connectTimeoutMs })` sets how long one handshake request may take while connecting (default 60 000, as before). Raise it for stdio servers started with `npx -y some-package`, whose first start downloads the package. It covers the first connection, rebuilds after a drop and every `route` key; `tools/list` keeps its 60 seconds.

  `close()` now cancels a handshake in progress instead of waiting for it to finish, so removing a server that never comes up does not take the whole limit. A run or call waiting on that handshake gets an error. `close()` also waits until stdio child processes that are already being shut down have exited, including those of handshakes that failed or were stopped just before: await it before exiting your process and none is left running.

  Both `connectTimeoutMs` and `callTimeoutMs` must be positive and at most 2 147 483 647. A larger `callTimeoutMs` used to overflow the timer and time out every call at once; it now throws at construction.

## 0.6.3

### Patch Changes

- Updated dependencies [1dc1dbc]
  - @reinsjs/core@0.27.0

## 0.6.2

### Patch Changes

- Updated dependencies [aab373d]
- Updated dependencies [96be4e5]
  - @reinsjs/core@0.26.0

## 0.6.1

### Patch Changes

- Updated dependencies [37b32e9]
- Updated dependencies [67d703c]
  - @reinsjs/core@0.25.0

## 0.6.0

### Minor Changes

- 31637c4: Servers that only speak the 2026-07-28 revision of MCP now connect, over HTTP and stdio. The 2025 `initialize` handshake still goes first; only when the server explicitly rejects it does the client negotiate the newer revision, on a fresh connection. Servers that work today, including those that speak both, connect exactly as before. There is no new option.

  - The outcome is remembered per connection, so a reconnect does not repeat the rejected handshake. If a server moves to the new revision while a connection is open, that connection is dropped and the next call reconnects; the failed `tools/call` is not resent.
  - When a server needs additional input (elicitation and the like, still not supported), the model gets an error result it can act on and the run continues.
  - Parameters a tool declares with `x-mcp-header` are sent as `Mcp-Param-*` headers on the first call, instead of after a rejected attempt.
  - A server that keeps asking the client to retry one call is cut off after at most about twice `callTimeoutMs`.

## 0.5.7

### Patch Changes

- Security: `@modelcontextprotocol/client` goes from 2.0.0 to 2.6.0, which fixes GHSA-6prh-2h8m-c8cw. Before, if an MCP server redirected a request to another origin, `httpTransport` followed it and sent your custom headers (such as `X-API-Key`), the session id and, on a 307 or 308, the request body to that host. Now only redirects within the same origin that keep the method are followed; any other fails the request. **If your `url` relied on a redirect to another host, set it to the final address.** The error names only the target's origin, since a path may carry a key; the full address is on `cause`.

  The upgrade also clears GHSA-6qxp-vccf-f47h (OAuth credentials sent to an authorization server chosen by the MCP server). `httpTransport({ auth })` never used that code; a custom transport built on the SDK's OAuth client may have.

## 0.5.6

### Patch Changes

- Updated dependencies [002ba36]
- Updated dependencies [6ce9cf9]
- Updated dependencies [a8138a4]
- Updated dependencies [2c8acdc]
- Updated dependencies [d60abbd]
  - @reinsjs/core@0.24.0

## 0.5.5

### Patch Changes

- Updated dependencies [adbbde0]
  - @reinsjs/core@0.23.0

## 0.5.4

### Patch Changes

- Updated dependencies [cd4a54e]
- Updated dependencies [a24e2d7]
- Updated dependencies [3e86826]
- Updated dependencies [348fb30]
- Updated dependencies [3eca307]
- Updated dependencies [be19570]
- Updated dependencies [6a29ba5]
  - @reinsjs/core@0.22.0

## 0.5.3

### Patch Changes

- Updated dependencies [ce6ff26]
- Updated dependencies [c16a1d3]
- Updated dependencies [682c8d1]
- Updated dependencies [a032c3f]
- Updated dependencies [9e6d1fa]
- Updated dependencies [d73a8f5]
- Updated dependencies [dabb910]
  - @reinsjs/core@0.21.0

## 0.5.2

### Patch Changes

- Updated dependencies [9106225]
- Updated dependencies [5af71a5]
- Updated dependencies [bb17775]
- Updated dependencies [edb1675]
  - @reinsjs/core@0.20.0

## 0.5.1

### Patch Changes

- f496589: A stop no longer waits for an MCP server that accepts the connection but never answers.

  - `@reinsjs/core`: `SocketSetup` gains an optional `signal` — the run's abort signal, given only when `runLoop` resolves static contributions at run start (server resume pre-validation and the TanStack adapter do not pass one). The loop also races the resolution against the signal, so a contribution function that ignores it cannot hold the run either: an abort during resolution pauses the run right away (`paused(host)`, "host aborted before this turn started", no `core.error`, no `tools_bound`). A run that starts already aborted — the server's stop clean-up for an idle session, `asTool`'s clean-up of a child session — no longer resolves contributions at all. In both cases the tool table falls back to the host's own tools, which changes two things: a stop clean-up settles calls to socket-contributed tools as if the tool were unknown (the "outcome unknown" text without the "This call started at …" suffix, and "outcome unknown" instead of "partly taken effect" for a replayable one), and a resume (`resume` / `decisions`) whose resolution lost the race is not consumed — nothing is written but the pause, which carries forward the earlier pause's signed state (see the note on carried state), so resuming again works once the server answers. A plain `input` is still written before the pause, as before.
  - `@reinsjs/tools-mcp`: the run-start handshake (`initialize`) and `tools/list` now take the run's signal. The handshake is shared by every run waiting on the same connection, so it is cancelled only when all of them have aborted (and none is waiting without a signal); a cancelled handshake is not cached and the next run connects from scratch. An abort is not reported as the server being unavailable: `optional: true` does not warn or fall back to an empty table for it. A call that has to rebuild the connection before it is sent also stops waiting on the handshake when the run is aborted, and is reported as not sent.

- Updated dependencies [7090fb7]
- Updated dependencies [b3a7ee1]
- Updated dependencies [f496589]
  - @reinsjs/core@0.19.0

## 0.5.0

### Minor Changes

- 113c0d5: Keep secrets out of transport labels. `httpTransport` now defaults its label to the URL's origin (it used to keep the path, where several hosted MCP services put the API key) and `stdioTransport` to the bare command (it used to include every argument, such as `--api-key …`). The label names the socket (`mcp:<label>`) and appears in connection errors, which can reach the model as an error result and stay in the log. Both recipes accept an explicit `label` option for a friendlier name; an empty label is rejected at construction. `Socket.name` changes for existing configurations (`mcp:https://host/path` → `mcp:https://host`); it does not feed the config hash, so paused runs still resume.

### Patch Changes

- 0f72aad: An MCP `image` block, or an embedded `image/*` resource, whose type is not `image/jpeg`, `image/png`, `image/gif` or `image/webp` (an SVG chart, a TIFF, a mislabeled `application/octet-stream`) now becomes the text `unsupportedImageText(mime)` from `@reinsjs/core` in `toContentParts`, checked with `isSupportedImageMime`. Before, any string `mime` was passed through as an image part; providers reject such parts with a 400, and core had to replace them later with the same sentence. Supported images are unchanged.
- 7902e00: Keep model-facing MCP tool names unique. When rewriting an invalid name (`files.delete` → `files_delete`) or truncating to 64 characters lands on a name another tool of the same server already uses, the rewritten tool now gets a `_2`, `_3`… suffix (assigned in order of the original names, not the server's listing order) and the warning names the clash. Previously both tools carried the same name and the loop silently dropped one of them, while the only warning pointed at the other.
- 90f5bd2: `mcpTools()` now warns once when one of its tools has a model-facing name that is already bound before it — by a host tool, another server, or a `@reinsjs/brain` module registered earlier such as `spill()`'s `fetch_blob`. The loop keeps the first tool of a name, so that server tool never reached the model and nothing said so; the warning names it and suggests `prefix`. The README's first example now registers the MCP socket after `spill()` and explains the ordering.
- 211c70f: A `tools/call` without `route` that is stopped while the dropped connection is being rebuilt now reports `ROUTE_NOT_SENT_TEXT` ("Not executed: …") instead of letting the loop record "outcome unknown". The request never reached the server; routed calls already behaved this way.
- 4eae543: Rebuild the MCP connection when a stateful Streamable HTTP server answers 404 for an expired session (server restart, session TTL). Previously the stale session id was reused forever, so every later run failed at `tools/list` until the host called `close()`. `tools/list` now re-initializes and lists again in the same call; a `tools/call` that hits the 404 is still reported as an error (not resent) and the next call reconnects. Other calls already in flight on the expired connection are left to finish; the old client is closed once they settle.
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

## 0.4.4

### Patch Changes

- Updated dependencies [420e0f7]
  - @reinsjs/core@0.17.0

## 0.4.3

### Patch Changes

- Updated dependencies [c47e62b]
- Updated dependencies [12d9343]
  - @reinsjs/core@0.16.0

## 0.4.2

### Patch Changes

- Updated dependencies [f8a3550]
  - @reinsjs/core@0.15.0

## 0.4.1

### Patch Changes

- Updated dependencies [831a50a]
  - @reinsjs/core@0.14.1

## 0.4.0

### Minor Changes

- 38b2689: Pick a credential per `tools/call` on one MCP server: `mcpTools({ transport, route: { keyOf(call, ctx), transportFor(key) } })`.

  - `transport` stays the catalog connection: `tools/list` runs on it once per run start and `optional` applies to it alone. `route` is not part of the tool table or config hash, so changing routing rules is not configuration drift.
  - Each call asks `keyOf` for a key and runs on a per-key connection from a pool owned by the socket (lazy, reused across runs, rebuilt once after a drop). Each key's recipe carries its own `auth`, so a 401 refreshes that identity alone.
  - `keyOf` returning anything but a non-empty string, or throwing, means the call is not sent; it never falls back to the catalog connection. A thrown message reaches the model verbatim.
  - If the run is aborted before the call is sent (in `keyOf`, `transportFor` or a new key's handshake), the model gets `ROUTE_NOT_SENT_TEXT` ("Not executed: …") rather than the loop's "outcome unknown" text.
  - New `McpToolsSocket.evict(key)`: removes a key from the pool at once and closes its connection after the calls in flight on it finish. `close()` now also closes every pooled connection, evicted ones still draining included. Hand-written test doubles of `McpToolsSocket` need an `evict` method.
  - The pool is shared by every session that reaches the socket: `keyOf` is the only authorization point. See the README section "Several credentials on one server".

## 0.3.11

### Patch Changes

- Updated dependencies [884c840]
  - @reinsjs/core@0.14.0

## 0.3.10

### Patch Changes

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

- a3afbf9: README: a recipe for large flat tool tables (TikTok's 377-tool endpoint) — `override` keeps only `readOnlyHint` tools and marks them `lazy: true` for `@reinsjs/brain`'s `lazyTools()`, plus a `withBusinessErrors` wrapper that turns `{"code": <non-zero>}` envelopes returned as successful results into `isError` results. Executable version in `src/readonly-lazy.recipe.test.ts`. No code changes.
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

- 41db9c1: `httpTransport({ auth })` for credentials that expire. `headers` is fixed when the transport is built, but the connection is created lazily, reused across runs and rebuilt from the same recipe after a drop — so an expiring token cannot live there. `auth.token()` is called before every request and `auth.onUnauthorized()` on a 401, after which the request is retried once. Passing both `auth` and an `Authorization` header throws at construction time instead of letting one silently win.

  `McpAuth` is two methods and references no MCP SDK type. It is deliberately not the SDK's `OAuthClientProvider`: that interface's core value is driving a browser authorization prompt, which a server-side agent cannot do. Obtain the tokens in your application and hand them over; call the SDK's `refreshAuthorization` from inside `onUnauthorized` if you want it.

  README additions: "Expiring credentials", and "Gateway-style servers" — a warning that servers routing hundreds of operations through a single dispatching tool (TikTok for Business's `tool_execute` is the current example) silently defeat approval policies written against tool names, with the recipe for deciding on the operation name inside the arguments instead. The executable version is `packages/brain/src/gateway-tool.recipe.test.ts`, whose first case proves a name-based `deny` rule lets a delete through.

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
