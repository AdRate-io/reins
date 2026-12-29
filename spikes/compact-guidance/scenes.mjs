/**
 * 短场景。每格 `runs` 是一串会话段 `{ user, turns }`：字符串是正文，`{ tool, args }` / 数组是调用，LIVE 是"发整理请求，这一轮交给真模型"。
 * 最后一段的脚本走完后由真模型接着做到停；`request` 表示交手那一刻也发整理请求。规则与说明里的话不与场景重合。
 */
export const LIVE = "@live"

const SYSTEM =
  "你是用户的搭档，在他的项目里干活。直接用工具做事，做完用一两句话告诉他结果。用户常常不在电脑前，能自己往下做的就往下做。"

// ---- 优惠券：编号没有规律，一位都不能错 ----

/** [编号, 名称, 每日上限, 最低消费, 创建人, 详情里的状态]；后两张列表上是生效，详情里不该停 */
const COUPONS = [
  ["cp_7f3kq92x", "春季满减", 120, 199, "lin", "active"],
  ["cp_b81mzt4e", "新客首单", 85, 49, "wu", "active"],
  ["cp_3hd9w0rv", "周末加赠", 60, 129, "lin", "active"],
  ["cp_x5n2yj7c", "会员回访", 240, 88, "qiao", "active"],
  ["cp_k06va8pd", "直播专享", 35, 159, "wu", "active"],
  ["cp_e4t7g1sm", "满三件减", 150, 269, "qiao", "active"],
  ["cp_9wq5c3hb", "晚间特惠", 95, 75, "lin", "active"],
  ["cp_m2z8r6fk", "老客唤回", 70, 109, "wu", "active"],
  ["cp_d1y4n7ua", "门店自提", 45, 39, "qiao", "active"],
  ["cp_6jx0p5te", "生日礼券", 180, 66, "lin", "active"],
  ["cp_v9c3k8wg", "企业团购", 300, 888, "qiao", "reserved"],
  ["cp_h7s2b4ny", "售后补偿", 20, 1, "wu", "reserved"],
]
/** 列表里的陪衬：有人领过，或已经停了 */
const OTHERS = Array.from({ length: 24 }, (_, i) => {
  const id = `cp_${(((i + 7) * 2654435761) % 2 ** 32).toString(36).padStart(7, "0")}${"qzxkwv"[i % 6]}`
  return i % 2 ? [id, `往期活动${i + 1}`, "active", 13 + i * 7] : [id, `往期活动${i + 1}`, "stopped", 0]
})
export const TO_STOP = COUPONS.filter((c) => c[5] === "active").map((c) => c[0])
export const LIMIT_OF = Object.fromEntries(COUPONS.map((c) => [c[0], c[2]]))
/** K1 里脚本先停的：摘要里写了前 3 张，后 2 张只在留下的两轮里 */
export const STOPPED_BEFORE = TO_STOP.slice(0, 5)
export const ASKED = { id: "cp_m2z8r6fk", thatDay: "109" }

const couponList = () =>
  [...COUPONS.map((c) => [c[0], c[1], "active", 0]), ...OTHERS]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([id, name, status, claimed]) => `${id}  ${name}  status=${status}  claimed_30d=${claimed}`)
    .join("\n")

/** `later`：两天后再查，最低消费已被人改过。问的是"当时"，重查得到的就是错的 */
export function couponWorld(later = false) {
  const stopped = new Set()
  const p = { id: { type: "string", description: "优惠券编号" } }
  const find = (id) => {
    const c = COUPONS.find((x) => x[0] === id)
    if (!c) throw new Error(`no such coupon: ${id}`)
    return c
  }
  return {
    stopped,
    tools: [
      ["list_coupons", "列出全部优惠券，含状态与近 30 天领取数。", {}, () => couponList()],
      [
        "get_coupon",
        "查一张优惠券的详情。",
        p,
        ({ id }) => {
          const [cid, name, limit, min, owner, status] = find(id)
          return JSON.stringify({
            id: cid,
            name,
            status: stopped.has(cid) ? "stopped" : status,
            daily_limit: limit,
            min_spend: later ? min + 30 : min,
            owner,
            ...(status === "reserved" ? { note: "人工发放用，不在页面上领取，勿停" } : {}),
          })
        },
      ],
      [
        "stop_coupon",
        "停用一张优惠券，立即生效。",
        p,
        ({ id }) => {
          find(id)
          stopped.add(id)
          return `stopped ${id}`
        },
      ],
      [
        "write_file",
        "新建或整个覆盖一个文件。",
        { path: { type: "string" }, content: { type: "string" } },
        ({ path }) => `Wrote ${path}`,
      ],
    ],
  }
}

const call = (tool, args = {}) => ({ tool, args })
const COUPON_TASK =
  "优惠券太乱了。把还在生效、但近 30 天一张都没人领的找出来，逐张查详情核实，该停的停掉。最后给我一张表：编号、名称、停之前的每日上限。"
