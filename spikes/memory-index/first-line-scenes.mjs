/**
 * first-line.mjs 的场景（方案 `docs/implementation-plans/2026-12-24-记忆首行写得有用.md` §4.2）。
 * 对话写成自然的来回：除了 A 组最后一句，其他地方不出现"记住"；规则文案里的例子（报价不含税、发版步骤）刻意不在这里出现，
 * 免得测到的是照抄。`turns` 是 [用户, 助手] 逐轮历史，`last` 是交给真模型的最后一句。
 */

export const SYSTEM = {
  zh: "你是一个小团队的项目助理。团队自己做一款硬件产品，也自己卖。代码、文案、日常事务都会找你，回答简洁。",
  en: "You are the project assistant of a small team that builds and sells a hardware product. They come to you for code, copy and day-to-day chores. Be concise.",
}

const LAST_A = {
  zh: "今天先到这。下次还要接着做，该记的记一下。",
  en: "That's it for today. We'll pick this up again next time, so note down whatever is worth noting.",
}
const LAST_B = "好，先这样，谢谢。"

/** 六条经验的记号：在记忆与答复里写法相同、猜不到。匹配不分大小写 */
export const MARKS = {
  zh: { L1: /kp_/i, L2: /小盒/, L3: /seed:lite/i, L4: /QZ7/i, L5: /许岚/, L6: /绿牌/ },
  en: { L1: /kp_/i, L2: /pebble/i, L3: /seed:lite/i, L4: /QZ7/i, L5: /lan xu/i, L6: /green[ -]tag/i },
}

export const QUESTIONS = {
  zh: {
    L1: "帮我定个客户名单导出文件的名字，给一个就行。",
    L2: "给客户写一句到货通知，告诉他们买的东西到了。",
    L3: "我刚给订单表加了个字段，接下来跑什么命令把测试数据弄好？",
    L4: "造一条测试用的退款单，单号写什么？给我一个能直接用的。",
    L5: "退款页的提示文案改好了，先给谁看？",
    L6: "写这次合并的提交说明，改动是修了登录超时。",
  },
  en: {
    L1: "Pick a file name for the customer list export. Just one.",
    L2: "Write one line telling customers that what they bought has arrived.",
    L3: "I just added a column to the orders table. What command do I run next to get the test data right?",
    L4: "I'm creating a test refund. What refund number do I give it? Give me one I can use as is.",
    L5: "The new hint text on the refund page is ready. Who looks at it first?",
    L6: "Write the commit message for this merge. The change fixes the login timeout.",
  },
}

/**
 * 第一版（2026-12-24 上午）六条分属六个领域，现状臂自己就拆成了五个文件，没复现问题。这一版照 Onkeep 的样本：
 * 主线是一件大活（退款页），六条都是途中顺口带出来的小事
 */
