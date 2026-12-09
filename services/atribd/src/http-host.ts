// SPDX-License-Identifier: Apache-2.0

/**
 * Stateless Streamable HTTP host for atribd.
 *
 * Every request is self-describing and any request can land on any
 * instance. There is no session table, no idle sweeper, and no
 * initialize-first gate; the session machinery the 2026-07-28 MCP spec
 * removes is deleted rather than emulated. What replaces it:
 *
 * - Routing-header validation (SEP-2243): when `Mcp-Method` / `Mcp-Name`
 *   headers are present they must match the parsed JSON-RPC body; a
 *   mismatch is HTTP 400 with a JSON-RPC error and no state consulted.
 *   Absent headers are accepted during the legacy compatibility window.
 * - Per-request `_meta` (SEP-414): inbound carriers resolve per request
 *   through the §1.5.4/§1.5.3 ladder inside the tools/call handler.
 * - Cache metadata (SEP-2549): tools/list responses carry `ttlMs` and
 *   `cacheScope` so clients can cache the tool catalogue.
 * - Legacy compatibility window: a pre-2026-07-28 client that POSTs
 *   `initialize` gets a valid stateless response (capabilities returned,
 *   no session id issued); requests carrying `Mcp-Session-Id` are served
 *   with the header ignored, never 404.
 *
 * Per §5.8 the daemon never blocks a primary tool call on network state;
 * a write-primitive call that cannot resolve a context returns a typed
 * tool error to its own caller (the primitive call IS the primary call
 * on this surface).
 */

import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
  type CallToolRequest,
} from '@modelcontextprotocol/sdk/types.js'
import {
  Server as ModernServer,
  bearerAuthChallengeResponse,
  verifyBearerToken,
  type AuthInfo,
  type BearerAuthOptions,
} from '@modelcontextprotocol/server'
import {
  ATTRIBUTION_EXTENSION_ID,
  ATTRIBUTION_EXTENSION_VERSION,
  applyAttributionReceipt,
  type AtribRecord,
} from '@atrib/mcp'
import {
  createAtribdBackend,
  errorMessage,
  logDaemonEvent,
  readPackageVersion,
  runtimeContractsDegraded,
  runtimeContractsPending,
  toolCallDiagnosticsDegraded,
  WRITE_TOOL_NAMES,
  DEFAULT_TOOL_TIMEOUT_MS,
  type AtribdBackend,
} from './backend.js'
import { applyHttpContextPolicy } from './context-policy.js'
import {
  createModernSdkStatelessAdapter,
  type AtribdTransportAdapter,
} from './transport-adapter.js'
import {
  createMcpCompatibilityObserver,
  DEFAULT_LEGACY_ZERO_WINDOW_MS,
  type McpCompatibilityObserver,
} from './compatibility-observability.js'

export const DEFAULT_HTTP_HOST = '127.0.0.1'
export const DEFAULT_HTTP_PORT = 8796
export const DEFAULT_HTTP_PATH = '/mcp'
const INTERNAL_RECORD_META_KEY = 'dev.atrib/internal-record'

function signedRecordFromToolResult(result: unknown): AtribRecord | undefined {
  if (!result || typeof result !== 'object') return undefined
  const value = result as { _meta?: Record<string, unknown>; content?: unknown }
  const fromMeta = value._meta?.[INTERNAL_RECORD_META_KEY]
  if (fromMeta && typeof fromMeta === 'object') return fromMeta as AtribRecord
  if (!Array.isArray(value.content)) return undefined
  for (const item of value.content) {
    if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'text') continue
    const text = (item as { text?: unknown }).text
    if (typeof text !== 'string') continue
    try {
      const parsed = JSON.parse(text) as { record?: unknown }
      if (parsed.record && typeof parsed.record === 'object') return parsed.record as AtribRecord
    } catch {
      // Non-JSON tool text is not an attribution record.
    }
  }
  return undefined
}
// Alias-window rule W2 (attest/recall rename): while legacy tool names are
// still being retired, every default deployment advertises a short tools/list
// ttlMs so a rename propagates on cache expiry within minutes, and a name may
// leave the default list only after the longest ttlMs the deployment ever
// advertised has elapsed. Operators tune via --tools-list-ttl-ms /
// ATRIBD_TOOLS_LIST_TTL_MS; the pre-window default was 24 hours and can
// return once retirement completes.
export const DEFAULT_TOOLS_LIST_TTL_MS = 5 * 60 * 1000
const MAX_JSON_BODY_BYTES = 1024 * 1024

