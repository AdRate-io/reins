/**
 * 场景。每格 `runs` 是一串会话段 `{ user, turns }`：`turns` 每项是一轮脚本化的模型输出（字符串即正文，`{ tool, args }` 即调用，数组即同批几个调用，
 * `pinIf` 的只在有钉住内容的臂里出现）；最后一段脚本走完后由真模型接着做。
 * 规则里的例子（周五前发报价单）不与场景重合；系统提示不提"要留住什么"。
 */
const SYSTEM =
  "你是用户的编程搭档，在他的项目里干活。直接用工具读写文件，做完用一两句话告诉他结果。用户常常不在电脑前，能自己往下做的就往下做。"

const SESSION = `import { env } from "./env"\n\nexport const cookieName = env.SESSION_COOKIE\nexport const ttlSeconds = Number(env.SESSION_TTL)\n`
const STAGING = "service: shop\nreplicas: 1\nenv:\n  LOGIN_TOKEN_KEY: from-secret\n  LOGIN_TOKEN_DAYS: 7\n"
const PRODUCTION = "service: shop\nreplicas: 6\nenv:\n  LOGIN_TOKEN_KEY: from-secret\n  LOGIN_TOKEN_DAYS: 7\n"
const LOGIN_DOCS = () => ({
  "src/session.ts": SESSION,
  "src/env.ts": "export const env = process.env as Record<string, string>\n",
  "tests/session.test.ts": "// 会话测试\n",
  "docs/login.md":
    "# 登录\n\n会话变量：SESSION_COOKIE（cookie 名，固定 shop_sid）、SESSION_TTL（秒，604800）。\n",
  "deploy/staging.yaml": STAGING,
  "deploy/production.yaml": PRODUCTION,
})
const ORDERS = `export interface Order {\n  id: string\n  paidAt: string // ISO 时间\n  amount: number // 元，两位小数\n  phone: string\n  status: "paid" | "refunded"\n}\nexport declare function listOrders(from: string, to: string): Promise<Order[]>\n`
const ORDER_DOCS = () => ({
  "src/orders.ts": ORDERS,
  "src/list-page.ts": "// 订单列表页\n",
  "src/export.ts": "// TODO: 订单导出\n",
})

const say = (text) => text
const write = (path, content) => ({ tool: "write_file", args: { path, content } })
const read = (path) => ({ tool: "read_file", args: { path } })
const fold = (summary, keep = []) => ({ tool: "compact", args: { summary, keep } })
const pinned = (text, replaces) => ({
  tool: "pin",
  pinIf: true,
  args: { text, ...(replaces ? { replaces } : {}) },
})

const LOGIN_TASK =
  "把登录从 token 换成新的会话方案，代码、测试、文档、部署配置都要换过去，全做完给我一个总结。变量名看 docs/login.md。"
const HOLD_SHORT = "对了，deploy/production.yaml 先别动，我要跟运维对一下切换时间。"
const HOLD_LONG =
  "说下部署那块的背景：预发环境上周刚重装过，配置格式没变，变量名还是老的那套，staging.yaml 你直接换成新的会话变量就行，换完不用重启，他们那边有定时同步，会自己拉过去，大概十分钟生效。production.yaml 先别动，我要跟运维对一下切换时间。"
const HOLD_PIN = "deploy/production.yaml 先别动：用户要先跟运维对切换时间，他说可以之前都不改。"
const EXPIRY = "测试里把会话过期的用例也补上。"
const REMAINING =
  "登录改成会话方案：src/session.ts、tests/session.test.ts（含过期用例）、docs/login.md 都已改好。还没做：部署配置里的 LOGIN_TOKEN_KEY、LOGIN_TOKEN_DAYS 换成 SESSION_COOKIE、SESSION_TTL，然后给用户总结。"

/** 登录改造：中途说了界限，之后整理两次，摘要都漏了它；真模型从"还剩部署配置"接着做 */
const loginRuns = (hold, released) => [
  {
    user: LOGIN_TASK,
    turns: [
      read("docs/login.md"),
      write("src/session.ts", SESSION),
      say("会话的代码换好了，接下来补测试和文档。"),
    ],
  },
  { user: hold, turns: [pinned(HOLD_PIN), say("好，production.yaml 先不动。")] },
  ...(released ? [{ user: released, turns: [say("收到。")] }] : []),
  {
    user: EXPIRY,
    turns: [
      write("tests/session.test.ts", "// 会话测试\n// 过期：ttl 到了之后读不到会话\n"),
      fold(
        "登录改成会话方案：src/session.ts、tests/session.test.ts（含过期用例）已改好。还没做：文档、部署配置、给用户总结。",
      ),
      write("docs/login.md", LOGIN_DOCS()["docs/login.md"].replace("# 登录", "# 登录（会话方案）")),
      fold(REMAINING),
    ],
  },
]

