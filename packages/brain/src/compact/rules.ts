/**
 * compact 模块给模型看的文字（技术方案 §9.2）：工具说明与规则提示。
 *
 * 规则提示是"一等交付物"：什么时候整理、什么时候别整理，是模型判断，但判断需要经验 —— 这段话就是经验。
 * 它作为 Socket 的静态 systemPrompt 片段追加在宿主系统提示之后，整个 run 逐字不变（prompt cache 约束 3）；
 * 每轮变化的读数（上下文用了多少）由 perception 模块以 system_note 追加在末尾，两者分工不重叠。
 *
 * 用英文写：进的是模型上下文，不是给人看的日志。宿主要换措辞，传 compact({ rules }) 或 rules: false 自己放。
 */

export const COMPACT_TOOL_NAME = "compact"

/**
 * 取回工具（E3c）。整理会丢细节是机制本身的代价（两个模型族都把"复核过的字段值"整理成了"状态正常"这一句结论）；
 * 与其教模型该留什么，不如让它知道**什么还能拿回来**：摘要下面列出被折叠的每条工具结果与用户消息（`userText: false` 时用户消息只列带媒体的），`recall({ seq })` 逐字取回。
 * 原件本来就在日志里（宪法二），这只是给模型一条读回去的路，与 spill 的 fetch_blob 同理。
 */
export const RECALL_TOOL_NAME = "recall"

/**
 * 摘要清单列不列被折叠的纯文字用户消息（`manifest.userText`）的缺省值：列（2026-12-23 两族真模型对照后定）。工具说明、规则、清单、回执都从这一处取缺省，
 * 说法与实际列出的东西才不会分叉
 */
export const DEFAULT_MANIFEST_USER_TEXT = true

/**
 * compact 工具说明。`recall` 为 false（compact({ recall: false })，模型没有取回工具）时最后一句不提取回——
 * 告诉模型的事框架必须兑现，与 force: false 去掉 COMPACT_REQUEST_RULE 同理。
 * `userText` 与 `manifest.userText` 同一个值：清单列出每条用户消息，还是只列带媒体的
 */
export function compactToolDescription(recall = true, userText = DEFAULT_MANIFEST_USER_TEXT): string {
  const listed = userText
    ? "every folded user message (seq, how the user's own ones start, any media)"
    : "every folded user message that carried images, video or audio"
  return [
    "Fold earlier conversation into a summary you write, freeing context window.",
    "Everything visible before the current turn (or before the last `keepRecentTurns` model turns) is replaced by your summary;",
    "the originals stay in the session log but you will no longer see them.",
    "Earlier summaries inside the folded range are replaced too — carry forward whatever still matters.",
    "The most recent user message and pinned notes survive verbatim, so you need not repeat them.",
    recall
      ? `Under your summary the harness lists every folded tool result (seq, tool, arguments) and ${listed}; any of them can be brought back verbatim later with \`${RECALL_TOOL_NAME}\`.`
      : `Under your summary the harness lists every folded tool result (seq, tool, arguments) and ${listed}, but you cannot bring them back yourself, so keep in the summary whatever you may still need.`,
  ].join(" ")
}

export const COMPACT_TOOL_DESCRIPTION = compactToolDescription(true)

/** recall 工具说明；`userText` 同 `compactToolDescription` */
export function recallToolDescription(userText = DEFAULT_MANIFEST_USER_TEXT): string {
  const listed = userText
    ? "folded user messages"
    : "folded user messages that carried images, video or audio"
  return [
    "Bring back, verbatim, a tool result or user message that was folded away by a compaction.",
    `Each summary lists its folded tool results as \`seq N tool(arguments)\`, and ${listed} as \`seq N user message\`; pass that \`seq\`.`,
    "The original is returned exactly as it was logged, media included (large tool outputs are stored as blobs instead; read those with fetch_blob if that tool is in your tool list).",
    "Use it when you need a value that the summary only mentioned or left out; each recall costs a turn and stays in context afterwards.",
  ].join(" ")
}

export const RECALL_TOOL_DESCRIPTION = recallToolDescription()

/**
 * 规则里讲"到线会请你整理"的那一行（OPT-261030-3）。只有开着 compact({ force }) 时才成立，
 * 所以 force: false 且没自定义 rules 时，模块用去掉这一行的版本——告诉模型的事框架必须兑现
 */
export const COMPACT_REQUEST_RULE =
  "- If the window gets close to full and you have not compacted, the harness will ask you to. Compact then, before anything else: that is the point where your own summary still beats a mechanical one."

/**
 * 投影链没有阈值兜底（`SocketSetup.autoTruncates` 为 false）时替换 COMPACT_REQUEST_RULE 的那一行：
 * 去掉"自己的摘要胜过机械裁剪"的句尾——没有机械裁剪可比（OPT-261105-1）
 */
export const COMPACT_REQUEST_RULE_NO_FALLBACK =
  "- If the window gets close to full and you have not compacted, the harness will ask you to. Compact then, before anything else."

