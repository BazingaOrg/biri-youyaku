import assert from 'node:assert/strict'
import test from 'node:test'
import {splitStreamingMarkdownBlocks} from '../src/lib/markdownBlocks.ts'

test('splits streaming markdown into paragraph blocks without breaking fenced code blocks', () => {
  const md = [
    '> 一句话定位',
    '',
    '## 00:00 开场',
    '第一段内容',
    '',
    '```python',
    'def hello():',
    '',
    '    return 42',
    '```',
    '',
    '## 02:10 正在生成的段落',
    '还在流式输出中…',
  ].join('\n')

  const blocks = splitStreamingMarkdownBlocks(md)
  assert.deepEqual(blocks, [
    '> 一句话定位',
    '## 00:00 开场\n第一段内容',
    '```python\ndef hello():\n\n    return 42\n```',
    '## 02:10 正在生成的段落\n还在流式输出中…',
  ])
})

test('keeps an unclosed streaming code fence intact as the trailing block', () => {
  const md = '## 01:00 代码\n\n```ts\nconst a = 1\n\nconst b = 2'
  assert.deepEqual(splitStreamingMarkdownBlocks(md), [
    '## 01:00 代码',
    '```ts\nconst a = 1\n\nconst b = 2',
  ])
  assert.deepEqual(splitStreamingMarkdownBlocks(''), [])
})
