/**
 * 让一次异步工作与中止信号赛跑（BUG-261125-2）：runLoop 起步解析 Socket 静态贡献用。
 *
 * 为什么不只靠把 signal 传下去：第三方 Socket 的贡献函数不一定看 `SocketSetup.signal`，挂住不返回时 run 会一直等，
 * 停止要拖到它自己超时才生效。赛跑让中止立刻生效；输掉的那个 promise 不取消（取消不了），只接住它之后的 rejection，
 * 不留 unhandled rejection。
 *
 * 不从 loop/index.ts 导出：只给 runLoop 用，不进公开形状。
 */

/** 赛跑结果：`aborted` 为真时工作没做完（或没开始），值不可用 */
export type RaceAbortResult<T> = { aborted: false; value: T } | { aborted: true }

/**
 * signal 起步前已中止：不调用 `start`（中止检查在副作用之前），直接判中止。
 * 进行中中止：立即判中止，不等 `start` 的 promise。
 * `start` 失败：此刻 signal 已中止就判中止（失败多半就是被中止带出来的，如 MCP 请求被 signal 掐断），否则原样抛出。
 */
export async function raceAbort<T>(
  start: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<RaceAbortResult<T>> {
  if (signal === undefined) return { aborted: false, value: await start() }
  if (signal.aborted) return { aborted: true }
  let onAbort: (() => void) | undefined
  const aborted = new Promise<RaceAbortResult<T>>((resolve) => {
    onAbort = () => resolve({ aborted: true })
    signal.addEventListener("abort", onAbort, { once: true })
  })
  // 包一层 async：start 同步抛错也变成 rejection，走同一条判定
  const work = (async () => start())()
  // 输掉的一方之后 reject 也不能变成 unhandled rejection；赢的一方的 rejection 仍由下面的 await 收到
  work.catch(() => {})
  try {
    return await Promise.race([
      work.then((value): RaceAbortResult<T> => ({ aborted: false, value })),
      aborted,
    ])
  } catch (err) {
    if (signal.aborted) return { aborted: true }
    throw err
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
  }
}
