import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

function loadStatusToStepIndex() {
  const source = fs.readFileSync(new URL('../src/pages/workspace/steps.tsx', import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.React},
  })
  const module = {exports: {}}
  const stubRequire = () => ({})
  vm.runInNewContext(compiled.outputText, {exports: module.exports, module, require: stubRequire})
  return module.exports.statusToStepIndex
}

test('statusToStepIndex maps FAILED via error_stage instead of hardcoding 0', () => {
  const statusToStepIndex = loadStatusToStepIndex()
  assert.equal(statusToStepIndex('FAILED', 'FETCHING_META'), 0)
  assert.equal(statusToStepIndex('FAILED', 'DOWNLOADING_AUDIO'), 1)
  assert.equal(statusToStepIndex('FAILED', 'TRANSCRIBING'), 1)
  assert.equal(statusToStepIndex('FAILED', 'SUMMARIZING'), 2)
  assert.equal(statusToStepIndex('FAILED', 'EMAILING'), 3)
  assert.equal(statusToStepIndex('FAILED', undefined), 0)
  assert.equal(statusToStepIndex('SUMMARIZING'), 2)
})
