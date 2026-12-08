import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'

import {
  isSelectableForBatch,
  MAX_BATCH_SIZE,
  sumVideoDuration,
  toggleRangeSelection,
} from '../src/lib/upBatch.ts'

test('isSelectableForBatch skips completed and running jobs while allowing unsummarized and failed', () => {
  assert.equal(isSelectableForBatch(null), true)
  assert.equal(isSelectableForBatch('FAILED'), true)
  assert.equal(isSelectableForBatch('CANCELED'), true)
  assert.equal(isSelectableForBatch('COMPLETED'), false)
  assert.equal(isSelectableForBatch('PENDING'), false)
  assert.equal(isSelectableForBatch('DOWNLOADING_AUDIO'), false)
  assert.equal(isSelectableForBatch('SUMMARIZING'), false)
})

test('toggleRangeSelection supports normal toggle and shift-click range selection both directions', () => {
  const ordered = ['BV1', 'BV2', 'BV3', 'BV4', 'BV5']
  let selected = toggleRangeSelection(new Set(), ordered, 'BV2', null, false)
  assert.deepEqual([...selected], ['BV2'])

  selected = toggleRangeSelection(selected, ordered, 'BV4', 'BV2', true)
  assert.deepEqual([...selected].sort(), ['BV2', 'BV3', 'BV4'])

  // Reverse shift-click deselects range when target is already selected
  selected = toggleRangeSelection(selected, ordered, 'BV2', 'BV4', true)
  assert.deepEqual([...selected], [])
})

test('sumVideoDuration sums positive finite durations', () => {
  assert.equal(sumVideoDuration([{duration: 60}, {duration: 90}, {duration: 0}, {duration: Number.NaN}]), 150)
  assert.equal(MAX_BATCH_SIZE, 100)
})

test('UpList and TasksPage integrate batch controls and partial pagination retry', async () => {
  const [upListSource, tasksSource] = await Promise.all([
    readFile(new URL('../src/pages/up/UpList.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/pages/TasksPage.tsx', import.meta.url), 'utf8'),
  ])

  assert.match(upListSource, /批量选择/)
  assert.match(upListSource, /一键总结/)
  assert.match(upListSource, /createJobBatch/)
  assert.match(upListSource, /BatchStatusBanner/)
  assert.match(upListSource, /重试加载下一页/)
  assert.match(tasksSource, /BatchStatusBanner/)
})
