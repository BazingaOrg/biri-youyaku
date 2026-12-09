import type {ReactNode} from 'react'
import {Link, useLocation} from 'wouter'
import {BookOpen, ListTodo} from 'lucide-react'
import {BrandMark} from './BrandMark'
import {ScrollToTop} from './ScrollToTop'
import {ThemeToggle} from './ThemeToggle'
import {useTaskAlerts} from '../hooks/useTaskAlerts'

interface AppShellProps {
  children: ReactNode
}

export function AppShell({children}: AppShellProps) {
  const [location] = useLocation()
  const {badge} = useTaskAlerts()
  const notesOn =
    location === '/' ||
    location.startsWith('/search') ||
    location.startsWith('/doc') ||
    location.startsWith('/up/')
  const tasksOn = location.startsWith('/tasks') || location.startsWith('/jobs')

  return (
    <div className="min-h-screen text-ink">
      <header className="sticky top-0 z-20 border-b border-line/60 bg-canvas/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-2 px-4 sm:px-6">
          <Link
            href="/"
            aria-label="笔哩 首页"
            className="inline-flex min-w-0 items-center gap-2.5 rounded-xl py-1 pr-1.5 font-serif text-[19px] font-bold tracking-[0.04em] transition-opacity duration-150 hover:opacity-85 active:scale-[0.98]"
          >
            <BrandMark />
            <span className="truncate">笔哩</span>
          </Link>
          <span className="flex-1" />
          <nav aria-label="主导航" className="flex items-center gap-1">
            <Link
              href="/"
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-sm transition-[background-color,color,transform,box-shadow] duration-150 active:scale-[0.97] ${
                notesOn
                  ? 'bg-panel/90 font-medium text-ink shadow-sm ring-1 ring-line/80'
                  : 'text-muted hover:bg-lift/80 hover:text-ink'
              }`}
            >
              <BookOpen size={17} className={notesOn ? 'text-brand' : undefined} />
              <span className="hidden sm:inline">笔记</span>
            </Link>
            <Link
              href="/tasks"
              className={`relative inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-sm transition-[background-color,color,transform,box-shadow] duration-150 active:scale-[0.97] ${
                tasksOn
                  ? 'bg-panel/90 font-medium text-ink shadow-sm ring-1 ring-line/80'
                  : 'text-muted hover:bg-lift/80 hover:text-ink'
              }`}
            >
              <ListTodo size={17} className={tasksOn ? 'text-brand' : undefined} />
              <span className="hidden sm:inline">任务</span>
              {badge > 0 ? (
                <span className="min-w-[18px] rounded-full bg-brandSolid px-1.5 text-center text-[11px] font-medium leading-[18px] text-onBrand tabular-nums">
                  {badge > 99 ? '99+' : badge}
                </span>
              ) : null}
            </Link>
          </nav>
          <div className="ml-0.5 pl-1 border-l border-line/60">
            <ThemeToggle />
          </div>
        </div>
      </header>
      <main className="mx-auto min-w-0 w-full max-w-5xl px-4 pb-20 pt-3 sm:px-6 sm:pt-5">{children}</main>
      <div className="fixed bottom-[max(1.25rem,env(safe-area-inset-bottom))] right-5 z-40 sm:right-6">
        <ScrollToTop />
      </div>
    </div>
  )
}
