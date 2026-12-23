---
"@reinsjs/core": patch
"@reinsjs/lowering-fetch": patch
"@reinsjs/lowering-pi": patch
"@reinsjs/adapter-tanstack-ai": patch
---

An image with the wrong type label is sent with the right one. Claude rejects a PNG labelled `image/jpeg`, and since the log only grows, that one image failed every later request. The type is now read from the first bytes (new `sniffImageMime` in core) when the request is built; the log is not changed, and images whose bytes are not recognized go out as before.
