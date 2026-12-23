// 测试用 stdio MCP 服务器：只收 2026-07-28 版协议（`initialize` 会被 -32022 拒绝）。一个 echo 工具。
import { McpServer } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { z } from "zod"

serveStdio(
  () => {
    const server = new McpServer({ name: "stdio-modern-fixture", version: "0.0.0" })
    server.registerTool(
      "echo",
      { description: "echo", inputSchema: { text: z.string() } },
      async ({ text }) => ({
        content: [{ type: "text", text: `modern-stdio:${text}` }],
      }),
    )
    return server
  },
  { legacy: "reject" },
)
