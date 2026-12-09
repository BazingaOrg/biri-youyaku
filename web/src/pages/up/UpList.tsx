import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {CheckSquare, ChevronDown, Layers, RotateCw, Search, X} from 'lucide-react'
import {
  createJob,
  createJobBatch,
  getUpVideos,
  listJobBatches,
  type JobBatch,
  type JobStatus,
  type UpOrder,
  type UpVideo,
} from '../../lib/api'
import {formatDuration} from '../../lib/format'
import {isRunning} from '../../lib/jobStatus'
import {
  isSelectableForBatch,
  MAX_BATCH_SIZE,
  sumVideoDuration,
  toggleRangeSelection,
} from '../../lib/upBatch'
import {useRuntimeConfig} from '../../hooks/useRuntimeConfig'
import {useRefreshTaskAlerts} from '../../hooks/useTaskAlerts'
import {BatchStatusBanner} from '../../components/BatchStatusBanner'
import {Button} from '../../components/Button'
import {ConfirmDialog} from '../../components/ConfirmDialog'
import {Spinner} from '../../components/Spinner'
import {Skeleton} from '../../components/Skeleton'
import {Segmented} from '../../components/Segmented'
import {useToast} from '../../components/ToastProvider'
import {BackButton} from '../../components/BackButton'
import {VideoRow} from './VideoRow'

import {createdNoteId, creationMessage} from '../../lib/jobCreation'
import {catalogQuery} from '../../lib/urlState'
import {useUrlState} from '../../hooks/useUrlState'
import {readViewState, saveViewState} from '../../lib/sessionRestore'

interface BatchDialogState {
  title: string
  videos: UpVideo[]
  skippedCount: number
  collecting: boolean
  collectedTotal: number
  collectError: string | null
  truncated: boolean
}

