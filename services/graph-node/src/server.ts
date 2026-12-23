// SPDX-License-Identifier: Apache-2.0

/**
 * Graph query service HTTP server (section 3.4).
 *
 * Serves 7 read endpoints + 1 ingestion endpoint:
 *   GET  /v1/graph/:context_id                Full graph
 *   GET  /v1/graph/:context_id/nodes          Nodes only
 *   GET  /v1/graph/:context_id/transaction    Transaction node
 *   GET  /v1/creators/:creator_key/sessions   Creator sessions (existing list)
 *   GET  /v1/creators/:creator_key/graph      Activity-map graph: composes records across context_ids
 *                                             for one creator into nodes + cross-session edges within
 *                                             a time window
 *   GET  /v1/trace/:record_hash               Provenance trace: backward walk via INFORMED_BY +
 *                                             PROVENANCE_OF (and optionally ANNOTATES + REVISES) from
 *                                             the starting record, returning the ancestor subgraph
 *   GET  /v1/stats                            Operational state: record/context counts, heap
 *                                             utilization, uptime, last archive replay. O(1);
 *                                             also the Fly health-check target.
 *   POST /v1/ingest                           Record ingestion
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { getHeapStatistics } from 'node:v8'
import { validateSubmission, verifyRecord, sha256, hexEncode } from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'
import { buildGraph } from './graph-builder.js'
import { createRecordStore, type RecordStore } from './store.js'
import { buildRevocationRegistry, graphLabelFromEventTypeUri } from '@atrib/verify'
import type { GraphResponse, MinimalRecord, RevocationEntry } from '@atrib/verify'

// Normalize an event_type query parameter to the short label form used by
// graph-node nodes. atrib normative URIs map via graphLabelFromEventTypeUri;
// extension URIs and short labels pass through unchanged so the caller can
// compare against either node.event_type (short label) or node.event_type_uri.
//
// Without this, queries like ?event_type=https://atrib.dev/v1/types/annotation
// silently returned zero results because the prior inline normalizer in
// handleNodes only covered tool_call / transaction / observation, missing
// directory_anchor (D056), annotation (D058), and revision (D059). Refactored
// to a shared helper to prevent recurrence of this drift on new endpoints.
function normalizeEventTypeFilter(filter: string): string {
  if (filter.startsWith('https://atrib.dev/v1/types/')) {
    return graphLabelFromEventTypeUri(filter)
  }
  return filter
}

interface ParsedTimeWindow {
  since: number | null
  until: number | null
  error: string | null
}

// Parse a single since/until value as either unix milliseconds (a numeric
// string) or an ISO 8601 datetime string. Returns null on invalid input.
// Spec §3.4.4 + §3.4.7 both accept either form. Numeric coerces via Number();
// non-numeric strings fall through to Date.parse() which handles ISO 8601 +
// other widely-supported formats. Date.parse(NaN-string) returns NaN, so the
// finite check covers both.
function parseTimestampParam(raw: string): number | null {
  const asNumber = Number(raw)
  if (Number.isFinite(asNumber)) return asNumber
  const asDate = Date.parse(raw)
  return Number.isFinite(asDate) ? asDate : null
}

function parseTimeWindow(params: URLSearchParams): ParsedTimeWindow {
  const sinceRaw = params.get('since')
  const untilRaw = params.get('until')
  const since = sinceRaw === null ? null : parseTimestampParam(sinceRaw)
  const until = untilRaw === null ? null : parseTimestampParam(untilRaw)
  if (sinceRaw !== null && since === null) {
    return {
      since: null,
      until: null,
      error: '`since` must be a unix timestamp in milliseconds or an ISO 8601 datetime',
    }
  }
  if (untilRaw !== null && until === null) {
    return {
      since: null,
      until: null,
      error: '`until` must be a unix timestamp in milliseconds or an ISO 8601 datetime',
    }
  }
  if (since !== null && until !== null && since > until) {
    return { since: null, until: null, error: '`since` must be less than or equal to `until`' }
  }
  return { since, until, error: null }
}

export interface GraphServerHandle {
  url: string
  store: RecordStore
  close(): Promise<void>
}

export interface BindOptions {
  /**
   * Pre-existing store to bind to. Every record in it must have passed
   * `verifyRecord`: /v1/ingest checks before storing, and reads do not check
   * again. When omitted, bindGraphServer creates a fresh in-memory store.
   * Callers with a durable archive catch the store up from it first, then pass
   * it here so the server inherits the rebuilt state.
   */
  store?: RecordStore

  /**
   * Optional hook invoked AFTER each successful /v1/ingest (post
   * validateSubmission + verifyRecord + store.addRecord). Used by
   * persistence.ts to mirror every accepted record to disk.
   *
   * Hook errors are logged but do not fail the ingest response: the store
   * already holds the record, and the archive is what the store is rebuilt
   * from. The producer-local mirror file remains the ultimate fallback
   * (Layer 3).
   */
  onRecordIngested?: (record: AtribRecord, logIndex: number | undefined) => void | Promise<void>

  /**
   * Facts about this boot that only the entry point knows, surfaced by
   * /v1/stats. Archive replay happens in main.ts before the server binds, so
   * the server cannot measure it itself.
   */
  runtimeInfo?: ServiceRuntimeInfo
}

export interface ServiceRuntimeInfo {
  /** Wall-clock ms the archive replay took on this boot. */
  replay_ms?: number
  /** Records restored from the archive on this boot. */
  replayed_records?: number
}

const CONTEXT_ID_RE = /^[0-9a-f]{32}$/