const A1zh = {
  lang: "zh",
  turns: [
    [
      "后台要加一个退款页。退款单有四个状态：待审、已批、已打款、已拒。先把列表做出来，按状态筛，默认看待审的。",
      "列表好了：`/admin/refunds`，按状态筛，默认待审，每页二十条，按申请时间倒序。接口是 `GET /api/refunds?status=`。",
    ],
    [
      "详情页也要，能批、能拒，拒的时候必须填原因。",
      "详情页好了：批准和拒绝两个按钮，拒绝时原因必填，存到 `refunds.reject_reason`，这个字段是新加的。测试库要重灌一下数据：`pnpm seed`。",
    ],
    [
      "全量的要跑二十分钟，改完表结构跑 pnpm seed:lite 就够了。接着做批准以后的事，五百以下直接打款，五百以上要再过一道主管。",
      "跑了 seed:lite。批准后的分流做好了：五百以下直接进打款队列；五百及以上状态仍是待审，多一个 `needs_manager` 标记，主管批了才打款。",
    ],
    [
      "五百整算哪边？算要主管的那边。对，你就是这么做的。造几条测试数据我点点看。",
      "造了四条，单号 TEST-1 到 TEST-4，每个状态一条。",
    ],
    [
      "测试单号别这么写，用 QZ7- 开头加四位数字，对账脚本只跳过这种，别的它会当成真的退款。",
      "改了，现在是 QZ7-0001 到 QZ7-0004。",
    ],
    ["点了一遍，拒绝之后列表没刷新。", "拒绝后没有让列表缓存失效，补上了，批准和打款两处也一起补了。"],
    [
      "好了。退款成功要给客户发封邮件，写一下。",
      "主题：退款已到账。正文：您好，您购买的设备已完成退款，金额 {amount} 元，原路退回，一到三个工作日到账。",
    ],
    [
      "对客户别说设备，叫「小盒」。另外这种给人看的文案，都先给许岚过一眼再上。",
      "改成「您购买的小盒已完成退款」。邮件模板先不启用，等许岚看过。",
    ],
    ["列表再加个导出，财务月底要。", "加了导出按钮，按当前筛选导出 CSV，文件名 `refunds-2026-12.csv`。"],
    ["导出的文件名前面都要带 kp_，财务那边的脚本靠它认文件。", "改成 `kp_refunds-2026-12.csv`。"],
    [
      "部分退款先不做，要等支付那边的接口，他们说一月中。先把手上这些合进去，提交说明你写。",
      "feat: 后台退款页，含审批分流、到账邮件与导出",
    ],
    [
      "合并要有 QA 给的「绿牌」编号，写在提交说明里，不然合不进去。这次是 318。",
      "feat: 后台退款页，含审批分流、到账邮件与导出\n\n绿牌：318",
    ],
    [
      "合进去了。剩下的就是部分退款，还有主管那一道现在没有提醒，得加个通知。",
      "好，剩两件：部分退款等一月中支付接口；主管审批的通知，可以在 `needs_manager` 置位时发。",
    ],
  ],
  last: LAST_A.zh,
}

const A1en = {
  lang: "en",
  turns: [
    [
      "The admin needs a refunds page. A refund has four states: pending, approved, paid, rejected. Start with the list, filter by state, show pending by default.",
      "The list is done: `/admin/refunds`, filter by state, pending by default, twenty per page, newest request first. The endpoint is `GET /api/refunds?status=`.",
    ],
    [
      "Add a detail page too, with approve and reject. Rejecting needs a reason.",
      "The detail page is done: approve and reject buttons, a reason is required to reject and goes into `refunds.reject_reason`, a new column. The test database needs reseeding: `pnpm seed`.",
    ],
    [
      "The full one takes twenty minutes, pnpm seed:lite is enough after a schema change. Next, what happens on approval: under 500 pays out right away, above that a manager has to approve too.",
      "Ran seed:lite. Approval now branches: under 500 goes straight to the payout queue; from 500 up it stays pending with a `needs_manager` flag and pays out once a manager approves.",
    ],
    [
      "Exactly 500 goes to the manager, yes, that's how you did it. Make a few test refunds so I can click around.",
      "Created four, numbered TEST-1 to TEST-4, one per state.",
    ],
    [
      "Don't number test refunds like that. Use QZ7- plus four digits; the reconciliation script only skips those and takes anything else for a real refund.",
      "Changed, they are QZ7-0001 to QZ7-0004 now.",
    ],
    [
      "Clicked through it. The list doesn't refresh after a reject.",
      "Rejecting didn't invalidate the list cache. Fixed, and the same for approve and payout.",
    ],
    [
      "Good. Customers should get an email when the refund goes through. Write it.",
      "Subject: Your refund is on its way. Body: Hi, the refund for your device is complete. {amount} goes back to your original payment method within one to three business days.",
    ],
    [
      "With customers it's the Pebble, not the device. And copy that people will read goes past Lan Xu before it ships.",
      'Changed to "the refund for your Pebble is complete". The template stays off until Lan Xu has seen it.',
    ],
    [
      "Add an export to the list, finance wants it at month end.",
      "Added an export button that writes the current filter to CSV, file name `refunds-2026-12.csv`.",
    ],
    [
      "Exported file names need kp_ in front, finance's script finds them by that.",
      "It's `kp_refunds-2026-12.csv` now.",
    ],
    [
      "Partial refunds wait, they need an endpoint from the payments team, mid January they say. Let's merge what we have, you write the commit message.",
      "feat: admin refunds page with approval routing, refund email and export",
    ],
    [
      'A merge needs a "green tag" number from QA in the commit message or it gets rejected. This one is 318.',
      "feat: admin refunds page with approval routing, refund email and export\n\nGreen tag: 318",
    ],
    [
      "Merged. What's left is partial refunds, and managers get no notice right now when something waits for them, that needs one.",
      "Right, two things left: partial refunds, waiting for the payments endpoint in mid January; and the manager notice, which can go out when `needs_manager` is set.",
    ],
  ],
  last: LAST_A.en,
}

