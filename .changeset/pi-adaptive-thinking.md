---
"@reinsjs/lowering-pi": minor
---

`anthropic("claude-sonnet-5-6", { apiKey, baseUrl })` works with the default options. Newer Claude models reject the token-budget form of thinking, which was sent to every model reached through `baseUrl`, so the first message failed with a 400. The form is now chosen by model id (adaptive for Opus 4.7 and later and for all Claude 5 models). If a gateway renames the model, set the new `adaptiveThinking` option (also on `ModelDefinition`).