export async function bindGraphServer(
  port: number,
  host?: string,
  opts: BindOptions = {},
): Promise<GraphServerHandle> {
  const store = opts.store ?? createRecordStore()
  const onRecordIngested = opts.onRecordIngested
  const runtimeInfo = opts.runtimeInfo ?? {}

  const server = createServer((req, res) => {
    // CORS for browser-based dashboards (D054). Read endpoints serve public data per spec §3;
    // browser cross-origin reads are explicitly permitted.
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
    res.setHeader('access-control-allow-headers', 'content-type, x-atrib-log-index')
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }
    handleRequest(req, res, store, onRecordIngested, runtimeInfo).catch((err) => {
      console.error('graph-node: request handler crashed', err)
      if (!res.headersSent) {
        sendProblem(res, 500, 'internal-error', 'Internal server error', '')
      }
    })
  })

  const bindHost = host ?? '127.0.0.1'
  await new Promise<void>((resolve) => {
    server.listen(port, bindHost, resolve)
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('graph-node: server.address() returned unexpected shape')
  }
  const url = `http://${bindHost === '0.0.0.0' ? '127.0.0.1' : bindHost}:${address.port}`

  return {
    url,
    store,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
    },
  }
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  store: RecordStore,
  onRecordIngested?: (record: AtribRecord, logIndex: number | undefined) => void | Promise<void>,
  runtimeInfo: ServiceRuntimeInfo = {},
): Promise<void> {
  const url = req.url ?? ''
  const method = req.method ?? ''
  const urlPath = url.split('?')[0]

  // Service-info index for the bare hostname. Mirrors the pattern in
  // log-node and directory-node so a curl https://graph.atrib.dev/ no
  // longer 404s. Lists supported versions and the endpoint catalog so
  // visitors get a useful discovery surface. Endpoint URLs are derived
  // from CURRENT_VERSION; a future major version bump is a single
  // constant change plus an append to SUPPORTED_VERSIONS.
  if (method === 'GET' && (urlPath === '/' || urlPath === '')) {
    const CURRENT_VERSION = 'v1'
    const SUPPORTED_VERSIONS = ['v1']
    const v = CURRENT_VERSION
    return sendJson(res, 200, {
      service: 'atrib-graph-node',
      versions: SUPPORTED_VERSIONS,
      current_version: CURRENT_VERSION,
      origin: `graph.atrib.dev/${v}`,
      spec: 'https://github.com/creatornader/atrib/blob/main/atrib-spec.md#3-graph-query-interface',
      endpoints: {
        graph: `GET /${v}/graph/<context_id>`,
        graph_nodes: `GET /${v}/graph/<context_id>/nodes`,
        graph_transaction: `GET /${v}/graph/<context_id>/transaction`,
        creator_sessions: `GET /${v}/creators/<creator_key>/sessions`,
        creator_graph: `GET /${v}/creators/<creator_key>/graph`,
        trace: `GET /${v}/trace/<record_hash>`,
        chain: `GET /${v}/chain/<record_hash>`,
        stats: `GET /${v}/stats`,
        ingest: `POST /${v}/ingest`,
      },
      explorer: 'https://explore.atrib.dev/',
      note: 'This base URL has no browsable UI. Use the endpoints listed above. The public explorer at https://explore.atrib.dev/ composes log + graph + directory reads into a unified surface.',
    })
  }

  // GET /v1/stats: operational state, and the liveness probe Fly health checks
  // hit. Mirrors log-node's /v1/stats so the two services report the same way.
  //
  // Deliberately NOT in the spec. §3.4 is the graph query interface; this is
  // operational telemetry about one implementation, and log-node's /v1/stats is
  // likewise absent from the spec. Adding a graph-fact endpoint here would need
  // a §3.4 section and a conformance case; this does not, and must not start
  // returning graph facts (§3.6 keeps the fact layer separate).
  //
  // Kept O(1) on purpose. It is polled on an interval by the Fly health check,
  // so it must never walk the store. record_count and context_count are counter
  // reads; heap comes from V8 directly.
  //
  // heap is here because running out of it takes the whole service down, and on
  // 2026-07-29 it did, with nothing watching. Records live in SQLite since
  // December 2026, so heap should follow request load and not record_count; if
  // the two climb together again, something is holding records in memory. See
  // D201 in DECISIONS.md.
  if (method === 'GET' && urlPath === '/v1/stats') {
    const heap = getHeapStatistics()
    const usedMb = heap.used_heap_size / 1024 / 1024
    const limitMb = heap.heap_size_limit / 1024 / 1024
    return sendJson(res, 200, {
      service: 'atrib-graph-node',
      record_count: store.getRecordCount(),
      context_count: store.getContextCount(),
      heap: {
        used_mb: Math.round(usedMb),
        limit_mb: Math.round(limitMb),
        // One decimal: the watchdog thresholds are whole percents, so this is
        // precise enough to see which side of one you are on.
        used_pct: limitMb > 0 ? Number(((usedMb / limitMb) * 100).toFixed(1)) : null,
      },
      uptime_s: Math.round(process.uptime()),
      // Absent when no archive is configured, rather than null, so a caller can
      // distinguish "no archive" from "archive replayed zero records".
      ...(typeof runtimeInfo.replay_ms === 'number'
        ? {
            replay: {
              ms: runtimeInfo.replay_ms,
              records: runtimeInfo.replayed_records ?? 0,
            },
          }
        : {}),
    })
  }

  // POST /v1/ingest
  if (method === 'POST' && url === '/v1/ingest') {
    return handleIngest(req, res, store, onRecordIngested)
  }

  // GET /v1/graph/:context_id/transaction
  const txMatch = url.match(/^\/v1\/graph\/([0-9a-f]{32})\/transaction$/)
  if (method === 'GET' && txMatch) {
    return handleTransaction(res, store, txMatch[1]!)
  }

  // GET /v1/graph/:context_id/nodes
  const nodesMatch = url.match(/^\/v1\/graph\/([0-9a-f]{32})\/nodes(\?.*)?$/)
  if (method === 'GET' && nodesMatch) {
    return handleNodes(res, store, nodesMatch[1]!, new URL(`http://localhost${url}`).searchParams)
  }

  // GET /v1/graph/:context_id
  const graphMatch = url.match(/^\/v1\/graph\/([0-9a-f]{32})(\?.*)?$/)
  if (method === 'GET' && graphMatch) {
    return handleGraph(res, store, graphMatch[1]!, new URL(`http://localhost${url}`).searchParams)
  }

  // GET /v1/creators/:creator_key/sessions
  const creatorsMatch = url.match(/^\/v1\/creators\/([^/]+)\/sessions(\?.*)?$/)
  if (method === 'GET' && creatorsMatch) {
    return handleCreatorSessions(
      res,
      store,
      decodeURIComponent(creatorsMatch[1]!),
      new URL(`http://localhost${url}`).searchParams,
    )
  }

  // GET /v1/creators/:creator_key/graph
  const creatorGraphMatch = url.match(/^\/v1\/creators\/([^/]+)\/graph(\?.*)?$/)
  if (method === 'GET' && creatorGraphMatch) {
    return handleCreatorGraph(
      res,
      store,
      decodeURIComponent(creatorGraphMatch[1]!),
      new URL(`http://localhost${url}`).searchParams,
    )
  }

  // GET /v1/trace/:record_hash
  // Accept both raw hex (64 chars) and the prefixed "sha256:<hex>" form. The
  // record store keys by raw hex (canonicalRecord -> sha256 -> hexEncode); the
  // dashboard URL convention uses the prefixed form. Normalize on the way in.
  const traceMatch = url.match(/^\/v1\/trace\/(?:sha256:)?([0-9a-f]{64})(\?.*)?$/)
  if (method === 'GET' && traceMatch) {
    return handleTrace(res, store, traceMatch[1]!, new URL(`http://localhost${url}`).searchParams)
  }

  // GET /v1/chain/:record_hash: substrate-derived chronology chain walk per
  // spec §3.4.6 / D068. Walks CHAIN_PRECEDES backward from the starting
  // record, terminating at the session genesis (chain_root = SHA-256(context_id)).
  // Disjoint from /v1/trace which walks producer-claimed ancestry.
  const chainMatch = url.match(/^\/v1\/chain\/(?:sha256:)?([0-9a-f]{64})(\?.*)?$/)
  if (method === 'GET' && chainMatch) {
    return handleChain(res, store, chainMatch[1]!, new URL(`http://localhost${url}`).searchParams)
  }

  // Malformed context_id check
  const badGraphMatch = url.match(/^\/v1\/graph\/([^/]+)/)
  if (method === 'GET' && badGraphMatch && !CONTEXT_ID_RE.test(badGraphMatch[1]!)) {
    return sendProblem(res, 400, 'invalid-context-id', 'Invalid context_id', url)
  }

  sendJson(res, 404, { error: 'not found' })
}

