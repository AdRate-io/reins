---
"@reinsjs/brain": minor
---

`memory()` rules are rewritten and the part about what to record can be swapped.

- **New built-in rules.** They now describe the model's situation instead of giving it orders. With progress kept in a project document, the old rules made the model copy it into memory as well (with `index: true`: DeepSeek 16 of 20 runs, Claude Sonnet 5.6 10 of 10); with the new ones neither did. Without the index, DeepSeek did so in 1 of 20. The read-only rules are reworded to match.
- **`memory({ guidance })`** replaces only the part about what is worth keeping: a string for your own text, `false` to leave it out. How memory and the index work stays maintained by this package, and so does one line about secrets. It cannot be combined with `rules` or `readOnly`. `memoryRules({ index, guidance })` and `MEMORY_GUIDANCE` are exported.
- **The index lists every file by its first line**, whatever its length. It used to show short files in full. A file with more than its first line now has to be opened before the model can overwrite it.
- **Compaction resets what counts as seen.** A memory file the model viewed or wrote before a compaction no longer counts as seen afterwards, because its text is out of view: the first `create` over it, `insert` below line 0 or `delete` is refused with the current content attached, and the retry goes through. Before, the model could rewrite the file from what it remembered and lose the rest.

**Breaking:** `index.fullFileTokens`, `MemoryIndexLimits.fullFileTokens` and `DEFAULT_MEMORY_INDEX_FULL_FILE_TOKENS` are removed; delete the option. If you pass your own `rules` with `index`, check whether they say short files are shown in full, and correct that.

The system prompt changes for sessions using the built-in rules, so each one misses the prompt cache once after upgrading.
