// services/directory-node, HTTP server
//
// Implements spec §6.2 directory operations:
//   POST   /v6/publish      , publish a signed identity claim
//   GET    /v6/lookup/:key  , lookup current claim for a creator_key
//   GET    /v6/history/:key , full version chain for a creator_key
//   GET    /v6/anchor       , latest anchored snapshot (epoch + root_hash)
//   GET    /v6/audit-proof  , append-only consistency proof between epochs
//
// Per §6.2.4 per-operation anchoring (D034 + D050 sibling): every successful
// publish triggers a `directory_anchor` record submission to the configured
// atrib log endpoint, so the directory state at each epoch is provable
// against the log's witness-cosigned checkpoints.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { AtribDirectory } from '@atrib/directory'
import type { IdentityClaim } from '@atrib/directory'
import { verifyClaimSignature } from '@atrib/directory'
import * as ed25519 from '@noble/ed25519'
import {
  buildDirectoryAnchor,
  directoryAnchorContextId,
  submitDirectoryAnchor,
  type AnchorRecord,
} from './anchor.js'
import { AnchorHistory } from './anchor-history.js'
import { appendJsonLineDurably } from './durable-jsonl.js'

export interface DirectoryServerConfig {
  /** Operator's Ed25519 32-byte seed for signing directory checkpoints. */
  operatorPrivateKey: Uint8Array
  /** Public origin string for this directory (e.g., `directory.atrib.dev/v6`). */
  origin: string
  /** atrib log endpoint to anchor checkpoints into. When undefined, anchoring is skipped (dev only). */
  logEndpoint?: string
  /**
   * Path to a write-ahead JSONL of validated publishes (one signed
   * IdentityClaim per line). The server fsyncs each claim before changing the
   * in-memory AKD. On startup it replays the file into a fresh AKD. The replay
   * produces identical epochs and roots because publish order is serialized
   * and AKD publication is deterministic. Without this file, a restart loses
   * prior claims.
   *
   * For per-operation anchoring to remain coherent across restarts the file
   * MUST be on a persistent volume (e.g., a Fly mount). Without persistence,
   * anchoring still emits, but lookups for previously-published keys fail
   * after restart.
   */
  persistencePath?: string
  /**
   * Durable prepared/committed directory-anchor journal. Defaults to
   * `${persistencePath}.anchors.jsonl` when claim persistence is enabled.
   */
  anchorPersistencePath?: string
}

export interface DirectoryServerHandle {
  url: string
  directory: AtribDirectory
  close(): Promise<void>
}

const CREATOR_KEY_RE = /^[A-Za-z0-9_-]{43}$/ // base64url Ed25519 pubkey (no padding)

/** True for the one canonical base64url spelling of 32 bytes. */
function isCanonicalKey(value: unknown): value is string {
  if (typeof value !== 'string' || !CREATOR_KEY_RE.test(value)) return false
  return Buffer.from(Buffer.from(value, 'base64url')).toString('base64url') === value
}

/**
 * Spec §6.1.1: `emergency_keys`, when present, lists canonical 32-byte
 * keys other than `creator_key`. Checked at publish only; boot replay
 * accepts what the journal already holds.
 */
function emergencyKeysProblem(claim: IdentityClaim): string | null {
  const keys = (claim as { emergency_keys?: unknown }).emergency_keys
  if (keys === undefined) return null
  if (!Array.isArray(keys)) return 'emergency_keys must be an array'
  for (const key of keys) {
    if (!isCanonicalKey(key))
      return 'each emergency key must be a canonical base64url Ed25519 pubkey'
    if (key === claim.creator_key) return "an emergency key cannot be the claim's own creator_key"
  }
  if (new Set(keys).size !== keys.length) return 'emergency_keys lists a key twice'
  return null
}

type SerialExecutor = <T>(task: () => Promise<T>) => Promise<T>

function jsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

function problemResponse(
  res: ServerResponse,
  status: number,
  type: string,
  title: string,
  detail: string,
): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/problem+json')
  res.end(JSON.stringify({ type: `https://atrib.dev/problems/${type}`, title, status, detail }))
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return JSON.parse(text)
}