/**
 * Build a §1.9 revocation registry from every key_revocation record the store
 * holds. They can affect any session (a key revoked in one session retires it
 * for ALL sessions), so the lookup is global.
 */
function buildRegistry(store: RecordStore): Map<string, RevocationEntry> {
  // key_revocation records carry extra fields (revoked_key, revocation_reason,
  // successor_key, emergency_signed_by) that aren't on the standard AtribRecord
  // type. Cast to MinimalRecord shape for registry building.
  const minimal: MinimalRecord[] = store.getRevocationRecords().map(({ record, log_index }) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = record as any
    return {
      event_type_uri: r.event_type ?? null,
      creator_key: r.creator_key ?? null,
      log_index,
      revoked_key: r.revoked_key,
      revocation_reason: r.revocation_reason,
      successor_key: r.successor_key,
      emergency_signed_by: r.emergency_signed_by,
    }
  })
  return buildRevocationRegistry(minimal)
}

// Bounded by bytes, not only by entries: one large session's graph runs to
// megabytes, so a count alone would let the cache outgrow the store.
const GRAPH_RESPONSE_CACHE_MAX_BYTES = 32 * 1024 * 1024

/** Serialized graph responses for one store revision, least recently used first. */
interface GraphResponseCache {
  revision: number
  bytes: number
  bodies: Map<string, Buffer>
}

const graphResponseCache = new WeakMap<RecordStore, GraphResponseCache>()

function getCachedGraph(store: RecordStore, key: string): Buffer | null {
  const cache = graphResponseCache.get(store)
  if (!cache || cache.revision !== store.getRevision()) return null
  const body = cache.bodies.get(key)
  if (!body) return null
  cache.bodies.delete(key)
  cache.bodies.set(key, body)
  return body
}

function setCachedGraph(store: RecordStore, key: string, revision: number, body: Buffer): void {
  // A record arrived while this graph was being built, so it is already stale.
  if (revision !== store.getRevision()) return
  if (body.length > GRAPH_RESPONSE_CACHE_MAX_BYTES) return
  let cache = graphResponseCache.get(store)
  if (!cache || cache.revision !== revision) {
    cache = { revision, bytes: 0, bodies: new Map() }
    graphResponseCache.set(store, cache)
  }
  // Two requests for one graph can both miss and both arrive here.
  if (cache.bodies.has(key)) return
  cache.bodies.set(key, body)
  cache.bytes += body.length
  for (const [oldestKey, oldest] of cache.bodies) {
    if (cache.bytes <= GRAPH_RESPONSE_CACHE_MAX_BYTES) break
    cache.bodies.delete(oldestKey)
    cache.bytes -= oldest.length
  }
}

