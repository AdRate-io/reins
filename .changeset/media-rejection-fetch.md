---
"@reinsjs/lowering-fetch": minor
---

Rejections caused by a request's images or size are now reported as `rejected: "media_limit" | "request_too_large" | "media_invalid"`, on `HttpError` and on the outcome of an `error` frame, so `runLoop` can take media out and ask again. For a damaged image, `rejectedMedia` carries the base64 of the images the provider pointed at (Claude and DeepSeek do, OpenAI does not), so only those are taken out. Recognized by the wording recorded from DeepSeek, Claude and OpenAI, also when a gateway wraps it in a 200 or a 5xx. Other errors are unchanged.
