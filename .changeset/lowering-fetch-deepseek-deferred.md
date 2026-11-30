---
"@reinsjs/lowering-fetch": minor
---

`capabilities.deferredTools` now defaults to on for `provider: "deepseek"` at DeepSeek's own Anthropic-compatible endpoint (`baseUrl` on `https://api.deepseek.com`). DeepSeek ignored `defer_loading` when this was first measured; it now honours both `defer_loading` and `tool_reference`, so `lazyTools()` sends the whole tool list with menu tools deferred and loading a tool no longer changes `tools` (measured with deepseek-flash: 96.8% cache hit from the second request on, against 87.8% for the filtered path on the Chat line). Other Anthropic-protocol endpoints, including relays in front of DeepSeek, stay off by default; `anthropic: { deferredTools: false }` restores the previous behaviour.
