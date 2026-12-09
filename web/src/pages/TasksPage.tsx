import {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {Link} from 'wouter'
import {Trash2} from 'lucide-react'
import {ApiError, deleteJob, getJob, listJobBatches, listJobs, type Job, type JobBatch} from '../lib/api'
import {useRefreshTaskAlerts} from '../hooks/useTaskAlerts'
import {useTaskDeletion} from '../hooks/useTaskDeletion'
import {docHref} from '../lib/docNav'
import {formatDate, formatStatus} from '../lib/format'
import {isRunning} from '../lib/jobStatus'
import {BackButton} from '../components/BackButton'
import {BatchStatusBanner} from '../components/BatchStatusBanner'
import {Button} from '../components/Button'
import {ConfirmDialog} from '../components/ConfirmDialog'
import {RabbitScene} from '../components/Rabbit'
import {Skeleton} from '../components/Skeleton'
import {useToast} from '../components/ToastProvider'
import {IconTooltip} from './history/IconTooltip'
import {readViewState, saveViewState} from '../lib/sessionRestore'

const PAGE_SIZE = 60
const ACTIVE_REFRESH_INTERVAL_MS = 2000
const ACTIVE_REFRESH_THROTTLE_MS = 1000

function historyCursor(page: {jobs: Job[]; next_cursor?: string | number | null}) {
  const cursor = page.next_cursor
  const last = page.jobs[page.jobs.length - 1]
  if (typeof cursor === 'number' && last) return `${cursor}:${last.id}`
  return typeof cursor === 'string' ? cursor : null
}

export function TasksPage() {
  const toast = useToast()
  const refreshTaskAlerts = useRefreshTaskAlerts()
  const [records, setJobs] = useState<Job[]>([])
  const {hidden, schedule} = useTaskDeletion()
  const jobs = useMemo(() => records.filter(job => !hidden.has(job.id)), [records, hidden])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<'initial' | 'partial' | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [batches, setBatches] = useState<JobBatch[]>([])
  const [noteDeleteTarget, setNoteDeleteTarget] = useState<Job | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const loadGenerationRef = useRef(0)
  const activeLoadRef = useRef<{controller: AbortController; generation: number} | null>(null)
  const activeRefreshRef = useRef<AbortController | null>(null)
  const lastActiveRefreshAtRef = useRef(0)
  const jobsRef = useRef<Job[]>([])
  const nextCursorRef = useRef<string | null>(null)
  const loadedPagesRef = useRef(1)
  const restore = useRef(readViewState('/tasks', ''))
  const restoredScroll = useRef(false)
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  const loadFirstPage = useCallback(async () => {
    loadGenerationRef.current += 1
    activeLoadRef.current?.controller.abort()
    const load = {controller: new AbortController(), generation: loadGenerationRef.current}
    activeLoadRef.current = load
    const isCurrent = () => activeLoadRef.current === load && loadGenerationRef.current === load.generation
    setLoading(true)
    setLoadError(null)
    try {
      const restoringPages = restore.current?.loadedPages ?? 1
      let page = await listJobs({limit: PAGE_SIZE}, {signal: load.controller.signal})
      let collected = page.jobs
      let cursor = historyCursor(page)
      let pages = 1
      while (cursor && pages < restoringPages) {
        const next = await listJobs({limit: PAGE_SIZE, cursor}, {signal: load.controller.signal})
        if (!isCurrent()) return
        const known = new Set(collected.map((job) => job.id))
        collected = [...collected, ...next.jobs.filter((job) => !known.has(job.id))]
        cursor = historyCursor(next)
        pages += 1
      }
      if (!isCurrent()) return
      setJobs(collected)
      loadedPagesRef.current = pages
      nextCursorRef.current = cursor
      setNextCursor(cursor)
    } catch {
      if (!isCurrent() || load.controller.signal.aborted) return
      setJobs([])
      setLoadError('initial')
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadFirstPage()
    const batchController = new AbortController()
    void listJobBatches({}, {signal: batchController.signal})
      .then((res) => setBatches(res.batches))
      .catch(() => {})
    return () => {
      loadGenerationRef.current += 1
      activeLoadRef.current?.controller.abort()
      batchController.abort()
    }
  }, [loadFirstPage])

  const hasActiveBatchRef = useRef(false)
  useEffect(() => {
    hasActiveBatchRef.current = batches.some(
      (batch) => batch.status === 'RUNNING' || batch.status === 'PAUSED',
    )
  }, [batches])

  useEffect(() => {
    jobsRef.current = jobs
  }, [jobs])

  const refreshActiveJobs = useCallback(async () => {
    if (loading || activeRefreshRef.current) return
    const now = Date.now()
    if (now - lastActiveRefreshAtRef.current < ACTIVE_REFRESH_THROTTLE_MS) return
    lastActiveRefreshAtRef.current = now
    const generation = loadGenerationRef.current
    const controller = new AbortController()
    activeRefreshRef.current = controller
    const previousActiveIds = jobsRef.current.filter((job) => isRunning(job.status)).map((job) => job.id)
    try {
      const response = await listJobs({active_only: true}, {signal: controller.signal})
      if (controller.signal.aborted || generation !== loadGenerationRef.current) return
      if (hasActiveBatchRef.current) {
        void listJobBatches({}, {signal: controller.signal})
          .then((res) => {
            if (controller.signal.aborted) return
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
          })
          .catch(() => {})
      }
      const activeIds = new Set(response.jobs.map((job) => job.id))
      const terminalSnapshots = await Promise.allSettled(
        previousActiveIds
          .filter((jobId) => !activeIds.has(jobId))
          .map((jobId) => getJob(jobId, {signal: controller.signal, lite: true})),
      )
      if (controller.signal.aborted || generation !== loadGenerationRef.current) return
      const snapshots = [
        ...response.jobs,
        ...terminalSnapshots
          .filter((result): result is PromiseFulfilledResult<{ok: true; job: Job}> => result.status === 'fulfilled')
          .map((result) => result.value.job),
      ]
      const snapshotsById = new Map(snapshots.map((job) => [job.id, job]))
      setJobs((current) => {
        const knownIds = new Set(current.map((job) => job.id))
        const added = response.jobs.filter((job) => !knownIds.has(job.id))
        let changed = added.length > 0
        const updated = current.map((job) => {
          const next = snapshotsById.get(job.id)
          if (!next) return job
          if (
            next.status === job.status &&
            next.updated_at === job.updated_at &&
            next.title === job.title &&
            next.error_code === job.error_code &&
            next.error_message === job.error_message &&
            next.queued === job.queued &&
            next.read_id === job.read_id
          ) {
            return job
          }
          changed = true
          return next
        })
        return changed ? [...updated, ...added] : current
      })
    } catch {
      return
    } finally {
      if (activeRefreshRef.current === controller) activeRefreshRef.current = null
    }
  }, [loading])

  const activeJobs = useMemo(() => jobs.filter((job) => isRunning(job.status)), [jobs])
  const deletableJobs = useMemo(() => jobs.filter((job) => !isRunning(job.status)), [jobs])
  const selectedJobs = useMemo(
    () => deletableJobs.filter((job) => selected.has(job.id)),
    [deletableJobs, selected],
  )
  const allDeletableSelected = deletableJobs.length > 0 && selectedJobs.length === deletableJobs.length

  useEffect(() => {
    const visible = new Set(jobs.map((job) => job.id))
    setSelected((current) => {
      const next = new Set([...current].filter((id) => visible.has(id)))
      return next.size === current.size ? current : next
    })
  }, [jobs])

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'hidden') return
      // focus + visibilitychange often arrive together; coalesce them and
      // reuse an in-flight request instead of aborting and resending it.
      void refreshActiveJobs()
    }
    const timer = activeJobs.length > 0 ? window.setInterval(refresh, ACTIVE_REFRESH_INTERVAL_MS) : undefined
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', refresh)
    return () => {
      if (timer != null) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', refresh)
      activeRefreshRef.current?.abort()
    }
  }, [activeJobs.length, refreshActiveJobs])

  const loadMore = useCallback(async () => {
    const cursor = nextCursorRef.current
    if (!cursor || loadingMore || loading) return
    setLoadingMore(true)
    try {
      const response = await listJobs({limit: PAGE_SIZE, cursor})
      setJobs((current) => {
        const known = new Set(current.map((job) => job.id))
        return [...current, ...response.jobs.filter((job) => !known.has(job.id))]
      })
      loadedPagesRef.current += 1
      nextCursorRef.current = historyCursor(response)
      setNextCursor(nextCursorRef.current)
    } catch {
      setLoadError('partial')
    } finally {
      setLoadingMore(false)
    }
  }, [loading, loadingMore])

  useEffect(() => {
    const node = sentinelRef.current
    if (!node || !nextCursor) return
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) void loadMore()
    }, {rootMargin: '400px'})
    observer.observe(node)
    return () => observer.disconnect()
  }, [loadMore, nextCursor])

  useEffect(() => {
    if (loading || restoredScroll.current) return
    restoredScroll.current = true
    const snap = restore.current
    if (snap) window.requestAnimationFrame(() => window.scrollTo({top: snap.scrollY}))
  }, [jobs, loading])

  useEffect(() => {
    return () => saveViewState('/tasks', '', {scrollY: window.scrollY, loadedPages: loadedPagesRef.current})
  }, [])

  const toggleSelected = (jobId: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(jobId)) next.delete(jobId)
      else next.add(jobId)
      return next
    })
  }

  const toggleAllDeletable = () => {
    setSelected(allDeletableSelected ? new Set() : new Set(deletableJobs.map((job) => job.id)))
  }

  const handleBatchDelete = async () => {
    const targets = selectedJobs
    if (targets.length === 0 || deleting) return
    setDeleting(true)
    const outcomes: Array<{id: string; ok: boolean; message?: string}> = []
    let cursor = 0
    const workerCount = Math.min(4, targets.length)
    await Promise.all(
      Array.from({length: workerCount}, async () => {
        while (cursor < targets.length) {
          const job = targets[cursor]
          cursor += 1
          try {
            await deleteJob(job.id)
            outcomes.push({id: job.id, ok: true})
          } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
              outcomes.push({id: job.id, ok: true})
            } else {
              outcomes.push({
                id: job.id,
                ok: false,
                message: err instanceof Error ? err.message : '请重试',
              })
            }
          }
        }
      }),
    )
    const targetIds = new Set(targets.map((item) => item.id))
    const failed = new Set(outcomes.filter((item) => !item.ok).map((item) => item.id))
    setJobs((current) => current.filter((job) => !targetIds.has(job.id) || failed.has(job.id)))
    setSelected(failed)
    setDeleting(false)
    setConfirmOpen(false)
    if (failed.size < targets.length) {
      void refreshTaskAlerts()
    }
    if (failed.size === 0) {
      toast.success(`已删除 ${targets.length} 条任务记录`)
      return
    }
    toast.error('部分任务删除失败', `${failed.size} 条仍保留在列表中`)
  }

  const handleDelete = (jobId: string) => {
    const job = jobs.find((item) => item.id === jobId)
    if (!job) return
    if (isRunning(job.status)) {
      toast.error('无法删除', '请先取消进行中的任务再删除')
      return
    }
    if (job.read_id) setNoteDeleteTarget(job)
    else schedule(job)
  }

  return (
    <div className="mx-auto w-full max-w-5xl">
      <BackButton href="/" label="全部笔记" />
      <h1 className="mt-3 font-serif text-2xl font-bold tracking-[0.01em] text-ink sm:text-[1.7rem]">管理任务记录</h1>
      <p className="mt-1 text-sm text-muted">删除已完成任务会一并删除对应笔记。</p>
      {batches.some((b) => b.status === 'RUNNING' || b.status === 'PAUSED') ? (
        <div className="mt-4">
          <BatchStatusBanner
            batches={batches}
            onUpdated={(updated) => {
              setBatches((current) => current.map((item) => (item.id === updated.id ? updated : item)))
              void refreshTaskAlerts()
            }}
          />
        </div>
      ) : null}
      {!loading && deletableJobs.length > 0 ? (
        <div className="mt-4 flex min-h-11 items-center justify-between gap-3">
          <label className="inline-flex items-center gap-2 text-sm text-muted">
            <input
              type="checkbox"
              className="size-4 accent-brand"
              checked={allDeletableSelected}
              ref={(node) => {
                if (node) node.indeterminate = selectedJobs.length > 0 && !allDeletableSelected
              }}
              onChange={toggleAllDeletable}
              aria-label="全选当前列表"
            />
            <span>{selectedJobs.length > 0 ? `已选 ${selectedJobs.length} 条` : '全选当前列表'}</span>
          </label>
          {selectedJobs.length > 0 ? (
            <Button
              size="sm"
              variant="danger"
              onClick={() => setConfirmOpen(true)}
            >
              删除所选
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="mt-2">
        {loading ? <Skeleton count={6} /> : null}
        {!loading && loadError === 'initial' ? (
          <RabbitScene mood="error" title="加载失败">
            <p className="text-sm text-muted">请检查网络后重试</p>
            <Button variant="secondary" onClick={() => void loadFirstPage()}>
              重试
            </Button>
          </RabbitScene>
        ) : null}
        {!loading && loadError !== 'initial' && jobs.length === 0 ? (
          <RabbitScene mood="asleep" title="还没有任务记录" />
        ) : null}
        {!loading && jobs.length > 0 ? (
          <ul className="divide-y divide-line/60">
            {jobs.map((job) => {
              const running = isRunning(job.status)
              const failed = job.status === 'FAILED'
              const done = job.status === 'COMPLETED'
              return (
                <li key={job.id} className="-mx-3 grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-2xl px-3 py-3.5 transition-[background-color,box-shadow] duration-150 hover:bg-panel/85 hover:shadow-card">
                  <label className="grid min-h-10 min-w-10 -m-2 cursor-pointer place-items-center">
                    <input
                      type="checkbox"
                      className="size-4 accent-brand disabled:opacity-30"
                      checked={selected.has(job.id)}
                      disabled={running}
                      aria-label={running ? '进行中的任务请先取消再删除' : `选择 ${job.title || job.url}`}
                      onChange={() => toggleSelected(job.id)}
                    />
                  </label>
                  <div className="min-w-0">
                    <Link href={`/jobs/${job.id}`} className="block truncate text-[15px] font-medium text-ink transition-colors hover:text-brand">
                      {job.title || job.url}
                    </Link>
                    {done && job.read_id ? (
                      <Link href={docHref(job.read_id, {from: 'task'})} className="inline-flex min-h-7 items-center text-[13px] font-medium text-brand hover:underline underline-offset-4">
                        阅读笔记 →
                      </Link>
                    ) : null}
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px] text-muted">
                      <span>{job.author || '未注明作者'}</span>
                      <span className="text-muted/40" aria-hidden>·</span>
                      <span className="tabular-nums">{formatDate(job.updated_at ?? job.created_at)}</span>
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11.5px] font-medium ${
                          failed
                            ? 'bg-danger/15 text-danger'
                            : running
                              ? 'bg-brandSoft text-brand'
                              : done
                                ? 'bg-success/15 text-success'
                                : 'bg-lift text-muted'
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            failed
                              ? 'bg-danger'
                              : running
                                ? 'bg-brand motion-safe:animate-pulse'
                                : done
                                  ? 'bg-success'
                                  : 'bg-muted/60'
                          }`}
                        />
                        {formatStatus(job.status)}
                      </span>
                    </p>
                  </div>
                  {!running ? (
                    <IconTooltip label="删除任务记录">
                      <button
                        type="button"
                        aria-label="删除"
                        onClick={() => handleDelete(job.id)}
                        className="grid h-10 w-10 place-items-center rounded-xl text-muted transition-[background-color,color,transform] duration-150 hover:bg-danger/10 hover:text-danger active:scale-95"
                      >
                        <Trash2 size={17} />
                      </button>
                    </IconTooltip>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : null}
        {nextCursor ? (
          <div className="grid justify-items-center gap-2 pt-4">
            <Button variant="ghost" onClick={() => void loadMore()} disabled={loadingMore}>
              {loadingMore ? '正在加载…' : '查看更早记录'}
            </Button>
            <div ref={sentinelRef} aria-hidden className="h-3" />
          </div>
        ) : null}
      </div>
      <ConfirmDialog
        open={noteDeleteTarget != null}
        danger
        title="删除任务和对应笔记？"
        description="撤销时间结束后，这条任务记录和对应笔记都会一并删除。"
        confirmLabel="删除"
        onCancel={() => setNoteDeleteTarget(null)}
        onConfirm={() => {
          if (noteDeleteTarget) schedule(noteDeleteTarget)
          setNoteDeleteTarget(null)
        }}
      />
      <ConfirmDialog
        open={confirmOpen}
        danger
        loading={deleting}
        title={`删除 ${selectedJobs.length} 条任务记录`}
        description={selectedJobs.some((job) => Boolean(job.read_id)) ? '所选包含已完成任务，删除后会一并删除对应笔记。' : '删除所选任务记录后不可恢复。'}
        confirmLabel="删除所选"
        onCancel={() => {
          if (!deleting) setConfirmOpen(false)
        }}
        onConfirm={() => void handleBatchDelete()}
      />
    </div>
  )
}
