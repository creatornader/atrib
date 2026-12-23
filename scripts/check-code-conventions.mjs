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
//   test-isolation         Every workspace package with Vitest tests loads the
//                          guard that keeps them away from production.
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

// Agent frameworks @atrib/agent adapts to. Patterns match a package name, so
// a subpath import such as `agents/mcp` counts as `agents`. When a new
// framework adapter lands, add its npm package names here.
export const FRAMEWORK_PACKAGE_PATTERNS = [
  /^ai$/,
  /^@ai-sdk\//,
  /^langchain$/,
  /^@langchain\//,
  /^agents$/,
  /^@cloudflare\/agents$/,
  /^@anthropic-ai\/claude-agent-sdk$/,
]

// The `--strict` family, as the compiler defines it. `strict: true` turns
// these on, and a tsconfig can still turn one off again.
const STRICT_FAMILY = ts.optionDeclarations.filter((o) => o.strictFlag).map((o) => o.name)

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
]

// `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`.
export function packageName(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

export function isFrameworkPackage(specifier) {
  const name = packageName(specifier)
  return FRAMEWORK_PACKAGE_PATTERNS.some((p) => p.test(name))
}

// Expand the pnpm-workspace.yaml globs to package directories. This repo
// uses a block list of `dir/*` and exact-directory entries; any other form
// throws, so a format change cannot make every check pass with nothing to
// check. check-doc-sync.mjs has its own copy of the block-list reader.
export function listWorkspaceDirs(root) {
  const text = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
  const globs = []
  let inPackages = false
  for (const line of text.split('\n')) {
    if (/^\s*(#.*)?$/.test(line)) continue
    if (/^packages:\s*$/.test(line)) {
      inPackages = true
      continue
    }
    if (!inPackages) continue
    const m = line.match(/^\s*-\s*['"]?([^'"\s]+)['"]?\s*(#.*)?$/)
    if (m) globs.push(m[1])
    else if (/^\S/.test(line)) inPackages = false
  }
  const dirs = []
  for (const glob of globs) {
    const base = glob.endsWith('/*') ? glob.slice(0, -2) : glob
    if (base.includes('*') || glob.startsWith('!')) {
      throw new Error(
        `pnpm-workspace.yaml entry ${glob} is not a dir/* or exact-directory entry; extend listWorkspaceDirs`,
      )
    }
    if (glob.endsWith('/*')) {
      const parent = join(root, base)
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
  if (dirs.length === 0) throw new Error('no workspace packages found in pnpm-workspace.yaml')
  return dirs.sort()
}

// Resolve a tsconfig.json through its `extends` chain with the TypeScript
// compiler's own reader, so comments and inherited options count.
export function resolvedStrict(tsconfigPath) {
  tsconfigPath = resolve(tsconfigPath)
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
  const off = STRICT_FAMILY.filter((flag) => parsed.options[flag] === false)
  return { strict: parsed.options.strict === true && off.length === 0, off }
}

export function checkTypescriptStrict(root, dirs) {
  const problems = []
  const skipped = []
  let checked = 0
  for (const dir of dirs) {
    const tsconfig = join(dir, 'tsconfig.json')
    if (!existsSync(tsconfig)) {
      skipped.push(relative(root, dir))
      continue
    }
    checked++
    const result = resolvedStrict(tsconfig)
    const rel = relative(root, tsconfig)
    if (result.error) problems.push(`${rel}: could not read (${result.error})`)
    else if (!result.strict) {
      const why =
        result.off.length > 0 ? `${result.off.join(', ')} turned off` : 'strict is not true'
      problems.push(`${rel}: ${why}; extend tsconfig.base.json or set compilerOptions.strict`)
    }
  }
  return { checked, skipped, problems }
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
  // A string or no-substitution template literal names the module.
  const literal = (node) =>
    node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      ? node.text
      : undefined
  // With isolatedModules and no verbatimModuleSyntax, tsc drops a named
  // import or re-export whose specifiers are all `type`, or which has none.
  const allTypeOnly = (elements) => elements.every((e) => e.isTypeOnly)
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const name = literal(node.moduleSpecifier)
      const clause = node.importClause
      const elided =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            allTypeOnly(clause.namedBindings.elements)))
      if (name && isFrameworkPackage(name) && !elided) found.push(name)
    } else if (ts.isExportDeclaration(node)) {
      const name = literal(node.moduleSpecifier)
      const elided =
        node.isTypeOnly ||
        (node.exportClause !== undefined &&
          ts.isNamedExports(node.exportClause) &&
          allTypeOnly(node.exportClause.elements))
      if (name && isFrameworkPackage(name) && !elided) found.push(name)
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const name = literal(node.moduleReference.expression)
      if (name && isFrameworkPackage(name) && !node.isTypeOnly) found.push(name)
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const name = literal(node.arguments[0])
      const callee = node.expression
      const loads =
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === 'require') ||
        // createRequire(import.meta.url)('pkg')
        (ts.isCallExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === 'createRequire')
      if (name && loads && isFrameworkPackage(name)) found.push(name)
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
  // Adapters sit at the top level of src/adapters.
  const adapters = readdirSync(adaptersDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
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

// integration has a guard of its own: its packed-package checks copy the setup
// file into another directory, where the shared one is out of reach. Its nested
// Cloudflare example packages run their tests in the Workers runtime.
const OWN_PRODUCTION_GUARD = /^packages\/integration(\/|$)/

export function checkTestIsolation(root, dirs) {
  const problems = []
  let checked = 0
  for (const dir of dirs) {
    const rel = relative(root, dir)
    const testDir = join(dir, 'test')
    if (OWN_PRODUCTION_GUARD.test(rel) || !existsSync(testDir)) continue
    if (!readdirSync(testDir, { recursive: true }).some((f) => /\.test\.m?[jt]s$/.test(f))) continue
    checked++
    const config = join(dir, 'vitest.config.ts')
    if (!existsSync(config) || !readFileSync(config, 'utf8').includes('vitest.shared')) {
      problems.push(
        `${rel} has tests but no vitest.config.ts that loads vitest.shared.ts; add one with: export { default } from '../../vitest.shared.js'`,
      )
    }
  }
  return { checked, problems }
}

export function runChecks(root) {
  const dirs = listWorkspaceDirs(root)
  return [
    ['typescript-strict', 'workspace tsconfig files', checkTypescriptStrict(root, dirs)],
    ['crypto-libraries', 'package.json files', checkCryptoLibraries(root, [root, ...dirs])],
    ['agent-framework-deps', '@atrib/agent source files', checkAgentFrameworkDeps(root)],
    ['adapter-tests', '@atrib/agent adapters', checkAdapterTests(root)],
    ['test-isolation', 'packages with tests', checkTestIsolation(root, dirs)],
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
      const skipped = r.skipped?.length ? ` (no tsconfig.json: ${r.skipped.join(', ')})` : ''
      if (r.problems.length === 0) console.log(`  ok  ${name}: ${r.checked} ${what}${skipped}`)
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
