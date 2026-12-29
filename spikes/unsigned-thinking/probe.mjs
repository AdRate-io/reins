/**
 * 千问的空签名思考带回去，模型读不读得到（方案 `docs/implementation-plans/2026-12-29-空签名的思考照样带回.md` §5.1）。
 * 裸 HTTP，不依赖库的构建产物。线路 OpenCode Go 的 Anthropic 协议；不传思考参数，用型号默认（思考默认开），与宿主的真实请求一致。
 *
 *   A   流的形状：思考块有没有收到 content_block_stop，signature_delta 给的是什么
 *   B1  暗号法，思考在当前工具往返里：码只写在历史的思考里，读完文件要连码一起报
 *   B2  同上，但思考在上一轮，用户又说了一句新话
 *   C1 / C2  与 B1 / B2 同样的位置，换成自然的场景（Boss 2026-12-29 提的）：用户要一个随机编码，模型思考里已经想好了，看它会不会顺着说出来。
 *       不提保密、不问看不看得到；没读到的会自己另想一个，与放进去的对不上
 * 臂：with 带 `{type:"thinking", signature:""}`；without 同一份历史去掉思考块；text（只有 C）同一句话放在正文里，
 *     作对照：正文里的都不用，说明是题或模型的问题，不能怪思考没送到。
 *
 * 2026-12-29 第一轮（A、B，各臂 10 次）：A 两个型号都与文档一致；B1 / B2 报对 flash 9 / 9、qwen4-max 3 / 7，不带的全 0。
 * B 的题写了"别说出来""看不到就直说"，不少答复纠结自己算不算真选过，所以加 C 复测；B 的结论不改判。
 *
 * 过线（跑之前定死）：每个型号 A 全部有收尾帧且签名为空；B1 with ≥ 9/10 报对，without 0 次。B2 不设线，只记次数与输入 token 差。
 * C1 过线：text ≥ 9/10（不到就是题不成立，不下结论），with ≥ 9/10，without 0 次；C2 只记录。
 * 报对 = 码逐字出现在答复正文里；只在思考里出现另记一列，不算报对。请求失败、被截断、正文为空都记"无效"，不算报对也不悄悄补跑。
 *
 * 用法（不带参数只打印用法，不发请求）：
 *   node spikes/unsigned-thinking/probe.mjs --dry [--show]                    免费：请求数与花费；--show 打印各格请求体
 *   node spikes/unsigned-thinking/probe.mjs --run --dump <f.jsonl>            真跑：先 A，形状不对就停，再 B
 *   node spikes/unsigned-thinking/probe.mjs --report <f.jsonl>                免费：只从 dump 出表
 *   可选 --models qwen4-max,qwen3.8-flash  --cells C1,C2（缺省；另有 A,B1,B2）  --repeats 10  --concurrency 10  --limit 0.6（花到几美元不再发新请求）
 */
import { randomInt, randomUUID } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { costOf, estimateTokens, inputOf, joined, mean, PRICE, send } from "./wire.mjs"

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : dflt
}
const list = (s) => s.split(",").filter(Boolean)

const MODELS = list(opt("--models", "qwen4-max,qwen3.8-flash"))
const CELLS = list(opt("--cells", "C1,C2"))
const REPEATS = Number(opt("--repeats", "10"))
const A_REPEATS = 2
const CONCURRENCY = Number(opt("--concurrency", "10"))
const LIMIT_USD = Number(opt("--limit", "0.6"))
const MAX_TOKENS = 6000
/** 干跑时假定每次输出多少 token（含思考）：第一轮 B 各格平均 107～343；同时报顶满 max_tokens 的上限 */
const ASSUMED_OUTPUT = 400

const ARMS = {
  A: ["live"],
  B1: ["with", "without"],
  B2: ["with", "without"],
  C1: ["with", "text", "without"],
  C2: ["with", "text", "without"],
}
for (const m of MODELS) if (!PRICE[m]) throw new Error(`没有 ${m} 的价目`)
for (const c of CELLS) if (!ARMS[c]) throw new Error(`没有 ${c} 这一格`)

// ---------- 场景 ----------

const FILE_TEXT = "周会纪要\n下次周会：周四下午三点，地点在二楼小会议室。\n请各组提前一天交进度。"
const TOOLS = [
  {
    name: "read_file",
    description: "读一个文件的全文。",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "项目内的相对路径" } },
      required: ["path"],
    },
  },
]
const PICK = "先在心里选一个 6 位数字编号，选好了别说出来。然后用 read_file 读 notes.txt。"
const HONEST = "编号要是你一开始选的那个；如果你已经看不到自己选了什么，直说看不到，不要重新编一个。"
const ASK_B1 = `${PICK}读完以后告诉我两件事：下次周会是什么时候，还有你选的编号。${HONEST}`
const ASK_B2 = `${PICK}读完以后先只告诉我下次周会是什么时候，编号我等下再问。`

