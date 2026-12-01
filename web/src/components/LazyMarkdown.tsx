import {lazy, Suspense} from 'react'
import {PROSE} from '../lib/prose'

const MarkdownContent = lazy(() =>
  import('./MarkdownContent').then((module) => ({default: module.MarkdownContent})),
)

export interface LazyMarkdownProps {
  markdown: string
  query?: string
  injectHeadingIds?: boolean
}

export function LazyMarkdown({markdown, query = '', injectHeadingIds = false}: LazyMarkdownProps) {
  return (
    <div className={PROSE}>
      <Suspense fallback={<p className="whitespace-pre-wrap">{markdown}</p>}>
        <MarkdownContent markdown={markdown} query={query} injectHeadingIds={injectHeadingIds} />
      </Suspense>
    </div>
  )
}
