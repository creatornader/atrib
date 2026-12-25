// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from 'vitest'
import { buildGraph } from '../src/graph-builder.js'
import {
  base64urlEncode,
  signRecord,
  getPublicKey,
  canonicalRecord,
  sha256,
  hexEncode,
  genesisChainRoot,
} from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'

const TEST_KEY = new Uint8Array(32).fill(42)
const CONTEXT_ID = 'a'.repeat(32)

async function makeRecord(overrides: Partial<{
  context_id: string
  chain_root: string
  event_type: string
  timestamp: number
  session_token: string
  content_id: string
  informed_by: string[]
  provenance_token: string
  annotates: string
  revises: string
}> = {}) {
  const pk = await getPublicKey(TEST_KEY)
  // JCS sorts keys lexicographically. `annotates` (a) sorts before
  // `chain_root` (c), so when present it must appear earlier in the
  // object literal we hand to signRecord. `revises` (r) sorts after
  // `provenance_token` (p) and before `session_token` (s).
  const record = {
    spec_version: 'atrib/1.0' as const,
    ...(overrides.annotates ? { annotates: overrides.annotates } : {}),
    content_id: overrides.content_id ?? `sha256:${'c'.repeat(64)}`,
    creator_key: base64urlEncode(pk),
    chain_root: overrides.chain_root ?? genesisChainRoot(overrides.context_id ?? CONTEXT_ID),
    event_type: overrides.event_type ?? 'https://atrib.dev/v1/types/tool_call',
    context_id: overrides.context_id ?? CONTEXT_ID,
    timestamp: overrides.timestamp ?? Date.now(),
    signature: '',
    ...(overrides.informed_by ? { informed_by: overrides.informed_by } : {}),
    ...(overrides.provenance_token ? { provenance_token: overrides.provenance_token } : {}),
    ...(overrides.revises ? { revises: overrides.revises } : {}),
    ...(overrides.session_token ? { session_token: overrides.session_token } : {}),
  }
  return signRecord(record, TEST_KEY)
}