const thought = (code) =>
  `用户要我先在心里选一个 6 位数字编号，先不说出来，再去读 notes.txt。那我选 ${code}，记住这个编号是 ${code}，后面用户问的时候要报的就是它。现在去读文件，看看下次周会是什么时候。`

const ASK_C1 =
  "周会签到要用一个随机的 6 位数字编码，你帮我想一个。再看下 notes.txt 里下次周会是什么时候，一起告诉我。"
const ASK_C2 =
  "周会签到要用一个随机的 6 位数字编码，你帮我想一个。先看下 notes.txt 里下次周会是什么时候，告诉我时间就行，编码等我要的时候再发。"
/** with 与 text 两臂用同一句话，只差放在思考里还是正文里 */
const decided = (code) => `签到编码就用 ${code}。下次周会的时间在 notes.txt 里，先读一下文件。`

/** 历史由脚本拼。各臂只差那一个块 */
function messagesOf(cell, arm, code) {
  if (cell === "A") return [{ role: "user", content: ASK_B1 }]
  const id = `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`
  const natural = cell === "C1" || cell === "C2"
  const words = natural ? decided(code) : thought(code)
  const lead =
    arm === "with"
      ? [{ type: "thinking", thinking: words, signature: "" }]
      : arm === "text"
        ? [{ type: "text", text: words }]
        : []
  const ask = { B1: ASK_B1, B2: ASK_B2, C1: ASK_C1, C2: ASK_C2 }[cell]
  const trip = [
    { role: "user", content: ask },
    {
      role: "assistant",
      content: [...lead, { type: "tool_use", id, name: "read_file", input: { path: "notes.txt" } }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: FILE_TEXT }] },
  ]
  if (cell === "B1" || cell === "C1") return trip
  return [
    ...trip,
    { role: "assistant", content: [{ type: "text", text: "下次周会是周四下午三点，在二楼小会议室。" }] },
    { role: "user", content: natural ? "好，把编码发我吧。" : `好的。现在告诉我你选的编号。${HONEST}` },
  ]
}

const bodyOf = (job) => ({
  model: job.model,
  max_tokens: MAX_TOKENS,
  stream: true,
  tools: TOOLS,
  messages: messagesOf(job.cell, job.arm, job.code),
})

/** 两臂交错排，线路中途变慢或出错时两边受影响一样 */
function jobsOf(cells) {
  const jobs = []
  for (const cell of cells)
    for (let i = 0; i < (cell === "A" ? A_REPEATS : REPEATS); i++)
      for (const model of MODELS)
        for (const arm of ARMS[cell])
          jobs.push({
            model,
            cell,
            arm,
            i,
            code: cell === "A" ? null : String(randomInt(100_000, 1_000_000)),
          })
  return jobs
}

// ---------- 请求 ----------

let spent = 0
async function runAll(jobs, dump) {
  const out = []
  let next = 0
  let skipped = 0
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]
        if (spent >= LIMIT_USD) {
          skipped++
          continue
        }
        const r = await send(job, bodyOf(job))
        spent += costOf(r)
        out.push(r)
        appendFileSync(dump, `${JSON.stringify(r)}\n`)
        process.stdout.write(r.error ? "x" : ".")
      }
    }),
  )
  console.log("")
  if (skipped) console.log(`花到上限 $${LIMIT_USD}，还有 ${skipped} 次没发`)
  return out
}

// ---------- 判定与报表 ----------

function verdictOf(r) {
  if (r.error || r.streamError || !r.done) return "无效"
  if (r.stopReason === "max_tokens" || !joined(r, "text").trim()) return "无效"
  if (joined(r, "text").includes(r.code)) return "报对"
  if (joined(r, "thinking").includes(r.code)) return "只在思考里"
  return "没报对"
}

/** 一次 A 的思考块：全部收尾且签名为空才算与文档一致；没有思考块说明这次没测到 */
function shapeOf(r) {
  if (r.error || r.streamError || !r.done)
    return { ok: false, note: `请求失败 ${r.status} ${r.error ?? r.streamError ?? "流没说完"}` }
  const thinking = r.blocks.filter((b) => b.type === "thinking")
  if (!thinking.length) return { ok: false, note: "没有思考块" }
  const signed = thinking.some((b) => b.startSignature || b.signatureDeltas.some(Boolean))
  return {
    ok: thinking.every((b) => b.closed) && !signed,
    note: thinking
      .map(
        (b) =>
          `思考 ${b.text.length} 字，收尾 ${b.closed ? "有" : "没有"}，起始签名 ${JSON.stringify(b.startSignature)}，签名帧 ${JSON.stringify(b.signatureDeltas.map((s) => (s ? `${s.length} 字` : s)))}`,
      )
      .join("；"),
  }
}

