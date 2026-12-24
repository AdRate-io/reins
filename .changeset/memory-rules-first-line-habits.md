---
"@reinsjs/brain": patch
---

The built-in rules of `memory()` teach the model to write memories that are more useful later. Only the prompt text changes.

- **First lines (with `index`).** A longer file shows only its first line in the index. The rules used to ask for a line that "says what the file is about", and models wrote titles such as "Project conventions". They now ask for a line that is useful on its own: the conclusion, or what is inside and when to open it. In tests with six facts noted during a longer task (Chinese), the index showed about 4 of them, up from fewer than 1, on both DeepSeek and Claude Sonnet 5.6; in English on DeepSeek the gain was small (2.6 instead of 2.3). Existing files keep their first line, also when the model adds to them.
- **Working habits (with and without `index`).** A one-time request ("just three lines this time") was often stored as a standing preference without a word to the user. The model is now asked to judge whether it holds beyond the task, to note the user's words and the situation, and to tell them in its reply, giving them a chance to correct it. Expect a sentence such as "I noted that you prefer…" in replies; Claude usually adds an invitation to correct it, DeepSeek often just says what it noted. One-time requests can still be over-applied, but the user has been told.

If you pass your own `rules` or use `readOnly`, nothing changes. The system prompt is different, so running sessions miss the prompt cache once.
