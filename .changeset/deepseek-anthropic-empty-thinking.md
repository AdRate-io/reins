---
"@reinsjs/core": minor
"@reinsjs/lowering-fetch": patch
"@reinsjs/lowering-pi": patch
---

Switching to DeepSeek's Anthropic-compatible endpoint in the middle of a tool exchange no longer fails. The endpoint answers 400 (`content[].thinking … must be passed back`) when an assistant message in the current exchange has no thinking block and the tool call was issued by another model, for example when a host falls back to DeepSeek after its main model failed between a tool result and the answer. On `https://api.deepseek.com`, both `@reinsjs/lowering-fetch` and `@reinsjs/lowering-pi` now put an empty thinking block in front of every assistant message that has none. Existing sessions on this endpoint that contain such messages miss the prompt cache once. Other endpoints, including relays in front of DeepSeek, are unaffected. `@reinsjs/core` exports the two address checks the layers share (`isDeepSeekOfficialBase`, `requiresThinkingInHistory`).
