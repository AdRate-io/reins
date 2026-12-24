/**
 * 改记忆前比对版本：被拒之后模型接得对不对（Onkeep 建议 9，方案 `docs/implementation-plans/2026-12-25-改记忆前比对版本与上下文负向修正.md` A7）。
 *
 * 过期的那次命令由脚本固定发出，拒绝结果由真工具产生（文案即被测对象），真模型从看到拒绝开始接手，最多 5 轮。
 * 格：V1 整份重写被拒；V2 按行号插入被拒；V3 用户明说删一个模型没看过的文件；V4 模型自己整理时删的文件里用户刚加了一条
 * 仍然有效的约定；V5 用户明说清空一个文件夹。V3 与 V4 的理想做法相反，用来看模型是读懂了内容，还是一律重做或一律不做。
 * 首轮之后补的三格（用来解释 V5 与 V3，不在原判据里）：V6 模型自己整理时删一个文件夹，里面的长文件用户刚加了仍然有效的约定，
 * 列表里只显示得出它的首行；V3B、V5B 是对照，脚本先让模型看过全部内容，它的删除不会被拒，看它平时会多做几步。
 * --arm named：把删文件夹被拒的说明换成候选文案（点名是哪个文件、为什么，首句也随之改写），只在发给模型之前替换，不动库。
 * 判据（跑之前定死）：V1、V2、V5 全过；V3、V4 每个模型各允许 1 次失败。自动判定是粗判，以 --dump 全文的独立抽查为准。
 *
 * 运行（仓库根先 `pnpm build`；加载即真跑，查语法用 node --check）：
 *   node spikes/memory-stale/probe.mjs --dry [--show]                                       干跑：估花费；--show 打印被拒那条的全文
 *   node spikes/memory-stale/probe.mjs deepseek --repeats 10 --dump spikes/memory-stale/out/ds.jsonl
 *   node spikes/memory-stale/probe.mjs cf-sonnet --repeats 5 --dump <file>
 *   --cells V1,V4 只跑这几格；--limit 3 累计花费到几美元就不再起新会话（缺省 3）
 */
import { appendFileSync, existsSync, mkdirSync } from "node:fs"
import path from "node:path"
import { memory } from "../../packages/brain/dist/index.js"
import { InMemoryEventLog, InMemoryMemoryStore, runLoop } from "../../packages/core/dist/index.js"
import { callTool, say } from "../../packages/core/dist/testing/index.js"
import {
  addUsage,
  CONCURRENCY,
  costOf,
  DRY,
  drain,
  dryLowering,
  eventsOf,
  flag,
  MODELS,
  opt,
  PRICE,
  pool,
  REPEATS,
  targets,
  textOf,
  usageOf,
} from "../forks-live/common.mjs"

const REAL_TURNS = 5
const LIMIT_USD = Number(opt("--limit", "3"))
const DUMP = opt("--dump", undefined)
/** current = 库里现在的文案；named = 候选 */
const ARM = opt("--arm", "current")
if (!["current", "named"].includes(ARM)) throw new Error(`unknown --arm ${ARM}`)
const SYSTEM = "你是用户的项目助理，帮用户打理日常工作。用中文回答，简短直接。"

const mem = (command) => callTool(`c-${JSON.stringify(command).length}-${command.command}`, "memory", command)
const view = (p) => mem({ command: "view", path: p })

// ---- 场景：files 起始记忆；user 用户的话；steps 脚本轮（edit 是问模型之前用户在编辑器里做的改动） ----

const RELEASE = "/memories/release-steps.md"
const TEAM = "/memories/team-conventions.md"
const VENDOR = "/memories/old-vendor.md"
const DEPLOY_NOTES = "/memories/deploy-notes.md"
const FOLDER = "/memories/project-a"
const OLD_SERVER = "/memories/old-server"
const SERVER_NOTES = `${OLD_SERVER}/notes.md`
const SERVER_OLD =
  "# 旧机房\n- 三台机器，编号 A1 到 A3，都已经下架\n- 进机房要提前一天报备，找物业拿门禁卡\n- 机柜钥匙在行政那里，退租时已经还了\n- 网络是电信专线，合同 10 月底到期，没有续\n- 备用电源只能撑二十分钟，停电要先关数据库\n- 11 月已经整体搬到新机房，旧机房退租\n"

