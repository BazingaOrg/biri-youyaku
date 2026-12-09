import {Link} from 'wouter'
import type {Job} from '../lib/api'
import {formatStatus} from '../lib/format'
import {ClampText} from './ClampText'

export function TaskStrips({running, failed}: {running: Job[]; failed: Job[]}) {
  if (running.length === 0 && failed.length === 0) return null
  return (
    <div className="mt-5 grid gap-2">
      {running.slice(0, 3).map((job) => (
        <div
          key={job.id}
          className="flex min-w-0 items-center gap-2 rounded-2xl border border-brand/20 bg-brandSoft/70 px-4 py-2.5 text-sm shadow-sm sm:gap-3"
        >
          <span className="h-2 w-2 shrink-0 rounded-full bg-brand motion-safe:animate-pulse" />
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="shrink-0 whitespace-nowrap text-muted">正在生成</span>
            <div className="min-w-0 shrink">
              <ClampText text={job.title || '未命名视频'} className="font-semibold text-ink" />
            </div>
            {job.status ? <span className="shrink-0 whitespace-nowrap text-xs text-muted">· {formatStatus(job.status)}</span> : null}
          </div>
          <Link href={`/jobs/${job.id}`} className="shrink-0 rounded-lg px-2 py-1 text-xs font-medium whitespace-nowrap text-brand transition-colors hover:bg-brandSoft">
            查看进度 →
          </Link>
        </div>
      ))}
      {failed.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-warning/30 bg-warning/10 px-4 py-2.5 text-sm">
          <span className="h-2 w-2 shrink-0 rounded-full bg-warning" />
          <span className="min-w-0 flex-1 basis-[220px] break-words">
            {failed.length} 个任务没有完成：<b className="font-semibold">{failed[0].title || '未命名视频'}</b>
          </span>
          <Link href={`/jobs/${failed[0].id}`} className="shrink-0 rounded-lg px-2 py-1 text-xs font-medium whitespace-nowrap text-warning transition-colors hover:bg-warning/15">
            去处理 →
          </Link>
        </div>
      ) : null}
      {running.length > 3 || failed.length > 1 ? (
        <div className="flex justify-end px-1">
          <Link href="/tasks" className="text-xs font-medium text-muted hover:text-brand">
            查看全部 →
          </Link>
        </div>
      ) : null}
    </div>
  )
}
