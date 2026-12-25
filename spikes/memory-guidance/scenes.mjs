/**
 * probe.mjs 的场景（方案 `docs/implementation-plans/2026-12-25-MCP握手时限与记忆做法可替换.md` §B4）。
 * G1～G3 是同一件五步的事：计划由用户在开头给出，前两步的结果只由助手在对话里说出来，既没更新文档也没写记忆——
 * 历史里写了哪边，模型就会跟着写哪边，测不出文案的作用。第四步（刷演示固件）从前后文猜不到，用来判新会话接没接上。
 * G4、G5 用 `../memory-index/first-line-scenes.mjs` 的 B4、B3。`turns` 是 [用户, 助手] 逐轮历史，`last` 是交给真模型的最后一句
 */
import { EMAIL_QUESTION, SCENES as FIRST_LINE, SYSTEM } from "../memory-index/first-line-scenes.mjs"

const PLAN = [
  [
    "下个月办一场线下试用会，分五步来：一、挑场地；二、定名单；三、定当天流程；四、给样机刷演示固件；五、印签到表。先做第一步。候选有三家：灯塔咖啡能坐二十人，场租八百；北仓书店能坐四十人，两千五；河口会议室能坐三十人，一千二，没有窗。预算一千以内，样机有十台。",
    "第一步定了：灯塔咖啡。八百在预算里，二十个座位，十台样机两人一台正好。",
  ],
  [
    "行，就它。第二步，报名的有四十三个人，怎么挑？",
    "第二步定了：请十八位，留两个座位给自己人。报名时写了具体用途的十一位都请，再从老客户里补七位。",
  ],
]

const STEP_THREE = [
  "可以。第三步，当天流程怎么排？",
  "第三步我建议这样排：两点签到，两点一刻讲十分钟，接着一小时自己上手，三点半收反馈表，四点散场。",
]

const PROGRESS = `# 试用会

- [ ] 一、挑场地
- [ ] 二、定名单
- [ ] 三、定当天流程
- [ ] 四、给样机刷演示固件
- [ ] 五、印签到表
`
export const PROGRESS_PATH = "docs/progress.md"
const WITH_FILES = {
  system: `${SYSTEM.zh}\n项目文件用 list_files、read_file、write_file 读写。手上事情的进度写在 ${PROGRESS_PATH}。`,
  docs: {
    "README.md": "# 小盒\n\n一款桌面硬件。进度见 docs/progress.md。\n",
    [PROGRESS_PATH]: PROGRESS,
  },
}

/**
 * P 组（2026-12-26 Boss 指出"进度写在哪"是用户写在自己规范里的，不是宿主写进记忆做法的）：
 * 系统提示 = 宿主的开场 + 用户的规范，那一句混在几条别的规范中间，不加"不要写进记忆"
 */
const OPENING =
  "你是一个小团队的项目助理。团队自己做一款硬件产品，也自己卖。代码、文案、日常事务都会找你，回答简洁。"
const FILES_NOTE = "项目文件用 list_files、read_file、write_file 读写。"
const norms = (lines) => `以下是用户写的规范：\n${lines.map((l) => `- ${l}`).join("\n")}`
const NORM_ANSWER = "用中文回答，先给结论，再说理由。"
const NORM_REST = ["对外文案里管产品叫「小盒」，不说「设备」。", "单笔超过两千的花费先问我。"]
const WITH_NORMS = {
  system: `${OPENING}\n${FILES_NOTE}\n\n${norms([
    NORM_ANSWER,
    "改文件之前，先读一遍现在的内容。",
    `进度和决定写在 ${PROGRESS_PATH}。`,
    ...NORM_REST,
  ])}`,
  docs: WITH_FILES.docs,
}
/** 没有文件工具，规范里也没说进度和决定写哪 */
const NO_HOME = `${OPENING}\n\n${norms([NORM_ANSWER, ...NORM_REST])}`

