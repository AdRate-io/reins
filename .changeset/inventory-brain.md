---
"@reinsjs/brain": minor
---

**Breaking:** `budget()`'s default pause code now says whether resuming clears it. Only per-run limits hit (`totalTokens`, `turns`, `toolCalls`, `wallMs`) → `"reins.budget"` (`BUDGET_PAUSE_CODE`), as before; `contextTokens` among the limits hit → `"reins.budget_context"` (new `BUDGET_CONTEXT_PAUSE_CODE`), since resuming does not reset it. If you treated `reins.budget` as "context too large", check for the new code. A `code` function you pass still wins.

A branch that hit a per-run limit is reported to the main session as exactly that: the limit caps each run, the branch did not fail, `branch_send` continues it with a fresh run budget, which time this is on the task, and — if the model continues it — that it should cc the user (an FYI, not a request for approval). `BranchReply` for such a pause carries `budgetPauses` (how many per-run-limit pauses since the branch's task, this one included). Other pause codes keep the short `paused (<reason>)` notice. To have a person decide instead, hold back replies with `code === BUDGET_PAUSE_CODE` in your delivery hook.

`approval()`'s standing rules no longer say "Do not repeat the call while it is waiting" (the run pauses while a call waits, so the model is never asked then), and `ttlMs` no longer appends an expiry rule: `APPROVAL_EXPIRY_RULE` is removed. The expired-approval result still tells the model it may call again. The system prompt of every agent with `approval()` changes; a resume checked against the whole config hash (not the narrower model and pending-tool digests) reports a config drift once.

A rule that throws is denied with `policy <id> threw while being evaluated and is treated as a denial` — the exception message no longer reaches the model (it still goes to `onError` / the warning).

`renderTranscript` says who stopped a run (`run stopped by the user`, `… by the parent session`, `… together with the parent session`, `… (closing calls left by an interrupted run)`); `session_search` answers a malformed page from your source with `SEARCH_MALFORMED_TEXT` instead of "try again later"; a pin carried across a handoff keeps its `trust`. New export `compactRules({ force, recall })` gives the default compact rules for a given setup (`COMPACT_RULES` is the default combination; the text is unchanged).
