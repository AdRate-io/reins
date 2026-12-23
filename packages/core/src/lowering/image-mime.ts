/**
 * 按开头字节认图片类型（真源索引）。只认厂商共同收的四种（`isSupportedImageMime` 同一组），认不出返回 undefined。
 *
 * 用在呈现时纠正标错的 mime：图没坏、只是标签错（PNG 标成 JPEG）时，Claude 拒收、DeepSeek 与 OpenAI 照收
 * （spikes/media-rejection/broken-2026-12-23.json 的 mime 格）；日志只追加，不纠正的话之后每个 run 都被 Claude 拒。
 */
export function sniffImageMime(data: string): string | undefined {
  let head: string
  try {
    // 只解开头 16 个 base64 字符：12 字节，正好够认 WebP
    head = atob(data.slice(0, 16))
  } catch {
    return undefined
  }
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png"
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg"
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif"
  if (head.startsWith("RIFF") && head.startsWith("WEBP", 8)) return "image/webp"
  return undefined
}
