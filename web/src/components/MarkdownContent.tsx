import {memo, useMemo} from 'react'
import ReactMarkdown from 'react-markdown'
import type {Element, Root} from 'hast'
import type {PluggableList} from 'unified'
import {rehypeSearchHighlight} from '../lib/rehypeSearchHighlight'

function textContent(node: Element): string {
  let out = ''
  for (const child of node.children) {
    if (child.type === 'text') out += child.value
    else if (child.type === 'element') out += textContent(child)
  }
  return out
}

function rehypeHeadingIds() {
  return (tree: Root) => {
    let index = 0
    const visit = (parent: Root | Element) => {
      for (const child of parent.children) {
        if (child.type !== 'element') continue
        if (child.tagName === 'h2' || child.tagName === 'h3') {
          const text = textContent(child).trim()
          if (text && text !== '笔记') {
            const props = child.properties ?? {}
            const existingClasses = Array.isArray(props.className) ? props.className : []
            child.properties = {
              ...props,
              id: `h-${index}`,
              className: [...existingClasses, 'scroll-mt-48'],
            }
            index += 1
          }
        }
        visit(child)
      }
    }
    visit(tree)
  }
}

export interface MarkdownContentProps {
  markdown: string
  query?: string
  injectHeadingIds?: boolean
}

export const MarkdownContent = memo(function MarkdownContent({
  markdown,
  query = '',
  injectHeadingIds = false,
}: MarkdownContentProps) {
  const rehypePlugins = useMemo<PluggableList>(() => {
    const plugins: PluggableList = []
    if (injectHeadingIds) plugins.push(rehypeHeadingIds)
    if (query) plugins.push([rehypeSearchHighlight, {query}])
    return plugins
  }, [injectHeadingIds, query])

  return <ReactMarkdown rehypePlugins={rehypePlugins}>{markdown}</ReactMarkdown>
})
