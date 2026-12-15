---
"@reinsjs/brain": patch
---

The `handoff` receipt now ends with when the handoff is cancelled: "If the user sends a new message before the handoff takes effect, it is cancelled and this session continues; call handoff again if a fresh session is still the right move." The rule itself is unchanged (a user message after the receipt has always cancelled a handoff that had not happened yet, e.g. after a stop or when the user speaks while approving another call in the same batch), but the model was never told. Without it, the model often told the user that a new session would carry on with the work, when no new session was coming.
