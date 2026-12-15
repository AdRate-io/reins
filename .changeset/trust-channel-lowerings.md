---
"@reinsjs/lowering-fetch": minor
"@reinsjs/lowering-pi": minor
---

**Breaking:** what the model sees now follows the trust channel in `@reinsjs/core` (`presentParts` and friends) on every line.

- Untrusted and model-written text sit in id-suffixed frames (`<untrusted-XXXXXXXX …>`, `<relayed-XXXXXXXX …>`); a closing tag of the content's own frame is escaped and recorded as lossy (`FRAME_ESCAPED_NOTE`). The bare `</untrusted` is no longer escaped — it cannot close a suffixed frame.
- A `system_note` goes out in the system role only when it is system-trusted (and the model takes mid-conversation system, and it is not a directive). Model-written pins and handoff summaries, and the untrusted memory index, now go in the user position inside `<system_note kind="…">`, recorded lossy with `NOT_SYSTEM_TRUSTED_NOTE`.
- Tool results are presented where they finally land: text moved next to an Anthropic native `tool_reference`, and Chat's lifted tool images, are framed as user-position content.
- Chat: an all-text user message is sent as one string (parts joined with `"\n"`); a user message that is empty after framing is not sent (`dropped`). Responses: when grouping text before images moves a frame's closing tag ahead of an image, the landing is lossy.
- `trustMarkers: false` now turns off every trust frame (untrusted, relayed, the user-position `<system_note>`); the outer `<system_note kind>` of a note moved to the user role stays.
- lowering-pi: `framedSystemNote` is now core's `systemNoteFrame` re-exported; a user message with nothing left after framing is not sent and is recorded `dropped` (it was recorded `exact` while pi-ai dropped it). lowering-fetch: `ESCAPED_NOTE` is replaced by core's `FRAME_ESCAPED_NOTE`, and `IrItem` changed shape.