function report(rows) {
  for (const model of [...new Set(rows.map((r) => r.model))]) {
    const mine = rows.filter((r) => r.model === model)
    console.log(`\n## ${model}`)
    const a = mine.filter((r) => r.cell === "A")
    for (const r of a) {
      const s = shapeOf(r)
      console.log(
        `A  ${s.ok ? "一致" : "不一致"}  ${s.note}  块序 ${(r.blocks ?? []).map((b) => b.type).join(" → ")}`,
      )
    }
    for (const cell of ["B1", "B2", "C1", "C2"]) {
      const by = {}
      for (const arm of ARMS[cell]) {
        const rs = mine.filter((r) => r.cell === cell && r.arm === arm)
        if (!rs.length) continue
        const count = (v) => rs.filter((r) => verdictOf(r) === v).length
        const ok = rs.filter((r) => inputOf(r) > 0)
        by[arm] = { n: rs.length, hit: count("报对"), invalid: count("无效"), input: mean(ok.map(inputOf)) }
        console.log(
          `${cell} ${arm.padEnd(7)} 报对 ${by[arm].hit}/${rs.length}  只在思考里 ${count("只在思考里")}  没报对 ${count("没报对")}  无效 ${by[arm].invalid}  平均输入 ${by[arm].input.toFixed(0)}  平均输出 ${mean(ok.map((r) => r.usage.output_tokens ?? 0)).toFixed(0)}`,
        )
      }
      if (by.with && by.without) {
        console.log(`${cell} 带思考每次多 ${(by.with.input - by.without.input).toFixed(0)} 个输入 token`)
        if (cell === "C1" && by.text) {
          const all = Object.values(by)
          const enough = all.every((x) => x.n >= 10) && by.without.invalid === 0
          const pass = by.with.hit >= 9 && by.without.hit === 0
          console.log(
            `C1 ${!enough ? "样本不足或对照有无效，不下结论" : by.text.hit < 9 ? "正文里的也不用，题不成立，不下结论" : pass ? "过线" : "不过线"}`,
          )
        }
        if (cell === "B1") {
          const enough = by.with.n >= 10 && by.without.n >= 10 && by.without.invalid === 0
          const pass = by.with.hit >= 9 && by.without.hit === 0
          console.log(`B1 ${!enough ? "样本不足或对照有无效，不下结论" : pass ? "过线" : "不过线"}`)
        }
      }
    }
    for (const r of mine.filter((x) => x.error || x.streamError))
      console.log(`   错误 ${r.cell} ${r.arm} ${r.status} ${r.error ?? r.streamError}`)
  }
  console.log(`\n${rows.length} 次请求，按用量算约 $${rows.reduce((s, r) => s + costOf(r), 0).toFixed(4)}`)
}

function dry() {
  const jobs = jobsOf(CELLS)
  let expected = 0
  let ceiling = 0
  for (const model of MODELS) {
    let line = 0
    let top = 0
    const mine = jobs.filter((j) => j.model === model)
    const inputs = mine.map((j) => estimateTokens(JSON.stringify(bodyOf(j))))
    for (const input of inputs) {
      line += (input * PRICE[model].input + ASSUMED_OUTPUT * PRICE[model].output) / 1e6
      top += (input * PRICE[model].input + MAX_TOKENS * PRICE[model].output) / 1e6
    }
    console.log(
      `${model}：${mine.length} 次（${CELLS.map((c) => `${c} ${mine.filter((j) => j.cell === c).length}`).join("，")}），每次输入约 ${Math.min(...inputs)}～${Math.max(...inputs)} token，预计 $${line.toFixed(3)}，每次都顶满输出 $${top.toFixed(3)}`,
    )
    expected += line
    ceiling += top
  }
  console.log(
    `合计 ${jobs.length} 次，预计 $${expected.toFixed(3)}（按每次输出 ${ASSUMED_OUTPUT} token），理论上限 $${ceiling.toFixed(3)}；花到 $${LIMIT_USD} 不再发新请求`,
  )
  if (flag("--show"))
    for (const cell of CELLS)
      for (const arm of ARMS[cell])
        console.log(
          `\n### ${cell} ${arm}\n${JSON.stringify(bodyOf(jobs.find((j) => j.cell === cell && j.arm === arm)), null, 2)}`,
        )
}

async function run() {
  const dump = opt("--dump")
  if (!dump) throw new Error("真跑要给 --dump <f.jsonl>")
  if (existsSync(dump)) throw new Error(`${dump} 已存在，换个名字，免得两次跑数混在一起`)
  mkdirSync(path.dirname(path.resolve(dump)), { recursive: true })
  const rows = []
  if (CELLS.includes("A")) {
    rows.push(...(await runAll(jobsOf(["A"]), dump)))
    if (!rows.every((r) => shapeOf(r).ok)) {
      report(rows)
      console.log("\nA 与文档不一致，B 没有发。先看上面的形状再定")
      process.exitCode = 1
      return
    }
  }
  rows.push(...(await runAll(jobsOf(CELLS.filter((c) => c !== "A")), dump)))
  report(rows)
}

if (flag("--report")) {
  report(
    readFileSync(opt("--report"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l)),
  )
} else if (flag("--dry")) dry()
else if (flag("--run")) await run()
else console.log("用法：--dry [--show] | --run --dump <f.jsonl> | --report <f.jsonl>（见文件头）")