export function UpList({mid}: {mid: number}) {
  const toast = useToast()
  const runtime = useRuntimeConfig()
  const refreshTaskAlerts = useRefreshTaskAlerts()
  const [videos, setVideos] = useState<UpVideo[]>([])
  const [author, setAuthor] = useState('')
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const {get, pathname, setParams} = useUrlState()
  const query = get('q')
  const [inputQuery, setInputQuery] = useState(query)
  const [debouncedQuery, setDebouncedQuery] = useState(query.trim())
  const filterValue = get('filter')
  const filter = filterValue === 'todo' || filterValue === 'done' ? filterValue : 'all'
  const order: UpOrder = get('order') === 'click' ? 'click' : 'pubdate'
  const search = catalogQuery(query, filter, order)
  const pageRef = useRef(1)
  pageRef.current = page
  const batchesInFlightRef = useRef(false)
  const [initialView] = useState(() => readViewState(pathname, search))
  const restore = useRef(initialView)
  const pendingScroll = useRef<number | null>(null)
  // 一键总结后的乐观覆盖：bvid -> {status, job_id}，不刷新就能立刻显示「进行中」。
  const [overrides, setOverrides] = useState<Record<string, {status: JobStatus; job_id: string; readId: string | null}>>({})
  const [summarizing, setSummarizing] = useState<Set<string>>(new Set())
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedBvids, setSelectedBvids] = useState<Set<string>>(() => new Set())
  const lastSelectedBvidRef = useRef<string | null>(null)
  const [quickMenuOpen, setQuickMenuOpen] = useState(false)
  const quickMenuRef = useRef<HTMLDivElement | null>(null)
  const [batches, setBatches] = useState<JobBatch[]>([])
  const [batchDialog, setBatchDialog] = useState<BatchDialogState | null>(null)
  const [batchSubmitting, setBatchSubmitting] = useState(false)
  const [pauseOnRateLimit, setPauseOnRateLimit] = useState(true)
  const [suppressBatchEmail, setSuppressBatchEmail] = useState(true)
  const collectAbortRef = useRef<AbortController | null>(null)
  const requestGenerationRef = useRef(0)
  const activeRequestRef = useRef<{controller: AbortController; generation: number} | null>(null)

  useEffect(() => () => {
    requestGenerationRef.current += 1
    activeRequestRef.current?.controller.abort()
    activeRequestRef.current = null
    collectAbortRef.current?.abort()
    collectAbortRef.current = null
  }, [])

  useEffect(() => {
    if (!quickMenuOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (quickMenuRef.current && !quickMenuRef.current.contains(event.target as Node)) {
        setQuickMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setQuickMenuOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [quickMenuOpen])

  const loadBatches = useCallback(async (signal?: AbortSignal) => {
    if (batchesInFlightRef.current) return
    batchesInFlightRef.current = true
    try {
      const res = await listJobBatches({mid}, signal ? {signal} : undefined)
      if (!signal?.aborted) {
        setBatches((current) => {
          const next = res.batches
          if (
            current.length === next.length &&
            current.every(
              (b, i) =>
                b.id === next[i].id &&
                b.status === next[i].status &&
                b.updated_at === next[i].updated_at &&
                b.completed_count === next[i].completed_count &&
                b.failed_count === next[i].failed_count &&
                b.queued_count === next[i].queued_count &&
                b.current_bvid === next[i].current_bvid,
            )
          ) {
            return current
          }
          return next
        })
      }
    } catch {
      // 批次状态轮询失败不打扰列表浏览
    } finally {
      batchesInFlightRef.current = false
    }
  }, [mid])

  useEffect(() => {
    const controller = new AbortController()
    void loadBatches(controller.signal)
    return () => controller.abort()
  }, [loadBatches])

  const hasActiveBatch = useMemo(
    () => batches.some((batch) => batch.status === 'RUNNING' || batch.status === 'PAUSED'),
    [batches],
  )

  useEffect(() => {
    if (!hasActiveBatch) return
    const controller = new AbortController()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return
      void loadBatches(controller.signal)
    }, 4000)
    return () => {
      window.clearInterval(timer)
      controller.abort()
    }
  }, [hasActiveBatch, loadBatches])

  const queuedBvids = useMemo(() => {
    const set = new Set<string>()
    for (const batch of batches) {
      if (batch.status === 'RUNNING' || batch.status === 'PAUSED') {
        for (const bvid of batch.queued_bvids) set.add(bvid)
        if (batch.current_bvid) set.add(batch.current_bvid)
      }
    }
    return set
  }, [batches])

  // 外部 URL q 变化（如前进/后退）时同步回本地输入框。
  useEffect(() => {
    setInputQuery(query)
  }, [query])

  // 本地输入防抖后再写 URL 与发起检索，避免每敲一字触发全树路由重渲染。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const trimmed = inputQuery.trim()
      setDebouncedQuery(trimmed)
      if (inputQuery !== query) {
        setParams({q: inputQuery || null})
      }
    }, 280)
    return () => window.clearTimeout(timer)
  }, [inputQuery, query, setParams])

  const fetchPage = useCallback(
    async (pageNum: number, keyword: string, sortOrder: UpOrder, mode: 'reset' | 'append') => {
      if (mode === 'append' && activeRequestRef.current) return
      if (mode === 'reset') {
        requestGenerationRef.current += 1
        activeRequestRef.current?.controller.abort()
      }
      const request = {controller: new AbortController(), generation: requestGenerationRef.current}
      activeRequestRef.current = request
      if (mode === 'reset') {
        setLoading(true)
        setLoadingMore(false)
        setError(null)
        setLoadMoreError(null)
      } else {
        setLoadingMore(true)
        setLoadMoreError(null)
      }
      try {
        let res = await getUpVideos(mid, {page: pageNum, keyword, order: sortOrder}, {signal: request.controller.signal})
        if (activeRequestRef.current !== request || requestGenerationRef.current !== request.generation) return
        const collected = [...res.videos]
        const snapshot = mode === 'reset' ? restore.current : null
        let restoreError: string | null = null
        while (res.has_more && res.page < (snapshot?.loadedPages ?? 1)) {
          await new Promise((resolve) => window.setTimeout(resolve, 300))
          if (activeRequestRef.current !== request || request.controller.signal.aborted) return
          try {
            res = await getUpVideos(mid, {page: res.page + 1, keyword, order: sortOrder}, {signal: request.controller.signal})
            if (activeRequestRef.current !== request) return
            collected.push(...res.videos)
          } catch (nextErr) {
            if (activeRequestRef.current !== request || request.controller.signal.aborted) return
            restoreError = nextErr instanceof Error ? nextErr.message : '加载更多失败，请重试'
            break
          }
        }
        if (snapshot) {
          pendingScroll.current = snapshot.scrollY
          restore.current = null
        }
        // 空结果页（如搜索无命中）author 为空时保留上一次的昵称。
        setAuthor((prev) => res.author || prev)
        setTotal(res.total)
        setPage(res.page)
        setHasMore(res.has_more)
        setVideos((current) => (mode === 'reset' ? collected : [...current, ...collected]))
        setLoadMoreError(restoreError)
      } catch (err) {
        if (activeRequestRef.current !== request || requestGenerationRef.current !== request.generation || request.controller.signal.aborted) return
        const message = err instanceof Error ? err.message : '加载失败，请检查网络后重试'
        if (mode === 'reset') {
          setError(message)
          setVideos([])
        } else {
          setLoadMoreError(message)
        }
      } finally {
        if (activeRequestRef.current === request && requestGenerationRef.current === request.generation) {
          activeRequestRef.current = null
          if (mode === 'reset') setLoading(false)
          else setLoadingMore(false)
        }
      }
    },
    [mid],
  )

  // mid / 搜索词 / 排序变化 → 重置到第一页。
  useEffect(() => {
    void fetchPage(1, debouncedQuery, order, 'reset')
  }, [fetchPage, debouncedQuery, order])

  useEffect(() => {
    if (!loading && pendingScroll.current !== null) {
      window.scrollTo({top: pendingScroll.current})
      pendingScroll.current = null
    }
  }, [loading])

  // 滚到底自动加载下一页。
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const node = sentinelRef.current
    if (!node) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && hasMore && !loading && !loadingMore && !loadMoreError) {
          void fetchPage(page + 1, debouncedQuery, order, 'append')
        }
      },
      {rootMargin: '400px'},
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [fetchPage, hasMore, loading, loadingMore, loadMoreError, page, debouncedQuery, order])

  const effectiveStatus = useCallback(
    (video: UpVideo): JobStatus | null => overrides[video.bvid]?.status ?? video.status,
    [overrides],
  )
  const jobIdOf = useCallback(
    (video: UpVideo): string | null => overrides[video.bvid]?.job_id ?? video.job_id,
    [overrides],
  )

  const visible = useMemo(() => {
    if (filter === 'all') return videos
    return videos.filter((video) => {
      const status = effectiveStatus(video)
      if (filter === 'done') return status === 'COMPLETED'
      return status !== 'COMPLETED' && !(status && isRunning(status)) // todo：未完成且非进行中
    })
  }, [videos, filter, effectiveStatus])

  const summarize = useCallback(
    async (video: UpVideo) => {
      setSummarizing((s) => new Set(s).add(video.bvid))
      try {
        const options: {task_type: 'summary'; email_enabled?: boolean} = {task_type: 'summary'}
        if (runtime?.email_configured) options.email_enabled = true
        const res = await createJob(video.url, options)
        void refreshTaskAlerts()
        setOverrides((o) => ({
          ...o,
          [video.bvid]: {status: res.status ?? 'PENDING', job_id: res.job_id, readId: createdNoteId(res)},
        }))
        toast.success(creationMessage(res), undefined, {taskName: video.title, dedupeKey: res.job_id})
      } catch (err) {
        toast.error('总结失败', err instanceof Error ? err.message : '请稍后再试', {taskName: video.title})
      } finally {
        setSummarizing((s) => {
          const next = new Set(s)
          next.delete(video.bvid)
          return next
        })
      }
    },
    [refreshTaskAlerts, runtime?.email_configured, toast],
  )

  const counts = useMemo(() => {
    let done = 0
    let todo = 0
    for (const video of videos) {
      const status = effectiveStatus(video)
      if (status === 'COMPLETED') done += 1
      else if (!status || !isRunning(status)) todo += 1
    }
    return {done, todo}
  }, [videos, effectiveStatus])

  const selectableVisible = useMemo(
    () =>
      visible.filter(
        (video) =>
          isSelectableForBatch(effectiveStatus(video)) && !queuedBvids.has(video.bvid),
      ),
    [visible, effectiveStatus, queuedBvids],
  )
  const selectableVisibleIds = useMemo(
    () => selectableVisible.map((video) => video.bvid),
    [selectableVisible],
  )
  const selectedVideos = useMemo(
    () =>
      videos.filter(
        (video) =>
          selectedBvids.has(video.bvid) &&
          isSelectableForBatch(effectiveStatus(video)) &&
          !queuedBvids.has(video.bvid),
      ),
    [videos, selectedBvids, effectiveStatus, queuedBvids],
  )
  const allVisibleSelected =
    selectableVisibleIds.length > 0 &&
    selectableVisibleIds.every((bvid) => selectedBvids.has(bvid))

  const exitSelectionMode = () => {
    setSelectionMode(false)
    setSelectedBvids(new Set())
    lastSelectedBvidRef.current = null
  }

  const handleToggleSelect = useCallback(
    (bvid: string, shiftKey: boolean) => {
      setSelectedBvids((current) =>
        toggleRangeSelection(
          current,
          selectableVisibleIds,
          bvid,
          lastSelectedBvidRef.current,
          shiftKey,
        ),
      )
      lastSelectedBvidRef.current = bvid
    },
    [selectableVisibleIds],
  )

  const catalogContext = useMemo(
    () => ({from: 'catalog', up: String(mid), q: query, filter, order}),
    [filter, mid, order, query],
  )

  const handleRead = useCallback(() => {
    saveViewState(pathname, search, {scrollY: window.scrollY, loadedPages: pageRef.current})
  }, [pathname, search])

  const openSelectedBatchDialog = () => {
    if (selectedVideos.length === 0) return
    const capped = selectedVideos.slice(0, MAX_BATCH_SIZE)
    setBatchDialog({
      title: `批量总结所选 ${capped.length} 条视频`,
      videos: capped,
      skippedCount: 0,
      collecting: false,
      collectedTotal: capped.length,
      collectError: null,
      truncated: selectedVideos.length > MAX_BATCH_SIZE,
    })
  }

  const openQuickBatchDialog = async (limit: number | 'all') => {
    setQuickMenuOpen(false)
    collectAbortRef.current?.abort()
    const controller = new AbortController()
    collectAbortRef.current = controller

    const collectUnsummarized = (source: UpVideo[]) => {
      const target: UpVideo[] = []
      let skipped = 0
      for (const video of source) {
        const status = effectiveStatus(video)
        if (!isSelectableForBatch(status) || queuedBvids.has(video.bvid)) {
          skipped += 1
          continue
        }
        target.push(video)
      }
      return {target, skipped}
    }

    const maxTarget = limit === 'all' ? MAX_BATCH_SIZE : Math.min(limit, MAX_BATCH_SIZE)
    const labelTitle =
      limit === 'all' ? '一键总结全部未总结投稿' : `一键总结最新 ${limit} 条未总结投稿`
    let merged = [...videos]
    const seen = new Set(merged.map((v) => v.bvid))
    let currentPage = page
    let more = hasMore

    const initial = collectUnsummarized(merged)
    const needFetchMore = more && initial.target.length < maxTarget

    setBatchDialog({
      title: labelTitle,
      videos: initial.target.slice(0, maxTarget),
      skippedCount: initial.skipped,
      collecting: needFetchMore,
      collectedTotal: merged.length,
      collectError: null,
      truncated: initial.target.length > maxTarget,
    })

    if (!needFetchMore) return

    while (more && !controller.signal.aborted) {
      const stats = collectUnsummarized(merged)
      if (stats.target.length >= maxTarget) break
      await new Promise((resolve) => window.setTimeout(resolve, 900))
      if (controller.signal.aborted) break
      try {
        const res = await getUpVideos(
          mid,
          {page: currentPage + 1, keyword: debouncedQuery, order},
          {signal: controller.signal},
        )
        if (controller.signal.aborted) break
        currentPage = res.page
        more = res.has_more
        const added: UpVideo[] = []
        for (const item of res.videos) {
          if (!seen.has(item.bvid)) {
            seen.add(item.bvid)
            added.push(item)
          }
        }
        merged = [...merged, ...added]
        setVideos(merged)
        setPage(currentPage)
        setHasMore(more)
        setTotal(res.total)
        const nextStats = collectUnsummarized(merged)
        setBatchDialog((prev) =>
          prev
            ? {
                ...prev,
                videos: nextStats.target.slice(0, maxTarget),
                skippedCount: nextStats.skipped,
                collectedTotal: merged.length,
                truncated: nextStats.target.length > maxTarget || (more && nextStats.target.length >= maxTarget),
              }
            : null,
        )
      } catch (err) {
        if (controller.signal.aborted) break
        const msg = err instanceof Error ? err.message : '继续读取列表失败'
        setBatchDialog((prev) => (prev ? {...prev, collecting: false, collectError: msg} : null))
        return
      }
    }

    setBatchDialog((prev) => (prev ? {...prev, collecting: false} : null))
  }

  const closeBatchDialog = () => {
    if (batchSubmitting) return
    collectAbortRef.current?.abort()
    collectAbortRef.current = null
    setBatchDialog(null)
  }

  const stopCollectingInDialog = () => {
    collectAbortRef.current?.abort()
    collectAbortRef.current = null
    setBatchDialog((prev) => (prev ? {...prev, collecting: false} : null))
  }

  const submitBatchDialog = async () => {
    if (!batchDialog || batchDialog.videos.length === 0 || batchSubmitting) return
    stopCollectingInDialog()
    setBatchSubmitting(true)
    try {
      const emailEnabled = Boolean(runtime?.email_configured && !suppressBatchEmail)
      const res = await createJobBatch({
        label: author ? `${author} 的投稿` : `UP ${mid} 的投稿`,
        mid,
        email_enabled: emailEnabled,
        pause_on_rate_limit: pauseOnRateLimit,
        items: batchDialog.videos.map((video) => ({
          url: video.url,
          bvid: video.bvid,
          title: video.title,
          duration: video.duration,
        })),
      })
      setBatches((current) => [res.batch, ...current.filter((item) => item.id !== res.batch.id)])
      setBatchDialog(null)
      exitSelectionMode()
      void refreshTaskAlerts()
      const queued = Math.max(0, res.batch.total - res.batch.skipped_count)
      if (queued === 0) {
        toast.info('所选视频均已总结或正在处理中')
      } else {
        toast.success(`已入队 ${queued} 条批量总结任务`, '服务端将串行低速推进，可在页面顶部随时暂停或取消')
      }
    } catch (err) {
      toast.error('批量入队失败', err instanceof Error ? err.message : '请稍后重试')
    } finally {
      setBatchSubmitting(false)
    }
  }

  return (
    <div className="grid content-start gap-5">
      <header className="grid gap-4">
        <BackButton />
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="truncate font-serif text-2xl font-bold tracking-[0.01em] text-ink sm:text-3xl">
              {author || `UP ${mid}`}
            </h1>
            <p className="mt-1 text-sm text-muted tabular-nums">
              共 {total} 条投稿{videos.length > 0 && ` · 已加载 ${videos.length}`}
            </p>
          </div>
          {!loading && !error && videos.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant={selectionMode ? 'primary' : 'secondary'}
                onClick={() => (selectionMode ? exitSelectionMode() : setSelectionMode(true))}
              >
                {selectionMode ? <X size={14} /> : <CheckSquare size={14} />}
                {selectionMode ? '退出选择' : '批量选择'}
              </Button>
              <div className="relative" ref={quickMenuRef}>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-expanded={quickMenuOpen}
                  onClick={() => setQuickMenuOpen((open) => !open)}
                >
                  <Layers size={14} />
                  一键总结
                  <ChevronDown size={13} />
                </Button>
                {quickMenuOpen ? (
                  <div className="animate-pop origin-top-right absolute right-0 z-30 mt-1.5 w-56 rounded-2xl border border-line/90 bg-panel/95 p-1.5 shadow-cardHover backdrop-blur-md">
                    <button
                      type="button"
                      onClick={() => void openQuickBatchDialog(10)}
                      className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-sm text-ink transition hover:bg-lift"
                    >
                      <span>最新 10 条未总结</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void openQuickBatchDialog(30)}
                      className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-sm text-ink transition hover:bg-lift"
                    >
                      <span>最新 30 条未总结</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void openQuickBatchDialog('all')}
                      className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-sm text-ink transition hover:bg-lift"
                    >
                      <span>全部未总结</span>
                      <span className="text-xs text-muted">最多 {MAX_BATCH_SIZE}</span>
                    </button>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </header>

      <BatchStatusBanner
        batches={batches}
        onUpdated={(updated) => {
          setBatches((current) => current.map((item) => (item.id === updated.id ? updated : item)))
          void refreshTaskAlerts()
        }}
      />

      <section className="min-w-0">
        <div className="grid grid-cols-1 items-center gap-2 border-y border-line/70 py-3 sm:grid-cols-[minmax(0,1fr)_auto]">
          <label className="relative block min-w-0">
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
            <input
              type="text"
              value={inputQuery}
              onChange={(e) => setInputQuery(e.target.value)}
              placeholder="在该 UP 的投稿里搜标题"
              className="min-h-11 w-full rounded-2xl border border-line/80 bg-panel/90 py-2 pl-10 pr-3 text-sm shadow-sm outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-muted/55 focus:border-brand/45 focus:ring-4 focus:ring-brand/10"
            />
          </label>
          <Segmented
            ariaLabel="筛选投稿"
            value={filter}
            onChange={(next) => setParams({filter: next === 'all' ? null : next})}
            options={[
              {value: 'all', label: '全部'},
              {value: 'todo', label: '未总结', count: counts.todo || null},
              {value: 'done', label: '已总结', count: counts.done || null},
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs text-muted">
          {selectionMode ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  setSelectedBvids(
                    allVisibleSelected ? new Set() : new Set(selectableVisibleIds),
                  )
                }
                disabled={selectableVisibleIds.length === 0}
                className="rounded-xl bg-lift px-2.5 py-1.5 text-xs text-ink transition hover:bg-line/70 disabled:opacity-40"
              >
                {allVisibleSelected
                  ? '取消全选'
                  : `全选当前未总结 (${selectableVisibleIds.length})`}
              </button>
              <span className="hidden sm:inline">支持按住 Shift 连选</span>
            </div>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <span>排序</span>
            <Segmented
              ariaLabel="排序方式"
              value={order}
              onChange={(next) => setParams({order: next === 'pubdate' ? null : next})}
              options={[
                {value: 'pubdate', label: '最新'},
                {value: 'click', label: '最热'},
              ]}
            />
          </div>
        </div>

        <div className={`py-3 ${selectionMode && selectedVideos.length > 0 ? 'pb-24' : ''}`}>
          {loading && <Skeleton count={6} />}

          {!loading && error && (
            <div className="grid justify-items-center gap-3 py-12 text-center">
              <p className="text-sm text-muted">{error}</p>
              <button
                type="button"
                onClick={() => void fetchPage(1, debouncedQuery, order, 'reset')}
                className="inline-flex min-h-10 items-center gap-2 rounded-2xl bg-lift px-4 text-sm text-muted transition hover:bg-line/70 hover:text-ink active:scale-95"
              >
                <RotateCw size={15} />
                重试
              </button>
            </div>
          )}

          {!loading && !error && visible.length === 0 && (
            <p className="py-12 text-center text-sm text-muted">没有符合条件的投稿</p>
          )}

          {!loading && !error && visible.length > 0 && (
            <>
              <ul className="grid gap-2">
                {visible.map((video, index) => {
                  const rowStatus = effectiveStatus(video)
                  const queued = queuedBvids.has(video.bvid)
                  const selectable = isSelectableForBatch(rowStatus) && !queued
                  return (
                    <VideoRow
                      key={video.bvid}
                      video={video}
                      catalogContext={catalogContext}
                      onRead={handleRead}
                      status={rowStatus}
                      jobId={jobIdOf(video)}
                      readId={overrides[video.bvid] ? overrides[video.bvid].readId : video.document_id || video.job_id}
                      busy={summarizing.has(video.bvid)}
                      queued={queued}
                      selectionMode={selectionMode}
                      selected={selectedBvids.has(video.bvid)}
                      selectable={selectable}
                      onToggleSelect={handleToggleSelect}
                      onSummarize={summarize}
                      index={index}
                    />
                  )
                })}
              </ul>
              {hasMore && filter === 'all' && !loadMoreError && (
                <div ref={sentinelRef} aria-hidden className="h-8" />
              )}
              {loadingMore && (
                <div className="flex items-center justify-center gap-2 py-4 text-xs text-muted">
                  <Spinner size={14} />
                  加载更多…
                </div>
              )}
              {!loadingMore && loadMoreError && (
                <div className="grid justify-items-center gap-2 py-5 text-center">
                  <p className="text-xs text-muted">{loadMoreError}</p>
                  <button
                    type="button"
                    onClick={() => void fetchPage(page + 1, debouncedQuery, order, 'append')}
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-2xl bg-lift px-3.5 text-xs text-muted transition hover:bg-line/70 hover:text-ink active:scale-95"
                  >
                    <RotateCw size={13} />
                    重试加载下一页
                  </button>
                </div>
              )}
              {hasMore && filter !== 'all' && (
                <p className="py-4 text-center text-xs text-muted">
                  筛选只作用于已加载的 {videos.length} 条；切到「全部」可继续加载
                </p>
              )}
            </>
          )}
        </div>
      </section>

      {selectionMode && selectedVideos.length > 0 ? (
        <div className="fixed inset-x-0 bottom-[max(1rem,env(safe-area-inset-bottom))] z-30 mx-auto max-w-3xl px-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-panel/95 px-4 py-3 shadow-cardHover backdrop-blur-md">
            <div className="text-sm text-ink tabular-nums">
              已选 <span className="font-semibold text-brand">{selectedVideos.length}</span> 个视频
              <span className="ml-2 text-xs text-muted">
                总时长 {formatDuration(sumVideoDuration(selectedVideos))}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" onClick={() => setSelectedBvids(new Set())}>
                清空
              </Button>
              <Button size="sm" variant="primary" onClick={openSelectedBatchDialog}>
                批量总结 ({Math.min(selectedVideos.length, MAX_BATCH_SIZE)})
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={batchDialog != null}
        title={batchDialog?.title ?? '批量总结'}
        confirmLabel={
          batchDialog?.videos.length
            ? `开始批量总结 (${batchDialog.videos.length})`
            : '开始批量总结'
        }
        secondaryLabel={batchDialog?.collecting ? '停止读取，先用已读到的' : undefined}
        onSecondary={batchDialog?.collecting ? stopCollectingInDialog : undefined}
        loading={batchSubmitting}
        confirmDisabled={!batchDialog || batchDialog.videos.length === 0 || batchDialog.collecting}
        onCancel={closeBatchDialog}
        onConfirm={() => void submitBatchDialog()}
        description={
          batchDialog ? (
            <div className="grid gap-3">
              {batchDialog.collecting ? (
                <div className="flex items-center gap-2 rounded-xl bg-lift px-3 py-2 text-xs text-ink">
                  <Spinner size={13} />
                  <span>
                    正在低速读取投稿清单（已读 {batchDialog.collectedTotal}
                    {total > 0 ? ` / ${total}` : ''} 条）…
                  </span>
                </div>
              ) : null}
              {batchDialog.collectError ? (
                <p className="rounded-xl bg-warning/10 px-3 py-2 text-xs text-warning">
                  继续读取列表受阻（{batchDialog.collectError}），仍可直接总结已收集的 {batchDialog.videos.length} 条。
                </p>
              ) : null}
              <p className="tabular-nums">
                {batchDialog.videos.length > 0 ? (
                  <>
                    将按顺序低速入队 <strong className="text-ink">{batchDialog.videos.length}</strong> 条视频
                    （总时长 {formatDuration(sumVideoDuration(batchDialog.videos))}）
                    {batchDialog.skippedCount > 0 ? `，已跳过 ${batchDialog.skippedCount} 条已完成或进行中` : ''}。
                  </>
                ) : (
                  '当前范围内没有需要总结的新视频。'
                )}
              </p>
              {batchDialog.truncated ? (
                <p className="text-xs text-muted">
                  为降低风控与费用风险，单批最多入队 {MAX_BATCH_SIZE} 条，完成后可继续发起下一批。
                </p>
              ) : null}
              <div className="grid gap-2 border-t border-line/70 pt-3 text-xs text-ink">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    className="size-4 accent-brand"
                    checked={pauseOnRateLimit}
                    onChange={(e) => setPauseOnRateLimit(e.target.checked)}
                  />
                  <span>遇到 B 站风控（412）时自动暂停剩余队列</span>
                </label>
                {runtime?.email_configured ? (
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      className="size-4 accent-brand"
                      checked={suppressBatchEmail}
                      onChange={(e) => setSuppressBatchEmail(e.target.checked)}
                    />
                    <span>批量任务不逐条发送邮件通知</span>
                  </label>
                ) : null}
              </div>
            </div>
          ) : null
        }
      />
    </div>
  )
}
