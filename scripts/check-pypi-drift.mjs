#!/usr/bin/env node
// Checks that python/ never holds unreleased code under a released version.
//
//   node scripts/check-pypi-drift.mjs
//
// Reads `project.version` from python/pyproject.toml and asks PyPI for it.
//
// - Published: downloads that version's sdist and compares every file under
//   its `src/` with python/src, and its pyproject.toml, apart from the
//   version line, with python/pyproject.toml (the build copies it verbatim,
//   and its dependencies become the release's metadata). Any difference
//   fails: the package changed without a version bump.
// - Not published: passes. On main (a push, or the weekly schedule), it warns
//   when the commit that set the version is more than two days old, so a
//   bumped version cannot sit unpublished. release-pypi.yml publishes a
//   new version when it reaches main, so this warning means that run
//   failed, never started, or waits for an approval.
// - PyPI unreachable or slower than 30 seconds: warns and passes, so an
//   outage never blocks a PR.
// - A version that is not plain X.Y.Z: warns and passes; PyPI stores other
//   forms under a normalized name this script does not compute.
//
// Exit 0 on pass or skip, 1 on drift, 2 on a usage error.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST = 'atrib'
const STALE_DAYS = 2
const TIMEOUT_MS = 30_000

const out = (line) => process.stdout.write(`${line}\n`)

export function readVersion(pyproject) {
  const project = pyproject.split(/^\[/m).find((block) => block.startsWith('project]'))
  const match = project?.match(/^version\s*=\s*"([^"]+)"/m)
  if (!match) throw new Error('atrib: no project.version in python/pyproject.toml')
  return match[1]
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

// Every file under root but bytecode and egg-info, by path relative to root.
export function listFiles(root) {
  const out = new Map()
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      // Build and editable-install leftovers never ship in the sdist.
      if (name === '__pycache__' || name.endsWith('.pyc') || name.endsWith('.egg-info')) continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else out.set(relative(root, path), sha256(readFileSync(path)))
    }
  }
  walk(root)
  return out
}

// pyproject.toml without its project.version line, which differs by design.
export function pyprojectWithoutVersion(text) {
  return text.replace(/^version\s*=.*\n?/m, '')
}

// The package as the check compares it: src/ files, and pyproject.toml.
export function packageFiles(dir) {
  const files = new Map([...listFiles(join(dir, 'src'))].map(([file, hash]) => [join('src', file), hash]))
  files.set('pyproject.toml (apart from version)', sha256(pyprojectWithoutVersion(readFileSync(join(dir, 'pyproject.toml'), 'utf8'))))
  return files
}

export function diffTrees(published, local) {
  const changes = []
  for (const [file, hash] of local) {
    if (!published.has(file)) changes.push(`added   ${file}`)
    else if (published.get(file) !== hash) changes.push(`changed ${file}`)
  }
  for (const file of published.keys()) {
    if (!local.has(file)) changes.push(`removed ${file}`)
  }
  return changes.sort()
}

function warn(message) {
  out(`::warning::${message}`)
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return res.json()
}

function versionAgeDays(repo, version) {
  // A shallow clone's boundary commit matches -G and would date it wrongly.
  const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: repo, encoding: 'utf8' })
  if (shallow.trim() === 'true') return null
  // The newest commit whose pyproject.toml diff touched this version line.
  const out = execFileSync(
    'git',
    [
      'log',
      '-1',
      '--format=%ct',
      `-G^version = "${version.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}"`,
      '--',
      'python/pyproject.toml',
    ],
    { cwd: repo, encoding: 'utf8' },
  ).trim()
  if (!out) return null
  return (Date.now() / 1000 - Number(out)) / 86400
}

export async function main({ repo, env = process.env, log = out } = {}) {
  const version = readVersion(readFileSync(join(repo, 'python/pyproject.toml'), 'utf8'))
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    warn(`${DIST} ${version} is not a plain X.Y.Z version, so the drift check is skipped.`)
    return 0
  }
  let release
  try {
    release = await fetchJson(`https://pypi.org/pypi/${DIST}/${version}/json`)
  } catch (error) {
    warn(`PyPI could not be reached, so the drift check is skipped: ${error.message}`)
    return 0
  }

  if (release === null) {
    log(`${DIST} ${version} is not on PyPI yet; nothing to compare.`)
    const onMain = ['push', 'schedule'].includes(env.GITHUB_EVENT_NAME) && env.GITHUB_REF === 'refs/heads/main'
    if (onMain) {
      let age = null
      try {
        age = versionAgeDays(repo, version)
      } catch {
        // Without git history the bump cannot be dated; say nothing.
      }
      if (age !== null && age > STALE_DAYS) {
        warn(
          `python/pyproject.toml has named ${DIST} ${version} for ${Math.floor(age)} days and PyPI still lacks it. ` +
            'release-pypi.yml publishes a new version when it reaches main, so its run failed or was skipped: check it, then dispatch it from main.',
        )
      }
    }
    return 0
  }

  const sdist = release.urls?.find((file) => file.packagetype === 'sdist')
  if (!sdist) {
    warn(`${DIST} ${version} on PyPI has no sdist, so the drift check is skipped.`)
    return 0
  }

  const work = mkdtempSync(join(tmpdir(), 'pypi-drift-'))
  try {
    let bytes
    try {
      const res = await fetch(sdist.url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (!res.ok) throw new Error(`${sdist.url} answered ${res.status}`)
      bytes = Buffer.from(await res.arrayBuffer())
    } catch (error) {
      warn(
        `The ${DIST} ${version} sdist could not be downloaded, so the drift check is skipped: ${error.message}`,
      )
      return 0
    }
    const digest = sha256(bytes)
    if (sdist.digests?.sha256 && sdist.digests.sha256 !== digest) {
      throw new Error(`atrib: the ${sdist.filename} download does not match PyPI's sha256`)
    }
    const archive = join(work, sdist.filename)
    writeFileSync(archive, bytes)
    execFileSync('tar', ['-xzf', archive, '-C', work])
    const top = readdirSync(work).find((name) => name !== sdist.filename)
    const published = packageFiles(join(work, top))
    const local = packageFiles(join(repo, 'python'))
    const changes = diffTrees(published, local)
    if (changes.length === 0) {
      log(`python/ matches ${DIST} ${version} on PyPI.`)
      return 0
    }
    log(`python/ differs from ${DIST} ${version}, which PyPI already has:`)
    for (const line of changes) log(`  ${line}`)
    log('Bump project.version in python/pyproject.toml and atrib.__version__ together.')
    out(
      `::error::python/ changed without a version bump (${DIST} ${version} is already on PyPI)`,
    )
    return 1
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = fileURLToPath(new URL('..', import.meta.url))
  main({ repo }).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`${error.message}\n`)
      process.exit(2)
    },
  )
}
