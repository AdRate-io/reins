---
"@reinsjs/tools-mcp": minor
---

Servers that only speak the 2026-07-28 revision of MCP now connect, over HTTP and stdio. The 2025 `initialize` handshake still goes first; only when the server explicitly rejects it does the client negotiate the newer revision, on a fresh connection. Servers that work today, including those that speak both, connect exactly as before. There is no new option.

- The outcome is remembered per connection, so a reconnect does not repeat the rejected handshake. If a server moves to the new revision while a connection is open, that connection is dropped and the next call reconnects; the failed `tools/call` is not resent.
- When a server needs additional input (elicitation and the like, still not supported), the model gets an error result it can act on and the run continues.
- Parameters a tool declares with `x-mcp-header` are sent as `Mcp-Param-*` headers on the first call, instead of after a rejected attempt.
- A server that keeps asking the client to retry one call is cut off after at most about twice `callTimeoutMs`.
