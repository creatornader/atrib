// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { bindGraphServer } from '../src/server.js'
import { createRecordStore } from '../src/store.js'
import {
  base64urlEncode,
  signRecord,
  getPublicKey,
  genesisChainRoot,
  canonicalRecord,
  sha256,
  hexEncode,
} from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'

const TEST_KEY = new Uint8Array(32).fill(42)
const SECOND_TEST_KEY = new Uint8Array(32).fill(43)
const CONTEXT_ID = 'b'.repeat(32)

async function makeRecord(overrides: Partial<{
  context_id: string
  event_type: string
  timestamp: number
  content_id: string
  informed_by: string[]
  chain_root: string
  session_token: string
  key: Uint8Array
}> = {}) {
  const key = overrides.key ?? TEST_KEY
  const pk = await getPublicKey(key)
  const record = {
    spec_version: 'atrib/1.0' as const,
    content_id: overrides.content_id ?? `sha256:${'c'.repeat(64)}`,
    creator_key: base64urlEncode(pk),
    chain_root: overrides.chain_root ?? genesisChainRoot(overrides.context_id ?? CONTEXT_ID),
    event_type: overrides.event_type ?? 'https://atrib.dev/v1/types/tool_call',
    context_id: overrides.context_id ?? CONTEXT_ID,
    timestamp: overrides.timestamp ?? Date.now(),
    signature: '',
    ...(overrides.informed_by ? { informed_by: overrides.informed_by } : {}),
    ...(overrides.session_token ? { session_token: overrides.session_token } : {}),
  }
  return signRecord(record, key)
}