function compactGraphForExplorer(graph: GraphResponse): unknown {
  return {
    spec_version: graph.spec_version,
    context_id: graph.context_id,
    generated_at: graph.generated_at,
    node_count: graph.node_count,
    edge_count: graph.edge_count,
    has_transaction: graph.has_transaction,
    cross_session_count: graph.cross_session_count,
    nodes: graph.nodes.map((node) => ({
      id: node.id,
      event_type: node.event_type,
      event_type_uri: node.event_type_uri,
      creator_key: node.creator_key,
      context_id: node.context_id,
      timestamp: node.timestamp,
      verification_state: node.verification_state,
      reference_status: node.reference_status,
      reference_hash: node.reference_hash,
      reference_token: node.reference_token,
      reference_context_id: node.reference_context_id,
      reference_event_type: node.reference_event_type,
      reference_log_index: node.reference_log_index,
    })),
    edges: graph.edges.map((edge) => {
      const compactEdge: {
        type: typeof edge.type
        source: string
        target: string
        directed: boolean
        dangling?: boolean
        reference_status?: typeof edge.reference_status
        reference_hash?: string
        reference_token?: string
        reference_context_id?: string | null
        reference_event_type?: typeof edge.reference_event_type
        reference_log_index?: number | null
        reason?: string
      } = {
        type: edge.type,
        source: edge.source,
        target: edge.target,
        directed: edge.directed,
      }
      if (edge.dangling !== undefined) compactEdge.dangling = edge.dangling
      if (edge.reference_status !== undefined) compactEdge.reference_status = edge.reference_status
      if (edge.reference_hash !== undefined) compactEdge.reference_hash = edge.reference_hash
      if (edge.reference_token !== undefined) compactEdge.reference_token = edge.reference_token
      if (edge.reference_context_id !== undefined)
        compactEdge.reference_context_id = edge.reference_context_id
      if (edge.reference_event_type !== undefined)
        compactEdge.reference_event_type = edge.reference_event_type
      if (edge.reference_log_index !== undefined)
        compactEdge.reference_log_index = edge.reference_log_index
      if (edge.reason !== undefined) compactEdge.reason = edge.reason
      return compactEdge
    }),
  }
}

function logIndexLookup(store: RecordStore): (hashHex: string) => number | null {
  return (hashHex: string) => store.getLogIndex(hashHex)
}

function recordReferenceLookup(store: RecordStore) {
  return (hashHex: string) => {
    const stored = store.getRecordByHash(hashHex)
    if (!stored) return null
    return {
      record_hash: stored.record_hash,
      event_type: graphLabelFromEventTypeUri(stored.record.event_type),
      event_type_uri: stored.record.event_type,
      creator_key: stored.record.creator_key,
      context_id: stored.record.context_id,
      timestamp: stored.record.timestamp,
      log_index: stored.log_index,
    }
  }
}

function provenanceReferenceLookup(store: RecordStore) {
  return (token16: string, sourceContextId: string) => {
    const stored = store.getRecordByToken16(token16, sourceContextId)
    if (!stored) return null
    return {
      record_hash: stored.record_hash,
      event_type: graphLabelFromEventTypeUri(stored.record.event_type),
      event_type_uri: stored.record.event_type,
      creator_key: stored.record.creator_key,
      context_id: stored.record.context_id,
      timestamp: stored.record.timestamp,
      log_index: stored.log_index,
    }
  }
}

async function handleGraph(
  res: ServerResponse,
  store: RecordStore,
  contextId: string,
  params: URLSearchParams,
): Promise<void> {
  if (!store.hasContext(contextId)) {
    return sendProblem(
      res,
      404,
      'session-not-found',
      `No attribution records found for context_id ${contextId}`,
      `/v1/graph/${contextId}`,
    )
  }

  const records = store.getRecordsByContextId(contextId)
  const gapNodes = store.getGapNodesByContextId(contextId)
  // Default-on intra-session edge compaction. SESSION_PRECEDES/SESSION_PARALLEL
  // between transitively-chained records are information-redundant with
  // CHAIN_PRECEDES; between unchained records the all-pairs O(N²) emission
  // produces unintelligible blobs. Compact path emits CHAIN_PRECEDES + adjacent
  // SESSION_PRECEDES across chain components, preserving the temporal links
  // while keeping responses tractable for large sessions. Callers needing the
  // full pairwise spec §3.2.4 derivation pass ?compact=false.
  const compactParam = params.get('compact')
  const compactIntraSessionEdges = compactParam !== 'false'
  const includeGapNodes = params.get('include_gap_nodes') !== 'false'
  const includeCrossSession = params.get('include_cross_session') !== 'false'
  const shape = params.get('shape') === 'compact' ? 'compact' : 'full'
  const cacheKey = JSON.stringify({
    endpoint: 'graph',
    contextId,
    includeGapNodes,
    includeCrossSession,
    compactIntraSessionEdges,
    shape,
  })
  const cachedGraph = getCachedGraph(store, cacheKey)
  if (cachedGraph) return sendJsonBytes(res, 200, cachedGraph)

  const revision = store.getRevision()
  const graph = await buildGraph(records, gapNodes, {
    includeGapNodes,
    includeCrossSession,
    signaturesVerified: true,
    revocations: buildRegistry(store),
    logIndexLookup: logIndexLookup(store),
    compactIntraSessionEdges,
    resolveRecordReference: recordReferenceLookup(store),
    resolveProvenanceReference: provenanceReferenceLookup(store),
  })
  const body = Buffer.from(
    JSON.stringify(shape === 'compact' ? compactGraphForExplorer(graph) : graph),
  )
  setCachedGraph(store, cacheKey, revision, body)

  sendJsonBytes(res, 200, body)
}