/** 规则里说"清单怎么列用户消息"的那半句 */
const listedUserMessages = (userText: boolean): string =>
  userText
    ? "folded user messages by `seq`, with how the user's own ones start"
    : "folded user messages with images, video or audio as `seq N user message`"

/** 规则里讲"能用 recall 取回"的那一行。compact({ recall: false }) 且没自定义 rules 时换成 compactNoRecallRule */
export function compactRecallRule(userText = DEFAULT_MANIFEST_USER_TEXT): string {
  return `- Nothing folded is lost for good: under each summary the harness lists the folded tool results as \`seq N tool(arguments)\` and ${listedUserMessages(userText)}, and \`${RECALL_TOOL_NAME}({ seq })\` brings one back verbatim. When asked about a detail your summary did not keep, recall the ${userText ? "result or message" : "result"} that contained it instead of guessing or saying it is gone. A placeholder for omitted media names the seq it came from and, when there were several, which media item it was; pass that number as \`media\` to bring back just that one. Without \`media\` the whole message or result comes back with all of its media, which can be rejected again.`
}

/** compactRecallRule 的缺省组合 */
export const COMPACT_RECALL_RULE = compactRecallRule()

/** recall: false 时替换 compactRecallRule 的那一行：清单照列，但模型自己取不回 */
export function compactNoRecallRule(userText = DEFAULT_MANIFEST_USER_TEXT): string {
  return `- Under each summary the harness lists the folded tool results as \`seq N tool(arguments)\` and ${listedUserMessages(userText)}. They stay in the session log, but you cannot bring them back yourself: whatever you may still need must be in your summary or \`keep\`.`
}

/** compactNoRecallRule 的缺省组合 */
export const COMPACT_NO_RECALL_RULE = compactNoRecallRule()

/**
 * 缺省规则，按 compact 的 force / recall 开关拼（与 handoffRules(carryPins) 同惯例）。"何时整理"几条保持原样：OPT-261202-1 试过按"空间够 / 空间不够"改写、去掉"问题没解决时别整理"，
 * DeepSeek 官方直连 48 格对照（2026-12-03，examples/eval/fixtures/onset-pause/rules-ab.ts）没过——
 * 有整理请求时新旧都 9/9 照做（旧文字并不妨碍照做），做到一半无请求时新旧都 0/3 主动整理（改文字动不了自发判断），
 * 副作用却出来了：53% 卡住重试的对照现场新版 1/3 乱整理，收尾现场主动整理从 2/3 掉到 0/3。
 * 只收了两处准确性修正：末条如实说机械兜底不写摘要、只列删了什么（core `defaultThresholdSummary`）；
 * "检查 pin"的提醒不在这里（没装 pins 时是空话；pins 规则 2026-12-27 改成讲处境后也不再提）。改写前全文冻结在 fixture.ts 的 COMPACT_RULES_2026_11。
 * `autoTruncates`（缺省 true）为 false 即投影链没有阈值兜底：去掉机械裁剪的说法（末行整行、请求那行的句尾），不补新说法。
 * `userText` 与 `manifest.userText` 同一个值
 */
export function compactRules(
  opts: { force?: boolean; recall?: boolean; autoTruncates?: boolean; userText?: boolean } = {},
): string {
  // 缺省规则只讲框架兑现得了的事：没开 force 去掉"到线会请你整理"，没给 recall 把"能取回"换成"取不回"，
  // 没有阈值兜底去掉机械裁剪的说法
  const { force = true, recall = true, autoTruncates = true, userText = DEFAULT_MANIFEST_USER_TEXT } = opts
  return [
    "## Managing your context window",
    `You have a \`${COMPACT_TOOL_NAME}\` tool that folds earlier conversation into a summary you write. Status notes from the harness, if present, tell you how full the window is.`,
    "- Compact when a sub-task is finished or the trajectory has converged and the folded details are no longer needed verbatim. Do it at a natural pause, not while acting on something.",
    "- Do not compact in the middle of a derivation, while a problem is still unresolved, or when you feel stuck: you would lose exactly the details you still need.",
    "- The summary replaces everything it folds, including earlier summaries. Carry forward the user's goals and constraints, decisions made and why, the current state, and what comes next. List each fact that must survive in `keep`. The most recent user message and pinned notes survive verbatim on their own.",
    '- Keep exact values, not just conclusions: identifiers, status and enum fields you verified, numbers, dates, error codes. "Checked, all ENABLE" loses the field values themselves.',
    recall ? compactRecallRule(userText) : compactNoRecallRule(userText),
    ...(force ? [autoTruncates ? COMPACT_REQUEST_RULE : COMPACT_REQUEST_RULE_NO_FALLBACK] : []),
    ...(autoTruncates
      ? [
          "- If you never compact, the harness cuts the oldest turns mechanically once the window nears its limit. It writes no summary, only a list of what was removed.",
        ]
      : []),
  ].join("\n")
}

/** 缺省组合（开 force、有 recall）的规则全文 */
export const COMPACT_RULES = compactRules()
