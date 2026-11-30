---
"@reinsjs/server": minor
---

`createAgentHandler` caps the `POST` request body: new option `maxBodyBytes`, **16 MiB by default** (`DEFAULT_MAX_BODY_BYTES`). A larger body answers `413` with `{ error: "payload_too_large", message }` and is never parsed: a `Content-Length` over the limit is refused before any byte is read, and a body without one — or with one that understates it — is counted as it streams in and the read is cancelled once it passes the limit. Behaviour change: requests over 16 MiB that used to be accepted are now refused; pass a larger number, or `Infinity` to restore the old unlimited behaviour. The option must be a positive integer or `Infinity` (checked when the handler is created). Bodies within the limit are handled exactly as before, including the `400 request body is not valid JSON` answer. `createAgent({ handler: { maxBodyBytes } })` passes it through.

`nodeListener` (`@reinsjs/server/node`) now hands the request body to the handler as a stream instead of reading it all first, so the limit also bounds memory there: a request that declares or sends more than `maxBodyBytes` gets its `413` without the adapter buffering the whole body. A client that disconnects mid-upload now reaches the handler as a body read error (answered `400`, nobody is listening) instead of never calling the handler.
