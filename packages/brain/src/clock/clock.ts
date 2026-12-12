/**
 * clock —— 模型想知道现在几点时自己看一眼（方案 2026-12-13-时钟工具，AdRate 站内 Agent 自述）。opt-in，不在推荐默认里。
 *
 * 做成一件工具而不是主动注入（宪法一）：什么时候看、看哪个时区由模型定；结果照常进时间线，回放看得到模型当时看到的是几点
 * （宪法二）。工具结果追加在末尾，不碰缓存前缀——把日期写进系统提示会让缓存每天（或每分钟）全部失效。
 *
 * **时区由模型在调用时给，不由宿主定**：时刻是绝对的（UTC），"今天 / 昨天"取决于时区，而业务上该用的时区（如广告账户的时区）
 * 模型从宿主的业务工具里就能知道。宿主可选配 `defaultTimeZone`，模型没给时区时附带它一行。
 *
 * 不改 core（不给 ToolContext 加时钟）；不在库里换算"昨天 / 最近 7 天"——那是业务工具的事。
 */
import type { Socket, Tool } from "@reinsjs/core"
import { ownToolsGuard } from "../shared/own-tools.js"
import {
  CLOCK_SOCKET_NAME,
  CURRENT_TIME_INPUT_SCHEMA,
  CURRENT_TIME_MAX_ZONES,
  CURRENT_TIME_TOOL_NAME,
  CURRENT_TIME_ZONE_MAX,
  currentTimeToolDescription,
} from "./rules.js"

export interface ClockOptions {
  /** 模型没给时区时附带的时区（IANA 名，如 "Asia/Shanghai"）；不给就只返回 UTC */
  defaultTimeZone?: string
  /** 时钟，缺省 Date.now。宿主给 runLoop 注入了 now 的（测试、回放）应传同一个 */
  now?: () => number
  /** 缺省 console.warn（只用于撞名告警） */
  warn?: (message: string) => void
}

/** validate 后的入参：去重、保序；没给或给了空数组都是空表 */
interface CurrentTimeArgs {
  timeZones: string[]
}

function describe(x: unknown): string {
  if (typeof x === "string") return JSON.stringify(x.length > 80 ? `${x.slice(0, 80)}…` : x)
  if (typeof x === "number" || typeof x === "boolean") return String(x)
  return x === null ? "null" : typeof x
}

/** 按码点数长度（与 schema 的 minLength / maxLength 同一口径） */
const codePoints = (s: string): number => [...s].length

/** 运行时 Intl 认不认这个时区：原样交给 Intl，不 trim、不改大小写，按运行时接受的原样接受。构造期与执行期共用 */
function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false
  const proto = Object.getPrototypeOf(x)
  return proto === Object.prototype || proto === null
}

/** 入参校验：只判形状，不判时区合法（判了就整次失败，模型连 UTC 都拿不到） */
function validateCurrentTimeArgs(input: unknown): CurrentTimeArgs {
  if (input === undefined || input === null) return { timeZones: [] }
  if (!isPlainObject(input)) throw new RangeError(`\`${CURRENT_TIME_TOOL_NAME}\` arguments must be an object`)
  const extra = Object.keys(input).find((k) => k !== "timeZones")
  if (extra !== undefined) throw new RangeError(`Unknown argument \`${extra}\``)
  const raw = input.timeZones
  // null 与缺省同义：不少模型给可选字段填 null（OpenAI strict 习惯），拒了只多一轮往返
  if (raw === undefined || raw === null) return { timeZones: [] }
  if (!Array.isArray(raw)) throw new RangeError("`timeZones` must be an array of strings")
  if (raw.length > CURRENT_TIME_MAX_ZONES)
    throw new RangeError(`\`timeZones\` must have at most ${CURRENT_TIME_MAX_ZONES} items`)
  const out: string[] = []
  for (const tz of raw) {
    if (typeof tz !== "string" || codePoints(tz) < 1 || codePoints(tz) > CURRENT_TIME_ZONE_MAX)
      throw new RangeError(`\`timeZones\` items must be strings of 1 to ${CURRENT_TIME_ZONE_MAX} characters`)
    if (!out.includes(tz)) out.push(tz)
  }
  return { timeZones: out }
}

/** 第一行：UTC 时刻，ISO 去掉毫秒，形如 `2026-12-09T03:30:00Z` */
function utcLine(t: number): string {
  return `Now: ${new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z")} (UTC)`
}

