---
"@reinsjs/core": minor
---

`MemoryStore` gains an optional `writeIf(path, expected, content)`: a compare-and-set that writes `content` (or deletes the file when `content` is `null`) only while the file still holds `expected` (`null` means missing; `""` means present and empty) and returns whether it did. `InMemoryMemoryStore` implements it. The `MemoryStore` conformance suite in `@reinsjs/core/testing` has a new `writeIf` group (it runs only when the store has the method), including two concurrent calls with the same `expected`, of which exactly one may succeed. Stores without the method keep working.
