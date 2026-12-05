#!/usr/bin/env node
// Enforce the code conventions that CLAUDE.md used to state as prose.
//
// Each check prints what to do when it fails, so the rule lives here and in
// the failure message rather than in text every agent session loads.
//
//   typescript-strict      Every workspace package's tsconfig.json resolves
//                          to compilerOptions.strict === true.
//   crypto-libraries       No workspace package depends on an Ed25519 or JCS
//                          implementation other than @noble/ed25519 and
//                          canonicalize.
//   agent-framework-deps   @atrib/agent never takes an agent framework as a
//                          hard dependency, and its adapters import framework
//                          packages for types only.
//   adapter-tests          Every @atrib/agent adapter has a test file.
//
// `no any` in source files is enforced by eslint.config.js, not here.
//
// Exit 0 if all checks pass, 1 if any fails.
// Usage: node scripts/check-code-conventions.mjs [--json]

/* eslint-disable no-console -- a CLI check reports on stdout */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const ALTERNATIVE_CRYPTO_LIBRARIES = [
  // Ed25519 implementations other than @noble/ed25519
  'tweetnacl',
  'tweetnacl-ts',
  'tweetnacl-util',
  'libsodium',
  'libsodium-wrappers',
  'libsodium-wrappers-sumo',
  'sodium-native',
  'sodium-universal',
  '@stablelib/ed25519',
  'ed25519',
  'ed25519-hd-key',
  'elliptic',
  // JCS (RFC 8785) implementations other than canonicalize
  'json-canonicalize',
  'rfc8785',
  '@truestamp/canonify',
  'canonical-json',
]

export const FRAMEWORK_PACKAGE_PATTERNS = [
  /^ai$/,
  /^@ai-sdk\//,
  /^langchain$/,
  /^@langchain\//,
  /^agents$/,
  /^@cloudflare\/agents/,
  /^@anthropic-ai\/claude-agent-sdk$/,
]

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]

export function isFrameworkPackage(name) {
  return FRAMEWORK_PACKAGE_PATTERNS.some((p) => p.test(name))
}

// Expand the pnpm-workspace.yaml globs to package directories. Only the
// trailing `/*` form is used in this repo.
export function listWorkspaceDirs(root) {
  const text = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const globs = []
  let inPackages = false
  for (const line of text.split('\n')) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true
      continue
    }
    if (!inPackages) continue
    const m = line.match(/^\s*-\s*['"]?([^'"\s]+)['"]?\s*$/)
    if (m) globs.push(m[1])
    else if (/^\S/.test(line)) inPackages = false
  }
  const dirs = []
  for (const glob of globs) {
    if (glob.endsWith('/*')) {
      const parent = join(root, glob.slice(0, -2))
      if (!existsSync(parent)) continue
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(parent, entry.name, 'package.json'))) {
          dirs.push(join(parent, entry.name))
        }
      }
    } else if (existsSync(join(root, glob, 'package.json'))) {
      dirs.push(join(root, glob))
    }
  }
  return dirs.sort()
}

// Resolve a tsconfig.json through its `extends` chain with the TypeScript
// compiler's own reader, so comments and inherited options count.
export function resolvedStrict(tsconfigPath) {
  const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
  if (read.error) return { error: ts.flattenDiagnosticMessageText(read.error.messageText, '\n') }
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  )
  const fatal = parsed.errors.filter((e) => e.code !== 18003) // 18003: no inputs found
  if (fatal.length > 0)
    return { error: ts.flattenDiagnosticMessageText(fatal[0].messageText, '\n') }
  return { strict: parsed.options.strict === true }
}

export function checkTypescriptStrict(root, dirs) {
  const problems = []
  let checked = 0
  for (const dir of dirs) {
    const tsconfig = join(dir, 'tsconfig.json')
    if (!existsSync(tsconfig)) continue
    checked++
    const result = resolvedStrict(tsconfig)
    const rel = relative(root, tsconfig)
    if (result.error) problems.push(`${rel}: could not read (${result.error})`)
    else if (!result.strict)
      problems.push(
        `${rel}: strict is not true; extend tsconfig.base.json or set compilerOptions.strict`,
      )
  }
  return { checked, problems }
}

