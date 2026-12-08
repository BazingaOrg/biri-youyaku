import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'

test('task page deletes job records without bulk history cleanup', async () => {
  const pageSource = await readFile(new URL('../src/pages/TasksPage.tsx', import.meta.url), 'utf8')

  assert.match(pageSource, /管理任务记录/)
  const deletionSource = await readFile(new URL('../src/hooks/useTaskDeletion.ts', import.meta.url), 'utf8')
  assert.match(deletionSource, /await deleteJob\(job\.id\)/)
  assert.match(pageSource, /deleteJob\(job\.id\)/)
  assert.match(pageSource, /type="checkbox"/)
  assert.match(pageSource, /删除所选/)
  assert.match(pageSource, /一并删除对应笔记/)
  assert.match(pageSource, /aria-label="删除"/)
  assert.doesNotMatch(pageSource, /清理历史/)
  assert.doesNotMatch(pageSource, /previewBulkDelete/)
  assert.doesNotMatch(pageSource, /更多操作/)
})

test('selected delete uses one non-conflicting danger color variant', async () => {
  const [buttonSource, pageSource, dialogSource] = await Promise.all([
    readFile(new URL('../src/components/Button.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/pages/TasksPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/ConfirmDialog.tsx', import.meta.url), 'utf8'),
  ])

  assert.match(buttonSource, /danger:\s*\n\s*'bg-dangerSolid text-onDanger/)
  assert.match(pageSource, /<Button\s+size="sm"\s+variant="danger"/)
  assert.match(dialogSource, /variant=\{danger \? 'danger' : 'primary'\}/)
})
