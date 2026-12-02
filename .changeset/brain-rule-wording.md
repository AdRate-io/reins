---
"@reinsjs/brain": patch
---

brain: tighten the wording of the built-in rules and status notes. The model's own `compact` is "fold" and the harness's mechanical fallback is now consistently "cut" (the perception note and the first compaction request used to say the harness "folds", which reads as if it compacts on the model's behalf); the last compact rule now says the fallback writes no summary, only a list of what was removed. The "check your pins before compacting" reminder lives only in the pins rules (and no longer claims folded results are reachable only through `recall`, which is wrong under `compact({ recall: false })`). The approval rules get a `## Tool permissions` heading like the other modules, and the memory rule now says the session may end at any moment rather than that the context may be reset. The rules sit in the system prompt, so hosts using the default rules will see one prompt-cache miss after upgrading.
