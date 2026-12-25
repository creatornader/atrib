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
 *   scratch.mjs check DIR                 fail unless every signed record is in the log and chained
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
  return child
}

const readLogs = (dir) =>
  ['log', 'daemon']
    .map((name) => join(dir, `${name}.log`))
    .filter(existsSync)
    .map((file) => readFileSync(file, 'utf8').slice(-2000))
    .join('\n')

// Reads the program's own output: asking the port could reach another program that already has it.
async function listening(dir, name, child) {
  for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i += 1) {
    if (readFileSync(join(dir, `${name}.log`), 'utf8').includes('listening ')) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function down(state) {
  // A stored pid may belong to something else by now, so only stop one that still runs what was started.
  const ours = state.children.filter(({ pid, args }) => {
    if (!alive(pid)) return false
    const ps = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    if (args.every((arg) => ps.stdout?.includes(arg))) return true
    if (ps.stdout?.includes('<defunct>')) return false
    console.error(`scratch: process ${pid} does not look like ours, so it was left alone`)
    process.exitCode = 1
    return false
  })
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const { pid } of ours) if (alive(pid)) process.kill(pid, signal)
    for (let i = 0; i < 25 && ours.some(({ pid }) => alive(pid)); i += 1)
      await new Promise((r) => setTimeout(r, 200))
  }
  console.error(`scratch: ${ours.length} stopped; what they wrote is still in ${state.dir}`)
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
  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.on(signal, () => {
      if (stopping) return
      stopping = true
      void down({ dir, ...state }).then(() => process.exit(130))
    })
  const launch = async (name, script, args, env) => {
    if (stopping) await new Promise(() => {}) // the signal handler ends the process
    const child = start(dir, name, script, args, env)
    state.children.push({ pid: child.pid, args: [script, ...args] })
    save()
    return child
  }
  const giveUp = async (what) => {
    if (stopping) await new Promise(() => {}) // the signal handler ends the process
    console.error(readLogs(dir))
    await down({ dir, ...state })
    fail(`${what} did not start`)
  }
  const log = await launch('log', LOG, [], {
    PORT: String(logPort),
    ATRIB_LOG_PERSIST: join(dir, 'entries.log'),
  })
  if (!(await listening(dir, 'log', log))) await giveUp('the log')
  const port = await freePort()
  state.daemonUrl = `http://127.0.0.1:${port}/mcp`
  const daemonArgs = ['--transport', 'streamable-http', '--port', String(port)]
  const daemon = await launch('daemon', DAEMON, daemonArgs, {
    ATRIB_PRIVATE_KEY: randomBytes(32).toString('base64url'),
    ATRIB_LOG_ENDPOINT: `${state.logUrl}/entries`,
    ATRIB_MIRROR_FILE: mirror(dir),
  })
  if (!(await listening(dir, 'daemon', daemon))) await giveUp('the daemon')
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

async function check(state) {
  if (!existsSync(mirror(state.dir))) fail('nothing was signed yet; call attest first')
  // The daemon keeps { record, _local }; the verifier reads bare records.
  const records = readFileSync(mirror(state.dir), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((entry) => entry.record ?? entry)
  const recordFile = join(state.dir, 'check.jsonl')
  writeFileSync(recordFile, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`)
  const verify = () =>
    spawnSync(process.execPath, [join(ROOT, 'services/log-node/scripts/verify-loop.mjs')], {
      env: cleanEnv(state.dir, { LOG_ENDPOINT: state.logUrl, RECORD_FILE: recordFile }),
      encoding: 'utf8',
    })
  // Submission is queued, so give the last records a few seconds to arrive.
  let result = verify()
  for (let i = 0; i < 4 && !/^record\.hash +PASS/m.test(result.stdout); i += 1) {
    await new Promise((r) => setTimeout(r, 1000))
    result = verify()
  }
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)

  // The verifier is written for the public log, where a missing record or parent can be normal. Here
  // every record came from this daemon, so each must be in the log and each context is one line of
  // records. A call that passes its own chain_root breaks that on purpose.
  const problems = []
  if (result.status !== 0) problems.push('the verifier failed')
  if (!/^record\.hash +PASS/m.test(result.stdout))
    problems.push('not every signed record is in the log; read daemon.log')
  const contexts = new Set(records.map((record) => record.context_id)).size
  const chain = `${contexts} genesis + ${records.length - contexts} chained-to-parent + 0 parent-not-in-persistence`
  if (!result.stdout.includes(chain)) problems.push(`the chain should be: ${chain}`)
  if (!result.stdout.includes(` size=${records.length} `))
    problems.push('the log and the daemon hold different numbers of records')
  if (new Set(records.map((record) => record.chain_root)).size !== records.length)
    problems.push('two records name the same parent')
  for (const problem of problems) console.log(`FAILED: ${problem}`)
  if (problems.length === 0) console.log(`ok: ${records.length} records are in the log and chained`)
  process.exitCode = problems.length === 0 ? 0 : 1
}

const [command, dir, ...rest] = process.argv.slice(2)
if (command === 'up') await up()
else if (command === 'call' && rest.length > 0) await call(load(dir), ...rest)
else if (command === 'check') await check(load(dir))
else if (command === 'down') await down(load(dir))
else fail('usage: up | call DIR TOOL [JSON] | check DIR | down DIR')
