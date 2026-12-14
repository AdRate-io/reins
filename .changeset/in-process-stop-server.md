---
"@reinsjs/server": minor
---

In-process stop and a stop hook.

- `handler.stop({ sessionId, by, principal?, request?, waitUntil? })` stops a session from your own code, with the same handling as an HTTP stop, and says who stopped it (`by`: `"user"`, `"host"`, `"parent"` or `"cascade"`; an HTTP stop is always `"user"`). It returns `{ status: "stopping" | "idle", settled }` — `settled` resolves once the stopped slot (or the slot that closes pending calls) has finished, and never rejects — or `{ status: "busy", reason: "other_instance" | "unavailable" }` when the session is held by another instance or the stop could not be taken. Don't await `settled` inside the stopped session's own `onEvent`. `AgentHandlerWithSubmit` gains this method, so hand-written implementations or mocks of that type need it too.
- `onStop({ sessionId, by, status, principal })` is called once for every accepted stop (an HTTP stop after authorization, or `handler.stop()`), whether or not the session was running — use it to stop the branches a session started. It is not awaited; a returned promise goes to `waitUntil`; throwing only warns.
- A session that has never run but has unanswered input (a delegated branch whose first run hasn't started) is now recorded as stopped when stopped, so a later retry of its start only records instead of running it. Sessions that already ended (done, error, handoff, a budget pause) are unaffected.
- `routeBySession(handlerFor, { maxBodyBytes? })` serves several handlers behind one endpoint (a main agent and agents per kind) by the request's `sessionId`: from the URL for `GET`, from the body for `POST` — read under the same size limit as the handler (`413` past it), since routing runs before authorization.
- HTTP stop responses are unchanged. `EventObserverInput.origin` for the slot a `handler.stop()` opens to close pending calls is `"submit"`.
