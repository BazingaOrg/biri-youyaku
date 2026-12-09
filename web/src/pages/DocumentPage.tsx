import {memo, useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {Link} from 'wouter'
import {ChevronLeft, ChevronRight, Copy, ExternalLink, MoreHorizontal} from 'lucide-react'
import {
  ApiError,
  createBiliPlayUrlBuilder,
  createJob,
  deleteLibraryDocument,
  getJob,
  getLibraryDocumentContent,
  peekLibraryDocumentContent,
  resummarizeJob,
  type Job,
  type LibraryDocumentContent,
} from '../lib/api'
import {formatClock, formatDuration} from '../lib/format'
import {transcriptToPlainText} from '../lib/subtitle'
import {backTarget, docHref, processingRecordHref} from '../lib/docNav'
import {useUrlState} from '../hooks/useUrlState'
import {useRefreshTaskAlerts} from '../hooks/useTaskAlerts'
import {useToast} from '../components/ToastProvider'
import {BackButton} from '../components/BackButton'
import {Button} from '../components/Button'
import {ConfirmDialog} from '../components/ConfirmDialog'
import {LazyMarkdown, preloadMarkdown} from '../components/LazyMarkdown'
import {Segmented} from '../components/Segmented'
import {Rabbit} from '../components/Rabbit'
import {PageLoading} from '../components/Spinner'
import {includesSearchQuery, splitSearchHighlights} from '../lib/searchHighlight'
import {sourceHref, sourceLabel, subtitleLabel} from '../lib/sourceUrl'

type Tab = 'notes' | 'subs'

export function DocumentPage({id}: {id: string}) {
  const {get, setParams, navigate} = useUrlState()
  const toast = useToast()
  const refreshTaskAlerts = useRefreshTaskAlerts()
  const tab = (get('tab') === 'subs' ? 'subs' : 'notes') as Tab
  const at = get('at')
  const from = get('from')
  const q = from === 'search' ? get('q') : ''
  const [content, setContent] = useState<LibraryDocumentContent | null>(() => peekLibraryDocumentContent(id))
  const [legacyJob, setLegacyJob] = useState<Job | null>(null)
  const [loading, setLoading] = useState(() => peekLibraryDocumentContent(id) == null)
  const [error, setError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [regenerateOpen, setRegenerateOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const resume = useRef<{scrollY: number; findIndex: number} | undefined>(window.history.state?.readerPosition)
  const findIndexRef = useRef(0)
  const findNodesRef = useRef<HTMLElement[]>([])
  const [findIndex, setFindIndex] = useState(0)
  const [findTotal, setFindTotal] = useState(0)
  const searchContentRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const tocDetailsRef = useRef<HTMLDetailsElement>(null)

  const loadGeneration = useRef(0)
  const loadAbort = useRef<AbortController | null>(null)
  const load = useCallback(async () => {
    loadAbort.current?.abort()
    const controller = new AbortController()
    loadAbort.current = controller
    const token = ++loadGeneration.current
    // 与文档接口并行预加载 Markdown 渲染 chunk，消除串行等待瀑布。
    void preloadMarkdown()
    const cached = peekLibraryDocumentContent(id)
    if (cached) {
      setContent(cached)
      setLegacyJob(null)
      setLoading(false)
    } else {
      setLoading(true)
    }
    setError(null)
    try {
      const body = await getLibraryDocumentContent(id, {signal: controller.signal})
      if (token !== loadGeneration.current) return
      setContent(body)
      setLegacyJob(null)
    } catch (err) {
      if (token !== loadGeneration.current || controller.signal.aborted) return
      if (err instanceof ApiError && err.status === 404) {
        try {
          const response = await getJob(id)
          if (token !== loadGeneration.current) return
          if (response.job.document_id && response.job.document_id !== id) {
            navigate(`${docHref(response.job.document_id)}${window.location.search}`, {replace: true})
            return
          }
          setLegacyJob(response.job)
          setContent(null)
        } catch (jobErr) {
          if (token !== loadGeneration.current) return
          setError(jobErr instanceof Error ? jobErr.message : '这篇笔记不存在或已移除')
        }
      } else {
        setError(err instanceof Error ? err.message : '加载失败')
      }
    } finally {
      if (token === loadGeneration.current) setLoading(false)
    }
  }, [id, navigate])

  useEffect(() => {
    void load()
    return () => {
      loadGeneration.current += 1
      loadAbort.current?.abort()
    }
  }, [load])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  const doc = content?.document
  const markdown = content?.markdown || legacyJob?.summary || ''
  const cues = content?.cues?.length ? content.cues : (legacyJob?.transcript ?? [])
  const bvid = doc?.bvid || legacyJob?.bvid
  const sourceUrl = doc?.source_url || legacyJob?.url
  const missingFile =
    doc?.legacy_reason === 'summary_file_missing' || Boolean(legacyJob && !legacyJob.summary)
  const legacy = Boolean(doc?.legacy || (!content && legacyJob) || doc?.legacy_reason)

  const back = backTarget({
    from,
    q: get('q'),
    scope: get('scope'),
    filter: get('filter'),
    order: get('order'),
    up: get('up') || (doc?.mid != null ? String(doc.mid) : ''),
    tag: get('tag'),
    author: doc?.author || legacyJob?.author,
  })

  useEffect(() => {
    if (loading) return
    if (!at) {
      setStale(false)
      return
    }
    if (tab === 'subs') {
      const target = document.getElementById(`cue-${at}`) || document.querySelector<HTMLElement>(`[data-sec="${at}"]`)
      if (!target) {
        setStale(true)
        return
      }
      setStale(false)
      target.scrollIntoView({block: 'center'})
      return
    }
    const headingTarget = document.getElementById(`h-${at}`)
    if (headingTarget) {
      setStale(false)
      headingTarget.scrollIntoView({block: 'center'})
    } else if (!q) {
      setStale(true)
    } else {
      setStale(false)
    }
  }, [at, loading, tab, markdown, cues.length, q])

  useEffect(() => {
    if (!q) {
      findNodesRef.current = []
      setFindTotal(0)
      return
    }
    const nodes = [...(searchContentRef.current?.querySelectorAll<HTMLElement>('[data-find-hit]') ?? [])]
    findNodesRef.current = nodes
    setFindTotal(nodes.length)
    const blocks = [...(searchContentRef.current?.querySelectorAll<HTMLElement>('[data-search-block]') ?? [])]
    const targetBlock = tab === 'subs'
      ? blocks.find((block) => block.id === `cue-${at}`) ?? blocks.find((block) => block.dataset.sec === at)
      : undefined
    const currentAt = targetBlock ? nodes.findIndex((node) => node.closest('[data-search-block]') === targetBlock) : 0
    const restoredIndex = resume.current?.findIndex
    const index = restoredIndex != null && nodes[restoredIndex] ? restoredIndex : Math.max(0, currentAt)
    findIndexRef.current = index
    setFindIndex(index)
    nodes.forEach((node, i) => {
      node.dataset.current = String(i === index)
    })
    nodes[index]?.scrollIntoView({block: 'center'})
  }, [at, q, tab, markdown, cues.length, loading])

  useEffect(() => {
    if (loading || !resume.current) return
    window.scrollTo({top: resume.current.scrollY})
    resume.current = undefined
  }, [loading])

  const jumpFind = (delta: number) => {
    let nodes = findNodesRef.current
    if (nodes.length === 0 || !nodes[0]?.isConnected) {
      nodes = [...(searchContentRef.current?.querySelectorAll<HTMLElement>('[data-find-hit]') ?? [])]
      findNodesRef.current = nodes
    }
    if (nodes.length === 0) return
    const prev = findIndexRef.current
    const next = (prev + delta + nodes.length) % nodes.length
    findIndexRef.current = next
    setFindIndex(next)
    if (nodes[prev]) nodes[prev].dataset.current = 'false'
    if (nodes[next]) {
      nodes[next].dataset.current = 'true'
      nodes[next].scrollIntoView({block: 'center'})
    }
  }

  const copyCurrent = async () => {
    const text = tab === 'notes' ? markdown : transcriptToPlainText(cues)
    if (!text.trim()) return
    try {
      await navigator.clipboard.writeText(text)
      toast.success(tab === 'notes' ? '笔记已复制' : '字幕已复制')
    } catch {
      toast.error('复制失败', '请手动选中复制')
    }
  }

  const regenerate = async () => {
    setBusy(true)
    try {
      const jobId = doc?.job_id || legacyJob?.id
      if (jobId) {
        const response = await resummarizeJob(jobId, {task_type: 'summary'})
        void refreshTaskAlerts()
        setRegenerateOpen(false)
        toast.success('已开始重新生成笔记')
        navigate(`/jobs/${response.job_id}`)
        return
      }
      if (!sourceUrl) throw new Error('没有可用的视频链接')
      const response = await createJob(sourceUrl, {task_type: 'summary'}, {dedupe: false})
      void refreshTaskAlerts()
      setRegenerateOpen(false)
      toast.success('已开始重新生成笔记')
      navigate(`/jobs/${response.job_id}`)
    } catch (err) {
      toast.error('重新生成失败', err instanceof Error ? err.message : '请重试')
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async () => {
    if (!doc?.id) return
    setBusy(true)
    try {
      await deleteLibraryDocument(doc.id)
      void refreshTaskAlerts()
      setDeleteOpen(false)
      toast.success('已删除笔记')
      navigate('/')
    } catch (err) {
      toast.error('删除失败', err instanceof Error ? err.message : '请重试')
    } finally {
      setBusy(false)
    }
  }

  const headings = useMemo(() => {
    return markdown
      .split('\n')
      .map((line) => line.match(/^#{2,3}\s+(.+)/)?.[1]?.trim())
      .filter((text): text is string => Boolean(text) && text !== '笔记')
      .map((text, index) => ({id: `h-${index}`, text, hit: q ? includesSearchQuery(text, q) : false}))
  }, [markdown, q])

  if (loading) {
    return (
      <div>
        <BackButton href={back.href} label={back.label} />
        <PageLoading label="加载笔记…" />
      </div>
    )
  }
  if (error || (!content && !legacyJob)) {
    return (
      <div>
        <BackButton href={back.href} label={back.label} />
        <div className="mx-auto grid max-w-xl justify-items-center gap-3 py-16 text-center">
          <Rabbit mood="error" />
          <h1 className="text-lg font-semibold">这篇笔记不存在或已移除</h1>
          <p className="text-sm text-muted">{error}</p>
          <Button variant="secondary" onClick={() => navigate('/')}>
            返回全部笔记
          </Button>
        </div>
      </div>
    )
  }

  const title = doc?.title || legacyJob?.title || '未命名'
  const author = doc?.author || legacyJob?.author
  const mid = doc?.mid || legacyJob?.mid
  const tags = doc?.tags || legacyJob?.tags || []
  const duration = doc?.duration ?? legacyJob?.duration
  const originalPage = sourceHref(sourceUrl)
  const provider = sourceLabel(doc?.provider)

  return (
    <div>
      <div className="grid grid-cols-1 justify-center gap-0 lg:grid-cols-[minmax(0,720px)_220px] lg:gap-x-14">
        <article className="min-w-0">
          <BackButton href={back.href} label={back.label} />
          <h1 className="mt-4 font-serif text-[1.75rem] font-bold leading-[1.32] tracking-[0.01em] break-words text-ink sm:text-[2rem]">
            {title}
          </h1>
          <div className="mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-sm text-muted">
            {mid ? (
              <Link href={`/?up=${mid}`} className="font-medium text-ink/85 transition-colors hover:text-brand">
                {author || '未注明作者'}
              </Link>
            ) : (
              <span>{author || '未注明作者'}</span>
            )}
            <span className="text-muted/40" aria-hidden>·</span>
            <span className="tabular-nums">{formatDuration(duration)}</span>
            {provider ? (
              <>
                <span className="text-muted/40" aria-hidden>·</span>
                <span>{provider}</span>
              </>
            ) : null}
            {originalPage ? (
              <>
                <span className="text-muted/40" aria-hidden>·</span>
                <a href={originalPage} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-brand/90 transition-colors hover:text-brand hover:underline underline-offset-4">
                  在{provider || '原页面'}打开 <ExternalLink size={13} />
                </a>
              </>
            ) : null}
          </div>
          {tags.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <Link
                  key={tag}
                  href={`/?tag=${encodeURIComponent(tag)}`}
                  className="rounded-full bg-lift/90 px-2.5 py-0.5 text-xs text-muted transition-colors hover:bg-brandSoft hover:text-brand"
                >
                  #{tag}
                </Link>
              ))}
            </div>
          ) : null}
          {legacy || missingFile ? (
            <p className="mt-4 rounded-xl bg-lift px-3.5 py-2.5 text-sm text-muted">
              {missingFile ? '笔记文件已丢失，可重新生成。' : '旧版 · 仅支持标题搜索。没有字幕全文索引。'}
            </p>
          ) : null}
          {stale ? (
            <p className="mt-3.5 rounded-xl bg-warning/15 px-3.5 py-2.5 text-sm">
              笔记在你搜索之后重新生成过，原来命中的段落已不存在。下面是当前版本。
            </p>
          ) : null}

          <div className="sticky top-14 z-10 -mx-2 mt-5 border-b border-line/70 bg-canvas/85 px-2 pb-2.5 backdrop-blur-md">
            <div className="flex flex-wrap items-center gap-2 pt-3">
              <Segmented
                value={tab}
                onChange={(next) => setParams({tab: next === 'notes' ? null : next})}
                options={[
                  {value: 'notes', label: '笔记'},
                  {value: 'subs', label: '字幕'},
                ]}
              />
              <span className="flex-1" />
              <Button size="sm" variant="secondary" onClick={() => void copyCurrent()}>
                <Copy size={14} />
                复制{tab === 'notes' ? '笔记' : '字幕'}
              </Button>
              <div ref={menuRef} className="relative">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-label="更多操作"
                  className="px-2"
                  onClick={() => setMenuOpen((open) => !open)}
                >
                  <MoreHorizontal size={18} />
                </Button>
                {menuOpen ? (
                  <div
                    role="menu"
                    className="animate-pop origin-top-right absolute right-0 top-11 z-30 min-w-[216px] rounded-2xl border border-line/90 bg-panel/95 p-1.5 shadow-cardHover backdrop-blur-md"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="block w-full rounded-[9px] px-3 py-2 text-left text-sm hover:bg-lift"
                      onClick={() => {
                        setMenuOpen(false)
                        setRegenerateOpen(true)
                      }}
                    >
                      重新生成笔记
                      <span className="block text-xs text-muted">复用已保存的字幕，会产生模型费用</span>
                    </button>
                    {doc?.job_id || legacyJob?.id ? (
                      <Link
                        role="menuitem"
                        href={processingRecordHref((doc?.job_id || legacyJob?.id)!, window.location.pathname + window.location.search + window.location.hash)}
                        state={{readerPosition: {scrollY: window.scrollY, findIndex}}}
                        onClick={() => setMenuOpen(false)}
                        className="block rounded-[9px] px-3 py-2 text-sm hover:bg-lift"
                      >
                        处理记录
                      </Link>
                    ) : null}
                    {doc?.id ? (
                      <>
                        <hr className="my-1.5 border-line" />
                        <button
                          type="button"
                          role="menuitem"
                          className="block w-full rounded-[9px] px-3 py-2 text-left text-sm text-danger hover:bg-lift"
                          onClick={() => {
                            setMenuOpen(false)
                            setDeleteOpen(true)
                          }}
                        >
                          删除笔记
                          <span className="block text-xs text-muted">删除后无法恢复</span>
                        </button>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
            {q ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-1 rounded-xl bg-brandSoft px-3.5 py-1.5 text-sm">
                <span className="min-w-0 flex-1 basis-[160px] break-words">本篇中的「{q}」</span>
                <span className="mr-1 tabular-nums text-muted">
                  {findTotal ? `${findIndex + 1}/${findTotal}` : '0/0'}
                </span>
                <Button size="sm" variant="ghost" className="px-2" aria-label="上一处" onClick={() => jumpFind(-1)}>
                  <ChevronLeft size={16} />
                </Button>
                <Button size="sm" variant="ghost" className="px-2" aria-label="下一处" onClick={() => jumpFind(1)}>
                  <ChevronRight size={16} />
                </Button>
              </div>
            ) : null}
          </div>

          {tab === 'notes' && headings.length > 0 ? (
            <details ref={tocDetailsRef} className="mt-3 rounded-xl border border-line bg-panel lg:hidden">
              <summary className="cursor-pointer px-3.5 py-2.5 text-sm text-muted">目录 · {headings.length} 节</summary>
              {headings.map((heading) => (
                <a
                  key={heading.id}
                  href={`#${heading.id}`}
                  onClick={() => {
                    if (tocDetailsRef.current) tocDetailsRef.current.open = false
                  }}
                  className="block border-t border-line px-3.5 py-2 text-sm"
                >
                  {heading.text}
                </a>
              ))}
            </details>
          ) : null}

          <div ref={searchContentRef} className="mt-6">
            {tab === 'notes' ? (
              markdown ? (
                <LazyMarkdown markdown={markdown} query={q} injectHeadingIds />
              ) : (
                <p className="py-10 text-center text-sm text-muted">没有笔记内容</p>
              )
            ) : cues.length > 0 ? (
              <SubtitleCueList
                cues={cues}
                sourceUrl={sourceUrl}
                bvid={bvid}
                provider={provider}
                q={q}
                at={at}
              />
            ) : (
              <div className="py-10 text-center">
                <h3 className="font-semibold">这篇笔记没有保存字幕</h3>
                <p className="mt-1 text-sm text-muted">早期版本生成的笔记只保留了正文。</p>
              </div>
            )}
          </div>
          <div className="mt-10 flex flex-wrap gap-x-4 gap-y-2 border-t border-line pt-4 text-[13px] text-muted">
            {bvid ? <span>{bvid}</span> : null}
            <span>字幕来源：{cues.length ? subtitleLabel(doc?.subtitle_source) : '无'}{doc?.subtitle_language ? ` · ${doc.subtitle_language}` : ''}</span>
            {mid ? (
              <Link href={`/?up=${mid}`} className="text-brand">
                {author} 的其他笔记
              </Link>
            ) : null}
          </div>
        </article>
        <aside className={`sticky top-32 hidden self-start pt-7 text-[13px] lg:block ${tab === 'notes' ? '' : 'invisible'}`}>
          <h4 className="mb-2.5 text-[11px] font-medium tracking-[0.1em] text-muted/80">目录</h4>
          <nav aria-label="本篇目录" className="grid">
            {headings.map((heading) => (
              <a
                key={heading.id}
                href={`#${heading.id}`}
                className={`block border-l-2 border-line/80 py-1.5 pl-3.5 leading-snug text-muted transition-[color,border-color] duration-150 hover:border-brand/70 hover:text-ink ${heading.hit ? 'after:ml-1.5 after:text-brand after:content-["•"]' : ''}`}
              >
                {heading.text}
              </a>
            ))}
          </nav>
        </aside>
      </div>

      <ConfirmDialog
        open={regenerateOpen}
        title="重新生成这篇笔记？"
        description="会复用当前字幕创建一条新任务，原来的笔记会保留。"
        confirmLabel="重新生成笔记"
        loading={busy}
        onConfirm={() => void regenerate()}
        onCancel={() => setRegenerateOpen(false)}
      />
      <ConfirmDialog
        open={deleteOpen}
        title="删除这篇笔记？"
        description="笔记和相关任务记录都会永久删除，无法恢复。外部平台原视频不受影响。"
        confirmLabel="删除"
        danger
        loading={busy}
        onConfirm={() => void handleDelete()}
        onCancel={() => setDeleteOpen(false)}
      />
    </div>
  )
}

const CUE_ITEM_STYLE = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 44px',
} as const

const SubtitleCueList = memo(function SubtitleCueList({
  cues,
  sourceUrl,
  bvid,
  provider,
  q,
  at,
}: {
  cues: LibraryDocumentContent['cues']
  sourceUrl?: string | null
  bvid?: string | null
  provider: string | null
  q: string
  at: string
}) {
  // 播放 URL 构造器在循环外只解析一次，避免 3000 条字幕重复构造 URL 对象。
  const buildPlayUrl = useMemo(() => createBiliPlayUrlBuilder(sourceUrl, bvid), [sourceUrl, bvid])
  const playLabel = provider || '原页面'
  const atSec = at ? Number(at) : Number.NaN

  return (
    <ul>
      {cues.map((cue, index) => {
        const startSec = Math.floor(cue.start)
        const hit =
          String(index) === at ||
          ((cue as {index?: number}).index != null && String((cue as {index?: number}).index) === at)
        const secHit = !Number.isNaN(atSec) && startSec === atSec
        const href = buildPlayUrl ? buildPlayUrl(cue.start) : null
        const clock = formatClock(cue.start)
        const parts = q ? splitSearchHighlights(cue.text, q, 'fts') : null
        const matches = Boolean(parts?.some((part) => part.highlighted))
        return (
          <li
            key={index}
            id={`cue-${index}`}
            data-sec={startSec}
            data-search-block=""
            style={CUE_ITEM_STYLE}
            className={`grid scroll-mt-52 grid-cols-[3.5rem_minmax(0,1fr)] gap-3 rounded-xl px-2.5 py-2 transition-colors hover:bg-panel/80 ${
              !q && (hit || secHit) ? 'bg-brandSoft/80' : ''
            }`}
          >
            {href ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                title={`在${playLabel}播放 · ${clock}`}
                className="pt-0.5 text-[13px] tabular-nums text-brand hover:underline"
              >
                {clock}
              </a>
            ) : (
              <span className="pt-0.5 text-[13px] tabular-nums text-muted">{clock}</span>
            )}
            <span className="text-[15px] leading-7 break-words">
              {parts
                ? parts.map((part, partIndex) =>
                    part.highlighted ? (
                      <mark key={partIndex} className="search-highlight" data-find-hit="">
                        {part.text}
                      </mark>
                    ) : (
                      <span key={partIndex}>{part.text}</span>
                    ),
                  )
                : cue.text}
              {href && (hit || secHit || matches) ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1 block text-xs text-brand"
                >
                  在 {playLabel} 播放 · {clock}
                </a>
              ) : null}
            </span>
          </li>
        )
      })}
    </ul>
  )
})