async function handleNodes(
  res: ServerResponse,
  store: RecordStore,
  contextId: string,
  params: URLSearchParams,
): Promise<void> {
  if (!store.hasContext(contextId)) {
    return sendProblem(
      res,
      404,
      'session-not-found',
      `No attribution records found for context_id ${contextId}`,
      `/v1/graph/${contextId}/nodes`,
    )
  }

  const records = store.getRecordsByContextId(contextId)
  const gapNodes = store.getGapNodesByContextId(contextId)
  const graph = await buildGraph(records, gapNodes, {
    // Only the nodes are returned, and compaction changes edges alone. The full
    // pairwise derivation is quadratic in the session's length.
    compactIntraSessionEdges: true,
    signaturesVerified: true,
    revocations: buildRegistry(store),
    logIndexLookup: logIndexLookup(store),
    resolveRecordReference: recordReferenceLookup(store),
    resolveProvenanceReference: provenanceReferenceLookup(store),
  })

  let nodes = graph.nodes

  const eventTypeFilter = params.get('event_type')
  if (eventTypeFilter) {
    const normalized = normalizeEventTypeFilter(eventTypeFilter)
    nodes = nodes.filter((n) => n.event_type === normalized || n.event_type_uri === eventTypeFilter)
  }
  const creatorKeyFilter = params.get('creator_key')
  if (creatorKeyFilter) {
    nodes = nodes.filter((n) => n.creator_key === creatorKeyFilter)
  }
  const vsFilter = params.get('verification_state')
  if (vsFilter) {
    nodes = nodes.filter((n) => n.verification_state === vsFilter)
  }

  sendJson(res, 200, { nodes })
}

async function handleTransaction(
  res: ServerResponse,
  store: RecordStore,
  contextId: string,
): Promise<void> {
  if (!store.hasContext(contextId)) {
    return sendProblem(
      res,
      404,
      'session-not-found',
      `No records for context_id ${contextId}`,
      `/v1/graph/${contextId}/transaction`,
    )
  }

  const records = store.getRecordsByContextId(contextId)
  const graph = await buildGraph(records, [], {
    // As in handleNodes: only a node is returned.
    compactIntraSessionEdges: true,
    signaturesVerified: true,
    revocations: buildRegistry(store),
    logIndexLookup: logIndexLookup(store),
    resolveRecordReference: recordReferenceLookup(store),
    resolveProvenanceReference: provenanceReferenceLookup(store),
  })
  const txNode = graph.nodes.find((n) => n.event_type === 'transaction')

  if (!txNode) {
    return sendProblem(
      res,
      404,
      'session-not-found',
      'Session exists but no transaction record present',
      `/v1/graph/${contextId}/transaction`,
    )
  }

  sendJson(res, 200, txNode)
}

function handleCreatorSessions(
  res: ServerResponse,
  store: RecordStore,
  creatorKey: string,
  params: URLSearchParams,
): void {
  const window = parseTimeWindow(params)
  if (window.error) {
    return sendProblem(
      res,
      400,
      'invalid-time-window',
      window.error,
      `/v1/creators/${creatorKey}/sessions`,
    )
  }

  const sessions = store.getSessionsByCreatorKey(creatorKey)
  const rawLimit = parseInt(params.get('limit') ?? '50', 10)
  const limit = Math.min(Number.isNaN(rawLimit) ? 50 : rawLimit, 200)

  let filtered = sessions
  const hasTx = params.get('has_transaction')
  if (hasTx === 'true') filtered = filtered.filter((s) => s.has_transaction)
  if (hasTx === 'false') filtered = filtered.filter((s) => !s.has_transaction)

  // §3.4.4 since/until time-window: keep sessions whose [first_seen, last_seen]
  // overlaps the window. A session is excluded when it ends before `since` or
  // starts after `until`. Both bounds inclusive. Without this, the spec's
  // documented filters were a no-op (impl ignored them), forcing callers to
  // post-filter in JavaScript with the entire session list.
  if (window.since !== null) {
    filtered = filtered.filter((s) => s.last_seen >= window.since!)
  }
  if (window.until !== null) {
    filtered = filtered.filter((s) => s.first_seen <= window.until!)
  }

  const paginated = filtered.slice(0, limit)

  sendJson(res, 200, {
    sessions: paginated,
    next_cursor: paginated.length < filtered.length ? 'next' : null,
  })
}

// Limits chosen to keep response payloads bounded. The activity-map view
// renders a force-directed graph in the browser; per-page caps trade
// recency-window vs render budget.
const ACTIVITY_MAP_DEFAULT_LIMIT = 500
const ACTIVITY_MAP_MAX_LIMIT = 2000

