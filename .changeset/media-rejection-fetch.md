---
"@reinsjs/lowering-fetch": minor
---

Rejections caused by a request's images or size are now reported as `rejected: "media_limit" | "request_too_large"`, on `HttpError` and on the outcome of an `error` frame, so `runLoop` can take media out and ask again. Recognized by the wording recorded from DeepSeek, Claude and OpenAI, also when a gateway wraps it in a 200 or a 5xx. Other errors are unchanged.
