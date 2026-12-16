---
"@reinsjs/brain": minor
---

`recall` and `session_recall` now say when a recalled user message was sent: `[Recalled user message seq 12, sent at 2026-12-13 10:00 UTC. Original content follows verbatim.]` (for `session_recall`, after `from session "<id>"`). The lowerings put that time in front of every user message; once a message is folded away by compaction its time went with it, and recalling it now brings both back. Headers for tool results, replies and handoffs are unchanged.
