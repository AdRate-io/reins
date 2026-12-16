---
"@reinsjs/adapter-tanstack-ai": minor
---

**Behavior change:** every user message now starts with the time it entered the conversation, `[2026-12-13 10:00 UTC] `, taken from the event's `at` and placed outside any trust frame. Without it, a message sent five minutes later and one sent three days later looked exactly the same to the model, so it answered from three-day-old tool results as if they were current. New option `messageTimes` (default on, on `reinsMiddleware` and `toModelMessages`); `false` drops it. A message with no content gets no time.

After upgrading, the first request of an existing session misses the prompt cache from its first user message on (the system prompt and tool list still hit); later requests hit as usual.
