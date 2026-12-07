---
"@reinsjs/agent": minor
"@reinsjs/ui-agui": minor
---

agent: `asTool` records the task it writes into a child session as the parent model's words — `actor: "model"` (trust `model`) with `provenance: { source: SUBAGENT_TASK_SOURCE, ref: parentSessionId }` — instead of a user message from the user. `SUBAGENT_TASK_SOURCE` (`"subagent.task"`) is exported. What the child model sees is unchanged (lowerings only look at `trust: "untrusted"`); existing child sessions are not rewritten.

ui-agui: a user message not written by the user carries `metadata.reins.actor` (`"model"`, `"host"`, …) on its `TEXT_MESSAGE_START` and `TEXT_MESSAGE_END` frames. Messages from the user, including everything that arrives over HTTP, carry no `actor` and their frames are unchanged. If your client posts back the latest user message as `input`, skip messages that carry `actor`.
