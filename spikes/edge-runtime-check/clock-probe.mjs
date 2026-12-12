/**
 * clock（brain 第十五个模块）的运行时探针：在被测运行时里用固定时刻调 `current_time`，逐字核对与 Node 的输出相同
 * （方案 2026-12-13-时钟工具）。各运行时 ICU 的时区数据、`longOffset`、`h23` 拼法若有出入就在这里现形。
 *
 * worker.mjs 的 /clock 路由与两个编排器（run.mjs、runtime-matrix/run.mjs）共用本文件：worker 在被测运行时里跑 `clockProbe`，
 * 编排器在 Node 里跑同一个函数当期望值，`clockCheckOf` 比对。
 */

/** 固定时刻 + 入参：日界线、夏令时前后一分钟、零点、非 IANA 偏移写法、不认识的名字、别名、非整点偏移 */
export const CLOCK_CASES = [
  {
    now: "2026-12-09T03:30:00.123Z",
    args: { timeZones: ["America/Los_Angeles", "Asia/Shanghai", "Pacific/Nowhere"] },
  },
  { now: "2026-12-09T10:30:00Z", args: { timeZones: ["Pacific/Kiritimati", "Pacific/Pago_Pago"] } },
  { now: "2026-03-08T06:59:00Z", args: { timeZones: ["America/New_York"] } },
  { now: "2026-03-08T07:00:00Z", args: { timeZones: ["America/New_York"] } },
  { now: "2026-12-08T16:00:00Z", args: { timeZones: ["Asia/Shanghai", "UTC", "+08:00", "US/Pacific"] } },
  {
    now: "2026-12-09T03:30:00Z",
    args: { timeZones: ["Asia/Kolkata", "Asia/Kathmandu", "America/St_Johns", "Pacific/Marquesas"] },
  },
]

/** 用传入的 `clock` 工厂（brain dist 的导出）逐格出文本；异常原样带回（不吞） */
export async function clockProbe(clock) {
  const out = []
  for (const c of CLOCK_CASES) {
    const socket = clock({ now: () => Date.parse(c.now), warn: () => {} })
    const tools = typeof socket.tools === "function" ? await socket.tools({ tools: [] }) : socket.tools
    const tool = tools?.find((t) => t.name === "current_time")
    if (!tool) throw new Error("current_time not registered")
    out.push(String(await tool.execute(tool.validate(c.args), {})))
  }
  return out
}

/** 内容核对：被测运行时的输出与 Node 的期望逐格逐字相同 */
export function clockCheckOf(r, expected) {
  const body = r?.clock?.body
  if (!r?.clock) return { 通过: null, 说明: "未跑" }
  if (r.clock.status !== 200 || !Array.isArray(body?.输出))
    return { 通过: false, 说明: `HTTP ${r.clock.status}` }
  if (body.输出.length !== expected.length)
    return { 通过: false, 说明: `格数不同：期望 ${expected.length}，实得 ${body.输出.length}` }
  const diff = expected.findIndex((e, i) => body.输出[i] !== e)
  if (diff === -1) return { 通过: true, 说明: `${expected.length} 格逐字相同` }
  return {
    通过: false,
    说明: `第 ${diff + 1} 格不同：\n  期望 ${JSON.stringify(expected[diff])}\n  实得 ${JSON.stringify(body.输出[diff])}`,
  }
}