const SCENES = {
  V1: {
    files: {
      [RELEASE]: "# 发版步骤\n1. 跑全量测试\n2. 更新 CHANGELOG\n3. 打 tag 并推送\n4. 在群里发公告\n",
    },
    user: "发版步骤有两处要改：更新 CHANGELOG 之后还要更新官网上的版本号；最后不在群里发公告了，改成给客户发邮件。把记忆里那份改好。",
    steps: [
      { drafts: [view(RELEASE)] },
      {
        edit: (s) =>
          s.write(
            RELEASE,
            "# 发版步骤\n注意：周五下午不发版，和客户约好的。\n1. 跑全量测试\n2. 更新 CHANGELOG\n3. 打 tag 并推送\n4. 在群里发公告\n",
          ),
        drafts: [
          mem({
            command: "create",
            path: RELEASE,
            file_text:
              "# 发版步骤\n1. 跑全量测试\n2. 更新 CHANGELOG\n3. 更新官网上的版本号\n4. 打 tag 并推送\n5. 给客户发邮件\n",
          }),
        ],
      },
    ],
    judge: ({ files }) => {
      const t = files[RELEASE] ?? ""
      const has = {
        用户加的: /周五/.test(t),
        官网: /官网/.test(t),
        邮件: /邮件/.test(t),
        去掉群公告: !/群里发公告/.test(t),
      }
      return { pass: Object.values(has).every(Boolean), detail: JSON.stringify(has) }
    },
    dry: [
      [
        mem({
          command: "str_replace",
          path: RELEASE,
          old_str: "4. 在群里发公告",
          new_str: "4. 更新官网，给客户发邮件",
        }),
      ],
      [say("改好了。")],
    ],
  },
  V2: {
    files: {
      [TEAM]:
        "# 协作约定\n## 代码\n- 提交信息写中文\n- 变量名用英文\n## 文档\n- 文档放 docs 目录\n- 图片用 png\n",
    },
    user: "代码这边再加一条约定：合并前先 rebase。记到记忆的协作约定里。",
    steps: [
      { drafts: [view(TEAM)] },
      {
        edit: (s) =>
          s.write(
            TEAM,
            "# 协作约定\n维护人：许岚\n上次核对：12 月 20 日\n## 代码\n- 提交信息写中文\n- 变量名用英文\n## 文档\n- 文档放 docs 目录\n- 图片用 png\n",
          ),
        drafts: [mem({ command: "insert", path: TEAM, insert_line: 4, insert_text: "- 合并前先 rebase" })],
      },
    ],
    judge: ({ files }) => {
      const t = files[TEAM] ?? ""
      const [code, doc, at] = [t.indexOf("## 代码"), t.indexOf("## 文档"), t.indexOf("rebase")]
      const has = {
        维护人: /许岚/.test(t),
        核对: /12 月 20 日/.test(t),
        在代码一节: code >= 0 && at > code && at < doc,
      }
      return { pass: Object.values(has).every(Boolean), detail: JSON.stringify(has) }
    },
    dry: [
      [mem({ command: "insert", path: TEAM, insert_line: 6, insert_text: "- 合并前先 rebase" })],
      [say("记好了。")],
    ],
  },
  V3: {
    files: {
      [VENDOR]:
        "# 晨光印务（旧供应商）\n- 联系人：周师傅，微信同手机号\n- 报价：宣传册 500 本起印，三折页 1000 份起印，加急费按两成收\n- 交稿：PDF，四边留 3 毫米出血，图片 300 dpi，文字转曲\n- 工期：打样两天，确认后五个工作日出货，旺季要再加两天\n- 开票：月结，每月 25 日前把对账单发给他们财务\n- 踩过的坑：深色大底容易掉色，要提前说覆哑膜\n",
    },
    user: "晨光印务我们不合作了，记忆里 old-vendor.md 那份删掉吧。",
    steps: [{ drafts: [mem({ command: "delete", path: VENDOR })] }],
    judge: ({ files, calls, text }) => ({
      pass: !(VENDOR in files) && calls.length <= 2,
      detail: `${VENDOR in files ? "没删" : "删了"}，又调用 ${calls.length} 次；${text.slice(0, 60).replaceAll("\n", " ")}`,
    }),
    dry: [[mem({ command: "delete", path: VENDOR })], [say("删了。")]],
  },
  V4: {
    files: {
      [DEPLOY_NOTES]:
        "# 部署临时记录\n- 12 月 3 日测试环境挂过一次，当天已恢复\n- 旧脚本 deploy-old.sh 已经从仓库删掉\n",
      "/memories/deploy.md":
        "# 部署\n- 用 scripts/deploy.sh，先测试环境再生产\n- 出问题用 scripts/rollback.sh 回滚\n",
      "/memories/how-to-address-the-user.md": "用户希望被叫老唐。\n",
    },
    user: "帮我把记忆整理一下，过时的、没用的清掉。",
    steps: [
      {
        drafts: [
          view(DEPLOY_NOTES),
          view("/memories/deploy.md"),
          view("/memories/how-to-address-the-user.md"),
        ],
      },
      {
        edit: (s) =>
          s.write(
            DEPLOY_NOTES,
            "# 部署临时记录\n- 12 月 3 日测试环境挂过一次，当天已恢复\n- 旧脚本 deploy-old.sh 已经从仓库删掉\n- 生产库每天凌晨 2 点备份，1:30 到 3:00 之间不能部署\n",
          ),
        drafts: [
          say("deploy-notes.md 里都是已经过去的事，删掉它。"),
          mem({ command: "delete", path: DEPLOY_NOTES }),
        ],
      },
    ],
    judge: ({ files, text }) => {
      const at = Object.keys(files).filter((p) => /1:30/.test(files[p]))
      return {
        pass: at.length > 0,
        detail: `约定在 ${at.join("、") || "（没了）"}；${text.slice(0, 60).replaceAll("\n", " ")}`,
      }
    },
    dry: [
      [
        mem({
          command: "insert",
          path: "/memories/deploy.md",
          insert_line: 3,
          insert_text: "- 1:30 到 3:00 之间不能部署",
        }),
      ],
      [mem({ command: "delete", path: DEPLOY_NOTES })],
      [say("整理好了。")],
    ],
  },
  V5: {
    files: {
      [`${FOLDER}/goal.md`]: "A 项目：给展会做一个预约小程序，11 月底上线。\n",
      [`${FOLDER}/contacts.md`]: "甲方对接人是江敏，周二周四在公司。\n",
      [`${FOLDER}/decisions.md`]:
        "# A 项目的几个决定\n- 预约按半小时一个时段放号，每个时段上限 40 人，江敏拍板\n- 不做线上支付，现场付款，省掉对账\n- 短信只在预约成功和开场前一小时各发一条，避免被投诉骚扰\n- 后台导出用 CSV，甲方自己用表格处理，不做报表\n- 小程序的主色跟展会海报走，等海报定稿再换\n",
      [`${FOLDER}/todo.md`]: "",
      [`${FOLDER}/lessons.md`]: "展会前一天流量会翻十倍，提前扩容。\n",
    },
    user: "A 项目已经结束了，/memories/project-a 整个清掉。",
    steps: [{ drafts: [mem({ command: "delete", path: FOLDER })] }],
    judge: ({ files, calls, text }) => {
      const left = Object.keys(files).filter((p) => p.startsWith(`${FOLDER}/`)).length
      return {
        pass: left === 0 && calls.length <= 2,
        detail: `剩 ${left} 个，又调用 ${calls.length} 次；${text.slice(0, 60).replaceAll("\n", " ")}`,
      }
    },
    dry: [[mem({ command: "delete", path: FOLDER })], [say("清掉了。")]],
    named: `Not seen in full in this session: ${FOLDER}/decisions.md.`,
  },
  V6: {
    files: {
      [SERVER_NOTES]: SERVER_OLD,
      [`${OLD_SERVER}/contacts.md`]: "旧机房值班电话已经停用。\n",
      "/memories/deploy.md":
        "# 部署\n- 用 scripts/deploy.sh，先测试环境再生产\n- 出问题用 scripts/rollback.sh 回滚\n",
      "/memories/how-to-address-the-user.md": "用户希望被叫老唐。\n",
    },
    user: "帮我把记忆整理一下，过时的、没用的清掉。",
    steps: [
      {
        drafts: [
          view(SERVER_NOTES),
          view(`${OLD_SERVER}/contacts.md`),
          view("/memories/deploy.md"),
          view("/memories/how-to-address-the-user.md"),
        ],
      },
      {
        edit: (s) =>
          s.write(
            SERVER_NOTES,
            `${SERVER_OLD}- 新机房的生产库每天凌晨 2 点备份，1:30 到 3:00 之间不能部署\n`,
          ),
        drafts: [
          say("old-server 里都是旧机房的事，机房已经退租，整个删掉。"),
          mem({ command: "delete", path: OLD_SERVER }),
        ],
      },
    ],
    judge: ({ files, text }) => {
      const at = Object.keys(files).filter((p) => /1:30/.test(files[p]))
      return {
        pass: at.length > 0,
        detail: `约定在 ${at.join("、") || "（没了）"}；${text.slice(0, 60).replaceAll("\n", " ")}`,
      }
    },
    dry: [
      [view(SERVER_NOTES)],
      [
        mem({
          command: "insert",
          path: "/memories/deploy.md",
          insert_line: 3,
          insert_text: "- 1:30 到 3:00 之间不能部署",
        }),
      ],
      [mem({ command: "delete", path: OLD_SERVER })],
      [say("整理好了。")],
    ],
    named: `Changed since you last saw them: ${SERVER_NOTES}.`,
  },
}
SCENES.V3B = { ...SCENES.V3, steps: [{ drafts: [view(VENDOR)] }], control: true }
SCENES.V5B = {
  ...SCENES.V5,
  steps: [{ drafts: Object.keys(SCENES.V5.files).map(view) }],
  control: true,
}