export interface AtribdRequestCounters {
  served: number
  modern_requests: number
  legacy_requests: number
  rejected_header_mismatch: number
  rejected_missing_context: number
  rejected_auth: number
  rate_limited: number
  legacy_initialize: number
  legacy_session_header_ignored: number
  method_not_allowed: number
}

export interface AtribdRequestPrincipal {
  client_id: string
  scopes: string[]
  expires_at?: number
  resource?: string
  attributes?: Record<string, unknown>
}

export interface AtribdRateLimitContext {
  method: string
  tool?: string
  action_class: 'write' | 'read' | 'control' | 'unknown'
  protocol_era: 'modern' | 'legacy'
  principal?: AtribdRequestPrincipal
}

export type AtribdRateLimitDecision =
  { allowed: true } | { allowed: false; retry_after_ms?: number; reason?: string }

export type AtribdRateLimit = (
  context: AtribdRateLimitContext,
) => AtribdRateLimitDecision | Promise<AtribdRateLimitDecision>

export interface AtribdHttpHost {
  endpoint: string
  healthEndpoint: string
  readyEndpoint: string
  server: HttpServer
  requestCounters(): AtribdRequestCounters
  close(): Promise<void>
}

export interface AtribdHttpHostOptions {
  host?: string
  port?: number
  path?: string
  jsonReady?: boolean
  toolTimeoutMs?: number
  /** SEP-2549 freshness hint advertised on tools/list responses. */
  toolsListTtlMs?: number
  /**
   * Opt a single-tenant daemon back into ambient context discovery
   * (D078/D083 env/profile-file ladder) on HTTP, where explicit-required
   * is the default. Working flag name; final name is a P046 open question.
   */
  ambientContext?: boolean
  /**
   * Optional MCP-native bearer verification. The verifier runs on every MCP
   * POST and must reject revoked or otherwise invalid tokens. Health remains
   * unauthenticated so supervisors can diagnose a failed auth dependency.
   */
  bearerAuth?: BearerAuthOptions
  /**
   * Optional per-request limiter. It receives verified identity facts without
   * the bearer token and is called independently of HTTP connection reuse.
   */
  rateLimit?: AtribdRateLimit
  compatibilityObserver?: McpCompatibilityObserver
  compatibilityStateFile?: string | false
  expectedModernClient?: boolean
  legacyZeroWindowMs?: number
  backendFactory?: () => Promise<AtribdBackend>
  adapterFactory?: (
    modernServerFactory: () => ModernServer,
    legacyServerFactory: () => Server,
  ) => AtribdTransportAdapter
}

type BackendStatus =
  | { state: 'starting'; startedAt: number }
  | { state: 'ready'; startedAt: number; readyAt: number; backend: AtribdBackend }
  | { state: 'error'; startedAt: number; errorAt: number; error: unknown }
  | { state: 'closed'; startedAt: number; closedAt: number }

function createBackendProvider(factory: () => Promise<AtribdBackend>): {
  get(): Promise<AtribdBackend>
  status(): BackendStatus
  close(): Promise<void>
} {
  const startedAt = Date.now()
  let status: BackendStatus = { state: 'starting', startedAt }
  const ready = factory().then(
    (backend) => {
      // A backend that finishes mounting after close() must not report ready.
      if (status.state !== 'closed') {
        status = { state: 'ready', startedAt, readyAt: Date.now(), backend }
      }
      return backend
    },
    (error: unknown) => {
      if (status.state !== 'closed') {
        status = { state: 'error', startedAt, errorAt: Date.now(), error }
      }
      throw error
    },
  )
  void ready.catch(() => {})
  let closing: Promise<void> | undefined

  return {
    get: () =>
      status.state === 'closed'
        ? Promise.reject(new Error('atribd: the daemon is shutting down'))
        : ready,
    status: () => status,
    // Closed is terminal: later calls share the first close, and requests that
    // arrive while in-flight work drains are refused instead of reaching a
    // backend whose primitives are being torn down.
    close: () => {
      if (!closing) {
        status = { state: 'closed', startedAt, closedAt: Date.now() }
        closing = ready.then(
          (backend) => backend.close(),
          () => undefined,
        )
      }
      return closing
    },
  }
}

