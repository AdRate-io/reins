---
"@reinsjs/adapter-tanstack-ai": patch
---

A replayable tool cut off by a stop now records the stop's "interrupted while this call was in progress" text instead of `Tool execution failed`, matching `runLoop`. A landing note that combines another note with the "moved after the tool results" note now joins them with an ASCII `; `.
