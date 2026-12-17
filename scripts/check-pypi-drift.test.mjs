// Tests for scripts/check-pypi-drift.mjs. No network: the PyPI paths are
// exercised by the workflow step itself.
// Run: node --test scripts/check-pypi-drift.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readVersion, listPy, diffTrees } from './check-pypi-drift.mjs'

test('readVersion reads project.version, not another table', () => {
  const pyproject = [
    '[build-system]',
    'requires = ["hatchling"]',
    '',
    '[tool.other]',
    'version = "9.9.9"',
    '',
    '[project]',
    'name = "atrib"',
    'version = "0.3.0"',
    '',
  ].join('\n')
  assert.equal(readVersion(pyproject), '0.3.0')
})

test('readVersion refuses a file without project.version', () => {
  assert.throws(() => readVersion('[project]\nname = "atrib"\n'), /no project\.version/)
})

test('listPy hashes .py files only and skips __pycache__', () => {
  const root = mkdtempSync(join(tmpdir(), 'pypi-drift-test-'))
  try {
    mkdirSync(join(root, 'atrib', '__pycache__'), { recursive: true })
    writeFileSync(join(root, 'atrib', '__init__.py'), 'x = 1\n')
    writeFileSync(join(root, 'atrib', 'py.typed'), '')
    writeFileSync(join(root, 'atrib', '__pycache__', 'a.py'), 'stale\n')
    const files = listPy(root)
    assert.deepEqual([...files.keys()], [join('atrib', '__init__.py')])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('diffTrees names added, changed and removed files', () => {
  const published = new Map([
    ['a.py', '1'],
    ['b.py', '2'],
    ['gone.py', '3'],
  ])
  const local = new Map([
    ['a.py', '1'],
    ['b.py', '20'],
    ['new.py', '4'],
  ])
  assert.deepEqual(diffTrees(published, local), [
    'added   new.py',
    'changed b.py',
    'removed gone.py',
  ])
})

test('diffTrees is empty for the same tree', () => {
  const tree = new Map([['a.py', '1']])
  assert.deepEqual(diffTrees(tree, new Map(tree)), [])
})
