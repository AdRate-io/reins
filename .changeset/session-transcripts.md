---
"@reinsjs/core": minor
"@reinsjs/brain": minor
"@reinsjs/server": patch
---

core: `transcriptOf(rows)` turns the raw rows of one session (as `EventLog.read` yields them) into conversation rows — user messages (author as recorded, with `provenance.source`), replies, one `tools` row per model turn (each call with full arguments, the `seq` of its result and a status: `ok`, `error` with the first line of the result, `denied`, `awaiting_approval`, `pending`), handoffs out and in, and run endings (error, stopped, paused). Thinking, other notes, compactions, operational and `ext.*` events are left out and media is only counted; an event that cannot be upgraded or has a malformed payload becomes an `unreadable` row instead of failing the session. New kinds may be added: keep a `default` branch. Also new: `isEventShell`, and the session id rule moved from `@reinsjs/server` into core as `SESSION_ID_RE`, `SESSION_ID_MAX` (256) and `isAddressableSessionId`.

brain: new opt-in module `sessions({ source })` lets an agent look back at its own past sessions with three tools — `session_list`, `session_read` (paged transcript) and `session_recall` (one record verbatim by `seq`, spilled results read from the `BlobStore`). Your `SessionSource` decides which sessions are the agent's: `list` and `canRead` receive the asking session's id, and only a literal `true` from `canRead` opens a session other than the current one — anything else, including a throw, reads as "no such session". Decide from the asking session's owner rather than from `principal`, and do not put authorization into the cursor (it comes back through the model). Results are untrusted; every free-text field is JSON-quoted so recorded text cannot pose as a transcript line. `renderTranscript` is exported for hosts that put past work in front of a model themselves. Options: `pageChars` (8000), `listLimit` (20), `warn`.

server: imports `SESSION_ID_RE` from core; request validation is unchanged.
