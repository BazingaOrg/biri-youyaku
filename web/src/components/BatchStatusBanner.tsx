import {useState} from 'react'
import {Link} from 'wouter'
import {Pause, Play, Square, AlertTriangle} from 'lucide-react'
import {cancelJobBatch, pauseJobBatch, resumeJobBatch, type JobBatch} from '../lib/api'
import {Button} from './Button'
import {Spinner} from './Spinner'
import {useToast} from './ToastProvider'

interface BatchStatusBannerProps {
  batches: JobBatch[]
  onUpdated: (batch: JobBatch) => void
}

export function BatchStatusBanner({batches, onUpdated}: BatchStatusBannerProps) {
  const toast = useToast()
  const [busyId, setBusyId] = useState<string | null>(null)
  const visible = batches.filter((batch) => batch.status === 'RUNNING' || batch.status === 'PAUSED')
  if (visible.length === 0) return null

  const runAction = async (batch: JobBatch, action: 'pause' | 'resume' | 'cancel') => {
    setBusyId(batch.id)
    try {
      const res =
        action === 'pause'
          ? await pauseJobBatch(batch.id)
          : action === 'resume'
            ? await resumeJobBatch(batch.id)
            : await cancelJobBatch(batch.id)
      onUpdated(res.batch)
      if (action === 'pause') toast.info('已暂停批量队列', undefined, {taskName: batch.label})
      else if (action === 'resume') toast.success('已继续批量队列', undefined, {taskName: batch.label})
      else toast.info('已取消剩余批量任务', undefined, {taskName: batch.label})
    } catch (err) {
      toast.error('操作失败', err instanceof Error ? err.message : '请稍后重试', {taskName: batch.label})
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="grid gap-2.5">
      {visible.map((batch) => {
        const paused = batch.status === 'PAUSED'
        const targetCount = Math.max(0, batch.total - batch.skipped_count)
        const settledCount = batch.completed_count + batch.failed_count + batch.canceled_count
        const progressPct = targetCount > 0 ? Math.min(100, Math.round((settledCount / targetCount) * 100)) : 0
        const busy = busyId === batch.id
        return (
          <div
            key={batch.id}
            className={`grid gap-2.5 rounded-2xl border px-4 py-3.5 text-sm shadow-card ${
              paused
                ? 'border-warning/35 bg-panel/95'
                : 'border-brand/25 bg-panel/95'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {paused ? (
                  <AlertTriangle size={15} className="shrink-0 text-warning" />
                ) : (
                  <Spinner size={14} className="shrink-0 text-brand" />
                )}
                <span className="truncate font-medium text-ink">{batch.label}</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                    paused ? 'bg-warning/15 text-warning' : 'bg-brandSoft text-brand'
                  }`}
                >
                  {paused ? '已暂停' : '批量进行中'}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {paused ? (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void runAction(batch, 'resume')}
                  >
                    <Play size={13} />
                    继续剩余
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void runAction(batch, 'pause')}
                  >
                    <Pause size={13} />
                    暂停
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void runAction(batch, 'cancel')}
                >
                  <Square size={12} />
                  取消剩余
                </Button>
              </div>
            </div>

            {targetCount > 0 ? (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-lift">
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ease-[cubic-bezier(0.23,1,0.32,1)] ${
                    paused ? 'bg-warning' : 'bg-brandSolid'
                  }`}
                  style={{width: `${Math.max(progressPct, batch.current_job_id ? 6 : 0)}%`}}
                />
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted tabular-nums">
              <span>已完成 {batch.completed_count} / {targetCount}</span>
              <span>排队 {batch.queued_count}</span>
              {batch.failed_count > 0 ? <span className="text-danger">失败 {batch.failed_count}</span> : null}
              {batch.skipped_count > 0 ? <span>已跳过 {batch.skipped_count}</span> : null}
              {batch.current_job_id ? (
                <Link href={`/jobs/${batch.current_job_id}`} className="truncate font-medium text-brand hover:underline">
                  当前：{batch.current_title || batch.current_bvid || '处理中'} →
                </Link>
              ) : null}
            </div>

            {batch.pause_reason ? (
              <p className="rounded-xl bg-warning/10 px-3 py-2 text-xs text-warning">{batch.pause_reason}</p>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
