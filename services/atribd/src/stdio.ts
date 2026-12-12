// SPDX-License-Identifier: Apache-2.0

/**
 * stdio surfaces of atribd.
 *
 * The stdio shim exists for startup-spawn harnesses that can only spawn
 * per-thread MCP child processes. On this surface the ambient context
 * ladder is unchanged: explicit argument > `_meta` carriers > `ATRIB_CONTEXT_ID`
 * env > harness registry env > fallback file > undefined, per D078/D083.
 * The stateless explicit-required policy applies to the HTTP surface only.
 * The stdio-to-HTTP proxy keeps the same ladder by resolving it in the child
 * and forwarding the result as an explicit `context_id` on write calls.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Server, type CallToolResult, type Tool } from '@modelcontextprotocol/server'
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  callWithToolTimeout,
  createAtribdBackend,
  errorMessage,
  readPackageVersion,
  DEFAULT_TOOL_TIMEOUT_MS,
} from './backend.js'
import { applyStdioProxyContext } from './context-policy.js'
import { createAtribdModernServer, DEFAULT_TOOLS_LIST_TTL_MS } from './http-host.js'

export interface AtribdRuntime {
  server: Server
  tools: Tool[]
  toolNames: string[]
  flush(): Promise<void>
  close(): Promise<void>
}

export interface AtribdRuntimeOptions {
  toolTimeoutMs?: number
  toolsListTtlMs?: number
}

/** In-process stdio runtime: mounts the primitives and serves them directly. */
export async function createAtribdRuntime(
  options: AtribdRuntimeOptions = {},
): Promise<AtribdRuntime> {
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const toolsListTtlMs = options.toolsListTtlMs ?? DEFAULT_TOOLS_LIST_TTL_MS
  // Nothing reads health over in-process stdio, so its behavioral probes stay off.
  const backend = await createAtribdBackend({ toolTimeoutMs, behavioralProbes: false })
  const server = createAtribdModernServer({
    getBackend: async () => backend,
    toolsListTtlMs,
  })

  return {
    server,
    tools: backend.tools as unknown as Tool[],
    toolNames: backend.toolNames,
    flush: backend.flush,
    close: async () => {
      await backend.flush()
      await server.close()
      await backend.close()
    },
  }
}

/**
 * Default time the proxy keeps retrying its first upstream connection. At
 * login every launch agent starts at once, and the daemon has been seen to
 * take 90 to 110 seconds to answer there although it starts in under a second
 * on a quiet machine, so the budget covers a busy login with room to spare.
 */
export const DEFAULT_CONNECT_RETRY_MS = 300_000

const CONNECT_RETRY_INITIAL_DELAY_MS = 250
const CONNECT_RETRY_MAX_DELAY_MS = 2_000

/** Socket-level error codes that mean "the daemon is not reachable yet". */
const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
])

/**
 * Whether an upstream connect error is a connection-level failure worth
 * retrying. The SDK wraps a refused or reset socket as
 * `SdkError(ERA_NEGOTIATION_FAILED)` whose cause is undici's
 * `TypeError('fetch failed')` with the socket error below it. An HTTP answer
 * (any `status`, 4xx or 5xx) or a protocol mismatch means the daemon is up and
 * said no, so it is never retried.
 *
 * undici reports every transport failure as `fetch failed`, so DNS and TLS
 * failures are retried too. For the local endpoint this proxy targets that
 * costs at most the retry budget, and a wrong host still ends in the same
 * fatal error.
 */
export function isUpstreamConnectionError(error: unknown): boolean {
  let retryable = false
  let current: unknown = error
  for (let depth = 0; depth < 8 && current instanceof Error; depth++) {
    const link = current as Error & { code?: unknown; status?: unknown }
    if (typeof link.status === 'number') return false
    if (typeof link.code === 'string' && CONNECTION_ERROR_CODES.has(link.code)) retryable = true
    if (link instanceof TypeError && link.message === 'fetch failed') retryable = true
    if (link.message.startsWith('Connection closed during the version negotiation probe')) {
      retryable = true
    }
    current = link.cause
  }
  return retryable
}

