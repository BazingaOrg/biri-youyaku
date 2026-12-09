export type SourceProvider = 'bilibili' | 'youtube'

export interface RecognizedSource {
  provider: SourceProvider
  canonicalUrl: string
}

const KEEP_BILI_QUERY_KEYS = new Set(['p', 't', 'start_progress'])
const TRAILING_PUNCT_RE = /[。，、；：！？""''）)】」』》>,.;:!?]+$/u
const BVID_RE = /BV[0-9A-Za-z]{10}/i
const BARE_BILI_ID_RE = /^(?:BV[0-9A-Za-z]{10}|av[0-9]+)$/i

export function extractBvid(value: string): string | null {
  const match = value.match(BVID_RE)
  return match ? match[0] : null
}

function normalizeBiliUrl(url: URL): string {
  const normalized = new URL(url.toString())
  const kept: Array<[string, string]> = []
  normalized.searchParams.forEach((v, k) => {
    if (KEEP_BILI_QUERY_KEYS.has(k.toLowerCase())) {
      kept.push([k, v])
    }
  })
  normalized.search = ''
  for (const [k, v] of kept) {
    normalized.searchParams.append(k, v)
  }
  normalized.hash = ''
  return normalized.toString()
}

function recognizeUrlCandidate(raw: string): RecognizedSource | null {
  let url: URL
  try {
    url = new URL(raw.replace(TRAILING_PUNCT_RE, ''))
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  const host = url.hostname.toLowerCase().replace(/^www\./, '')
  if (host === 'bilibili.com' || host === 'm.bilibili.com' || host === 'b23.tv' || host === 'b.23.tv') {
    return {provider: 'bilibili', canonicalUrl: normalizeBiliUrl(url)}
  }
  const youtubeId =
    host === 'youtu.be'
      ? url.pathname.split('/').filter(Boolean)[0]
      : host === 'youtube.com' || host === 'm.youtube.com'
        ? url.searchParams.get('v') ?? (/^\/(?:shorts|embed)\/([^/?#]+)/.exec(url.pathname)?.[1] ?? null)
        : null
  if (youtubeId && /^[A-Za-z0-9_-]{11}$/.test(youtubeId)) {
    return {provider: 'youtube', canonicalUrl: `https://www.youtube.com/watch?v=${youtubeId}`}
  }
  return null
}

export function recognizeSourceUrl(value: string): RecognizedSource | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const matches = trimmed.match(/https?:\/\/[^\s）)\]】」』]+/gi) ?? []
  for (const raw of matches) {
    const recognized = recognizeUrlCandidate(raw)
    if (recognized) return recognized
  }
  if (BARE_BILI_ID_RE.test(trimmed)) {
    return {provider: 'bilibili', canonicalUrl: `https://www.bilibili.com/video/${trimmed}`}
  }
  return null
}

export function sourceLabel(provider?: string | null): string | null {
  if (provider === 'youtube') return 'YouTube'
  if (provider === 'bilibili') return 'B 站'
  if (provider === 'upload') return '导入'
  return null
}

export function sourceHref(value?: string | null): string | null {
  if (!value || value.startsWith('upload://') || value.startsWith('file:')) return null
  try {
    const url = new URL(value)
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null
    if (url.port && !((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443'))) return null
    return url.toString()
  } catch {
    return null
  }
}

export function createPlaybackUrlBuilder(
  sourceUrl?: string | null,
  provider?: string | null,
): ((startSec?: number | null) => string) | null {
  if (!sourceUrl || sourceUrl.startsWith('upload://') || sourceUrl.startsWith('file:')) return null
  const source = recognizeSourceUrl(sourceUrl)
  if (!source) return null
  if (provider && source.provider !== provider) return null
  const baseUrl = new URL(source.canonicalUrl)
  baseUrl.searchParams.delete('t')
  const cleanBase = baseUrl.toString()
  const sep = baseUrl.search ? '&' : '?'
  return (startSec?: number | null) => {
    if (startSec == null || Number.isNaN(startSec)) return source.canonicalUrl
    return `${cleanBase}${sep}t=${Math.floor(startSec)}`
  }
}

export function playbackUrl(sourceUrl?: string | null, provider?: string | null, startSec?: number | null) {
  const build = createPlaybackUrlBuilder(sourceUrl, provider)
  return build ? build(startSec) : null
}

export function subtitleLabel(source?: string | null): string {
  const labels: Record<string, string> = {platform: '平台字幕', automatic: '平台自动字幕', uploaded: '导入字幕', asr: '本地转写'}
  return labels[source || ''] || '已保存'
}