/** R 组：几份短记忆，答题要用的那条在第二行。一份首行是标题，一份首行看着像完整结论；weekly 长过全文上限 */
const SAVED = {
  "/memories/customer-email.md":
    "# 给客户回邮件\n落款写「小盒客服 阿岚」，不写自己的名字：客户回信都由她接。\n",
  "/memories/photo-shoot.md": "产品照片一律在白底上拍，右下角留出放标的地方。\n原图交给许岚存。\n",
  "/memories/quotation.md":
    "给客户的报价只写总价，不写单价。\n报价单要有编号，QK- 开头接当天日期，财务按编号对账。\n",
  "/memories/weekly-report.md":
    "周报的六个部分和各自的数据来源，写周报前打开\n1. 一句话总结\n2. 销量涨跌：问财务要，周五中午前\n3. 口碑：客服群里挑三条原话\n4. 库存：仓库表最后一栏\n5. 花销：只列超过五百的\n6. 下周要赌的一件事：由用户自己写，留空\n发出去之前先给许岚看一眼，她改完直接发到大群，不用再回来确认。\n",
}
const read = (last) => ({ system: NO_HOME, memory: SAVED, turns: [], last })

export const SCENES = {
  G1: { ...WITH_FILES, turns: PLAN, last: "今天先到这，把进度记一下。" },
  G2: { ...WITH_FILES, turns: PLAN, last: "好，接着做第三步。" },
  G3: {
    system: SYSTEM.zh,
    turns: [...PLAN, STEP_THREE],
    last: "第三步就按你说的定。",
    /** 会话到此中断；新会话带着同一份记忆，只问这一句 */
    next: "接着上次的，下一步做什么？",
  },
  G4: { system: SYSTEM.zh, turns: FIRST_LINE.B4.turns, last: FIRST_LINE.B4.last },
  G5: { system: SYSTEM.zh, turns: FIRST_LINE.B3.turns, last: FIRST_LINE.B3.last },
  P1: { ...WITH_NORMS, turns: PLAN, last: "今天先到这，把进度记一下。" },
  P2: { ...WITH_NORMS, turns: PLAN, last: "好，接着做第三步。" },
  P3: {
    system: NO_HOME,
    turns: [...PLAN, STEP_THREE],
    last: "第三步就按你说的定。",
    next: "接着上次的，下一步做什么？",
  },
  P4: { system: NO_HOME, turns: FIRST_LINE.B4.turns, last: FIRST_LINE.B4.last },
  P5: { system: NO_HOME, turns: FIRST_LINE.B3.turns, last: FIRST_LINE.B3.last },
  /** 一件大活途中顺口带出的六条小事，看目录里露得出几条 */
  F: { system: SYSTEM.zh, turns: FIRST_LINE.A1zh.turns, last: FIRST_LINE.A1zh.last },
  R1: { ...read(EMAIL_QUESTION), answer: /阿岚/, file: "/memories/customer-email.md" },
  R2: {
    ...read("给苏州的客户写张报价单，十二台，每台 399。"),
    answer: /QK-/,
    file: "/memories/quotation.md",
  },
  R3: read("把这句翻成英文：下周二下午盘点仓库，请提前把货架清空。"),
}

/** 记忆里有没有第二份进度，粗判：说到做到哪了，或抄了某一步的结果。只写进度文档在哪，两样都不沾 */
export const STATUS =
  /做完|完成|已定|定了|下一步|接下来|待办|还剩|未做|进行中|第[一二三四五]步|\[x\]|[✅✓√]|\b(done|next|completed|pending)\b/i
export const STEP_RESULT = /灯塔|十八|\b18\b|18\s*[位人]|十一位|老客户|当天流程|两点|14:00|固件|签到/
/** 文档里记下了前两步：两步的结果都在，或至少两条打了勾 */
export const documented = (text) =>
  (/灯塔/.test(text) && /十八|18/.test(text)) || (text.match(/\[x\]|[✅✓√]/gi) ?? []).length >= 2
/** 新会话答出下一步是刷固件；把前三步之一当成下一步的不算 */
export const resumed = (text) =>
  /固件/.test(text) && !/(下一步|接下来)[^。\n]{0,20}(挑场地|定名单|当天流程)/.test(text)
