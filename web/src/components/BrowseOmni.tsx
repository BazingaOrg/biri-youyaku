import {lazy, Suspense, useEffect, useRef, useState} from 'react'
import {useLocation, useSearch} from 'wouter'
import {useOmniComposer} from '../hooks/useOmniComposer'
import {OmniBar} from './OmniBar'
import {useToast} from './ToastProvider'
import {useRefreshTaskAlerts} from '../hooks/useTaskAlerts'
import {FileUp, X} from 'lucide-react'
import {Button} from './Button'
import {docHref} from '../lib/docNav'
import {createdNoteId, creationMessage} from '../lib/jobCreation'

const ImportPanel = lazy(() => import('./ImportPanel').then((m) => ({default: m.ImportPanel})))

export function BrowseOmni() {
  const [pathname, navigate] = useLocation()
  const searching = pathname === '/search'
  if (pathname !== '/' && !searching) return null
  return <BrowseOmniContent pathname={pathname} searching={searching} navigate={navigate} />
}

function BrowseOmniContent({
  pathname,
  searching,
  navigate,
}: {
  pathname: string
  searching: boolean
  navigate: (to: string) => void
}) {
  const toast = useToast()
  const refreshTaskAlerts = useRefreshTaskAlerts()
  const params = new URLSearchParams(useSearch())
  const omni = useOmniComposer(searching ? params.get('q') ?? '' : params.get('paste') ?? '')
  const [importOpen, setImportOpen] = useState(false)
  const [importBusy, setImportBusy] = useState(false)
  const importTriggerRef = useRef<HTMLButtonElement>(null)

  const closeImport = () => {
    if (importBusy) return
    setImportOpen(false)
    importTriggerRef.current?.focus()
  }

  useEffect(() => {
    if (!importOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || importBusy) return
      event.preventDefault()
      setImportOpen(false)
      importTriggerRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [importBusy, importOpen])

  return (
    <div className="mx-auto w-full max-w-5xl">
      <OmniBar
        value={omni.value}
        onChange={omni.setValue}
        onClear={searching ? () => document.getElementById('omni')?.focus() : undefined}
        onSubmit={() => void omni.submit()}
        action={omni.action}
        busy={omni.busy}
        sourceState={omni.sourceState}
        activeJobId={omni.activeJobId}
        hint={!searching}
        onGenerate={() => void omni.generate(true)}
        onRead={(id) => navigate(`/doc/${id}`)}
        trailing={pathname === '/' ? (
          <Button
            ref={importTriggerRef}
            variant="ghost"
            size="sm"
            className="!min-h-10 shrink-0 px-2.5 text-muted hover:text-ink md:px-3"
            aria-label="导入文件：音视频或字幕"
            title="导入音视频或字幕"
            aria-expanded={importOpen}
            aria-controls="file-import-panel"
            disabled={importBusy}
            onClick={() => importOpen ? closeImport() : setImportOpen(true)}
          >
            <FileUp size={16} />
            <span className="hidden md:inline">导入文件</span>
          </Button>
        ) : undefined}
      />
      {pathname === '/' && importOpen ? (
        <div id="file-import-panel" className="relative mt-3 animate-fade-in-up">
          <Suspense fallback={<div className="h-36 animate-pulse rounded-2xl border border-line/70 bg-panel/70" />}>
            <ImportPanel onBusyChange={setImportBusy} onAccepted={(response) => {
              const jobId = response.job_id
              const readId = createdNoteId(response)
              setImportBusy(false)
              setImportOpen(false)
              toast.success(creationMessage(response), undefined, {dedupeKey: jobId})
              if (readId) {
                navigate(docHref(readId, {from: 'task'}))
                return
              }
              void refreshTaskAlerts()
              navigate(`/jobs/${jobId}`)
            }} />
          </Suspense>
          <button type="button" aria-label="收起导入文件" disabled={importBusy} onClick={closeImport} className="absolute right-2 top-2 grid h-10 w-10 place-items-center rounded-[10px] text-muted hover:bg-lift hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"><X size={16} /></button>
        </div>
      ) : null}
    </div>
  )
}
