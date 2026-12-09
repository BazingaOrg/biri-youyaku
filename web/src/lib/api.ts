import {createPlaybackUrlBuilder, playbackUrl} from './sourceUrl'

export type JobStatus =
  | 'PENDING'
  | 'FETCHING_META'
  | 'DOWNLOADING_AUDIO'
  | 'TRANSCRIBING'
  | 'TRANSCRIPT_READY'
  | 'SUMMARIZING'
  | 'EMAILING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELED'

export interface JobOptions {
  task_type: 'summary'
  language: string
  force_asr: boolean
  summary_language: string
  email_enabled: boolean
  email_subject_template: string
  llm_base_url: string
  llm_model: string
  prompt_template?: string
}

export type JobOptionOverrides = Partial<JobOptions> & {
  llm_api_key?: string
}

export interface ConfigDefaults extends JobOptions {
  llm_api_key_configured: boolean
  asr_model: string
  asr_language: string
}

export interface Job {
  id: string
  url: string
  provider?: string | null
  source_id?: string | null
  source_part?: string | null
  bvid?: string
  cid?: number
  /** UP 主 uid，用于跳「该 UP 全部投稿」页；老任务可能为空。 */
  mid?: number
  title?: string
  author?: string
  duration?: number
  status: JobStatus
  error_stage?: string
  error_message?: string
  error_code?: string
  subtitle_source?: string
  subtitle_language?: string | null
  chapters: Array<{
    start: number
    end?: number
    title: string
  }>
  transcript: Array<{
    start: number
    end: number
    text: string
  }>
  summary?: string
  /** 列表（lite）响应不带 summary 全文，仅用此布尔标记是否有总结；详情接口才返回 summary。 */
  summary_available?: boolean
  created_at: number
  updated_at: number
  completed_at?: number
  stream_finished_at?: number
  token_usage?: Record<string, unknown>
  stage_timings: Array<{
    stage: string
    started_at: number
    ended_at: number
    duration_ms: number
  }>
  download_progress?: {
    status?: string
    downloaded_bytes?: number
    total_bytes?: number
    percent?: number
    speed?: number
    eta?: number
  }
  transcribe_progress?: {
    percent?: number
    items_count?: number
    preview?: string
  }
  options: JobOptions
  option_overrides: JobOptionOverrides
  audio_available: boolean
  /** 邮件发送失败时的原因；存在时表示总结已完成但邮件未送达。 */
  email_error?: string | null
  /** 主题标签（总结完成后由 LLM 提炼；历史任务可能为空）。 */
  tags?: string[]
  /** 后端 transient 标记：true = 当前阶段正在等并发槽位（_io_semaphore / _summary_semaphore）。 */
  queued?: boolean
  /** 长视频分段总结进度（transient，仅 SSE 推送）：done=已完成段数，total=总段数。 */
  summary_segment?: {done: number; total: number}
  read_id?: string | null
  document_id?: string | null
}

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:17821'
// Token is purely a deployment concern: backed by VITE_API_TOKEN at build
// time. Leave it empty during local dev (with backend API_TOKEN also empty)
// to skip auth entirely. There is no end-user prompt for this value.
const API_TOKEN = (import.meta.env.VITE_API_TOKEN ?? '').trim()

export function getApiToken() {
  return API_TOKEN
}

