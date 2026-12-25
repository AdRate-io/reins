---
"@reinsjs/tools-mcp": minor
---

`mcpTools({ connectTimeoutMs })` sets how long one handshake request may take while connecting (default 60 000, as before). Raise it for stdio servers started with `npx -y some-package`, whose first start downloads the package. It covers the first connection, rebuilds after a drop and every `route` key; `tools/list` keeps its 60 seconds.

`close()` now cancels a handshake in progress instead of waiting for it to finish, so removing a server that never comes up is quick. A run or call waiting on that handshake gets an error.

Both `connectTimeoutMs` and `callTimeoutMs` must be positive and at most 2 147 483 647. A larger `callTimeoutMs` used to overflow the timer and time out every call at once; it now throws at construction.