export interface AtribdHttpProxyOptions extends AtribdRuntimeOptions {
  /**
   * How long to keep retrying the first upstream connection when it fails at
   * the connection level. 0 disables retry. Defaults to
   * {@link DEFAULT_CONNECT_RETRY_MS}.
   */
  connectRetryMs?: number
  /** Progress sink. Defaults to stderr; stdout is the MCP stdio channel. */
  log?: (line: string) => void
  /**
   * Where the proxy keeps the daemon's last tool list, so it can answer
   * `tools/list` before the daemon is up. `false` turns the cache off.
   * Defaults to {@link defaultToolsCacheFile} for the endpoint.
   */
  toolsCacheFile?: string | false
  /**
   * How long `tools/call`, and `tools/list` with no cached list, wait for the
   * first upstream connection before answering with an error. Retrying goes
   * on in the background, so a later request can still succeed. Defaults to
   * {@link DEFAULT_UPSTREAM_WAIT_MS}.
   */
  upstreamWaitMs?: number
  /**
   * Longest time one connect attempt gets before it is abandoned and retried.
   * Defaults to 30 s. Tests lower it; hosts have no reason to.
   * @internal
   */
  connectAttemptMaxMs?: number
}

/**
 * Default time a request waits for the first upstream connection. It is a
 * little shorter than the 60 s a client usually waits for an answer, so a
 * request held for a daemon that is missing, rather than slow, gets this
 * proxy's error before the client's own generic timeout, instead of hanging
 * for the whole retry budget.
 */
export const DEFAULT_UPSTREAM_WAIT_MS = 50_000

/**
 * The default tool-list cache for an endpoint: one small file per endpoint
 * under `~/.atrib/state/atribd-proxy/`. It holds the daemon's tool
 * definitions as `tools/list` returned them, and nothing from tool calls.
 */
export function defaultToolsCacheFile(endpoint: string): string {
  const key = createHash('sha256').update(endpoint).digest('hex').slice(0, 16)
  return join(homedir(), '.atrib', 'state', 'atribd-proxy', `tools-${key}.json`)
}

const TOOLS_CACHE_SCHEMA = 'atribd.proxy-tools.v1'

/**
 * A cached list older than this is ignored. The cap only bounds how stale an
 * offered list can be. D164 rule W2 lets a tool name leave the daemon's list
 * one advertised `tools/list` TTL after a release removes it, so even a recent
 * cached list can name a tool a newer daemon dropped, or miss one it added.
 * The daemon's own list replaces it as soon as the daemon answers, and a
 * legacy-era client that listed the cached tools is sent `list_changed`.
 */
const TOOLS_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** An unchanged list is written again only this often, to keep its age current. */
const TOOLS_CACHE_REFRESH_MS = 24 * 60 * 60 * 1000

interface ToolsCache {
  tools: Tool[]
  fetchedAt: number
}

/**
 * The cached tool list for this endpoint, or undefined when there is none, it
 * is too old, or it is not a list every MCP client would accept.
 */
function readToolsCache(file: string, endpoint: string, now: number): ToolsCache | undefined {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as {
      schema?: unknown
      endpoint?: unknown
      fetched_at?: unknown
      tools?: unknown
    }
    if (value.schema !== TOOLS_CACHE_SCHEMA || value.endpoint !== endpoint) return undefined
    const fetchedAt = typeof value.fetched_at === 'string' ? Date.parse(value.fetched_at) : NaN
    // A date far ahead of the clock is as untrustworthy as an old one.
    const age = now - fetchedAt
    if (!Number.isFinite(age) || age > TOOLS_CACHE_MAX_AGE_MS || age < -TOOLS_CACHE_REFRESH_MS) {
      return undefined
    }
    if (!Array.isArray(value.tools) || value.tools.length === 0) return undefined
    // Check the list the way a client will, so a bad entry cannot break a
    // client's tools/list; the daemon's own answer always replaces it later.
    if (!ListToolsResultSchema.safeParse({ tools: value.tools }).success) return undefined
    return { tools: value.tools as Tool[], fetchedAt }
  } catch {
    return undefined
  }
}