async function replayPersistedClaims(
  directory: AtribDirectory,
  path: string,
  published: PublishedClaims,
): Promise<number> {
  if (!existsSync(path)) return 0
  const text = await readFile(path, 'utf-8')
  const lines = text.split('\n')
  const hasTornTail = text.length > 0 && !text.endsWith('\n')
  let count = 0
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (!trimmed) continue
    let claim: IdentityClaim
    try {
      claim = JSON.parse(trimmed) as IdentityClaim
    } catch {
      if (hasTornTail && index === lines.length - 1) {
        // appendJsonLineDurably fsyncs complete lines before mutation. A crash
        // may leave one unacknowledged partial tail, which was never applied.
        break
      }
      throw new Error(`directory claim journal line ${index + 1} is not valid JSON`)
    }
    if (!(await verifyClaimSignature(claim))) {
      throw new Error(`directory claim journal line ${index + 1} has an invalid signature`)
    }
    const { epoch } = await directory.publishSigned(claim)
    published.record(claim, epoch)
    count += 1
  }
  return count
}

/**
 * Every claim the directory has applied, in publish order, with the epoch
 * each one produced. Replaying a prefix of this list rebuilds the
 * directory as it was at an earlier epoch: AKD publication is
 * deterministic, which the claim journal replay already relies on.
 */
class PublishedClaims {
  private readonly claims: IdentityClaim[] = []
  private readonly epochs: number[] = []

  record(claim: IdentityClaim, epoch: number): void {
    this.claims.push(claim)
    this.epochs.push(epoch)
  }

  /** Number of claims that must be replayed to reach `epoch`, or null if no prefix ends there. */
  prefixLengthFor(epoch: number): number | null {
    const index = this.epochs.indexOf(epoch)
    return index === -1 ? null : index + 1
  }

  at(index: number): IdentityClaim {
    return this.claims[index]!
  }
}

interface LookupAnswer {
  status: 200 | 404
  body: Record<string, unknown>
}

type HistoricalAnswer = LookupAnswer | { error: string } | { busy: true }

interface ReplayCursor {
  directory: AtribDirectory
  replayed: number
  lastUsed: number
}

/**
 * Answers lookups at an earlier epoch (spec §6.2.2 `?at=`, §6.3 step 6)
 * from a directory rebuilt by replay. akd proves only the latest epoch, so
 * the rebuilt directory's latest epoch is the requested one.
 *
 * A few rebuilt directories (cursors) are kept; a request uses the one
 * furthest along that has not passed its epoch, and moves it forward. A
 * request no cursor can serve rebuilds the least recently used one from
 * the start. Answers are cached, because an epoch's state never changes.
 * Requests run one at a time, the replay yields to other I/O between
 * claims, and past MAX_PENDING waiting requests new ones are refused, so
 * replay cannot stall the rest of the service.
 */
class HistoricalLookups {
  private readonly cursors: ReplayCursor[] = []
  private readonly answers = new Map<string, LookupAnswer>()
  private tail: Promise<void> = Promise.resolve()
  private pending = 0
  private clock = 0
  private static readonly MAX_ANSWERS = 1024
  private static readonly MAX_CURSORS = 3
  private static readonly MAX_PENDING = 32

  constructor(
    private readonly published: PublishedClaims,
    private readonly anchoredRoot: (epoch: number) => string | undefined,
  ) {}

  lookup(key: string, epoch: number): Promise<HistoricalAnswer> {
    const cached = this.answers.get(`${epoch}:${key}`)
    if (cached) return Promise.resolve(cached)
    if (this.pending >= HistoricalLookups.MAX_PENDING) return Promise.resolve({ busy: true })
    this.pending += 1
    const run = this.tail.then(() => this.lookupNow(key, epoch))
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run.finally(() => {
      this.pending -= 1
    })
  }

