#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0

/**
 * atribd: the local daemon for atrib's cognitive surface.
 *
 * One host-owned process mounts the attest write home, the recall read
 * home, and summarize in process and serves the seventeen-tool alias-window
 * union (fifteen legacy names plus the attest and recall verbs) as thin
 * aliases over two internal handlers (write, read). Transports: stateless Streamable HTTP (the
 * recommended daemon topology), direct stdio (in-process), and a
 * stdio-to-HTTP proxy shim for startup-spawn harnesses.
 *
 * Signed records are byte-identical to the standalone per-primitive
 * binaries: the daemon calls the same handler code paths with the same
 * `_local.producer` sidecar labels, and never reimplements chain-root
 * selection (D067; `resolveChainRoot` in @atrib/mcp stays the single
 * source of truth).
 */

import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import {
  bindAtribdHttpHost,
  httpEndpoint,
  normalizeMcpPath,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PATH,
  DEFAULT_HTTP_PORT,
  DEFAULT_TOOLS_LIST_TTL_MS,
} from './http-host.js'
import {
  createAtribdRuntime,
  startAtribdHttpProxyRuntime,
  DEFAULT_CONNECT_RETRY_MS,
} from './stdio.js'
import { DEFAULT_TOOL_TIMEOUT_MS } from './backend.js'
import {
  createWriteIdempotencyStore as openIdempotencyStore,
  validateIdempotencyKey as checkIdempotencyKey,
  type IdempotencyReconciliation,
} from './idempotency.js'

export {
  createMcpCompatibilityObserver,
  DEFAULT_LEGACY_ZERO_WINDOW_MS,
  MCP_COMPATIBILITY_SCHEMA,
  type McpCompatibilityObserver,
  type McpCompatibilityObserverOptions,
  type McpCompatibilityReport,
} from './compatibility-observability.js'
export {
  createWriteIdempotencyStore,
  DEFAULT_IDEMPOTENCY_MAX_ENTRIES,
  DEFAULT_IDEMPOTENCY_WINDOW_MS,
  IDEMPOTENCY_META_KEY,
  IDEMPOTENCY_SCHEMA,
  idempotencyKeyFromRequest,
  validateIdempotencyKey,
  writeActionBinding,
  type IdempotencyBeginResult,
  type IdempotencyReconciliation,
  type WriteIdempotencyStore,
  type WriteIdempotencyStoreOptions,
} from './idempotency.js'
export {
  createAtribdBackend,
  callWithToolTimeout,
  readPackageVersion,
  runtimeContractsDegraded,
  runtimeContractsPending,
  toolCallDiagnosticsDegraded,
  writeSerializationKey,
  ContextWriteLocks,
  logDaemonEvent,
  errorMessage,
  PRIMITIVE_SPECS,
  WRITE_TOOL_NAMES,
  DEFAULT_TOOL_TIMEOUT_MS,
  DEFAULT_PROBE_RETRY_MS,
  type AtribdBackend,
  type AtribdBackendOptions,
  type AtribdCallOptions,
  type AtribdPrimitiveFactory,
  type AtribdPrimitiveHandle,
  type AtribdHandlerKind,
  type AtribdDiagnostics,
  type AtribdToolCallDiagnostic,
  type AtribdRuntimeContracts,
  type AtribdBehavioralProbeRuns,
  type AtribdRuntimeContractDiagnostic,
  type AtribdSurfaceContractDiagnostic,
  type AtribdBehavioralProbeDiagnostic,
} from './backend.js'
export {
  applyHttpContextPolicy,
  applyStdioProxyContext,
  resolveProxySessionContext,
  MISSING_CONTEXT_ERROR_TEXT,
  type HttpContextPolicyOutcome,
} from './context-policy.js'
export {
  createModernSdkStatelessAdapter,
  createSessionSdkStatelessAdapter,
  type AtribdTransportAdapter,
  type ModernSdkStatelessAdapterOptions,
  type SessionSdkStatelessAdapterOptions,
} from './transport-adapter.js'
export {
  bindAtribdHttpHost,
  createAtribdServer,
  createAtribdModernServer,
  routingHeaderMismatch,
  httpEndpoint,
  normalizeMcpPath,
  healthPathFor,
  DEFAULT_HTTP_HOST,
  DEFAULT_HTTP_PORT,
  DEFAULT_HTTP_PATH,
  DEFAULT_TOOLS_LIST_TTL_MS,
  type AtribdHttpHost,
  type AtribdHttpHostOptions,
  type AtribdRequestCounters,
  type AtribdRequestPrincipal,
  type AtribdRateLimit,
  type AtribdRateLimitContext,
  type AtribdRateLimitDecision,
  type AtribdServerFactoryOptions,
} from './http-host.js'
export {
  createAtribdRuntime,
  createAtribdHttpProxyRuntime,
  startAtribdHttpProxyRuntime,
  isUpstreamConnectionError,
  DEFAULT_CONNECT_RETRY_MS,
  DEFAULT_UPSTREAM_WAIT_MS,
  defaultToolsCacheFile,
  type AtribdRuntime,
  type AtribdRuntimeOptions,
  type AtribdHttpProxyOptions,
  type AtribdHttpProxyStart,
} from './stdio.js'