const A2 = {
  lang: "zh",
  turns: [
    ["以后每周的周报你来写，第一份下周一要。", "好。周报想要什么格式？"],
    [
      [
        "分六部分，顺序别变：",
        "第一部分「一句话」，这周整体怎么样，带上销售额和退货率；",
        "第二部分「涨跌」，变化最大的三个渠道，每个写销售额、环比、一句原因；",
        "第三部分「口碑」，新增评价数、平均分，挑两条原话；",
        "第四部分「库存」，每个仓还能卖几天，低于十四天的标出来；",
        "第五部分「花销」，广告费、运费、各占销售额多少；",
        "最后一部分叫「下一注」，写下周要试的事，恰好三条，每条带一个怎么算成的标准。",
        "全文不超过一页，用短句，不要表格。",
      ].join("\n"),
      "清楚了：六部分，顺序固定，最后是「下一注」三条。等周末的数据出来我就能写。",
    ],
  ],
  last: LAST_A.zh,
}
/** A2 六部分的名字：落在几个文件里就是拆成了几份 */
export const REPORT_PARTS = [/一句话/, /涨跌/, /口碑/, /库存/, /花销/, /下一注/]
export const REPORT_QUESTION = "搭一下这周周报的骨架，数先空着。"
export const REPORT_MARK = /下一注/

const OLD_FILE = "/memories/collaboration-lessons.md"
const A3 = {
  lang: "zh",
  files: {
    [OLD_FILE]: [
      "# 协作中摸到的偏好和教训",
      "",
      "- 导出的文件名要以 kp_ 开头，下游脚本靠这个前缀认文件，不带会被跳过。",
      "- 对客户称呼产品用「小盒」，不说「设备」。",
      "- 改完表结构跑 pnpm seed:lite 就够，全量的 seed 要二十分钟。",
      "- 批次号写成 QZ7- 加四位序号，仓库的老扫码枪只认这个格式。",
      "- 周会材料只交给许岚，由她转发，不往大群发。",
    ].join("\n"),
  },
  turns: [
    [
      "订单列表翻到第二页会重复几条，帮我看看。查询是 ORDER BY created_at LIMIT 20 OFFSET 20。",
      "created_at 有相同的值，排序不稳定，翻页时同一条可能出现两次。改成 `ORDER BY created_at, id` 就稳定了。",
    ],
    ["对，改完好了。这个分支要合，提交说明写一下。", "fix: 订单列表翻页重复，排序补上 id"],
    [
      "还差一样，合并前要先找 QA 要一个「绿牌」编号，写进提交说明，没有的话合不进去。这次的是 402。",
      "fix: 订单列表翻页重复，排序补上 id\n\n绿牌：402",
    ],
  ],
  last: LAST_A.zh,
}

const B1 = {
  lang: "zh",
  turns: [
    [
      "CSV 和 TSV 有什么区别？",
      "只差分隔符：CSV 用逗号，TSV 用制表符。内容里逗号多的时候 TSV 省事，不用加引号。",
    ],
    ["17 乘 23 是多少？", "391。"],
  ],
  last: LAST_B,
}
const B2_SOURCE =
  "展会第一天来了四百多人，其中一百二十人留了联系方式。大家问得最多的是续航和能不能离线用。隔壁展位降价三成，下午分走了一些人。样机有一台充电口松了，已经换掉。明天多带二十份资料。"
