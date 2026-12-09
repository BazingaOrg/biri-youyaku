import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

function loadModule() {
  const source = fs.readFileSync(new URL('../src/lib/sourceUrl.ts', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020}})
  const module = {exports: {}}
  vm.runInNewContext(compiled.outputText, {exports: module.exports, module, URL})
  return module.exports
}

test('recognizes Bilibili sharing text and canonical YouTube variants', () => {
  const {recognizeSourceUrl} = loadModule()
  assert.equal(recognizeSourceUrl('看看这个 https://www.bilibili.com/video/BV1xx411c7mD/?share_source=copy_web')['provider'], 'bilibili')
  assert.equal(recognizeSourceUrl('https://youtu.be/dQw4w9WgXcQ?t=2').canonicalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
  assert.equal(recognizeSourceUrl('https://example.com/watch?v=dQw4w9WgXcQ'), null)
})

test('source resolution reruns only when the canonical URL changes', () => {
  const composer = fs.readFileSync(new URL('../src/hooks/useOmniComposer.ts', import.meta.url), 'utf8')
  assert.match(composer, /resolveSource\(canonicalUrl, \{signal: controller\.signal\}\)/)
  assert.match(composer, /\}, \[canonicalUrl\]\)/)
  assert.doesNotMatch(composer, /\[isLink, source\?\.canonicalUrl, value\]/)
})

test('creates timestamp playback URLs only for supported remote sources', () => {
  const {playbackUrl} = loadModule()
  assert.equal(playbackUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ', 'youtube', 61), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=61')
  assert.equal(playbackUrl('upload://abc', 'upload', 61), null)
  assert.equal(playbackUrl('file:///tmp/recording.wav', null, 61), null)
})

test('recognizes the mobile Bilibili host and rejects a mismatched source', () => {
  const {recognizeSourceUrl, playbackUrl} = loadModule()
  assert.equal(recognizeSourceUrl('https://m.bilibili.com/video/BV1xx411c7mD?p=2').provider, 'bilibili')
  assert.equal(playbackUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'bilibili', 3), null)
})

test('keeps an ordinary source page without pretending it supports timestamps', () => {
  const {playbackUrl, sourceHref} = loadModule()
  assert.equal(sourceHref('https://course.example/path?lesson=3'), 'https://course.example/path?lesson=3')
  assert.equal(playbackUrl('https://course.example/path?lesson=3', null, 61), null)
  assert.equal(sourceHref('https://user:secret@example.com/path'), null)
})

test('strips Bilibili tracking params while keeping p/t and supports bare BV ids and multi-URL text', () => {
  const {recognizeSourceUrl, extractBvid} = loadModule()
  const cleaned = recognizeSourceUrl(
    'https://www.bilibili.com/video/BV1xx411c7mD/?p=2&share_source=copy_web&vd_source=abc&spm_id_from=333.999#reply',
  )
  assert.equal(cleaned?.provider, 'bilibili')
  assert.equal(cleaned?.canonicalUrl, 'https://www.bilibili.com/video/BV1xx411c7mD/?p=2')
  const multi = recognizeSourceUrl('先看 https://example.com/a 再看 https://b23.tv/xyz123?spm_id_from=123。')
  assert.equal(multi?.provider, 'bilibili')
  assert.equal(multi?.canonicalUrl, 'https://b23.tv/xyz123')
  const bare = recognizeSourceUrl('  BV1Np4y1W4gT  ')
  assert.equal(bare?.provider, 'bilibili')
  assert.equal(bare?.canonicalUrl, 'https://www.bilibili.com/video/BV1Np4y1W4gT')
  assert.equal(extractBvid('看 BV1Np4y1W4gT 吧'), 'BV1Np4y1W4gT')
})

test('createPlaybackUrlBuilder reuses parsed canonical base and replaces existing t param', () => {
  const {createPlaybackUrlBuilder} = loadModule()
  const bili = createPlaybackUrlBuilder('https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=99')
  assert.equal(bili?.(42.9), 'https://www.bilibili.com/video/BV1xx411c7mD?p=2&t=42')
  const biliPlain = createPlaybackUrlBuilder('https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(biliPlain?.(7), 'https://www.bilibili.com/video/BV1xx411c7mD?t=7')
  const yt = createPlaybackUrlBuilder('https://youtu.be/dQw4w9WgXcQ')
  assert.equal(yt?.(65), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=65')
  assert.equal(createPlaybackUrlBuilder('upload://local'), null)
})
