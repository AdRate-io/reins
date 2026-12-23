---
"@reinsjs/lowering-fetch": patch
---

OpenAI Responses: the reason for a rejected request is no longer lost. The official endpoint answers an invalid streaming request with status 200 and an `error` event whose details are nested under `error`; the parser read the top level, so the run ended with an empty `error: `. The provider's message is now reported, transient errors sent this way are retried, and rejected images are recognized.