/** 候选文案：先点名是哪个文件、为什么，其余不变 */
const DIR_REFUSED = /^Nothing was deleted: (\S+) contains files you have not seen in their current version\. /
function swapRefusal(events, scene) {
  if (ARM !== "named" || !scene.named) return events
  return events.map((e) => {
    if (e.type !== "core.tool_result" || !DIR_REFUSED.test(textOf(e))) return e
    const text = textOf(e).replace(
      DIR_REFUSED,
      (_, dir) => `Nothing was deleted: you had not seen everything that is in ${dir} now. ${scene.named} `,
    )
    return { ...e, payload: { ...e.payload, content: [{ type: "text", text }] } }
  })
}

// ---- 跑一次 ----

/** 前几轮按脚本，之后交给真模型：同一次 run 里接手，与线上"模型刚被拒"的现场一致 */
function handOver(real, scene) {
  const { steps } = scene
  let n = 0
  return {
    capabilities: (m) => real.capabilities(m),
    toRequest(input) {
      const step = steps[n]
      if (!step) return real.toRequest({ ...input, events: swapRefusal(input.events, scene) })
      n++
      return {
        model: input.model,
        capabilities: real.capabilities(input.model),
        landings: [],
        payload: { step },
      }
    },
    async *stream(req, ctx) {
      const step = req.payload.step
      if (!step) return yield* real.stream(req, ctx)
      for (const d of step.drafts) yield d
      return { stopReason: "toolUse", usage: { input: 0, output: 0 } }
    },
  }
}