/** 带 HTTP status 的错误，调用方可据此区分 404 / 409 等（如删除时 404 = 已不存在）。 */
export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body != null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const token = getApiToken()
  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }

  const requestInit = {
    ...init,
    headers,
    credentials: init.credentials ?? 'include',
  }
  const url = `${API_BASE_URL}${path}`
  let response: Response
  try {
    response = await fetch(url, requestInit)
  } catch (error) {
    const method = init.method?.toUpperCase() ?? 'GET'
    if (!(error instanceof TypeError) || method !== 'GET' || init.signal?.aborted) throw error
    await new Promise((resolve) => window.setTimeout(resolve, 500))
    response = await fetch(url, requestInit)
  }
  if (!response.ok) {
    // 429 走友好提示：服务器（或 CF）限流，不是用户姿势错
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after')
      const hint = retryAfter ? `请 ${retryAfter}s 后再试` : '请稍后再试'
      throw new ApiError(429, `操作太频繁，${hint}`)
    }
    // 503：在飞任务到上限了
    if (response.status === 503) {
      throw new ApiError(503, (await getErrorMessage(response)) || '服务器繁忙，请稍后再试')
    }
    throw new ApiError(response.status, (await getErrorMessage(response)) || `HTTP ${response.status}`)
  }
  return response.json() as Promise<T>
}

async function getErrorMessage(response: Response): Promise<string> {
  const text = await response.text()
  if (!text) return ''
  try {
    const payload: unknown = JSON.parse(text)
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const {detail, message} = payload as {detail?: unknown; message?: unknown}
      if (typeof detail === 'string') return detail
      if (Object.prototype.hasOwnProperty.call(payload, 'detail')) return '请求失败，请稍后再试'
      if (typeof message === 'string') return message
    }
  } catch {
    // 非 JSON 错误响应直接展示文本。
  }
  return text
}

const STATIC_META_CACHE_TTL_MS = 60_000
let configDefaultsCache: {value: {ok: true; defaults: ConfigDefaults}; savedAt: number} | null = null
let configDefaultsInFlight: Promise<{ok: true; defaults: ConfigDefaults}> | null = null
let sourceCapabilitiesCache: {value: SourceCapabilities; savedAt: number} | null = null
let sourceCapabilitiesInFlight: Promise<SourceCapabilities> | null = null

export function getConfigDefaults() {
  if (configDefaultsCache && Date.now() - configDefaultsCache.savedAt < STATIC_META_CACHE_TTL_MS) {
    return Promise.resolve(configDefaultsCache.value)
  }
  if (configDefaultsInFlight) return configDefaultsInFlight
  const pending = request<{ok: true; defaults: ConfigDefaults}>('/v1/config/defaults')
    .then((value) => {
      configDefaultsCache = {value, savedAt: Date.now()}
      return value
    })
    .finally(() => {
      if (configDefaultsInFlight === pending) configDefaultsInFlight = null
    })
  configDefaultsInFlight = pending
  return pending
}

export interface RuntimeConfig {
  ok: true
  auth_mode: 'api_token' | 'none'
  llm_configured: boolean
  email_configured: boolean
  bilibili_cookie_configured: boolean
}

export interface SourceResolveResponse {
  provider: string
  source_id: string
  source_part: string
  canonical_url: string
  existing: {document_id: string; title: string; saved_at?: number | null} | null
  active_job_id: string | null
}

export interface SourceCapabilities {
  providers: string[]
  upload: {max_bytes: number; extensions: string[]}
  ffmpeg: boolean
  ffprobe: boolean
  asr: {installed: boolean; model: string}
  youtube: boolean
}

export function getRuntimeConfig() {
  return request<RuntimeConfig>('/v1/config/runtime')
}

export function resolveSource(url: string, init?: RequestInit) {
  const params = new URLSearchParams({url})
  return request<SourceResolveResponse>(`/v1/sources/resolve?${params.toString()}`, init)
}

export function getSourceCapabilities(init?: RequestInit) {
  if (sourceCapabilitiesCache && Date.now() - sourceCapabilitiesCache.savedAt < STATIC_META_CACHE_TTL_MS) {
    return Promise.resolve(sourceCapabilitiesCache.value)
  }
  if (!init?.signal && sourceCapabilitiesInFlight) return sourceCapabilitiesInFlight
  const pending = request<SourceCapabilities>('/v1/sources/capabilities', init)
    .then((value) => {
      sourceCapabilitiesCache = {value, savedAt: Date.now()}
      return value
    })
    .finally(() => {
      if (sourceCapabilitiesInFlight === pending) sourceCapabilitiesInFlight = null
    })
  if (!init?.signal) sourceCapabilitiesInFlight = pending
  return pending
}

