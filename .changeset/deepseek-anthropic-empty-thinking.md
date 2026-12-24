---
"@reinsjs/lowering-fetch": patch
---

Switching to DeepSeek's Anthropic-compatible endpoint in the middle of a tool exchange no longer fails. The endpoint answers 400 (`content[].thinking … must be passed back`) when a tool call issued by another model has no thinking block, for example when a host falls back to DeepSeek after its main model failed between a tool result and the answer. `deepseekAnthropic()` now puts an empty thinking block in front of tool calls that have none to replay. Other endpoints, including relays in front of DeepSeek, are unaffected.