async function handleCreatorGraph(
  res: ServerResponse,
  store: RecordStore,
  creatorKey: string,
  params: URLSearchParams,
): Promise<void> {
  const window = parseTimeWindow(params)
  if (window.error) {
    return sendProblem(
      res,
      400,
      'invalid-time-window',
      window.error,
      `/v1/creators/${creatorKey}/graph`,
    )
  }
  const rawLimit = parseInt(params.get('limit') ?? String(ACTIVITY_MAP_DEFAULT_LIMIT), 10)
  const limit = Math.max(
    1,
    Math.min(
      Number.isNaN(rawLimit) ? ACTIVITY_MAP_DEFAULT_LIMIT : rawLimit,
      ACTIVITY_MAP_MAX_LIMIT,
    ),
  )

  if (!store.hasCreator(creatorKey)) {
    return sendProblem(
      res,
      404,
      'creator-not-found',
      `No records found for creator_key ${creatorKey}`,
      `/v1/creators/${creatorKey}/graph`,
    )
  }

  // Slice direction. Two valid orderings depending on user intent:
  //
  //   - 'newest' (default): keep the newest `limit` records. Right for preset
  //     windows like "last 24h" / "last 7d", the window is anchored to NOW;
  //     truncation drops the oldest tail.
  //
  //   - 'oldest': keep the oldest `limit` records. Right for custom ranges
  //     where the user explicitly bounded both ends, truncation should preserve
  //     the start of the window so the user sees what happened from their
  //     picked start time forward, even if the entire range overflows.
  //
  // Either way, the slice is contiguous (graph integrity preserved,
  // CHAIN_PRECEDES edges stay intact). Stratified sampling would break
  // the chain so it's not an option.
  const direction = params.get('direction') === 'oldest' ? 'oldest' : 'newest'
  const { records: windowedRecords, total: totalInWindow } = store.getRecordsByCreatorKey(
    creatorKey,
    { since: window.since, until: window.until, direction, limit },
  )

  const eventTypeFilter = params.get('event_type')
  const filteredRecords = eventTypeFilter
    ? windowedRecords.filter((r) => {
        const normalized = normalizeEventTypeFilter(eventTypeFilter)
        const recordLabel = r.event_type.startsWith('https://atrib.dev/v1/types/')
          ? graphLabelFromEventTypeUri(r.event_type)
          : r.event_type
        return recordLabel === normalized || r.event_type === eventTypeFilter
      })
    : windowedRecords

  // Activity-map scope: per spec §3.4.7, the creator activity-map exists
  // to surface CROSS-SESSION relationships (CROSS_SESSION via session_token,
  // INFORMED_BY across context_ids, PROVENANCE_OF anchoring sessions to
  // upstream genesis records, plus ANNOTATES + REVISES across boundaries).
  // Intra-session sequencing, SESSION_PRECEDES (§3.2.4 step 2) and
  // SESSION_PARALLEL (§3.2.4 step 3), is what the per-session view at
  // /v1/graph/<context_id> renders. Including those edges in the
  // activity-map response produces O(N²) edge counts when records in a
  // session don't chain (a single session of 500 records produces 125k
  // SESSION_PRECEDES pairs), swamping the cross-session signal the
  // activity map exists for.
  //
  // The opt-in `?include_intra_session=true` query parameter restores the
  // unfiltered view for callers that want every edge type (e.g., a
  // single-creator analytics tool that ALSO wants per-session ordering).
  // Default is false: cross-session signal only.
  //
  // Implementation: we pass compactIntraSessionEdges: true to buildGraph so
  // intra-session derivation skips chain-component-internal pairs at the
  // builder level (§3.4.1.1), avoiding the O(N²) work entirely. The
  // post-build filter then drops the small remaining set of cross-component
  // adjacent edges when include_intra_session is false. Without the
  // builder-level compaction, a 1500-record mega-session would still iterate
  // 1.1M pairs inside buildGraph just to have the edges thrown away.
  const includeIntraSession = params.get('include_intra_session') === 'true'

  const graph = await buildGraph(filteredRecords, [], {
    includeGapNodes: false,
    includeCrossSession: true,
    signaturesVerified: true,
    revocations: buildRegistry(store),
    logIndexLookup: logIndexLookup(store),
    compactIntraSessionEdges: !includeIntraSession,
    resolveRecordReference: recordReferenceLookup(store),
    resolveProvenanceReference: provenanceReferenceLookup(store),
  })

  const filteredGraph = includeIntraSession
    ? graph
    : {
        ...graph,
        edges: graph.edges.filter(
          (e) => e.type !== 'SESSION_PRECEDES' && e.type !== 'SESSION_PARALLEL',
        ),
      }
  filteredGraph.edge_count = filteredGraph.edges.length

  // effective_window: the actual [first_ts, last_ts] range covered by
  // the records we're returning. When the response is truncated and
  // direction='oldest', this is a contiguous prefix of the requested
  // window. When direction='newest' and truncated, this is a contiguous
  // suffix. Lets the caller render "you asked for X-Y, got X-Z" without
  // computing it client-side.
  //
  // Single-pass min/max instead of Math.min(...spread), the spread
  // form passes every record as a separate function argument, which
  // is fine for hundreds but degrades for thousands and is dependent
  // on V8 stack-frame limits. The loop is O(n) with constant memory.
  let effSince: number | null = null
  let effUntil: number | null = null
  for (const r of filteredRecords) {
    if (effSince === null || r.timestamp < effSince) effSince = r.timestamp
    if (effUntil === null || r.timestamp > effUntil) effUntil = r.timestamp
  }
  const effectiveWindow = { since: effSince, until: effUntil }

  sendJson(res, 200, {
    creator_key: creatorKey,
    window: { since: window.since, until: window.until, limit, direction },
    record_count: filteredRecords.length,
    total_in_window: totalInWindow,
    truncated: totalInWindow > limit,
    effective_window: effectiveWindow,
    intra_session_edges_filtered: !includeIntraSession,
    graph: filteredGraph,
  })
}

// Limits for backward provenance walk. Trace depth is bounded both by edge
// hops and total ancestor count so a degenerate fan-out doesn't return a
// multi-megabyte payload.
const TRACE_DEFAULT_DEPTH = 5
const TRACE_MAX_DEPTH = 20
const TRACE_MAX_NODES = 500

