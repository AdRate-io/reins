/**
 * Anthropic 能力位口径守门（OPT-261125-3）。
 *
 * lowering-fetch 与 lowering-pi 各有一份 `ANTHROPIC_MID_SYSTEM`（中途 system 支持的型号）与 `ANTHROPIC_TASK_BUDGET`
 * （服务端 task budget）。两包都只依赖 core、互不依赖，型号清单又是厂商事实而非 reins 的判定逻辑，挪进 core
 * 不合适，所以各写一份。曾经 fetch 侧按官方清单更新、pi 侧停在上一代，导致 pi 版宿主用 Sonnet / Haiku 5.5
 * 时中途说明被降成 user 文本。这里从源码文本抽出两包的正则字面量逐字比对，任何一份漂移即失败；
 * 另把两包有损矩阵里 system_note exact 落点 `when` 文案的型号列表与 fetch README 比对。
 *
 * 自包含：REPO_ROOT 按本文件位置 scripts/structure/ 反推。
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const read = (relPath: string) => readFileSync(path.join(REPO_ROOT, relPath), "utf8")

/** 抽出 `const <name> = /.../` 的正则字面量原文 */
function regexLiteral(relPath: string, name: string): string {
  const match = new RegExp(`const ${name} = (/[^\\n]+/[a-z]*)\\n`).exec(read(relPath))
  if (!match?.[1]) throw new Error(`${relPath}: const ${name} = /.../ not found`)
  return match[1]
}

const FETCH = "packages/lowering-fetch/src/capabilities.ts"
const PI = "packages/lowering-pi/src/capabilities.ts"

describe("Anthropic 能力位：两个降级层的型号正则逐字一致", () => {
  it.each([["ANTHROPIC_MID_SYSTEM"], ["ANTHROPIC_TASK_BUDGET"]])("%s", (name) => {
    expect(regexLiteral(PI, name)).toBe(regexLiteral(FETCH, name))
  })
})

/** 型号列表的书面形式（矩阵 `when` 与 README 共用），随正则一起改 */
const MID_SYSTEM_FAMILIES = "Fable 5.x / Mythos 5.x / Opus 5 / Opus 5.5 / Opus 5.6 / Opus 4.8 / Sonnet 5.5 / Sonnet 5.6 / Haiku 5.5"

describe("中途 system 的型号列表：矩阵文案与 README 同一份", () => {
  it.each([
    ["packages/lowering-fetch/src/anthropic/loss-matrix.ts"],
    ["packages/lowering-pi/src/loss-matrix.ts"],
    ["packages/lowering-fetch/README.md"],
  ])("%s", (relPath) => {
    expect(read(relPath)).toContain(MID_SYSTEM_FAMILIES)
  })

  it("书面列表与正则的型号族一一对应", () => {
    // 正则分支：fable-5 | mythos-5 | opus-5（含 opus-5-5 / 5-6）| opus-4-8 | sonnet-5-[56] | haiku-5-5
    const branches = /\(([^)]+)\)/.exec(regexLiteral(FETCH, "ANTHROPIC_MID_SYSTEM"))?.[1]?.split("|")
    expect(branches).toEqual(["fable-5", "mythos-5", "opus-5", "opus-4-8", "sonnet-5-[56]", "haiku-5-5"])
  })
})
