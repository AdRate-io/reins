---
"@reinsjs/lowering-fetch": minor
"@reinsjs/lowering-pi": minor
---

Failed responses now say whether they are worth retrying (`LoweringOutcome.retryable`). `lowering-fetch`: a stream that ends before its finish event and an idle timeout are retryable on all three wire protocols; an error frame is mapped by its protocol error type (Anthropic `overloaded_error`, `rate_limit_error`, `api_error`, `timeout_error` → retryable; `invalid_request_error`, `authentication_error`, `permission_error` and the like → not; OpenAI-style `rate_limit_exceeded`, `server_error` → retryable; `insufficient_quota`, `invalid_api_key`, `context_length_exceeded` and the like → not); content-filter cut-offs and refusals are not retryable; anything else is left for core's fallback. Anthropic `api_error` frames are now retried, which they weren't before. `lowering-pi`: a pi-ai stream that ends before `done` / `error` is retryable, and so are pi-ai's own "stream ended before …" / "stream closed before …" errors (it raises them when the upstream stream ends early); other upstream errors passed through from pi-ai are left for core's fallback.

`lowering-pi`: a landing note that combines another note with the "moved after the tool results" note now joins them with an ASCII `; `.
