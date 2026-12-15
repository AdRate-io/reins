---
"@reinsjs/server": patch
---

`routeBySession` forwards the request body's original bytes (an invalid UTF-8 body no longer grows when re-encoded) and drops the old `content-length` / `transfer-encoding` headers. It hands `handlerFor` only a session id that passes the handler's own check (`SESSION_ID_RE`); an empty, non-ASCII or non-string `sessionId` arrives as `undefined`. Ids such as `__proto__` are valid and passed through — look them up in a `Map` or with `Object.hasOwn`.
