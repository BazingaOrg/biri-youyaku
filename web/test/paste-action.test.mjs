import assert from 'node:assert/strict'
import test from 'node:test'
import {resolvePasteAction} from '../src/lib/pasteAction.ts'
import {extractBvid} from '../src/lib/sourceUrl.ts'

test('extractBvid finds BV ids in urls and bare ids', () => {
  assert.equal(extractBvid('https://www.bilibili.com/video/BV1Ab4y1Q7aZ?p=1'), 'BV1Ab4y1Q7aZ')
  assert.equal(extractBvid('BV1Np4y1W4gT'), 'BV1Np4y1W4gT')
  assert.equal(extractBvid('hello'), null)
})

test('new link uses generate as the primary action', () => {
  const action = resolvePasteAction({isLink: true, existing: null})
  assert.equal(action.kind, 'new-link')
  assert.equal(action.primary, 'generate')
})

test('existing note uses read as the primary action', () => {
  const existing = {documentId: 'd1', title: '已有笔记', bvid: 'BV1Ab4y1Q7aZ'}
  const action = resolvePasteAction({isLink: true, existing})
  assert.equal(action.kind, 'existing')
  assert.equal(action.primary, 'read')
  assert.equal(action.existing.documentId, 'd1')
})

test('plain text is not a link action', () => {
  const action = resolvePasteAction({isLink: false})
  assert.equal(action.kind, 'text')
  assert.equal(action.primary, null)
})
