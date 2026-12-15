---
"@reinsjs/adapter-tanstack-ai": minor
---

**Breaking:** message conversion follows the trust channel in `@reinsjs/core` (same looks as the lowerings); `framedSystemNote` is core's `systemNoteFrame` re-exported; `toTanstackContent` joins text parts with `"\n"` (was `"\n\n"`).

Tool results now have two exits: tool output goes through core `settleToolOutput` (including `toModelOutput` output), and everything the adapter writes itself is framework text with system trust. Approval denials match `runLoop` exactly — `Approval denied` (system) or `Approval denied: <reason>` (principal), no longer prefixed with `Tool call blocked:`. A refusal of edited arguments keeps the client-supplied raw arguments in a separate untrusted part. A tool the engine does not know lands as `Unknown tool: "<name>"`. `ReinsMiddlewareOptions.newId` must carry unpredictable randomness in production.
