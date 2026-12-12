---
"@reinsjs/brain": minor
---

Two sessions editing the same memory file no longer silently overwrite each other. When the `MemoryStore` has `writeIf`, the memory tool's `str_replace`, `insert` and single-file `rename` write back only if the file is still what they read; otherwise the call fails with "The file … was changed or removed by another session after it was read; nothing was written. View it again and redo the edit." (a rename renames nothing and removes the copy it had just written), and no `memory_op` is recorded. `create`, single-file `delete` and directory-level `rename` / `delete` are unchanged. A store without `writeIf` — including a wrapper that forwards only `list` / `read` / `write` / `delete` — falls back to plain overwrites and `memory()` warns once. `MemoryFs` gains the matching optional `writeIf`, which `bindMemoryFs` provides when the store has it.