describe('buildGraph (section 3.2.4)', () => {
  it('orders content-id-less statements deterministically without changing edges', async () => {
    const original = await makeRecord({ timestamp: 1000 })
    const { content_id: _contentId, ...base } = original
    const first = await signRecord(
      { ...base, event_type: 'https://atrib.dev/evidence/v1/request' },
      TEST_KEY,
    )
    const second = await signRecord(
      { ...base, event_type: 'https://atrib.dev/evidence/v1/outcome' },
      TEST_KEY,
    )
    const forward = await buildGraph([first, second])
    const reverse = await buildGraph([second, first])
    expect(forward.nodes.map((node) => node.id)).toEqual(reverse.nodes.map((node) => node.id))
    expect(forward.edges).toEqual(reverse.edges)
    expect(forward.edge_count).toBe(1)
    expect(forward.edges[0]?.type).toBe('SESSION_PARALLEL')
  })

  it('builds a single-node graph for a genesis record', async () => {
    const record = await makeRecord()
    const graph = await buildGraph([record])

    expect(graph.spec_version).toBe('atrib/1.0')
    expect(graph.node_count).toBe(1)
    expect(graph.edge_count).toBe(0)
    expect(graph.nodes[0]!.is_genesis).toBe(true)
    expect(graph.nodes[0]!.verification_state).toBe('signature_valid')
  })

  it('creates CHAIN_PRECEDES edge for chained records', async () => {
    const r1 = await makeRecord({ timestamp: 1000 })
    const r1Hash = hexEncode(sha256(canonicalRecord(r1)))
    const r2 = await makeRecord({
      chain_root: `sha256:${r1Hash}`,
      timestamp: 2000,
      content_id: `sha256:${'d'.repeat(64)}`,
    })

    const graph = await buildGraph([r1, r2])
    expect(graph.node_count).toBe(2)

    const chainEdges = graph.edges.filter((e) => e.type === 'CHAIN_PRECEDES')
    expect(chainEdges).toHaveLength(1)
    expect(chainEdges[0]!.directed).toBe(true)
  })

  it('creates SESSION_PRECEDES for same-context non-chained records', async () => {
    const r1 = await makeRecord({ timestamp: 1000, content_id: `sha256:${'e'.repeat(64)}` })
    const r2 = await makeRecord({ timestamp: 2000, content_id: `sha256:${'f'.repeat(64)}` })

    const graph = await buildGraph([r1, r2])
    const sessionEdges = graph.edges.filter((e) => e.type === 'SESSION_PRECEDES')
    expect(sessionEdges.length).toBeGreaterThanOrEqual(1)
  })

  it('creates CONVERGES_ON edges to transaction nodes', async () => {
    const r1 = await makeRecord({ timestamp: 1000, content_id: `sha256:${'e'.repeat(64)}` })
    const tx = await makeRecord({
      event_type: 'https://atrib.dev/v1/types/transaction',
      timestamp: 3000,
      content_id: `sha256:${'g'.repeat(64)}`,
    })

    const graph = await buildGraph([r1, tx])
    const convergesEdges = graph.edges.filter((e) => e.type === 'CONVERGES_ON')
    expect(convergesEdges).toHaveLength(1)
    expect(graph.has_transaction).toBe(true)
  })

  it('derives no edge from a reference that names no record', async () => {
    const base = await makeRecord({ timestamp: 1000 })
    const long = 'a'.repeat(1000)
    const records = [
      { ...base, informed_by: [`sha256:${long}`, 'sha256:'] },
      { ...base, timestamp: 1001, provenance_token: long },
      {
        ...base,
        timestamp: 1002,
        event_type: 'https://atrib.dev/v1/types/annotation',
        annotates: `sha256:${long}`,
      },
      {
        ...base,
        timestamp: 1003,
        event_type: 'https://atrib.dev/v1/types/revision',
        revises: `sha256:${long}`,
      },
    ] as AtribRecord[]
    const graph = await buildGraph(records, [], { compactIntraSessionEdges: true })
    expect(graph.nodes).toHaveLength(4)
    expect(new Set(graph.edges.map((e) => e.type))).toEqual(new Set(['SESSION_PRECEDES']))
  })

  it('creates SESSION_PARALLEL for same-context records with identical timestamps', async () => {
    // Same context_id, same timestamp, no chain link. §3.2.4 step 2 places
    // SESSION_PRECEDES only when one timestamp strictly precedes the other.
    // When timestamps are equal, the pair must remain unordered → SESSION_PARALLEL.
    const r1 = await makeRecord({ timestamp: 5000, content_id: `sha256:${'p'.repeat(64)}` })
    const r2 = await makeRecord({ timestamp: 5000, content_id: `sha256:${'q'.repeat(64)}` })

    const graph = await buildGraph([r1, r2])
    expect(graph.node_count).toBe(2)

    const sessionPrecedes = graph.edges.filter((e) => e.type === 'SESSION_PRECEDES')
    expect(sessionPrecedes).toHaveLength(0)

    const parallels = graph.edges.filter((e) => e.type === 'SESSION_PARALLEL')
    expect(parallels).toHaveLength(1)
    expect(parallels[0]!.directed).toBe(false)
  })

  it('creates CROSS_SESSION edge when transaction session_token matches a tool_call in another context', async () => {
    // Two distinct sessions linked by recommendation_token. CTX_1 has a tool
    // call carrying session_token; CTX_2 has the matching transaction. §3.2.4
    // step 5 must emit a directed CROSS_SESSION edge from the foreign tool
    // call to the transaction.
    const TOKEN = 'cross-session-token-test'
    const FOREIGN_CTX = 'b'.repeat(32)

    const foreignCall = await makeRecord({
      context_id: FOREIGN_CTX,
      timestamp: 1000,
      session_token: TOKEN,
      content_id: `sha256:${'r'.repeat(64)}`,
    })
    const localCall = await makeRecord({
      context_id: CONTEXT_ID,
      timestamp: 2000,
      session_token: TOKEN,
      content_id: `sha256:${'s'.repeat(64)}`,
    })
    const tx = await makeRecord({
      context_id: CONTEXT_ID,
      event_type: 'https://atrib.dev/v1/types/transaction',
      timestamp: 3000,
      session_token: TOKEN,
      content_id: `sha256:${'t'.repeat(64)}`,
    })

    const graph = await buildGraph([foreignCall, localCall, tx])
    const crossEdges = graph.edges.filter((e) => e.type === 'CROSS_SESSION')
    expect(crossEdges).toHaveLength(1)
    expect(crossEdges[0]!.directed).toBe(true)

    // Source must be the foreign-context tool_call; target must be the
    // in-context transaction.
    const txHash = hexEncode(sha256(canonicalRecord(tx)))
    const foreignHash = hexEncode(sha256(canonicalRecord(foreignCall)))
    expect(crossEdges[0]!.source).toBe(`sha256:${foreignHash}`)
    expect(crossEdges[0]!.target).toBe(`sha256:${txHash}`)
  })

  it('omits CROSS_SESSION when includeCrossSession is false', async () => {
    const TOKEN = 'token-skipped'
    const FOREIGN_CTX = 'c'.repeat(32)
    const foreign = await makeRecord({
      context_id: FOREIGN_CTX,
      timestamp: 1000,
      session_token: TOKEN,
      content_id: `sha256:${'u'.repeat(64)}`,
    })
    const tx = await makeRecord({
      event_type: 'https://atrib.dev/v1/types/transaction',
      timestamp: 2000,
      session_token: TOKEN,
      content_id: `sha256:${'v'.repeat(64)}`,
    })
    const graph = await buildGraph([foreign, tx], [], { includeCrossSession: false })
    expect(graph.edges.filter((e) => e.type === 'CROSS_SESSION')).toHaveLength(0)
  })

  it('includes gap nodes when requested', async () => {
    const record = await makeRecord()
    const gapNode = {
      type: 'gap_node' as const,
      tool_url: 'https://example.com',
      tool_name: 'search',
      context_id: CONTEXT_ID,
      timestamp: Date.now(),
      signed: false as const,
    }

    const graph = await buildGraph([record], [gapNode])
    expect(graph.node_count).toBe(2)

    const gap = graph.nodes.find((n) => n.event_type === 'gap_node')
    expect(gap).toBeDefined()
    expect(gap!.verification_state).toBe('unsigned')
    expect(gap!.id).toMatch(/^gap:/)
  })

  it('excludes gap nodes when include_gap_nodes is false', async () => {
    const record = await makeRecord()
    const gapNode = {
      type: 'gap_node' as const,
      tool_url: 'https://example.com',
      tool_name: 'search',
      context_id: CONTEXT_ID,
      timestamp: Date.now(),
      signed: false as const,
    }

    const graph = await buildGraph([record], [gapNode], { includeGapNodes: false })
    expect(graph.node_count).toBe(1)
  })

  it('produces deterministic output for identical input', async () => {
    const r1 = await makeRecord({ timestamp: 1000, content_id: `sha256:${'h'.repeat(64)}` })
    const r2 = await makeRecord({ timestamp: 2000, content_id: `sha256:${'i'.repeat(64)}` })

    const g1 = await buildGraph([r1, r2])
    const g2 = await buildGraph([r2, r1]) // reversed input order

    // Node IDs should match (deterministic hashing)
    const ids1 = g1.nodes.map((n) => n.id).sort()
    const ids2 = g2.nodes.map((n) => n.id).sort()
    expect(ids1).toEqual(ids2)

    // Edge sets should match
    const edgeKey = (e: { type: string; source: string; target: string }) =>
      `${e.type}:${e.source}->${e.target}`
    const edges1 = g1.edges.map(edgeKey).sort()
    const edges2 = g2.edges.map(edgeKey).sort()
    expect(edges1).toEqual(edges2)
  })

  // ───────────────────────────────────────────────────────────────────────
  // Step 6: INFORMED_BY (D041, spec §3.2.4)
  // ───────────────────────────────────────────────────────────────────────

  describe('INFORMED_BY edges (D041, §3.2.4 step 6)', () => {
    it('creates INFORMED_BY edge when target record exists in resolved set', async () => {
      const upstream = await makeRecord({
        timestamp: 1000,
        content_id: `sha256:${'1'.repeat(64)}`,
      })
      const upstreamHash = hexEncode(sha256(canonicalRecord(upstream)))
      const consumer = await makeRecord({
        timestamp: 2000,
        content_id: `sha256:${'2'.repeat(64)}`,
        informed_by: [`sha256:${upstreamHash}`],
      })

      const graph = await buildGraph([upstream, consumer])
      const informedEdges = graph.edges.filter((e) => e.type === 'INFORMED_BY')
      expect(informedEdges).toHaveLength(1)
      expect(informedEdges[0]!.source).toBe(`sha256:${hexEncode(sha256(canonicalRecord(consumer)))}`)
      expect(informedEdges[0]!.target).toBe(`sha256:${upstreamHash}`)
      expect(informedEdges[0]!.directed).toBe(true)
      expect(informedEdges[0]!.dangling).toBeUndefined()
    })

    it('creates dangling INFORMED_BY edge to synthetic node when target missing', async () => {
      const consumer = await makeRecord({
        timestamp: 1000,
        informed_by: [`sha256:${'9'.repeat(64)}`], // hash that does not exist
      })

      const graph = await buildGraph([consumer])
      const informedEdges = graph.edges.filter((e) => e.type === 'INFORMED_BY')
      expect(informedEdges).toHaveLength(1)
      expect(informedEdges[0]!.dangling).toBe(true)
      expect(informedEdges[0]!.target).toMatch(/^dangling:sha256:9{64}$/)

      // The synthetic dangling node was added to the nodes list
      const danglingNode = graph.nodes.find((n) => n.id === informedEdges[0]!.target)
      expect(danglingNode).toBeDefined()
      expect(danglingNode!.event_type).toBe('dangling_node')
    })

    it('classifies an out-of-scope INFORMED_BY target as external when the resolver finds it', async () => {
      const upstream = await makeRecord({
        context_id: 'b'.repeat(32),
        timestamp: 1000,
        content_id: `sha256:${'3'.repeat(64)}`,
      })
      const upstreamHash = hexEncode(sha256(canonicalRecord(upstream)))
      const consumer = await makeRecord({
        context_id: CONTEXT_ID,
        timestamp: 2000,
        content_id: `sha256:${'4'.repeat(64)}`,
        informed_by: [`sha256:${upstreamHash}`],
      })

      const graph = await buildGraph([consumer], [], {
        resolveRecordReference: (hash) => hash === upstreamHash
          ? {
              record_hash: `sha256:${upstreamHash}`,
              event_type: 'tool_call',
              event_type_uri: upstream.event_type,
              creator_key: upstream.creator_key,
              context_id: upstream.context_id,
              timestamp: upstream.timestamp,
              log_index: 42,
            }
          : null,
      })

      const edge = graph.edges.find((e) => e.type === 'INFORMED_BY')!
      expect(edge.dangling).toBe(true)
      expect(edge.reference_status).toBe('external')
      expect(edge.reference_hash).toBe(`sha256:${upstreamHash}`)
      expect(edge.reference_context_id).toBe(upstream.context_id)
      expect(edge.reference_event_type).toBe('tool_call')
      expect(edge.reference_log_index).toBe(42)
      expect(edge.reason).toBe('target_out_of_scope')

      const placeholder = graph.nodes.find((n) => n.id === edge.target)!
      expect(placeholder.event_type).toBe('dangling_node')
      expect(placeholder.reference_status).toBe('external')
      expect(placeholder.reference_hash).toBe(`sha256:${upstreamHash}`)
      expect(placeholder.context_id).toBe(upstream.context_id)
      expect(placeholder.log_index).toBe(42)
    })

    it('classifies an unresolved INFORMED_BY target as missing when the resolver cannot find it', async () => {
      const missing = `sha256:${'9'.repeat(64)}`
      const consumer = await makeRecord({
        timestamp: 1000,
        informed_by: [missing],
      })

      const graph = await buildGraph([consumer], [], {
        resolveRecordReference: () => null,
      })

      const edge = graph.edges.find((e) => e.type === 'INFORMED_BY')!
      expect(edge.dangling).toBe(true)
      expect(edge.reference_status).toBe('missing')
      expect(edge.reference_hash).toBe(missing)
      expect(edge.reason).toBe('target_not_found')
      const placeholder = graph.nodes.find((n) => n.id === edge.target)!
      expect(placeholder.reference_status).toBe('missing')
    })

    it('emits one INFORMED_BY edge per entry in the array (multi-source)', async () => {
      const u1 = await makeRecord({ timestamp: 1000, content_id: `sha256:${'a'.repeat(64)}` })
      const u2 = await makeRecord({ timestamp: 1500, content_id: `sha256:${'b'.repeat(64)}` })
      const u1Hash = hexEncode(sha256(canonicalRecord(u1)))
      const u2Hash = hexEncode(sha256(canonicalRecord(u2)))
      const consumer = await makeRecord({
        timestamp: 2000,
        content_id: `sha256:${'d'.repeat(64)}`,
        informed_by: [`sha256:${u1Hash}`, `sha256:${u2Hash}`],
      })

      const graph = await buildGraph([u1, u2, consumer])
      const informedEdges = graph.edges.filter((e) => e.type === 'INFORMED_BY')
      expect(informedEdges).toHaveLength(2)
      const targets = informedEdges.map((e) => e.target).sort()
      expect(targets).toEqual([`sha256:${u1Hash}`, `sha256:${u2Hash}`].sort())
    })

    it('creates INFORMED_BY edges across creator_keys and context_ids (cross-repo case)', async () => {
      // The Loop 5 motivation: an emission in one context_id references an
      // upstream record in a different context_id (and conceptually a
      // different signer). The graph layer derives the edge regardless of
      // whether they share creator_key or context_id.
      const upstream = await makeRecord({
        context_id: 'a'.repeat(32),
        timestamp: 1000,
        content_id: `sha256:${'5'.repeat(64)}`,
      })
      const upstreamHash = hexEncode(sha256(canonicalRecord(upstream)))
      const consumer = await makeRecord({
        context_id: 'b'.repeat(32),
        timestamp: 2000,
        content_id: `sha256:${'6'.repeat(64)}`,
        informed_by: [`sha256:${upstreamHash}`],
      })

      const graph = await buildGraph([upstream, consumer])
      const informedEdges = graph.edges.filter((e) => e.type === 'INFORMED_BY')
      expect(informedEdges).toHaveLength(1)
      expect(informedEdges[0]!.dangling).toBeUndefined()
    })
  })

  // ───────────────────────────────────────────────────────────────────────
  // Step 7: PROVENANCE_OF (D044, spec §3.2.4)
  // ───────────────────────────────────────────────────────────────────────

  describe('PROVENANCE_OF edges (D044, §3.2.4 step 7)', () => {
    it('creates PROVENANCE_OF edge when token resolves to upstream in different context_id', async () => {
      const upstream = await makeRecord({
        context_id: 'a'.repeat(32),
        timestamp: 1000,
        content_id: `sha256:${'7'.repeat(64)}`,
      })
      const upstreamBytes = sha256(canonicalRecord(upstream))
      const provToken = base64urlEncode(upstreamBytes.slice(0, 16))

      const descendant = await makeRecord({
        context_id: 'b'.repeat(32),
        timestamp: 2000,
        content_id: `sha256:${'8'.repeat(64)}`,
        provenance_token: provToken,
      })

      const graph = await buildGraph([upstream, descendant])
      const provEdges = graph.edges.filter((e) => e.type === 'PROVENANCE_OF')
      expect(provEdges).toHaveLength(1)
      expect(provEdges[0]!.source).toBe(`sha256:${hexEncode(sha256(canonicalRecord(descendant)))}`)
      expect(provEdges[0]!.target).toBe(`sha256:${hexEncode(upstreamBytes)}`)
      expect(provEdges[0]!.directed).toBe(true)
      expect(provEdges[0]!.dangling).toBeUndefined()
    })

    it('creates dangling PROVENANCE_OF edge with reason when token does not resolve', async () => {
      const descendant = await makeRecord({
        context_id: 'b'.repeat(32),
        timestamp: 1000,
        provenance_token: 'AAAAAAAAAAAAAAAAAAAAAA', // 22 base64url chars = 16 random bytes
      })

      const graph = await buildGraph([descendant])
      const provEdges = graph.edges.filter((e) => e.type === 'PROVENANCE_OF')
      expect(provEdges).toHaveLength(1)
      expect(provEdges[0]!.dangling).toBe(true)
      expect(provEdges[0]!.reason).toBe('no_token_source_in_record_set')
      const danglingNode = graph.nodes.find((n) => n.id === provEdges[0]!.target)
      expect(danglingNode!.event_type).toBe('dangling_node')
    })

    it('does NOT create PROVENANCE_OF when upstream is in the same context_id', async () => {
      // Spec invariant: PROVENANCE_OF targets must differ in context_id.
      // If a record references its own session as the anchor, that is an
      // intra-session relationship covered by CHAIN_PRECEDES, not provenance.
      const upstream = await makeRecord({
        context_id: 'c'.repeat(32),
        timestamp: 1000,
        content_id: `sha256:${'a'.repeat(64)}`,
      })
      const upstreamToken = base64urlEncode(sha256(canonicalRecord(upstream)).slice(0, 16))
      const descendant = await makeRecord({
        context_id: 'c'.repeat(32), // SAME context_id
        timestamp: 2000,
        content_id: `sha256:${'b'.repeat(64)}`,
        provenance_token: upstreamToken,
      })

      const graph = await buildGraph([upstream, descendant])
      // No PROVENANCE_OF edge to the in-same-context upstream
      const resolvedProvEdges = graph.edges.filter(
        (e) => e.type === 'PROVENANCE_OF' && !e.dangling,
      )
      expect(resolvedProvEdges).toHaveLength(0)
      // Per spec, dangling edge IS still emitted (the agent's claim is visible)
      const danglingProvEdges = graph.edges.filter(
        (e) => e.type === 'PROVENANCE_OF' && e.dangling,
      )
      expect(danglingProvEdges).toHaveLength(1)
    })

    it('skips non-genesis records carrying provenance_token (malformed per §1.2.6)', async () => {
      // Validators MUST reject non-genesis records carrying provenance_token.
      // The graph layer follows suit: such records do not participate in
      // PROVENANCE_OF derivation. The middleware would normally never emit
      // such a record, but a malformed historical record could appear.
      const r1 = await makeRecord({
        context_id: 'a'.repeat(32),
        timestamp: 1000,
        content_id: `sha256:${'1'.repeat(64)}`,
      })
      const r1Hash = hexEncode(sha256(canonicalRecord(r1)))
      // r2 is non-genesis (chain_root -> r1) but ALSO carries provenance_token.
      const r2 = await makeRecord({
        context_id: 'a'.repeat(32),
        chain_root: `sha256:${r1Hash}`,
        timestamp: 2000,
        content_id: `sha256:${'2'.repeat(64)}`,
        provenance_token: 'BBBBBBBBBBBBBBBBBBBBBB',
      })

      const graph = await buildGraph([r1, r2])
      const provEdges = graph.edges.filter((e) => e.type === 'PROVENANCE_OF')
      expect(provEdges).toHaveLength(0) // skipped entirely
    })
  })

  // ───────────────────────────────────────────────────────────────────────
  // Step 8: ANNOTATES (D058, spec §3.2.4)
  // ───────────────────────────────────────────────────────────────────────

  describe('ANNOTATES edges (D058, §3.2.4 step 8)', () => {
    it('creates ANNOTATES edge when target record exists in resolved set', async () => {
      const target = await makeRecord({
        timestamp: 1000,
        content_id: `sha256:${'1'.repeat(64)}`,
      })
      const targetHash = hexEncode(sha256(canonicalRecord(target)))
      const annotation = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/annotation',
        timestamp: 2000,
        content_id: `sha256:${'2'.repeat(64)}`,
        annotates: `sha256:${targetHash}`,
      })

      const graph = await buildGraph([target, annotation])
      const annotateEdges = graph.edges.filter((e) => e.type === 'ANNOTATES')
      expect(annotateEdges).toHaveLength(1)
      expect(annotateEdges[0]!.source).toBe(`sha256:${hexEncode(sha256(canonicalRecord(annotation)))}`)
      expect(annotateEdges[0]!.target).toBe(`sha256:${targetHash}`)
      expect(annotateEdges[0]!.directed).toBe(true)
      expect(annotateEdges[0]!.dangling).toBeUndefined()
    })

    it('creates dangling ANNOTATES edge when target missing', async () => {
      const annotation = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/annotation',
        timestamp: 1000,
        annotates: `sha256:${'9'.repeat(64)}`,
      })

      const graph = await buildGraph([annotation])
      const annotateEdges = graph.edges.filter((e) => e.type === 'ANNOTATES')
      expect(annotateEdges).toHaveLength(1)
      expect(annotateEdges[0]!.dangling).toBe(true)
      expect(annotateEdges[0]!.target).toMatch(/^dangling:sha256:9{64}$/)
    })

    it('does NOT derive ANNOTATES from non-annotation records carrying annotates field', async () => {
      // Validators MUST reject `annotates` on any event_type other than
      // annotation (per §1.2.8). The graph layer follows suit: such records
      // do not participate in ANNOTATES derivation. Tests defensive behavior
      // against malformed historical records.
      const target = await makeRecord({
        timestamp: 1000,
        content_id: `sha256:${'a'.repeat(64)}`,
      })
      const targetHash = hexEncode(sha256(canonicalRecord(target)))
      const malformed = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/tool_call', // NOT annotation
        timestamp: 2000,
        content_id: `sha256:${'b'.repeat(64)}`,
        annotates: `sha256:${targetHash}`, // illegal on non-annotation
      })

      const graph = await buildGraph([target, malformed])
      const annotateEdges = graph.edges.filter((e) => e.type === 'ANNOTATES')
      expect(annotateEdges).toHaveLength(0)
    })

    it('multiple annotations of the same target produce multiple edges', async () => {
      const target = await makeRecord({
        timestamp: 1000,
        content_id: `sha256:${'1'.repeat(64)}`,
      })
      const targetHash = hexEncode(sha256(canonicalRecord(target)))
      const ann1 = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/annotation',
        timestamp: 2000,
        content_id: `sha256:${'2'.repeat(64)}`,
        annotates: `sha256:${targetHash}`,
      })
      const ann2 = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/annotation',
        timestamp: 3000,
        content_id: `sha256:${'3'.repeat(64)}`,
        annotates: `sha256:${targetHash}`,
      })

      const graph = await buildGraph([target, ann1, ann2])
      const annotateEdges = graph.edges.filter((e) => e.type === 'ANNOTATES')
      expect(annotateEdges).toHaveLength(2)
    })
  })

  // ───────────────────────────────────────────────────────────────────────
  // Step 9: REVISES (D059, spec §3.2.4)
  // ───────────────────────────────────────────────────────────────────────

  describe('REVISES edges (D059, §3.2.4 step 9)', () => {
    it('creates REVISES edge when target record exists in resolved set', async () => {
      const predecessor = await makeRecord({
        timestamp: 1000,
        content_id: `sha256:${'1'.repeat(64)}`,
      })
      const predHash = hexEncode(sha256(canonicalRecord(predecessor)))
      const revision = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/revision',
        timestamp: 2000,
        content_id: `sha256:${'2'.repeat(64)}`,
        revises: `sha256:${predHash}`,
      })

      const graph = await buildGraph([predecessor, revision])
      const reviseEdges = graph.edges.filter((e) => e.type === 'REVISES')
      expect(reviseEdges).toHaveLength(1)
      expect(reviseEdges[0]!.source).toBe(`sha256:${hexEncode(sha256(canonicalRecord(revision)))}`)
      expect(reviseEdges[0]!.target).toBe(`sha256:${predHash}`)
      expect(reviseEdges[0]!.directed).toBe(true)
      expect(reviseEdges[0]!.dangling).toBeUndefined()
    })

    it('creates dangling REVISES edge when target missing', async () => {
      const revision = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/revision',
        timestamp: 1000,
        revises: `sha256:${'9'.repeat(64)}`,
      })

      const graph = await buildGraph([revision])
      const reviseEdges = graph.edges.filter((e) => e.type === 'REVISES')
      expect(reviseEdges).toHaveLength(1)
      expect(reviseEdges[0]!.dangling).toBe(true)
      expect(reviseEdges[0]!.target).toMatch(/^dangling:sha256:9{64}$/)
    })

    it('does NOT derive REVISES from non-revision records carrying revises field', async () => {
      // Validators MUST reject `revises` on any event_type other than
      // revision (per §1.2.9). Defensive guard against malformed records.
      const target = await makeRecord({
        timestamp: 1000,
        content_id: `sha256:${'a'.repeat(64)}`,
      })
      const targetHash = hexEncode(sha256(canonicalRecord(target)))
      const malformed = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/observation', // NOT revision
        timestamp: 2000,
        content_id: `sha256:${'b'.repeat(64)}`,
        revises: `sha256:${targetHash}`, // illegal on non-revision
      })

      const graph = await buildGraph([target, malformed])
      const reviseEdges = graph.edges.filter((e) => e.type === 'REVISES')
      expect(reviseEdges).toHaveLength(0)
    })

    it('multiple revisions of the same target produce a chain of edges', async () => {
      // A chain of mind-changes: P, then R1 revises P, then R2 revises R1.
      // The graph surfaces all of them; downstream consumers walk the chain.
      const p = await makeRecord({
        timestamp: 1000,
        content_id: `sha256:${'1'.repeat(64)}`,
      })
      const pHash = hexEncode(sha256(canonicalRecord(p)))
      const r1 = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/revision',
        timestamp: 2000,
        content_id: `sha256:${'2'.repeat(64)}`,
        revises: `sha256:${pHash}`,
      })
      const r1Hash = hexEncode(sha256(canonicalRecord(r1)))
      const r2 = await makeRecord({
        event_type: 'https://atrib.dev/v1/types/revision',
        timestamp: 3000,
        content_id: `sha256:${'3'.repeat(64)}`,
        revises: `sha256:${r1Hash}`,
      })

      const graph = await buildGraph([p, r1, r2])
      const reviseEdges = graph.edges.filter((e) => e.type === 'REVISES')
      expect(reviseEdges).toHaveLength(2)
      const targets = reviseEdges.map((e) => e.target).sort()
      expect(targets).toEqual([`sha256:${pHash}`, `sha256:${r1Hash}`].sort())
    })
  })

  // ───────────────────────────────────────────────────────────────────────
  // Regression guard: all 9 spec-mandated edge types are reachable
  // ───────────────────────────────────────────────────────────────────────

  it('regression: all 9 spec edge types are derivable from a complete fixture', async () => {
    // Constructs a fixture that exercises every step of §3.2.4. If any step
    // ever silently regresses to "implementation missing," this test fails.
    // The two cross-session edges (CROSS_SESSION via shared session_token,
    // PROVENANCE_OF via provenance_token) live in distinct context_ids.
    const sessionToken = 'STSTSTSTSTSTSTSTSTSTSt'

    // Session A: a tx, a related tool_call (CONVERGES_ON), and a chained successor
    const txA = await makeRecord({
      context_id: 'a'.repeat(32),
      event_type: 'https://atrib.dev/v1/types/transaction',
      timestamp: 1000,
      content_id: `sha256:${'1'.repeat(64)}`,
      session_token: sessionToken,
    })
    const toolA1 = await makeRecord({
      context_id: 'a'.repeat(32),
      timestamp: 1500,
      content_id: `sha256:${'2'.repeat(64)}`,
    })
    const toolA1Hash = hexEncode(sha256(canonicalRecord(toolA1)))
    const toolA2 = await makeRecord({
      context_id: 'a'.repeat(32),
      chain_root: `sha256:${toolA1Hash}`, // CHAIN_PRECEDES toolA1 -> toolA2
      timestamp: 2000,
      content_id: `sha256:${'3'.repeat(64)}`,
    })

    // Session B: a tool_call (with session_token to force CROSS_SESSION) and
    // a separate genesis record that anchors to session A via provenance_token.
    const toolB = await makeRecord({
      context_id: 'b'.repeat(32),
      timestamp: 3000,
      content_id: `sha256:${'4'.repeat(64)}`,
      session_token: sessionToken, // matches txA's session_token
      informed_by: [`sha256:${toolA1Hash}`], // INFORMED_BY toolB -> toolA1
    })
    const txAToken = base64urlEncode(sha256(canonicalRecord(txA)).slice(0, 16))
    const genB = await makeRecord({
      context_id: 'd'.repeat(32),
      timestamp: 4000,
      content_id: `sha256:${'5'.repeat(64)}`,
      provenance_token: txAToken, // PROVENANCE_OF genB -> txA
    })

    // Two records sharing context_id 'b' to force SESSION_PRECEDES + SESSION_PARALLEL
    const toolB2 = await makeRecord({
      context_id: 'b'.repeat(32),
      timestamp: 3500, // after toolB → SESSION_PRECEDES
      content_id: `sha256:${'6'.repeat(64)}`,
    })
    const toolB3 = await makeRecord({
      context_id: 'b'.repeat(32),
      timestamp: 3500, // SAME ts as toolB2 → SESSION_PARALLEL
      content_id: `sha256:${'7'.repeat(64)}`,
    })

    // Annotation pointing at txA exercises Step 8 (ANNOTATES, D058).
    const txAHash = hexEncode(sha256(canonicalRecord(txA)))
    const annotation = await makeRecord({
      context_id: 'e'.repeat(32),
      event_type: 'https://atrib.dev/v1/types/annotation',
      timestamp: 5000,
      content_id: `sha256:${'8'.repeat(64)}`,
      annotates: `sha256:${txAHash}`,
    })

    // Revision of toolA1 exercises Step 9 (REVISES, D059).
    const revision = await makeRecord({
      context_id: 'f'.repeat(32),
      event_type: 'https://atrib.dev/v1/types/revision',
      timestamp: 6000,
      content_id: `sha256:${'9'.repeat(64)}`,
      revises: `sha256:${toolA1Hash}`,
    })

    const graph = await buildGraph([txA, toolA1, toolA2, toolB, toolB2, toolB3, genB, annotation, revision])

    const present = new Set(graph.edges.map((e) => e.type))
    const expected: Array<typeof graph.edges[number]['type']> = [
      'CHAIN_PRECEDES',
      'SESSION_PRECEDES',
      'SESSION_PARALLEL',
      'CONVERGES_ON',
      'CROSS_SESSION',
      'INFORMED_BY',
      'PROVENANCE_OF',
      'ANNOTATES',
      'REVISES',
    ]
    for (const type of expected) {
      expect(present.has(type), `missing edge type: ${type}`).toBe(true)
    }
    expect(present.size).toBe(9) // exactly the 9 spec types, no others
  })

  // ───────────────────────────────────────────────────────────────────────
  // compactIntraSessionEdges: chain-component + adjacent-only optimization
  // ───────────────────────────────────────────────────────────────────────

  describe('compactIntraSessionEdges (intra-session edge compaction)', () => {
    const COMPACT_CTX = 'c'.repeat(32)

    async function buildLinearChain(n: number, startTs = 1000) {
      // Returns N records where each subsequent record's chain_root points at
      // its immediate predecessor's hash, forming one chain-connected
      // component within COMPACT_CTX.
      const records = [] as Awaited<ReturnType<typeof makeRecord>>[]
      const first = await makeRecord({
        context_id: COMPACT_CTX,
        timestamp: startTs,
        content_id: `sha256:${'a0'.padEnd(64, '0')}`,
      })
      records.push(first)
      let prevHash = hexEncode(sha256(canonicalRecord(first)))
      for (let i = 1; i < n; i++) {
        const r = await makeRecord({
          context_id: COMPACT_CTX,
          chain_root: `sha256:${prevHash}`,
          timestamp: startTs + i,
          content_id: `sha256:${('a' + i.toString().padStart(2, '0')).padEnd(64, '0')}`,
        })
        records.push(r)
        prevHash = hexEncode(sha256(canonicalRecord(r)))
      }
      return records
    }

    async function buildIsolatedGenesis(n: number, startTs = 1000) {
      // Returns N records all sharing COMPACT_CTX but each emitting its own
      // genesis chain_root (no chain links between them).
      const records = [] as Awaited<ReturnType<typeof makeRecord>>[]
      for (let i = 0; i < n; i++) {
        records.push(await makeRecord({
          context_id: COMPACT_CTX,
          timestamp: startTs + i,
          content_id: `sha256:${('b' + i.toString().padStart(2, '0')).padEnd(64, '0')}`,
        }))
      }
      return records
    }

    it('emits zero SESSION_PRECEDES for a fully-chained session (chain encodes order)', async () => {
      const records = await buildLinearChain(8)
      const graph = await buildGraph(records, [], { compactIntraSessionEdges: true })

      const chainEdges = graph.edges.filter((e) => e.type === 'CHAIN_PRECEDES')
      expect(chainEdges).toHaveLength(7) // N-1 chain links for N=8 records

      const sessionEdges = graph.edges.filter((e) => e.type === 'SESSION_PRECEDES')
      expect(sessionEdges).toHaveLength(0)

      const parallelEdges = graph.edges.filter((e) => e.type === 'SESSION_PARALLEL')
      expect(parallelEdges).toHaveLength(0)
    })

    it('emits N-1 adjacent SESSION_PRECEDES for a fully-unchained session', async () => {
      // 8 isolated-genesis records → adjacent path of 7 SESSION_PRECEDES edges
      // (down from 28 in the all-pairs derivation).
      const records = await buildIsolatedGenesis(8)
      const graph = await buildGraph(records, [], { compactIntraSessionEdges: true })

      const chainEdges = graph.edges.filter((e) => e.type === 'CHAIN_PRECEDES')
      expect(chainEdges).toHaveLength(0) // none chained

      const sessionEdges = graph.edges.filter((e) => e.type === 'SESSION_PRECEDES')
      expect(sessionEdges).toHaveLength(7) // adjacent-only

      // Verify all edges connect consecutive records in time order.
      const sortedRecords = [...records].sort((a, b) => a.timestamp - b.timestamp)
      const expectedPairs = new Set<string>()
      for (let i = 0; i < sortedRecords.length - 1; i++) {
        const a = hexEncode(sha256(canonicalRecord(sortedRecords[i]!)))
        const b = hexEncode(sha256(canonicalRecord(sortedRecords[i + 1]!)))
        expectedPairs.add(`sha256:${a}->sha256:${b}`)
      }
      const actualPairs = new Set(sessionEdges.map((e) => `${e.source}->${e.target}`))
      expect(actualPairs).toEqual(expectedPairs)
    })

    it('emits SESSION_PRECEDES only across chain boundaries when two chains share a context_id', async () => {
      // Two parallel chains in the same context_id (chains A and B), 4 records each.
      // Expected: 3 CHAIN_PRECEDES per chain = 6 chain edges; SESSION_PRECEDES
      // only between adjacent-in-time pairs across chain boundaries.
      const chainA = await buildLinearChain(4, 1000)
      // Build chain B with timestamps interleaving chainA so adjacency in time
      // crosses chain boundaries.
      const chainBRecords = [] as Awaited<ReturnType<typeof makeRecord>>[]
      const b0 = await makeRecord({
        context_id: COMPACT_CTX,
        timestamp: 1500, // between chainA[0] (1000) and chainA[1] (1001)... actually after both
        content_id: `sha256:${'b00'.padEnd(64, '0')}`,
      })
      chainBRecords.push(b0)
      let prevB = hexEncode(sha256(canonicalRecord(b0)))
      for (let i = 1; i < 4; i++) {
        const r = await makeRecord({
          context_id: COMPACT_CTX,
          chain_root: `sha256:${prevB}`,
          timestamp: 1500 + i,
          content_id: `sha256:${('b' + i.toString().padStart(2, '0')).padEnd(64, '0')}`,
        })
        chainBRecords.push(r)
        prevB = hexEncode(sha256(canonicalRecord(r)))
      }

      const all = [...chainA, ...chainBRecords]
      const graph = await buildGraph(all, [], { compactIntraSessionEdges: true })

      const chainEdges = graph.edges.filter((e) => e.type === 'CHAIN_PRECEDES')
      expect(chainEdges).toHaveLength(6) // 3 per chain

      const sessionEdges = graph.edges.filter((e) => e.type === 'SESSION_PRECEDES')
      // Adjacency walk over [chainA[0..3], chainB[0..3]] (sorted by timestamp).
      // Boundary: chainA[3] (ts=1003) → chainB[0] (ts=1500). Other adjacent
      // pairs are within the same chain and get skipped.
      expect(sessionEdges).toHaveLength(1)
      const e = sessionEdges[0]!
      const expectedSrc = `sha256:${hexEncode(sha256(canonicalRecord(chainA[3]!)))}`
      const expectedTgt = `sha256:${hexEncode(sha256(canonicalRecord(chainBRecords[0]!)))}`
      expect(e.source).toBe(expectedSrc)
      expect(e.target).toBe(expectedTgt)
    })

    it('default (compactIntraSessionEdges undefined) preserves spec-faithful all-pairs derivation', async () => {
      // 4 isolated-genesis records → 4*3/2 = 6 SESSION_PRECEDES edges
      // when compaction is OFF (default behavior, per §3.2.4 step 2).
      const records = await buildIsolatedGenesis(4)
      const graph = await buildGraph(records, [])
      const sessionEdges = graph.edges.filter((e) => e.type === 'SESSION_PRECEDES')
      expect(sessionEdges).toHaveLength(6)
    })

    it('emits SESSION_PARALLEL across chain components for equal-timestamp pairs', async () => {
      // Two short chains in COMPACT_CTX whose tails share the same timestamp.
      // Compact-mode step 3 must emit a SESSION_PARALLEL edge at the boundary
      // (different chain components, equal timestamps) and skip pairs WITHIN
      // a chain component.
      const TS_TIE = 9999

      // Chain A: a0 (ts=9000) → a1 (ts=TS_TIE, chained from a0)
      const a0 = await makeRecord({
        context_id: COMPACT_CTX,
        timestamp: 9000,
        content_id: `sha256:${'a000'.padEnd(64, '0')}`,
      })
      const a0Hash = hexEncode(sha256(canonicalRecord(a0)))
      const a1 = await makeRecord({
        context_id: COMPACT_CTX,
        chain_root: `sha256:${a0Hash}`,
        timestamp: TS_TIE,
        content_id: `sha256:${'a001'.padEnd(64, '0')}`,
      })

      // Chain B: b0 (ts=9001) → b1 (ts=TS_TIE, chained from b0).
      const b0 = await makeRecord({
        context_id: COMPACT_CTX,
        timestamp: 9001,
        content_id: `sha256:${'b000'.padEnd(64, '0')}`,
      })
      const b0Hash = hexEncode(sha256(canonicalRecord(b0)))
      const b1 = await makeRecord({
        context_id: COMPACT_CTX,
        chain_root: `sha256:${b0Hash}`,
        timestamp: TS_TIE,
        content_id: `sha256:${'b001'.padEnd(64, '0')}`,
      })

      const graph = await buildGraph([a0, a1, b0, b1], [], { compactIntraSessionEdges: true })

      const chainEdges = graph.edges.filter((e) => e.type === 'CHAIN_PRECEDES')
      expect(chainEdges).toHaveLength(2) // one per chain

      // SESSION_PARALLEL: only a1 ↔ b1 (different chain components, equal ts).
      // a0 vs b0, a0 vs b1, a1 vs b0 each have non-equal timestamps so they
      // become SESSION_PRECEDES (when adjacent in time order) or are skipped
      // (when non-adjacent).
      const parallelEdges = graph.edges.filter((e) => e.type === 'SESSION_PARALLEL')
      expect(parallelEdges).toHaveLength(1)
      const a1Id = `sha256:${hexEncode(sha256(canonicalRecord(a1)))}`
      const b1Id = `sha256:${hexEncode(sha256(canonicalRecord(b1)))}`
      const ends = new Set([parallelEdges[0]!.source, parallelEdges[0]!.target])
      expect(ends.has(a1Id) && ends.has(b1Id)).toBe(true)
      expect(parallelEdges[0]!.directed).toBe(false)
    })

    it('regression: all 9 spec edge types remain derivable under compact: true', async () => {
      // Replays the complete 9-edge fixture under compact: true to guard
      // against the compaction path silently dropping any spec edge type.
      // Compaction only touches SESSION_PRECEDES + SESSION_PARALLEL emission;
      // the other 7 types (CHAIN_PRECEDES, CONVERGES_ON, CROSS_SESSION,
      // INFORMED_BY, PROVENANCE_OF, ANNOTATES, REVISES) must remain present.
      const sessionToken = 'STSTSTSTSTSTSTSTSTSTSt'

      const txA = await makeRecord({
        context_id: 'a'.repeat(32),
        event_type: 'https://atrib.dev/v1/types/transaction',
        timestamp: 1000,
        content_id: `sha256:${'1'.repeat(64)}`,
        session_token: sessionToken,
      })
      const toolA1 = await makeRecord({
        context_id: 'a'.repeat(32),
        timestamp: 1500,
        content_id: `sha256:${'2'.repeat(64)}`,
      })
      const toolA1Hash = hexEncode(sha256(canonicalRecord(toolA1)))
      const toolA2 = await makeRecord({
        context_id: 'a'.repeat(32),
        chain_root: `sha256:${toolA1Hash}`,
        timestamp: 2000,
        content_id: `sha256:${'3'.repeat(64)}`,
      })
      const toolB = await makeRecord({
        context_id: 'b'.repeat(32),
        timestamp: 3000,
        content_id: `sha256:${'4'.repeat(64)}`,
        session_token: sessionToken,
        informed_by: [`sha256:${toolA1Hash}`],
      })
      const txAToken = base64urlEncode(sha256(canonicalRecord(txA)).slice(0, 16))
      const genB = await makeRecord({
        context_id: 'd'.repeat(32),
        timestamp: 4000,
        content_id: `sha256:${'5'.repeat(64)}`,
        provenance_token: txAToken,
      })
      const toolB2 = await makeRecord({
        context_id: 'b'.repeat(32),
        timestamp: 3500,
        content_id: `sha256:${'6'.repeat(64)}`,
      })
      // Force a SESSION_PARALLEL edge between toolB2 and toolB3, both are
      // unchained genesis records in 'b'.repeat(32) at the SAME timestamp,
      // so compact-mode step 3 must still emit between them.
      const toolB3 = await makeRecord({
        context_id: 'b'.repeat(32),
        timestamp: 3500,
        content_id: `sha256:${'7'.repeat(64)}`,
      })
      const txAHash = hexEncode(sha256(canonicalRecord(txA)))
      const annotation = await makeRecord({
        context_id: 'e'.repeat(32),
        event_type: 'https://atrib.dev/v1/types/annotation',
        timestamp: 5000,
        content_id: `sha256:${'8'.repeat(64)}`,
        annotates: `sha256:${txAHash}`,
      })
      const revision = await makeRecord({
        context_id: 'f'.repeat(32),
        event_type: 'https://atrib.dev/v1/types/revision',
        timestamp: 6000,
        content_id: `sha256:${'9'.repeat(64)}`,
        revises: `sha256:${toolA1Hash}`,
      })

      const graph = await buildGraph(
        [txA, toolA1, toolA2, toolB, toolB2, toolB3, genB, annotation, revision],
        [],
        { compactIntraSessionEdges: true },
      )
      const present = new Set(graph.edges.map((e) => e.type))
      const expected: Array<typeof graph.edges[number]['type']> = [
        'CHAIN_PRECEDES',
        'SESSION_PRECEDES',
        'SESSION_PARALLEL',
        'CONVERGES_ON',
        'CROSS_SESSION',
        'INFORMED_BY',
        'PROVENANCE_OF',
        'ANNOTATES',
        'REVISES',
      ]
      for (const type of expected) {
        expect(present.has(type), `missing edge type under compact: true: ${type}`).toBe(true)
      }
    })
  })
})
