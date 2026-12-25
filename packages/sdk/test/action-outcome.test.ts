// SPDX-License-Identifier: Apache-2.0

/** action() records and reports what the application action did, and nothing else. */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyRecord, type AtribRecord } from '@atrib/mcp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAtribClient,
  runVerifiableAction,
  verifyJsonCommitment,
  type AttestInput,
  type AttestResult,
  type JsonObject,
  type JsonValue,
} from '../src/index.js'

interface Envelope {
  record: AtribRecord
  _local: { content: Record<string, unknown> }
}

const REFERENCE = `sha256:${'d'.repeat(64)}`

const CIRCULAR: Record<string, unknown> = { id: 1 }
CIRCULAR['self'] = CIRCULAR

const LONE_SURROGATE = 'cut \ud83d'

let dir: string
let mirror: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atrib-sdk-action-'))
  mirror = join(dir, 'records.jsonl')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('', { status: 404 })),
  )
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

function client() {
  return createAtribClient({
    daemon: { mode: 'off' },
    key: { privateKey: new Uint8Array(32).fill(23), source: 'env' },
    mirrorPath: mirror,
    logSubmission: 'disabled',
    contextId: 'c'.repeat(32),
  })
}

function envelopes(): Envelope[] {
  return readFileSync(mirror, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Envelope)
}

function signedOutcome(): Envelope {
  const outcomes = envelopes().filter((e) => e._local.content['action_phase'] === 'outcome')
  expect(outcomes).toHaveLength(1)
  return outcomes[0]!
}

function opens(value: unknown, hash: string | undefined, salt: string | undefined): boolean {
  return verifyJsonCommitment(value, { hash: hash!, salt: salt! })
}

describe('action() with values that cannot be committed', () => {
  it('commits an ordinary result as a success', async () => {
    const result = await client().action({
      name: 'pay',
      args: { c: 1 },
      execute: () => ({ id: 1 }),
    })
    expect(result.ok).toBe(true)
    const { record, _local } = signedOutcome()
    expect(_local.content['is_error']).toBe(false)
    expect(opens({ id: 1 }, record.result_hash, record.result_salt)).toBe(true)
  })

  it.each<[string, unknown]>([
    ['NaN', { rate: NaN }],
    ['Infinity', { rate: Infinity }],
    ['an unpaired surrogate', { note: LONE_SURROGATE }],
    ['a void result', undefined],
    ['a BigInt', { cents: 500n }],
    ['a circular reference', CIRCULAR],
  ])('reports and signs success for a result with %s', async (_name, value) => {
    const execute = vi.fn(async () => value as JsonValue)
    const result = await client().action({ name: 'pay', args: { c: 1 }, execute })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(true)
    expect(result.ok && result.result).toBe(value)
    expect(result.outcome.warnings.join()).toContain('result cannot be committed')

    const { record, _local } = signedOutcome()
    expect(await verifyRecord(record)).toBe(true)
    expect(record.informed_by).toEqual([result.request.record_hash])
    expect(record.result_hash).toBeUndefined()
    expect(record.result_salt).toBeUndefined()
    expect(_local.content).toEqual({
      action_phase: 'outcome',
      tool_name: 'pay',
      args: { c: 1 },
      result_committed: false,
      is_error: false,
    })
  })

  it('runs the action and signs nothing when the arguments cannot be committed', async () => {
    const execute = vi.fn(async () => ({ id: 1 }))
    const attest = vi.fn<(input: AttestInput) => Promise<AttestResult>>()
    const result = await runVerifiableAction(attest, {
      name: 'send',
      args: { text: LONE_SURROGATE },
      execute,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(attest).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      ok: true,
      result: { id: 1 },
      request: { record_hash: null, via: 'none' },
      outcome: { record_hash: null, via: 'none' },
    })
    expect(result.outcome.warnings.join()).toContain('arguments cannot be committed')
  })

  it('returns the application error when the arguments cannot be committed', async () => {
    const boom = new Error('refused')
    const result = await client().action({
      name: 'send',
      args: { rate: NaN },
      execute: () => {
        throw boom
      },
    })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toBe(boom)
  })

  it.each<[string, unknown]>([
    ['an uncommittable message', new Error(LONE_SURROGATE)],
    ['no string form', Object.create(null)],
  ])('keeps a thrown value with %s and signs the failure', async (_name, thrown) => {
    const result = await client().action({
      name: 'send',
      args: { a: 1 },
      execute: () => {
        throw thrown
      },
    })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toBe(thrown)
    const { record, _local } = signedOutcome()
    expect(_local.content['is_error']).toBe(true)
    expect(opens({ isError: true }, record.result_hash, record.result_salt)).toBe(true)
  })
})

