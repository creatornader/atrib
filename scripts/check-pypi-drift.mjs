#!/usr/bin/env node
// Checks that python/ never holds unreleased code under a released version.
//
//   node scripts/check-pypi-drift.mjs
//
// Reads `project.version` from python/pyproject.toml and asks PyPI for it.
//
// - Published: downloads that version's sdist and compares its `.py` files
//   under `src/` with python/src. Any difference fails: the source changed
//   without a version bump.
// - Not published: passes. On a push to main (GITHUB_EVENT_NAME=push and
//   GITHUB_REF=refs/heads/main), it warns when the commit that set the
//   version is more than seven days old, so a bumped version cannot sit
//   unpublished. The release itself is a dispatch of release-pypi.yml.
// - PyPI unreachable: warns and passes, so an outage never blocks a PR.
//
// Exit 0 on pass or skip, 1 on drift, 2 on a usage error.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST = 'atrib'
const STALE_DAYS = 7

const out = (line) => process.stdout.write(`${line}\n`)

export function readVersion(pyproject) {
  const project = pyproject.split(/^\[/m).find((block) => block.startsWith('project]'))
  const match = project?.match(/^version\s*=\s*"([^"]+)"/m)
  if (!match) throw new Error('atrib: no project.version in python/pyproject.toml')
  return match[1]
}

export function listPy(root) {
  const out = new Map()
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name === '__pycache__') continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.py')) {
        out.set(relative(root, path), createHash('sha256').update(readFileSync(path)).digest('hex'))
      }
    }
  }
  walk(root)
  return out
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
  const res = await fetch(url, { headers: { accept: 'application/json' } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return res.json()
}

function versionAgeDays(repo, version) {
  // The newest commit whose pyproject.toml diff added this version line.
  const out = execFileSync(
    'git',
    [
      'log',
      '-1',
      '--format=%ct',
      `-G^version = "${version.replace(/\./g, '\\.')}"`,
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
  let release
  try {
    release = await fetchJson(`https://pypi.org/pypi/${DIST}/${version}/json`)
  } catch (error) {
    warn(`PyPI could not be reached, so the drift check is skipped: ${error.message}`)
    return 0
  }

  if (release === null) {
    log(`${DIST} ${version} is not on PyPI yet; nothing to compare.`)
    if (env.GITHUB_EVENT_NAME === 'push' && env.GITHUB_REF === 'refs/heads/main') {
      let age = null
      try {
        age = versionAgeDays(repo, version)
      } catch {
        // A shallow checkout cannot date the bump; say nothing.
      }
      if (age !== null && age > STALE_DAYS) {
        warn(
          `python/pyproject.toml has named ${DIST} ${version} for ${Math.floor(age)} days and PyPI still lacks it. ` +
            'Dispatch release-pypi.yml, or say why it waits.',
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
      const res = await fetch(sdist.url)
      if (!res.ok) throw new Error(`${sdist.url} answered ${res.status}`)
      bytes = Buffer.from(await res.arrayBuffer())
    } catch (error) {
      warn(
        `The ${DIST} ${version} sdist could not be downloaded, so the drift check is skipped: ${error.message}`,
      )
      return 0
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (sdist.digests?.sha256 && sdist.digests.sha256 !== digest) {
      throw new Error(`atrib: the ${sdist.filename} download does not match PyPI's sha256`)
    }
    const archive = join(work, sdist.filename)
    writeFileSync(archive, bytes)
    execFileSync('tar', ['-xzf', archive, '-C', work])
    const top = readdirSync(work).find((name) => name !== sdist.filename)
    const published = listPy(join(work, top, 'src'))
    const local = listPy(join(repo, 'python/src'))
    const changes = diffTrees(published, local)
    if (changes.length === 0) {
      log(`python/src matches ${DIST} ${version} on PyPI.`)
      return 0
    }
    log(`python/src differs from ${DIST} ${version}, which PyPI already has:`)
    for (const line of changes) log(`  ${line}`)
    log('Bump project.version in python/pyproject.toml and atrib.__version__ together.')
    out(
      `::error::python/src changed without a version bump (${DIST} ${version} is already on PyPI)`,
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