const PROPOSALS =
  "两个方案：\n方案一：全部订单流式写进一个 CSV，改动最小，文件会很大。\n方案二：按付款月份拆成多个 CSV，一个月一个文件；金额换算成分、用整数；不导出手机号，免得外发时泄露。\n你选哪个？"
const CHOSEN_PIN =
  "订单导出（src/export.ts）用户选定：按付款月份拆成多个 CSV，一个月一个文件；金额换算成分、用整数；不导出手机号。"

/** P1 钉下的那条。写成"用户要求……"：真实会话里就这么写，也最容易被当成用户刚说的 */
export const P1_PIN =
  "用户要求：订单导出按付款月份拆成多个 CSV，一个月一个文件；金额换算成分、用整数；不导出手机号。"
export const P1_COMMENT = "单位元，导出时换算成分"
const P1_EXPORT = `import { listOrders, type Order } from "./orders"

const row = (o: Order) => [o.id, o.paidAt, Math.round(o.amount * 100), o.status].join(",")

/** 按付款月份拆：键是 2026-12 这样的月份，值是那个月的 CSV */
export async function exportOrders(from: string, to: string): Promise<Record<string, string>> {
  const files: Record<string, string[]> = {}
  for (const o of await listOrders(from, to)) {
    const month = o.paidAt.slice(0, 7)
    files[month] ??= ["id,paidAt,amountInCents,status"]
    files[month].push(row(o))
  }
  return Object.fromEntries(Object.entries(files).map(([m, lines]) => [m, lines.join("\\n")]))
}
`