  private async cursorFor(length: number): Promise<ReplayCursor> {
    let best: ReplayCursor | undefined
    for (const cursor of this.cursors) {
      if (cursor.replayed <= length && (!best || cursor.replayed > best.replayed)) best = cursor
    }
    if (best) return best
    const fresh: ReplayCursor = {
      directory: await AtribDirectory.create(),
      replayed: 0,
      lastUsed: 0,
    }
    if (this.cursors.length >= HistoricalLookups.MAX_CURSORS) {
      let oldest = 0
      for (let i = 1; i < this.cursors.length; i++) {
        if (this.cursors[i]!.lastUsed < this.cursors[oldest]!.lastUsed) oldest = i
      }
      this.cursors.splice(oldest, 1)
    }
    this.cursors.push(fresh)
    return fresh
  }

  private async lookupNow(key: string, epoch: number): Promise<LookupAnswer | { error: string }> {
    const cacheKey = `${epoch}:${key}`
    const cached = this.answers.get(cacheKey)
    if (cached) return cached

    const length = this.published.prefixLengthFor(epoch)
    if (length === null) return { error: `no publish produced epoch ${epoch}` }
    const cursor = await this.cursorFor(length)
    cursor.lastUsed = ++this.clock
    while (cursor.replayed < length) {
      await cursor.directory.publishSigned(this.published.at(cursor.replayed))
      cursor.replayed += 1
      // WASM promises resolve at once; let health checks and publishes through.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    const snapshot = await cursor.directory.currentSnapshot()
    if (snapshot.epoch !== epoch) {
      return { error: `replay reached epoch ${snapshot.epoch}, expected ${epoch}` }
    }
    const anchored = this.anchoredRoot(epoch)
    if (anchored !== undefined && anchored !== snapshot.root_hash) {
      return { error: `replayed root for epoch ${epoch} does not match its anchor` }
    }
    const answer = lookupAnswer(key, await cursor.directory.lookup(key), snapshot)

    if (this.answers.size >= HistoricalLookups.MAX_ANSWERS) {
      const oldest = this.answers.keys().next().value
      if (oldest !== undefined) this.answers.delete(oldest)
    }
    this.answers.set(cacheKey, answer)
    return answer
  }
}

function lookupAnswer(
  key: string,
  result: Awaited<ReturnType<AtribDirectory['lookup']>>,
  snapshot: { epoch: number; root_hash: string },
): LookupAnswer {
  const proof = Buffer.from(result.proof).toString('base64url')
  if (!result.claim) {
    return {
      status: 404,
      body: {
        found: false,
        label: key,
        absence_proof: proof,
        epoch: snapshot.epoch,
        directory_root: snapshot.root_hash,
      },
    }
  }
  return {
    status: 200,
    body: {
      found: true,
      claim: result.claim,
      version: result.version,
      proof,
      epoch: snapshot.epoch,
      directory_root: snapshot.root_hash,
    },
  }
}

async function appendClaimDurably(path: string, claim: IdentityClaim): Promise<void> {
  await appendJsonLineDurably(path, claim)
}

async function discoverLatestAnchorRecordHash(
  logEndpoint: string,
  directoryOrigin: string,
  operatorCreatorKey: string,
): Promise<string | null> {
  const contextId = directoryAnchorContextId(directoryOrigin)
  const response = await fetch(`${logEndpoint.replace(/\/$/, '')}/by-context/${contextId}`)
  if (response.status === 404) return null
  if (!response.ok) {
    throw new Error(`directory anchor bootstrap lookup returned ${response.status}`)
  }
  const body = (await response.json()) as {
    entries?: Array<{
      record_hash?: unknown
      creator_key?: unknown
      event_type?: unknown
    }>
  }
  const latest = body.entries?.find(
    (entry) =>
      entry.creator_key === operatorCreatorKey &&
      entry.event_type === 'directory_anchor' &&
      typeof entry.record_hash === 'string' &&
      /^sha256:[0-9a-f]{64}$/.test(entry.record_hash),
  )
  return typeof latest?.record_hash === 'string' ? latest.record_hash : null
}

async function initializePersistedAnchorState(
  directory: AtribDirectory,
  config: DirectoryServerConfig,
  anchorHistory: AnchorHistory,
  operatorCreatorKey: string,
): Promise<void> {
  if (!config.logEndpoint) return
  const snapshot = await directory.currentSnapshot()
  const known = anchorHistory.latestKnownRecord()

  if (known) {
    if (
      known.metadata.directory_epoch === snapshot.epoch &&
      known.metadata.directory_root === snapshot.root_hash
    ) {
      return
    }
    if (!anchorHistory.pending() && snapshot.epoch === known.metadata.directory_epoch + 1) {
      const recovered = await buildDirectoryAnchor({
        directoryOrigin: config.origin,
        operatorPrivateKey: config.operatorPrivateKey,
        epoch: snapshot.epoch,
        rootHash: snapshot.root_hash,
        previousAnchorRecordHash: anchorHistory.latestCommittedHash(),
      })
      await anchorHistory.prepare(recovered.record, recovered.record_hash)
      const submission = await submitDirectoryAnchor(config.logEndpoint, recovered.record)
      if (submission.submitted) await anchorHistory.commit(recovered.record_hash)
      return
    }
    throw new Error(
      `persisted directory state at epoch ${snapshot.epoch} does not match ` +
        `anchor journal epoch ${known.metadata.directory_epoch}`,
    )
  }

  if (snapshot.epoch === 0) {
    if (anchorHistory.hasBootstrap()) {
      throw new Error('anchor journal has a bootstrap but the persisted directory is empty')
    }
    return
  }

  if (!anchorHistory.hasBootstrap()) {
    const existingRecordHash = await discoverLatestAnchorRecordHash(
      config.logEndpoint,
      config.origin,
      operatorCreatorKey,
    )
    if (existingRecordHash) {
      await anchorHistory.setBootstrapRecordHash(existingRecordHash)
    }
  }

  const recovered = await buildDirectoryAnchor({
    directoryOrigin: config.origin,
    operatorPrivateKey: config.operatorPrivateKey,
    epoch: snapshot.epoch,
    rootHash: snapshot.root_hash,
    previousAnchorRecordHash: anchorHistory.latestCommittedHash(),
  })
  await anchorHistory.prepare(recovered.record, recovered.record_hash)
  const submission = await submitDirectoryAnchor(config.logEndpoint, recovered.record)
  if (submission.submitted) await anchorHistory.commit(recovered.record_hash)
}

export async function bindDirectoryServer(
  port: number,
  host: string,
  config: DirectoryServerConfig,
): Promise<DirectoryServerHandle> {
  const directory = await AtribDirectory.create(config.operatorPrivateKey)
  const anchorPersistencePath =
    config.anchorPersistencePath ??
    (config.persistencePath ? `${config.persistencePath}.anchors.jsonl` : undefined)
  const operatorCreatorKey = Buffer.from(
    await ed25519.getPublicKeyAsync(config.operatorPrivateKey),
  ).toString('base64url')
  const anchorHistory = await AnchorHistory.create(
    config.origin,
    operatorCreatorKey,
    anchorPersistencePath,
  )
  let publishTail: Promise<void> = Promise.resolve()
  const serializePublish: SerialExecutor = <T>(task: () => Promise<T>): Promise<T> => {
    const result = publishTail.then(task, task)
    publishTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  const published = new PublishedClaims()
  const historical = new HistoricalLookups(published, (epoch) => anchorHistory.rootForEpoch(epoch))

  if (config.persistencePath) {
    await mkdir(dirname(config.persistencePath), { recursive: true })
    const replayed = await replayPersistedClaims(directory, config.persistencePath, published)
    if (replayed > 0) {
      // eslint-disable-next-line no-console
      console.log(
        `directory-node: replayed ${replayed} persisted claim${replayed === 1 ? '' : 's'} from ${config.persistencePath}`,
      )
    }
  }
  await initializePersistedAnchorState(directory, config, anchorHistory, operatorCreatorKey)

  const server = createServer((req, res) => {
    // CORS for browser-based dashboards (D054). Read endpoints serve public data per spec §6;
    // browser cross-origin reads are explicitly permitted. Write endpoints (POST /v6/publish)
    // also accept cross-origin since the operator-key signature on the claim is the only auth.
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
    res.setHeader('access-control-allow-headers', 'content-type')
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    void handle(req, res, url, {
      directory,
      config,
      anchorHistory,
      serializePublish,
      published,
      historical,
    }).catch((e) => {
      problemResponse(res, 500, 'internal-error', 'Internal Server Error', String(e))
    })
  })

  await new Promise<void>((resolve) => server.listen(port, host, () => resolve()))
  const addr = server.address()
  const boundPort = typeof addr === 'object' && addr ? addr.port : port

  return {
    url: `http://${host}:${boundPort}`,
    directory,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

async function reconcilePendingAnchor(
  logEndpoint: string,
  anchorHistory: AnchorHistory,
  rebuild: (record: AnchorRecord) => Promise<{ record: AnchorRecord; record_hash: string }>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let pending = anchorHistory.pending()
  if (!pending) return { ok: true }

  const lookupUrl = `${logEndpoint.replace(/\/$/, '')}/lookup/${pending.recordHash.slice('sha256:'.length)}`
  let lookup: Response
  try {
    lookup = await fetch(lookupUrl)
  } catch (e) {
    return {
      ok: false,
      error:
        `cannot determine whether pending anchor ${pending.recordHash} reached the log: ` +
        `${e instanceof Error ? e.message : String(e)}`,
    }
  }

  if (lookup.ok) {
    const found = (await lookup.json().catch(() => null)) as { record_hash?: unknown } | null
    if (found?.record_hash !== pending.recordHash) {
      return {
        ok: false,
        error: `log lookup returned the wrong commitment for pending anchor ${pending.recordHash}`,
      }
    }
    try {
      await anchorHistory.commit(pending.recordHash)
      return { ok: true }
    } catch (e) {
      return {
        ok: false,
        error:
          `pending anchor ${pending.recordHash} is in the log but its local commit failed: ` +
          `${e instanceof Error ? e.message : String(e)}`,
      }
    }
  }

  if (lookup.status !== 404) {
    return {
      ok: false,
      error:
        `cannot reconcile pending anchor ${pending.recordHash}: ` +
        `log lookup returned ${lookup.status}`,
    }
  }

  let submission = await submitDirectoryAnchor(logEndpoint, pending.record)
  if (!submission.submitted && submission.rejected) {
    // The log refused these exact bytes for good. Release them and anchor the
    // same directory state again with a fresh record against the same head,
    // so one refused record cannot block every later anchor.
    const refused = pending.recordHash
    try {
      await anchorHistory.abandon(refused, submission.error ?? 'log refused the record')
      const replacement = await rebuild(pending.record)
      await anchorHistory.prepare(replacement.record, replacement.record_hash)
    } catch (e) {
      return {
        ok: false,
        error:
          `pending anchor ${refused} was refused and could not be replaced: ` +
          `${e instanceof Error ? e.message : String(e)}`,
      }
    }
    pending = anchorHistory.pending()!
    submission = await submitDirectoryAnchor(logEndpoint, pending.record)
  }
  if (!submission.submitted) {
    return {
      ok: false,
      error:
        `pending anchor ${pending.recordHash} remains unsubmitted: ` +
        `${submission.error ?? 'unknown log error'}`,
    }
  }

  try {
    await anchorHistory.commit(pending.recordHash)
    return { ok: true }
  } catch (e) {
    return {
      ok: false,
      error:
        `pending anchor ${pending.recordHash} reached the log but its local commit failed: ` +
        `${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

interface HandlerState {
  directory: AtribDirectory
  config: DirectoryServerConfig
  anchorHistory: AnchorHistory
  serializePublish: SerialExecutor
  published: PublishedClaims
  historical: HistoricalLookups
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  state: HandlerState,
): Promise<void> {
  const { directory, config, anchorHistory, serializePublish, published, historical } = state
  // Service-info index. Both the bare hostname (/) and the version-scoped
  // base (/v6) return the same discovery JSON. Without this handler, GET
  // https://directory.atrib.dev/ and /v6 both 404, which is confusing
  // because READMEs and the CLI default both write the URL as if browsable.
  // Mirrors the pattern in log-node and graph-node so all three services
  // share a uniform discovery surface. Endpoint URLs are derived from
  // CURRENT_VERSION; a future major version bump (e.g. v7) is a single
  // constant change plus an append to SUPPORTED_VERSIONS.
  if (
    req.method === 'GET' &&
    (url.pathname === '/' ||
      url.pathname === '' ||
      url.pathname === '/v6' ||
      url.pathname === '/v6/')
  ) {
    const CURRENT_VERSION = 'v6'
    const SUPPORTED_VERSIONS = ['v6']
    const v = CURRENT_VERSION
    jsonResponse(res, 200, {
      service: 'atrib-directory-node',
      versions: SUPPORTED_VERSIONS,
      current_version: CURRENT_VERSION,
      origin: config.origin,
      spec: 'https://github.com/creatornader/atrib/blob/main/atrib-spec.md#6-key-directory',
      endpoints: {
        publish: `POST /${v}/publish`,
        lookup: `GET /${v}/lookup/<creator_key>?at=<epoch>`,
        history: `GET /${v}/history/<creator_key>`,
        anchor: `GET /${v}/anchor`,
        anchors: `GET /${v}/anchors?since=<ms>&limit=<n>`,
        anchor_by_hash: `GET /${v}/anchors/<record_hash>`,
        audit_proof: `GET /${v}/audit-proof?from=N&to=M`,
      },
      explorer: 'https://explore.atrib.dev/',
      note: 'This base URL has no browsable UI. Use the endpoints listed above. The public explorer at https://explore.atrib.dev/ composes log + graph + directory reads into a unified surface.',
    })
    return
  }

  // POST /v6/publish
  if (req.method === 'POST' && url.pathname === '/v6/publish') {
    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch {
      problemResponse(res, 400, 'malformed-json', 'Bad Request', 'request body is not valid JSON')
      return
    }
    const claim = body as IdentityClaim
    if (!claim || typeof claim !== 'object' || !claim.creator_key || !claim.signature) {
      problemResponse(res, 400, 'invalid-claim', 'Bad Request', 'claim missing required fields')
      return
    }
    if (!CREATOR_KEY_RE.test(claim.creator_key)) {
      problemResponse(
        res,
        400,
        'invalid-creator-key',
        'Bad Request',
        'creator_key must be base64url Ed25519 pubkey',
      )
      return
    }
    const emergencyKeysError = emergencyKeysProblem(claim)
    if (emergencyKeysError) {
      problemResponse(res, 400, 'invalid-emergency-keys', 'Bad Request', emergencyKeysError)
      return
    }
    if (!(await verifyClaimSignature(claim))) {
      problemResponse(
        res,
        400,
        'invalid-claim-signature',
        'Bad Request',
        'claim signature does not verify',
      )
      return
    }

    const result = await serializePublish(async () => {
      if (config.logEndpoint) {
        const reconciliation = await reconcilePendingAnchor(
          config.logEndpoint,
          anchorHistory,
          (refused) =>
            buildDirectoryAnchor({
              directoryOrigin: config.origin,
              operatorPrivateKey: config.operatorPrivateKey,
              epoch: refused.metadata.directory_epoch,
              rootHash: refused.metadata.directory_root,
              previousAnchorRecordHash: anchorHistory.latestCommittedHash(),
            }),
        )
        if (!reconciliation.ok) return { blocked: reconciliation.error }
      }

      // Write ahead and fsync before mutating the in-memory AKD. A process
      // crash after this point replays the same claim on the next start.
      if (config.persistencePath) {
        await appendClaimDurably(config.persistencePath, claim)
      }

      const { epoch } = await directory.publishSigned(claim)
      published.record(claim, epoch)
      const snapshot = await directory.currentSnapshot()

      let anchor: {
        record_hash?: string
        submitted: boolean
        pending?: boolean
        error?: string
      } = { submitted: false }

      if (config.logEndpoint) {
        const built = await buildDirectoryAnchor({
          directoryOrigin: config.origin,
          operatorPrivateKey: config.operatorPrivateKey,
          epoch: snapshot.epoch,
          rootHash: snapshot.root_hash,
          previousAnchorRecordHash: anchorHistory.latestCommittedHash(),
        })
        await anchorHistory.prepare(built.record, built.record_hash)
        const submission = await submitDirectoryAnchor(config.logEndpoint, built.record)
        if (submission.submitted) {
          try {
            await anchorHistory.commit(built.record_hash)
          } catch (e) {
            anchor = {
              record_hash: built.record_hash,
              submitted: true,
              pending: true,
              error: `anchor commit journal failed: ${e instanceof Error ? e.message : String(e)}`,
            }
          }
        }
        if (!anchor.record_hash) {
          anchor = {
            record_hash: built.record_hash,
            submitted: submission.submitted,
            ...(!submission.submitted ? { pending: true } : {}),
            ...(submission.error ? { error: submission.error } : {}),
          }
        }
      }

      return {
        epoch,
        root_hash: snapshot.root_hash,
        anchor,
      }
    })

    if ('blocked' in result && typeof result.blocked === 'string') {
      problemResponse(
        res,
        503,
        'anchor-reconciliation-pending',
        'Service Unavailable',
        result.blocked,
      )
      return
    }

    jsonResponse(res, 200, result)
    return
  }

  // GET /v6/lookup/:creator_key
  if (req.method === 'GET' && url.pathname.startsWith('/v6/lookup/')) {
    const key = url.pathname.slice('/v6/lookup/'.length)
    if (!CREATOR_KEY_RE.test(key)) {
      problemResponse(
        res,
        400,
        'invalid-creator-key',
        'Bad Request',
        'creator_key must be base64url Ed25519 pubkey',
      )
      return
    }
    const atStr = url.searchParams.get('at')
    const at = atStr === null ? undefined : Number(atStr)
    if (at !== undefined && (!Number.isSafeInteger(at) || at < 1)) {
      problemResponse(
        res,
        400,
        'invalid-epoch',
        'Bad Request',
        'at must be a positive integer epoch',
      )
      return
    }
    const before = await directory.currentSnapshot()
    if (at !== undefined && at > before.epoch) {
      problemResponse(
        res,
        400,
        'epoch-not-reached',
        'Bad Request',
        `at=${at} is after the directory's latest epoch ${before.epoch}`,
      )
      return
    }
    let answer: HistoricalAnswer | undefined
    if (at === undefined || at === before.epoch) {
      // A publish between the snapshot and the lookup moves the directory
      // on. Without `at`, any one consistent latest state will do, so try
      // again; with `at`, answer for that epoch from replay.
      let snapshot = before
      for (let attempt = 0; attempt < 3 && answer === undefined; attempt++) {
        const result = await directory.lookup(key)
        const after = await directory.currentSnapshot()
        if (after.epoch === snapshot.epoch && result.epoch === snapshot.epoch) {
          answer = lookupAnswer(key, result, snapshot)
        } else if (at !== undefined) {
          break
        } else {
          snapshot = after
        }
      }
    }
    // Without `at`, three publishes racing three lookups is load, not an
    // error: ask the client to come back.
    if (answer === undefined && at === undefined) {
      res.setHeader('retry-after', '1')
      problemResponse(
        res,
        503,
        'lookup-busy',
        'Service Unavailable',
        'publishes kept moving the directory during the lookup; retry shortly',
      )
      return
    }
    answer ??= await historical.lookup(key, at ?? before.epoch)
    if ('busy' in answer) {
      res.setHeader('retry-after', '5')
      problemResponse(
        res,
        503,
        'historical-lookup-busy',
        'Service Unavailable',
        'too many earlier-epoch lookups are waiting; retry shortly',
      )
      return
    }
    if ('error' in answer) {
      problemResponse(res, 500, 'historical-lookup-failed', 'Internal Server Error', answer.error)
      return
    }
    if (at !== undefined) res.setHeader('cache-control', 'public, max-age=3600')
    jsonResponse(res, answer.status, answer.body)
    return
  }

  // GET /v6/history/:creator_key
  if (req.method === 'GET' && url.pathname.startsWith('/v6/history/')) {
    const key = url.pathname.slice('/v6/history/'.length)
    if (!CREATOR_KEY_RE.test(key)) {
      problemResponse(
        res,
        400,
        'invalid-creator-key',
        'Bad Request',
        'creator_key must be base64url Ed25519 pubkey',
      )
      return
    }
    const history = await directory.history(key)
    const snapshot = await directory.currentSnapshot()
    jsonResponse(res, 200, {
      versions: history.versions,
      proof: Buffer.from(history.proof).toString('base64url'),
      epoch: snapshot.epoch,
      directory_root: snapshot.root_hash,
    })
    return
  }

  // GET /v6/anchor
  if (req.method === 'GET' && url.pathname === '/v6/anchor') {
    const snapshot = await directory.currentSnapshot()
    jsonResponse(res, 200, {
      epoch: snapshot.epoch,
      root_hash: snapshot.root_hash,
      directory_origin: config.origin,
    })
    return
  }

  // GET /v6/anchors/<record_hash>: point lookup of an anchor body by hash.
  // The record_hash format mirrors the `sha256:<64hex>` shape stored in the
  // log + carried in canonical record fields. Used by spec §6.3 step 1
  // verifiers after they discover an anchor commitment on the log via
  // `GET /v1/by-context/...` on log-node, the verifier reads the body
  // here to recover directory_root + directory_epoch + signature.
  //
  // Transitional path. When the §2.12 record-body archive layer ships
  // (D070 placeholder), plain body retrieval moves to the standard
  // archive endpoint; this endpoint stays as a directory-specific
  // surface but is no longer the only way to reach the body.
  const anchorByHashMatch = url.pathname.match(/^\/v6\/anchors\/(sha256:[0-9a-f]{64})$/)
  if (req.method === 'GET' && anchorByHashMatch) {
    const recordHash = anchorByHashMatch[1]!
    const record = anchorHistory.getByHash(recordHash)
    if (!record) {
      problemResponse(
        res,
        404,
        'anchor-not-found',
        'Not Found',
        `no anchor with record_hash ${recordHash}`,
      )
      return
    }
    res.setHeader('cache-control', 'public, max-age=60')
    jsonResponse(res, 200, { record_hash: recordHash, record })
    return
  }

  // GET /v6/anchors?since=<ms>&limit=<n>: recent anchors in newest-first
  // order. Used by §6.3 step 1 verifiers walking back to find the anchor
  // closest to (but not after) a record's timestamp T, and by §6.3 step 5
  // verifiers walking back from the latest anchor to its predecessor for
  // the audit-proof input pair.
  if (req.method === 'GET' && url.pathname === '/v6/anchors') {
    const sinceStr = url.searchParams.get('since')
    const limitStr = url.searchParams.get('limit')
    const since = sinceStr ? Number(sinceStr) : undefined
    const limit = limitStr ? Number(limitStr) : 100
    if (sinceStr !== null && (!Number.isFinite(since) || (since as number) < 0)) {
      problemResponse(
        res,
        400,
        'invalid-since',
        'Bad Request',
        'since must be a non-negative integer (unix ms)',
      )
      return
    }
    if (!Number.isFinite(limit) || limit <= 0) {
      problemResponse(res, 400, 'invalid-limit', 'Bad Request', 'limit must be a positive integer')
      return
    }
    const records = anchorHistory.recent(since, limit)
    res.setHeader('cache-control', 'public, max-age=10')
    jsonResponse(res, 200, {
      total_anchors: anchorHistory.size(),
      since: since ?? null,
      limit,
      count: records.length,
      anchors: records,
    })
    return
  }

  // GET /v6/audit-proof?from=N&to=M
  if (req.method === 'GET' && url.pathname === '/v6/audit-proof') {
    const fromStr = url.searchParams.get('from')
    const toStr = url.searchParams.get('to')
    const from = fromStr ? Number(fromStr) : NaN
    const to = toStr ? Number(toStr) : NaN
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) {
      problemResponse(
        res,
        400,
        'invalid-epoch-range',
        'Bad Request',
        'from + to must be non-negative integers with to >= from',
      )
      return
    }
    const proof = await directory.auditProof(from, to)
    jsonResponse(res, 200, {
      from_epoch: from,
      to_epoch: to,
      proof: Buffer.from(proof).toString('base64url'),
    })
    return
  }

  problemResponse(res, 404, 'not-found', 'Not Found', `no route for ${req.method} ${url.pathname}`)
}
