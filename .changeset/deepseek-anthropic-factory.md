---
"@reinsjs/lowering-fetch": minor
---

New `deepseekAnthropic(id, { apiKey })` factory for DeepSeek's own Anthropic-compatible endpoint. It always uses `provider: "deepseek"` and `https://api.deepseek.com/anthropic`, the two things the native deferred-tools default checks, so `lazyTools()` gets `defer_loading` without extra flags. Passing `baseUrl` throws; for a relay, use `anthropicMessages()`.

The built-in table now has `anthropic-messages` entries for `deepseek-flash`, `deepseek-v4-flash` and `deepseek-v4-pro`. They use the same context window, output limit and prices as the Chat entries. Their capabilities were measured on that endpoint: mid-conversation `system` is delivered, signed thinking is replayed, the two flash ids read images, and `deepseek-v4-pro` does not (`images: false`). Previously `anthropicMessages("deepseek-flash", { provider: "deepseek", baseUrl })` silently fell back to conservative defaults: no reasoning, no images, no prices and a 128k window. It now gets these entries, so the context window, the default `max_tokens` (the model's `maxOutputTokens`) and `costUsd` change for hosts that did not set them explicitly. A bare `{ provider: "deepseek", id }` on a `FetchLowering` you construct yourself still resolves to the Chat entry.

The `system_note` landing description in `ANTHROPIC_LOSS_MATRIX` now lists the full set of Claude models that accept mid-conversation system: Sonnet 5.5, Haiku 5.5 and Opus 5.5 were missing from the text. Behaviour is unchanged.
