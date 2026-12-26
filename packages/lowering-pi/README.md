# @reinsjs/lowering-pi

The lowering layer for [reins](../../README.md) built on [pi-ai](https://github.com/badlogic/pi-mono): timeline events → provider messages → Anthropic Messages or OpenAI Responses wire protocol, and streaming responses → event drafts. Every event type has a declared landing per API (`LOSS_MATRIX`: exact, lossy, dropped); nothing is dropped silently.

```bash
pnpm add @reinsjs/lowering-pi
```

```ts
import { anthropic, openai } from "@reinsjs/lowering-pi"
import { createAgent } from "@reinsjs/agent"

const claude = anthropic("claude-opus-5", { apiKey: process.env.ANTHROPIC_API_KEY! })
const gpt = openai("gpt-5.5", { apiKey: process.env.OPENAI_API_KEY!, baseUrl: "https://gateway.example/v1" })

export const agent = createAgent({ model: claude, store, tools })
```

`anthropic()` / `openai()` return a `BoundModel = { model, lowering }` — the only thing `createAgent` needs. The `apiKey` is a required option, never read from the environment, so the same code runs where there is no `process.env`.

## Options

| option | meaning |
| --- | --- |
| `apiKey` | required |
| `baseUrl` | gateway or proxy; both factories accept any endpoint speaking the respective protocol (DeepSeek's Anthropic-compatible endpoint is tested) |
| `requestOptions` | passed to pi-ai **as a whole, not merged** — if you set it on `openai()`, include `reasoningEffort` yourself or reasoning turns off |
| `contextWindow` | the context window reins works with — compaction requests, auto-folding and `perception()` follow it; set it lower to cap how large a request gets. With `baseUrl` it defaults to 200k; without, to pi-ai's built-in table |
| `maxOutputTokens`, `reasoning`, `images`, `midConversationSystem` | only with `baseUrl` (passing them without it throws): they describe the model behind that endpoint, defaulting to 16k output, reasoning and images on, no mid-conversation system. Without `baseUrl` the capabilities come from pi-ai's built-in table, and a model it does not know needs `baseUrl` (or a `ModelDefinition` passed to `new PiAiLowering({ models })`); `new PiAiLowering({ contextWindow: (model) => … })` overrides the window per model. A `system_note` marked `directive: true` is always sent as a framed `user` message |
| `adaptiveThinking` | only with `baseUrl`: send thinking as `{ type: "adaptive" }` instead of a token budget. By default decided from the model id: Claude Opus 4.7 and later, and every Claude 5 model, reject the budget form. Set it when a gateway renames the model. `thinkingEnabled: false` is passed on as you wrote it, and Claude 5.6 answers 400 to it: thinking cannot be turned off there |
| `trustMarkers` | default on: each piece of content is framed by its trust in the request (the log keeps the original) — untrusted content such as tool output in `<untrusted-<suffix> source="tool:…">`, text the model wrote that reaches it as someone else's words (a delegated task, a model-written pin) in `<relayed-<suffix> …>`, and framework text in a user message in `<system_note>`; the suffix comes from the event id. `false` turns every trust frame off (at your own risk); a note still gets its `<system_note kind="…">` tag (its category, not a trust frame) in either role |
| `messageTimes` | default on: each user message starts with the time it entered the conversation, `[2026-12-13 10:00 UTC] `, outside any trust frame; `false` drops it |

## How events land

- Model roles exist only here. A `system_note` the framework or host wrote (trust `system`) becomes a `system` block where the API allows mid-conversation system content; every other note (a pin or handoff summary the model wrote, a memory index left untrusted) and every note on a model without mid-conversation system is sent as a `user` message (declared lossy). Either way the note's text is wrapped in the same `<system_note kind="…">` tag, so the model sees what kind of note it is; the role only says how it travels. A note the model pinned itself also shows its id (`<system_note kind="pin" id="1">`). How each trust level looks is decided in `@reinsjs/core` (`presentParts` / `presentNote`), so this package and `@reinsjs/lowering-fetch` show the model the same text.
- A user message that arrives while tool results are still pending is moved after them on the wire (Anthropic requires `tool_result` right after `tool_use`) and recorded as `lossy(user)`; the log order is untouched.
- Images sent to a model that takes none (`capabilities.images` is `false`) are replaced with `[image omitted: this model does not accept images]` and declared `lossy`. A `ModelDefinition` passed to `new PiAiLowering({ models })` without `images` counts as not taking images; the `baseUrl` mode of `anthropic()` / `openai()` defaults to `images: true`.
- Thinking blocks are replayed only with a signature from the same provider and model. On Claude 5.5 and later they are also dropped (and declared) once the system prompt, the tools or an earlier message has changed since they were produced, because Claude 5.6 answers 400 to them; the text, tool calls and results stay. If a gateway renames the model so the Claude version is not in the id, set `bindsThinkingToHistory: true` (with `baseUrl`, or on the `ModelDefinition`). This layer has no deferred loading, so each lazy tool the model loads changes the tool list and costs the earlier thinking once; `lowering-fetch` does not have this cost.
- Anthropic cache breakpoints: at most four block-level breakpoints are set; when they are exhausted the top-level breakpoint is silently skipped rather than producing a 400.
- pi-ai 0.85.1 has no `system` role for injected content; the layer rewrites the payload in pi-ai's `onPayload` hook. The `LoweredRequest.payload` you can inspect shows the pre-rewrite shape — remember that when debugging a 400.
- `PiAiLowering` tags those notes with a fresh random marker per request, so user text can never be promoted to `system`. If you call the advanced exports yourself (`eventsToContext`, `markSystemNote`, `rewritePayload`, `rewriteAnthropicPayload`, `rewriteOpenAIResponsesPayload`), pass the same `newSystemNoteMark()` value to both sides (`systemNoteMark` / `mark`): without it they fall back to the fixed `SYSTEM_NOTE_MARK`, and any user text starting with it would be rewritten into a system message.

## Runtime footprint

pi-ai declares ten dependencies (≈65 MB installed, about 29 MB of which reins never imports). Nothing Node-specific is on the paths used here; the layer is verified on Cloudflare workerd without `nodejs_compat`, and on Bun, Deno and Vercel's `edge-runtime` (`spikes/runtime-matrix`). Two runtime caveats inherited from upstream: pi-ai builds its user-agent from `os.release()`, so Deno needs `--allow-sys=osRelease`; the `openai` SDK's edge branch reads `process.version` unguarded, so an Edge runtime must expose a `process` object (Vercel's deployed Edge runtime does — verified live; the bare `edge-runtime` emulator does not). If install size matters more to you than getting the provider table through pi-ai, use [`@reinsjs/lowering-fetch`](../lowering-fetch/README.md) — the same `Lowering` interface with no dependency but `@reinsjs/core`, three wire protocols (it adds OpenAI Chat Completions), and a request body that is sent exactly as you inspect it. Its README has a side-by-side comparison; timelines written by one layer replay through the other.

## Rejected media

When a provider rejects a request because of its images, only an answer with status 413 makes the loop take media out and retry on this path. The usual answer, a 400 that names the limit, is recognized only by `@reinsjs/lowering-fetch`, which is what we recommend for new hosts. The same goes for a damaged image: on this path it keeps the session failing, on `lowering-fetch` only that image is taken out. A wrong type label (a PNG sent as `image/jpeg`) is corrected on both.

## Cut-off tool arguments

pi-ai completes a cut-off argument string into a well-formed object before this package sees it, so a call with half its arguments looks like a normal one. The loop drops the last call of a response that hit the length limit, but when a provider cuts a call short and still reports a normal stop, nothing here can tell. Tools that must not run on partial input should check it in `validate`. `@reinsjs/lowering-fetch` keeps the raw text, and the loop never executes such a call.

## Documentation

`docs/archive/implementation-plans/2026-09-08-技术方案v1.0.md` §11 (loss matrix and landings), `docs/系统全景图_模块盘点/lowering-pi.md`, `spikes/` (upstream behaviour probes) — in Chinese, at the repository root.

MIT © 2026 NewRate Limited.
