/**
 * 图片下发路由配方（server README "Images by reference"）的可执行版本：宿主自建 GET 路由把会话里的图片字节给前端。
 * 判归属必须用 core 的 `blobUsableBy`，只比 `meta.sessionId` 的话 fork 出的会话显示不了父会话的图（2026-11-24 媒体引用方案）。
 */
import {
  type BlobMeta,
  type BlobStore,
  blobUsableBy,
  createCoreEvent,
  createCoreRegistry,
  createEvent,
  type EventLog,
  type EventSchemaRegistry,
  InMemoryBlobStore,
  InMemoryEventLog,
  readTimeline,
  runLoop,
  StoreError,
} from "@reinsjs/core"
import { ScriptedLowering, say } from "@reinsjs/core/testing"
import { describe, expect, it } from "vitest"

const registry = createCoreRegistry()

// ---- 配方本体（与 README 逐字一致，改一处要同步另一处）----

/** Raster formats only: an SVG opened from your origin runs its scripts there, with the viewer's credentials. */
const SERVABLE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

/**
 * GET /images?sessionId=…&id=… — call it only after your own session check (the same one as `authorizeSession`).
 * `registry` is the event registry your agent uses: one that misses your `ext.*` types cannot read the timeline.
 */
async function serveImage(
  log: EventLog,
  blobs: BlobStore,
  registry: EventSchemaRegistry,
  sessionId: string,
  id: string,
): Promise<Response> {
  const notFound = () => new Response("not found", { status: 404 })
  const missing = (err: unknown) => err instanceof StoreError && err.code === "not_found"
  // Metadata first when the store has `stat`: a non-image or someone else's blob is refused without reading its bytes.
  // Without `stat`, every request reads the whole blob before it is checked.
  let meta: BlobMeta
  let bytes: Uint8Array | undefined
  try {
    if (blobs.stat) meta = await blobs.stat(id)
    else ({ bytes, meta } = await blobs.get(id))
  } catch (err) {
    if (missing(err)) return notFound()
    throw err
  }
  if (!SERVABLE_IMAGES.has(meta.mime)) return notFound()
  const timeline = await readTimeline(log, sessionId, { registry })
  if (!blobUsableBy(sessionId, meta, id, timeline)) return notFound()
  try {
    bytes ??= (await blobs.get(id)).bytes
  } catch (err) {
    if (missing(err)) return notFound()
    throw err
  }
  return new Response(bytes.slice(), {
    headers: {
      "content-type": meta.mime,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  })
}

// ---- 配方本体结束 ----

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

async function chat(log: InMemoryEventLog, blobs: InMemoryBlobStore, sessionId: string, blobId: string) {
  const gen = runLoop({
    sessionId,
    log,
    blobs,
    lowering: new ScriptedLowering([{ drafts: [say("ok")] }]),
    model: { provider: "scripted", id: "scripted" },
    input: [{ type: "image", mime: "image/png", blobId }],
  })
  for await (const _ of gen) {
    // 跑完即可
  }
}

describe("配方：图片下发路由", () => {
  it("本会话的图 200；别的会话的、不存在的、非图片的 404；fork 出的会话能取父会话已引用的图", async () => {
    const log = new InMemoryEventLog()
    const blobs = new InMemoryBlobStore()
    const own = await blobs.put(PNG, { mime: "image/png", sessionId: "s1" })
    const foreign = await blobs.put(PNG, { mime: "image/png", sessionId: "s2" })
    const text = await blobs.put("spilled output", { mime: "text/plain", sessionId: "s1" })
    await chat(log, blobs, "s1", own.id)

    const ok = await serveImage(log, blobs, registry, "s1", own.id)
    expect(ok.status).toBe(200)
    expect(ok.headers.get("content-type")).toBe("image/png")
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(PNG)
    // 浏览器不按内容嗅探、直接打开也不执行任何东西
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
    expect(ok.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox")
    for (const id of [foreign.id, "nope", text.id])
      expect((await serveImage(log, blobs, registry, "s1", id)).status).toBe(404)

    const atSeq = (await log.tail("s1", 1))[0]?.seq ?? 0
    await log.fork("s1", atSeq, "child")
    expect((await serveImage(log, blobs, registry, "child", own.id)).status).toBe(200)
    expect((await serveImage(log, blobs, registry, "child", foreign.id)).status).toBe(404)
  })

  it("先看元数据：有 stat 时非图片与别的会话的 blob 都不读字节；没有 stat 的存储退回先 get 照样判", async () => {
    const log = new InMemoryEventLog()
    const inner = new InMemoryBlobStore()
    const own = await inner.put(PNG, { mime: "image/png", sessionId: "s1" })
    const foreign = await inner.put(PNG, { mime: "image/png", sessionId: "s2" })
    const text = await inner.put("spilled output", { mime: "text/plain", sessionId: "s1" })
    await chat(log, inner, "s1", own.id)
    const gets: string[] = []
    const counted: BlobStore = {
      put: (b, m) => inner.put(b, m),
      get: (id) => {
        gets.push(id)
        return inner.get(id)
      },
      stat: (id) => inner.stat(id),
    }
    expect((await serveImage(log, counted, registry, "s1", text.id)).status).toBe(404)
    expect((await serveImage(log, counted, registry, "s1", foreign.id)).status).toBe(404)
    expect((await serveImage(log, counted, registry, "s1", "nope")).status).toBe(404)
    expect(gets).toEqual([])
    expect((await serveImage(log, counted, registry, "s1", own.id)).status).toBe(200)
    expect(gets).toEqual([own.id])

    const noStat: BlobStore = { put: (b, m) => inner.put(b, m), get: (id) => inner.get(id) }
    expect((await serveImage(log, noStat, registry, "s1", own.id)).status).toBe(200)
    for (const id of [foreign.id, "nope", text.id])
      expect((await serveImage(log, noStat, registry, "s1", id)).status).toBe(404)
  })

  it("会话里有宿主的 ext.* 事件：传宿主自己的注册表才读得出时间线", async () => {
    const log = new InMemoryEventLog()
    const blobs = new InMemoryBlobStore()
    const own = await blobs.put(PNG, { mime: "image/png", sessionId: "s1" })
    const withExt = createCoreRegistry([{ type: "ext.audit", version: 1 }])
    await chat(log, blobs, "s1", own.id)
    const seq = ((await log.tail("s1", 1))[0]?.seq ?? 0) + 1
    await log.append([
      createEvent(withExt, {
        type: "ext.audit",
        actor: "host",
        sessionId: "s1",
        seq,
        payload: { note: "seen" },
      }),
    ])
    await expect(serveImage(log, blobs, registry, "s1", own.id)).rejects.toThrow()
    expect((await serveImage(log, blobs, withExt, "s1", own.id)).status).toBe(200)
  })

  it("SVG 即使是本会话引用过的图也不下发：同源直接打开会执行其中的脚本（存储型 XSS）", async () => {
    const log = new InMemoryEventLog()
    const blobs = new InMemoryBlobStore()
    const svg = await blobs.put('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
      mime: "image/svg+xml",
      sessionId: "s1",
    })
    // core 现在拒收 svg（图片 mime 白名单，全库审查 #9），但白名单之前写进日志的旧引用仍在：直接落一条历史事件模拟
    await log.append([
      createCoreEvent(registry, {
        type: "core.user_message",
        actor: "user",
        sessionId: "s1",
        seq: 1,
        payload: { content: [{ type: "image", mime: "image/svg+xml", blobId: svg.id }] },
      }),
    ])
    expect((await serveImage(log, blobs, registry, "s1", svg.id)).status).toBe(404)
  })
})
