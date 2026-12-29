---
"@reinsjs/lowering-fetch": minor
"@reinsjs/adapter-tanstack-ai": patch
---

Models that finish their thinking without a signature can now see it on the next step. Qwen on the Anthropic protocol returns `signature: ""` on every complete thinking block, and lowering-fetch used to treat that like a broken stream and drop it, so between tool calls the model lost what it had just worked out. Declare `anthropic: { acceptsUnsignedThinking: true }` for such a model and those blocks go back exactly as received.

- Off by default, and without it requests are byte-identical to before. Turn it on per model after checking that the upstream accepts an empty signature: one that verifies signatures answers 400, and since the history is replayed every time the session would keep failing. Measured through one gateway with `qwen4-max` and `qwen3.8-flash`.
- Thinking cut off by a broken stream or a stop, thinking from another model, and a turn that holds nothing but unsigned thinking are still not sent.
- `replay.thinkingSignature` is now `""` for a thinking block the provider finished without a signature, whether or not the model declares the option. Thinking logged before this release has no such record and stays out.
- Context grows faster once it is on: the thinking of every step stays in the request. Turn it on in the same deploy as this upgrade if you can. Turned on later, thinking recorded in between joins the next request all at once: the prompt cache misses once, and that one request is larger than the estimate, which matters only to a session already close to its window.
- The TanStack adapter treats an empty signature as no signature.