async function handleTrace(
  res: ServerResponse,
  store: RecordStore,
  recordHashHex: string,
  params: URLSearchParams,
): Promise<void> {
  const rawDepth = parseInt(params.get('depth') ?? String(TRACE_DEFAULT_DEPTH), 10)
  const depth = Math.max(
    1,
    Math.min(Number.isNaN(rawDepth) ? TRACE_DEFAULT_DEPTH : rawDepth, TRACE_MAX_DEPTH),
  )
  // include_annotations: include ANNOTATES targets in the walk (default true:
  // annotations point at records the agent commented on, so they're part of
  // the cognitive provenance even though §3.2.4 derives them as forward edges
  // from annotation→target). Same for revisions.
  const includeAnnotations = params.get('include_annotations') !== 'false'
  const includeRevisions = params.get('include_revisions') !== 'false'

  // Resolve records by record_hash through the store's own index. The store
  // hashes each record exactly once at ingest and looks it up by a unique
  // index, so this is a point lookup.
  //
  // This used to rebuild the whole index per request: getAllRecords() followed
  // by canonicalRecord -> sha256 -> hexEncode over every record in the store.
  // That was written when the log held "low thousands" of records. At 112k it
  // allocated ~80MB of transient strings and burned >1s of CPU per request,
  // against a V8 heap already ~450MB full of the resident record set. The
  // allocation could not be satisfied, so V8 aborted the process
  // ("Ineffective mark-compacts near heap limit") on every trace request,
  // which Fly served as a 502. Keep hash resolution a point lookup; the walk
  // below does nothing else.
  const recordByHash = (hashHex: string): AtribRecord | null =>
    store.getRecordByHash(hashHex)?.record ?? null

  const startRecord = recordByHash(recordHashHex)
  if (!startRecord) {
    return sendProblem(
      res,
      404,
      'record-not-found',
      `No record with hash sha256:${recordHashHex}`,
      `/v1/trace/${recordHashHex}`,
    )
  }

  // BFS backward from start. At each step, collect the record's ancestors:
  //   - informed_by[] entries (sha256:<hex> strings)
  //   - provenance_token (genesis-only; truncated 16-byte ref)
  //   - annotates (if include_annotations and event_type=annotation)
  //   - revises (if include_revisions and event_type=revision)
  // For each resolved ancestor, recurse one hop deeper (up to `depth`). Track
  // visited hashes to prevent cycles (records are immutable, so a cycle would
  // indicate a malformed chain, defensive).
  const visited = new Set<string>([recordHashHex])
  const collected: AtribRecord[] = [startRecord]
  let frontier: string[] = [recordHashHex]
  let truncatedByDepth = false
  let truncatedByCount = false

  for (let hop = 0; hop < depth; hop++) {
    const next: string[] = []
    for (const hash of frontier) {
      const record = recordByHash(hash)
      if (!record) continue
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = record as any

      const candidates: string[] = []
      if (Array.isArray(r.informed_by)) {
        for (const ref of r.informed_by) {
          if (typeof ref === 'string' && ref.startsWith('sha256:')) {
            candidates.push(ref.slice('sha256:'.length))
          }
        }
      }
      if (
        typeof r.annotates === 'string' &&
        includeAnnotations &&
        r.annotates.startsWith('sha256:')
      ) {
        candidates.push(r.annotates.slice('sha256:'.length))
      }
      if (typeof r.revises === 'string' && includeRevisions && r.revises.startsWith('sha256:')) {
        candidates.push(r.revises.slice('sha256:'.length))
      }
      // provenance_token is the truncated-16-byte form per §1.2.6; we cannot
      // resolve it back to a full record_hash without scanning. Skip from the
      // walk but include in the response for downstream UI to display.

      for (const ancestorHash of candidates) {
        if (visited.has(ancestorHash)) continue
        visited.add(ancestorHash)
        const ancestor = recordByHash(ancestorHash)
        if (ancestor) {
          collected.push(ancestor)
          next.push(ancestorHash)
        }
        // If the ancestor is dangling (not in the store), still mark visited
        // so we don't try to resolve it again. The graph layer's dangling-
        // node mechanism (§3.2.4 step 6) will surface the unresolved ref.
        if (collected.length >= TRACE_MAX_NODES) {
          truncatedByCount = true
          break
        }
      }
      if (collected.length >= TRACE_MAX_NODES) break
    }
    if (collected.length >= TRACE_MAX_NODES) break
    if (next.length === 0) break
    frontier = next
    if (hop === depth - 1 && next.length > 0) {
      // We hit the depth ceiling but still had ancestors to walk; flag for
      // the caller so the dashboard can render a "depth truncated" affordance.
      truncatedByDepth = true
    }
  }

  // Build the graph from the collected ancestor set. This produces the same
  // node/edge shape as /v1/graph/:context_id, but the node set is restricted
  // to the trace ancestors rather than a single context_id.
  const graph = await buildGraph(collected, [], {
    includeGapNodes: false,
    includeCrossSession: true,
    signaturesVerified: true,
    revocations: buildRegistry(store),
    logIndexLookup: logIndexLookup(store),
    resolveRecordReference: recordReferenceLookup(store),
    resolveProvenanceReference: provenanceReferenceLookup(store),
  })

  sendJson(res, 200, {
    start_record_hash: `sha256:${recordHashHex}`,
    depth_requested: depth,
    depth_walked: depth - (truncatedByDepth ? 0 : 0),
    record_count: collected.length,
    truncated_by_depth: truncatedByDepth,
    truncated_by_count: truncatedByCount,
    graph,
  })
}

