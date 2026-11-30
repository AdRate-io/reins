---
"@reinsjs/core": minor
"@reinsjs/adapter-tanstack-ai": patch
---

A tool whose `needsApproval` function throws now gets the fixed result `APPROVAL_CHECK_FAILED_TEXT` ("Approval check failed: the host's approval check errored for this call, so it was not executed.") instead of `Approval check failed: <exception message>`. The exception text can carry internal details (connection strings, table names) and gave the model nothing to act on; it is still recorded in the model-invisible `core.error` (`detail.phase: "needsApproval"`). Same in `runLoop` and the TanStack AI adapter. Hosts that matched on the old prefix keep working; hosts that parsed the exception out of the result should read the `core.error` instead.

When a run is aborted while it is still resolving socket contributions (for example a lost lease or a dropped connection while a resume waits on an MCP `tools/list`), its `run_paused` now carries forward the previous pause's signed state and `awaiting` list if the pending calls are unchanged, instead of signing a fresh state from the host tools alone. Resuming from the latest state (including the one a replay hands back) therefore works as before rather than failing with `config_mismatch`.
