---
"@reinsjs/brain": minor
---

New opt-in module `clock()`: a `current_time` tool the model calls when a task depends on today's date. It returns the current UTC time and, for each IANA time zone the model passes (`timeZones`, up to 10), the local date, weekday, time and UTC offset there; each line starts with the name the model passed, and an unknown zone gets a line saying so rather than an error. The model picks the time zone (for example an ad account's, learned from your tools); `defaultTimeZone` adds one zone when it passes none, and `now` lets you share a clock with the loop. Nothing is injected into the system prompt, so installing it leaves the prompt and its cache unchanged. Offsets are computed from the formatted local time rather than read from ICU's `longOffset` name, so the output is identical on Node, Bun, Deno, workerd and Vercel Edge (zero offset is written `GMT+00:00`).
