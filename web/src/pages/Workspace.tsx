import {lazy, Suspense, useCallback, useEffect, useRef, useState} from 'react'
import {ChevronDown, RotateCw} from 'lucide-react'
import {useLocation} from 'wouter'
import {
  cancelJob,
  getConfigDefaults,
  resummarizeJob,
  retryJob,
} from '../lib/api'
import type {ConfigDefaults, Job, JobOptionOverrides} from '../lib/api'
import {isRunning} from '../lib/jobStatus'
import {useJob} from '../hooks/useJob'
import {useJobStream} from '../hooks/useJobStream'
import {useRuntimeConfig} from '../hooks/useRuntimeConfig'
import {useStickToBottom} from '../hooks/useStickToBottom'
import {useTerminalToast} from '../hooks/useTerminalToast'
import {useRefreshTaskAlerts} from '../hooks/useTaskAlerts'
import {useToast} from '../components/ToastProvider'
import {Button} from '../components/Button'
import {ConfirmDialog} from '../components/ConfirmDialog'
import {PageLoading} from '../components/Spinner'
import {RunningView} from './workspace/RunningView'
import {BackButton} from '../components/BackButton'
import {docHref, readerReturnHref} from '../lib/docNav'

const DoneView = lazy(() =>
  import('./workspace/DoneView').then((module) => ({default: module.DoneView})),
)

interface WorkspaceProps {
  jobId: string
}

/**
 * Workspace shell：负责任务状态编排（jobId、defaults、actions、SSE 订阅）与视图分支
 * （Running / Done / Error）。
 */
