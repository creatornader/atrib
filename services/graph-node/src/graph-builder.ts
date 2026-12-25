// SPDX-License-Identifier: Apache-2.0

/**
 * Attribution graph builder (section 3.2.4).
 *
 * Applies the 9 normative edge derivation steps to a set of attribution
 * records and optional gap nodes to produce a GraphResponse.
 *
 *   Step 1: CHAIN_PRECEDES
 *   Step 2: SESSION_PRECEDES
 *   Step 3: SESSION_PARALLEL
 *   Step 4: CONVERGES_ON
 *   Step 5: CROSS_SESSION
 *   Step 6: INFORMED_BY (D041)
 *   Step 7: PROVENANCE_OF (D044)
 *   Step 8: ANNOTATES (D058)
 *   Step 9: REVISES (D059)
 *
 * Two implementations applying these rules to identical input records
 * MUST produce identical edge sets.
 */

import {
  canonicalRecord,
  sha256,
  hexEncode,
  base64urlEncode,
  verifyRecord,
  genesisChainRoot,
} from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'
import type {
  GraphNode,
  GraphEdge,
  GraphResponse,
  GapNode,
  VerificationState,
  EventType,
  ReferenceStatus,
} from '@atrib/verify'
import { graphLabelFromEventTypeUri, applyRevocation } from '@atrib/verify'
import type { RevocationEntry } from '@atrib/verify'

// GapNode is re-exported for use by store.ts and callers.
export type { GapNode }

export interface BuildGraphOptions {
  includeGapNodes?: boolean
  includeCrossSession?: boolean
  /**
   * Revocation registry from @atrib/verify (built by scanning all records
   * for key_revocation events). When provided, nodes whose creator_key
   * was retired before their log_index get verification_state set to
   * 'revoked_after_revocation' per spec §1.9.3.
   */
  revocations?: Map<string, RevocationEntry>
  /**
   * Lookup function: record_hash hex (without 'sha256:' prefix) → log_index.
   * Required for revocation logic to work; without it nodes have null
   * log_index and revocation cannot be applied.
   */
  logIndexLookup?: (recordHashHex: string) => number | null
  /**
   * When set, emit SESSION_PRECEDES (§3.2.4 step 2) and SESSION_PARALLEL
   * (§3.2.4 step 3) only between records that carry independent information.
   * Two reductions stack:
   *
   *   1. Chain-component skip. If two records sit in the same CHAIN_PRECEDES
   *      connected component, their temporal order is already encoded in
   *      the chain, a SESSION_PRECEDES edge between them is information-
   *      free. Computed via Union-Find over the chain edges.
   *
   *   2. Adjacent-only emission. For pairs that ARE in different chain
   *      components, emit one edge per consecutive pair in time order rather
   *      than the full N*(N-1)/2 pairwise set: SESSION_PRECEDES when their
   *      timestamps differ, SESSION_PARALLEL when they are equal. The
   *      transitive "X happens-before Z" relation is implied by "X→Y" +
   *      "Y→Z" and doesn't need to be materialized as an edge.
   *
   * Stacked, these reduce a fully-chained 1484-record session from 1.1M
   * SESSION_PRECEDES candidates to 0 emitted edges (chain encodes order
   * already), and a 1484-record unchained session from 1.1M candidates to
   * 1483 edges (one per consecutive pair).
   *
   * Default false (preserves the full pairwise derivation per spec §3.2.4
   * steps 2-3 verbatim), which is what the §3.2.4 conformance corpus runs.
   * The server sets it for every endpoint, so no response carries the full
   * set.
   *
   * Tracked separately from §3.4.7's intra-session filter for the identity
   * view: that endpoint drops intra-session edges entirely; this option
   * preserves the temporal links across chain boundaries.
   */
  compactIntraSessionEdges?: boolean
  /**
   * Set to false for a caller that returns only nodes: leaves out CONVERGES_ON
   * and CROSS_SESSION, and does not apply the `links` limit. Defaults to true.
   */
  includeTransactionEdges?: boolean
  /**
   * Set to false for a caller that returns only record nodes: leaves out steps
   * 6 to 9 and their synthetic nodes, and does not apply the
   * `outsideReferences` limit. Defaults to true.
   */
  includeReferences?: boolean
  /**
   * Throw GraphTooLargeError, before deriving steps 4 to 9, for a graph past
   * either limit (§3.4.1.2). `links` counts CONVERGES_ON, CROSS_SESSION and
   * INFORMED_BY edges. `outsideReferences` counts informed_by entries that name
   * a record outside the response. Unlimited by default.
   */
  limits?: { links: number; outsideReferences: number }
  /**
   * How to decide whether a record's signature is valid, given its hash hex.
   * Defaults to `verifyRecord`. The server remembers outcomes instead, because
   * checking costs over a millisecond per record on the thread that also takes
   * ingests.
   */
  signatureCheck?: (record: AtribRecord, recordHashHex: string) => Promise<boolean>
  /**
   * Optional global lookup for record-hash references that are outside the
   * current graph response. When supplied, synthetic reference placeholders
   * can distinguish external records from truly missing records.
   */
  resolveRecordReference?: (recordHashHex: string) => ReferenceTarget | null
  /**
   * Optional global lookup for provenance_token references that are outside
   * the current graph response.
   */
  resolveProvenanceReference?: (token16: string, sourceContextId: string) => ReferenceTarget | null
}

