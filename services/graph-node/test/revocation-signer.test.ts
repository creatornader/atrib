// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it, expect } from 'vitest'
import { base64urlEncode, genesisChainRoot, getPublicKey, signRecord } from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'
import { catchUpFromArchive, createArchiveAppender } from '../src/persistence.js'
import { bindGraphServer } from '../src/server.js'
import { createRecordStore, type RecordStore } from '../src/store.js'

// Only the in-process server may be reached.
const unguardedFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input))
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    throw new Error(`test tried to reach another host: ${hostname}`)
  }
  return unguardedFetch(input, init)
}) as typeof fetch

const VICTIM = 1
const STRANGER = 7
const CTX = 'b'.repeat(32)
const OTHER_CTX = 'c'.repeat(32)

const seedOf = (n: number) => new Uint8Array(32).fill(n)
const pubOf = async (n: number) => base64urlEncode(await getPublicKey(seedOf(n)))

async function record(
  signer: number,
  kind: string,
  context_id: string,
  timestamp: number,
  extra: Record<string, string> = {},
): Promise<AtribRecord> {
  return signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: `sha256:${signer.toString(16).padStart(2, '0').repeat(32)}`,
      creator_key: await pubOf(signer),
      chain_root: genesisChainRoot(context_id),
      event_type: `https://atrib.dev/v1/types/${kind}`,
      context_id,
      timestamp,
      signature: '',
      ...extra,
    } as AtribRecord,
    seedOf(signer),
  )
}

/** The state of the victim's tool call, the record at log index 10. */
async function victimState(url: string): Promise<string> {
  const graph = (await (await fetch(`${url}/v1/graph/${CTX}`)).json()) as {
    nodes: Array<{ log_index: number | null; verification_state: string }>
  }
  const node = graph.nodes.find((n) => n.log_index === 10)
  expect(node, 'the victim record must be in the graph').toBeDefined()
  return node!.verification_state
}