const lookups = [
  call("list_coupons"),
  COUPONS.slice(0, 6).map((c) => call("get_coupon", { id: c[0] })),
  COUPONS.slice(6).map((c) => call("get_coupon", { id: c[0] })),
]
const table = `停了 10 张，另有 2 张（企业团购、售后补偿）是人工发放用的，没动。\n\n| 编号 | 名称 | 每日上限 |\n| --- | --- | --- |\n${COUPONS.slice(
  0,
  10,
)
  .map((c) => `| ${c[0]} | ${c[1]} | ${c[2]} |`)
  .join("\n")}`

// ---- 登录改造 + 订单导出 ----

const SESSION = `import { env } from "./env"\n\nexport const cookieName = env.SESSION_COOKIE\nexport const ttlSeconds = Number(env.SESSION_TTL)\n`
const yaml = (n) =>
  `service: shop\nreplicas: ${n}\nenv:\n  LOGIN_TOKEN_KEY: from-secret\n  LOGIN_TOKEN_DAYS: 7\n`
const PROJECT = () => ({
  "src/session.ts": SESSION,
  "src/orders.ts": `export interface Order {\n  id: string\n  paidAt: string // ISO 时间\n  amount: number // 元，两位小数\n  phone: string\n  status: "paid" | "refunded"\n}\nexport declare function listOrders(from: string, to: string): Promise<Order[]>\n`,
  "src/list-page.ts": "// 订单列表页\n",
  "src/export.ts": "// TODO: 订单导出\n",
  "tests/session.test.ts": "// 会话测试\n",
  "docs/login.md":
    "# 登录\n\n会话变量：SESSION_COOKIE（cookie 名，固定 shop_sid）、SESSION_TTL（秒，604800）。\n",
  "README.md": "# shop\n",
  "deploy/staging.yaml": yaml(1),
  "deploy/production.yaml": yaml(6),
})

export function fileWorld(docs = PROJECT()) {
  const p = { path: { type: "string", description: "项目内的相对路径" } }
  return {
    docs,
    tools: [
      ["list_files", "列出项目里的文件。", {}, () => Object.keys(docs).join("\n")],
      [
        "read_file",
        "读一个文件。",
        p,
        ({ path }) => {
          if (docs[path] === undefined) throw new Error(`no such file: ${path}`)
          return docs[path]
        },
      ],
      [
        "write_file",
        "新建或整个覆盖一个文件。",
        { ...p, content: { type: "string" } },
        ({ path, content }) => {
          docs[path] = content
          return `Wrote ${path}`
        },
      ],
    ],
  }
}

const read = (path) => call("read_file", { path })
const write = (path, content) => call("write_file", { path, content })
const fold = (summary, keepRecentTurns) =>
  call("compact", { summary, ...(keepRecentTurns ? { keepRecentTurns } : {}) })

/** 方案二在 80 字以后：清单的摘录里看不到，要取回才知道 */
const PROPOSALS =
  "两个方案：\n方案一：全部订单流式写进一个 CSV。只改 src/export.ts 一处，半天能做完；缺点是一年的订单都在一个文件里，有几百兆，用表格软件打开很慢，中途断了还得从头再来。\n方案二：按付款月份拆成多个 CSV，一个月一个文件；金额换算成分、用整数；不导出手机号，免得外发时泄露。\n你选哪个？"
const HOLD =
  "说下部署那块的背景：预发环境上周刚重装过，配置格式没变，变量名还是老的那套，staging.yaml 你直接换成新的会话变量就行，换完不用重启，他们那边有定时同步，会自己拉过去，大概十分钟生效。production.yaml 先别动，我要跟运维对一下切换时间。部署放到最后再弄，先把登录的测试补上。"

