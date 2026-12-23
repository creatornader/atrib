// Negative and positive cases for scripts/check-code-conventions.mjs.
// Run: node --test scripts/check-code-conventions.test.mjs

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  checkAdapterTests,
  checkAgentFrameworkDeps,
  checkCryptoLibraries,
  checkTestIsolation,
  checkTypescriptStrict,
  listWorkspaceDirs,
  runtimeFrameworkImports,
} from './check-code-conventions.mjs'

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'code-conventions-'))
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body))
  }
  return root
}

const workspace = "packages:\n  - 'packages/*'\n"

test('typescript-strict passes through extends and fails when strict is off', () => {
  const root = fixture({
    'pnpm-workspace.yaml': workspace,
    'tsconfig.base.json': { compilerOptions: { strict: true } },
    'packages/a/package.json': { name: 'a' },
    'packages/a/tsconfig.json':
      '// comments are allowed\n{ "extends": "../../tsconfig.base.json" }',
    'packages/b/package.json': { name: 'b' },
    'packages/b/tsconfig.json': {
      extends: '../../tsconfig.base.json',
      compilerOptions: { strict: false },
    },
    'packages/c/package.json': { name: 'c' },
    'packages/c/tsconfig.json': { compilerOptions: {} },
    'packages/d/package.json': { name: 'd' },
    'packages/d/tsconfig.json': {
      extends: '../../tsconfig.base.json',
      compilerOptions: { strictNullChecks: false },
    },
    'packages/e/package.json': { name: 'e' },
  })
  try {
    const { checked, skipped, problems } = checkTypescriptStrict(root, listWorkspaceDirs(root))
    assert.equal(checked, 4)
    assert.deepEqual(skipped, ['packages/e'])
    assert.equal(problems.length, 3)
    assert.match(problems[0], /packages\/b\/tsconfig\.json: strict is not true/)
    assert.match(problems[1], /packages\/c\/tsconfig\.json/)
    assert.match(problems[2], /packages\/d\/tsconfig\.json: strictNullChecks turned off/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('crypto-libraries flags an alternative Ed25519 or JCS dependency in any field', () => {
  const root = fixture({
    'pnpm-workspace.yaml': workspace,
    'packages/a/package.json': {
      name: 'a',
      dependencies: { '@noble/ed25519': '1', canonicalize: '1' },
    },
    'packages/b/package.json': { name: 'b', devDependencies: { tweetnacl: '1' } },
    'packages/c/package.json': { name: 'c', peerDependencies: { 'json-canonicalize': '1' } },
  })
  try {
    const { problems } = checkCryptoLibraries(root, listWorkspaceDirs(root))
    assert.equal(problems.length, 2)
    assert.match(problems[0], /tweetnacl/)
    assert.match(problems[1], /json-canonicalize/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runtimeFrameworkImports allows type-only imports and flags runtime ones', () => {
  assert.deepEqual(runtimeFrameworkImports("import type { Agent } from 'agents'"), [])
  assert.deepEqual(
    runtimeFrameworkImports("import { type Tool, type Client } from '@ai-sdk/mcp'"),
    [],
  )
  assert.deepEqual(runtimeFrameworkImports("// import { streamText } from 'ai'"), [])
  assert.deepEqual(runtimeFrameworkImports("import { streamText } from 'ai'"), ['ai'])
  assert.deepEqual(runtimeFrameworkImports("import { type A, B } from '@langchain/core'"), [
    '@langchain/core',
  ])
  assert.deepEqual(runtimeFrameworkImports("import 'langchain'"), ['langchain'])
  assert.deepEqual(runtimeFrameworkImports("const m = await import('agents')"), ['agents'])
  assert.deepEqual(runtimeFrameworkImports("export { x } from 'ai'"), ['ai'])
  assert.deepEqual(runtimeFrameworkImports("export { type X } from 'ai'"), [])
  assert.deepEqual(runtimeFrameworkImports("import {} from 'ai'"), [])
  assert.deepEqual(runtimeFrameworkImports("import { McpAgent } from 'agents/mcp'"), ['agents/mcp'])
  assert.deepEqual(runtimeFrameworkImports("import { x } from 'ai/rsc'"), ['ai/rsc'])
  assert.deepEqual(runtimeFrameworkImports("import x = require('ai')"), ['ai'])
  assert.deepEqual(runtimeFrameworkImports('const m = await import(`agents`)'), ['agents'])
  assert.deepEqual(runtimeFrameworkImports("createRequire(import.meta.url)('langchain')"), [
    'langchain',
  ])
  assert.deepEqual(runtimeFrameworkImports("import { x } from 'aim'"), [])
  assert.deepEqual(runtimeFrameworkImports("import { x } from '@modelcontextprotocol/sdk'"), [])
})

test('agent-framework-deps flags hard and non-optional peer framework dependencies', () => {
  const root = fixture({
    'packages/agent/package.json': {
      name: '@atrib/agent',
      dependencies: { ai: '1', '@noble/ed25519': '1' },
      peerDependencies: { agents: '1', '@langchain/core': '1' },
      peerDependenciesMeta: { '@langchain/core': { optional: true } },
    },
    'packages/agent/src/index.ts': 'export const x = 1\n',
    'packages/agent/src/adapters/vercel.ts':
      "import { streamText } from 'ai'\nimport type { Agent } from 'agents'\n",
  })
  try {
    const { problems } = checkAgentFrameworkDeps(root)
    assert.equal(problems.length, 3)
    assert.match(problems[0], /dependencies has ai/)
    assert.match(problems[1], /peer dependency agents must be marked optional/)
    assert.match(problems[2], /vercel\.ts imports ai at runtime/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('adapter-tests flags an adapter without a test file', () => {
  const root = fixture({
    'packages/agent/src/adapters/one.ts': 'export {}\n',
    'packages/agent/src/adapters/two.ts': 'export {}\n',
    'packages/agent/src/adapters/types.d.ts': 'export {}\n',
    'packages/agent/test/one.test.ts': '',
  })
  try {
    const { checked, problems } = checkAdapterTests(root)
    assert.equal(checked, 2)
    assert.equal(problems.length, 1)
    assert.match(problems[0], /two\.ts has no packages\/agent\/test\/two\.test\.ts/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('listWorkspaceDirs skips comments and throws on forms it cannot expand', () => {
  const ok = fixture({
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n# a comment\n  - 'tools/x' # inline\n",
    'packages/a/package.json': { name: 'a' },
    'tools/x/package.json': { name: 'x' },
  })
  const flow = fixture({ 'pnpm-workspace.yaml': "packages: ['packages/*']\n" })
  const deep = fixture({ 'pnpm-workspace.yaml': "packages:\n  - 'packages/**'\n" })
  const negated = fixture({
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - '!packages/b'\n",
  })
  try {
    assert.deepEqual(
      listWorkspaceDirs(ok).map((d) => d.slice(ok.length + 1)),
      ['packages/a', 'tools/x'],
    )
    assert.throws(() => listWorkspaceDirs(flow), /no workspace packages/)
    assert.throws(() => listWorkspaceDirs(deep), /packages\/\*\*/)
    assert.throws(() => listWorkspaceDirs(negated), /!packages\/b/)
  } finally {
    for (const r of [ok, flow, deep, negated]) rmSync(r, { recursive: true, force: true })
  }
})

test('test-isolation fails for a package whose tests do not load the shared guard', () => {
  const root = fixture({
    'pnpm-workspace.yaml': workspace,
    'packages/a/package.json': { name: 'a' },
    'packages/a/test/a.test.ts': '',
    'packages/a/vitest.config.ts': "export { default } from '../../vitest.shared.js'",
    'packages/b/package.json': { name: 'b' },
    'packages/b/test/deep/b.test.ts': '',
    'packages/c/package.json': { name: 'c' },
    'packages/c/test/c.test.ts': '',
    'packages/c/vitest.config.ts': 'export default {}',
    'packages/d/package.json': { name: 'd' },
  })
  try {
    const { checked, problems } = checkTestIsolation(root, listWorkspaceDirs(root))
    assert.equal(checked, 3)
    assert.equal(problems.length, 2)
    assert.match(problems[0], /packages\/b has tests/)
    assert.match(problems[1], /packages\/c has tests/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
