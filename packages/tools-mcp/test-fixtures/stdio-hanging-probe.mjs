// 测试用 stdio 进程：拒绝 `initialize`，对其它请求一律不回应——协商探测会挂住。argv[3] 是 "silent" 时连 `initialize` 也不回应。
// 每次启动把自己的 pid、收到的方法名各追加一行到 argv[2] 指的文件，测试据此查残留子进程。
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const record = (line) => appendFileSync(process.argv[2], `${line}\n`)
record(`pid ${process.pid}`)
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line)
  record(`method ${method}`)
  if (method !== "initialize" || process.argv[3] === "silent") continue
  const error = { code: -32022, message: "Unsupported protocol version" }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error })}\n`)
}