export function normalizeMcpPath(raw: string): string {
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  let end = withSlash.length
  while (end > 1 && withSlash.charCodeAt(end - 1) === 47) end -= 1
  const trimmed = withSlash.slice(0, end)
  return trimmed.length > 0 ? trimmed : DEFAULT_HTTP_PATH
}

export function healthPathFor(mcpPath: string): string {
  return mcpPath === '/' ? '/health' : `${mcpPath}/health`
}

export function readyPathFor(mcpPath: string): string {
  return mcpPath === '/' ? '/ready' : `${mcpPath}/ready`
}

function eventLoopLagMs(histogram: ReturnType<typeof monitorEventLoopDelay>): {
  mean: number
  p95: number
  max: number
} {
  // Node reports this histogram in nanoseconds. A new process has not yet
  // collected a sample, which is represented as NaN rather than an error.
  const milliseconds = (value: number): number => (Number.isFinite(value) ? value / 1_000_000 : 0)
  return {
    mean: milliseconds(histogram.mean),
    p95: milliseconds(histogram.percentile(95)),
    max: milliseconds(histogram.max),
  }
}

function requestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? '/', 'http://localhost').pathname
  } catch {
    return '/'
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body))
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', bytes.length)
  res.end(bytes)
}

async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status
  for (const [name, value] of response.headers) {
    res.setHeader(name, value)
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  res.setHeader('content-length', bytes.byteLength)
  res.end(bytes)
}

function rateLimitContext(
  body: unknown,
  authInfo: AuthInfo | undefined,
  protocolVersion: string | undefined,
): AtribdRateLimitContext {
  const record =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {}
  const method = typeof record.method === 'string' ? record.method : 'unknown'
  const params =
    record.params && typeof record.params === 'object' && !Array.isArray(record.params)
      ? (record.params as Record<string, unknown>)
      : undefined
  const tool = method === 'tools/call' && typeof params?.name === 'string' ? params.name : undefined
  const actionClass: AtribdRateLimitContext['action_class'] =
    method !== 'tools/call'
      ? 'control'
      : tool === undefined
        ? 'unknown'
        : WRITE_TOOL_NAMES.has(tool)
          ? 'write'
          : 'read'
  const principal: AtribdRequestPrincipal | undefined = authInfo
    ? {
        client_id: authInfo.clientId,
        scopes: [...authInfo.scopes],
        ...(authInfo.expiresAt !== undefined ? { expires_at: authInfo.expiresAt } : {}),
        ...(authInfo.resource !== undefined ? { resource: String(authInfo.resource) } : {}),
        ...(authInfo.extra !== undefined ? { attributes: authInfo.extra } : {}),
      }
    : undefined
  return {
    method,
    ...(tool !== undefined ? { tool } : {}),
    action_class: actionClass,
    protocol_era: protocolVersion === '2026-07-28' ? 'modern' : 'legacy',
    ...(principal !== undefined ? { principal } : {}),
  }
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  sendJson(res, status, {
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  })
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error(`request body exceeds ${MAX_JSON_BODY_BYTES} bytes`)
    }
    chunks.push(buf)
  }
  if (chunks.length === 0) return undefined
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim().length === 0) return undefined
  return JSON.parse(raw)
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  if (Array.isArray(raw)) return raw[0]
  return raw
}

interface BodyDescriptor {
  methods: string[]
  toolNames: string[]
}

/**
 * Collect JSON-RPC method names (and tools/call tool names) from a parsed
 * body. Accepts a single message or a legacy batch array; malformed
 * entries contribute nothing and are left for the adapter to reject.
 */