describe('action() when recording throws', () => {
  const throwOn =
    (phase: string) =>
    async (input: AttestInput): Promise<AttestResult> => {
      if (input.content['action_phase'] === phase) throw new Error('signer broke')
      return {
        record_hash: `sha256:${'a'.repeat(64)}`,
        context_id: 'c'.repeat(32),
        log_index: null,
        inclusion_proof: null,
        via: 'in-process',
        warnings: [],
      }
    }

  it.each(['request', 'outcome'] as const)('keeps a success when the %s throws', async (phase) => {
    const attest = vi.fn(throwOn(phase))
    const execute = vi.fn(() => ({ id: 1 }))
    const result = await runVerifiableAction(attest, { name: 'pay', args: {}, execute })
    expect(execute).toHaveBeenCalledTimes(1)
    // One request and one outcome: no second, contradicting outcome.
    expect(attest).toHaveBeenCalledTimes(2)
    expect(attest.mock.calls[1]![0].content['is_error']).toBe(false)
    expect(result).toMatchObject({ ok: true, result: { id: 1 } })
    expect(result[phase]).toMatchObject({ record_hash: null, via: 'none' })
    expect(result[phase].warnings.join()).toContain('signer broke')
    // eslint-disable-next-line no-console
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/^atrib: /))
  })

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['an empty object', {}],
  ])('keeps the result when attest returns %s', async (_name, value) => {
    const execute = vi.fn(() => NaN)
    const result = await runVerifiableAction(async () => value as AttestResult, {
      name: 'pay',
      args: {},
      execute,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      ok: true,
      result: NaN,
      request: { record_hash: null, via: 'none' },
      outcome: { record_hash: null, via: 'none' },
    })
    expect(result.outcome.warnings.join()).toContain('attest returned no result')
  })

  it('keeps the record hash when attest returns no warnings list', async () => {
    const result = await runVerifiableAction(
      async () => ({ record_hash: REFERENCE, context_id: null }) as unknown as AttestResult,
      { name: 'pay', args: {}, execute: () => NaN },
    )
    expect(result).toMatchObject({ ok: true, outcome: { record_hash: REFERENCE } })
    expect(result.outcome.warnings).toHaveLength(1)
  })

  it('keeps the application error when the outcome throws', async () => {
    const boom = new Error('refused')
    const result = await runVerifiableAction(throwOn('outcome'), {
      name: 'pay',
      args: {},
      execute: () => {
        throw boom
      },
    })
    expect(!result.ok && result.error).toBe(boom)
  })
})

describe('action() with values that change later', () => {
  it('stores the arguments as they were before execute changed them', async () => {
    const args = { list: ['a'] }
    await client().action({
      name: 'q',
      args,
      execute: () => {
        args.list.push('b')
        return 1
      },
    })
    const { record, _local } = signedOutcome()
    expect(_local.content['args']).toEqual({ list: ['a'] })
    expect(opens(_local.content['args'], record.args_hash, record.args_salt)).toBe(true)
  })

  it('cites the original informed_by when the request was not recorded', async () => {
    const informedBy = [REFERENCE]
    const calls: AttestInput[] = []
    await runVerifiableAction(
      async (input) => {
        calls.push(input)
        throw new Error('signer broke')
      },
      {
        name: 'q',
        args: {},
        informed_by: informedBy,
        allow_unresolved_informed_by: true,
        execute: () => {
          informedBy.push(`sha256:${'e'.repeat(64)}`)
          return 1
        },
      },
    )
    expect(calls).toHaveLength(2)
    expect.soft(calls[1]!.informed_by).toEqual([REFERENCE])
    expect.soft(calls[1]!.allow_unresolved_informed_by).toBe(true)
  })

  it('stores the result as it was committed', async () => {
    const live: JsonObject = { state: 'done' }
    const bodies: unknown[] = []
    await runVerifiableAction(
      async (input) => {
        live['state'] = 'changed'
        bodies.push(input.content['result'])
        return {
          record_hash: null,
          context_id: null,
          log_index: null,
          inclusion_proof: null,
          via: 'none',
          warnings: [],
        }
      },
      {
        name: 'q',
        args: {},
        execute: () => {
          live['state'] = 'done'
          return live
        },
      },
    )
    expect(bodies[1]).toEqual({ state: 'done' })
  })
})
