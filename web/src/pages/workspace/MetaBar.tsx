import {memo} from 'react'
import {ExternalLink} from 'lucide-react'
import type {Job} from '../../lib/api'
import {formatDuration} from '../../lib/format'
import {AuthorLink} from '../../components/AuthorLink'
import {ClampText} from '../../components/ClampText'
import {playbackUrl, sourceLabel} from '../../lib/sourceUrl'

export const MetaBar = memo(
  function MetaBar({job}: {job: Job}) {
    const sourceUrl = playbackUrl(job.url, job.provider)
    const label = sourceLabel(job.provider) || '原页面'
    return (
      <div className="grid min-w-0 w-full gap-2 rounded-2xl border border-line/80 bg-panel/90 px-4 py-3.5 shadow-card sm:px-5 sm:py-4">
        <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted">
          <span className="tabular-nums">{formatDuration(job.duration)}</span>
          {sourceUrl ? (
            <>
              <span className="text-muted/40" aria-hidden>·</span>
              <a
                href={sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-muted transition-colors hover:text-brand"
              >
                {label} <ExternalLink size={12} />
              </a>
            </>
          ) : null}
        </div>
        <ClampText text={job.title || '识别中…'} className="font-serif text-[17px] font-semibold leading-snug text-ink" />
        <AuthorLink job={job} variant="chip" />
      </div>
    )
  },
  (prev, next) =>
    prev.job.title === next.job.title &&
    prev.job.author === next.job.author &&
    prev.job.mid === next.job.mid &&
    prev.job.duration === next.job.duration &&
    prev.job.url === next.job.url &&
    prev.job.provider === next.job.provider,
)
