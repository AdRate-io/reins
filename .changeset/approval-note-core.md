---
"@reinsjs/core": minor
---

**Behavior change:** after a call the host approved (through `decisions`) actually runs, the loop now adds a model-visible note right after its result, in the same write: `This "send_email" call ran after it was approved by u-wang.` Until now the model saw only "call → result", the same as a call that never needed approval, and when asked who approved it, it usually said nobody had and apologised.

- New `LoopConfig.announceApprovals` (default on). With it off, the note is not written; `approval_decision` is recorded as before. It only affects calls run afterwards — notes already in the log stay visible.
- The note is a `core.system_note` (`kind: "host"`, `actor: "host"`, `parentId` = the call) with `meta.approval: { toolCallId, by }` (the raw `by`, never sent to the model). After an approved resume there is one more event than before, so `lastSeq` and event counts shift by one per approved call. If your UI shows `system_note` events, you can recognise this one by `meta.approval`.
- `by` is shown to the model only when it looks like an identifier: it starts with a letter or digit and has only letters, digits and `._@:+-`, at most 32 characters. Anything else gives the note without a name (`…call ran after it was approved.`). Don't put a value you need to hide from the model in `by`.
- Only calls that started running get the note (success, a thrown error, an `afterTool` failure, or being cut off mid-run). Denied calls, expired approvals, blocked or unknown tools, invalid arguments, client tools and "outcome unknown" results don't. The TanStack adapter does not write it (its approvals carry no approver).

New `utcMinuteOf`, `presentUserMessage` and `PresentUserMessageOptions`: user messages now get the time they entered the conversation in front of them (see the `@reinsjs/lowering-fetch` / `@reinsjs/lowering-pi` entries). A lowering of your own that renders user messages should call `presentUserMessage` instead of `presentParts` to show it.