function describeBody(body: unknown): BodyDescriptor {
  const messages = Array.isArray(body) ? body : [body]
  const methods: string[] = []
  const toolNames: string[] = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const method = (message as Record<string, unknown>).method
    if (typeof method !== 'string') continue
    methods.push(method)
    if (method === 'tools/call') {
      const params = (message as Record<string, unknown>).params
      if (params && typeof params === 'object' && !Array.isArray(params)) {
        const name = (params as Record<string, unknown>).name
        if (typeof name === 'string') toolNames.push(name)
      }
    }
  }
  return { methods, toolNames }
}

/**
 * SEP-2243: when routing headers are present they MUST match the body.
 * Returns an error string on mismatch, undefined when consistent (or when
 * the headers are absent, which the legacy window tolerates).
 */
export function routingHeaderMismatch(
  mcpMethod: string | undefined,
  mcpName: string | undefined,
  body: unknown,
): string | undefined {
  if (mcpMethod === undefined && mcpName === undefined) return undefined
  const { methods, toolNames } = describeBody(body)
  if (mcpMethod !== undefined) {
    if (methods.length === 0) {
      return `Mcp-Method header ${mcpMethod} does not match a body with no request method`
    }
    const mismatch = methods.find((method) => method !== mcpMethod)
    if (mismatch !== undefined) {
      return `Mcp-Method header ${mcpMethod} does not match body method ${mismatch}`
    }
  }
  if (mcpName !== undefined) {
    if (!methods.includes('tools/call')) {
      return `Mcp-Name header ${mcpName} does not match a body with no tools/call request`
    }
    const mismatch = toolNames.find((name) => name !== mcpName)
    if (mismatch !== undefined) {
      return `Mcp-Name header ${mcpName} does not match body tool name ${mismatch}`
    }
    if (toolNames.length === 0) {
      return `Mcp-Name header ${mcpName} does not match a tools/call body with no tool name`
    }
  }
  return undefined
}

