/**
 * clock 模块给模型看的文字：current_time 工具名、说明与入参 schema（方案 2026-12-13-时钟工具）。
 *
 * 不贡献系统提示：工具说明足够，装不装这个模块系统提示逐字相同。用英文写：进的是模型上下文。
 * 说明按宿主是否配了 `defaultTimeZone` 二选一，只差末句。
 */

export const CLOCK_SOCKET_NAME = "clock"

export const CURRENT_TIME_TOOL_NAME = "current_time"

/** 一次最多问几个时区 */
export const CURRENT_TIME_MAX_ZONES = 10

/** 单个时区名的最大长度（按码点） */
export const CURRENT_TIME_ZONE_MAX = 64

/** current_time 的工具说明；`defaultTimeZone` 给了时末句点明"没给时区附带它"（原文代入） */
export function currentTimeToolDescription(defaultTimeZone?: string): string {
  const tail =
    defaultTimeZone === undefined ? "with none you get UTC." : `with none you get UTC and ${defaultTimeZone}.`
  return [
    "Get the current date and time.",
    "Call it before working out today, yesterday, the last N days or any other date relative to now — your own sense of the date may be wrong — and again if time may have passed.",
    `Pass IANA time zones (for example the time zone of the account or person the date is for) to get the local date and time there; ${tail}`,
  ].join(" ")
}

/** 只给模型看，core 不按它校验；真正的校验在工具的 validate */
export const CURRENT_TIME_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    timeZones: {
      type: "array",
      maxItems: CURRENT_TIME_MAX_ZONES,
      items: { type: "string", minLength: 1, maxLength: CURRENT_TIME_ZONE_MAX },
      description: 'IANA time zone names, e.g. "America/Los_Angeles". Optional.',
    },
  },
  additionalProperties: false,
}