/** Ingest each [record, log index], then the victim's tool call at 10; return the call's state. */
async function victimStateAfter(...revocations: Array<[AtribRecord, number]>): Promise<string> {
  const { url, close } = await bindGraphServer(0)
  try {
    const call = await record(VICTIM, 'tool_call', CTX, 1000)
    for (const [r, index] of [...revocations, [call, 10] as const]) {
      const response = await fetch(`${url}/v1/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-atrib-log-index': String(index) },
        body: JSON.stringify(r),
      })
      expect(response.status).toBe(200)
    }
    return await victimState(url)
  } finally {
    await close()
  }
}

const revocationBy = async (signer: number, extra: Record<string, string>) =>
  record(signer, 'key_revocation', OTHER_CTX, 500, { revoked_key: await pubOf(VICTIM), ...extra })

describe('graph-node applies a revocation only from the key it retires (spec §1.9.2)', () => {
  it('ignores a revocation signed by an unrelated key with no certificate', async () => {
    const revocation = await revocationBy(STRANGER, { revocation_reason: 'compromise' })
    expect(await victimStateAfter([revocation, 5])).toBe('signature_valid')
  })

  it('ignores an emergency key without registration evidence', async () => {
    const revocation = await revocationBy(STRANGER, {
      revocation_reason: 'compromise',
      emergency_signed_by: await pubOf(STRANGER),
    })
    expect(await victimStateAfter([revocation, 5])).toBe('signature_valid')
  })

  it.each(['delegation_cert_hash', 'machine_statement_hash'])(
    'ignores a revocation whose %s it cannot resolve',
    async (field) => {
      const revocation = await revocationBy(STRANGER, {
        revocation_reason: 'compromise',
        [field]: `sha256:${'d'.repeat(64)}`,
      })
      expect(await victimStateAfter([revocation, 5])).toBe('signature_valid')
    },
  )

  it('honours a revocation signed by the key being retired', async () => {
    const revocation = await revocationBy(VICTIM, { revocation_reason: 'retirement' })
    expect(await victimStateAfter([revocation, 5])).toBe('revoked_after_revocation')
  })

  it('honours a revocation that arrives, or learns its log index, after a read', async () => {
    const { url, close } = await bindGraphServer(0)
    const post = async (r: AtribRecord, index?: number) => {
      const headers = { 'content-type': 'application/json' }
      const response = await fetch(`${url}/v1/ingest`, {
        method: 'POST',
        headers:
          index === undefined ? headers : { ...headers, 'x-atrib-log-index': String(index) },
        body: JSON.stringify(r),
      })
      expect(response.status).toBe(200)
    }
    try {
      await post(await record(VICTIM, 'tool_call', CTX, 1000), 10)
      expect(await victimState(url)).toBe('signature_valid')
      const revocation = await revocationBy(VICTIM, { revocation_reason: 'retirement' })
      await post(revocation)
      expect(await victimState(url)).toBe('signature_valid')
      await post(revocation, 5)
      expect(await victimState(url)).toBe('revoked_after_revocation')
    } finally {
      await close()
    }
  })

  it("does not let another key's earlier revocation move the effective index", async () => {
    const stranger = await revocationBy(STRANGER, { revocation_reason: 'compromise' })
    const own = await revocationBy(VICTIM, { revocation_reason: 'retirement' })
    expect(await victimStateAfter([stranger, 5], [own, 20])).toBe('signature_valid')
    expect(await victimStateAfter([stranger, 5], [own, 7])).toBe('revoked_after_revocation')
  })

  it('honours a respelled revoked_key from its own signer, and only from it', async () => {
    // Base64url of 32 bytes leaves two spare bits in the last character, so
    // one key has four spellings.
    const key = await pubOf(VICTIM)
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const respelled = key.slice(0, -1) + alphabet[alphabet.indexOf(key.at(-1)!) + 1]!
    const fields = { revoked_key: respelled, revocation_reason: 'compromise' }
    const own = await revocationBy(VICTIM, fields)
    const stranger = await revocationBy(STRANGER, fields)
    expect(await victimStateAfter([own, 5])).toBe('revoked_after_revocation')
    expect(await victimStateAfter([stranger, 5])).toBe('signature_valid')
  })

  it('leaves a record logged before the revocation as it was', async () => {
    const own = await revocationBy(VICTIM, { revocation_reason: 'retirement' })
    expect(await victimStateAfter([own, 11])).toBe('signature_valid')
  })

  describe('after a replay from the archive', () => {
    let dir: string
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'graph-revocation-'))
    })
    afterEach(() => rm(dir, { recursive: true, force: true }))

    async function stateFrom(store: RecordStore): Promise<string> {
      const { url, close } = await bindGraphServer(0, undefined, { store })
      try {
        return await victimState(url)
      } finally {
        await close()
      }
    }

    async function archiveWith(revocation: AtribRecord): Promise<string> {
      const path = join(dir, 'archive.jsonl')
      await writeFile(path, '')
      const archive = await createArchiveAppender(path)
      await archive.append(revocation, 5)
      await archive.append(await record(VICTIM, 'tool_call', CTX, 1000), 10)
      await archive.close()
      return path
    }

    it('still honours a revocation, also once the database is reopened', async () => {
      const revocation = await revocationBy(VICTIM, { revocation_reason: 'retirement' })
      const archive = await archiveWith(revocation)
      const path = join(dir, 'records.sqlite')
      const store = createRecordStore({ path })
      await catchUpFromArchive(store, archive)
      expect(await stateFrom(store)).toBe('revoked_after_revocation')
      store.close()
      const reopened = createRecordStore({ path })
      expect(await stateFrom(reopened)).toBe('revoked_after_revocation')
      reopened.close()
    })

    it('ignores a revocation whose own signature does not verify', async () => {
      const signed = await revocationBy(VICTIM, { revocation_reason: 'retirement' })
      const other = await revocationBy(VICTIM, { revocation_reason: 'compromise' })
      const store = createRecordStore()
      await catchUpFromArchive(store, await archiveWith({ ...signed, signature: other.signature }))
      expect(await stateFrom(store)).toBe('signature_valid')
      store.close()
    })
  })
})