/**
 * 某时区的本地时间：`YYYY-MM-DD Weekday HH:mm (GMT±HH:MM)`。按 formatToParts 的 type 取各段自己拼，
 * 不用 format() 的整串（各运行时 ICU 的标点与空格不保证一致）；`h23` 保证零点是 00 不是 24。
 * 偏移不取 `timeZoneName: "longOffset"`：UTC 类时区 Node 22 出 `GMT`、workerd 出 `GMT+00:00`（spikes/edge-runtime-check /clock 实测），
 * 改由"本地墙钟按 UTC 解读"与时刻之差自己算，各运行时同一个写法
 */
function localTime(t: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(t)
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? ""
  const [year, month, day, hour, minute] = [get("year"), get("month"), get("day"), get("hour"), get("minute")]
  // 不用 Date.UTC：它把 0～99 年映射到 1900 年代（只有宿主注入的时钟会碰到，但偏移会算成天文数字）
  const wall = new Date(0)
  wall.setUTCFullYear(Number(year), Number(month) - 1, Number(day))
  wall.setUTCHours(Number(hour), Number(minute), Number(get("second")))
  const offset = offsetText(wall.getTime() - Math.floor(t / 1000) * 1000)
  return `${year.padStart(4, "0")}-${month}-${day} ${get("weekday")} ${hour}:${minute} (${offset})`
}

/** 偏移毫秒 → `GMT+08:00` / `GMT-05:00` / `GMT+00:00`（取整到分钟） */
function offsetText(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  const abs = Math.abs(minutes)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `GMT${minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** 时区行：行首用模型给的原文（不换成解析后的规范名，模型才对得上自己问的是哪个）；不认识的整行换成提示 */
function zoneLine(t: number, tz: string): string {
  if (!isValidTimeZone(tz))
    return `Unknown time zone ${JSON.stringify(tz)}: use an IANA name such as "Asia/Shanghai" or "UTC".`
  return `${tz}: ${localTime(t, tz)}`
}

/** current_time 的正文：同一次调用只取一次时刻，所有时区共用 */
function renderCurrentTime(t: number, timeZones: readonly string[]): string {
  return [utcLine(t), ...timeZones.map((tz) => zoneLine(t, tz))].join("\n")
}

export function clock(options: ClockOptions = {}): Socket {
  const { defaultTimeZone } = options
  if (
    defaultTimeZone !== undefined &&
    (typeof defaultTimeZone !== "string" ||
      codePoints(defaultTimeZone) < 1 ||
      codePoints(defaultTimeZone) > CURRENT_TIME_ZONE_MAX ||
      !isValidTimeZone(defaultTimeZone))
  )
    throw new RangeError(
      `clock.defaultTimeZone must be a valid IANA time zone, got ${describe(defaultTimeZone)}`,
    )
  if (options.now !== undefined && typeof options.now !== "function")
    throw new RangeError(`clock.now must be a function, got ${describe(options.now)}`)
  if (options.warn !== undefined && typeof options.warn !== "function")
    throw new RangeError(`clock.warn must be a function, got ${describe(options.warn)}`)
  const now = options.now ?? Date.now
  const warn = options.warn ?? ((message: string) => console.warn(message))

  const tool: Tool<CurrentTimeArgs> = {
    name: CURRENT_TIME_TOOL_NAME,
    description: currentTimeToolDescription(defaultTimeZone),
    inputSchema: CURRENT_TIME_INPUT_SCHEMA,
    validate: validateCurrentTimeArgs,
    risk: "low",
    // 与 risk: "low" 的缺省推断重复，显式写出：只读、纯计算，中断后重跑无副作用
    replayable: true,
    // 同步纯计算，不查 signal；trust 缺省（untrusted）
    execute: (args) => {
      const zones =
        args.timeZones.length > 0 ? args.timeZones : defaultTimeZone !== undefined ? [defaultTimeZone] : []
      const t = now()
      // 宿主时钟的 bug，模型可见一句说清，别让 toISOString 抛出裸的 "Invalid time value"
      if (!Number.isFinite(t)) throw new Error(`clock.now returned ${describe(t)}, not a finite timestamp`)
      return renderCurrentTime(t, zones)
    },
  }

  // clock 没有规则、也没有按名字认调用的钩子，守卫只为撞名口径统一与告警
  const registers = ownToolsGuard({
    module: CLOCK_SOCKET_NAME,
    factory: "clock",
    tools: [tool as Tool],
    warn,
  })
  return {
    name: CLOCK_SOCKET_NAME,
    // 静态贡献必须是按 setup 解析的函数（撞名守卫）；不设 systemPrompt
    tools: (setup) => (registers(setup) ? [tool as Tool] : undefined),
  }
}