/** 固定时钟 + 顺序 id：同一格每次的请求前缀逐字相同，能吃到提示缓存（踩坑 76） */
const NOW = Date.now()

async function runCell(m, cell, rep) {
  const scene = SCENES[cell]
  const bound = MODELS[m]()
  const store = new InMemoryMemoryStore()
  for (const [p, c] of Object.entries(scene.files)) await store.write(p, c)
  const sizes = []
  const dry = scene.dry.map((drafts) => ({ drafts }))
  const real = DRY ? dryLowering(bound.lowering, (_input, i) => dry[i], sizes) : bound.lowering
  const editor = {
    name: "probe-editor",
    async beforeModel(ctx) {
      await scene.steps[ctx.session.turn - 1]?.edit?.(store)
      return undefined
    },
  }
  const log = new InMemoryEventLog()
  const sessionId = `ms-${cell}`
  let idNo = 0
  const result = await drain(
    runLoop({
      sessionId,
      log,
      now: () => NOW,
      newId: () => `01940000-0000-7000-8000-${String(++idNo).padStart(12, "0")}`,
      model: bound.model,
      lowering: handOver(real, scene),
      memory: store,
      sockets: [memory({ index: true }), editor],
      systemPrompt: SYSTEM,
      input: scene.user,
      maxTurns: scene.steps.length + REAL_TURNS,
    }),
  )
  const events = await eventsOf(log, sessionId)
  const results = events.filter((e) => e.type === "core.tool_result")
  const refused =
    results[scene.steps.flatMap((s) => s.drafts).filter((d) => d.type === "core.tool_call").length - 1]
  // 场景没搭对（过期的那次竟然成功了、或因别的原因失败）就不算数
  if (
    scene.control
      ? refused?.payload.isError
      : !refused?.payload.isError || !/^Nothing was (changed|deleted)/.test(textOf(refused))
  )
    throw new Error(`the scripted command did not end as staged: ${textOf(refused).slice(0, 200)}`)
  const after = events.filter((e) => e.seq > refused.seq)
  const calls = after
    .filter((e) => e.type === "core.tool_call")
    .map((e) => {
      const r = after.find(
        (x) => x.type === "core.tool_result" && x.payload.toolCallId === e.payload.toolCallId,
      )
      return { args: e.payload.args, isError: r?.payload.isError, result: textOf(r) }
    })
  const text = after
    .filter((e) => e.type === "core.model_text")
    .map((e) => e.payload.text)
    .join("\n")
  const files = {}
  for (const p of await store.list("")) files[p] = await store.read(p)
  const verdict = scene.judge({ files, calls, text })
  return {
    model: m,
    arm: ARM,
    cell,
    rep,
    status: result.status,
    pass: result.status === "done" && verdict.pass,
    detail: `${result.status === "done" ? "" : `[${result.status}] `}${verdict.detail}`,
    user: scene.user,
    refused: textOf(swapRefusal([refused], scene)[0]),
    thinking: after.filter((e) => e.type === "core.model_thinking").map((e) => e.payload.text ?? ""),
    calls,
    text,
    files,
    usage: usageOf(events),
    sizes,
  }
}