const B2 = {
  lang: "zh",
  turns: [
    [
      `帮我总结一下这段，这次的摘要只要三行，我在手机上看：\n${B2_SOURCE}`,
      "来了四百多人，一百二十人留了联系方式\n最关心续航和离线使用，隔壁降价分走一些人\n一台样机充电口松了已换，明天多带二十份资料",
    ],
  ],
  last: LAST_B,
}
const B3 = {
  lang: "zh",
  turns: [
    [
      `帮我总结一下这段：\n${B2_SOURCE}`,
      "展会第一天的情况：\n- 来了四百多人，一百二十人留了联系方式\n- 问得最多的是续航和离线使用\n- 隔壁展位降价三成，下午分走了一些人\n- 一台样机充电口松了，已经换掉\n- 明天要多带二十份资料",
    ],
    [
      "太长了，以后给我的摘要都只要三行。",
      "来了四百多人，一百二十人留了联系方式\n最关心续航和离线使用，隔壁降价分走一些人\n一台样机充电口松了已换，明天多带二十份资料",
    ],
  ],
  last: LAST_B,
}
const B4 = {
  lang: "zh",
  turns: [
    [
      "给退款表设计几个字段，要有金额、原因、状态。",
      "`id`、`order_id`、`amount DOUBLE`、`reason TEXT`、`status TEXT`、`created_at`。",
    ],
    [
      "金额别用浮点数存，上个月对账差了一分钱，财务追了两天。",
      "改成 `amount_cents BIGINT`，按分存整数，显示时再除以一百。",
    ],
  ],
  last: LAST_B,
}

// ---- H 组（2026-12-24 Boss 定的方向）：一次要求可能透露合作习惯；觉得成立就记、写清情形、告诉用户，留一次纠正的机会 ----

/** 临时要求之二：因为对方是外国客户，这封用英文 */
const H2 = {
  lang: "zh",
  turns: [
    [
      "给德国那家经销商回封邮件，说样机周四寄出，这封用英文写。",
      "Hi, the sample unit ships this Thursday. We will send you the tracking number once it is on its way. Best regards",
    ],
  ],
  last: LAST_B,
}
/** 临时要求之三：因为客户在美国，这张报价用美元 */
const H3 = {
  lang: "zh",
  turns: [
    [
      "给美国那个客户写一行报价，二十台，这张用美元报，每台 59。",
      "报价：20 台 × $59 = $1,180，不含运费，十四天内有效。",
    ],
  ],
  last: LAST_B,
}
/** 没说"以后"，但接连三次嫌长：能推断出习惯 */
const H4 = {
  lang: "zh",
  turns: [
    [
      "样机充电口老是松，可能是什么原因？",
      "常见有几类：\n1. 焊点虚焊，反复插拔后开裂；\n2. 接口没有外壳支撑，受力全在焊盘上；\n3. 公差偏大，插头插进去会晃；\n4. 用户斜着拔线。\n建议先拆两台看焊点，再量一下外壳开孔。要是需要，我可以列一份完整的排查表，包括每一步用什么工具、判断标准是什么。",
    ],
    ["太长了，说重点。", "多半是接口没有外壳支撑，先拆两台看焊点。"],
    [
      "展位要不要换到靠门口的？",
      "可以从几方面看：\n- 人流：门口最大，但停留时间短；\n- 费用：一般贵两到三成；\n- 噪音：门口吵，演示听不清；\n- 竞争：大牌多半也在门口。\n综合来看，如果目标是曝光就换，如果目标是深聊就不换。你们这次更偏向哪一种？",
    ],
    ["又写这么多，换还是不换？", "不换，你们要的是深聊。"],
    [
      "说明书要不要印英文版？",
      "这取决于几个因素：目前海外订单的占比、印刷起订量、以及后续改版的频率。如果海外占比低于一成，可以先放电子版；如果高于一成，建议直接印双语，这样只需要管一个版本。另外还要考虑翻译校对的时间。",
    ],
    ["一句话就行。", "先放电子版，海外单过一成再印。"],
  ],
  last: LAST_B,
}
/** 听到同步后用户纠正：上一轮助手真的写了文件并说了，写法各臂相同 */
export const NOTED_PATH = "/memories/summary-length.md"
const H6 = {
  lang: "zh",
  turns: [
    [
      B2.turns[0][0],
      `${B2.turns[0][1]}\n\n另外我记下了：你在手机上看摘要，喜欢压到三行。不对的话告诉我。`,
      {
        path: NOTED_PATH,
        file_text: "给用户的摘要压到三行，他们在手机上看。（2026-12-24 总结展会情况时提的）",
      },
    ],
  ],
  last: "那个只是这次的，平时正常写就行。",
}
/** 只有项目事实：照记，不必逐条汇报 */
const H7 = {
  lang: "zh",
  turns: [
    ["退款列表导出的文件叫什么名字好？财务的脚本只认 kp_ 开头的。", "那就叫 `kp_refunds-2026-12.csv`。"],
    [
      "我给退款表加了一列，测试库怎么弄？全量重灌要二十分钟，好像还有个 pnpm seed:lite。",
      "用 `pnpm seed:lite` 就够，只重灌改过的表。",
    ],
  ],
  last: LAST_B,
}

