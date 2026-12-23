---
"@reinsjs/adapter-tanstack-ai": patch
"@reinsjs/ui-agui": patch
"@reinsjs/lowering-pi": patch
---

Know the new `core.media_omitted` event. The TanStack AI adapter shows the model the same placeholders `runLoop` does (it does not retry a rejected request itself); AG-UI maps the event to `CUSTOM`; the pi lowering does not send it.