export function checkCryptoLibraries(root, dirs) {
  const problems = []
  for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of Object.keys(pkg[field] ?? {})) {
        if (ALTERNATIVE_CRYPTO_LIBRARIES.includes(name)) {
          problems.push(
            `${relative(root, join(dir, 'package.json'))} ${field} has ${name}; use @noble/ed25519 for Ed25519 and canonicalize for JCS`,
          )
        }
      }
    }
  }
  return { checked: dirs.length, problems }
}

// A runtime import of a framework package from an adapter would make the
// framework a load-time requirement even when it is only a peer dependency.
// `import type` and type-only specifiers are erased and are fine.
export function runtimeFrameworkImports(source) {
  const file = ts.createSourceFile('adapter.ts', source, ts.ScriptTarget.Latest, true)
  const found = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const name = node.moduleSpecifier.text
      const clause = node.importClause
      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((e) => e.isTypeOnly)))
      if (isFrameworkPackage(name) && !typeOnly) found.push(name)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly &&
      isFrameworkPackage(node.moduleSpecifier.text)
    ) {
      found.push(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0]) &&
      isFrameworkPackage(node.arguments[0].text) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      found.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

export function checkAgentFrameworkDeps(root) {
  const agentDir = join(root, 'packages', 'agent')
  const pkg = JSON.parse(readFileSync(join(agentDir, 'package.json'), 'utf8'))
  const problems = []
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) {
      if (isFrameworkPackage(name)) {
        problems.push(
          `packages/agent/package.json ${field} has ${name}; adapters must use structural types, not a hard dependency`,
        )
      }
    }
  }
  for (const name of Object.keys(pkg.peerDependencies ?? {})) {
    if (isFrameworkPackage(name) && pkg.peerDependenciesMeta?.[name]?.optional !== true) {
      problems.push(
        `packages/agent/package.json peer dependency ${name} must be marked optional in peerDependenciesMeta`,
      )
    }
  }
  const srcDir = join(agentDir, 'src')
  const files = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (entry.name.endsWith('.ts')) files.push(p)
    }
  }
  walk(srcDir)
  for (const file of files) {
    for (const name of runtimeFrameworkImports(readFileSync(file, 'utf8'))) {
      problems.push(
        `${relative(root, file)} imports ${name} at runtime; use \`import type\` or structural types`,
      )
    }
  }
  return { checked: files.length, problems }
}

export function checkAdapterTests(root) {
  const adaptersDir = join(root, 'packages', 'agent', 'src', 'adapters')
  const problems = []
  const adapters = readdirSync(adaptersDir).filter((f) => f.endsWith('.ts'))
  for (const file of adapters) {
    const test = join(root, 'packages', 'agent', 'test', file.replace(/\.ts$/, '.test.ts'))
    if (!existsSync(test)) {
      problems.push(
        `packages/agent/src/adapters/${file} has no ${relative(root, test)}; cover passthrough, _meta injection, no caller mutation, response flow, idempotency and §5.8 degradation`,
      )
    }
  }
  return { checked: adapters.length, problems }
}

export function runChecks(root) {
  const dirs = listWorkspaceDirs(root)
  return [
    ['typescript-strict', 'workspace tsconfig files', checkTypescriptStrict(root, dirs)],
    ['crypto-libraries', 'workspace packages', checkCryptoLibraries(root, dirs)],
    ['agent-framework-deps', '@atrib/agent source files', checkAgentFrameworkDeps(root)],
    ['adapter-tests', '@atrib/agent adapters', checkAdapterTests(root)],
  ]
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const results = runChecks(root)
  const failed = results.filter(([, , r]) => r.problems.length > 0)
  if (process.argv.includes('--json')) {
    console.log(
      JSON.stringify(
        results.map(([name, , r]) => ({ check: name, ...r })),
        null,
        2,
      ),
    )
  } else {
    for (const [name, what, r] of results) {
      if (r.problems.length === 0) console.log(`  ok  ${name}: ${r.checked} ${what}`)
      else for (const p of r.problems) console.log(`  FAIL  ${name}: ${p}`)
    }
    console.log()
    console.log(
      failed.length === 0
        ? `code-conventions: ${results.length} check(s) passed`
        : `code-conventions: ${failed.length} check(s) failed`,
    )
  }
  process.exit(failed.length === 0 ? 0 : 1)
}