export function Workspace({jobId}: WorkspaceProps) {
  const [, navigate] = useLocation()
  const toast = useToast()
  const refreshTaskAlerts = useRefreshTaskAlerts()
  const {job, setJob, error, refresh} = useJob(jobId)
  const [actionBusy, setActionBusy] = useState(false)
  const [cancelPending, setCancelPending] = useState(false)
  const [resummaryConfirmOpen, setResummaryConfirmOpen] = useState(false)
  const safetyTimeoutRef = useRef<number | null>(null)

  const clearSafetyTimeout = useCallback(() => {
    if (safetyTimeoutRef.current !== null) {
      window.clearTimeout(safetyTimeoutRef.current)
      safetyTimeoutRef.current = null
    }
  }, [])

  // 按需拉取后端默认值：仅在任务失败/取消、可能触发 retry 时拉取，避免每次进 Workspace 多发请求。
  const [defaults, setDefaults] = useState<ConfigDefaults | null>(null)
  const needsDefaults = job?.status === 'FAILED' || job?.status === 'CANCELED'
  useEffect(() => {
    if (!needsDefaults || defaults) return
    let cancelled = false
    void getConfigDefaults()
      .then((res) => {
        if (!cancelled) setDefaults(res.defaults)
      })
      .catch(() => {
        // 拉失败不致命：退化为不传 overrides（即沿用 job 自身快照）。
      })
    return () => {
      cancelled = true
    }
  }, [defaults, needsDefaults])
  const currentLlmOverrides = useCallback((): JobOptionOverrides => {
    if (!defaults) return {}
    return {llm_model: defaults.llm_model, llm_base_url: defaults.llm_base_url}
  }, [defaults])

  // 流式总结期间的跳底浮标：用户不主动向上看就自动跟随新内容。
  const streaming = job?.status === 'SUMMARIZING'
  const summaryLen = job?.summary?.length ?? 0
  const {showJump, jumpToBottom} = useStickToBottom(streaming, [summaryLen])

  // 收到 SSE CANCELED / FAILED 时把「取消中…」清掉，并清理安全超时。
  const jobStatus = job?.status
  useEffect(() => {
    if (!jobStatus) return
    if (!isRunning(jobStatus)) {
      clearSafetyTimeout()
      setCancelPending(false)
    }
  }, [clearSafetyTimeout, jobStatus])

  useEffect(() => {
    clearSafetyTimeout()
    setCancelPending(false)
    return () => clearSafetyTimeout()
  }, [clearSafetyTimeout, jobId])

  // SSE patch：流式更新 status / summary / progress / 等等。
  const patchJob = useCallback(
    (partial: Partial<Job>) => {
      setJob((current) => {
        if (!current) return current
        const next = {...current, ...partial}
        // TRANSCRIPT_READY SSE 只带前几行 preview；如果详情 snapshot 已有完整字幕，
        // 不能让晚到的 preview 把完整 transcript 覆盖掉。
        if (partial.transcript && (current.transcript?.length ?? 0) > partial.transcript.length) {
          next.transcript = current.transcript
        }
        return next
      })
    },
    [setJob],
  )
  // SSE 断流（Cloudflare Tunnel 90s 空闲、iOS Safari 后台等）重连后，立刻拉
  // 一次全量 snapshot 修正漂移（避免漏掉断流期间的 status / summary 等更新）。
  const reconnectedRefresh = useCallback(() => {
    void refresh()
  }, [refresh])
  // streamReconnectKey：retry 后 bump 一下强制 SSE 重新订阅。FAILED 期间后端
  // stream 路由立刻 return，前端 terminalRef 会锁死自动重连——retry 必须显式 kick。
  const [streamReconnectKey, setStreamReconnectKey] = useState(0)
  useJobStream(jobId, patchJob, {
    onReconnected: reconnectedRefresh,
    reconnectKey: streamReconnectKey,
  })

  useTerminalToast(job, jobId)

  // 任务从运行态切到 COMPLETED 时自动进入正式阅读页；直接打开历史任务时不自动跳转。
  // 后端 COMPLETED SSE 已携带 document_id，存在时无需再拉一次全量 /v1/jobs/:id。
  const previousJobStatusRef = useRef(jobStatus)
  const pendingReadJobRef = useRef<string | null>(null)
  useEffect(() => {
    previousJobStatusRef.current = undefined
    pendingReadJobRef.current = null
  }, [jobId])
  useEffect(() => {
    const previous = previousJobStatusRef.current
    previousJobStatusRef.current = jobStatus
    if (jobStatus === 'COMPLETED' && previous && previous !== 'COMPLETED') {
      pendingReadJobRef.current = jobId
      if (!job?.document_id) {
        void refresh()
      }
    }
  }, [job?.document_id, jobId, jobStatus, refresh])
  useEffect(() => {
    if (jobStatus !== 'COMPLETED' || !job?.document_id) return
    if (pendingReadJobRef.current !== jobId) return
    pendingReadJobRef.current = null
    navigate(docHref(job.document_id, {from: 'task'}), {replace: true})
  }, [job?.document_id, jobId, jobStatus, navigate])

  // ---- actions ----

  // 默认行为：邮件能用就发，不能用就别传 email_enabled=true，
  // 否则后端会因为 EMAIL_DEFAULT_RECIPIENT 没配直接 400 拒。
  const runtime = useRuntimeConfig()
  const newSummaryOptions = useCallback((): Partial<JobOptionOverrides> => {
    const options: Partial<JobOptionOverrides> = {task_type: 'summary'}
    if (runtime?.email_configured) options.email_enabled = true
    return options
  }, [runtime?.email_configured])

  const resummarizeCurrent = async () => {
    if (!job) return
    setActionBusy(true)
    const taskName = job.title || undefined
    try {
      const response = await resummarizeJob(job.id, newSummaryOptions())
      void refreshTaskAlerts()
      setResummaryConfirmOpen(false)
      toast.success('已开始重新生成笔记', undefined, {taskName, dedupeKey: response.job_id})
      navigate(`/jobs/${response.job_id}`)
    } catch (err) {
      toast.error('重新生成失败', err instanceof Error ? err.message : '请重试', {taskName})
    } finally {
      setActionBusy(false)
    }
  }

  const cancel = async () => {
    setActionBusy(true)
    setCancelPending(true)
    clearSafetyTimeout()
    safetyTimeoutRef.current = window.setTimeout(() => {
      safetyTimeoutRef.current = null
      setCancelPending(false)
    }, 15000)
    const taskName = job?.title || undefined
    try {
      await cancelJob(jobId)
      await refresh()
      void refreshTaskAlerts()
      toast.info('已请求取消', undefined, {taskName})
    } catch (err) {
      clearSafetyTimeout()
      setCancelPending(false)
      toast.error('取消失败', err instanceof Error ? err.message : '请重试', {taskName})
    } finally {
      setActionBusy(false)
    }
  }

  const retry = async () => {
    setActionBusy(true)
    const taskName = job?.title || undefined
    try {
      await retryJob(jobId, currentLlmOverrides())
      // 必须先 kick SSE 再 refresh：从 FAILED 走出来后旧 SSE 已死，不重连就拿不到
      // 后续 progress / status 事件，页面会卡在某个中间状态。
      setStreamReconnectKey((k) => k + 1)
      await refresh()
      void refreshTaskAlerts()
      toast.info('已重试', undefined, {taskName})
    } catch (err) {
      toast.error('重试失败', err instanceof Error ? err.message : '请重试', {taskName})
    } finally {
      setActionBusy(false)
    }
  }

  // ---- render ----

  const readerHref = readerReturnHref(window.location.search)
  const back = readerHref
    ? <BackButton href={readerHref} label="返回笔记" state={window.history.state} />
    : <BackButton href="/tasks" label="任务" />

  if (error) {
    return (
      <div className="grid gap-3 py-8 text-center">
        {back}
        <p className="text-sm text-danger">{error}</p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="secondary" onClick={() => { void refresh() }}>
            <RotateCw size={16} />
            重试
          </Button>
        </div>
      </div>
    )
  }

  if (!job) {
    return (
      <>
        {back}
        <PageLoading label="加载任务…" />
      </>
    )
  }

  // 流式总结时的跳到底浮标。放在 AppShell 工具区上方，避免同位置重叠。
  const jumpFloater = showJump ? (
    <button
      type="button"
      onClick={jumpToBottom}
      aria-label="跳到底部"
      className="fixed bottom-20 right-5 z-30 grid h-11 w-11 place-items-center rounded-full border border-line bg-panel text-muted shadow-card transition hover:text-brand sm:bottom-24 sm:right-6"
    >
      <ChevronDown size={20} />
    </button>
  ) : null

  if (job.status === 'COMPLETED') {
    return (
      <>
        {back}
        <Suspense fallback={<PageLoading label="加载笔记…" />}>
          <DoneView
            job={job}
            onResummarize={() => setResummaryConfirmOpen(true)}
            resummarizeBusy={actionBusy}
          />
        </Suspense>
        <ConfirmDialog
          open={resummaryConfirmOpen}
          title="重新生成这篇笔记？"
          description="会复用当前字幕创建一条新任务，原来的笔记会保留。"
          confirmLabel="重新生成笔记"
          loading={actionBusy}
          onConfirm={() => void resummarizeCurrent()}
          onCancel={() => setResummaryConfirmOpen(false)}
        />
      </>
    )
  }

  return (
    <>
      {back}
      <RunningView
        job={job}
        onCancel={cancel}
        onRetry={retry}
        busy={actionBusy}
        cancelPending={cancelPending}
      />
      {jumpFloater}
    </>
  )
}
