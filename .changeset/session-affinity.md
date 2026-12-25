---
"@reinsjs/lowering-fetch": minor
---

Requests to Zhipu's own endpoint (`https://open.bigmodel.cn…`) now carry a stable `X-Session-Id`, on all three protocols. Without it the provider's prompt cache hits only now and then (12 of 36 follow-up requests on Chat Completions, 20 of 20 with it). A forked session shares its parent's key, so its first request hits the cache too. The request body is unchanged, and so is everything sent to other providers.

The new `sessionAffinityHeader` option names the header for other endpoints, or turns it off with `false`. A header of the same name that you set yourself wins.

Upgrade `@reinsjs/core` together with this package: the key comes from `rootEventId`, which only the new core passes. With an older core no key is sent.