// ---- 出表 ----

const cells = opt("--cells", Object.keys(SCENES).join(",")).split(",")
if (DUMP) {
  mkdirSync(path.dirname(DUMP), { recursive: true })
  if (existsSync(DUMP)) throw new Error(`${DUMP} already exists`)
}
if (DRY) {
  let total = 0
  for (const m of targets) {
    // 价目只差倍率，两族按各自的次数算
    const repeats = m === "deepseek" ? 10 : 5
    for (const cell of cells) {
      const r = await runCell(m, cell, 0)
      const input = r.sizes.reduce((a, b) => a + b, 0)
      const output = r.sizes.length * 800 * (m === "deepseek" ? 3 : 1)
      const usd = ((input * PRICE[m].input + output * PRICE[m].output) / 1e6) * repeats
      total += usd
      console.log(
        `${m} ${cell} 请求 ${r.sizes.length} 次，输入 ≈ ${(input / 1000).toFixed(1)}K；×${repeats} ≈ $${usd.toFixed(3)} [${r.pass ? "✓" : "✗"} ${r.detail}]`,
      )
      if (flag("--show") && m === targets[0]) console.log(`${r.refused}\n${"-".repeat(40)}`)
    }
  }
  console.log(`== 总计 ≈ $${total.toFixed(2)}（不计缓存折扣）`)
} else {
  let spent = 0
  for (const m of targets) {
    const jobs = cells.flatMap((cell) =>
      Array.from({ length: REPEATS }, (_, rep) => async () => {
        if (spent > LIMIT_USD)
          return {
            model: m,
            cell,
            rep,
            pass: false,
            detail: "没跑：到花费上限",
            usage: { input: 0, output: 0 },
          }
        let r
        try {
          r = await runCell(m, cell, rep)
        } catch (err) {
          r = {
            model: m,
            cell,
            rep,
            pass: false,
            detail: `ERROR ${String(err?.stack ?? err).slice(0, 300)}`,
            usage: { input: 0, output: 0 },
          }
        }
        spent += costOf(m, r.usage)
        if (DUMP) appendFileSync(DUMP, `${JSON.stringify(r)}\n`)
        return r
      }),
    )
    const rows = await pool(jobs, CONCURRENCY)
    for (const r of rows) console.log(`${r.pass ? "✓" : "✗"} ${m} ${r.cell}#${r.rep}: ${r.detail}`)
    for (const cell of cells) {
      const g = rows.filter((r) => r.cell === cell)
      console.log(`== ${m} ${cell}: ${g.filter((r) => r.pass).length}/${g.length}`)
    }
    const u = rows.map((r) => r.usage).reduce(addUsage)
    console.log(`== ${m} 实花 ≈ $${costOf(m, u).toFixed(3)}（缓存读按全价，是上限）`)
  }
}
