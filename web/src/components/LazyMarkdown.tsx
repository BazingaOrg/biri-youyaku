import {lazy, Suspense} from 'react'
import {PROSE} from '../lib/prose'

export function preloadMarkdown() {
  return import('./MarkdownContent')
}

const MarkdownContent = lazy(() =>
  preloadMarkdown().then((module) => ({default: module.MarkdownContent})),
)

export interface LazyMarkdownProps {
  markdown: string
  query?: string
  injectHeadingIds?: boolean
  streaming?: boolean
}

export function LazyMarkdown({
  markdown,
  query = '',
  injectHeadingIds = false,
  streaming = false,
}: LazyMarkdownProps) {
  return (
    <div className={PROSE}>
      <Suspense fallback={<p className="whitespace-pre-wrap">{markdown}</p>}>
        <MarkdownContent
          markdown={markdown}
          query={query}
          injectHeadingIds={injectHeadingIds}
          streaming={streaming}
        />
      </Suspense>
    </div>
  )
}
