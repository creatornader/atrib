// SPDX-License-Identifier: Apache-2.0

/**
 * Payments profile detection conformance corpus (P048).
 *
 * Loads every committed case from spec/conformance/payments-profile/detection/
 * and drives the real detectTransaction() from @atrib/agent. The corpus pins
 * the per-rail hooks of payments profile §2 and the §3 SDK detection
 * contract; the inline vectors in transaction-corpus.test.ts remain the
 * developer-facing companion, this file is the shared cross-implementation
 * contract.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { base64urlEncode, type AtribRecord } from '@atrib/mcp'
import { atrib } from '../src/middleware.js'
import { detectTransaction } from '../src/transaction.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CORPUS = join(HERE, '../../../spec/conformance/payments-profile/detection')

interface DetectionCase {
  name: string
  corpus: string
  rail: string
  profile_section: string
  description: string
  input: {
    tool_name: string
    response: unknown
    headers?: Record<string, string>
  }
  expected: {
    detected: boolean
    protocol: string | null
    checkout_url?: string
  }
}

interface SequenceCase {
  name: string
  corpus: string
  rail: string
  input: { steps: (DetectionCase['input'] & { server_url?: string })[] }
  expected: { transactions: number }
}

interface Manifest {
  corpus: string
  profile_version: string
  rails: string[]
  cases: { file: string; name: string; rail: string }[]
  sequences: { file: string; name: string; rail: string }[]
}

const manifest = JSON.parse(readFileSync(join(CORPUS, 'manifest.json'), 'utf8')) as Manifest

describe('payments profile detection conformance: manifest', () => {
  it('pins the six detection-case enumeration and every committed case', () => {
    expect(manifest.corpus).toBe('payments-profile/detection')
    expect(manifest.rails).toEqual(['ACP', 'UCP', 'x402', 'MPP', 'AP2', 'a2a-x402'])
    // Every manifest case exists on disk and self-describes.
    for (const entry of [...manifest.cases, ...manifest.sequences]) {
      const parsed = JSON.parse(readFileSync(join(CORPUS, entry.file), 'utf8')) as DetectionCase
      expect(parsed.name).toBe(entry.name)
      expect(parsed.rail).toBe(entry.rail)
      expect(parsed.corpus).toBe('payments-profile/detection')
    }
    // Every case file on disk is declared in the manifest.
    const onDisk = readdirSync(join(CORPUS, 'cases')).filter((f: string) => f.endsWith('.json'))
    expect(onDisk.length).toBe(manifest.cases.length)
    const sequences = readdirSync(join(CORPUS, 'sequences')).filter((f) => f.endsWith('.json'))
    expect(sequences.length).toBe(manifest.sequences.length)
  })
})

describe('payments profile detection conformance: cases', () => {
  const cases = manifest.cases.map((entry) => {
    const parsed = JSON.parse(readFileSync(join(CORPUS, entry.file), 'utf8')) as DetectionCase
    return [entry.file, parsed] as const
  })

  it.each(cases)('%s', (_file, c) => {
    const result = detectTransaction(c.input.tool_name, c.input.response, c.input.headers)
    expect(result.detected).toBe(c.expected.detected)
    expect(result.protocol).toBe(c.expected.protocol)
    if (c.expected.checkout_url !== undefined) {
      expect(result.checkoutUrl).toBe(c.expected.checkout_url)
    }
  })
})

describe('payments profile detection conformance: sequences', () => {
  afterEach(() => vi.restoreAllMocks())

  const sequences = manifest.sequences.map((entry) => {
    const parsed = JSON.parse(readFileSync(join(CORPUS, entry.file), 'utf8')) as SequenceCase
    return [entry.file, parsed] as const
  })

  it.each(sequences)('%s', async (_file, c) => {
    const submitted: AtribRecord[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') submitted.push(JSON.parse(String(init.body)) as AtribRecord)
      return new Response(JSON.stringify({ log_index: 1 }), { status: 200 })
    })
    const session = atrib({
      creatorKey: base64urlEncode(new Uint8Array(32).fill(42)),
      logEndpoint: 'http://localhost:1/v1/entries',
    })
    for (const step of c.input.steps) {
      session.onAfterToolResponse(
        step.tool_name,
        step.response,
        {},
        {
          ...(step.headers ? { headers: step.headers } : {}),
          ...(step.server_url ? { serverUrl: step.server_url } : {}),
        },
      )
    }
    await session.flush()
    const transactions = submitted.filter(
      (record) => record.event_type === 'https://atrib.dev/v1/types/transaction',
    )
    expect(transactions).toHaveLength(c.expected.transactions)
  })
})
