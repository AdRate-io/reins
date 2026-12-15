/**
 * 跨进程 run 登记表（D4，2026-09-14）：在进程内登记表外面套一层 `RunLease` 租约。
 *
 *   create ── 本进程已有 → 409 ──▶ lease.acquire(sessionId, owner, ttl) ── false → 409（别的实例持有）
 *                                        │ true
 *                                        ▼
 *                              InMemoryRunRegistry.create ──▶ 每 ttl/3 心跳 renew
 *                                                                  │ false（本实例被冻结超过 ttl、别人已接手）
 *                                                                  ▼
 *                                                          controller.abort() → 本 run paused(host)
 *                              run 结束（onFinish）：停心跳 + lease.release；失败只告警，靠到期自然释放
 *
 * 同会话的"acquire + 登记"与"release"在本进程内走一条串行车道（lanes），互不交错：owner 按实例而不是按 run，
 * 新 run 的幂等 acquire 与旧 run 的 DELETE（按 session + owner）在存储那边分不出谁是谁。本进程名额在结束那一刻同步归还，
 * release 是之后才落库的，任其交错就会出现"新 run 刚 acquire、旧 run 的 DELETE 后到"，新 run 的租约被删，
 * 下一次心跳判丢租约、误中止（审查 2026-11-25 #36；两个 create 一起等过上一个 release、其一 acquire 在途时另一个跑完，OPT-261125-10）。
 * 车道排到 release 时若本进程已登记同会话的新 run，租约已归它，跳过 DELETE，由新 run 结束时再释放。
 *
 * 车道里每次存储调用都限时 ttl，一次挂住不能把整条会话在本进程内卡死（排在后面的 POST / submit / stop、前一个 run 的 done 都在等它）：
 * - acquire 超时当存储不可用往外抛（fail-closed，同 acquire 抛错）；它若迟到落地，最多留一行无主租约，ttl 后过期。
 * - release 超时按释放失败告警后放行（届时租约本就过期）。残余窗口：那条挂住的 DELETE 若在新 run acquire 之后才落地，
 *   新 run 下一次心跳判丢租约、以 paused(host) 收场（可续跑，有告警）。
 *
 * 语义放这里一份而不是每个 store 各写一遍：心跳、丢租约中止、失败告警是登记表的行为，与用哪种数据库无关，
 * store 只做 acquire / renew / release 三条语句（`@reinsjs/store-pg` 的 `PgRunLease`）。
 *
 * 边界：
 * - `get` 只认本进程（接口约定）。跨实例的 GET 重连只补发不接实时流；要接就用 sticky session。
 * - 丢租约后 abort 是"尽量少浪费"，不是正确性所依赖的：别的实例接手后两边都往同一条会话写，后写者撞 seq_conflict，
 *   日志不会坏。ttl 只决定进程崩了之后会话被锁多久（缺省 30 s）。
 * - acquire 时存储不可用照常抛（handler 不接，冒给宿主）：不知道能不能跑就不跑，fail-closed。
 */
import { type RunLease, uuidv7 } from "@reinsjs/core"
import { type ActiveRun, InMemoryRunRegistry, RunConflictError, type RunRegistry } from "./runs.js"

export interface LeasedRunRegistryOptions {
  /** 租约时长（毫秒），心跳每 ttl/3 一次；缺省 30_000。进程崩了会话最多锁这么久，心跳三次机会才判丢 */
  ttlMs?: number
  /** 本实例的身份，租约按它区分持有者；缺省 uuidv7()。多个 handler 共用一个登记表实例时自然同一个 owner */
  owner?: string
  /** 告警出口（续期失败、释放失败、丢租约中止）；缺省 console.warn */
  warn?: (message: string) => void
}

export function leasedRunRegistry(lease: RunLease, options: LeasedRunRegistryOptions = {}): RunRegistry {
  const ttlMs = options.ttlMs ?? 30_000
  if (!Number.isFinite(ttlMs) || ttlMs <= 0)
    throw new RangeError(`leasedRunRegistry: ttlMs must be a positive number, got ${ttlMs}`)
  const owner = options.owner ?? uuidv7()
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const heartbeatMs = Math.max(1, Math.floor(ttlMs / 3))
  const local = new InMemoryRunRegistry()
  /** 每个会话一条串行车道：本进程内同会话的"acquire + 登记"与 release 按到达顺序逐个执行 */
  const lanes = new Map<string, Promise<void>>()
  const inLane = <T>(sessionId: string, task: () => Promise<T>): Promise<T> => {
    const result = (lanes.get(sessionId) ?? Promise.resolve()).then(task)
    const tail = result.then(
      () => {},
      () => {},
    )
    // 同步登记：run 结束钩子排进车道之后紧随的 create 必须排在它后面
    lanes.set(sessionId, tail)
    void tail.then(() => {
      if (lanes.get(sessionId) === tail) lanes.delete(sessionId)
    })
    return result
  }

  return {
    get: (sessionId) => local.get(sessionId),

    async create(sessionId, controller = new AbortController()) {
      // 本进程已有：不必问存储
      if (local.get(sessionId) !== undefined) throw new RunConflictError(sessionId, "process")
      const run: ActiveRun = await inLane(sessionId, async () => {
        if (!(await withTimeout(lease.acquire(sessionId, owner, ttlMs), ttlMs, "acquire")))
          throw new RunConflictError(sessionId, "lease")
        // 同进程两个请求先后排到这里：acquire 对同一 owner 幂等都成功，只让先到者登记；后到者抛出、租约仍归先到者
        try {
          return await local.create(sessionId, controller)
        } catch (err) {
          // 名额被本进程别的 run 占着，不释放（租约是它的）；其它错误说明本进程出了问题，把刚占的租约还回去
          if (!(err instanceof RunConflictError))
            await withTimeout(lease.release(sessionId, owner), ttlMs, "release").catch(() => {})
          throw err
        }
      })

      let lost = false
      const timer = setInterval(() => {
        if (run.finished || lost) return
        lease.renew(sessionId, owner, ttlMs).then(
          (ok) => {
            if (ok || run.finished || lost) return
            lost = true
            clearInterval(timer)
            warn(
              `[reins/server] Lost the run lease for session ${sessionId} (this instance was frozen for more than ${ttlMs} ms, or another instance took over). Aborting this run; it will end as paused(host) and can be resumed.`,
            )
            run.controller.abort()
          },
          (err: unknown) => {
            // 存储暂时不可用：不中止（可能只是抖动），下次心跳再试；真丢了会有别的实例接手、seq_conflict 兜底
            warn(
              `[reins/server] Failed to renew the run lease for session ${sessionId}: ${messageOf(err)}. The run continues and will retry on the next heartbeat.`,
            )
          },
        )
      }, heartbeatMs)

      run.onFinish(() => {
        clearInterval(timer)
        // 钩子在 run 结束那一刻同步调用，inLane 同步排队：紧随其后的 create 排在这次释放之后
        return inLane(sessionId, async () => {
          // 排到这里时本进程已登记同会话的新 run（它的 acquire 在本 run 结束前后完成）：租约已归它，DELETE 会删掉它的
          if (local.get(sessionId) !== undefined) return
          await withTimeout(lease.release(sessionId, owner), ttlMs, "release")
        }).catch((err: unknown) => {
          warn(
            `[reins/server] Failed to release the run lease for session ${sessionId}: ${messageOf(err)}. It expires on its own after ${ttlMs} ms.`,
          )
        })
      })
      return run
    },
  }
}

/** 车道里的存储调用最多等这么久：超时 reject，由调用处按失败处理 */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`lease ${what} timed out after ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