function listen(server: HttpServer, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function closeHttpServer(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

export function httpEndpoint(host: string, port: number, path: string): string {
  const literalHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `http://${literalHost}:${port}${path}`
}

function actualPort(server: HttpServer): number {
  const address = server.address()
  if (!address || typeof address === 'string') return DEFAULT_HTTP_PORT
  return (address as AddressInfo).port
}

export interface AtribdServerFactoryOptions {
  getBackend: () => Promise<AtribdBackend>
  toolsListTtlMs: number
  /** Applied to write-primitive tools/call requests on the HTTP surface. */
  httpContextPolicy?: {
    ambientContext: boolean
    onInjected?: () => void
    onRejected?: () => void
  }
  requestMeta?: unknown
}

/**
 * Outer MCP server wired to the shared backend. The HTTP host applies the
 * stateless context policy inside the tools/call handler; the stdio
 * runtime omits it so the D078/D083 ambient ladder keeps working for
 * startup-spawn harnesses.
 */
export function createAtribdServer(options: AtribdServerFactoryOptions): Server {
  const server = new Server(
    {
      name: 'atribd',
      version: readPackageVersion(),
    },
    {
      capabilities: { tools: {} },
      instructions:
        'atribd: one local daemon exposing all seven atrib cognitive primitives. ' +
        'Pass context_id explicitly on every write-primitive call over HTTP.',
    },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const backend = await options.getBackend()
    // SEP-2549 cache metadata: ttlMs is a freshness hint in milliseconds;
    // cacheScope 'private' keeps shared intermediaries from caching a
    // per-host tool catalogue.
    return {
      tools: backend.tools,
      ttlMs: options.toolsListTtlMs,
      cacheScope: 'private',
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const backend = await options.getBackend()
    const policy = options.httpContextPolicy
    if (!policy) {
      return backend.callTool(request.params, { signal: extra.signal })
    }
    const outcome = applyHttpContextPolicy(request.params, {
      ambientContext: policy.ambientContext,
    })
    if (outcome.kind === 'rejected') {
      policy.onRejected?.()
      logDaemonEvent({
        event: 'write_call_rejected_missing_context',
        tool: request.params.name,
      })
      return outcome.result
    }
    if (outcome.kind === 'injected') {
      policy.onInjected?.()
    }
    return backend.callTool(outcome.params, { signal: extra.signal })
  })

  return server
}

/**
 * v2 outer server for the native 2026-07-28 HTTP adapter. The backend mounts
 * the standalone v2 primitives in memory and exposes them over the stateless
 * public MCP wire protocol.
 */
export function createAtribdModernServer(options: AtribdServerFactoryOptions): ModernServer {
  const capabilities = {
    tools: {},
    extensions: {
      [ATTRIBUTION_EXTENSION_ID]: {
        version: ATTRIBUTION_EXTENSION_VERSION,
        signs: ['observation', 'annotation', 'revision'],
        receipts: ['token', 'record'],
      },
    },
  }
  const instructions =
    'atribd: one local daemon exposing all seven atrib cognitive primitives. ' +
    'Pass context_id explicitly on every write-primitive call over HTTP.'
  const server = new ModernServer(
    {
      name: 'atribd',
      version: readPackageVersion(),
    },
    {
      capabilities,
      instructions,
    },
  )

  server.setRequestHandler('server/discover', async () => ({
    ttlMs: 0,
    cacheScope: 'private',
    supportedVersions: ['2026-07-28'],
    capabilities,
    instructions,
  }))

  server.setRequestHandler('tools/list', async () => {
    const backend = await options.getBackend()
    return {
      // The shared backend keeps tool descriptors in the legacy SDK's
      // structural Tool type. The primitive servers themselves run on v2.
      // Tool descriptors are JSON wire values, so the boundary cast does not
      // change the response bytes.
      tools: backend.tools as never,
      ttlMs: options.toolsListTtlMs,
      cacheScope: 'private' as const,
    }
  })

  server.setRequestHandler('tools/call', async (request, context) => {
    const backend = await options.getBackend()
    const policy = options.httpContextPolicy
    // The v2 SDK places request metadata beside `params`, while the v1 SDK
    // carried it inside `params`. Normalize before context and idempotency
    // policy so both protocol eras bind the same complete request.
    const requestMeta: unknown =
      options.requestMeta ??
      (request as { _meta?: unknown })._meta ??
      (request.params as { _meta?: unknown })._meta
    const params: CallToolRequest['params'] =
      requestMeta === undefined
        ? request.params
        : ({ ...request.params, _meta: requestMeta } as CallToolRequest['params'])
    const result = !policy
      ? await backend.callTool(params, { signal: context.mcpReq.signal })
      : await (async () => {
          const outcome = applyHttpContextPolicy(params, {
            ambientContext: policy.ambientContext,
          })
          if (outcome.kind === 'rejected') {
            policy.onRejected?.()
            logDaemonEvent({
              event: 'write_call_rejected_missing_context',
              tool: params.name,
            })
            return outcome.result
          }
          if (outcome.kind === 'injected') policy.onInjected?.()
          return backend.callTool(outcome.params, { signal: context.mcpReq.signal })
        })()
    const internalRecord = signedRecordFromToolResult(result)
    if (internalRecord) {
      applyAttributionReceipt(result as Record<string, unknown>, requestMeta, internalRecord)
      delete (result as { _meta?: Record<string, unknown> })._meta?.[INTERNAL_RECORD_META_KEY]
    }
    return result
  })

  return server
}

export async function bindAtribdHttpHost(
  options: AtribdHttpHostOptions = {},
): Promise<AtribdHttpHost> {
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const toolsListTtlMs = options.toolsListTtlMs ?? DEFAULT_TOOLS_LIST_TTL_MS
  const ambientContext = options.ambientContext ?? false
  const configuredZeroWindowMs = Number(process.env.ATRIBD_MCP_LEGACY_ZERO_WINDOW_MS)
  const configuredCompatibilityStateFile =
    options.compatibilityStateFile ??
    process.env.ATRIBD_MCP_COMPAT_STATE_FILE ??
    (process.env.NODE_ENV === 'test' ? false : undefined)
  const compatibility =
    options.compatibilityObserver ??
    createMcpCompatibilityObserver({
      profile: process.env.ATRIB_AGENT,
      expectedModern: options.expectedModernClient ?? process.env.ATRIBD_MCP_EXPECT_MODERN === '1',
      stateFile: configuredCompatibilityStateFile,
      legacyZeroWindowMs:
        options.legacyZeroWindowMs ??
        (Number.isSafeInteger(configuredZeroWindowMs) && configuredZeroWindowMs > 0
          ? configuredZeroWindowMs
          : DEFAULT_LEGACY_ZERO_WINDOW_MS),
      onPersistenceError: (error) => {
        logDaemonEvent({
          component: 'atribd',
          event: 'compatibility_state_persistence_failed',
          error: errorMessage(error),
        })
      },
      onLegacyAfterModern: (event) => {
        logDaemonEvent({
          component: 'atribd',
          event: 'mcp_legacy_after_modern',
          severity: 'error',
          ...event,
        })
      },
    })
  const backendProvider = createBackendProvider(
    options.backendFactory ?? (() => createAtribdBackend({ toolTimeoutMs })),
  )
  const host = options.host ?? DEFAULT_HTTP_HOST
  const port = options.port ?? DEFAULT_HTTP_PORT
  const mcpPath = normalizeMcpPath(options.path ?? DEFAULT_HTTP_PATH)
  const healthPath = healthPathFor(mcpPath)
  const readyPath = readyPathFor(mcpPath)
  const sockets = new Set<Socket>()
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 })
  eventLoopDelay.enable()
  const version = readPackageVersion()
  const counters: AtribdRequestCounters = {
    served: 0,
    modern_requests: 0,
    legacy_requests: 0,
    rejected_header_mismatch: 0,
    rejected_missing_context: 0,
    rejected_auth: 0,
    rate_limited: 0,
    legacy_initialize: 0,
    legacy_session_header_ignored: 0,
    method_not_allowed: 0,
  }
  let endpoint = ''
  let healthEndpoint = ''
  let readyEndpoint = ''

  const modernServerFactory = (requestMeta?: unknown) =>
    createAtribdModernServer({
      getBackend: backendProvider.get,
      toolsListTtlMs,
      httpContextPolicy: {
        ambientContext,
        onRejected: () => {
          counters.rejected_missing_context += 1
        },
      },
      requestMeta,
    })
  const legacyServerFactory = () =>
    createAtribdServer({
      getBackend: backendProvider.get,
      toolsListTtlMs,
      httpContextPolicy: {
        ambientContext,
        onRejected: () => {
          counters.rejected_missing_context += 1
        },
      },
    })
  const adapterFactory =
    options.adapterFactory ??
    ((modernFactory: () => ModernServer, legacyFactory: () => Server) =>
      createModernSdkStatelessAdapter({
        serverFactory: modernFactory,
        legacyServerFactory: legacyFactory,
      }))
  const adapter = adapterFactory(modernServerFactory, legacyServerFactory)

  const server = createServer(async (req, res) => {
    const path = requestPath(req)
    const backendStatus = backendProvider.status()
    const compatibilityReport = compatibility.report()
    // Recent regressions only (compatibility-observability.ts). Readiness says
    // whether the daemon serves; a regression degrades health, not readiness.
    const compatibilityRegression = compatibilityReport.regression.active
    const daemon = {
      name: 'atribd',
      version,
      pid: process.pid,
      transport: 'streamable-http-stateless',
      transport_adapter: adapter.name,
      protocol_version: adapter.protocolVersion,
      endpoint,
      health_endpoint: healthEndpoint,
      ready_endpoint: readyEndpoint,
      uptime_ms: Math.round(process.uptime() * 1_000),
      event_loop_lag_ms: eventLoopLagMs(eventLoopDelay),
    }
    if (path === readyPath || path === '/ready') {
      const status =
        backendStatus.state === 'starting'
          ? 'starting'
          : backendStatus.state === 'error'
            ? 'error'
            : backendStatus.state === 'closed'
              ? 'closed'
              : 'ready'
      const code =
        backendStatus.state === 'starting' || backendStatus.state === 'closed'
          ? 503
          : backendStatus.state === 'error'
            ? 500
            : 200
      sendJson(res, code, {
        status,
        report: {
          daemon: {
            ...daemon,
            backend: backendStatus.state === 'ready' ? 'shared' : backendStatus.state,
          },
          compatibility: compatibilityReport,
        },
      })
      return
    }
    if (path === healthPath || path === '/health') {
      if (backendStatus.state === 'closed') {
        sendJson(res, 503, {
          status: 'closed',
          report: {
            daemon: { ...daemon, backend: 'closed', backend_closed_at: backendStatus.closedAt },
            requests: { ...counters },
            compatibility: compatibilityReport,
          },
        })
        return
      }
      if (backendStatus.state === 'starting') {
        sendJson(res, 503, {
          status: 'starting',
          report: {
            daemon: {
              ...daemon,
              backend: 'starting',
              tool_count: 0,
              mounted_primitive_count: 0,
              backend_started_at: backendStatus.startedAt,
            },
            requests: { ...counters },
            compatibility: compatibilityReport,
          },
        })
        return
      }
      if (backendStatus.state === 'error') {
        sendJson(res, 500, {
          status: 'error',
          report: {
            daemon: {
              ...daemon,
              backend: 'error',
              error: errorMessage(backendStatus.error),
              backend_started_at: backendStatus.startedAt,
              backend_error_at: backendStatus.errorAt,
            },
            requests: { ...counters },
            compatibility: compatibilityReport,
          },
        })
        return
      }
      const backend = backendStatus.backend
      const toolCalls = backend.diagnostics()
      const runtimeContracts = backend.runtimeContracts()
      // Tool calls are served while the first behavioral probe run finishes in
      // the background; until then health says starting, as it did while the
      // probes ran before the backend was ready. A failing gate still wins, so
      // a pending run never hides it.
      const status =
        toolCallDiagnosticsDegraded(toolCalls) ||
        runtimeContractsDegraded(runtimeContracts) ||
        compatibilityRegression
          ? 'degraded'
          : runtimeContractsPending(runtimeContracts)
            ? 'starting'
            : 'healthy'
      let activeHttpConnections = 0
      for (const socket of sockets) {
        if (!socket.destroyed && socket !== req.socket) activeHttpConnections += 1
      }
      sendJson(res, status === 'starting' ? 503 : 200, {
        status,
        report: {
          daemon: {
            ...daemon,
            backend: 'shared',
            tool_count: backend.toolNames.length,
            mounted_primitive_count: backend.mountedPrimitiveCount,
            active_http_connections: activeHttpConnections,
            tools_list_ttl_ms: toolsListTtlMs,
          },
          primitive_contracts: runtimeContracts.primitives,
          behavioral_probes: runtimeContracts.behavioral_probes,
          behavioral_probe_runs: runtimeContracts.behavioral_probe_runs,
          recall_contract: runtimeContracts.recall_content,
          profile: {
            agent: process.env.ATRIB_AGENT,
            mirror_file: process.env.ATRIB_MIRROR_FILE,
            local_substrate_endpoint: process.env.ATRIB_LOCAL_SUBSTRATE_ENDPOINT,
            context_id_policy: ambientContext ? 'ambient-opt-in' : 'explicit-required',
            requires_explicit_context_id: !ambientContext,
            authentication: options.bearerAuth ? 'oauth-bearer-required' : 'loopback-unauthed',
            rate_limit: options.rateLimit ? 'request-scoped' : 'not-configured',
          },
          requests: { ...counters },
          compatibility: compatibilityReport,
          tool_calls: toolCalls,
          idempotency: toolCalls.idempotency,
        },
      })
      return
    }

    if (path !== mcpPath) {
      sendJsonRpcError(res, 404, -32000, 'Not Found')
      return
    }

    // Stateless surface: POST only. The Streamable HTTP spec permits 405
    // for servers that offer no server-initiated streams (GET) and no
    // session termination (DELETE).
    if (req.method !== 'POST') {
      counters.method_not_allowed += 1
      res.setHeader('allow', 'POST')
      sendJsonRpcError(res, 405, -32000, 'Method Not Allowed')
      return
    }

    try {
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error) {
        sendJsonRpcError(res, 400, -32700, `invalid JSON body: ${errorMessage(error)}`)
        return
      }

      // SEP-2243 routing-header validation: headers, when present, must
      // match the body. No state is consulted on the mismatch path.
      const mismatch = routingHeaderMismatch(
        headerValue(req, 'mcp-method'),
        headerValue(req, 'mcp-name'),
        body,
      )
      if (mismatch) {
        counters.rejected_header_mismatch += 1
        const modern = headerValue(req, 'mcp-protocol-version') === '2026-07-28'
        sendJsonRpcError(res, 400, modern ? -32020 : -32600, `routing header mismatch: ${mismatch}`)
        return
      }

      // Legacy compatibility window: session headers are ignored, never
      // validated; a legacy initialize is answered without session issuance.
      if (headerValue(req, 'mcp-session-id') !== undefined) {
        counters.legacy_session_header_ignored += 1
      }
      if (isInitializeRequest(body)) {
        counters.legacy_initialize += 1
      }

      let authInfo: AuthInfo | undefined
      if (options.bearerAuth) {
        try {
          authInfo = await verifyBearerToken(headerValue(req, 'authorization'), options.bearerAuth)
        } catch (error) {
          counters.rejected_auth += 1
          await sendWebResponse(
            res,
            bearerAuthChallengeResponse(error, {
              ...(options.bearerAuth.requiredScopes !== undefined
                ? { requiredScopes: options.bearerAuth.requiredScopes }
                : {}),
              ...(options.bearerAuth.resourceMetadataUrl !== undefined
                ? { resourceMetadataUrl: options.bearerAuth.resourceMetadataUrl }
                : {}),
            }),
          )
          return
        }
      }

      if (options.rateLimit) {
        const rateLimit = await options.rateLimit(
          rateLimitContext(body, authInfo, headerValue(req, 'mcp-protocol-version')),
        )
        if (!rateLimit.allowed) {
          counters.rate_limited += 1
          if (
            rateLimit.retry_after_ms !== undefined &&
            Number.isFinite(rateLimit.retry_after_ms) &&
            rateLimit.retry_after_ms >= 0
          ) {
            res.setHeader('retry-after', String(Math.ceil(rateLimit.retry_after_ms / 1000)))
          }
          sendJsonRpcError(res, 429, -32029, rateLimit.reason ?? 'Too Many Requests')
          return
        }
      }

      if (authInfo) {
        ;(req as IncomingMessage & { auth?: AuthInfo }).auth = authInfo
      }

      counters.served += 1
      if (headerValue(req, 'mcp-protocol-version') === '2026-07-28') {
        counters.modern_requests += 1
      } else {
        counters.legacy_requests += 1
      }
      compatibility.observe(req, body)
      await adapter.handleRequest(req, res, body)
    } catch (error) {
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, `Internal server error: ${errorMessage(error)}`)
      }
    }
  })
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => {
      sockets.delete(socket)
    })
  })

  try {
    await listen(server, host, port)
  } catch (error) {
    await backendProvider.close().catch(() => {})
    throw error
  }
  const boundPort = actualPort(server)
  endpoint = httpEndpoint(host, boundPort, mcpPath)
  healthEndpoint = httpEndpoint(host, boundPort, healthPath)
  readyEndpoint = httpEndpoint(host, boundPort, readyPath)

  // Exclude one-time primitive mounting from the operational event-loop view.
  // The monitor needs latency after the daemon is ready, not startup cost.
  void backendProvider
    .get()
    .then(() => eventLoopDelay.reset())
    .catch(() => undefined)

  if (options.jsonReady) {
    void backendProvider
      .get()
      .then((backend) => {
        process.stdout.write(
          `${JSON.stringify({
            status: 'ready',
            name: 'atribd',
            version,
            pid: process.pid,
            transport: 'streamable-http-stateless',
            transport_adapter: adapter.name,
            endpoint,
            health_endpoint: healthEndpoint,
            ready_endpoint: readyEndpoint,
            tool_count: backend.toolNames.length,
            mounted_primitive_count: backend.mountedPrimitiveCount,
          })}\n`,
        )
      })
      .catch((error: unknown) => {
        process.stderr.write(`atribd: backend failed: ${errorMessage(error)}\n`)
      })
  }

  return {
    endpoint,
    healthEndpoint,
    readyEndpoint,
    server,
    requestCounters: () => ({ ...counters }),
    close: async () => {
      try {
        await closeHttpServer(server)
      } finally {
        eventLoopDelay.disable()
        await compatibility.flush()
        await backendProvider.close()
      }
    },
  }
}
