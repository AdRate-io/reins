/** MemoryStore 一致性套件。 */
import type { MemoryStore } from "../store/types.js"
import { assertEqual, type TestHarness } from "./harness.js"

export function memoryStoreConformance(
  t: TestHarness,
  factory: () => MemoryStore | Promise<MemoryStore>,
): void {
  t.describe("MemoryStore conformance", () => {
    t.it("read on an unknown path returns null", async () => {
      const store = await factory()
      assertEqual(await store.read("/memories/none.md"), null, "missing path")
    })

    t.it("read returns what write stored; a second write overwrites it", async () => {
      const store = await factory()
      await store.write("/memories/a.md", "v1")
      assertEqual(await store.read("/memories/a.md"), "v1", "first write")
      await store.write("/memories/a.md", "v2")
      assertEqual(await store.read("/memories/a.md"), "v2", "overwriting write")
    })

    t.it("list filters by prefix and returns paths in lexicographic order", async () => {
      const store = await factory()
      await store.write("/memories/b.md", "")
      await store.write("/memories/a.md", "")
      await store.write("/memories/sub/c.md", "")
      await store.write("/other/z.md", "")
      assertEqual(
        await store.list("/memories/"),
        ["/memories/a.md", "/memories/b.md", "/memories/sub/c.md"],
        "prefix /memories/",
      )
      assertEqual(await store.list("/memories/sub/"), ["/memories/sub/c.md"], "subdirectory prefix")
      assertEqual(await store.list("/nope/"), [], "no match")
    })

    // JS 的 length 按 UTF-16 码元数、数据库按字符数：前缀里每个代理对差一，按 length 截取的实现永远匹配不上
    t.it(
      "list matches prefixes that contain characters outside the BMP (emoji, CJK extension B)",
      async () => {
        const store = await factory()
        await store.write("/memories/😀notes.md", "")
        await store.write("/memories/𠀀a.md", "")
        await store.write("/memories/plain.md", "")
        assertEqual(await store.list("/memories/😀"), ["/memories/😀notes.md"], "emoji prefix")
        assertEqual(await store.list("/memories/𠀀a"), ["/memories/𠀀a.md"], "CJK extension B prefix")
        assertEqual(await store.list("/memories/😀notes.md"), ["/memories/😀notes.md"], "full path as prefix")
      },
    )

    t.it(
      "after delete, read is null and list no longer shows it; deleting an unknown path does not throw",
      async () => {
        const store = await factory()
        await store.write("/memories/a.md", "x")
        await store.delete("/memories/a.md")
        assertEqual(await store.read("/memories/a.md"), null, "read after delete")
        assertEqual(await store.list("/memories/"), [], "list after delete")
        await store.delete("/memories/a.md") // 幂等
      },
    )

    t.it("an empty string is valid content, distinct from absence", async () => {
      const store = await factory()
      await store.write("/memories/empty.md", "")
      assertEqual(
        await store.read("/memories/empty.md"),
        "",
        "empty content must read back as an empty string, not null",
      )
    })
  })

  // writeIf 是可选方法：store 没有它时这一组每条直接通过（官方三家的测试另断言它存在）。
  // 是否有它要等 factory 返回才知道，所以在用例里判，而不是注册时
  t.describe("MemoryStore conformance: writeIf (optional)", () => {
    const P = "/memories/a.md"
    /** 取 store 与它的 writeIf；没有就返回 undefined，用例跳过 */
    const withWriteIf = async () => {
      const store = await factory()
      if (typeof store.writeIf !== "function") return undefined
      return { store, writeIf: store.writeIf.bind(store) }
    }

    t.it("matching expected content: returns true and the new content takes effect", async () => {
      const s = await withWriteIf()
      if (!s) return
      await s.store.write(P, "v1")
      assertEqual(await s.writeIf(P, "v1", "v2"), true, "writeIf with the current content")
      assertEqual(await s.store.read(P), "v2", "content after a successful writeIf")
    })

    t.it("mismatching expected content: returns false and leaves the file untouched", async () => {
      const s = await withWriteIf()
      if (!s) return
      await s.store.write(P, "v1")
      assertEqual(await s.writeIf(P, "v0", "v2"), false, "writeIf with stale content")
      assertEqual(await s.store.read(P), "v1", "content after a failed writeIf")
    })

    t.it("non-null expected on a missing path: returns false and creates nothing", async () => {
      const s = await withWriteIf()
      if (!s) return
      assertEqual(await s.writeIf(P, "v1", "v2"), false, "writeIf on a missing path")
      assertEqual(await s.store.read(P), null, "the path must still be missing")
    })

    t.it("expected null: creates a missing file, refuses an existing one", async () => {
      const s = await withWriteIf()
      if (!s) return
      assertEqual(await s.writeIf(P, null, "v1"), true, "writeIf(null) on a missing path")
      assertEqual(await s.store.read(P), "v1", "content after create")
      assertEqual(await s.writeIf(P, null, "v2"), false, "writeIf(null) on an existing path")
      assertEqual(await s.store.read(P), "v1", "an existing file must not be overwritten")
      assertEqual(await s.store.list("/memories/"), [P], "list after create")
    })

    t.it('an empty string as expected means "exists and is empty", distinct from null', async () => {
      const s = await withWriteIf()
      if (!s) return
      assertEqual(await s.writeIf(P, "", "x"), false, 'expected "" on a missing path')
      assertEqual(await s.store.read(P), null, 'a failed expected "" must not create the file')
      await s.store.write(P, "")
      assertEqual(await s.writeIf(P, null, "x"), false, "expected null on an empty file")
      assertEqual(await s.store.read(P), "", "the empty file must be untouched")
      assertEqual(await s.writeIf(P, "", "x"), true, 'expected "" on an empty file')
      assertEqual(await s.store.read(P), "x", 'content after expected ""')
      assertEqual(await s.writeIf(P, "x", ""), true, "writing an empty string")
      assertEqual(await s.store.read(P), "", "an empty string written by writeIf reads back as empty")
    })

    t.it("content null deletes only when the expected content matches", async () => {
      const s = await withWriteIf()
      if (!s) return
      await s.store.write(P, "v2")
      assertEqual(await s.writeIf(P, "v1", null), false, "conditional delete with stale content")
      assertEqual(await s.store.read(P), "v2", "a failed conditional delete leaves the file")
      assertEqual(await s.writeIf(P, "v2", null), true, "conditional delete with the current content")
      assertEqual(await s.store.read(P), null, "read after a conditional delete")
      assertEqual(await s.store.list("/memories/"), [], "list after a conditional delete")
      assertEqual(await s.writeIf(P, "v2", null), false, "conditional delete of a missing path")
    })

    t.it(
      "expected null with content null: true only while the path is missing, and changes nothing",
      async () => {
        const s = await withWriteIf()
        if (!s) return
        assertEqual(await s.writeIf(P, null, null), true, "missing path")
        assertEqual(await s.store.list("/memories/"), [], "nothing created")
        await s.store.write(P, "v1")
        assertEqual(await s.writeIf(P, null, null), false, "existing path")
        assertEqual(await s.store.read(P), "v1", "the file is untouched")
      },
    )

    t.it("two concurrent writeIf calls with the same expected content: exactly one wins", async () => {
      const s = await withWriteIf()
      if (!s) return
      await s.store.write(P, "v0")
      const updates = await Promise.all([s.writeIf(P, "v0", "A"), s.writeIf(P, "v0", "B")])
      assertEqual(
        updates.filter(Boolean).length,
        1,
        `concurrent updates from v0, got ${JSON.stringify(updates)}`,
      )
      assertEqual(await s.store.read(P), updates[0] ? "A" : "B", "the winner's content")

      const Q = "/memories/b.md"
      const creates = await Promise.all([s.writeIf(Q, null, "A"), s.writeIf(Q, null, "B")])
      assertEqual(creates.filter(Boolean).length, 1, `concurrent creates, got ${JSON.stringify(creates)}`)
      assertEqual(await s.store.read(Q), creates[0] ? "A" : "B", "the winner's content")

      const deletes = await Promise.all([
        s.writeIf(Q, creates[0] ? "A" : "B", null),
        s.writeIf(Q, creates[0] ? "A" : "B", "C"),
      ])
      assertEqual(
        deletes.filter(Boolean).length,
        1,
        `concurrent delete and update, got ${JSON.stringify(deletes)}`,
      )
      assertEqual(await s.store.read(Q), deletes[0] ? null : "C", "the winner's outcome")
    })
  })
}
