---
"@reinsjs/lowering-fetch": minor
"@reinsjs/lowering-pi": minor
---

**Breaking:** a `system_note` sent in the `system` / `developer` role now carries the same `<system_note kind="…">` tag as one sent in the user position. Before, only the body went out and the kind was lost, so a pin the host wrote was a bare system message the model could not recognise as a pin. The tag is the note's category; the role only says how it travels. It stays when `trustMarkers` is `false` (it is not a trust frame), and landings are still `exact`. Which notes get the system role does not change.

On upstreams that accept mid-conversation system, everything the host or the framework writes as a system-trusted note (host notes, host pins, tool-list change notes, perception readings, `by: "host"` handoff summaries) gains the tag, and the prompt-cache prefix after the first such note is invalidated once.
