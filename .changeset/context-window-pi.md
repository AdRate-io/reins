---
"@reinsjs/lowering-pi": minor
---

`contextWindow` works without `baseUrl`: it overrides the window reins works with (pi-ai's built-in table otherwise), so you can cap how large a request gets on official endpoints too. `new PiAiLowering({ contextWindow: (model) => … })` does the same per model. It does not change the request sent through pi-ai. An invalid `contextWindow` (not a positive finite number) now throws when the model is created, with or without `baseUrl`, instead of when a run starts.
