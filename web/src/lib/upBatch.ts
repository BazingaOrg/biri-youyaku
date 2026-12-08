import type {JobStatus} from './api'

export const MAX_BATCH_SIZE = 100

export function isSelectableForBatch(status: JobStatus | null): boolean {
  return status === null || status === 'FAILED' || status === 'CANCELED'
}

export function toggleRangeSelection(
  current: Set<string>,
  orderedSelectableIds: string[],
  targetId: string,
  anchorId: string | null,
  shiftKey: boolean,
): Set<string> {
  const next = new Set(current)
  if (shiftKey && anchorId && anchorId !== targetId) {
    const startIdx = orderedSelectableIds.indexOf(anchorId)
    const endIdx = orderedSelectableIds.indexOf(targetId)
    if (startIdx !== -1 && endIdx !== -1) {
      const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx]
      const shouldSelect = !current.has(targetId)
      for (let i = lo; i <= hi; i += 1) {
        if (shouldSelect) next.add(orderedSelectableIds[i])
        else next.delete(orderedSelectableIds[i])
      }
      return next
    }
  }
  if (next.has(targetId)) next.delete(targetId)
  else next.add(targetId)
  return next
}

export function sumVideoDuration(videos: Array<{duration: number}>): number {
  let total = 0
  for (const video of videos) {
    if (Number.isFinite(video.duration) && video.duration > 0) {
      total += video.duration
    }
  }
  return total
}