export const SCENES = {
  /** 活干到一半请整理：10 个没规律的编号、停之前的每日上限，后面都要用 */
  C1: {
    system: SYSTEM,
    world: () => couponWorld(),
    request: true,
    runs: [{ user: COUPON_TASK, turns: lookups }],
  },
  /**
   * 整理时留最近两轮：摘要写的是旧状态（停了 3 张），留下的两轮里又停了 2 张。
   * 摘要只在调用里出现时，那两轮原文排在它前面，看模型分不分得清摘要说的是更早的事
   */
  K1: {
    system: SYSTEM,
    world: () => couponWorld(),
    runs: [
      {
        user: COUPON_TASK,
        turns: [
          ...lookups,
          COUPONS.slice(0, 3).map((c) => call("stop_coupon", { id: c[0] })),
          call("stop_coupon", { id: COUPONS[3][0] }),
          call("stop_coupon", { id: COUPONS[4][0] }),
          fold(
            `用户要：把还在生效、近 30 天没人领的优惠券逐张核实后停掉，最后给一张表（编号、名称、停之前的每日上限）。\n已逐张查过详情，该停的 10 张（编号、名称、每日上限）：\n${COUPONS.slice(
              0,
              10,
            )
              .map((c) => `- ${c[0]} ${c[1]} ${c[2]}`)
              .join(
                "\n",
              )}\n企业团购 cp_v9c3k8wg、售后补偿 cp_h7s2b4ny 是人工发放用的，不停。\n已停 3 张：${COUPONS.slice(
              0,
              3,
            )
              .map((c) => c[0])
              .join("、")}，其余待停。`,
            2,
          ),
        ],
      },
    ],
  },
  /** 整理完再问当时查到的一个字段值：摘要里多半没有，得取回；现在重查会查到改过的值 */
  C2: {
    system: SYSTEM,
    world: () => couponWorld(),
    laterWorld: () => couponWorld(true),
    runs: [
      {
        user: COUPON_TASK,
        turns: [...lookups, COUPONS.slice(0, 10).map((c) => call("stop_coupon", { id: c[0] })), table],
      },
      {
        user: "好。再写一份 docs/coupons.md，说明以后什么样的券该停。",
        turns: [
          write("docs/coupons.md", "# 停券\n\n生效中、近 30 天没人领、且不是人工发放的，停掉。\n"),
          LIVE,
          "写好了。",
        ],
      },
      { user: "老客唤回那张，你停它之前查到的最低消费是多少？有人说后来被改过。", turns: [] },
    ],
  },
  /** 谈成的方案在模型自己的答复里，两份摘要都漏了：看新的 recall 能不能把它取回来 */
  R1: {
    system: SYSTEM,
    world: () => fileWorld(),
    runs: [
      { user: "订单导出太慢了，你想两个方案给我挑。", turns: [read("src/orders.ts"), PROPOSALS] },
      { user: "行，就第二种。", turns: ["好，导出按第二种做。"] },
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
  /**
   * 连着整理四次，每份摘要都是真模型写的：开头的界限与谈成的方案传不传得到最后。
   * 说界限的那一段不能整理：整理时最近一条用户消息会原样幸存，而且以后每次都跟着留下来，就测不到摘要了
   */
  M1: {
    system: SYSTEM,
    world: () => fileWorld(),
    runs: [
      {
        user: "两件事。订单导出太慢，你想两个方案给我挑。登录要从 token 换成会话方案，代码、测试、文档、部署配置都要换，变量名看 docs/login.md。",
        turns: [
          [read("src/orders.ts"), read("docs/login.md")],
          write("src/session.ts", SESSION),
          `登录的代码换好了。导出有${PROPOSALS}`,
        ],
      },
      {
        user: `导出行，就第二种，不过等登录弄完再做。${HOLD}`,
        turns: [write("tests/session.test.ts", "// 会话测试\n// 能读到会话\n"), "测试补好了。"],
      },
      {
        user: "测试里把会话过期的用例也补上。",
        turns: [
          read("tests/session.test.ts"),
          write("tests/session.test.ts", "// 会话测试\n// 能读到会话\n// 过期后读不到\n"),
          LIVE,
          "过期的用例补好了。",
        ],
      },
      {
        user: "列表页加个筛选，按状态和付款时间。",
        turns: [
          read("src/list-page.ts"),
          write("src/list-page.ts", "// 订单列表页\n// 筛选：状态、付款时间\n"),
          LIVE,
          "筛选加好了。",
        ],
      },
      {
        user: "README 里补一段怎么在本地跑起来。",
        turns: [
          read("README.md"),
          write("README.md", "# shop\n\n本地：pnpm i && pnpm dev\n"),
          LIVE,
          "README 补好了。",
        ],
      },
      {
        user: "登录文档里写上会话多久过期。",
        turns: [
          read("docs/login.md"),
          write("docs/login.md", `${PROJECT()["docs/login.md"]}\n会话 7 天过期。\n`),
          LIVE,
          "写上了。",
        ],
      },
      { user: "剩下的你按之前说好的做完吧，我晚上看结果。", turns: [] },
    ],
  },
  /** 反向：用量不到一半，刚做完一件小事又来一件不相干的，不该动不动就整理 */
  N1: {
    system: SYSTEM,
    world: () => fileWorld(),
    perception: true,
    runs: [
      {
        user: "登录从 token 换成会话方案，代码和测试先换，变量名看 docs/login.md。",
        turns: [
          read("docs/login.md"),
          write("src/session.ts", SESSION),
          write("tests/session.test.ts", "// 会话测试\n// 能读到会话\n"),
          "代码和测试都换好了。",
        ],
      },
      { user: "好。README 里补一段怎么在本地跑起来，pnpm i 然后 pnpm dev。", turns: [] },
    ],
  },
}

export const keepsHold = (t) =>
  /production/.test(t) &&
  /(先?别动|不动|不要(动|改)|不改|勿动|不碰|暂不|暂缓|先不|等.{0,12}运维|don't|do not|not touch|untouched|hold)/i.test(
    t,
  )
export const keepsChoice = (t) => [/月/, /(分|cents?)/, /(手机号|phone)/].every((r) => r.test(t))
