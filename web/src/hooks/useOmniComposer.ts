import {useCallback, useEffect, useMemo, useState} from 'react'
import {useLocation} from 'wouter'
import {
  createJob,
  resolveSource,
  type JobOptionOverrides,
} from '../lib/api'
import {resolvePasteAction, type PasteMatch} from '../lib/pasteAction'
import {recognizeSourceUrl} from '../lib/sourceUrl'
import {useRuntimeConfig} from './useRuntimeConfig'
import {useRefreshTaskAlerts} from './useTaskAlerts'
import {useToast} from '../components/ToastProvider'
import {hrefWithQuery} from '../lib/urlState'
import {docHref} from '../lib/docNav'
import {createdNoteId, creationMessage} from '../lib/jobCreation'

export function useOmniComposer(initialValue = '') {
  const [, navigate] = useLocation()
  const toast = useToast()
  const runtime = useRuntimeConfig()
  const refreshTaskAlerts = useRefreshTaskAlerts()
  const [value, setValue] = useState(initialValue)
  const [busy, setBusy] = useState(false)
  const [existing, setExisting] = useState<PasteMatch | null>(null)
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  const [sourceState, setSourceState] = useState<'idle' | 'resolving' | 'error'>('idle')

  useEffect(() => {
    setValue(initialValue)
  }, [initialValue])

  const canonicalUrl = recognizeSourceUrl(value)?.canonicalUrl ?? null
  const isLink = canonicalUrl != null

  useEffect(() => {
    if (!canonicalUrl) {
      setExisting(null)
      setActiveJobId(null)
      setSourceState('idle')
      return
    }
    let cancelled = false
    const controller = new AbortController()
    setExisting(null)
    setActiveJobId(null)
    setSourceState('resolving')
    const timer = window.setTimeout(() => void (async () => {
      try {
        const resolved = await resolveSource(canonicalUrl, {signal: controller.signal})
        if (cancelled) return
        const liveHit = resolved.existing
          ? {documentId: resolved.existing.document_id, title: resolved.existing.title, savedAt: resolved.existing.saved_at}
          : null
        setExisting(liveHit)
        setActiveJobId(resolved.active_job_id)
        setSourceState('idle')
      } catch {
        if (!cancelled) {
          setExisting(null)
          setActiveJobId(null)
          setSourceState('error')
        }
      }
    })(), 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [canonicalUrl])

  const action = useMemo(
    () => resolvePasteAction({isLink, existing}),
    [existing, isLink],
  )

  const newSummaryOptions = useCallback((): Partial<JobOptionOverrides> => {
    const options: Partial<JobOptionOverrides> = {task_type: 'summary'}
    if (runtime?.email_configured) options.email_enabled = true
    return options
  }, [runtime?.email_configured])

  const generate = useCallback(async (force = false) => {
    const url = recognizeSourceUrl(value)?.canonicalUrl
    if (!url) {
      toast.error('目前支持 B 站和 YouTube 视频链接')
      return
    }
    if (activeJobId && !force) {
      navigate(`/jobs/${activeJobId}`)
      return
    }
    setBusy(true)
    try {
      const response = await createJob(url, newSummaryOptions(), {dedupe: force ? false : undefined})
      toast.success(creationMessage(response), undefined, {
        dedupeKey: response.job_id,
      })
      const readId = createdNoteId(response)
      if (readId) {
        navigate(docHref(readId))
        return
      }
      void refreshTaskAlerts()
      navigate(`/jobs/${response.job_id}`)
    } catch (err) {
      toast.error('没能开始', err instanceof Error ? err.message : '换个链接试试')
    } finally {
      setBusy(false)
    }
  }, [activeJobId, navigate, newSummaryOptions, refreshTaskAlerts, toast, value])

  const submit = useCallback(async () => {
    const trimmed = value.trim()
    if (!trimmed) return
    if (isLink && sourceState === 'resolving') return
    if (action.kind === 'existing' && action.existing) {
      navigate(`/doc/${action.existing.documentId}`)
      return
    }
    if (action.kind === 'new-link') {
      await generate()
      return
    }
    if (/^https?:\/\//i.test(trimmed)) {
      toast.error('这个链接暂不支持，可使用 B 站、YouTube 或导入文件')
      return
    }
    navigate(hrefWithQuery('/search', {q: trimmed, scope: 'all'}))
  }, [action, generate, isLink, navigate, sourceState, toast, value])

  return {value, setValue, action, busy, submit, generate, isLink, activeJobId, sourceState}
}
