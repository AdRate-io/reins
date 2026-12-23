---
"@reinsjs/core": minor
"@reinsjs/lowering-fetch": minor
"@reinsjs/lowering-pi": minor
"@reinsjs/adapter-tanstack-ai": minor
---

Sessions on Claude 5.6 and Fable 5.2 no longer fail after their history changes. These models answer 400 to a thinking block when the system prompt, the tools or any earlier message differs from when it was produced, so compaction, truncation, removed media, an edited system prompt or a new tool ended the session for good. Thinking events now record a digest of the history they came from, and blocks that no longer match are left out of the request and declared as dropped. Text, tool calls and results are still sent. It applies to Claude 5.5 and later; thinking logged by earlier versions has no digest and is left out once on those models. If your gateway renames the model, set `bindsThinkingToHistory` (fetch: under `anthropic`; pi: next to `baseUrl`).
