---
"@reinsjs/brain": patch
---

After media was taken out of the view because the provider rejected it, the `perception()` note no longer claims that everything above is verbatim: it adds the exception, and `PerceptionReading` has a new `mediaOmitted` flag. Without such an event the note is unchanged. `recall` takes an optional `media` (1 = the first): it brings back just that image, video or audio instead of the whole message. Without it, asking for one picture out of fifteen brought all fifteen back and got the request rejected again. The default `compact()` rules explain this, so the system prompt changes and the prompt cache misses once after upgrading.