// A value that is not a record hash or a 16-byte token names no record.
const RECORD_REFERENCE_RE = /^sha256:[0-9a-f]{64}$/
const TOKEN16_RE = /^[A-Za-z0-9_-]{22}$/

export class GraphTooLargeError extends Error {}

export interface ReferenceTarget {
  record_hash: string
  event_type: EventType
  event_type_uri: string | null
  creator_key: string | null
  context_id: string
  timestamp: number
  log_index: number | null
}

/** Build an attribution graph from records and gap nodes. */
export async function buildGraph(
  records: AtribRecord[],
  gapNodes: GapNode[] = [],
  options: BuildGraphOptions = {},
): Promise<GraphResponse> {
  const includeGapNodes = options.includeGapNodes ?? true
  const includeCrossSession = options.includeCrossSession ?? true
  const signatureCheck = options.signatureCheck ?? ((record) => verifyRecord(record))

  const recordInfo = records
    .map((record) => {
      const canonical = canonicalRecord(record)
      const digest = sha256(canonical)
      const hash = hexEncode(digest)
      return {
        record,
        hash,
        nodeId: `sha256:${hash}`,
        token16: base64urlEncode(digest.slice(0, 16)),
      }
    })
    .sort((a, b) => {
      if (a.record.timestamp !== b.record.timestamp) return a.record.timestamp - b.record.timestamp
      const aKey = `${a.record.context_id}:${a.record.content_id ?? a.nodeId}`
      const bKey = `${b.record.context_id}:${b.record.content_id ?? b.nodeId}`
      return aKey < bKey ? -1 : aKey > bKey ? 1 : 0
    })
  const sorted = recordInfo.map(({ record }) => record)
  const infoByRecord = new Map(recordInfo.map((info) => [info.record, info]))
  const infoByNodeId = new Map(recordInfo.map((info) => [info.nodeId, info]))

  // Build node map: record_hash -> GraphNode
  const nodes: GraphNode[] = []
  const nodeById = new Map<string, GraphNode>()
  // Map canonical hash (hex) to node ID for chain_root lookups
  const hashToNodeId = new Map<string, string>()

  for (const { record, hash, nodeId } of recordInfo) {
    let verificationState: VerificationState = 'signature_valid'
    try {
      if (!(await signatureCheck(record, hash))) verificationState = 'unsigned'
    } catch {
      verificationState = 'unsigned'
    }

    const isGenesis = record.chain_root.startsWith('sha256:') &&
      record.chain_root === genesisChainRoot(record.context_id)

    const logIndex = options.logIndexLookup ? options.logIndexLookup(hash) : null
    const node: GraphNode = {
      id: nodeId,
      event_type: graphLabelFromEventTypeUri(record.event_type),
      event_type_uri: record.event_type,
      content_id: record.content_id ?? null,
      creator_key: record.creator_key,
      chain_root: record.chain_root,
      context_id: record.context_id,
      timestamp: record.timestamp,
      log_index: logIndex,
      verification_state: verificationState,
      is_genesis: isGenesis,
    }
    if (options.revocations) {
      node.verification_state = applyRevocation(node, options.revocations)
    }

    nodes.push(node)
    nodeById.set(nodeId, node)
    hashToNodeId.set(hash, nodeId)
  }

  // Add gap nodes
  if (includeGapNodes) {
    for (const gap of gapNodes) {
      const gapIdInput = `${gap.tool_url}:${gap.tool_name}:${gap.context_id}`
      const encoder = new TextEncoder()
      const gapHash = hexEncode(sha256(encoder.encode(gapIdInput)))
      const nodeId = `gap:${gapHash}`

      const node: GraphNode = {
        id: nodeId,
        event_type: 'gap_node',
        event_type_uri: null,
        content_id: null,
        creator_key: null,
        chain_root: null,
        context_id: gap.context_id,
        timestamp: gap.timestamp,
        log_index: null,
        verification_state: 'unsigned',
        is_genesis: false,
      }
      nodes.push(node)
      nodeById.set(nodeId, node)
    }
  }

  // Edge derivation (section 3.2.4, normative, must be applied in order)
  const edges: GraphEdge[] = []
  const chainPrecedesPairs = new Set<string>() // "sourceId->targetId"
  const compact = options.compactIntraSessionEdges ?? false

  // Union-Find over CHAIN_PRECEDES connectivity. Used by the compact path to
  // skip SESSION_PRECEDES/SESSION_PARALLEL between transitively-chained
  // records, since the chain already encodes their relationship.
  const chainParent = new Map<string, string>()
  const findChainRoot = (id: string): string => {
    let curr = id
    let parent = chainParent.get(curr)
    while (parent !== undefined && parent !== curr) {
      curr = parent
      parent = chainParent.get(curr)
    }
    const root = curr
    // Path compression
    let walker = id
    while (walker !== root) {
      const next = chainParent.get(walker) ?? walker
      chainParent.set(walker, root)
      walker = next
      if (next === walker) break
    }
    return root
  }
  const unionChain = (a: string, b: string): void => {
    const rootA = findChainRoot(a)
    const rootB = findChainRoot(b)
    if (rootA !== rootB) chainParent.set(rootA, rootB)
  }

  // Step 1: CHAIN_PRECEDES
  for (const node of nodes) {
    if (node.is_genesis || node.event_type === 'gap_node') continue
    if (!node.chain_root) continue

    const expectedHash = node.chain_root.replace('sha256:', '')
    const parentId = hashToNodeId.get(expectedHash)
    if (parentId) {
      edges.push({
        type: 'CHAIN_PRECEDES',
        source: parentId,
        target: node.id,
        directed: true,
      })
      chainPrecedesPairs.add(`${parentId}->${node.id}`)
      chainPrecedesPairs.add(`${node.id}->${parentId}`)
      if (compact) unionChain(parentId, node.id)
    }
  }

  // Step 2: SESSION_PRECEDES
  const sessionPrecedesPairs = new Set<string>()
  const byContext = groupByContextId(nodes)

  if (compact) {
    // Compact path, steps 2 and 3 together: sort each context's records by
    // timestamp and link consecutive records that belong to different chain
    // components. A session gets fewer of these edges than it has nodes.
    for (const contextNodes of byContext.values()) {
      const ts = [...contextNodes].sort((a, b) => {
        if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      })
      for (let i = 0; i < ts.length - 1; i++) {
        const a = ts[i]!
        const b = ts[i + 1]!
        if (findChainRoot(a.id) === findChainRoot(b.id)) continue
        if (a.timestamp < b.timestamp) {
          edges.push({ type: 'SESSION_PRECEDES', source: a.id, target: b.id, directed: true })
        } else {
          edges.push({ type: 'SESSION_PARALLEL', source: a.id, target: b.id, directed: false })
        }
      }
    }
  } else {
    for (const contextNodes of byContext.values()) {
      for (let i = 0; i < contextNodes.length; i++) {
        for (let j = i + 1; j < contextNodes.length; j++) {
          const a = contextNodes[i]!
          const b = contextNodes[j]!
          const pairKey = `${a.id}->${b.id}`
          const reversePairKey = `${b.id}->${a.id}`

          // Skip if CHAIN_PRECEDES exists between them
          if (chainPrecedesPairs.has(pairKey) || chainPrecedesPairs.has(reversePairKey)) continue

          if (a.timestamp < b.timestamp) {
            edges.push({ type: 'SESSION_PRECEDES', source: a.id, target: b.id, directed: true })
            sessionPrecedesPairs.add(pairKey)
            sessionPrecedesPairs.add(reversePairKey)
          } else if (b.timestamp < a.timestamp) {
            edges.push({ type: 'SESSION_PRECEDES', source: b.id, target: a.id, directed: true })
            sessionPrecedesPairs.add(pairKey)
            sessionPrecedesPairs.add(reversePairKey)
          }
          // Equal timestamps handled in Step 3 (SESSION_PARALLEL)
        }
      }
    }
  }

  // Step 3: SESSION_PARALLEL
  // The compact path emitted these with step 2.
  if (!compact) {
    for (const contextNodes of byContext.values()) {
      for (let i = 0; i < contextNodes.length; i++) {
        for (let j = i + 1; j < contextNodes.length; j++) {
          const a = contextNodes[i]!
          const b = contextNodes[j]!
          const pairKey = `${a.id}->${b.id}`
          const reversePairKey = `${b.id}->${a.id}`

          if (chainPrecedesPairs.has(pairKey) || chainPrecedesPairs.has(reversePairKey)) continue
          if (sessionPrecedesPairs.has(pairKey) || sessionPrecedesPairs.has(reversePairKey)) continue

          edges.push({ type: 'SESSION_PARALLEL', source: a.id, target: b.id, directed: false })
        }
      }
    }
  }

  const includeTransactionEdges = options.includeTransactionEdges ?? true
  const sessionTokenOf = (node: GraphNode): string | undefined =>
    infoByNodeId.get(node.id)?.record.session_token
  const includeReferences = options.includeReferences ?? true
  if (options.limits) {
    let links = 0
    let outsideReferences = 0
    for (const { informed_by } of sorted) {
      if (!Array.isArray(informed_by)) continue
      for (const ref of informed_by) {
        if (!RECORD_REFERENCE_RE.test(ref)) continue
        links += 1
        if (!hashToNodeId.has(ref.slice('sha256:'.length))) outsideReferences += 1
      }
    }
    if (includeTransactionEdges) {
      links += countTransactionPairs(nodes, (n) => n.context_id)
      if (includeCrossSession) {
        // CROSS_SESSION needs the same token and a different context.
        links += countTransactionPairs(nodes, sessionTokenOf)
        links -= countTransactionPairs(nodes, (n) => {
          const token = sessionTokenOf(n)
          return token && `${n.context_id}:${token}`
        })
      }
    }
    if (includeTransactionEdges && links > options.limits.links) {
      throw new GraphTooLargeError(`more than ${options.limits.links} links`)
    }
    if (includeReferences && outsideReferences > options.limits.outsideReferences) {
      throw new GraphTooLargeError(
        `more than ${options.limits.outsideReferences} references to records outside it`,
      )
    }
  }

  // Step 4: CONVERGES_ON
  for (const contextNodes of includeTransactionEdges ? byContext.values() : []) {
    const txNodes = contextNodes.filter((n) => n.event_type === 'transaction')
    const contributingNodes = contextNodes.filter(
      (n) => n.event_type === 'tool_call' || n.event_type === 'gap_node',
    )

    for (const txNode of txNodes) {
      for (const contributor of contributingNodes) {
        edges.push({
          type: 'CONVERGES_ON',
          source: contributor.id,
          target: txNode.id,
          directed: true,
        })
      }
    }
  }

  // Step 5: CROSS_SESSION
  if (includeTransactionEdges && includeCrossSession) {
    const txNodes = nodes.filter((n) => n.event_type === 'transaction')
    const toolCallsByToken = new Map<string, GraphNode[]>()
    for (const node of nodes) {
      const token = node.event_type === 'tool_call' ? sessionTokenOf(node) : undefined
      if (!token) continue
      const list = toolCallsByToken.get(token) ?? []
      list.push(node)
      toolCallsByToken.set(token, list)
    }
    for (const txNode of txNodes) {
      const token = sessionTokenOf(txNode)
      if (!token) continue

      for (const otherNode of toolCallsByToken.get(token) ?? []) {
        if (otherNode.context_id === txNode.context_id) continue

        edges.push({ type: 'CROSS_SESSION', source: otherNode.id, target: txNode.id, directed: true })
      }
    }
  }

  // Per §3.2.4 steps 6-9: lazy creation of synthetic reference nodes for
  // targets absent from the current resolved set. If the caller supplies a
  // global resolver, the placeholder can tell clients whether the target is
  // merely out-of-scope or genuinely missing from the graph service.
  const ensureReferenceNode = (
    id: string,
    status: ReferenceStatus,
    ref: { hash?: string; token?: string },
    target?: ReferenceTarget,
  ): void => {
    if (nodeById.has(id)) return
    const node: GraphNode = {
      id,
      event_type: 'dangling_node',
      event_type_uri: null,
      content_id: null,
      creator_key: target?.creator_key ?? null,
      chain_root: null,
      context_id: target?.context_id ?? '',
      timestamp: target?.timestamp ?? 0,
      log_index: target?.log_index ?? null,
      verification_state: target
        ? (target.log_index === null ? 'signature_valid' : 'log_committed')
        : 'unsigned',
      is_genesis: false,
      reference_status: status,
      ...(ref.hash ? { reference_hash: ref.hash } : {}),
      ...(ref.token ? { reference_token: ref.token } : {}),
      reference_context_id: target?.context_id ?? null,
      reference_event_type: target?.event_type ?? null,
      reference_log_index: target?.log_index ?? null,
    }
    nodes.push(node)
    nodeById.set(id, node)
  }

  type Classified = { status: ReferenceStatus; target?: ReferenceTarget; reason?: string }

  // Many records can name one target, and each lookup reads its stored body.
  const remember = (classify: (...key: string[]) => Classified) => {
    const seen = new Map<string, Classified>()
    return (...key: string[]): Classified => {
      const id = key.join(':')
      let result = seen.get(id)
      if (!result) seen.set(id, (result = classify(...key)))
      return result
    }
  }

  const classifyRecordReference = remember((refHash: string) => {
    const target = options.resolveRecordReference?.(refHash)
    if (target) return { status: 'external', target, reason: 'target_out_of_scope' }
    if (options.resolveRecordReference) return { status: 'missing', reason: 'target_not_found' }
    return { status: 'unresolved' }
  })

  const classifyProvenanceReference = remember((token16: string, sourceContextId: string) => {
    const target = options.resolveProvenanceReference?.(token16, sourceContextId)
    if (target) return { status: 'external', target, reason: 'target_out_of_scope' }
    if (options.resolveProvenanceReference) return { status: 'missing', reason: 'target_not_found' }
    return { status: 'unresolved', reason: 'no_token_source_in_record_set' }
  })

  const danglingEdgeFields = (
    status: ReferenceStatus,
    ref: { hash?: string; token?: string },
    target?: ReferenceTarget,
    reason?: string,
  ): Pick<GraphEdge, 'dangling' | 'reference_status' | 'reference_hash' | 'reference_token' | 'reference_context_id' | 'reference_event_type' | 'reference_log_index' | 'reason'> => ({
    dangling: true,
    reference_status: status,
    ...(ref.hash ? { reference_hash: ref.hash } : {}),
    ...(ref.token ? { reference_token: ref.token } : {}),
    reference_context_id: target?.context_id ?? null,
    reference_event_type: target?.event_type ?? null,
    reference_log_index: target?.log_index ?? null,
    ...(reason ? { reason } : {}),
  })

  // Step 6: INFORMED_BY (D041, spec §3.2.4)
  // For each record A with a non-empty informed_by array, create one
  // INFORMED_BY edge per entry. Direction A → B reads "A is informed by B".
  // Targets resolve via record_hash lookup; unresolved entries get a
  // synthetic dangling target so the agent's claim stays visible.
  const claims = includeReferences ? sorted : []
  for (const record of claims) {
    const informedBy = record.informed_by
    if (!Array.isArray(informedBy) || informedBy.length === 0) continue
    const sourceHash = infoByRecord.get(record)!.hash
    const sourceId = `sha256:${sourceHash}`
    for (const ref of informedBy) {
      if (typeof ref !== 'string' || !RECORD_REFERENCE_RE.test(ref)) continue
      const refHash = ref.slice('sha256:'.length)
      const targetId = hashToNodeId.get(refHash)
      if (targetId) {
        edges.push({ type: 'INFORMED_BY', source: sourceId, target: targetId, directed: true })
      } else {
        const danglingId = `dangling:${ref}`
        const classified = classifyRecordReference(refHash)
        ensureReferenceNode(danglingId, classified.status, { hash: ref }, classified.target)
        edges.push({
          type: 'INFORMED_BY',
          source: sourceId,
          target: danglingId,
          directed: true,
          ...danglingEdgeFields(classified.status, { hash: ref }, classified.target, classified.reason),
        })
      }
    }
  }

  // Step 7: PROVENANCE_OF (D044, spec §3.2.4)
  // For each session-genesis record D carrying provenance_token T, find any
  // record U with first 16 bytes of SHA-256(JCS(U)) matching T AND
  // U.context_id ≠ D.context_id. Direction D → U reads "D's session
  // descends from U's anchor." Non-genesis records carrying
  // provenance_token are malformed per §1.2.6 and excluded from derivation.
  const infoByToken16 = new Map<string, typeof recordInfo>()
  for (const info of recordInfo) {
    const list = infoByToken16.get(info.token16) ?? []
    list.push(info)
    infoByToken16.set(info.token16, list)
  }
  for (const record of claims) {
    const provenanceToken = record.provenance_token
    if (typeof provenanceToken !== 'string' || !TOKEN16_RE.test(provenanceToken)) continue
    if (record.chain_root !== genesisChainRoot(record.context_id)) continue
    const sourceHash = infoByRecord.get(record)!.hash
    const sourceId = `sha256:${sourceHash}`
    const resolvedTargetId = infoByToken16
      .get(provenanceToken)
      ?.find((candidate) => candidate.record.context_id !== record.context_id)?.nodeId
    if (resolvedTargetId) {
      edges.push({
        type: 'PROVENANCE_OF',
        source: sourceId,
        target: resolvedTargetId,
        directed: true,
      })
    } else {
      const danglingId = `dangling:provenance:${provenanceToken}`
      const classified = classifyProvenanceReference(provenanceToken, record.context_id)
      ensureReferenceNode(danglingId, classified.status, { token: provenanceToken }, classified.target)
      edges.push({
        type: 'PROVENANCE_OF',
        source: sourceId,
        target: danglingId,
        directed: true,
        ...danglingEdgeFields(
          classified.status,
          { token: provenanceToken },
          classified.target,
          classified.reason ?? 'no_token_source_in_record_set',
        ),
      })
    }
  }

  // Step 8: ANNOTATES (D058, spec §3.2.4)
  // For each annotation record A (event_type =
  // https://atrib.dev/v1/types/annotation) carrying a non-empty `annotates`
  // field referencing record T, create one ANNOTATES edge A → T. Direction
  // reads "A is an annotation of T." Targets resolve via record_hash lookup;
  // unresolved entries get a synthetic dangling target so the agent's claim
  // stays visible. The dual of INFORMED_BY: forward-pointing (annotation
  // points at an earlier record) rather than backward-pointing (informed_by
  // points at records the current record was informed by). Multiple
  // annotations of the same target are normal and produce multiple edges.
  for (const record of claims) {
    if (record.event_type !== 'https://atrib.dev/v1/types/annotation') continue
    const annotates = record.annotates
    if (typeof annotates !== 'string' || !RECORD_REFERENCE_RE.test(annotates)) continue
    const sourceHash = infoByRecord.get(record)!.hash
    const sourceId = `sha256:${sourceHash}`
    const targetHash = annotates.slice('sha256:'.length)
    const targetId = hashToNodeId.get(targetHash)
    if (targetId) {
      edges.push({ type: 'ANNOTATES', source: sourceId, target: targetId, directed: true })
    } else {
      const danglingId = `dangling:${annotates}`
      const classified = classifyRecordReference(targetHash)
      ensureReferenceNode(danglingId, classified.status, { hash: annotates }, classified.target)
      edges.push({
        type: 'ANNOTATES',
        source: sourceId,
        target: danglingId,
        directed: true,
        ...danglingEdgeFields(classified.status, { hash: annotates }, classified.target, classified.reason),
      })
    }
  }

  // Step 9: REVISES (D059, spec §3.2.4)
  // For each revision record R (event_type =
  // https://atrib.dev/v1/types/revision) carrying a non-empty `revises`
  // field referencing record P, create one REVISES edge R → P. Direction
  // reads "R supersedes P." Mirrors the ANNOTATES derivation pattern but
  // with a stronger semantic: an annotation comments on a target while
  // leaving the agent's prior position intact; a revision asserts the
  // target is no longer held. Targets resolve via record_hash lookup;
  // unresolved entries get a synthetic dangling target so the agent's
  // claim stays visible. Multiple revisions of the same target are
  // allowed (chain of mind-changes); the graph surfaces all of them.
  for (const record of claims) {
    if (record.event_type !== 'https://atrib.dev/v1/types/revision') continue
    const revises = record.revises
    if (typeof revises !== 'string' || !RECORD_REFERENCE_RE.test(revises)) continue
    const sourceHash = infoByRecord.get(record)!.hash
    const sourceId = `sha256:${sourceHash}`
    const targetHash = revises.slice('sha256:'.length)
    const targetId = hashToNodeId.get(targetHash)
    if (targetId) {
      edges.push({ type: 'REVISES', source: sourceId, target: targetId, directed: true })
    } else {
      const danglingId = `dangling:${revises}`
      const classified = classifyRecordReference(targetHash)
      ensureReferenceNode(danglingId, classified.status, { hash: revises }, classified.target)
      edges.push({
        type: 'REVISES',
        source: sourceId,
        target: danglingId,
        directed: true,
        ...danglingEdgeFields(classified.status, { hash: revises }, classified.target, classified.reason),
      })
    }
  }

  const crossSessionCount = edges.filter((e) => e.type === 'CROSS_SESSION').length
  const hasTransaction = nodes.some((n) => n.event_type === 'transaction')
  const contextId = nodes.length > 0 ? nodes[0]!.context_id : ''

  return {
    spec_version: 'atrib/1.0',
    context_id: contextId,
    generated_at: Date.now(),
    node_count: nodes.length,
    edge_count: edges.length,
    has_transaction: hasTransaction,
    cross_session_count: crossSessionCount,
    nodes,
    edges,
  }
}

/** Transactions times contributors, summed over the groups that `keyOf` makes. */
function countTransactionPairs(
  nodes: GraphNode[],
  keyOf: (node: GraphNode) => string | undefined,
): number {
  const groups = new Map<string, { transactions: number; contributors: number }>()
  for (const node of nodes) {
    const key = keyOf(node)
    if (!key) continue
    const group = groups.get(key) ?? { transactions: 0, contributors: 0 }
    if (node.event_type === 'transaction') group.transactions += 1
    else if (node.event_type === 'tool_call' || node.event_type === 'gap_node') {
      group.contributors += 1
    }
    groups.set(key, group)
  }
  let total = 0
  for (const { transactions, contributors } of groups.values()) {
    total += transactions * contributors
  }
  return total
}

function groupByContextId(nodes: GraphNode[]): Map<string, GraphNode[]> {
  const map = new Map<string, GraphNode[]>()
  for (const node of nodes) {
    const list = map.get(node.context_id) ?? []
    list.push(node)
    map.set(node.context_id, list)
  }
  return map
}
