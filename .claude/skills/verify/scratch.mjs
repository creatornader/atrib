#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/* eslint-disable no-console -- a command-line tool prints its results */

/**
 * A throwaway atrib: a local log-node and a local atribd, built from this
 * checkout, with an empty home and a fresh key. Nothing reaches the public log
 * or the caller's keys, mirrors or daemon.
 *
 *   scratch.mjs up                        start both, print the folder
 *   scratch.mjs call DIR TOOL ['JSON']    call one of the daemon's tools
 *   scratch.mjs check DIR                 verify the local log and the records behind it
 *   scratch.mjs down DIR                  stop both; the folder stays, for its logs
 *
 * Build first: pnpm exec turbo build --filter=@atrib/daemon... --filter=@atrib/log-node...
 */

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const MARK = 'atrib-scratch.json'
const DAEMON = join(ROOT, 'services/atribd/dist/index.js')
const LOG = join(ROOT, 'services/log-node/dist/main.js')

function fail(message) {
  console.error(`scratch: ${message}`)
  process.exit(1)
}

function load(dir) {
  if (!dir || !existsSync(join(dir, MARK))) fail(`not a scratch folder: ${dir ?? '(none)'}`)
  return { dir, ...JSON.parse(readFileSync(join(dir, MARK), 'utf8')) }
}

const freePort = () =>
  new Promise((done, no) => {
    const server = createServer().on('error', no)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })

// Where recall looks by default, so records written here are also read back.
const mirror = (dir) => join(dir, 'home/.atrib/records/scratch.jsonl')

// Only these variables, so no key, signer socket, log endpoint or harness session id of the caller's gets in.
const cleanEnv = (dir, extra) => ({
  PATH: process.env.PATH,
  HOME: join(dir, 'home'),
  TMPDIR: join(dir, 'tmp'),
  ...extra,
})

function start(dir, name, script, args, env) {
  const out = openSync(join(dir, `${name}.log`), 'a')
  const child = spawn(process.execPath, [script, ...args], {
    cwd: join(dir, 'home'),
    env: cleanEnv(dir, env),
    detached: true,
    stdio: ['ignore', out, out],
  })
  child.unref()
  return { pid: child.pid, script }
}

const readLogs = (dir) =>
  ['log', 'daemon']
    .map((name) => join(dir, `${name}.log`))
    .filter(existsSync)
    .map((file) => readFileSync(file, 'utf8').slice(-2000))
    .join('\n')

async function answers(url) {
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).ok) return true
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

// A stored pid may belong to something else by now, so check that it still runs what was started.
const running = ({ pid, script }) => {
  const { stdout } = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8',
  })
  return stdout.includes(script)
}

async function down(state) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const child of state.children) if (running(child)) process.kill(child.pid, signal)
    for (let i = 0; i < 25 && state.children.some(running); i += 1)
      await new Promise((r) => setTimeout(r, 200))
  }
  console.error(`scratch: stopped; what it wrote is still in ${state.dir}`)
}

async function up() {
  for (const file of [DAEMON, LOG])
    if (!existsSync(file)) fail(`${file} is missing; build first (see the top of this script)`)
  const dir = mkdtempSync(join(tmpdir(), 'atrib-scratch-'))
  mkdirSync(dirname(mirror(dir)), { recursive: true })
  mkdirSync(join(dir, 'tmp'))
  const logPort = await freePort()
  const state = { logUrl: `http://127.0.0.1:${logPort}/v1`, daemonUrl: '', children: [] }
  console.error(`scratch: setting up ${dir}`)
  const save = () => writeFileSync(join(dir, MARK), JSON.stringify(state))
  save()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.on(signal, () => void down({ dir, ...state }).then(() => process.exit(130)))
  const giveUp = async (what) => {
    console.error(readLogs(dir))
    await down({ dir, ...state })
    fail(`${what} did not start`)
  }
  state.children.push(
    start(dir, 'log', LOG, [], {
      PORT: String(logPort),
      ATRIB_LOG_PERSIST: join(dir, 'entries.log'),
    }),
  )
  save()
  if (!(await answers(`${state.logUrl}/pubkey`))) await giveUp('the log')
  const port = await freePort()
  state.daemonUrl = `http://127.0.0.1:${port}/mcp`
  state.children.push(
    start(dir, 'daemon', DAEMON, ['--transport', 'streamable-http', '--port', String(port)], {
      ATRIB_PRIVATE_KEY: randomBytes(32).toString('base64url'),
      ATRIB_LOG_ENDPOINT: `${state.logUrl}/entries`,
      ATRIB_MIRROR_FILE: mirror(dir),
    }),
  )
  save()
  if (!(await answers(`${state.daemonUrl}/health`))) await giveUp('the daemon')
  console.log(dir)
}

async function call(state, tool, json = '{}') {
  const from = createRequire(DAEMON)
  const { Client, StreamableHTTPClientTransport } = await import(
    pathToFileURL(from.resolve('@modelcontextprotocol/client')).href
  )
  const client = new Client({ name: 'atrib-scratch', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(state.daemonUrl)))
  const result = await client.callTool({ name: tool, arguments: JSON.parse(json) })
  for (const block of result.content)
    console.log(block.type === 'text' ? block.text : JSON.stringify(block))
  await client.close()
  if (result.isError) process.exitCode = 1
}

function check(state) {
  if (!existsSync(mirror(state.dir))) fail('nothing was signed yet; call attest first')
  // The daemon keeps { record, _local }; the verifier reads bare records.
  const bare = readFileSync(mirror(state.dir), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((entry) => JSON.stringify(entry.record ?? entry))
  const recordFile = join(state.dir, 'check.jsonl')
  writeFileSync(recordFile, `${bare.join('\n')}\n`)
  const { status } = spawnSync(
    process.execPath,
    [join(ROOT, 'services/log-node/scripts/verify-loop.mjs')],
    {
      env: cleanEnv(state.dir, { LOG_ENDPOINT: state.logUrl, RECORD_FILE: recordFile }),
      stdio: 'inherit',
    },
  )
  process.exitCode = status ?? 1
}

const [command, dir, ...rest] = process.argv.slice(2)
if (command === 'up') await up()
else if (command === 'call' && rest.length > 0) await call(load(dir), ...rest)
else if (command === 'check') check(load(dir))
else if (command === 'down') await down(load(dir))
else fail('usage: up | call DIR TOOL [JSON] | check DIR | down DIR')
