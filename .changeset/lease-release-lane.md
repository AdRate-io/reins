---
"@reinsjs/server": patch
---

`leasedRunRegistry`: a late lease release from a finished run can no longer delete the lease of the next run on the same session. Previously, if two requests for a session both waited for an earlier release and one of them ran to completion while the other was still acquiring, the finished run's release could land afterwards and remove the lease, and the next heartbeat would abort the running run as `paused(host)`. Lease acquisition and release for a session now go through one queue per instance, and a release that finds a newer run for the session already registered is skipped. Lease storage calls are now bounded by `ttlMs`: a release that hangs is reported through `warn` like other release failures (by then the lease has expired) and later requests for the session go ahead; an acquire that hangs fails that request with an error, as when the store is unavailable, instead of blocking it — and every later request for the session — indefinitely.
