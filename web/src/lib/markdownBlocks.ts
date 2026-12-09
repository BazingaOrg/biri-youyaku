const FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})/

/**
 * 将流式增长中的 Markdown 按顶层空行切成独立块（避开代码块围栏），
 * 供流式渲染对已完成的前缀块做 React.memo 冻结，只重解析末尾活跃块。
 */
export function splitStreamingMarkdownBlocks(markdown: string): string[] {
  if (!markdown) return []
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks: string[] = []
  let current: string[] = []
  let fenceChar: string | null = null
  let fenceLen = 0

  for (const line of lines) {
    const trimmed = line.trim()
    const fenceMatch = FENCE_RE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (fenceChar === null) {
        fenceChar = marker[0]
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
        fenceChar = null
        fenceLen = 0
      }
      current.push(line)
      continue
    }
    if (fenceChar === null && trimmed === '') {
      if (current.length > 0) {
        blocks.push(current.join('\n'))
        current = []
      }
      continue
    }
    current.push(line)
  }

  if (current.length > 0) {
    blocks.push(current.join('\n'))
  }
  return blocks
}
