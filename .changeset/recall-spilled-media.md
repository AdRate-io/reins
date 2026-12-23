---
"@reinsjs/brain": patch
---

`recall({ seq, media })` returns an image from a tool result whose text was spilled. Only the text goes to the blob, so neither `recall` nor `fetch_blob` could bring the image back before; the pointer now says how to get it.
