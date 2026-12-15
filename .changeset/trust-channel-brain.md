---
"@reinsjs/brain": minor
---

**Breaking:** branch messages are split by author (wording unchanged, square brackets dropped).

- A branch reply is now up to three parts: the framework notice (`trust: "system"`, e.g. `Reply from branch "<id>":`), the branch's own words (the event's trust, untrusted), and a truncation note (system). A reply without branch words is a system event. To recognise branch replies, match `provenance.source === "fork.reply"`, not `trust === "untrusted"`.
- Branch tasks (`fork`, `delegate`) and `branch_send` messages are two parts: the opening line (`trust: "system"`) and the model's text; the event's trust is `model`, so the branch sees them in a relayed frame. Logs written before this release still match for retries and collisions. `BranchDispatch.draft` for `branch_send` changes shape accordingly.
- `fork`, `delegate`, `branch_send` and `branch_stop` declare `resultTrust: "system"`; `branch_stop` puts the branch's last words in a separate untrusted part.
- `recall` and `session_recall` headers name who wrote a recalled user message (e.g. `host("fork.reply")`) instead of calling every one a user message.
- Tool names, tool call ids and branch / session ids echoed in framework text are JSON-quoted (`haltedText`, approval denials).
- `lastVisibleUserMessage` returns `{ eventId, text }`; `handoff()` passes the id as `triggerEventId`, so a reused trigger message keeps its author and per-part trust.