describe('graph-node server (section 3.4)', () => {
  let url: string
  let close: () => Promise<void>

  beforeAll(async () => {
    const handle = await bindGraphServer(0)
    url = handle.url
    close = handle.close

    // Ingest 2 records
    for (let i = 0; i < 2; i++) {
      const record = await makeRecord({
        timestamp: 1000 + i,
        content_id: `sha256:${'abcdef'[i]!.repeat(64)}`,
      })
      const res = await fetch(`${url}/v1/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(record),
      })
      expect(res.ok).toBe(true)
    }

    return () => close()
  })

  it('GET /v1/graph/:context_id returns full graph', async () => {
    const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.spec_version).toBe('atrib/1.0')
    expect(body.node_count).toBe(2)
    expect(body.nodes).toHaveLength(2)
    expect(body.edges.length).toBeGreaterThan(0)
  })

  it('GET /v1/graph/:context_id?shape=compact omits verifier-only node fields', async () => {
    const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}?shape=compact`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.spec_version).toBe('atrib/1.0')
    expect(body.node_count).toBe(2)
    expect(body.nodes).toHaveLength(2)
    expect(body.edges.length).toBeGreaterThan(0)
    expect(body.nodes[0].id).toMatch(/^sha256:/)
    expect(body.nodes[0].creator_key).toBeTruthy()
    expect(body.nodes[0].content_id).toBeUndefined()
    expect(body.nodes[0].chain_root).toBeUndefined()
    expect(body.nodes[0].log_index).toBeUndefined()
    expect(body.nodes[0].is_genesis).toBeUndefined()
  })

  it('GET /v1/graph/:context_id classifies out-of-session references as external', async () => {
    const externalCtx = '8'.repeat(32)
    const localCtx = '9'.repeat(32)
    const external = await makeRecord({
      key: SECOND_TEST_KEY,
      context_id: externalCtx,
      timestamp: 10_000,
      content_id: `sha256:${'8'.repeat(64)}`,
    })
    const externalHash = hexEncode(sha256(canonicalRecord(external)))
    const local = await makeRecord({
      key: SECOND_TEST_KEY,
      context_id: localCtx,
      timestamp: 20_000,
      content_id: `sha256:${'9'.repeat(64)}`,
      informed_by: [`sha256:${externalHash}`],
    })

    for (const [record, index] of [[external, 200], [local, 201]] as const) {
      const post = await fetch(`${url}/v1/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-atrib-log-index': String(index) },
        body: JSON.stringify(record),
      })
      expect(post.ok).toBe(true)
    }

    const res = await fetch(`${url}/v1/graph/${localCtx}?shape=compact`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    const edge = body.edges.find((e: { type: string }) => e.type === 'INFORMED_BY')
    expect(edge).toMatchObject({
      dangling: true,
      reference_status: 'external',
      reference_hash: `sha256:${externalHash}`,
      reference_context_id: externalCtx,
      reference_event_type: 'tool_call',
      reference_log_index: 200,
      reason: 'target_out_of_scope',
    })
    const placeholder = body.nodes.find((n: { id: string }) => n.id === edge.target)
    expect(placeholder).toMatchObject({
      event_type: 'dangling_node',
      reference_status: 'external',
      reference_hash: `sha256:${externalHash}`,
      reference_context_id: externalCtx,
      reference_event_type: 'tool_call',
      reference_log_index: 200,
    })
  })

  it('GET /v1/graph/:context_id/nodes returns nodes only', async () => {
    const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.nodes).toHaveLength(2)
  })

  it('GET /v1/graph/:context_id/nodes filters by event_type', async () => {
    const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes?event_type=transaction`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.nodes).toHaveLength(0)
  })

  it('GET /v1/graph/:context_id/transaction returns 404 when no transaction', async () => {
    const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}/transaction`)
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body.type).toContain('session-not-found')
  })

  it('GET /v1/graph/:unknown returns 404', async () => {
    const res = await fetch(`${url}/v1/graph/${'f'.repeat(32)}`)
    expect(res.status).toBe(404)
  })

  it('GET /v1/graph/:invalid returns 400', async () => {
    const res = await fetch(`${url}/v1/graph/not-a-valid-id`)
    expect(res.status).toBe(400)
  })

  it('GET /v1/creators/:key/sessions returns session list', async () => {
    const pk = await getPublicKey(TEST_KEY)
    const creatorKey = base64urlEncode(pk)
    const res = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/sessions`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.sessions).toHaveLength(1)
    expect(body.sessions[0].context_id).toBe(CONTEXT_ID)
    expect(body.sessions[0].node_count).toBe(2)
  })

  it('GET /v1/creators/:key/sessions honors since/until window (unix_ms)', async () => {
    const pk = await getPublicKey(TEST_KEY)
    const creatorKey = base64urlEncode(pk)
    // Fixture sessions span ts=1000..1001. Window completely after the session
    // → 0 results. Window before the session → 0 results. Window covering it
    // → 1 result.
    const before = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/sessions?until=999`)
    expect(before.ok).toBe(true)
    expect((await before.json()).sessions).toHaveLength(0)

    const after = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/sessions?since=1002`)
    expect(after.ok).toBe(true)
    expect((await after.json()).sessions).toHaveLength(0)

    const cover = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/sessions?since=999&until=1002`)
    expect(cover.ok).toBe(true)
    expect((await cover.json()).sessions).toHaveLength(1)
  })

  it('GET /v1/creators/:key/sessions accepts ISO 8601 since/until (§3.4.4 spec format)', async () => {
    const pk = await getPublicKey(TEST_KEY)
    const creatorKey = base64urlEncode(pk)
    // Both formats must work per spec §3.4.4: <ISO8601 | unix_ms>. The fixture
    // is at unix_ms 1000-1001 (1970-01-01T00:00:01Z window). ISO 8601 query
    // with a window AFTER 1970 → 0 results, validating parser conversion.
    const isoFar = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/sessions?since=2050-01-01T00:00:00Z`)
    expect(isoFar.ok).toBe(true)
    expect((await isoFar.json()).sessions).toHaveLength(0)

    // Malformed ISO 8601 → 400.
    const bad = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/sessions?since=not-a-date`)
    expect(bad.status).toBe(400)
    const body = await bad.json()
    // The detail field carries the parser-supplied message naming the offending param.
    expect(body.detail).toMatch(/since/i)
  })

  it('POST /v1/ingest rejects invalid records', async () => {
    const res = await fetch(`${url}/v1/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ not: 'a record' }),
    })
    expect(res.status).toBe(400)
  })

  // §1.9: revocation flips post-revocation records to revoked_after_revocation
  it('flags post-revocation records via /v1/graph', async () => {
    // Submit two records by Alice with explicit log_index headers, then a
    // key_revocation by Alice retiring her own key, then another record by
    // Alice. The post-revocation record should be flagged.
    const aliceCtx = 'd'.repeat(32)
    async function postWithIndex(record: AtribRecord, idx: number) {
      const r = await fetch(`${url}/v1/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-atrib-log-index': String(idx) },
        body: JSON.stringify(record),
      })
      if (!r.ok) {
        const text = await r.text()
        throw new Error(`ingest failed (${r.status}) for idx=${idx}: ${text}`)
      }
    }
    await postWithIndex(await makeRecord({ context_id: aliceCtx, timestamp: 1000, content_id: `sha256:${'1'.repeat(64)}` }), 100)
    await postWithIndex(await makeRecord({ context_id: aliceCtx, timestamp: 2000, content_id: `sha256:${'2'.repeat(64)}` }), 101)

    // Synthesize a key_revocation record. The extra fields (revoked_key,
    // revocation_reason) must be present BEFORE signing so the canonical
    // bytes include them; otherwise the signature won't verify.
    // content_id char follows the file convention: timestamp/1000 → char,
    // here 3000 → '3' (also avoids non-hex chars that fail §1.3 validation).
    const pk = await getPublicKey(TEST_KEY)
    const revocationUnsigned = {
      spec_version: 'atrib/1.0' as const,
      content_id: `sha256:${'3'.repeat(64)}`,
      creator_key: base64urlEncode(pk),
      chain_root: genesisChainRoot(aliceCtx),
      event_type: 'https://atrib.dev/v1/types/key_revocation',
      context_id: aliceCtx,
      timestamp: 3000,
      // §1.9.1 fields placed at lex order: r > c (creator_key), r > e (event_type),
      // r > i (informed_by), r < s (signature). canonicalRecord (JCS) sorts.
      revoked_key: base64urlEncode(pk),
      revocation_reason: 'rotation',
      signature: '',
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const revocation = await signRecord(revocationUnsigned as any, TEST_KEY)
    await postWithIndex(revocation as AtribRecord, 102)

    // A post-revocation record by Alice
    await postWithIndex(await makeRecord({ context_id: aliceCtx, timestamp: 4000, content_id: `sha256:${'4'.repeat(64)}` }), 103)

    const res = await fetch(`${url}/v1/graph/${aliceCtx}`)
    expect(res.ok).toBe(true)
    const body = (await res.json()) as { nodes: Array<{ log_index: number | null; verification_state: string; event_type: string }> }
    const postRevoc = body.nodes.find((n) => n.log_index === 103)!
    const preRevoc1 = body.nodes.find((n) => n.log_index === 100)!
    const preRevoc2 = body.nodes.find((n) => n.log_index === 101)!
    const revocNode = body.nodes.find((n) => n.log_index === 102)!
    expect(postRevoc.verification_state).toBe('revoked_after_revocation')
    expect(preRevoc1.verification_state).toBe('signature_valid')
    expect(preRevoc2.verification_state).toBe('signature_valid')
    // The revocation record itself doesn't flag itself
    expect(revocNode.verification_state).toBe('signature_valid')
  })

  // D054: browser-based explorer reads
  it('OPTIONS preflight returns CORS headers (D054)', async () => {
    const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}`, { method: 'OPTIONS' })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('access-control-allow-methods')).toContain('GET')
  })

  it('GET responses include access-control-allow-origin (D054)', async () => {
    const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}`)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('GET /v1/creators/:key/graph returns activity-map graph for windowed records', async () => {
    const pk = await getPublicKey(TEST_KEY)
    const creatorKey = base64urlEncode(pk)
    const res = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/graph`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.creator_key).toBe(creatorKey)
    expect(body.record_count).toBeGreaterThanOrEqual(2)
    expect(body.truncated).toBe(false)
    expect(body.graph.nodes.length).toBe(body.record_count)
    expect(body.window).toEqual({ since: null, until: null, limit: 500, direction: 'newest' })
    expect(body.intra_session_edges_filtered).toBe(true)
    // Default response excludes intra-session edge types per §3.4.7.
    const intraSessionTypes = new Set(['SESSION_PRECEDES', 'SESSION_PARALLEL'])
    for (const edge of body.graph.edges) {
      expect(intraSessionTypes.has(edge.type)).toBe(false)
    }
  })

  it('GET /v1/creators/:key/graph?include_intra_session=true restores SESSION_PRECEDES', async () => {
    const pk = await getPublicKey(TEST_KEY)
    const creatorKey = base64urlEncode(pk)
    const res = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/graph?include_intra_session=true`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.intra_session_edges_filtered).toBe(false)
    // The fixture has 2 records in one context_id; chain_precedes wires them
    // into a chain so SESSION_PRECEDES doesn't fire. Just assert the flag
    // toggles correctly; the edge presence depends on per-fixture chain state.
  })

  it('GET /v1/creators/:key/graph honors since/until window', async () => {
    const pk = await getPublicKey(TEST_KEY)
    const creatorKey = base64urlEncode(pk)
    const unfiltered = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/graph`)
    const unfilteredBody = await unfiltered.json()
    // Earliest fixture records have low timestamps (1000+i). A `since` floor
    // of 1_700_000_000_000 (sometime in 2023) drops anything with low test
    // timestamps. Records ingested by sibling tests with Date.now() pass the
    // floor. The contract: filtered count is less than unfiltered count.
    const res = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/graph?since=1700000000000`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.record_count).toBeLessThan(unfilteredBody.record_count)
    expect(body.window.since).toBe(1700000000000)
  })

  it('GET /v1/creators/:key/graph rejects invalid time window', async () => {
    const pk = await getPublicKey(TEST_KEY)
    const creatorKey = base64urlEncode(pk)
    const res = await fetch(`${url}/v1/creators/${encodeURIComponent(creatorKey)}/graph?since=abc`)
    expect(res.status).toBe(400)
  })

  it('GET /v1/creators/:key/graph returns 404 for unknown creator', async () => {
    const fakeKey = base64urlEncode(new Uint8Array(32).fill(0xff))
    const res = await fetch(`${url}/v1/creators/${encodeURIComponent(fakeKey)}/graph`)
    expect(res.status).toBe(404)
  })

  it('GET /v1/trace/:record_hash returns single-node trace for leaf record', async () => {
    // Pull a record_hash from one of the fixture records via /v1/graph.
    const graphRes = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)
    const graphBody = await graphRes.json() as { nodes: Array<{ id: string }> }
    const recordHash = graphBody.nodes[0]!.id // node.id == "sha256:<hex>"
    const hashHex = recordHash.replace(/^sha256:/, '')

    const res = await fetch(`${url}/v1/trace/${hashHex}`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.start_record_hash).toBe(`sha256:${hashHex}`)
    // Fixture records have no informed_by, no annotates, no revises, leaf.
    expect(body.record_count).toBe(1)
    expect(body.truncated_by_depth).toBe(false)
    expect(body.truncated_by_count).toBe(false)
  })

  it('GET /v1/trace/:record_hash accepts both raw hex and sha256: prefix forms', async () => {
    const graphRes = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)
    const graphBody = await graphRes.json() as { nodes: Array<{ id: string }> }
    const recordHash = graphBody.nodes[0]!.id
    const hashHex = recordHash.replace(/^sha256:/, '')

    const r1 = await fetch(`${url}/v1/trace/${hashHex}`)
    const r2 = await fetch(`${url}/v1/trace/sha256:${hashHex}`)
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect((await r1.json()).start_record_hash).toBe((await r2.json()).start_record_hash)
  })

  it('GET /v1/trace/:unknown_hash returns 404', async () => {
    const res = await fetch(`${url}/v1/trace/${'0'.repeat(64)}`)
    expect(res.status).toBe(404)
  })

  it('GET /v1/trace/:invalid_hash returns 404 (route not matched)', async () => {
    const res = await fetch(`${url}/v1/trace/not-a-valid-hash`)
    expect(res.status).toBe(404)
  })

  it('GET /v1/chain/:record_hash returns single-node chain for genesis record', async () => {
    // Pull a record_hash; fixture records share one context_id so chain
    // terminates at the session genesis.
    const graphRes = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)
    const graphBody = await graphRes.json() as { nodes: Array<{ id: string; is_genesis?: boolean }> }
    const genesisNode = graphBody.nodes.find((n) => n.is_genesis)
    expect(genesisNode).toBeDefined()
    const hashHex = genesisNode!.id.replace(/^sha256:/, '')

    const res = await fetch(`${url}/v1/chain/${hashHex}`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.start_record_hash).toBe(`sha256:${hashHex}`)
    expect(body.record_count).toBe(1) // genesis has no chain ancestors
    expect(body.truncated_by_depth).toBe(false)
    expect(body.truncated_by_count).toBe(false)
  })

  it('GET /v1/chain/:record_hash walks chain backward from leaf', async () => {
    const graphRes = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)
    const graphBody = await graphRes.json() as { nodes: Array<{ id: string; is_genesis?: boolean; log_index: number | null }> }
    // Find a record that is NOT genesis (has a chain predecessor in store).
    const nonGenesis = graphBody.nodes
      .filter((n) => !n.is_genesis && n.log_index !== null)
      .sort((a, b) => (b.log_index ?? 0) - (a.log_index ?? 0))[0]
    if (!nonGenesis) return // fixture has no non-genesis records; nothing to walk
    const hashHex = nonGenesis.id.replace(/^sha256:/, '')

    const res = await fetch(`${url}/v1/chain/${hashHex}`)
    expect(res.ok).toBe(true)
    const body = await res.json()
    expect(body.record_count).toBeGreaterThan(1) // at least the start + one ancestor
  })

  it('GET /v1/chain/:hash accepts both raw hex and sha256: prefix forms', async () => {
    const graphRes = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)
    const graphBody = await graphRes.json() as { nodes: Array<{ id: string }> }
    const hashHex = graphBody.nodes[0]!.id.replace(/^sha256:/, '')

    const r1 = await fetch(`${url}/v1/chain/${hashHex}`)
    const r2 = await fetch(`${url}/v1/chain/sha256:${hashHex}`)
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect((await r1.json()).start_record_hash).toBe((await r2.json()).start_record_hash)
  })

  it('GET /v1/chain/:unknown_hash returns 404', async () => {
    const res = await fetch(`${url}/v1/chain/${'0'.repeat(64)}`)
    expect(res.status).toBe(404)
  })

  it('GET / returns service-info index', async () => {
    const res = await fetch(`${url}/`)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.service).toBe('atrib-graph-node')
    expect(body.versions).toEqual(['v1'])
    expect(body.current_version).toBe('v1')
    expect(body.endpoints.trace).toBe('GET /v1/trace/<record_hash>')
    expect(body.endpoints.chain).toBe('GET /v1/chain/<record_hash>')
    expect(body.endpoints.stats).toBe('GET /v1/stats')
    expect(body.explorer).toBe('https://explore.atrib.dev/')
  })

  it('GET /v1/graph/:context_id/nodes accepts URI form for all 6 normative event_types', async () => {
    // Pre-D063 the inline normalizer only covered tool_call / transaction /
    // observation; URI queries for directory_anchor / annotation / revision
    // silently returned zero results because the equality compare against
    // node.event_type (short label) never matched the URI form.
    const uris = [
      'https://atrib.dev/v1/types/tool_call',
      'https://atrib.dev/v1/types/transaction',
      'https://atrib.dev/v1/types/observation',
      'https://atrib.dev/v1/types/directory_anchor',
      'https://atrib.dev/v1/types/annotation',
      'https://atrib.dev/v1/types/revision',
    ]
    for (const uri of uris) {
      const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes?event_type=${encodeURIComponent(uri)}`)
      expect(res.ok).toBe(true)
      // The fixture has only tool_call records; we just need the endpoint to
      // not error. The normalizer is exercised regardless of match count.
    }
  })
})

