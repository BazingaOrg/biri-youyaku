import {useEffect, useMemo, useState} from 'react'
import type {ReactNode} from 'react'
import {listJobs} from '../lib/api'
import {isRunning} from '../lib/jobStatus'
import {
  areTaskAlertListsEqual,
  createTaskAlertsRefresher,
  taskAlertRefreshDelay,
} from '../lib/taskAlerts'
import {
  TaskAlertsActionsContext,
  TaskAlertsStateContext,
  type TaskAlertsState,
} from '../hooks/useTaskAlerts'

export function TaskAlertsProvider({children}: {children: ReactNode}) {
  const [running, setRunning] = useState<TaskAlertsState['running']>([])
  const [failed, setFailed] = useState<TaskAlertsState['failed']>([])
  const [refresher] = useState(() => createTaskAlertsRefresher({
    loadJobs: listJobs,
    isRunning,
    onUpdate: (update) => {
      setRunning((prev) => (areTaskAlertListsEqual(prev, update.running) ? prev : update.running))
      setFailed((prev) => (areTaskAlertListsEqual(prev, update.failed) ? prev : update.failed))
    },
  }))
  const {refresh} = refresher
  const hasRunning = running.length > 0

  useEffect(() => {
    void refresh()
    return () => refresher.abort()
  }, [refresh, refresher])

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, taskAlertRefreshDelay(hasRunning))
    const onActivity = () => {
      if (document.visibilityState !== 'visible' || !refresher.shouldRefreshOnActivity()) return
      void refresh()
    }
    document.addEventListener('visibilitychange', onActivity)
    window.addEventListener('focus', onActivity)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onActivity)
      window.removeEventListener('focus', onActivity)
    }
  }, [hasRunning, refresh, refresher])

  const stateValue = useMemo<TaskAlertsState>(
    () => ({running, failed, badge: running.length + failed.length}),
    [failed, running],
  )
  const actionsValue = useMemo(
    () => ({refresh: refresher.invalidate}),
    [refresher],
  )
  return (
    <TaskAlertsActionsContext.Provider value={actionsValue}>
      <TaskAlertsStateContext.Provider value={stateValue}>
        {children}
      </TaskAlertsStateContext.Provider>
    </TaskAlertsActionsContext.Provider>
  )
}