export function createJob(url: string, options: JobOptionOverrides, params: {dedupe?: boolean} = {}) {
  invalidateLibraryListCache()
  return request<JobCreationResult>('/v1/jobs', {
    method: 'POST',
    body: JSON.stringify({url, options, dedupe: params.dedupe}),
  })
}

export interface JobCreationResult {
  ok: true
  job_id: string
  deduped?: boolean
  status?: JobStatus
  read_id?: string | null
}

export function uploadImport(
  file: File,
  title: string,
  onProgress: (loaded: number, total: number) => void,
  sourceUrl?: string,
): {promise: Promise<JobCreationResult>; abort: () => void} {
  const controller = new AbortController()
  const params = new URLSearchParams({filename: file.name})
  if (title.trim()) params.set('title', title.trim())
  if (sourceUrl?.trim()) params.set('source_url', sourceUrl.trim())
  const promise = new Promise<JobCreationResult>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_BASE_URL}/v1/imports?${params.toString()}`)
    xhr.withCredentials = true
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    const token = getApiToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total)
    }
    xhr.onerror = () => reject(new Error('上传连接中断，请重试'))
    xhr.onabort = () => reject(new DOMException('上传已取消', 'AbortError'))
    xhr.onload = () => {
      let body: unknown = null
      try {
        body = xhr.responseText ? JSON.parse(xhr.responseText) : null
      } catch {
        body = null
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const message = body && typeof body === 'object' && 'detail' in body && typeof body.detail === 'string'
          ? body.detail
          : `上传失败（HTTP ${xhr.status}）`
        reject(new ApiError(xhr.status, message))
        return
      }
      resolve(body as JobCreationResult)
    }
    controller.signal.addEventListener('abort', () => xhr.abort(), {once: true})
    xhr.send(file)
  })
  return {promise, abort: () => controller.abort()}
}

export function resummarizeJob(jobId: string, options: JobOptionOverrides) {
  invalidateLibraryListCache()
  return request<{ok: true; job_id: string}>(`/v1/jobs/${jobId}/resummarize`, {
    method: 'POST',
    body: JSON.stringify({options}),
  })
}

export function getJob(jobId: string, init?: RequestInit & {lite?: boolean}) {
  // init 主要是为了 useJob 透传 AbortController.signal：jobId 切换时取消上一个请求，
  // 避免旧 jobId 的响应晚到覆盖新 jobId 的数据。
  const {lite, ...requestInit} = init ?? {}
  return request<{ok: true; job: Job}>(`/v1/jobs/${jobId}${lite ? '?lite=true' : ''}`, requestInit)
}

export function retryJob(jobId: string, options: JobOptionOverrides = {}) {
  return request<{ok: true}>(`/v1/jobs/${jobId}/retry`, {
    method: 'POST',
    body: JSON.stringify({options}),
  })
}

export interface HistoryFilters {
  query?: string
  author?: string
  tag?: string
}

export function listJobs(params: HistoryFilters & {limit?: number; offset?: number; cursor?: string | number | null; active_only?: boolean; terminal_only?: boolean; status?: JobStatus} = {}, init?: RequestInit) {
  const search = new URLSearchParams()
  search.set('limit', String(params.limit ?? 50))
  if (params.offset) {
    search.set('offset', String(params.offset))
  }
  if (params.cursor != null) {
    search.set('cursor', String(params.cursor))
  }
  if (params.active_only) search.set('active_only', 'true')
  if (params.terminal_only) search.set('terminal_only', 'true')
  if (params.status) search.set('status', params.status)
  for (const key of ['query', 'author', 'tag'] as const) {
    if (params[key]) search.set(key, params[key]!)
  }
  return request<{ok: true; jobs: Job[]; next_cursor?: string | number | null}>(`/v1/jobs?${search.toString()}`, init)
}

export function resendEmail(jobId: string) {
  return request<{ok: true}>(`/v1/jobs/${jobId}/email`, {method: 'POST'})
}

export function cancelJob(jobId: string) {
  return request<{ok: true}>(`/v1/jobs/${jobId}/cancel`, {method: 'POST'})
}

export function deleteJob(jobId: string) {
  documentContentCache.delete(jobId)
  invalidateLibraryListCache()
  return request<{ok: true}>(`/v1/jobs/${jobId}`, {method: 'DELETE'})
}

export interface BatchVideoItem {
  url: string
  bvid?: string
  title?: string
  duration?: number
}

export interface JobBatch {
  id: string
  label: string
  mid: number | null
  status: 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELED'
  created_at: number
  updated_at: number
  total: number
  skipped_count: number
  completed_count: number
  failed_count: number
  canceled_count: number
  queued_count: number
  queued_bvids: string[]
  current_bvid: string | null
  current_title: string | null
  current_job_id: string | null
  pause_reason: string | null
  pause_on_rate_limit: boolean
}

export function createJobBatch(params: {
  items: BatchVideoItem[]
  label?: string
  mid?: number | null
  email_enabled?: boolean
  pause_on_rate_limit?: boolean
}) {
  return request<{ok: true; batch: JobBatch}>('/v1/jobs/batches', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}

export function listJobBatches(params: {mid?: number} = {}, init?: RequestInit) {
  const search = new URLSearchParams()
  if (params.mid != null) search.set('mid', String(params.mid))
  const suffix = search.toString() ? `?${search.toString()}` : ''
  return request<{ok: true; batches: JobBatch[]}>(`/v1/jobs/batches${suffix}`, init)
}

export function pauseJobBatch(batchId: string) {
  return request<{ok: true; batch: JobBatch}>(`/v1/jobs/batches/${batchId}/pause`, {method: 'POST'})
}

export function resumeJobBatch(batchId: string) {
  return request<{ok: true; batch: JobBatch}>(`/v1/jobs/batches/${batchId}/resume`, {method: 'POST'})
}

export function cancelJobBatch(batchId: string) {
  return request<{ok: true; batch: JobBatch}>(`/v1/jobs/batches/${batchId}/cancel`, {method: 'POST'})
}

export interface UpVideo {
  bvid: string
  title: string
  cover: string
  /** 发布时间，unix 秒。 */
  pubdate: number
  /** 时长，秒。 */
  duration: number
  url: string
  /** 该 bvid 是否已有任务及其状态；null = 从未总结过。 */
  status: JobStatus | null
  job_id: string | null
  document_id?: string | null
}

export interface UpVideosResponse {
  ok: true
  mid: number
  author: string
  total: number
  page: number
  page_size: number
  has_more: boolean
  videos: UpVideo[]
}

export function resolveUp(input: string) {
  return request<{ok: true; mid: number}>(`/v1/up/resolve?input=${encodeURIComponent(input)}`)
}

export type UpOrder = 'pubdate' | 'click'

export function getUpVideos(
  mid: number,
  params: {page?: number; keyword?: string; order?: UpOrder} = {},
  init?: RequestInit,
) {
  const search = new URLSearchParams()
  search.set('page', String(params.page ?? 1))
  if (params.keyword) search.set('keyword', params.keyword)
  if (params.order) search.set('order', params.order)
  return request<UpVideosResponse>(`/v1/up/${mid}/videos?${search.toString()}`, init)
}

export interface LibraryListItem {
  id: string
  document_id?: string | null
  job_id?: string | null
  title: string
  author?: string | null
  mid?: number | null
  bvid?: string | null
  cid?: number | null
  duration?: number | null
  tags: string[]
  tldr?: string | null
  saved_at?: number | null
  source_url?: string | null
  provider?: string | null
  source_id?: string | null
  source_part?: string | null
}

export interface LibraryListResponse {
  ok: true
  items: LibraryListItem[]
  next_cursor?: string | null
  total: number
}

export type SearchScope = 'all' | 'notes' | 'subs'

export interface LibrarySearchHit {
  kind: 'notes' | 'subs'
  chunk_ord?: number | null
  heading_path: string
  start_sec?: number | null
  end_sec?: number | null
  snippet: string
}

export interface LibrarySearchMatch {
  title: boolean
  author: boolean
  bvid: boolean
  tags: string[]
}

export interface LibrarySearchGroup {
  document_id?: string | null
  job_id?: string | null
  title: string
  author?: string | null
  mid?: number | null
  bvid?: string | null
  cid?: number | null
  source_url?: string | null
  provider?: string | null
  source_id?: string | null
  source_part?: string | null
  saved_at?: number | null
  tags: string[]
  tldr?: string | null
  duration?: number | null
  match: LibrarySearchMatch
  hits: LibrarySearchHit[]
  hit_counts: {notes: number; subs: number}
  more?: boolean
}

export interface LibrarySearchResponse {
  ok: true
  query: string
  scope: SearchScope
  partial: string[]
  next_cursor?: string | null
  groups: LibrarySearchGroup[]
  hit_counts?: {notes?: number; subs?: number; documents?: number} | null
}

export interface LibraryTranscriptCue {
  start: number
  end: number
  text: string
  index?: number
}

export interface LibraryDocumentContent {
  document: {
    id: string
    title?: string | null
    author?: string | null
    mid?: number | null
    bvid?: string | null
    cid?: number | null
    duration?: number | null
    tags: string[]
    tldr?: string | null
    source_url?: string | null
    job_id?: string | null
    legacy?: boolean
    legacy_reason?: string | null
    subtitle_source?: string | null
    subtitle_language?: string | null
    provider?: string | null
    source_id?: string | null
    source_part?: string | null
  }
  markdown: string
  cues: LibraryTranscriptCue[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return null
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return fallback
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function asBool(value: unknown): boolean {
  return value === true || value === 'true' || value === 1
}

function asTags(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => asString(item).trim()).filter(Boolean)
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed)) {
        return parsed.map((item) => asString(item).trim()).filter(Boolean)
      }
    } catch {
      return value.split(/[,，]/).map((item) => item.trim()).filter(Boolean)
    }
  }
  return []
}

function asHeadingPath(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => asString(item).trim()).filter(Boolean).join(' · ')
  }
  return asString(value)
}

function unixMaybeMs(value: number | null): number | null {
  if (value == null) return null
  return value > 0 && value < 1e12 ? value * 1000 : value
}

function normalizeLibraryItem(raw: unknown): LibraryListItem | null {
  const row = asRecord(raw)
  if (!row) return null
  const documentId = asString(row.document_id || row.id)
  const jobId = asString(row.job_id) || null
  const id = asString(documentId || jobId || row.id)
  if (!id) return null
  return {
    id,
    document_id: documentId || null,
    job_id: jobId,
    title: asString(row.title) || asString(row.url) || '未命名',
    author: asString(row.author) || null,
    mid: asNumber(row.mid),
    bvid: asString(row.bvid) || null,
    cid: asNumber(row.cid),
    duration: asNumber(row.duration),
    tags: asTags(row.tags ?? row.tags_json),
    tldr: asString(row.tldr) || null,
    saved_at: unixMaybeMs(asNumber(row.saved_at ?? row.updated_at ?? row.created_at ?? row.completed_at)),
    source_url: asString(row.source_url || row.url) || null,
    provider: asString(row.provider) || null,
    source_id: asString(row.source_id) || null,
    source_part: asString(row.source_part) || null,
  }
}

function normalizeSearchHit(raw: unknown): LibrarySearchHit | null {
  const row = asRecord(raw)
  if (!row) return null
  const kind = asString(row.kind || row.source_level)
  const notes = kind === 'notes' || kind === 'summary' || kind === 'note'
  return {
    kind: notes ? 'notes' : 'subs',
    chunk_ord: asNumber(row.chunk_ord ?? row.ord),
    heading_path: asHeadingPath(row.heading_path ?? row.heading),
    start_sec: asNumber(row.start_sec ?? row.start),
    end_sec: asNumber(row.end_sec ?? row.end),
    snippet: asString(row.snippet || row.text || row.body),
  }
}

function normalizeSearchMatch(raw: unknown, group: Record<string, unknown>, query: string): LibrarySearchMatch {
  const row = asRecord(raw) ?? {}
  const tags = asTags(row.tags)
  const q = query.trim().toLowerCase()
  const includes = (value: unknown) => Boolean(q && asString(value).toLowerCase().includes(q))
  return {
    title: asBool(row.title) || includes(group.title),
    author: asBool(row.author) || includes(group.author),
    bvid: 'bvid' in row ? asBool(row.bvid) : includes(group.bvid),
    tags: tags.length > 0 ? tags : asTags(group.tags).filter((tag) => includes(tag)),
  }
}

function normalizeSearchGroup(raw: unknown, query: string): LibrarySearchGroup | null {
  const row = asRecord(raw)
  if (!row) return null
  const hits = (Array.isArray(row.hits) ? row.hits : []).map(normalizeSearchHit).filter((hit): hit is LibrarySearchHit => hit != null)
  const hitCounts = asRecord(row.hit_counts)
  const notes = asNumber(hitCounts?.notes) ?? hits.filter((hit) => hit.kind === 'notes').length
  const subs = asNumber(hitCounts?.subs) ?? hits.filter((hit) => hit.kind === 'subs').length
  return {
    document_id: asString(row.document_id) || null,
    job_id: asString(row.job_id) || null,
    title: asString(row.title) || '未命名',
    author: asString(row.author) || null,
    mid: asNumber(row.mid),
    bvid: asString(row.bvid) || null,
    cid: asNumber(row.cid),
    source_url: asString(row.source_url) || null,
    provider: asString(row.provider) || null,
    source_id: asString(row.source_id) || null,
    source_part: asString(row.source_part) || null,
    saved_at: unixMaybeMs(asNumber(row.saved_at ?? row.updated_at ?? row.created_at)),
    tags: asTags(row.tags ?? row.tags_json),
    tldr: asString(row.tldr) || null,
    duration: asNumber(row.duration),
    match: normalizeSearchMatch(row.match, row, query),
    hits,
    hit_counts: {notes, subs},
    more: asBool(row.more),
  }
}

function normalizeCue(raw: unknown, index: number): LibraryTranscriptCue | null {
  const row = asRecord(raw)
  if (!row) return null
  const text = asString(row.text)
  const start = asNumber(row.start ?? row.start_sec) ?? 0
  const end = asNumber(row.end ?? row.end_sec) ?? start
  if (!text && start === 0) return null
  return {start, end, text, index}
}

export function normalizeLibraryDocumentContent(raw: unknown): LibraryDocumentContent {
  const root = asRecord(raw) ?? {}
  const payload = asRecord(root.document) ? root : {document: root, ...root}
  const document = asRecord(payload.document) ?? payload
  const summaryRaw = asRecord(payload.summary) ?? {}
  const markdown = asString(
    payload.markdown || summaryRaw.markdown || summaryRaw.text || payload.summary_markdown || payload.summary,
  )
  const cuesSource =
    (Array.isArray(payload.cues) ? payload.cues : null) ??
    (Array.isArray(payload.transcript) ? payload.transcript : null) ??
    (Array.isArray(asRecord(payload.transcript)?.cues) ? (asRecord(payload.transcript)?.cues as unknown[]) : [])
  return {
    document: {
      id: asString(document.id || document.document_id || payload.id),
      title: asString(document.title) || null,
      author: asString(document.author) || null,
      mid: asNumber(document.mid),
      bvid: asString(document.bvid || document.external_bvid) || null,
      cid: asNumber(document.cid ?? document.external_cid),
      duration: asNumber(document.duration),
      tags: asTags(document.tags ?? document.tags_json),
      tldr: asString(document.tldr) || null,
      source_url: asString(document.source_url || document.url) || null,
      job_id: asString(document.job_id || payload.job_id) || null,
      legacy: asBool(document.legacy),
      legacy_reason: asString(document.legacy_reason) || null,
      subtitle_source: asString(document.subtitle_source) || null,
      subtitle_language: asString(document.subtitle_language) || null,
      provider: asString(document.provider) || null,
      source_id: asString(document.source_id) || null,
      source_part: asString(document.source_part) || null,
    },
    markdown,
    cues: cuesSource.map(normalizeCue).filter((cue): cue is LibraryTranscriptCue => cue != null),
  }
}

export function listLibrary(
  params: {cursor?: string | null; up?: string; tag?: string; limit?: number} = {},
  init?: RequestInit,
) {
  const search = new URLSearchParams()
  if (params.limit) search.set('limit', String(params.limit))
  if (params.cursor) search.set('cursor', params.cursor)
  if (params.up) search.set('up', params.up)
  if (params.tag) search.set('tag', params.tag)
  const suffix = search.toString() ? `?${search.toString()}` : ''
  return request<Record<string, unknown>>(`/v1/library${suffix}`, init).then((payload) => {
    const itemsRaw = Array.isArray(payload.items) ? payload.items : []
    const items = itemsRaw.map(normalizeLibraryItem).filter((item): item is LibraryListItem => item != null)
    return {
      ok: true as const,
      items,
      next_cursor: asString(payload.next_cursor) || null,
      total: asNumber(payload.total) ?? items.length,
    }
  })
}

export function searchLibrary(
  params: {q: string; scope?: SearchScope; cursor?: string | null; limit?: number},
  init?: RequestInit,
) {
  const search = new URLSearchParams()
  search.set('q', params.q)
  if (params.scope) search.set('scope', params.scope)
  if (params.cursor) search.set('cursor', params.cursor)
  if (params.limit) search.set('limit', String(params.limit))
  return request<Record<string, unknown>>(`/v1/library/search?${search.toString()}`, init).then((payload) => {
    const query = asString(payload.query, params.q)
    const groupsRaw = Array.isArray(payload.groups) ? payload.groups : []
    const partial = Array.isArray(payload.partial) ? payload.partial.map((item) => asString(item)).filter(Boolean) : []
    const hitCounts = asRecord(payload.hit_counts)
    return {
      ok: true as const,
      query,
      scope: (asString(payload.scope, params.scope ?? 'all') as SearchScope) || 'all',
      partial,
      next_cursor: asString(payload.next_cursor) || null,
      groups: groupsRaw.map((row) => normalizeSearchGroup(row, query)).filter((row): row is LibrarySearchGroup => row != null),
      hit_counts: hitCounts
        ? {
            notes: asNumber(hitCounts.notes) ?? undefined,
            subs: asNumber(hitCounts.subs) ?? undefined,
            documents: asNumber(hitCounts.documents) ?? undefined,
          }
        : null,
    }
  })
}

const DOCUMENT_CACHE_LIMIT = 20
const documentContentCache = new Map<string, {etag: string; body: LibraryDocumentContent}>()

function setDocumentCache(id: string, entry: {etag: string; body: LibraryDocumentContent}) {
  if (documentContentCache.has(id)) {
    documentContentCache.delete(id)
  } else if (documentContentCache.size >= DOCUMENT_CACHE_LIMIT) {
    const oldest = documentContentCache.keys().next().value
    if (oldest !== undefined) documentContentCache.delete(oldest)
  }
  documentContentCache.set(id, entry)
}

export function peekLibraryDocumentContent(id: string): LibraryDocumentContent | null {
  return documentContentCache.get(id)?.body ?? null
}

export async function getLibraryDocumentContent(id: string, init?: RequestInit): Promise<LibraryDocumentContent> {
  const headers = new Headers(init?.headers)
  const token = getApiToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const cached = documentContentCache.get(id)
  if (cached?.etag) {
    // Refresh LRU order on read
    documentContentCache.delete(id)
    documentContentCache.set(id, cached)
    headers.set('If-None-Match', cached.etag)
  }

  const url = `${API_BASE_URL}/v1/library/documents/${encodeURIComponent(id)}/content`
  let response: Response
  try {
    response = await fetch(url, {...init, headers, credentials: init?.credentials ?? 'include'})
  } catch (error) {
    if (!(error instanceof TypeError) || init?.signal?.aborted) throw error
    await new Promise((resolve) => window.setTimeout(resolve, 500))
    response = await fetch(url, {...init, headers, credentials: init?.credentials ?? 'include'})
  }
  if (response.status === 304) {
    if (cached) return cached.body
    headers.delete('If-None-Match')
    response = await fetch(url, {...init, headers, credentials: init?.credentials ?? 'include'})
  }
  if (!response.ok) {
    throw new ApiError(response.status, (await getErrorMessage(response)) || `HTTP ${response.status}`)
  }
  const payload: unknown = await response.json()
  const body = normalizeLibraryDocumentContent(payload)
  const etag = response.headers.get('ETag') || ''
  if (etag) setDocumentCache(id, {etag, body})
  return body
}

const LIBRARY_LIST_CACHE_LIMIT = 12
const LIBRARY_LIST_CACHE_TTL_MS = 60_000

export interface LibraryListCacheEntry {
  items: LibraryListItem[]
  total: number | null
  nextCursor: string | null
  loadedPages: number
  savedAt: number
}

const libraryListCache = new Map<string, LibraryListCacheEntry>()

export function readLibraryListCache(key: string): LibraryListCacheEntry | null {
  const entry = libraryListCache.get(key)
  if (!entry) return null
  if (Date.now() - entry.savedAt > LIBRARY_LIST_CACHE_TTL_MS) {
    libraryListCache.delete(key)
    return null
  }
  libraryListCache.delete(key)
  libraryListCache.set(key, entry)
  return entry
}

export function writeLibraryListCache(key: string, entry: Omit<LibraryListCacheEntry, 'savedAt'>) {
  if (libraryListCache.has(key)) {
    libraryListCache.delete(key)
  } else if (libraryListCache.size >= LIBRARY_LIST_CACHE_LIMIT) {
    const oldest = libraryListCache.keys().next().value
    if (oldest !== undefined) libraryListCache.delete(oldest)
  }
  libraryListCache.set(key, {...entry, savedAt: Date.now()})
}

export function invalidateLibraryListCache() {
  libraryListCache.clear()
}

export function deleteLibraryDocument(documentId: string) {
  documentContentCache.delete(documentId)
  invalidateLibraryListCache()
  return request<{ok: true; id: string}>(`/v1/library/documents/${encodeURIComponent(documentId)}`, {
    method: 'DELETE',
  })
}

export function createBiliPlayUrlBuilder(sourceUrl?: string | null, bvid?: string | null) {
  const base = sourceUrl || (bvid ? `https://www.bilibili.com/video/${bvid}` : null)
  return createPlaybackUrlBuilder(base, undefined)
}

export function biliPlayUrl(sourceUrl?: string | null, bvid?: string | null, startSec?: number | null) {
  const base = sourceUrl || (bvid ? `https://www.bilibili.com/video/${bvid}` : null)
  return playbackUrl(base, undefined, startSec)
}

export {API_BASE_URL}
