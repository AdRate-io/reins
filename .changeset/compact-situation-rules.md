---
"@reinsjs/core": minor
"@reinsjs/brain": minor
---

`compact()`: new rules that describe the situation instead of giving orders, no more `keep`, and the model can bring back its own replies. **Upgrade both packages together**: `@reinsjs/brain` depends on this exact `@reinsjs/core`, so a host that also depends on core directly and upgrades only brain ends up with two copies, and the old one does not provide `socketNames`.

- **The list under a summary now covers the conversation, not just the user's side**: every folded user message plus the model's reply right before it, oldest first. `recall({ seq })` accepts any of the model's own text as well (thinking is still refused). When a user had accepted an approach with "go with the second one", the approach itself used to be unreachable after a compaction: 0 of 15 runs followed it before, 15 of 15 now.
- **The rules, both tool descriptions, their parameters, the list heading and the result text are rewritten.** They follow what is actually installed: no usage readings are mentioned without `perception()`, no mechanical cutting without a threshold fallback, no bringing back with `recall: false`, no list with `manifest: false`. The system prompt and tool table therefore change: a live session misses its prompt cache once, and a session paused for approval follows the usual configuration-drift rules when it resumes.
- **`keep` is gone from the `compact` parameters.** It promised facts would "survive verbatim", but was only appended to the summary and folded again by the next compaction. If a model still sends it, whatever the summary does not already contain is added below the summary, so nothing is lost. If you write your own compaction rules, drop the sentences that ask the model to fill `keep`.
- `@reinsjs/core`: `SocketSetup.socketNames` lists every named socket of the run, including ones registered later. It is required, which only affects code that builds a `SocketSetup` itself (tests, mostly).
- **Breaking** in `@reinsjs/brain`:
  - `manifest.userText` is removed; the conversation is always listed in full. `manifest: false` still turns both lists off.
  - `compactRules()` and `compactToolDescription()` take `manifest` (boolean) instead of `userText`; `compactRules()` also takes `perception`. `recallToolDescription()` is replaced by the constant `RECALL_TOOL_DESCRIPTION`, and `recallTool()` takes no argument.
  - `foldedUserMessages`, `renderFoldedUserMessages`, `FoldedUserMessage` and `USER_MANIFEST_HEADING(_NO_RECALL)` become `foldedConversation`, `renderFoldedConversation`, `FoldedMessage` and `CONVERSATION_HEADING(_NO_RECALL)`.
  - Removed: `MEDIA_MANIFEST_HEADING(_NO_RECALL)`, `DEFAULT_MANIFEST_USER_TEXT`, `COMPACT_REQUEST_RULE(_NO_FALLBACK)`, `compactRecallRule`, `compactNoRecallRule`, `COMPACT_RECALL_RULE`, `COMPACT_NO_RECALL_RULE`. The rules are now whole paragraphs and can no longer be assembled line by line.
  - `CompactArgs.keep` is removed; in `CompactPlan`, and in the arguments of `renderCompactionSummary`, `media` and `users` are merged into `messages`.
- Existing logs read as before; summaries already written are not rewritten.