// /v1/chain/:record_hash: substrate-derived chronology chain walk per §3.4.6.
// Walks CHAIN_PRECEDES backward from the starting record, resolving each step
// via record.chain_root (which carries the prior record's hex hash, prefixed
// with "sha256:"). Terminates at the session's genesis record where chain_root
// equals SHA-256(context_id) per §1.2.3. The walk is linear (each non-genesis
// record has exactly one chain_precedes ancestor) so truncation is depth-only.
async function handleChain(
  res: ServerResponse,
  store: RecordStore,
  recordHashHex: string,
  params: URLSearchParams,
): Promise<void> {
  const rawDepth = parseInt(params.get('depth') ?? String(TRACE_DEFAULT_DEPTH), 10)
  const depth = Math.max(
    1,
    Math.min(Number.isNaN(rawDepth) ? TRACE_DEFAULT_DEPTH : rawDepth, TRACE_MAX_DEPTH),
  )

  // Resolve chain_root references back to records through the store's own
  // hash index. Mirrors handleTrace: a point lookup, not a per-request
  // rebuild of the whole index (see the note in handleTrace for why the
  // rebuild was fatal at production log size).
  const recordByHash = (hashHex: string): AtribRecord | null =>
    store.getRecordByHash(hashHex)?.record ?? null

  const startRecord = recordByHash(recordHashHex)
  if (!startRecord) {
    return sendProblem(
      res,
      404,
      'record-not-found',
      `No record with hash sha256:${recordHashHex}`,
      `/v1/chain/${recordHashHex}`,
    )
  }

  const collected: AtribRecord[] = [startRecord]
  const visited = new Set<string>([recordHashHex])
  let truncatedByDepth = false
  let current: AtribRecord = startRecord

  for (let hop = 0; hop < depth; hop++) {
    // Genesis termination: chain_root === SHA-256(context_id). At genesis the
    // record has no further predecessor; the walk completes naturally.
    const expectedGenesis = `sha256:${hexEncode(sha256(new TextEncoder().encode(current.context_id)))}`
    if (current.chain_root === expectedGenesis) break

    if (!current.chain_root.startsWith('sha256:')) break
    const ancestorHash = current.chain_root.slice('sha256:'.length)
    if (visited.has(ancestorHash)) break
    visited.add(ancestorHash)

    const ancestor = recordByHash(ancestorHash)
    if (!ancestor) break // chain_root references a record outside the store
    collected.push(ancestor)
    current = ancestor

    if (hop === depth - 1) {
      // Hit the depth ceiling but the chain may extend further, flag for
      // the caller so the dashboard can offer "load more" affordance.
      const nextGenesis = `sha256:${hexEncode(sha256(new TextEncoder().encode(current.context_id)))}`
      if (current.chain_root !== nextGenesis) truncatedByDepth = true
    }
  }

  const graph = await buildGraph(collected, [], {
    includeGapNodes: false,
    includeCrossSession: false,
    signaturesVerified: true,
    revocations: buildRegistry(store),
    logIndexLookup: logIndexLookup(store),
    resolveRecordReference: recordReferenceLookup(store),
    resolveProvenanceReference: provenanceReferenceLookup(store),
  })

  sendJson(res, 200, {
    start_record_hash: `sha256:${recordHashHex}`,
    depth_requested: depth,
    record_count: collected.length,
    truncated_by_depth: truncatedByDepth,
    truncated_by_count: false, // linear walk; count truncation unreachable
    graph,
  })
}

async function handleIngest(
  req: IncomingMessage,
  res: ServerResponse,
  store: RecordStore,
  onRecordIngested?: (record: AtribRecord, logIndex: number | undefined) => void | Promise<void>,
): Promise<void> {
  let body: string
  try {
    body = await readBody(req)
  } catch {
    return sendProblem(res, 413, 'body-too-large', 'Request body too large', '/v1/ingest')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return sendProblem(res, 400, 'invalid-json', 'Invalid JSON body', '/v1/ingest')
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return sendProblem(res, 400, 'invalid-body', 'Body must be a JSON object', '/v1/ingest')
  }

  const record = parsed as AtribRecord
  const validation = validateSubmission(record)
  if (!validation.ok) {
    return sendProblem(
      res,
      400,
      'validation-failed',
      validation.error ?? 'Validation failed',
      '/v1/ingest',
    )
  }

  const valid = await verifyRecord(record)
  if (!valid) {
    return sendProblem(
      res,
      400,
      'signature-invalid',
      'Ed25519 signature verification failed',
      '/v1/ingest',
    )
  }

  // x-atrib-log-index: optional, advisory. log-node sends it on fanout
  // (POST /v1/ingest). When present, graph-node uses it to apply
  // revocation logic per §1.9.3. When absent, the record's log_index
  // is null and revocation cannot be applied to records signed by
  // this creator_key.
  const headerIdx = req.headers['x-atrib-log-index']
  let logIndex: number | undefined
  if (typeof headerIdx === 'string' && /^\d+$/.test(headerIdx)) {
    const parsedIdx = Number(headerIdx)
    if (Number.isSafeInteger(parsedIdx)) logIndex = parsedIdx
  }
  const changed = store.addRecord(record, logIndex)

  // Persistence hook (optional). The archive append is best-effort: a
  // failure here means the record stays in the store but is missing if the
  // database is ever rebuilt from the archive. Logged but not surfaced to the
  // caller; the producer-local mirror remains the ultimate recovery source. Awaiting the hook serializes appends per ingest, which
  // is what we want (the order the in-memory store accepted records is the
  // order they're durably recorded).
  //
  // Skip the hook on dedup hits: re-appending an already-archived record
  // bloats the archive with duplicates and slows replay-on-cold-start. The
  // store's unique hash index is the source of truth.
  if (onRecordIngested && changed) {
    try {
      await onRecordIngested(record, logIndex)
    } catch (err) {
      console.error('graph-node: persistence hook failed', err)
    }
  }

  sendJson(res, 200, { ok: true })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendJsonBytes(res, status, Buffer.from(JSON.stringify(body)))
}

function sendJsonBytes(res: ServerResponse, status: number, body: Buffer): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.setHeader('content-length', body.length)
  res.end(body)
}

function sendProblem(
  res: ServerResponse,
  status: number,
  type: string,
  detail: string,
  instance: string,
): void {
  const body = {
    type: `https://atrib.dev/problems/${type}`,
    title: type.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
    status,
    detail,
    instance,
  }
  const json = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/problem+json')
  res.setHeader('content-length', Buffer.byteLength(json))
  res.end(json)
}

const MAX_BODY_BYTES = 64 * 1024

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += (chunk as Buffer).length
    if (total > MAX_BODY_BYTES) {
      req.destroy()
      throw new Error('body too large')
    }
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf-8')
}
