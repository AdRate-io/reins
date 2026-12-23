import { describe, expect, it } from "vitest"
import type { ContentPart, Event } from "../events/base.js"
import { sniffImageMime } from "./image-mime.js"
import { presentParts } from "./present.js"

const b64 = (head: string) => btoa(`${head}${"\0".repeat(24)}`)
const PNG = b64("\x89PNG\r\n\x1a\n")

describe("sniffImageMime", () => {
  it.each([
    [PNG, "image/png"],
    [b64("\xff\xd8\xff\xe0"), "image/jpeg"],
    [b64("GIF87a"), "image/gif"],
    [b64("GIF89a"), "image/gif"],
    [b64("RIFF\x0a\0\x01\x02WEBPVP8 "), "image/webp"],
  ])("%s → %s", (data, mime) => expect(sniffImageMime(data)).toBe(mime))

  it("认不出、太短、空、不是 base64：undefined", () => {
    for (const data of [b64("<html>"), b64("RIFF\0\0\0\0WAVE"), "iVBO", "", "!!!not base64!!!"])
      expect(sniffImageMime(data), data).toBeUndefined()
  })
})

describe("presentParts 纠正标错的 mime", () => {
  const event = {
    id: "e1",
    type: "core.tool_result",
    actor: "tool",
    trust: "untrusted",
    payload: { name: "t" },
  }
  const image = (mime: string, data: string): ContentPart => ({ type: "image", mime, data })
  const mimesOf = (parts: ContentPart[], markers: boolean) =>
    presentParts(event as unknown as Event, parts, "tool_result", { markers }).parts.flatMap((p) =>
      p.type === "image" ? [p.mime] : [],
    )

  it.each([true, false])("markers: %s：认得出就换、认不出与引用形态原样、入参不动", (markers) => {
    const wrong = image("image/jpeg", PNG)
    const ref: ContentPart = { type: "image", mime: "image/jpeg", blobId: "b1" }
    const parts = [wrong, image("image/png", PNG), image("image/jpeg", "AAAA"), ref]
    expect(mimesOf(parts, markers)).toEqual(["image/png", "image/png", "image/jpeg", "image/jpeg"])
    expect(wrong).toMatchObject({ mime: "image/jpeg" })
  })
})
