---
"@reinsjs/brain": minor
---

`branches({ models })`: let the model pick which model runs a delegated task. Give aliases with a one-line description next to `kinds`, and `delegate` gets an optional `model`; leaving it out keeps the kind's own model. The alias is written on the branch's task (`payload.meta.delegateModel`) and reaches the host as `model` in `dispatch` (start and message) and `stop`, and from `branchTaskOf`, so a branch stays on the model it was opened with across messages, stops and restarts, even after the alias is taken off the list. `fork` takes no model: a fork is the model itself with this conversation.

Without `models` nothing changes: tool definition, rules and result texts are the same. If you copied the README wiring, you need the new version only when you turn `models` on: agents are then looked up by kind *and* model (`agentFor(kind, model)`, `routeByKind(agentFor, branchOf)`), because a branch's run state is signed with that definition.

The recipe also gains `recoverBranches`, which recovers each branch on its own at boot so one failure no longer stops the rest, and `branchDispatch` now looks up the agent before registering the branch. Both are worth taking even without `models`.
