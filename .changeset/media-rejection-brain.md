---
"@reinsjs/brain": patch
---

After media was taken out of the view because the provider rejected it, the `perception()` note no longer claims that everything above is verbatim: it adds the exception, and `PerceptionReading` has a new `mediaOmitted` flag. Without such an event the note is unchanged. The default `compact()` rules gain one sentence on bringing omitted media back with `recall`, so the system prompt changes and the prompt cache misses once after upgrading.
