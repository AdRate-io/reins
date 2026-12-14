---
"@reinsjs/brain": minor
---

**Breaking rename:** `forks()` is now `branches()`. Now that a branch may be a fresh agent rather than a copy of the model, the names say what things are. Stored values are unchanged (`fork.task`, `fork.message`, `fork.reply`), and `fork_send` calls already in a session's log are still recognised by `branchMessagesOf` and by `branch_send` / `branch_stop` when they look up a branch.

| before | now |
| --- | --- |
| `forks({ dispatch })`, socket `forks`, warnings `[reins/forks]` | `branches({ dispatch })`, socket `branches`, `[reins/branches]` |
| `fork_send` tool, `FORK_SEND_TOOL_NAME` | `branch_send`, `BRANCH_SEND_TOOL_NAME` |
| `ForksOptions`, `ForkDispatch`, `ForkDispatch.forkToolCallId` | `BranchesOptions`, `BranchDispatch`, `BranchDispatch.startToolCallId` |
| `forkTaskOf`, `forkMessagesOf` | `branchTaskOf`, `branchMessagesOf` |
| `FORK_TASK_SOURCE`, `FORK_MESSAGE_SOURCE`, `FORK_REPLY_SOURCE` | `BRANCH_TASK_SOURCE`, `BRANCH_MESSAGE_SOURCE`, `BRANCH_REPLY_SOURCE` |

Let sessions settle before upgrading: a `fork_send` call still pending when the new version resumes is closed as not executed ("Tool not available on resume").

New in `branches()`:

- `kinds` adds a `delegate({ task, to })` tool: hand a task to a fresh agent of one of your kinds (up to 8, each described in one line — what it carries, what it can't see). The branch session starts with the task only (`payload.meta.delegateKind`); `dispatch` gets `agentKind` and `atSeq: 0`, and `branchTaskOf` returns `agentKind`. Branch messages carry `agentKind` too.
- `stop` adds a `branch_stop({ branch, note? })` tool: the model stops a branch it started. Your `stop` starts the stop with `by: "parent"` and returns at once (`agentFor(kind).stop(...)` with the server handler); `branches()` waits up to `stopWaitMs` (default 10 s) for `settled` and puts the outcome in the tool result, or says the stop was requested and calls your `afterLate` once the branch settles, where you record the reply without waking the main session.
- `branchReplyDraft` words a stop by who did it (`reply.stoppedBy`, now any core `StopBy`): the user (now adds "The user's intent may have changed; confirm it with the user before continuing." — without it one model family redid the stopped branch's work itself about a third of the time once more tools were bound — and still says nothing about resuming), the host (unchanged), the main session (`branch_stop`), or together with the main session (`cascade`: says it did not fail and that `branch_send` resumes it).
- `branchApprovalCommentsOf(rows)` and `approvalCommentDraft(branch, comment, { who? })` pass a comment the approver wrote on a branch's approval card to the main session (`source: "fork.approval_comment"`, `trust: "principal"`), saying the branch received it and is handling it.
- The README recipe now covers agents per kind sharing one store and slot registry, routing a branch's HTTP requests to its kind (`routeByKind`), `branch_stop`, stopping branches with the main session through the server's `onStop` (`cascadeStop`), and approval comments.

`memory({ readOnly: true })` makes the whole memory read-only: the tool offers only `view` with its own description and schema, other commands are refused without touching the store, the rules say it is read-only, the tool is replayable, and the missing-`writeIf` warning is not raised.
