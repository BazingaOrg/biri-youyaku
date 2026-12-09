import {useMemo} from 'react'
import {Copy, RotateCw, XCircle} from 'lucide-react'
import type {Job} from '../../lib/api'
import {isRunning} from '../../lib/jobStatus'
import {friendlyError} from '../../lib/errorMap'
import {Button} from '../../components/Button'
import {StepCarousel} from '../../components/StepCarousel'
import {useToast} from '../../components/ToastProvider'
import {useRuntimeConfig} from '../../hooks/useRuntimeConfig'
import {MetaBar} from './MetaBar'
import {buildSteps, statusToStepIndex} from './steps'

interface RunningViewProps {
  job: Job
  onCancel: () => void
  onRetry: () => void
  busy: boolean
  cancelPending: boolean
}

export function RunningView({
  job,
  onCancel,
  onRetry,
  busy,
  cancelPending,
}: RunningViewProps) {
  const runtime = useRuntimeConfig()
  const emailConfigured = runtime?.email_configured === true
  const steps = useMemo(() => buildSteps(job, emailConfigured), [job, emailConfigured])
  const currentIdx = statusToStepIndex(job.status, job.error_stage)
  // 只有 FAILED 才渲染失败卡。运行中（转写 / 总结）遇到一次 SSE 网络抖动时，
  // error_message 可能被瞬时写入；若不限定 status，会闪出一张假的红色失败卡。
  const failure =
    job.status === 'FAILED' && job.error_message
      ? friendlyError(job.error_code, job.error_message, job.error_stage)
      : null
  const canCancel = isRunning(job.status)
  const canRetry = job.status === 'FAILED'
  const toast = useToast()

  const copyErrorDetail = async () => {
    if (!failure) return
    const detail = [
      `Job ID: ${job.id}`,
      `Stage: ${job.error_stage || '-'}`,
      `Error code: ${job.error_code || '-'}`,
      `Message: ${job.error_message || '-'}`,
    ].join('\n')
    const taskName = job.title || undefined
    try {
      await navigator.clipboard.writeText(detail)
      toast.success('错误详情已复制', undefined, {taskName})
    } catch {
      toast.error('复制失败', '请手动选中复制', {taskName})
    }
  }

  return (
    <div className="grid min-w-0 gap-4 py-4">
      <MetaBar job={job} />
      <StepCarousel steps={steps} currentIndex={currentIdx} followKey={job.summary?.length ?? 0} />
      {failure && (
        <div className="rounded-2xl border border-danger/30 bg-danger/10 p-4 text-sm text-danger shadow-card">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="text-base font-semibold">{failure.title}</p>
            <button
              type="button"
              aria-label="复制错误详情"
              onClick={copyErrorDetail}
              className="inline-flex items-center gap-1 rounded-xl border border-danger/30 bg-panel/75 px-2.5 py-1 text-xs text-danger transition-[background-color,transform] duration-150 hover:bg-danger/15 active:scale-95"
            >
              <Copy size={12} /> 复制
            </button>
          </div>
          <p className="mt-1.5 break-words leading-6 text-danger/90">{failure.message}</p>
        </div>
      )}
      {(canCancel || canRetry) && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {canCancel && (
            <Button variant="danger" onClick={onCancel} disabled={cancelPending}>
              {cancelPending ? <RotateCw size={16} className="animate-spin" /> : <XCircle size={16} />}
              {cancelPending ? '取消中…' : '取消任务'}
            </Button>
          )}
          {canRetry && (
            <Button variant="primary" onClick={onRetry} disabled={busy}>
              <RotateCw size={16} />
              {failure?.actionLabel || '重试'}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