/**
 * Keeps the daemon's tool list for the next start. A cache that cannot be
 * written is only a slower next start, but it is logged: without it the next
 * busy login fails the way it did before the cache existed.
 */
function writeToolsCache(
  file: string,
  endpoint: string,
  tools: Tool[],
  now: number,
  log: (line: string) => void,
): void {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const body = {
      schema: TOOLS_CACHE_SCHEMA,
      endpoint,
      fetched_at: new Date(now).toISOString(),
      tools,
    }
    writeFileSync(temp, `${JSON.stringify(body)}\n`, { mode: 0o600 })
    renameSync(temp, file)
  } catch (error) {
    log(`atribd: could not write the tool-list cache ${file} (${errorMessage(error)})`)
    try {
      rmSync(temp, { force: true })
    } catch {
      // Nothing left to clean up.
    }
  }
}

function sameTools(a: Tool[], b: Tool[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * A proxy whose stdio server exists before its upstream connection does.
 * `server` can be served at once: it answers `initialize` locally and holds
 * `tools/list` and `tools/call` until `ready` settles. `ready` rejects with
 * the last connect error once the retry budget is spent.
 */
export interface AtribdHttpProxyStart {
  server: Server
  ready: Promise<AtribdRuntime>
  close(): Promise<void>
}

interface UpstreamConnection {
  upstream: Client
  transport: StreamableHTTPClientTransport
  tools: Tool[]
}

/**
 * Shortest time one connect attempt gets, even when less of the retry budget
 * is left. A daemon that is up but slow to answer still has room to finish.
 */
const MIN_CONNECT_ATTEMPT_MS = 5_000

/**
 * Longest time one connect attempt gets. A daemon that is still starting
 * refuses connections, so a long wait on one attempt only means a daemon that
 * accepted the connection and stalled; a fresh attempt is the better bet.
 */
const MAX_CONNECT_ATTEMPT_MS = 30_000

/** Largest delay Node's timers accept; longer budgets are clamped to it. */
const MAX_TIMER_MS = 2_147_483_647

/** Rejects once the signal aborts, so a hung step cannot outlast its bound. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolveWork, rejectWork) => {
    const onAbort = () => rejectWork(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolveWork(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectWork(error)
      },
    )
  })
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return untilAborted(
    new Promise<void>((resolveDelay) => {
      const onAbort = () => clearTimeout(timer)
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolveDelay()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    }),
    signal,
  )
}

async function connectUpstreamOnce(
  endpoint: string,
  attemptSignal: AbortSignal,
): Promise<UpstreamConnection> {
  // The attempt signal bounds only the handshake. Once connected, later tool
  // calls use the transport's own signals and the per-tool timeout.
  let handshakeSignal: AbortSignal | undefined = attemptSignal
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: (url, init) => {
      const signals = [init?.signal, handshakeSignal].filter(
        (signal): signal is AbortSignal => signal instanceof AbortSignal,
      )
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
      return fetch(url, signal ? { ...init, signal } : init)
    },
  })
  const upstream = new Client(
    {
      name: 'atribd-stdio-http-proxy',
      version: readPackageVersion(),
    },
    { versionNegotiation: { mode: 'auto' } },
  )
  try {
    await untilAborted(upstream.connect(transport), attemptSignal)
    const listed = await untilAborted(upstream.listTools(), attemptSignal)
    handshakeSignal = undefined
    return { upstream, transport, tools: listed.tools as Tool[] }
  } catch (error) {
    await Promise.allSettled([upstream.close(), transport.close()])
    throw error
  }
}

async function connectUpstreamWithRetry(
  endpoint: string,
  budgetMs: number,
  log: (line: string) => void,
  closeSignal: AbortSignal,
  maxAttemptMs: number = MAX_CONNECT_ATTEMPT_MS,
): Promise<UpstreamConnection> {
  const startedAt = Date.now()
  const deadline = startedAt + budgetMs
  let wait = CONNECT_RETRY_INITIAL_DELAY_MS
  let attempts = 0
  for (;;) {
    if (closeSignal.aborted) throw closeSignal.reason
    attempts += 1
    const attemptMs = Math.min(
      Math.max(deadline - Date.now(), Math.min(MIN_CONNECT_ATTEMPT_MS, maxAttemptMs)),
      maxAttemptMs,
    )
    const attemptTimeout = new AbortController()
    const timer = setTimeout(
      () =>
        attemptTimeout.abort(new Error(`atribd: no answer from ${endpoint} within ${attemptMs}ms`)),
      attemptMs,
    )
    const attemptSignal = AbortSignal.any([closeSignal, attemptTimeout.signal])
    try {
      const connection = await connectUpstreamOnce(endpoint, attemptSignal)
      if (attempts > 1) {
        log(
          `atribd: connected to ${endpoint} after ${attempts} attempts (${Date.now() - startedAt}ms)`,
        )
      }
      return connection
    } catch (error) {
      clearTimeout(timer)
      if (closeSignal.aborted) throw closeSignal.reason
      const remaining = deadline - Date.now()
      // An attempt that ran out of time is retried like a refused connection.
      // Compare the error itself, not only the signal: the timer can fire while
      // a failed attempt is still closing, and an HTTP error must stay final.
      const timedOut = attemptTimeout.signal.aborted && error === attemptTimeout.signal.reason
      const retryable = timedOut || isUpstreamConnectionError(error)
      if (!retryable || remaining <= 0) {
        if (attempts > 1) {
          log(
            `atribd: gave up on ${endpoint} after ${attempts} attempts (${Date.now() - startedAt}ms)`,
          )
        }
        throw error
      }
      if (attempts === 1) {
        log(
          `atribd: ${endpoint} is not reachable yet (${errorMessage(error)}); ` +
            `retrying for up to ${budgetMs}ms`,
        )
      }
      await delay(Math.min(wait, remaining), closeSignal)
      wait = Math.min(wait * 2, CONNECT_RETRY_MAX_DELAY_MS)
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * Start the stdio-to-HTTP proxy shim without waiting for the daemon.
 *
 * At login a client can spawn the proxy before launchd has started the HTTP
 * daemon, and a busy login can keep the daemon from answering for minutes.
 * The first connection therefore retries connection-level failures with
 * capped exponential backoff for `connectRetryMs`. Meanwhile the stdio server
 * is already usable: the client's `initialize` gets an answer, `tools/list`
 * gets the daemon's last tool list from the cache when there is one, and calls
 * wait for the upstream instead of failing.
 */
export function startAtribdHttpProxyRuntime(
  endpoint: string,
  options: AtribdHttpProxyOptions = {},
): AtribdHttpProxyStart {
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS
  const connectRetryMs = Math.min(
    options.connectRetryMs ?? DEFAULT_CONNECT_RETRY_MS,
    MAX_TIMER_MS - MIN_CONNECT_ATTEMPT_MS,
  )
  const log = options.log ?? ((line: string) => void process.stderr.write(`${line}\n`))
  const cacheFile =
    options.toolsCacheFile === false
      ? undefined
      : (options.toolsCacheFile ?? defaultToolsCacheFile(endpoint))
  const upstreamWaitMs = Math.min(
    Math.max(options.upstreamWaitMs ?? DEFAULT_UPSTREAM_WAIT_MS, 0),
    MAX_TIMER_MS,
  )
  const cache = cacheFile ? readToolsCache(cacheFile, endpoint, Date.now()) : undefined
  const cached = cache?.tools
  const closing = new AbortController()
  const connecting = connectUpstreamWithRetry(
    endpoint,
    connectRetryMs,
    log,
    closing.signal,
    Math.max(options.connectAttemptMaxMs ?? MAX_CONNECT_ATTEMPT_MS, 1),
  )
  // The handlers and `ready` observe failures; this keeps an early rejection
  // from surfacing as unhandled before either is awaited.
  void connecting.catch(() => {})
  let connected: UpstreamConnection | undefined
  let servedCache = false

  const server = new Server(
    {
      name: 'atribd-stdio-http-proxy',
      version: readPackageVersion(),
    },
    {
      capabilities: { tools: { listChanged: true } },
      instructions:
        'Lightweight stdio proxy for atribd. It forwards MCP calls to a host-owned stateless HTTP daemon.',
    },
  )

  void connecting.then(
    (connection) => {
      connected = connection
      const now = Date.now()
      const unchanged = !!cached && sameTools(cached, connection.tools)
      if (cacheFile && !(unchanged && cache && now - cache.fetchedAt < TOOLS_CACHE_REFRESH_MS)) {
        writeToolsCache(cacheFile, endpoint, connection.tools, now, log)
      }
      // A client that listed the cached tools hears when the daemon's differ.
      if (servedCache && !unchanged) {
        void Promise.resolve(server.sendToolListChanged()).catch(() => {})
      }
    },
    () => {},
  )

  // A client's own request timeout is usually shorter than a busy login, so
  // the tool list it asks for at start is answered from the last one the daemon
  // gave, when there is one. Calls still wait for the daemon.
  // A request the client cancels while it waits for the upstream is dropped,
  // so a cancelled write never reaches the daemon once it comes up.
  // A held request gets an error after `upstreamWaitMs` while retrying goes on,
  // so a missing daemon shows as an error the client can report.
  const waitForUpstream = (signal: AbortSignal): Promise<UpstreamConnection> => {
    if (connected) return Promise.resolve(connected)
    const waited = new AbortController()
    const timer = setTimeout(
      () =>
        waited.abort(
          new Error(
            `atribd: ${endpoint} has not answered after ${upstreamWaitMs}ms; still retrying`,
          ),
        ),
      upstreamWaitMs,
    )
    return untilAborted(connecting, AbortSignal.any([signal, waited.signal])).finally(() =>
      clearTimeout(timer),
    )
  }

  server.setRequestHandler('tools/list', async (_request, context) => {
    if (connected) return { tools: connected.tools }
    if (cached && cache && cacheFile) {
      if (!servedCache) {
        // Say so once: a listed tool can still hang until the daemon answers.
        const ageMinutes = Math.max(0, Math.round((Date.now() - cache.fetchedAt) / 60_000))
        log(
          `atribd: answered tools/list from ${cacheFile} (written ${ageMinutes} min ago) ` +
            `while ${endpoint} is not reachable; calls wait for the daemon`,
        )
      }
      servedCache = true
      return { tools: cached }
    }
    return { tools: (await waitForUpstream(context.mcpReq.signal)).tools }
  })
  server.setRequestHandler('tools/call', async (request, context) => {
    const signal = context.mcpReq.signal
    const { upstream } = await waitForUpstream(signal)
    const params = applyStdioProxyContext(request.params)
    return callWithToolTimeout(
      params.name,
      toolTimeoutMs,
      () => upstream.callTool(params, { signal }) as never,
    ) as unknown as CallToolResult
  })

  const close = async () => {
    closing.abort(new Error('atribd: proxy closed before the upstream connected'))
    const settled = await Promise.allSettled([connecting])
    const tasks: Promise<unknown>[] = [server.close()]
    const first = settled[0]
    if (first?.status === 'fulfilled') {
      tasks.push(first.value.upstream.close(), first.value.transport.close())
    }
    await Promise.allSettled(tasks)
  }

  const ready = connecting.then(({ tools }): AtribdRuntime => ({
    server,
    tools,
    toolNames: tools.map((tool) => tool.name),
    flush: async () => {},
    close,
  }))
  // A caller that only uses `server` and `close` must not see an unhandled
  // rejection; anyone who awaits `ready` still gets the error.
  void ready.catch(() => {})

  return { server, ready, close }
}

/**
 * stdio-to-HTTP proxy shim: a lightweight stdio child that forwards MCP
 * calls to a host-owned atribd HTTP endpoint. The v2 client negotiates the
 * modern stateless protocol (`versionNegotiation: { mode: 'auto' }`) and the
 * daemon keeps legacy handling at its HTTP compatibility boundary. Resolves
 * once the upstream is connected, retrying per `connectRetryMs`.
 */
export async function createAtribdHttpProxyRuntime(
  endpoint: string,
  options: AtribdHttpProxyOptions = {},
): Promise<AtribdRuntime> {
  return startAtribdHttpProxyRuntime(endpoint, options).ready
}
