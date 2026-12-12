---
"@reinsjs/brain": minor
---

`sessions()` gets a fourth tool, `session_search({ query, cursor? })`, when the source has an optional `search` callback: the model can find which past session mentioned a literal value instead of reading them one by one. The host only returns hit positions (`{ hits: { sessionId, seq }[], sessions?, cursor?, incomplete? }`) for the sessions the asking session's owner may see; reins reads each record itself, checks `canRead` again for every other session before showing anything, and lists positions that no longer contain the text by seq only. The result says when the search did not reach the end instead of claiming there is no match. New option `searchHitsShown` (default 30, max 50) caps the hits shown per page. Without `search` nothing changes — same tools, same rules text, and a host tool named `session_search` does not collide.

`session_recall` now reads only the record it returns, except for tool calls and results (which still read the session to pair them); its output is unchanged.
