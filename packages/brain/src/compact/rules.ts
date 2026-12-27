/**
 * compact 模块给模型看的文字：工具说明与规则提示（中文稿 Boss 2026-12-27 定，见方案 `2026-12-26-交接钉住整理改成讲处境.md` §0）。
 *
 * 写的是处境不是指令：整理是什么、什么时候划算、Harness 怎么配合、收起的东西还在哪；什么时候整理由模型自己权衡。
 * ⚠️ 缺省那一版逐字经过真模型对照（DeepSeek 395 次、Sonnet 5.6 50 个会话），改一个字都要重跑，记录在 `spikes/compact-guidance/`。
 * 作为 Socket 的静态 systemPrompt 片段追加在宿主系统提示之后，整个 run 逐字不变（prompt cache 约束 3）；
 * 每轮变化的读数（上下文用了多少）由 perception 模块以 system_note 追加在末尾，两者分工不重叠。
 *
 * 用英文写：进的是模型上下文，不是给人看的日志。宿主要换措辞，传 compact({ rules }) 或 rules: false 自己放。
 */

export const COMPACT_TOOL_NAME = "compact"

/**
 * 取回工具（E3c）。整理会丢细节是机制本身的代价（两个模型族都把"复核过的字段值"整理成了"状态正常"这一句结论）；
 * 与其教模型该留什么，不如让它知道**什么还能拿回来**：摘要下面列出被折叠的工具结果、用户消息与它给用户的答复，`recall({ seq })` 逐字取回。
 * 原件本来就在日志里（宪法二），这只是给模型一条读回去的路，与 spill 的 fetch_blob 同理。
 */
export const RECALL_TOOL_NAME = "recall"

/**
 * compact 工具说明。告诉模型的事框架必须兑现，所以末句跟着开关走：
 * `recall` 为 false（compact({ recall: false })，模型没有取回工具）时说清单还在、自己取不回；
 * `manifest` 为 false（compact({ manifest: false })，摘要下面什么都不列）时没有末句
 */
export function compactToolDescription(recall = true, manifest = true): string {
  return [
    "Fold the conversation so far into one summary you write, freeing up context.",
    "Earlier summaries are folded along with it.",
    "The most recent user message and pinned notes stay word for word.",
    ...(manifest
      ? [
          recall
            ? `The folded tool results, user messages and your replies to the user are listed under the summary, and \`${RECALL_TOOL_NAME}\` brings any of them back word for word.`
            : "The folded tool results, user messages and your replies to the user are listed under the summary, but you cannot bring them back yourself, so anything you may still need goes into it.",
        ]
      : []),
  ].join(" ")
}

export const COMPACT_TOOL_DESCRIPTION = compactToolDescription()

export const RECALL_TOOL_DESCRIPTION = [
  "Bring back one folded original word for word: a tool result, a user message, or one of your replies to the user.",
  "It helps when you need exact wording or a specific value the summary does not have.",
  "Each recall takes a turn, and what it returns stays in context.",
  "Large tool outputs are stored as blobs instead; read those with fetch_blob if you have that tool.",
].join(" ")

/** `compactRules` 的开关，全部缺省 true；与本 run 实际的装法一一对应 */
export interface CompactRulesOptions {
  /** 到线会不会请模型整理（compact({ force })） */
  force?: boolean
  /** 有没有 recall 取回工具（compact({ recall })） */
  recall?: boolean
  /** 投影链有没有阈值兜底（`SocketSetup.autoTruncates`）：没有就不提机械裁剪 */
  autoTruncates?: boolean
  /** 摘要下面列不列清单（compact({ manifest: false }) 为 false）：不列就没有第 4 条 */
  manifest?: boolean
  /** 装没装 perception()（`SocketSetup.socketNames`）：没装就没有用量读数，几处都不提 */
  perception?: boolean
}

/** 规则第 2 条的后半：窗口真快满时会发生什么 */
function nearlyFull(force: boolean, autoTruncates: boolean, perception: boolean): string[] {
  if (!autoTruncates)
    return force
      ? ["When the window really is nearly full, the harness will ask you to compact in a separate message."]
      : []
  const line = perception
    ? [
        "Mechanical cutting only happens once usage reaches the line named in the reading; before that, nothing is cut.",
      ]
    : []
  if (force)
    return [
      ...line,
      "When the window really is nearly full, the harness will normally ask you to compact in a separate message first; if you still do not, the oldest turns are cut mechanically and only a list of them remains.",
    ]
  return perception
    ? [...line, "Past that line, the oldest turns are cut mechanically and only a list of them remains."]
    : [
        "When the window is nearly full, the oldest turns are cut mechanically and only a list of them remains.",
      ]
}

/**
 * 缺省规则，按本 run 的装法拼：只讲框架兑现得了的事。五个开关全缺省的那一版经过真模型对照；
 * 没装 perception 的一版另跑过回归，其余组合是从它们删减出来的，没有单独跑过。
 *
 * 第 2 条为什么写"什么时候才会真的裁"：没有这句的原稿在卡住重试的现场 4/10 提前整理，思考都是怕被裁。
 * 录像里过时的读数修正后，有没有这句都是 0/10，它的单独作用没有证明；留着是因为它说的是事实、正对着那份顾虑。
 * 2026-12 初（OPT-261202-1）也改过"何时整理"几条，在同一组现场（读数还没修正）没过、当时退了回去。
 */
export function compactRules(opts: CompactRulesOptions = {}): string {
  const { force = true, recall = true, autoTruncates = true, manifest = true, perception = true } = opts
  const intro = [
    `You have a \`${COMPACT_TOOL_NAME}\` tool for tidying your own context, and when to use it is up to you.`,
    "The closer what stays in front of you is to the work at hand, the better your attention holds; fold too early, and you lose details you still need.",
    ...(perception
      ? [
          "The harness tells you how much of the context window is used, and you can weigh that against how far along the task is.",
        ]
      : []),
  ]
  const halfway = [
    "Halfway through a task, or while a problem is still unsolved, the earlier context is often exactly what you are using.",
    ...(perception ? ["The usage reading only tells you where things stand; it is not a nudge."] : []),
    "While there is room, carrying on is the most efficient.",
    "If you can see that the room left will not hold the work at hand, you can compact first and then continue, with your progress and state in the summary.",
    ...nearlyFull(force, autoTruncates, perception),
  ]
  const list = [
    "Under the summary is a list of what has been folded so far: tool results, user messages, and your replies to the user.",
    ...(recall
      ? [
          `\`${RECALL_TOOL_NAME}({ seq })\` brings one back word for word.`,
          "When you are asked about a detail the summary does not have, a look at the original is more reliable than answering from memory.",
        ]
      : [
          "The originals stay in the session log, but you cannot bring them back yourself, so anything you may still need goes into the summary.",
        ]),
  ]
  const rules = [
    "When a sub-task is done, or an investigation has reached its conclusion, and what follows no longer needs the earlier details, compacting pays off most: the conversation so far becomes one summary you write, and your attention can go to what comes next.",
    halfway.join(" "),
    "Compacting only touches the conversation in this session. The most recent user message and pinned notes stay word for word, and outside documents and memory are all still there, so the summary does not need to copy them; saying where to look is enough. Earlier summaries are folded along with the rest, so whatever in them is still useful goes into the new one.",
    ...(manifest ? [list.join(" ")] : []),
  ]
  return `## Managing your context\n${intro.join(" ")}\n\n${rules.map((r, i) => `${i + 1}. ${r}`).join("\n")}`
}

/** 五个开关全缺省的规则全文 */
export const COMPACT_RULES = compactRules()
