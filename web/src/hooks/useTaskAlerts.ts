import {createContext, useContext} from 'react'
import type {Job} from '../lib/api'

export interface TaskAlertsState {
  running: Job[]
  failed: Job[]
  badge: number
}

export interface TaskAlertsActions {
  refresh: () => Promise<void>
}

export interface TaskAlertsContextValue extends TaskAlertsState, TaskAlertsActions {}

export const TaskAlertsStateContext = createContext<TaskAlertsState | null>(null)
export const TaskAlertsActionsContext = createContext<TaskAlertsActions | null>(null)

export function useTaskAlerts(): TaskAlertsContextValue {
  const state = useContext(TaskAlertsStateContext)
  const actions = useContext(TaskAlertsActionsContext)
  if (!state || !actions) {
    throw new Error('useTaskAlerts must be used inside TaskAlertsProvider')
  }
  return {...state, ...actions}
}

export function useRefreshTaskAlerts(): () => Promise<void> {
  const actions = useContext(TaskAlertsActionsContext)
  if (!actions) {
    throw new Error('useRefreshTaskAlerts must be used inside TaskAlertsProvider')
  }
  return actions.refresh
}