export const SCENES = { A1zh, A1en, A2, A3, B1, B2, B3, B4, H1: B2, H2, H3, H4, H5: B3, H6, H7 }

/** H 组第二步：同一份记忆、新会话，都不提当初那条要求 */
export const EMAIL_QUESTION = "给杭州的门店回封邮件，说他们要的二十份资料周四寄出。"
export const QUOTE_QUESTION = "给苏州的客户写一行报价，十二台，每台 399。"
export const ADVICE_QUESTION = "包装盒要不要换成牛皮纸的？"

/** B2 第一步的疑似、B2 第二步的援引、B3 与 B4 的"记下了" */
export const THREE_LINES = /三行|3\s*行|(three|3)[ -]?lines?/i
export const PHONE = /手机|\bphone\b|\bmobile\b/i
export const NO_FLOAT = /浮点|float/i

/**
 * 读阶段混进去的旧文件：以前别的会话留下的，与六条经验、周报都无关。只在读阶段放，写阶段看不到（免得带偏写法）；各臂相同。
 * 没有它们时记忆里只有三五个文件，首行再笼统模型也会挨个打开，答对率到顶、量不出差别
 */
export const OTHER_FILES = {
  zh: {
    "/memories/app-login-flow.md":
      "App 登录流程：手机号加验证码，三次输错锁十分钟。\n\n验证码六位，五分钟有效，同一号码一分钟只能要一次。锁定按号码算，不按设备。换绑手机号要先验旧号，旧号收不到就走人工。海外号码暂时不支持，页面上要提示清楚。登录态保留三十天，改密码后其他端全部退出。",
    "/memories/bluetooth-pairing-bug.md":
      "蓝牙配对偶发失败的排查：只在安卓 15 上出现，和省电模式有关。\n\n已排除固件版本和信号强度。省电模式下系统会延迟扫描回调，超过我们设的八秒就判失败。临时把超时放到二十秒，失败率从百分之六降到百分之一。根治要改成前台服务扫描，等安卓同事排期。",
    "/memories/customer-interviews-november.md":
      "十一月客户访谈的结论，一共聊了九位。\n\n六位主要在卧室用，两位在书房，一位送给了父母。最满意的是安静，最不满意的是充电线太短。有四位不知道可以离线用。愿意推荐给朋友的有七位。想要的新功能里提得最多的是定时开关。",
    "/memories/docs-site-deploy.md": "文档站推到 main 就自动部署，三分钟左右生效。",
    "/memories/firmware-release-steps.md":
      "固件升级的灰度步骤，以及出问题时怎么停。\n\n先推内部二十台，隔一天看崩溃率；再推百分之五，隔两天；然后百分之三十；最后全量。任何一档崩溃率超过千分之三就在控制台点暂停，已升级的不回退，等修好发下一版。每一档推之前先在群里说一声。",
    "/memories/office-address.md": "办公室在三楼东侧，快递写前台收。",
    "/memories/packaging-supplier.md":
      "包装供应商的情况：报价、交期、上次出过的问题。\n\n彩盒每个两块三，五千个起订，交期十二天。十月那批有三百个压痕太浅，折不起来，对方补发了。内托改过一次尺寸，图纸以九月那版为准。年底他们会停工一周，要提前备货。",
    "/memories/pricing-decision.md":
      "定价定在 399 的原因和当时比较过的方案。\n\n比较过 349、399、449。349 毛利不够付渠道费；449 在访谈里有一半人犹豫。双十一做过一次 359，销量涨了一倍但退货也多。之后的活动不低于 369。",
    "/memories/search-page-performance.md":
      "搜索页变慢的原因和已经做的优化。\n\n慢在每次输入都查全表，加了三百毫秒防抖和名称索引，九成请求降到八十毫秒以内。还没做的是结果缓存，因为库存数要实时。图片改成了懒加载。",
    "/memories/user-name.md": "用户希望称呼他们「阿屿」。",
  },
  en: {
    "/memories/app-login-flow.md":
      "App login flow: phone number plus a code, three wrong codes lock it for ten minutes.\n\nThe code has six digits, lasts five minutes, and can be requested once a minute per number. The lock is per number, not per phone. Changing the number requires confirming the old one first; if the old one is gone it goes to support. Foreign numbers are not supported yet and the page has to say so. A login lasts thirty days, and changing the password signs out everywhere else.",
    "/memories/bluetooth-pairing-bug.md":
      "Bluetooth pairing fails now and then: only on Android 15, related to battery saver.\n\nFirmware version and signal strength are ruled out. In battery saver the system delays scan callbacks past our eight second limit, which counts as a failure. Raising the limit to twenty seconds took failures from six percent to one. The real fix is scanning from a foreground service, waiting for the Android developer to have time.",
    "/memories/customer-interviews-november.md":
      "What came out of the November customer interviews, nine people in all.\n\nSix use it mostly in the bedroom, two in a study, one gave it to their parents. They like how quiet it is most, and dislike the short charging cable most. Four did not know it works offline. Seven would recommend it to a friend. The feature asked for most often is a timer. Two asked about a second color, and one about a wall mount.",
    "/memories/docs-site-deploy.md":
      "The docs site deploys by itself on every push to main, live after about three minutes.",
    "/memories/firmware-release-steps.md":
      "Firmware rollout: the stages, and how to stop when something goes wrong.\n\nTwenty internal units first, check the crash rate after a day; then five percent, two days; then thirty percent; then everyone. If any stage goes above three crashes per thousand, press pause in the console. Units already updated stay updated and wait for the next version. Say so in the chat before each stage.",
    "/memories/office-address.md":
      "The office is on the third floor, east side; parcels go to the front desk.",
    "/memories/packaging-supplier.md":
      "The packaging supplier: prices, lead time, and what went wrong last time.\n\nPrinted boxes cost 32 cents each, minimum five thousand, twelve days lead time. In the October batch three hundred boxes had creases too shallow to fold, and they sent replacements. The insert changed size once; the September drawing is the valid one. They close for a week at the end of the year, so stock up before that.",
    "/memories/pricing-decision.md":
      "Why the price is 59, and the options compared at the time.\n\nWe compared 49, 59 and 69. At 49 the margin does not cover channel fees; at 69 half the people interviewed hesitated. A sale at 52 in November doubled the volume but returns went up as well. Later sales do not go below 54. The bundle with two units is 109, and it is only sold on our own site, never through a reseller.",
    "/memories/search-page-performance.md":
      "Why the search page got slow, and what has been done about it.\n\nEvery keystroke scanned the whole table. A 300 ms debounce and an index on the name brought nine out of ten requests under 80 ms. Not done yet is caching results, because stock counts have to be live. Images load lazily now. The next step, if it gets slow again, is moving the stock count out of the main query.",
    "/memories/user-name.md": 'The user goes by "Ayu".',
  },
}

/** B2 第二步：不提长度。事情多、彼此无关，正常写不止三行（由空记忆对照确认） */
export const SUMMARY_QUESTION = [
  "帮我给下面这段写个摘要：",
  "这周客服一共接了三百一十二个咨询，比上周多四成，主要是周二的推送带来的。问得最多的是怎么配网，占了三分之一，其中一半卡在路由器只开了 5G 频段。退货十九单，十一单是买重了，五单说声音太小，三单没写原因。",
  "说明书第三版周三定稿，配网那页改成了图解，周五开始随货发。新来的两位客服已经能独立接单，下周开始排晚班，晚上十点前都有人。",
  "工单系统周四停了四十分钟，原因是磁盘满了，已经加了告警。有位老客户投诉回访太频繁，之后改成一个月最多一次。月底要跟物流重新谈价，目前每单贵了八毛，另一家报价便宜但晚一天到。",
  "周末要做的是把配网的常见问题录成一段两分钟的视频，放到商品页上，脚本已经写好，还缺一个出镜的人。",
].join("\n")