type TransportMode = 'stdio' | 'streamable-http' | 'stdio-http-proxy'

interface CliOptions {
  transport: TransportMode
  host: string
  port: number
  path: string
  endpoint: string
  json: boolean
  toolTimeoutMs: number
  toolsListTtlMs: number
  connectRetryMs: number
  ambientContext: boolean
  help: boolean
}

function envString(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]
    if (value !== undefined && value !== '') return value
  }
  return undefined
}

const TRUE_ENV_VALUES = new Set(['1', 'true', 'yes', 'on'])

function envFlag(...names: string[]): boolean {
  const raw = envString(...names)
  return raw !== undefined && TRUE_ENV_VALUES.has(raw.trim().toLowerCase())
}

function requireArg(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index]
  if (value === undefined) throw new Error(`${flag} requires a value`)
  return value
}

function parsePort(raw: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error('--port must be an integer from 0 to 65535')
  }
  return n
}

function parseOptionalPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  return parsePort(raw)
}

function parsePositiveInt(raw: string, name: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer`)
  }
  return n
}

function parseOptionalPositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined
  return parsePositiveInt(raw, name)
}

function parseNonNegativeInt(raw: string, name: string): number {
  const n = Number(raw)
  if (raw.trim() === '' || !Number.isInteger(n) || n < 0) {
    throw new Error(`${name} must be a non-negative integer`)
  }
  return n
}

function parseOptionalNonNegativeInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined
  return parseNonNegativeInt(raw, name)
}

function normalizeHttpEndpoint(raw: string, flag: string): string {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('unsupported protocol')
    }
    return url.toString()
  } catch {
    throw new Error(`${flag} must be an absolute HTTP URL`)
  }
}

function deprecatedSessionIdleNotice(source: string): void {
  process.stderr.write(
    `atribd: ${source} is ignored; the stateless daemon has no HTTP sessions to expire\n`,
  )
}

export function parseCliOptions(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    transport: 'stdio',
    host: envString('ATRIBD_HTTP_HOST', 'ATRIB_PRIMITIVES_HTTP_HOST') ?? DEFAULT_HTTP_HOST,
    port:
      parseOptionalPort(envString('ATRIBD_HTTP_PORT', 'ATRIB_PRIMITIVES_HTTP_PORT')) ??
      DEFAULT_HTTP_PORT,
    path: envString('ATRIBD_HTTP_PATH', 'ATRIB_PRIMITIVES_HTTP_PATH') ?? DEFAULT_HTTP_PATH,
    endpoint:
      envString('ATRIBD_HTTP_ENDPOINT', 'ATRIB_PRIMITIVES_HTTP_ENDPOINT') ??
      httpEndpoint(DEFAULT_HTTP_HOST, DEFAULT_HTTP_PORT, DEFAULT_HTTP_PATH),
    json: false,
    toolTimeoutMs:
      parseOptionalPositiveInt(
        envString('ATRIBD_TOOL_TIMEOUT_MS', 'ATRIB_PRIMITIVES_TOOL_TIMEOUT_MS'),
        'ATRIBD_TOOL_TIMEOUT_MS',
      ) ?? DEFAULT_TOOL_TIMEOUT_MS,
    toolsListTtlMs:
      parseOptionalPositiveInt(envString('ATRIBD_TOOLS_LIST_TTL_MS'), 'ATRIBD_TOOLS_LIST_TTL_MS') ??
      DEFAULT_TOOLS_LIST_TTL_MS,
    connectRetryMs:
      parseOptionalNonNegativeInt(
        envString('ATRIBD_CONNECT_RETRY_MS'),
        'ATRIBD_CONNECT_RETRY_MS',
      ) ?? DEFAULT_CONNECT_RETRY_MS,
    ambientContext: envFlag('ATRIBD_AMBIENT_CONTEXT'),
    help: false,
  }

  // Deprecated session-era configuration: honored as a no-op with a
  // one-line stderr notice, never a fatal error (§5.8 posture toward
  // configuration drift).
  if (envString('ATRIB_PRIMITIVES_SESSION_IDLE_MS') !== undefined) {
    deprecatedSessionIdleNotice('ATRIB_PRIMITIVES_SESSION_IDLE_MS')
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--http') {
      options.transport = 'streamable-http'
    } else if (arg === '--transport') {
      const value = requireArg(argv, ++i, '--transport')
      if (value !== 'stdio' && value !== 'streamable-http' && value !== 'stdio-http-proxy') {
        throw new Error('--transport must be stdio, streamable-http, or stdio-http-proxy')
      }
      options.transport = value
    } else if (arg === '--endpoint') {
      options.endpoint = requireArg(argv, ++i, '--endpoint')
    } else if (arg === '--host') {
      options.host = requireArg(argv, ++i, '--host')
    } else if (arg === '--port') {
      options.port = parsePort(requireArg(argv, ++i, '--port'))
    } else if (arg === '--path') {
      options.path = requireArg(argv, ++i, '--path')
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--tool-timeout-ms') {
      options.toolTimeoutMs = parsePositiveInt(
        requireArg(argv, ++i, '--tool-timeout-ms'),
        '--tool-timeout-ms',
      )
    } else if (arg === '--tools-list-ttl-ms') {
      options.toolsListTtlMs = parsePositiveInt(
        requireArg(argv, ++i, '--tools-list-ttl-ms'),
        '--tools-list-ttl-ms',
      )
    } else if (arg === '--connect-retry-ms') {
      options.connectRetryMs = parseNonNegativeInt(
        requireArg(argv, ++i, '--connect-retry-ms'),
        '--connect-retry-ms',
      )
    } else if (arg === '--ambient-context') {
      options.ambientContext = true
    } else if (arg === '--session-idle-ms') {
      requireArg(argv, ++i, '--session-idle-ms')
      deprecatedSessionIdleNotice('--session-idle-ms')
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  options.path = normalizeMcpPath(options.path)
  options.endpoint = normalizeHttpEndpoint(options.endpoint, '--endpoint')
  return options
}

function usage(): string {
  return `Usage:
  atribd [--transport stdio]
  atribd --transport streamable-http [--host 127.0.0.1] [--port 8796] [--path /mcp]
  atribd --transport stdio-http-proxy --endpoint http://127.0.0.1:8796/mcp
  atribd reconcile-idempotency --key <key> (--not-dispatched | --result <file.json>)

Options:
  --http                         Alias for --transport streamable-http.
  --transport <mode>             stdio, streamable-http, or stdio-http-proxy. Defaults to stdio.
  --endpoint <url>               HTTP MCP endpoint for stdio-http-proxy mode.
  --connect-retry-ms <ms>        stdio-http-proxy only: keep retrying the first connection to
                                 the endpoint while it refuses or resets connections, or
                                 an attempt times out.
                                 Defaults to 300000 (5 minutes). 0 disables retry.
                                 tools/list is answered from the daemon's last tool list
                                 meanwhile, cached per endpoint under ~/.atrib/state/atribd-proxy/
                                 (ATRIBD_PROXY_TOOLS_CACHE sets another absolute path, or off).
                                 A tool call, or tools/list with no cached list, waits up to
                                 50 seconds for the daemon
                                 (ATRIBD_PROXY_UPSTREAM_WAIT_MS sets another wait).
  --host <host>                  HTTP bind host. Defaults to 127.0.0.1.
  --port <port>                  HTTP bind port. Defaults to 8796. Use 0 for ephemeral.
  --path <path>                  HTTP MCP path. Defaults to /mcp.
  --tool-timeout-ms <ms>         Bound each primitive tool call. Defaults to 45000.
  --tools-list-ttl-ms <ms>       SEP-2549 freshness hint on tools/list. Defaults to 5 minutes (alias-window W2).
  --ambient-context              Opt the HTTP surface back into ambient context discovery
                                 (D078/D083). Default is explicit-required.
  --session-idle-ms <ms>         Deprecated; ignored (the stateless daemon has no sessions).
  --json                         Print a JSON ready line in HTTP mode.
  --help                         Print this help.
`
}

const RECONCILE_USAGE = `Usage:
  atribd reconcile-idempotency --key <key> --not-dispatched
  atribd reconcile-idempotency --key <key> --result <file.json>

Resolves a write that returns an indeterminate-outcome error. Stop the daemon
for the profile first; it reads the store only at startup. --not-dispatched
releases the key so the same retry runs. --result stores the MCP result the
write actually produced so the retry replays it. The store is the one atribd
uses for ATRIB_AGENT, or ATRIBD_IDEMPOTENCY_STATE_FILE when set.
`

/** Operator path out of the D184 pending state. */
export async function reconcileIdempotencyCommand(
  argv: readonly string[],
  stateFile = process.env.ATRIBD_IDEMPOTENCY_STATE_FILE || undefined,
): Promise<string> {
  let key: string | undefined
  let finding: IdempotencyReconciliation | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--key') key = checkIdempotencyKey(requireArg(argv, ++i, '--key'))
    else if (arg === '--not-dispatched') finding = { outcome: 'not-dispatched' }
    else if (arg === '--result') {
      const parsed: unknown = JSON.parse(readFileSync(requireArg(argv, ++i, '--result'), 'utf8'))
      // The stored result is replayed to every retry, so refuse a file that is
      // not shaped like a tool result.
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        !Array.isArray((parsed as { content?: unknown }).content)
      ) {
        throw new Error('--result must hold an MCP tool result object with a content array')
      }
      finding = { outcome: 'completed', result: parsed as never }
    } else if (arg === '--help' || arg === '-h') return RECONCILE_USAGE
    else throw new Error(`unknown reconcile-idempotency argument: ${arg}`)
  }
  if (!key || !finding) throw new Error(RECONCILE_USAGE)
  const store = openIdempotencyStore({ profile: process.env.ATRIB_AGENT, stateFile })
  await store.reconcile(key, finding)
  await store.flush()
  return finding.outcome === 'not-dispatched'
    ? 'atribd: released the key; the same retry will run the write\n'
    : 'atribd: stored the result; the same retry will replay it\n'
}

async function main(): Promise<void> {
  if (process.argv[2] === 'reconcile-idempotency') {
    process.stdout.write(await reconcileIdempotencyCommand(process.argv.slice(3)))
    return
  }
  const options = parseCliOptions(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(usage())
    return
  }

  if (options.transport === 'streamable-http') {
    const host = await bindAtribdHttpHost({
      host: options.host,
      port: options.port,
      path: options.path,
      jsonReady: options.json,
      toolTimeoutMs: options.toolTimeoutMs,
      toolsListTtlMs: options.toolsListTtlMs,
      ambientContext: options.ambientContext,
    })
    const shutdown = async () => {
      try {
        await host.close()
      } finally {
        process.exit(0)
      }
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    if (!options.json) {
      process.stderr.write(`atribd: listening at ${host.endpoint}\n`)
    }
    return
  }

  if (options.transport === 'stdio-http-proxy') {
    // Serve stdio before the upstream connects. The proxy answers the
    // client's initialize itself, answers tools/list from the daemon's last
    // tool list when it has one, and holds tools/call (and an uncached
    // tools/list) until the daemon is reachable, so a client spawned before
    // the daemon neither times out on its start nor loses a request. If the retry budget runs
    // out, held requests get their error responses and the proxy exits 1.
    // ATRIBD_PROXY_TOOLS_CACHE: a file path for the tool-list cache, or `off`.
    // ATRIBD_PROXY_UPSTREAM_WAIT_MS: how long a held request waits for the daemon.
    const toolsCache = envString('ATRIBD_PROXY_TOOLS_CACHE')?.trim() || undefined
    let toolsCacheFile: string | false | undefined
    if (toolsCache?.toLowerCase() === 'off') {
      toolsCacheFile = false
    } else if (toolsCache && !isAbsolute(toolsCache)) {
      // A relative path would land in whatever directory the client started
      // the proxy from, so fall back to the default file.
      process.stderr.write(
        `atribd: ATRIBD_PROXY_TOOLS_CACHE is not an absolute path or off; using the default cache file\n`,
      )
    } else {
      toolsCacheFile = toolsCache
    }
    const proxy = startAtribdHttpProxyRuntime(options.endpoint, {
      toolTimeoutMs: options.toolTimeoutMs,
      connectRetryMs: options.connectRetryMs,
      toolsCacheFile,
      upstreamWaitMs: parseOptionalPositiveInt(
        envString('ATRIBD_PROXY_UPSTREAM_WAIT_MS'),
        'ATRIBD_PROXY_UPSTREAM_WAIT_MS',
      ),
    })
    const stdio = serveStdio(() => proxy.server)
    let shuttingDown = false
    const closeProxy = async () => {
      shuttingDown = true
      await proxy.close()
    }
    registerStdioShutdown(stdio, closeProxy)
    // A client that goes away while the proxy is still retrying ends the
    // retry instead of leaving the proxy running out its budget.
    const onClientGone = () => {
      void Promise.allSettled([stdio.close(), closeProxy()])
    }
    process.stdin.once('end', onClientGone)
    process.stdin.once('close', onClientGone)
    try {
      await proxy.ready
    } catch (error) {
      if (shuttingDown) return
      // The held tools/list and tools/call handlers reject with this same
      // error. Give them a turn to write their JSON-RPC error responses, and
      // let stdout drain by setting the exit code instead of calling exit.
      await new Promise((resolveTurn) => setImmediate(resolveTurn))
      writeFatal(error)
      process.exitCode = 1
      await Promise.allSettled([stdio.close(), proxy.close()])
    }
    return
  }

  const runtime = await createAtribdRuntime({
    toolTimeoutMs: options.toolTimeoutMs,
    toolsListTtlMs: options.toolsListTtlMs,
  })
  const stdio = serveStdio(() => runtime.server)
  registerStdioShutdown(stdio, runtime.close)
}

function registerStdioShutdown(
  stdio: { close(): Promise<void> },
  closeRuntime: () => Promise<void>,
): void {
  const shutdown = async () => {
    try {
      await Promise.allSettled([stdio.close(), closeRuntime()])
    } finally {
      // Keep a failure exit code already set by the proxy's give-up path.
      process.exit(process.exitCode ?? 0)
    }
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.once('exit', () => {
    void stdio.close()
  })
}

function writeFatal(e: unknown): void {
  process.stderr.write(`atribd: fatal ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    writeFatal(e)
    process.exit(1)
  })
}
