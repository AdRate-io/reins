/**
 * AGENTS.md 体积棘轮守门。
 *
 * AGENTS.md 是每次会话都要读的上下文，膨胀的代价是注意力被稀释。写法是「概要 + 一句话反直觉结论 + 索引」，
 * 全文下沉到各包盘点「维护警示」。上限按字数（字符数）而不是行数：只数行时条目会越写越长，行数不涨体积照涨
 * （2026-12-13 精简前 462 行却有 4.8 万字）。只许调低，不许回涨。需要加条目时先问「范式能不能推出 /
 * 能不能机械守门 / 该不该下沉盘点」，而不是直接改这个数字。调低 = 缩文档后顺手改；调高需要 Boss 明确决定。
 *
 * 文件名沿用 line-ratchet（历史引用多），口径以本文件为准。
 * 自包含：REPO_ROOT 按本文件位置 scripts/structure/ 反推。
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

/**
 * 字符数上限（JS 字符串长度，中文一字计 1）。2026-12-16 Boss 决定 22000 → 23000：近期频繁撞线，先小幅放宽；
 * 日常照旧克制，下次撞线时再评估是缩文档还是调上限
 */
const AGENTS_MD_MAX_CHARS = 23_000
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

describe("AGENTS.md 体积棘轮", () => {
  it(`AGENTS.md 字数 ≤ ${AGENTS_MD_MAX_CHARS}（只许缩小；新增条目先对照范式 / 守门 / 下沉）`, () => {
    const content = readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8")
    expect(content.length).toBeLessThanOrEqual(AGENTS_MD_MAX_CHARS)
  })

  it("入口只有一份：仓库根不再有 CLAUDE.md", () => {
    // 两份入口互相指向必然漂移（2026-10-30 文档换代）
    expect(() => readFileSync(path.join(REPO_ROOT, "CLAUDE.md"), "utf8")).toThrow()
  })
})
