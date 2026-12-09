import {memo} from 'react'
import {Check, RotateCw} from 'lucide-react'
import {Link} from 'wouter'
import {Button, buttonClassName} from '../../components/Button'
import {ClampText} from '../../components/ClampText'
import {type JobStatus, type UpVideo} from '../../lib/api'
import {formatDay, formatDuration} from '../../lib/format'
import {isRunning} from '../../lib/jobStatus'
import {docHref} from '../../lib/docNav'

function thumbCoverUrl(cover: string): string {
  if (!cover || cover.includes('@') || !cover.includes('hdslb.com/')) return cover
  return `${cover}@320w_200h_1c.webp`
}

export const VideoRow = memo(function VideoRow({
  video,
  status,
  jobId,
  readId,
  busy,
  queued = false,
  selectionMode = false,
  selected = false,
  selectable = true,
  onToggleSelect,
  onSummarize,
  catalogContext,
  onRead,
  index = 0,
}: {
  video: UpVideo
  status: JobStatus | null
  readId: string | null
  jobId: string | null
  busy: boolean
  queued?: boolean
  selectionMode?: boolean
  selected?: boolean
  selectable?: boolean
  onToggleSelect?: (bvid: string, shiftKey: boolean) => void
  onSummarize: (video: UpVideo) => void
  catalogContext: Record<string, string>
  onRead: () => void
  index?: number
}) {
  const done = status === 'COMPLETED'
  const running = status != null && isRunning(status)
  const failed = status === 'FAILED' || status === 'CANCELED'

  return (
    <li
      style={{animationDelay: `${Math.min(index, 6) * 40}ms`}}
      className={`video-card grid items-center gap-3.5 rounded-2xl border p-2.5 transition-[background-color,border-color,box-shadow] duration-150 ${
        selectionMode
          ? 'grid-cols-[auto_7.75rem_minmax(0,1fr)_auto]'
          : 'grid-cols-[7.75rem_minmax(0,1fr)_auto]'
      } ${
        selected
          ? 'border-brand/35 bg-brandSoft/55 shadow-card'
          : 'border-line/70 bg-panel/80 hover:border-brand/25 hover:bg-panel hover:shadow-card'
      }`}
    >
      {selectionMode ? (
        <label
          className={`grid min-h-10 min-w-8 place-items-center ${
            selectable ? 'cursor-pointer' : 'cursor-not-allowed opacity-35'
          }`}
          onClick={(event) => {
            if (!selectable || !onToggleSelect) return
            event.preventDefault()
            onToggleSelect(video.bvid, event.shiftKey)
          }}
        >
          <input
            type="checkbox"
            className="size-4 accent-brand"
            checked={selected}
            disabled={!selectable}
            onChange={() => {
              // 由外层 label onClick 统一处理，以获取 shiftKey 连选状态
            }}
            aria-label={selectable ? `选择 ${video.title}` : `${video.title} 不可选`}
          />
        </label>
      ) : null}

      <div className="relative aspect-video overflow-hidden rounded-xl bg-lift ring-1 ring-line/60">
        {video.cover && (
          <img
            src={thumbCoverUrl(video.cover)}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            className="video-thumb h-full w-full object-cover transition-transform duration-300 ease-[cubic-bezier(0.23,1,0.32,1)]"
            onError={(e) => {
              const img = e.currentTarget
              if (img.src !== video.cover) {
                img.src = video.cover
                return
              }
              img.style.display = 'none'
            }}
          />
        )}
        <span className="absolute bottom-1.5 right-1.5 rounded-md bg-ink/75 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-canvas backdrop-blur-sm">
          {formatDuration(video.duration)}
        </span>
      </div>

      <div className="min-w-0">
        <ClampText
          href={video.url}
          external
          text={video.title}
          className="text-[14.5px] font-medium leading-snug text-ink transition-colors hover:text-brand"
        />
        <p className="mt-1 truncate text-xs tabular-nums text-muted">{formatDay(video.pubdate * 1000)}</p>
      </div>

      <div className="flex items-center justify-end">
        {done && readId ? (
          <Link
            href={docHref(readId, catalogContext)}
            onClick={onRead}
            className={buttonClassName({variant: 'secondary', size: 'sm', className: 'text-brand'})}
          >
            <Check size={14} />
            阅读笔记
          </Link>
        ) : done ? (
          <span className="px-2 text-xs text-muted">已完成</span>
        ) : running && jobId ? (
          <Link
            href={`/jobs/${jobId}`}
            className={buttonClassName({variant: 'secondary', size: 'sm', className: 'text-warning'})}
          >
            <RotateCw size={13} className="animate-spin" />
            进行中
          </Link>
        ) : queued ? (
          <span className="rounded-xl bg-brandSoft px-2.5 py-1 text-xs font-medium text-brand">
            排队中
          </span>
        ) : (
          <Button
            size="sm"
            variant="primary"
            onClick={() => onSummarize(video)}
            disabled={busy || selectionMode}
            title={failed ? '上次未完成，重新总结' : undefined}
          >
            {busy ? <RotateCw size={13} className="animate-spin" /> : null}
            {failed ? '重试' : '总结'}
          </Button>
        )}
      </div>
    </li>
  )
})
