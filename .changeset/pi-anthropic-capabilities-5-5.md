---
"@reinsjs/lowering-pi": patch
---

Anthropic capability inference now follows the current official support list, the same as `@reinsjs/lowering-fetch`: Sonnet 5.5 and Haiku 5.5 (and Opus 5.5 / Fable 5.2 / Mythos 5) accept mid-conversation `system` messages, so `system_note` events reach them as real system content instead of a framed user message; `taskBudget` is reported for the same families plus Opus 4.7. pi-ai's built-in table does not list the 5.5 generation yet, so declare those models through a `ModelDefinition` (or `anthropic(id, { baseUrl })`) and leave `midConversationSystem` unset to get the inferred value.

`core.tools_bound` events (kept by a custom projection) now have a declared `dropped` landing in `LOSS_MATRIX` instead of falling through to the generic "no general landing" branch.