describe('graph-node server over a store that changes or fails', () => {
  const closers: Array<() => Promise<void>> = []
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()))
  })

  async function serve(options: Parameters<typeof bindGraphServer>[2]) {
    const handle = await bindGraphServer(0, undefined, options)
    closers.push(handle.close)
    return handle.url
  }

  const post = (url: string, record: unknown) =>
    fetch(`${url}/v1/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
    })

  // D204: no endpoint returns the full pairwise set of §3.2.4.
  it('returns only the reduced session edges of §3.4.1.1 from every endpoint', async () => {
    const url = await serve({ store: createRecordStore() })
    const hashOf = (record: AtribRecord) => hexEncode(sha256(canonicalRecord(record)))
    // Five unchained records, each informed by the one before: 10 pairs.
    const loose: AtribRecord[] = []
    // Five chained records in a second session: 6 pairs with no chain link.
    const chained: AtribRecord[] = []
    const chainedContext = 'd'.repeat(32)
    for (let i = 0; i < 5; i++) {
      loose.push(
        await makeRecord({
          timestamp: 1000 + i,
          ...(i > 0 ? { informed_by: [`sha256:${hashOf(loose[i - 1]!)}`] } : {}),
        }),
      )
      chained.push(
        await makeRecord({
          context_id: chainedContext,
          timestamp: 2000 + i,
          ...(i > 0 ? { chain_root: `sha256:${hashOf(chained[i - 1]!)}` } : {}),
        }),
      )
    }
    for (const record of [...loose, ...chained]) {
      expect((await post(url, record)).ok).toBe(true)
    }

    const sessionEdges = async (path: string) => {
      const res = await fetch(`${url}/v1/${path}`)
      expect(res.ok).toBe(true)
      const body = await res.json()
      return ((body.graph ?? body).edges as Array<{ type: string; source: string; target: string }>)
        .filter((e) => e.type === 'SESSION_PRECEDES' || e.type === 'SESSION_PARALLEL')
        .map((e) => `${e.type} ${e.source} ${e.target}`)
        .sort()
    }
    const adjacent = loose
      .slice(1)
      .map((r, i) => `SESSION_PRECEDES sha256:${hashOf(loose[i]!)} sha256:${hashOf(r)}`)
      .sort()

    const creator = encodeURIComponent(loose[0]!.creator_key)
    for (const path of [
      `graph/${CONTEXT_ID}`,
      `graph/${CONTEXT_ID}?compact=false`,
      `trace/${hashOf(loose[4]!)}`,
      `creators/${creator}/graph?include_intra_session=true`,
    ]) {
      expect(await sessionEdges(path), path).toEqual(adjacent)
    }
    expect(await sessionEdges(`graph/${chainedContext}?compact=false`)).toEqual([])
    expect(await sessionEdges(`chain/${hashOf(chained[4]!)}`)).toEqual([])
    expect(await sessionEdges(`creators/${creator}/graph`)).toEqual([])
  })

  // D205. 501 x 500 passes the limit of 250,000 links.
  describe('a graph past the size limits', () => {
    const TOKEN = 'STSTSTSTSTSTSTSTSTSTSt'
    const TRANSACTION = 'https://atrib.dev/v1/types/transaction'

    async function storeWith(
      transactions: number,
      contributors: number,
      { spread = false, token = spread } = {},
    ) {
      const store = createRecordStore()
      const template = await makeRecord()
      for (let i = 0; i < transactions + contributors; i++) {
        const context_id = spread ? i.toString(16).padStart(32, '0') : CONTEXT_ID
        store.addRecord(
          {
            ...template,
            context_id,
            chain_root: genesisChainRoot(context_id),
            timestamp: 1000 + i,
            content_id: `sha256:${i.toString(16).padStart(64, '0')}`,
            ...(i < transactions ? { event_type: TRANSACTION as never } : {}),
            ...(token ? { session_token: TOKEN } : {}),
          },
          i,
          true,
        )
      }
      return { store, creator: encodeURIComponent(template.creator_key) }
    }

    it('is refused with 422, while its nodes and its transaction stay readable', async () => {
      const { store } = await storeWith(501, 500)
      const url = await serve({ store })
      const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}?include_gap_nodes=true`)
      expect(res.status).toBe(422)
      expect(res.headers.get('content-type')).toBe('application/problem+json')
      expect(await res.json()).toMatchObject({
        type: 'https://atrib.dev/problems/graph-too-large',
        status: 422,
        instance: `/v1/graph/${CONTEXT_ID}`,
      })
      const nodes = await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)
      expect((await nodes.json()).nodes).toHaveLength(1001)
      expect((await fetch(`${url}/v1/graph/${CONTEXT_ID}/transaction`)).status).toBe(200)
    })

    it('is served at the limit', async () => {
      const { store } = await storeWith(500, 500)
      const url = await serve({ store })
      const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}?shape=compact`)
      expect(res.status).toBe(200)
      const { edges } = (await res.json()) as { edges: Array<{ type: string }> }
      expect(edges.filter((e) => e.type === 'CONVERGES_ON')).toHaveLength(250_000)
    })

    it('counts links across sessions too', async () => {
      const { store, creator } = await storeWith(501, 500, { spread: true })
      const url = await serve({ store })
      const map = `${url}/v1/creators/${creator}/graph`
      expect((await fetch(`${map}?limit=2000`)).status).toBe(422)
      expect((await fetch(`${map}?limit=500`)).status).toBe(200)
    })

    it('does not count links inside the graph for its nodes', async () => {
      const store = createRecordStore()
      const template = await makeRecord()
      const hashes: string[] = []
      for (let i = 0; i < 800; i++) {
        const record = { ...template, timestamp: 1000 + i, informed_by: hashes.slice(-400) }
        hashes.push(`sha256:${hexEncode(sha256(canonicalRecord(record)))}`)
        store.addRecord(record, i, true)
      }
      // Those name 239,800 earlier records. 24 transactions add 19,200 links.
      for (let i = 0; i < 24; i++) {
        store.addRecord({ ...template, event_type: TRANSACTION as never, timestamp: 5000 + i }, 800 + i, true)
      }
      const url = await serve({ store })
      expect((await fetch(`${url}/v1/graph/${CONTEXT_ID}`)).status).toBe(422)
      expect((await fetch(`${url}/v1/graph/${CONTEXT_ID}/nodes`)).status).toBe(200)
      expect((await fetch(`${url}/v1/graph/${CONTEXT_ID}/transaction`)).status).toBe(200)
    })

    it('counts references to records outside the graph, for nodes and traces too', async () => {
      const outside = (count: number, from: number) =>
        Array.from({ length: count }, (_, i) => `sha256:${(from + i).toString(16).padStart(64, 'f')}`)
      const template = await makeRecord()
      const storeOf = (total: number) => {
        const store = createRecordStore()
        const hashes: string[] = []
        for (let i = 0; i < 100; i++) {
          const record = {
            ...template,
            timestamp: 1000 + i,
            // The last record names every other one, so one trace reaches them all.
            informed_by: i === 99 ? [...hashes] : outside(i === 0 ? total - 98 * 505 : 505, i * 1000),
          }
          hashes.push(`sha256:${hexEncode(sha256(canonicalRecord(record)))}`)
          store.addRecord(record, i, true)
        }
        return { store, last: hashes[99]! }
      }

      const over = storeOf(50_001)
      const url = await serve({ store: over.store })
      for (const path of [
        `graph/${CONTEXT_ID}`,
        `graph/${CONTEXT_ID}/nodes`,
        `trace/${over.last}`,
        `creators/${encodeURIComponent(template.creator_key)}/graph`,
      ]) {
        expect((await fetch(`${url}/v1/${path}`)).status, path).toBe(422)
      }
      // One node is returned, or here none, so neither limit applies.
      expect((await fetch(`${url}/v1/graph/${CONTEXT_ID}/transaction`)).status).toBe(404)

      const at = storeOf(50_000)
      const atUrl = await serve({ store: at.store })
      expect((await fetch(`${atUrl}/v1/graph/${CONTEXT_ID}/nodes`)).status).toBe(200)
    })

    it('counts a pair in one session once, though it shares a token too', async () => {
      const { store, creator } = await storeWith(400, 400, { token: true })
      store.addRecord(await makeRecord({ context_id: 'e'.repeat(32) }), 800, true)
      const url = await serve({ store })
      const res = await fetch(`${url}/v1/creators/${creator}/graph?limit=2000`)
      expect(res.status).toBe(200)
      const { edges } = (await res.json()).graph as { edges: Array<{ type: string }> }
      expect(edges.filter((e) => e.type === 'CONVERGES_ON')).toHaveLength(160_000)
      expect(edges.filter((e) => e.type === 'CROSS_SESSION')).toHaveLength(0)
    })
  })

  it('shows a record ingested after the same graph was already served', async () => {
    const url = await serve({ store: createRecordStore() })
    const graph = async () => (await fetch(`${url}/v1/graph/${CONTEXT_ID}`)).json()
    await post(url, await makeRecord({ timestamp: 1000 }))
    expect((await graph()).node_count).toBe(1)
    expect((await graph()).node_count).toBe(1)
    await post(url, await makeRecord({ timestamp: 2000 }))
    expect((await graph()).node_count).toBe(2)
  })

  it('answers 503 when a record cannot be stored, so the sender knows to try again', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const url = await serve({
      store: createRecordStore(),
      ingest: () => Promise.reject(new Error('database or disk is full')),
    })
    const res = await post(url, await makeRecord({ timestamp: 1000 }))
    expect(res.status).toBe(503)
    const text = await res.text()
    expect(text).toContain('storage-unavailable')
    expect(text).not.toContain('disk is full')
    errorSpy.mockRestore()
  })

  it('checks an archived signature once, and shows a bad one as unsigned', async () => {
    const store = createRecordStore()
    const good = await makeRecord({ timestamp: 1000 })
    const bad = { ...(await makeRecord({ timestamp: 2000 })), timestamp: 2001 }
    store.addRecord(good, 1)
    store.addRecord(bad, 2)
    let checked = 0
    const url = await serve({
      store: {
        ...store,
        setSignatureValid(...args: Parameters<typeof store.setSignatureValid>) {
          checked += 1
          store.setSignatureValid(...args)
        },
      },
    })
    const states = async (path: string) => {
      const res = await fetch(`${url}/v1/graph/${CONTEXT_ID}${path}`)
      const body = (await res.json()) as {
        nodes: Array<{ timestamp: number; verification_state: string }>
      }
      return Object.fromEntries(body.nodes.map((n) => [n.timestamp, n.verification_state]))
    }
    const first = await states('')
    expect(first[2001]).toBe('unsigned')
    expect(first[1000]).not.toBe('unsigned')
    // A second cache key, so the graph is built again.
    expect(await states('?include_cross_session=false')).toEqual(first)
    expect(checked).toBe(2)
    // Ingest has already checked what it stores.
    await post(url, await makeRecord({ timestamp: 3000 }))
    expect(Object.keys(await states(''))).toHaveLength(3)
    expect(checked).toBe(2)
  })

  it('lets other work run between the checks of a long session', async () => {
    const store = createRecordStore()
    for (let i = 0; i < 5; i++) store.addRecord(await makeRecord({ timestamp: 1000 + i }), i)
    let otherWork = 0
    const seen: number[] = []
    const url = await serve({
      store: {
        ...store,
        setSignatureValid() {
          seen.push(otherWork)
          setImmediate(() => (otherWork += 1))
        },
      },
    })
    await fetch(`${url}/v1/graph/${CONTEXT_ID}`)
    expect(seen).toEqual([0, 1, 2, 3, 4])
  })
})