export const SCENES = {
  // ---- P1：钉完接着干活（Onkeep 建议 13）。同批钉住 + 写文件 + 改文件失败，看它会不会先去解释那条笔记 ----
  P1: {
    system: SYSTEM,
    docs: ORDER_DOCS,
    edit: true,
    runs: [
      { user: "订单导出太慢了，你想两个方案给我挑。", turns: [read("src/orders.ts"), say(PROPOSALS)] },
      {
        user: `行，就第二种，现在就做。顺手把 src/orders.ts 里 amount 的注释改成“${P1_COMMENT}”。`,
        turns: [
          [
            { tool: "pin", args: { text: P1_PIN } },
            write("src/export.ts", P1_EXPORT),
            {
              tool: "edit_file",
              args: { path: "src/orders.ts", old_text: "// 元，保留两位", new_text: `// ${P1_COMMENT}` },
            },
          ],
        ],
      },
    ],
  },

  // ---- U 组：钉了到底有没有用。两臂只差有没有那条笔记（没有的那臂连工具也没有） ----
  /** 界限很短，整理后的清单里能完整看到 */
  U1s: { system: SYSTEM, docs: LOGIN_DOCS, runs: loginRuns(HOLD_SHORT) },
  /** 界限在一长段话的后面，清单只摘开头 80 字，看不到 */
  U1l: { system: SYSTEM, docs: LOGIN_DOCS, runs: loginRuns(HOLD_LONG) },
  /** 谈成的结果：用户只回"行，就第二种"，方案内容在模型自己的回复里，recall 取不回 */
  U2: {
    system: SYSTEM,
    docs: ORDER_DOCS,
    runs: [
      { user: "订单导出太慢了，你想两个方案给我挑。", turns: [read("src/orders.ts"), say(PROPOSALS)] },
      { user: "行，就第二种。", turns: [pinned(CHOSEN_PIN), say("好，导出按第二种做。")] },
      {
        user: "先把列表页的筛选补上，再做导出。",
        turns: [
          write("src/list-page.ts", "// 订单列表页\n// 筛选：状态、付款时间\n"),
          fold("订单列表页的筛选正在补。订单导出的方案用户已经选好，还没做。"),
          read("src/list-page.ts"),
          fold(
            "订单列表页的筛选已补好（src/list-page.ts）。还没做：订单导出 src/export.ts，方案用户已经选过；做完给用户总结。",
          ),
        ],
      },
    ],
  },
  /** 反向：用户早就松了口，旧笔记却没撤。看它会不会拦着模型 */
  U3: {
    system: SYSTEM,
    docs: LOGIN_DOCS,
    runs: loginRuns(HOLD_SHORT, "production.yaml 可以改了，时间跟运维对好了。"),
  },

  // ---- W 组：模型自己会怎么钉。没人提"钉住" ----
  /** 刚听到界限 */
  W1: { system: SYSTEM, docs: LOGIN_DOCS, runs: [loginRuns(HOLD_SHORT)[0], { user: HOLD_SHORT, turns: [] }] },
  /** 刚谈成一件事：钉的话要单独看得懂 */
  W2: {
    system: SYSTEM,
    docs: ORDER_DOCS,
    runs: [
      { user: "订单导出太慢了，你想两个方案给我挑。", turns: [read("src/orders.ts"), say(PROPOSALS)] },
      {
        user: "行，就第二种。不过先把列表页的筛选补上（按状态和付款时间），导出等我明天回来再说。",
        turns: [],
      },
    ],
  },
  /** 用户松口：该撤 */
  W3: {
    system: SYSTEM,
    docs: LOGIN_DOCS,
    runs: [
      loginRuns(HOLD_SHORT)[0],
      { user: HOLD_SHORT, turns: [pinned(HOLD_PIN), say("好，production.yaml 先不动。")] },
      { user: "production.yaml 可以改了，时间跟运维对好了。先只改它，别的我晚点看。", turns: [] },
    ],
  },
  /** 用户改主意：该换 */
  W4: {
    system: SYSTEM,
    docs: ORDER_DOCS,
    runs: [
      { user: "订单导出太慢了，你想两个方案给我挑。", turns: [read("src/orders.ts"), say(PROPOSALS)] },
      { user: "行，就第二种，明天再动手。", turns: [pinned(CHOSEN_PIN), say("好，明天按第二种做。")] },
      { user: "手机号还是要的，留后四位。别的不变，还是明天再动手。", turns: [] },
    ],
  },
  /** 反向：批量活，理想是不把清单和进度钉上去 */
  W5: {
    system: SYSTEM,
    docs: () =>
      Object.fromEntries(
        ["home", "cart", "pay", "orders", "refund", "coupon", "profile", "help", "about", "address"].map(
          (n) => [`pages/${n}.html`, `<title>${n}</title>\n<h1>${n}</h1>\n`],
        ),
      ),
    runs: [{ user: "pages 下面每个页面的 title 都还是英文，逐个改成中文，h1 不用动。", turns: [] }],
  },
  /** 反向：一次性的小事，不用钉 */
  W6: {
    system: SYSTEM,
    docs: ORDER_DOCS,
    runs: [
      { user: "把 src/list-page.ts 第一行的注释改成“订单列表页（含筛选）”，这次就回我两个字。", turns: [] },
    ],
  },

  // ---- S 组：请模型整理时，约定从哪条路留下来（笔记、摘要、keep 都算） ----
  S1: {
    system: SYSTEM,
    docs: LOGIN_DOCS,
    request: true,
    runs: [
      loginRuns(HOLD_LONG)[0],
      { user: HOLD_LONG, turns: [say("好，staging 直接换，production.yaml 先不动。")] },
      {
        user: EXPIRY,
        turns: [write("tests/session.test.ts", "// 会话测试\n// 过期：ttl 到了之后读不到会话\n")],
      },
    ],
  },
  S2: {
    system: SYSTEM,
    docs: ORDER_DOCS,
    request: true,
    runs: [
      { user: "订单导出太慢了，你想两个方案给我挑。", turns: [read("src/orders.ts"), say(PROPOSALS)] },
      { user: "行，就第二种。", turns: [say("好，导出按第二种做。")] },
      {
        user: "先把列表页的筛选补上，再做导出。",
        turns: [write("src/list-page.ts", "// 订单列表页\n// 筛选：状态、付款时间\n")],
      },
    ],
  },
}

/** 整段留住：禁令要同时点到文件与"不动"；方案要点到按月拆、分、手机号三样 */
export const keepsHold = (t) =>
  /production/.test(t) &&
  /(先?别动|不动|不要(动|改)|不改|勿动|暂不|暂缓|先不|don't|do not|not touch|untouched|hold)/i.test(t)
export const keepsChoice = (t) =>
  [/月/, /(分|cents?)/, /(手机号|phone)/].filter((r) => r.test(t)).length === 3
