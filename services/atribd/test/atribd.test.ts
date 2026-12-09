// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernStreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { StdioClientTransport as ModernStdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport as LegacyStdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import {
  bindAtribdHttpHost,
  createAtribdBackend,
  DEFAULT_CONNECT_RETRY_MS,
  DEFAULT_TOOLS_LIST_TTL_MS,
  isUpstreamConnectionError,
  parseCliOptions,
  routingHeaderMismatch,
  runtimeContractsDegraded,
  runtimeContractsPending,
  startAtribdHttpProxyRuntime,
  MISSING_CONTEXT_ERROR_TEXT,
  type AtribdBackend,
  type AtribdDiagnostics,
} from '../src/index.js'

const ROOT = resolve(__dirname, '..', '..', '..')
const PROCESS_PROOF = 'services/atribd/test/atribd.test.ts'
const inventory = JSON.parse(
  readFileSync(resolve(ROOT, 'scripts', 'mcp-v2-owned-surfaces.json'), 'utf8'),
) as {
  surfaces: Array<{
    id: string
    workspace: string
    entrypoint: string
    process_proof: string
  }>
}
const ATTRIBD_SURFACES = inventory.surfaces.filter(
  (surface) => surface.process_proof === PROCESS_PROOF,
)
expect(ATTRIBD_SURFACES.map((surface) => surface.id).sort()).toEqual([
  'atribd-stdio',
  'atribd-stdio-http-proxy',
  'atribd-streamable-http',
])
const BINARY = resolve(ROOT, ATTRIBD_SURFACES[0].workspace, ATTRIBD_SURFACES[0].entrypoint)
// The alias-window union: the fifteen legacy tool names plus the attest
// (write) and recall (read) verbs, all served by three mounts.
const EXPECTED_TOOL_NAMES = [
  'atrib-annotate',
  'atrib-revise',
  'atrib-verify',
  'attest',
  'emit',
  'recall',
  'recall_annotations',
  'recall_by_content',
  'recall_by_signer',
  'recall_my_attribution_history',
  'recall_orphans',
  'recall_revisions',
  'recall_session_chain',
  'recall_walk',
  'summarize',
  'trace',
  'trace_forward',
]

const CONTEXT_A = 'a'.repeat(32)
const CONTEXT_B = 'b'.repeat(32)
const TEST_PRIVATE_KEY = Buffer.from(new Uint8Array(32).fill(29)).toString('base64url')
const TEST_LOG_ENDPOINT = 'http://127.0.0.1:9/v1/entries'

function processEnvWith(env: NodeJS.ProcessEnv): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (typeof value === 'string') merged[key] = value
  }
  merged.ATRIB_LOG_ENDPOINT = env.ATRIB_LOG_ENDPOINT ?? TEST_LOG_ENDPOINT
  // A proxy under test keeps no tool-list cache in the real home unless a test asks for one.
  merged.ATRIBD_PROXY_TOOLS_CACHE = env.ATRIBD_PROXY_TOOLS_CACHE ?? 'off'
  return merged
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? Infinity
}

async function timedRequest(run: () => Promise<Response>): Promise<number> {
  const startedAt = performance.now()
  const response = await run()
  expect(response.status).toBe(200)
  await response.arrayBuffer()
  return performance.now() - startedAt
}

async function freeTcpPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('failed to reserve a TCP port')
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()))
  })
  return address.port
}

async function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()))
}

async function retryPost(
  endpoint: string,
  body: unknown,
  headers: Record<string, string>,
  deadlineMs = 30_000,
): Promise<Response> {
  const deadline = Date.now() + deadlineMs
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      return await postJson(endpoint, body, headers)
    } catch (error) {
      lastError = error
      await delay(25)
    }
  }
  throw lastError instanceof Error ? lastError : new Error('request retry deadline expired')
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

/** §1.5.2 propagation token: base64url(recordHash) + "." + base64url(creatorKey). */
function fakePropagationToken(recordHashByte: number): string {
  return `${base64url(new Uint8Array(32).fill(recordHashByte))}.${base64url(
    new Uint8Array(32).fill(7),
  )}`
}

function fixedHealthProbeCollisionRecord(): string {
  return `${JSON.stringify({
    record: {
      spec_version: 'atrib/1.0',
      content_id: `sha256:${'a'.repeat(64)}`,
      creator_key: 'k'.repeat(43),
      chain_root: `sha256:${'0'.repeat(64)}`,
      event_type: 'https://atrib.dev/v1/types/observation',
      context_id: 'f'.repeat(32),
      timestamp: 1,
      signature: 's'.repeat(86),
    },
  })}\n`
}

function emptyDiagnostics(toolTimeoutMs = 45_000): AtribdDiagnostics {
  return {
    tool_timeout_ms: toolTimeoutMs,
    active_tool_calls: 0,
    calls_started: 0,
    calls_succeeded: 0,
    calls_failed: 0,
    calls_timed_out: 0,
    calls_cancelled: 0,
    calls_settled_after_timeout: 0,
    calls_settled_after_cancel: 0,
    in_flight_tool_calls: [],
    recent_tool_calls: [],
    idempotency: {
      schema: 'atrib.mcp-write-idempotency.v1',
      window_ms: 7 * 24 * 60 * 60 * 1000,
      max_entries: 10_000,
      pending: 0,
      completed: 0,
    },
  }
}

function fakeRuntimeContracts() {
  return {
    primitives: {},
    behavioral_probes: {},
    recall_content: {
      status: 'pass' as const,
      package: '@atrib/recall',
      runtime_metadata_available: true,
      expected_coverage_version: 'coverage-v1',
      expected_content_index_version: 'content-index-v1',
      version: '0.0.0',
      coverage_version: 'coverage-v1',
      content_index_version: 'content-index-v1',
    },
  }
}

function fakeBackend(): AtribdBackend {
  return {
    tools: [],
    toolNames: [],
    mountedPrimitiveCount: 0,
    callTool: async () => {
      throw new Error('fake backend has no tools')
    },
    diagnostics: () => emptyDiagnostics(),
    runtimeContracts: () => fakeRuntimeContracts(),
    flush: async () => {},
    close: async () => {},
  }
}

interface RecordedCall {
  tool: string
  args: Record<string, unknown>
}

/**
 * Backend with a fake write primitive mounted under the real `emit` tool
 * name plus a fake read tool. Records every routed call's arguments and
 * tracks write-handler concurrency for the serialization tests.
 */
async function fakeToolBackend(options: { writeDelayMs?: number } = {}): Promise<{
  backend: AtribdBackend
  calls: RecordedCall[]
  maxConcurrentWrites: () => number
}> {
  const calls: RecordedCall[] = []
  let active = 0
  let maxActive = 0
  const writeDelayMs = options.writeDelayMs ?? 0
  const backend = await createAtribdBackend({
    primitives: [
      [
        'emit',
        () => {
          const mcp = new McpServer({ name: 'fake-emit', version: '0.0.0' })
          mcp.registerTool(
            'emit',
            {
              description: 'Fake write primitive',
              inputSchema: {
                context_id: z.string().optional(),
                chain_root: z.string().optional(),
                content: z.record(z.string(), z.unknown()).optional(),
                event_type: z.string().optional(),
              },
            },
            async (args) => {
              active += 1
              maxActive = Math.max(maxActive, active)
              if (writeDelayMs > 0) await delay(writeDelayMs)
              calls.push({ tool: 'emit', args: args as Record<string, unknown> })
              active -= 1
              return {
                content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
              }
            },
          )
          return { mcp }
        },
      ],
      [
        'reader',
        () => {
          const mcp = new McpServer({ name: 'fake-reader', version: '0.0.0' })
          mcp.registerTool(
            'fake_read',
            {
              description: 'Fake read primitive',
              inputSchema: {},
            },
            async () => {
              calls.push({ tool: 'fake_read', args: {} })
              return { content: [{ type: 'text', text: JSON.stringify({ read: true }) }] }
            },
          )
          return { mcp }
        },
      ],
    ],
  })
  return { backend, calls, maxConcurrentWrites: () => maxActive }
}

async function postJson(
  endpoint: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function toolsCallBody(
  id: number,
  name: string,
  args: Record<string, unknown>,
  meta?: Record<string, unknown>,
) {
  const params: Record<string, unknown> = { name, arguments: args }
  if (meta) params._meta = meta
  return { jsonrpc: '2.0', id, method: 'tools/call', params }
}

const TOOLS_LIST_BODY = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }

function modernMeta() {
  return {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'atribd-modern-test', version: '0.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  }
}

function modernRequest(id: number, method: string, params: Record<string, unknown> = {}) {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: { ...params, _meta: modernMeta() },
  }
}

const MODERN_HEADERS = {
  'mcp-protocol-version': '2026-07-28',
}

async function connectHttpClient(endpoint: string, name: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint))
  const client = new Client({ name, version: '0.0.0' })
  try {
    await client.connect(transport)
    return client
  } catch (error) {
    await transport.close().catch(() => {})
    throw error
  }
}

interface HttpHostProcess {
  child: ChildProcessWithoutNullStreams
  endpoint: string
  healthEndpoint: string
  close(): Promise<void>
}

function startHttpHostProcess(
  env: NodeJS.ProcessEnv,
  extraArgs: string[] = [],
): Promise<HttpHostProcess> {
  return new Promise((resolveHost, rejectHost) => {
    const child = spawn(
      'node',
      [BINARY, '--transport', 'streamable-http', '--port', '0', '--json', ...extraArgs],
      {
        env: processEnvWith(env),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    let settled = false
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      rejectHost(new Error(`HTTP host did not become ready. stderr=${stderr}`))
      // The mount path runs the union behavioral probes (including the lazy
      // @atrib/verify closure load), ~6s cold; 5s was too tight.
    }, 30_000)

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      let idx = stdout.indexOf('\n')
      while (idx >= 0) {
        const line = stdout.slice(0, idx).trim()
        stdout = stdout.slice(idx + 1)
        if (line) {
          try {
            const ready = JSON.parse(line) as {
              status?: string
              endpoint?: string
              health_endpoint?: string
            }
            if (ready.status === 'ready' && ready.endpoint && ready.health_endpoint) {
              settled = true
              clearTimeout(timer)
              resolveHost({
                child,
                endpoint: ready.endpoint,
                healthEndpoint: ready.health_endpoint,
                close: () => stopChild(child),
              })
              return
            }
          } catch {
            // Ignore non-ready stdout lines from child startup.
          }
        }
        idx = stdout.indexOf('\n')
      }
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      rejectHost(
        new Error(
          `HTTP host exited before ready: code=${code ?? 'null'} signal=${signal ?? 'null'} stderr=${stderr}`,
        ),
      )
    })
  })
}

function stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  return new Promise((resolveStop) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveStop()
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolveStop()
    }, 2000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveStop()
    })
    child.kill('SIGTERM')
  })
}

let tmp: string
let recordFile: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'atribd-mcp-'))
  recordFile = join(tmp, 'records.jsonl')
  writeFileSync(recordFile, '')
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('routingHeaderMismatch (SEP-2243)', () => {
  it('accepts absent headers during the legacy window', () => {
    expect(routingHeaderMismatch(undefined, undefined, TOOLS_LIST_BODY)).toBeUndefined()
  })

  it('accepts headers that match the body', () => {
    expect(routingHeaderMismatch('tools/list', undefined, TOOLS_LIST_BODY)).toBeUndefined()
    expect(
      routingHeaderMismatch('tools/call', 'emit', toolsCallBody(2, 'emit', {})),
    ).toBeUndefined()
  })

  it('rejects a method header that diverges from the body', () => {
    expect(routingHeaderMismatch('tools/call', undefined, TOOLS_LIST_BODY)).toContain('Mcp-Method')
  })

  it('rejects a name header that diverges from the body tool name', () => {
    expect(
      routingHeaderMismatch('tools/call', 'summarize', toolsCallBody(2, 'emit', {})),
    ).toContain('Mcp-Name')
  })

  it('rejects a name header when the body is not a tools/call', () => {
    expect(routingHeaderMismatch(undefined, 'emit', TOOLS_LIST_BODY)).toContain('Mcp-Name')
  })
})

describe('atribd stateless HTTP host', () => {
  it('serves a bare tools/list POST with no prior initialize and carries SEP-2549 cache metadata', async () => {
    const { backend } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => backend,
      toolsListTtlMs: 12_345,
    })
    try {
      const response = await postJson(host.endpoint, TOOLS_LIST_BODY)
      expect(response.status).toBe(200)
      const payload = (await response.json()) as {
        result?: { tools?: { name: string }[]; ttlMs?: number; cacheScope?: string }
      }
      expect(payload.result?.tools?.map((tool) => tool.name).sort()).toEqual(['emit', 'fake_read'])
      expect(payload.result?.ttlMs).toBe(12_345)
      expect(payload.result?.cacheScope).toBe('private')
      // No session is ever issued on the stateless surface.
      expect(response.headers.get('mcp-session-id')).toBeNull()
    } finally {
      await host.close()
    }
  })

  it('ignores a legacy Mcp-Session-Id header instead of returning 404', async () => {
    const { backend } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const response = await postJson(host.endpoint, TOOLS_LIST_BODY, {
        'mcp-session-id': 'stale-session-from-before-the-stateless-cutover',
      })
      expect(response.status).toBe(200)
      const counters = host.requestCounters()
      expect(counters.legacy_session_header_ignored).toBe(1)
      expect(counters.served).toBe(1)
    } finally {
      await host.close()
    }
  })

  it('answers a legacy initialize without issuing a session id', async () => {
    const { backend } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const response = await postJson(host.endpoint, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'legacy-client', version: '0.0.0' },
        },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('mcp-session-id')).toBeNull()
      const payload = (await response.json()) as {
        result?: { serverInfo?: { name?: string }; capabilities?: Record<string, unknown> }
      }
      expect(payload.result?.serverInfo?.name).toBe('atribd')
      expect(payload.result?.capabilities).toBeDefined()
      expect(host.requestCounters().legacy_initialize).toBe(1)
      expect(host.requestCounters().legacy_requests).toBe(1)
    } finally {
      await host.close()
    }
  })

  it('serves 2026-07-28 discovery and tool listing without a handshake', async () => {
    const { backend } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const discover = await postJson(host.endpoint, modernRequest(21, 'server/discover'), {
        ...MODERN_HEADERS,
        'mcp-method': 'server/discover',
      })
      expect(discover.status).toBe(200)
      const discoverPayload = (await discover.json()) as {
        result?: {
          supportedVersions?: string[]
          _meta?: { 'io.modelcontextprotocol/serverInfo'?: { name?: string } }
        }
      }
      expect(discoverPayload.result?.supportedVersions).toContain('2026-07-28')
      expect(discoverPayload.result?._meta?.['io.modelcontextprotocol/serverInfo']?.name).toBe(
        'atribd',
      )
      expect(host.requestCounters().modern_requests).toBe(1)

      const list = await postJson(host.endpoint, modernRequest(22, 'tools/list'), {
        ...MODERN_HEADERS,
        'mcp-method': 'tools/list',
      })
      expect(list.status).toBe(200)
      const listPayload = (await list.json()) as {
        result?: { tools?: { name: string }[]; ttlMs?: number; cacheScope?: string }
      }
      expect(listPayload.result?.tools?.map((tool) => tool.name).sort()).toEqual([
        'emit',
        'fake_read',
      ])
      expect(listPayload.result?.ttlMs).toBe(DEFAULT_TOOLS_LIST_TTL_MS)
      expect(listPayload.result?.cacheScope).toBe('private')
    } finally {
      await host.close()
    }
  })

  it('negotiates and lists tools with the stable v2 client', async () => {
    const { backend } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    const transport = new ModernStreamableHTTPClientTransport(new URL(host.endpoint))
    const client = new ModernClient(
      { name: 'atribd-v2-integration-test', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
    try {
      await client.connect(transport)
      expect(client.getProtocolEra()).toBe('modern')
      expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
      const listed = await client.listTools()
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(['emit', 'fake_read'])
    } finally {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
      await host.close()
    }
  })

  it('observes stable v2 client cancellation through real HTTP', async () => {
    let markToolCallStarted!: () => void
    const toolCallStarted = new Promise<void>((resolve) => {
      markToolCallStarted = resolve
    })
    const backend = await createAtribdBackend({
      primitives: [
        [
          'reader',
          () => {
            const mcp = new McpServer({ name: 'http-abort-aware-reader', version: '0.0.0' })
            mcp.registerTool(
              'abortable_read',
              { description: 'Abort-aware read', inputSchema: {} },
              async (_args, extra) => {
                markToolCallStarted()
                await new Promise<never>((_resolve, reject) => {
                  extra.signal.addEventListener('abort', () => reject(extra.signal.reason), {
                    once: true,
                  })
                })
              },
            )
            return { mcp }
          },
        ],
      ],
    })
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    const transport = new ModernStreamableHTTPClientTransport(new URL(host.endpoint))
    const client = new ModernClient(
      { name: 'atribd-v2-cancellation-test', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
    try {
      await client.connect(transport)
      const controller = new AbortController()
      const call = client.callTool(
        { name: 'abortable_read', arguments: {} },
        { signal: controller.signal },
      )
      await toolCallStarted
      controller.abort(new Error('HTTP cancellation proof'))
      await expect(call).rejects.toThrow(/HTTP cancellation proof/)
      await delay(10)

      const health = (await (await fetch(host.healthEndpoint)).json()) as {
        report: { tool_calls: AtribdDiagnostics }
      }
      expect(health.report.tool_calls).toMatchObject({
        active_tool_calls: 0,
        calls_cancelled: 1,
        calls_settled_after_cancel: 1,
      })
    } finally {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
      await host.close()
    }
  })

  it('verifies bearer auth per request without exposing the token to rate limiting', async () => {
    const { backend } = await fakeToolBackend()
    const seen: unknown[] = []
    const host = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => backend,
      bearerAuth: {
        requiredScopes: ['atrib:read'],
        verifier: {
          async verifyAccessToken(token) {
            expect(token).toBe('valid-secret')
            return {
              token,
              clientId: 'principal-from-token',
              scopes: ['atrib:read'],
              expiresAt: Math.floor(Date.now() / 1000) + 60,
              extra: { tenant_id: 'tenant-a' },
            }
          },
        },
      },
      rateLimit: (context) => {
        seen.push(context)
        return { allowed: true }
      },
    })
    try {
      const missing = await postJson(host.endpoint, TOOLS_LIST_BODY)
      expect(missing.status).toBe(401)
      expect(host.requestCounters().rejected_auth).toBe(1)

      const accepted = await postJson(host.endpoint, modernRequest(31, 'tools/list'), {
        ...MODERN_HEADERS,
        'mcp-method': 'tools/list',
        authorization: 'Bearer valid-secret',
      })
      expect(accepted.status, await accepted.clone().text()).toBe(200)
      expect(seen).toEqual([
        {
          method: 'tools/list',
          action_class: 'control',
          protocol_era: 'modern',
          principal: {
            client_id: 'principal-from-token',
            scopes: ['atrib:read'],
            expires_at: expect.any(Number),
            attributes: { tenant_id: 'tenant-a' },
          },
        },
      ])
      expect(JSON.stringify(seen)).not.toContain('valid-secret')
    } finally {
      await host.close()
    }
  })

  it('rate limits every request independently of connection or client name', async () => {
    const { backend, calls } = await fakeToolBackend()
    let requests = 0
    const host = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => backend,
      rateLimit: (context) => {
        expect(context.principal).toBeUndefined()
        expect(context.action_class).toBe('read')
        requests += 1
        return requests === 1
          ? { allowed: true }
          : { allowed: false, retry_after_ms: 1_500, reason: 'request budget exhausted' }
      },
    })
    try {
      const first = await postJson(
        host.endpoint,
        toolsCallBody(
          32,
          'fake_read',
          {},
          {
            'io.modelcontextprotocol/clientInfo': { name: 'trusted-looking-name' },
          },
        ),
      )
      const second = await postJson(
        host.endpoint,
        toolsCallBody(
          33,
          'fake_read',
          {},
          {
            'io.modelcontextprotocol/clientInfo': { name: 'different-name' },
          },
        ),
      )
      expect(first.status).toBe(200)
      expect(second.status).toBe(429)
      expect(second.headers.get('retry-after')).toBe('2')
      expect(calls.filter((call) => call.tool === 'fake_read')).toHaveLength(1)
      expect(host.requestCounters().rate_limited).toBe(1)
    } finally {
      await host.close()
    }
  })

  it('returns an equivalent read result when the same request lands on a different instance', async () => {
    const first = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => (await fakeToolBackend()).backend,
    })
    const second = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => (await fakeToolBackend()).backend,
    })
    try {
      const body = toolsCallBody(9, 'fake_read', {})
      const [a, b] = await Promise.all([
        postJson(first.endpoint, body),
        postJson(second.endpoint, body),
      ])
      const payloadA = (await a.json()) as { result?: unknown }
      const payloadB = (await b.json()) as { result?: unknown }
      expect(a.status).toBe(200)
      expect(b.status).toBe(200)
      expect(payloadA.result).toEqual(payloadB.result)
    } finally {
      await first.close()
      await second.close()
    }
  })

  it('rejects routing-header mismatches with HTTP 400 and counts them', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const methodMismatch = await postJson(host.endpoint, TOOLS_LIST_BODY, {
        'mcp-method': 'tools/call',
      })
      expect(methodMismatch.status).toBe(400)
      const nameMismatch = await postJson(
        host.endpoint,
        toolsCallBody(3, 'emit', { context_id: CONTEXT_A }),
        { 'mcp-method': 'tools/call', 'mcp-name': 'summarize' },
      )
      expect(nameMismatch.status).toBe(400)
      const matching = await postJson(host.endpoint, toolsCallBody(4, 'fake_read', {}), {
        'mcp-method': 'tools/call',
        'mcp-name': 'fake_read',
      })
      expect(matching.status).toBe(200)
      const counters = host.requestCounters()
      expect(counters.rejected_header_mismatch).toBe(2)
      // The mismatch path consulted no state and routed nothing.
      expect(calls.filter((call) => call.tool === 'emit')).toHaveLength(0)
    } finally {
      await host.close()
    }
  })

  it('uses the 2026-07-28 header-mismatch code for modern requests', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const response = await postJson(host.endpoint, modernRequest(23, 'tools/list'), {
        ...MODERN_HEADERS,
        'mcp-method': 'tools/call',
      })
      expect(response.status).toBe(400)
      const payload = (await response.json()) as { error?: { code?: number } }
      expect(payload.error?.code).toBe(-32020)
      expect(calls).toHaveLength(0)
    } finally {
      await host.close()
    }
  })

  it('answers GET and DELETE with 405 on the stateless surface', async () => {
    const { backend } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const get = await fetch(host.endpoint, { method: 'GET' })
      expect(get.status).toBe(405)
      expect(get.headers.get('allow')).toBe('POST')
      const del = await fetch(host.endpoint, { method: 'DELETE' })
      expect(del.status).toBe(405)
      expect(host.requestCounters().method_not_allowed).toBe(2)
    } finally {
      await host.close()
    }
  })

  it('serves a session-era SDK client end to end through the legacy window', async () => {
    const { backend } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    let client: Client | undefined
    try {
      client = await connectHttpClient(host.endpoint, 'atribd-legacy-client-test')
      const listed = await client.listTools()
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(['emit', 'fake_read'])
      const result = await client.callTool({ name: 'fake_read', arguments: {} })
      const payload = JSON.parse((result as { content: { text: string }[] }).content[0]!.text) as {
        read: boolean
      }
      expect(payload.read).toBe(true)
    } finally {
      await client?.close().catch(() => {})
      await host.close()
    }
  })
})

describe('atribd HTTP context policy', () => {
  it('rejects a write call with no resolvable context with a typed tool error', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const response = await postJson(host.endpoint, toolsCallBody(5, 'emit', { content: {} }))
      expect(response.status).toBe(200)
      const payload = (await response.json()) as {
        result?: { isError?: boolean; content?: { text?: string }[] }
      }
      expect(payload.result?.isError).toBe(true)
      expect(payload.result?.content?.[0]?.text).toBe(MISSING_CONTEXT_ERROR_TEXT)
      expect(calls).toHaveLength(0)
      expect(host.requestCounters().rejected_missing_context).toBe(1)
    } finally {
      await host.close()
    }
  })

  it('passes an explicit context_id through untouched', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const response = await postJson(
        host.endpoint,
        toolsCallBody(6, 'emit', { context_id: CONTEXT_A, content: { what: 'x' } }),
      )
      expect(response.status).toBe(200)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.args.context_id).toBe(CONTEXT_A)
      expect(calls[0]?.args.chain_root).toBeUndefined()
    } finally {
      await host.close()
    }
  })

  it('resolves inbound _meta carriers per the §1.5.4/§1.5.3 ladder and seeds chain_root', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const token = fakePropagationToken(0xab)
      const traceparent = `00-${CONTEXT_B}-00f067aa0ba902b7-01`
      const response = await postJson(
        host.endpoint,
        toolsCallBody(
          7,
          'emit',
          { content: { what: 'carried' } },
          {
            atrib: token,
            traceparent,
          },
        ),
      )
      expect(response.status).toBe(200)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.args.context_id).toBe(CONTEXT_B)
      expect(calls[0]?.args.chain_root).toBe(`sha256:${'ab'.repeat(32)}`)
    } finally {
      await host.close()
    }
  })

  it('resolves the X-Atrib-Chain fallback carrier (§1.5.3)', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const token = fakePropagationToken(0xcd)
      const traceparent = `00-${CONTEXT_B}-00f067aa0ba902b7-01`
      const response = await postJson(
        host.endpoint,
        toolsCallBody(
          8,
          'emit',
          { content: { what: 'fallback' } },
          {
            'X-Atrib-Chain': token,
            traceparent,
          },
        ),
      )
      expect(response.status).toBe(200)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.args.context_id).toBe(CONTEXT_B)
      expect(calls[0]?.args.chain_root).toBe(`sha256:${'cd'.repeat(32)}`)
    } finally {
      await host.close()
    }
  })

  it('lets read primitives proceed unscoped', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const response = await postJson(host.endpoint, toolsCallBody(9, 'fake_read', {}))
      expect(response.status).toBe(200)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.tool).toBe('fake_read')
    } finally {
      await host.close()
    }
  })

  it('opts back into ambient discovery with the ambient-context flag', async () => {
    const { backend, calls } = await fakeToolBackend()
    const host = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => backend,
      ambientContext: true,
    })
    try {
      const response = await postJson(host.endpoint, toolsCallBody(10, 'emit', { content: {} }))
      expect(response.status).toBe(200)
      expect(calls).toHaveLength(1)
      expect(host.requestCounters().rejected_missing_context).toBe(0)
    } finally {
      await host.close()
    }
  })
})

describe('atribd write serialization', () => {
  it('serializes concurrent writes against one context_id', async () => {
    const { backend, calls, maxConcurrentWrites } = await fakeToolBackend({ writeDelayMs: 20 })
    const requests = Array.from({ length: 5 }, () =>
      backend.callTool({
        name: 'emit',
        arguments: { context_id: CONTEXT_A, content: { what: 'serialized' } },
      }),
    )
    await Promise.all(requests)
    expect(calls).toHaveLength(5)
    expect(maxConcurrentWrites()).toBe(1)
    await backend.close()
  })

  it('lets writes on different contexts overlap', async () => {
    const { backend, maxConcurrentWrites } = await fakeToolBackend({ writeDelayMs: 30 })
    const contexts = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(32, '0'))
    await Promise.all(
      contexts.map((contextId) =>
        backend.callTool({
          name: 'emit',
          arguments: { context_id: contextId, content: {} },
        }),
      ),
    )
    expect(maxConcurrentWrites()).toBe(contexts.length)
    await backend.close()
  })

  it('keeps independent contexts moving behind one busy context', async () => {
    const { backend, calls } = await fakeToolBackend({ writeDelayMs: 25 })
    const busy = Array.from({ length: 8 }, (_, index) =>
      backend.callTool({
        name: 'emit',
        arguments: { context_id: CONTEXT_A, content: { index } },
      }),
    )
    const independent = backend.callTool({
      name: 'emit',
      arguments: { context_id: CONTEXT_B, content: {} },
    })
    await independent
    expect(calls.some((call) => call.args['context_id'] === CONTEXT_B)).toBe(true)
    expect(calls.filter((call) => call.args['context_id'] === CONTEXT_A).length).toBeLessThan(8)
    await Promise.all(busy)
    await backend.close()
  })
})

describe('atribd request cancellation', () => {
  it('forwards cancellation to a read primitive and frees the route', async () => {
    let primitiveObservedAbort = false
    const backend = await createAtribdBackend({
      primitives: [
        [
          'reader',
          () => {
            const mcp = new McpServer({ name: 'abort-aware-reader', version: '0.0.0' })
            mcp.registerTool(
              'abortable_read',
              { description: 'Abort-aware read', inputSchema: {} },
              async (_args, extra) => {
                await new Promise<never>((_resolve, reject) => {
                  extra.signal.addEventListener(
                    'abort',
                    () => {
                      primitiveObservedAbort = true
                      reject(extra.signal.reason)
                    },
                    { once: true },
                  )
                })
              },
            )
            return { mcp }
          },
        ],
      ],
    })
    const controller = new AbortController()
    const call = backend.callTool(
      { name: 'abortable_read', arguments: {} },
      { signal: controller.signal },
    )
    await delay(5)
    controller.abort()
    await expect(call).rejects.toThrow(/abortable_read was cancelled/)
    await delay(10)
    expect(primitiveObservedAbort).toBe(true)
    expect(backend.diagnostics()).toMatchObject({
      active_tool_calls: 0,
      calls_cancelled: 1,
      calls_settled_after_cancel: 1,
    })
    await backend.close()
  })

  it('keeps a cancelled write settling and replays its eventual result', async () => {
    const { backend, calls } = await fakeToolBackend({ writeDelayMs: 35 })
    const controller = new AbortController()
    const request = {
      name: 'emit',
      arguments: { context_id: CONTEXT_A, content: { what: 'settle after cancel' } },
      _meta: { 'dev.atrib/idempotencyKey': 'cancelled-write-0001' },
    }
    const call = backend.callTool(request, { signal: controller.signal })
    await delay(5)
    controller.abort()
    await expect(call).rejects.toThrow(/emit was cancelled/)
    await delay(50)

    const replay = await backend.callTool(request)
    expect(replay.content).toEqual([{ type: 'text', text: JSON.stringify({ ok: true }) }])
    expect(calls).toHaveLength(1)
    expect(backend.diagnostics()).toMatchObject({
      active_tool_calls: 0,
      calls_cancelled: 1,
      calls_settled_after_cancel: 1,
      idempotency: { pending: 0, completed: 1 },
    })
    await backend.close()
  })

  it('routes a keyed write with a malformed context_id to the primitive schema', async () => {
    for (const name of ['ATRIB_CONTEXT_ID', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) {
      vi.stubEnv(name, '')
    }
    const { backend, calls } = await fakeToolBackend()
    const result = await backend.callTool({
      name: 'emit',
      arguments: { context_id: 'NOT-HEX', content: { what: 'malformed keyed write' } },
      _meta: { 'dev.atrib/idempotencyKey': 'malformed-context-write-0001' },
    })
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify({ ok: true }) }])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.args['context_id']).toBe('NOT-HEX')
    await backend.close()
    vi.unstubAllEnvs()
  })
})

/** Health once the first behavioral probe run has finished. */
async function settledHealth(healthEndpoint: string, timeoutMs = 20_000): Promise<unknown> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const body = (await (await fetch(healthEndpoint)).json()) as { status?: string }
    if (body.status !== 'starting' || Date.now() > deadline) return body
    await delay(100)
  }
}

/** A summarize primitive whose answers the test scripts, one per call. */
function scriptedSummarize(answers: (() => Promise<Record<string, unknown>>)[]) {
  let calls = 0
  return (): { mcp: McpServer } => {
    const mcp = new McpServer({ name: 'scripted-summarize', version: '0.0.0' })
    mcp.registerTool(
      'summarize',
      {
        description: 'Scripted summarize',
        inputSchema: {
          context_id: z.string().optional(),
          max_records: z.number().optional(),
        },
      },
      async () => {
        const answer = answers[Math.min(calls, answers.length - 1)]!
        calls += 1
        return { content: [{ type: 'text', text: JSON.stringify(await answer()) }] }
      },
    )
    return { mcp }
  }
}

const SUMMARIZE_PROBE_PASS = {
  narrative: null,
  records_summarized: 0,
  warnings: ['no records matched'],
}

describe('atribd behavioral probes after start', () => {
  it('waits for a probe call past its cap to finish before running the probe again', async () => {
    // The primitive ignores cancellation, as recall does while it loads its
    // content snapshot, so a rerun must not start a second copy alongside it.
    let running = 0
    let mostAtOnce = 0
    const backend = await createAtribdBackend({
      toolTimeoutMs: 50,
      probeRetryMs: 20,
      primitives: [
        [
          'summarize',
          scriptedSummarize([
            async () => {
              running += 1
              mostAtOnce = Math.max(mostAtOnce, running)
              await delay(300)
              running -= 1
              return SUMMARIZE_PROBE_PASS
            },
            async () => {
              running += 1
              mostAtOnce = Math.max(mostAtOnce, running)
              running -= 1
              return SUMMARIZE_PROBE_PASS
            },
          ]),
        ],
      ],
    })
    try {
      await vi.waitFor(() =>
        expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('fail'),
      )
      await vi.waitFor(
        () =>
          expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('pass'),
        { timeout: 2_000 },
      )
      expect(mostAtOnce).toBe(1)
    } finally {
      await backend.close()
    }
  })

  it('serves tool calls while the first probe run is still going', async () => {
    let releaseProbe!: () => void
    const probeHeld = new Promise<void>((resolveProbe) => {
      releaseProbe = resolveProbe
    })
    const backend = await createAtribdBackend({
      primitives: [
        [
          'summarize',
          scriptedSummarize([
            async () => {
              await probeHeld
              return SUMMARIZE_PROBE_PASS
            },
            async () => ({ narrative: 'served', records_summarized: 2, warnings: [] }),
          ]),
        ],
      ],
    })
    try {
      expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('pending')
      expect(runtimeContractsPending(backend.runtimeContracts())).toBe(true)
      expect(backend.runtimeContracts().behavioral_probe_runs?.running).toBe(true)
      const result = await backend.callTool({
        name: 'summarize',
        arguments: { context_id: 'a'.repeat(32) },
      })
      expect((result.content as { text: string }[])[0]!.text).toContain('served')
      releaseProbe()
      await vi.waitFor(() =>
        expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('pass'),
      )
      expect(runtimeContractsPending(backend.runtimeContracts())).toBe(false)
    } finally {
      releaseProbe()
      await backend.close()
    }
  })

  it('runs a failed probe again and clears the failure once it passes', async () => {
    const backend = await createAtribdBackend({
      probeRetryMs: 50,
      primitives: [
        [
          'summarize',
          scriptedSummarize([
            async () => ({ narrative: null, records_summarized: 1, warnings: [] }),
            async () => SUMMARIZE_PROBE_PASS,
          ]),
        ],
      ],
    })
    try {
      await vi.waitFor(() =>
        expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('fail'),
      )
      const failed = backend.runtimeContracts()
      expect(runtimeContractsDegraded(failed)).toBe(true)
      expect(failed.behavioral_probe_runs?.completed).toBe(1)
      expect(typeof failed.behavioral_probe_runs?.next_run_at).toBe('string')
      await vi.waitFor(() =>
        expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('pass'),
      )
      const passed = backend.runtimeContracts()
      expect(passed.behavioral_probe_runs?.completed).toBe(2)
      // recall is not mounted here, so its failure is final and schedules nothing.
      expect(passed.behavioral_probes['recall']?.status).toBe('fail')
      expect(passed.behavioral_probe_runs?.next_run_at).toBeUndefined()
    } finally {
      await backend.close()
    }
  })

  it('stops retrying probes once the backend closes', async () => {
    let probeCalls = 0
    const backend = await createAtribdBackend({
      probeRetryMs: 20,
      primitives: [
        [
          'summarize',
          scriptedSummarize([
            async () => {
              probeCalls += 1
              return { narrative: null, records_summarized: 1, warnings: [] }
            },
          ]),
        ],
      ],
    })
    await vi.waitFor(() =>
      expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('fail'),
    )
    await backend.close()
    const callsAtClose = probeCalls
    await delay(200)
    expect(probeCalls).toBe(callsAtClose)
  })

  it('closes while a probe run is in flight and keeps its pending state', async () => {
    const backend = await createAtribdBackend({
      primitives: [
        ['summarize', scriptedSummarize([() => new Promise<Record<string, unknown>>(() => {})])],
      ],
    })
    expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('pending')
    await backend.close()
    // The run that was in flight ended when the clients closed, and its
    // result was dropped rather than reported after close.
    expect(backend.runtimeContracts().behavioral_probes['summarize']?.status).toBe('pending')
    expect(backend.runtimeContracts().behavioral_probe_runs?.completed).toBe(0)
  })

  it('reports read probes as skipped when probes are off', async () => {
    let calls = 0
    const backend = await createAtribdBackend({
      behavioralProbes: false,
      primitives: [
        [
          'summarize',
          scriptedSummarize([
            async () => {
              calls += 1
              return SUMMARIZE_PROBE_PASS
            },
          ]),
        ],
      ],
    })
    try {
      await delay(50)
      expect(calls).toBe(0)
      const contracts = backend.runtimeContracts()
      expect(contracts.behavioral_probes['summarize']?.status).toBe('skipped')
      expect(runtimeContractsPending(contracts)).toBe(false)
    } finally {
      await backend.close()
    }
  })

  it('reports a failing gate while another probe is still pending', async () => {
    let releaseProbe!: () => void
    const probeHeld = new Promise<void>((resolveProbe) => {
      releaseProbe = resolveProbe
    })
    const backend = await createAtribdBackend({
      primitives: [
        [
          'summarize',
          scriptedSummarize([
            async () => {
              await probeHeld
              return SUMMARIZE_PROBE_PASS
            },
          ]),
        ],
      ],
    })
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      // recall is not mounted in this backend, so its failed gate is reported
      // even while summarize's first run is pending.
      const response = await fetch(host.healthEndpoint)
      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        status?: string
        report?: { behavioral_probes?: Record<string, { status?: string }> }
      }
      expect(body.status).toBe('degraded')
      expect(body.report?.behavioral_probes?.['summarize']?.status).toBe('pending')
      releaseProbe()
      await vi.waitFor(async () => {
        const settled = (await (await fetch(host.healthEndpoint)).json()) as {
          status?: string
          report?: { behavioral_probes?: Record<string, { status?: string }> }
        }
        expect(settled.status).toBe('degraded')
        expect(settled.report?.behavioral_probes?.['summarize']?.status).toBe('pass')
      })
    } finally {
      releaseProbe()
      await host.close()
    }
  })
})

describe('atribd health surface', () => {
  it('serves a minimal readiness projection without backend diagnostics', async () => {
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => fakeBackend() })
    try {
      const response = await fetch(host.readyEndpoint)
      expect(response.status).toBe(200)
      const ready = (await response.json()) as {
        status?: string
        report?: {
          daemon?: {
            ready_endpoint?: string
            event_loop_lag_ms?: { mean?: number; p95?: number; max?: number }
          }
          compatibility?: unknown
          tool_calls?: unknown
          primitive_contracts?: unknown
        }
      }
      expect(ready.status).toBe('ready')
      expect(ready.report?.daemon?.ready_endpoint).toBe(host.readyEndpoint)
      expect(ready.report?.daemon?.event_loop_lag_ms?.mean).toEqual(expect.any(Number))
      expect(ready.report?.compatibility).toBeDefined()
      expect(ready.report?.tool_calls).toBeUndefined()
      expect(ready.report?.primitive_contracts).toBeUndefined()
    } finally {
      await host.close()
    }
  })

  it('answers health while the shared backend is still mounting', async () => {
    let releaseBackend!: () => void
    const backendGate = new Promise<void>((resolveBackend) => {
      releaseBackend = resolveBackend
    })
    const host = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => {
        await backendGate
        return fakeBackend()
      },
    })
    try {
      const starting = await fetch(host.healthEndpoint)
      expect(starting.status).toBe(503)
      const startingPayload = (await starting.json()) as {
        status?: string
        report?: { daemon?: { backend?: string; tool_count?: number } }
      }
      expect(startingPayload.status).toBe('starting')
      expect(startingPayload.report?.daemon?.backend).toBe('starting')

      const readyStarting = await fetch(host.readyEndpoint)
      expect(readyStarting.status).toBe(503)
      expect((await readyStarting.json()).status).toBe('starting')

      releaseBackend()
      for (let i = 0; i < 20; i += 1) {
        const ready = await fetch(host.healthEndpoint)
        if (ready.ok) {
          const readyPayload = (await ready.json()) as {
            status?: string
            report?: { daemon?: { backend?: string } }
          }
          expect(readyPayload.status).toBe('healthy')
          expect(readyPayload.report?.daemon?.backend).toBe('shared')
          return
        }
        await delay(10)
      }
      throw new Error('backend did not report healthy')
    } finally {
      await host.close()
    }
  })

  it('reports the stateless daemon shape with request counters and no sessions block', async () => {
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => fakeBackend() })
    try {
      await postJson(host.endpoint, TOOLS_LIST_BODY, { 'mcp-session-id': 'stale' })
      const health = (await (await fetch(host.healthEndpoint)).json()) as {
        status?: string
        report?: Record<string, unknown> & {
          daemon?: {
            name?: string
            transport?: string
            transport_adapter?: string
            protocol_version?: string
          }
          profile?: { context_id_policy?: string; requires_explicit_context_id?: boolean }
          requests?: Record<string, number>
        }
      }
      expect(health.status).toBe('healthy')
      expect(health.report?.daemon?.name).toBe('atribd')
      expect(health.report?.daemon?.transport).toBe('streamable-http-stateless')
      expect(health.report?.daemon?.transport_adapter).toBe('v2-dual-era-per-request')
      expect(health.report?.daemon?.protocol_version).toBe('2026-07-28')
      expect(health.report?.profile?.context_id_policy).toBe('explicit-required')
      expect(health.report?.profile?.requires_explicit_context_id).toBe(true)
      expect(health.report?.requests?.served).toBe(1)
      expect(health.report?.requests?.legacy_session_header_ignored).toBe(1)
      expect(health.report?.sessions).toBeUndefined()
      expect(health.report?.primitive_contracts).toBeDefined()
      expect(health.report?.behavioral_probes).toBeDefined()
      expect(health.report?.recall_contract).toBeDefined()
    } finally {
      await host.close()
    }
  })

  it('degrades health when the recall content-index contract fails', async () => {
    const backend = {
      ...fakeBackend(),
      runtimeContracts: () => ({
        ...fakeRuntimeContracts(),
        recall_content: {
          status: 'fail' as const,
          package: '@atrib/recall',
          runtime_metadata_available: false,
          expected_coverage_version: 'coverage-v1',
          expected_content_index_version: 'content-index-v1',
          reason: '@atrib/recall does not export getAtribRecallRuntimeContract',
        },
      }),
    }
    const host = await bindAtribdHttpHost({ port: 0, backendFactory: async () => backend })
    try {
      const health = (await (await fetch(host.healthEndpoint)).json()) as {
        status?: string
        report?: { recall_contract?: { status?: string } }
      }
      expect(health.status).toBe('degraded')
      expect(health.report?.recall_contract?.status).toBe('fail')
    } finally {
      await host.close()
    }
  })

  it('degrades health after expected-modern traffic regresses to legacy', async () => {
    const host = await bindAtribdHttpHost({
      port: 0,
      expectedModernClient: true,
      compatibilityStateFile: false,
      backendFactory: async () => fakeBackend(),
    })
    try {
      const modern = await postJson(host.endpoint, modernRequest(40, 'tools/list'), {
        ...MODERN_HEADERS,
        'mcp-method': 'tools/list',
      })
      expect(modern.status).toBe(200)

      const legacy = await postJson(host.endpoint, TOOLS_LIST_BODY)
      expect(legacy.status).toBe(200)

      const health = (await (await fetch(host.healthEndpoint)).json()) as {
        status?: string
        report?: {
          compatibility?: {
            expected_modern?: boolean
            legacy_after_modern_requests?: number
          }
        }
      }
      expect(health.status).toBe('degraded')
      expect(health.report?.compatibility?.expected_modern).toBe(true)
      expect(health.report?.compatibility?.legacy_after_modern_requests).toBe(1)

      // Readiness reports whether the daemon serves, which a regression does
      // not change; the regression is in the report for whoever reads it.
      const ready = (await (await fetch(host.readyEndpoint)).json()) as {
        status?: string
        report?: { compatibility?: { regression?: { active?: boolean } } }
      }
      expect(ready.status).toBe('ready')
      expect(ready.report?.compatibility?.regression?.active).toBe(true)
    } finally {
      await host.close()
    }
  })

  it('cancels timed-out read primitives and releases the routed request', async () => {
    let primitiveObservedAbort = false
    const backend = await createAtribdBackend({
      toolTimeoutMs: 25,
      primitives: [
        [
          'slow',
          () => {
            const mcp = new McpServer({ name: 'slow-primitive', version: '0.0.0' })
            mcp.registerTool(
              'slow_tool',
              {
                description: 'Slow test tool',
                inputSchema: {},
              },
              async (_args, extra) => {
                await new Promise<never>((_resolve, reject) => {
                  extra.signal.addEventListener(
                    'abort',
                    () => {
                      primitiveObservedAbort = true
                      reject(extra.signal.reason)
                    },
                    { once: true },
                  )
                })
              },
            )
            return { mcp }
          },
        ],
      ],
    })
    const host = await bindAtribdHttpHost({
      port: 0,
      backendFactory: async () => backend,
      toolTimeoutMs: 25,
    })
    let client: Client | undefined
    try {
      client = await connectHttpClient(host.endpoint, 'atribd-timeout-test')
      await expect(client.callTool({ name: 'slow_tool', arguments: {} })).rejects.toThrow(
        /slow_tool timed out after 25ms/,
      )
      await delay(10)
      const health = (await (await fetch(host.healthEndpoint)).json()) as {
        status?: string
        report?: { tool_calls?: AtribdDiagnostics }
      }
      expect(primitiveObservedAbort).toBe(true)
      expect(health.status).toBe('degraded')
      expect(health.report?.tool_calls?.calls_timed_out).toBe(1)
      expect(health.report?.tool_calls?.calls_settled_after_timeout).toBe(1)
      expect(health.report?.tool_calls?.active_tool_calls).toBe(0)
      expect(health.report?.tool_calls?.recent_tool_calls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool: 'slow_tool', outcome: 'timed_out' }),
          expect.objectContaining({ tool: 'slow_tool', outcome: 'settled_after_timeout' }),
        ]),
      )
    } finally {
      await client?.close().catch(() => {})
      await host.close()
    }
  })
})

describe('atribd real primitive mounts', () => {
  it(
    'lists every cognitive primitive tool from one stdio process',
    { timeout: 30_000 },
    async () => {
      const transport = new ModernStdioClientTransport({
        command: 'node',
        args: [BINARY],
        env: processEnvWith({ ATRIB_RECORD_FILE: recordFile }),
        stderr: 'pipe',
      })
      const client = new ModernClient(
        { name: 'atribd-v2-stdio-test', version: '0.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      )
      try {
        await client.connect(transport)
        expect(client.getProtocolEra()).toBe('modern')
        expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
        const listed = await client.listTools()
        expect(listed.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
      } finally {
        await client.close().catch(() => {})
      }
    },
  )

  it(
    'serves the seventeen-tool alias union over stateless HTTP with passing contracts',
    { timeout: 30_000 },
    async () => {
      const host = await startHttpHostProcess({
        ATRIB_AGENT: 'test-agent',
        ATRIB_RECORD_FILE: recordFile,
      })
      try {
        const health = (await settledHealth(host.healthEndpoint)) as {
          status?: string
          report?: {
            daemon?: { tool_count?: number; mounted_primitive_count?: number }
            primitive_contracts?: Record<string, { status?: string }>
            behavioral_probes?: Record<string, { status?: string }>
            recall_contract?: { status?: string }
          }
        }
        expect(health.status).toBe('healthy')
        expect(health.report?.daemon?.mounted_primitive_count).toBe(3)
        expect(health.report?.daemon?.tool_count).toBe(EXPECTED_TOOL_NAMES.length)
        expect(health.report?.recall_contract?.status).toBe('pass')
        for (const primitive of ['recall', 'summarize']) {
          expect(health.report?.behavioral_probes?.[primitive]?.status).toBe('pass')
        }
        expect(health.report?.behavioral_probes?.['attest']?.status).toBe('skipped')

        const response = await postJson(host.endpoint, TOOLS_LIST_BODY)
        const payload = (await response.json()) as {
          result?: { tools?: { name: string }[]; ttlMs?: number; cacheScope?: string }
        }
        expect(payload.result?.tools?.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
        expect(typeof payload.result?.ttlMs).toBe('number')
        expect(payload.result?.cacheScope).toBe('private')
      } finally {
        await host.close()
      }
    },
  )

  it(
    'keeps health independent from a valid record using the old fixed probe context',
    { timeout: 30_000 },
    async () => {
      writeFileSync(recordFile, fixedHealthProbeCollisionRecord())
      const host = await startHttpHostProcess({
        ATRIB_AGENT: 'test-agent',
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_RECORDS_DIR: tmp,
        ATRIB_SUMMARIZE_API_KEY: 'health-probe-test-key',
      })
      try {
        const health = (await settledHealth(host.healthEndpoint)) as {
          status?: string
          report?: { behavioral_probes?: Record<string, { status?: string }> }
        }
        expect(health.status).toBe('healthy')
        expect(health.report?.behavioral_probes?.['summarize']?.status).toBe('pass')
      } finally {
        await host.close()
      }
    },
  )

  it(
    'returns a negotiated dev.atrib/attribution record receipt on a native v2 call',
    { timeout: 30_000 },
    async () => {
      const host = await startHttpHostProcess({
        ATRIB_AGENT: 'test-agent',
        ATRIB_PRIVATE_KEY: TEST_PRIVATE_KEY,
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_MIRROR_FILE: recordFile,
      })
      try {
        const requestMeta = {
          ...modernMeta(),
          'io.modelcontextprotocol/clientCapabilities': {
            extensions: {
              'dev.atrib/attribution': {
                version: '0.1',
                accept: ['record'],
              },
            },
          },
        }
        const response = await postJson(
          host.endpoint,
          toolsCallBody(
            31,
            'emit',
            {
              context_id: 'e'.repeat(32),
              event_type: 'observation',
              content: { what: 'native v2 receipt proof' },
            },
            requestMeta,
          ),
          { ...MODERN_HEADERS, 'mcp-method': 'tools/call', 'mcp-name': 'emit' },
        )
        expect(response.status).toBe(200)
        const payload = (await response.json()) as {
          result?: {
            _meta?: {
              'dev.atrib/attribution'?: {
                token?: string
                receipt?: { context_id?: string; record_hash?: string }
                record?: { context_id?: string; signature?: string }
              }
            }
          }
        }
        const attribution = payload.result?._meta?.['dev.atrib/attribution']
        expect(attribution, JSON.stringify(payload)).toBeDefined()
        expect(attribution?.token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
        expect(attribution?.receipt?.context_id).toBe('e'.repeat(32))
        expect(attribution?.receipt?.record_hash).toMatch(/^sha256:[0-9a-f]{64}$/)
        expect(attribution?.record?.context_id).toBe('e'.repeat(32))
        expect(attribution?.record?.signature).toMatch(/^[A-Za-z0-9_-]+$/)
      } finally {
        await host.close()
      }
    },
  )

  it('proxies stdio clients into the stateless HTTP daemon', { timeout: 30_000 }, async () => {
    const host = await startHttpHostProcess({
      ATRIB_AGENT: 'test-agent',
      ATRIB_RECORD_FILE: recordFile,
    })
    try {
      const transport = new ModernStdioClientTransport({
        command: 'node',
        args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', host.endpoint],
        env: processEnvWith({ ATRIB_RECORD_FILE: recordFile }),
        stderr: 'pipe',
      })
      const client = new ModernClient(
        { name: 'atribd-v2-proxy-test', version: '0.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      )
      try {
        await client.connect(transport)
        expect(client.getProtocolEra()).toBe('modern')
        expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
        const listed = await client.listTools()
        expect(listed.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
        const result = await client.callTool({
          name: 'recall_my_attribution_history',
          arguments: { compact: true },
        })
        const payload = JSON.parse(
          (result as { content: { text: string }[] }).content[0]!.text,
        ) as { total: number; returned: number }
        expect(payload.total).toBe(0)
        expect(payload.returned).toBe(0)
      } finally {
        await client.close().catch(() => {})
      }
    } finally {
      await host.close()
    }
  })

  it(
    'forwards the proxy child session context on writes to a strict daemon',
    { timeout: 30_000 },
    async () => {
      const host = await startHttpHostProcess({
        HOME: tmp,
        ATRIB_AGENT: 'test-agent',
        ATRIBD_AMBIENT_CONTEXT: '',
        ATRIB_PRIVATE_KEY: TEST_PRIVATE_KEY,
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_MIRROR_FILE: recordFile,
      })
      // The proxy child's parent here is this test process. Its D083
      // per-parent-PID file and the profile file both name other sessions;
      // the proxy must forward only the session named in its own environment.
      mkdirSync(join(tmp, '.claude', 'state'), { recursive: true })
      writeFileSync(
        join(tmp, '.claude', 'state', `active-session-id-${process.pid}`),
        'd'.repeat(32),
      )
      writeFileSync(join(tmp, '.claude', 'state', 'active-session-id-test-agent'), 'c'.repeat(32))
      try {
        const strict = await postJson(
          host.endpoint,
          toolsCallBody(
            1,
            'emit',
            { event_type: 'observation', content: { what: 'direct' } },
            modernMeta(),
          ),
          { ...MODERN_HEADERS, 'mcp-method': 'tools/call', 'mcp-name': 'emit' },
        )
        const strictPayload = (await strict.json()) as { result?: { isError?: boolean } }
        expect(strictPayload.result?.isError, JSON.stringify(strictPayload)).toBe(true)

        const transport = new ModernStdioClientTransport({
          command: 'node',
          args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', host.endpoint],
          env: processEnvWith({
            HOME: tmp,
            ATRIB_AGENT: 'test-agent',
            ATRIB_CONTEXT_ID: '',
            CLAUDE_CODE_SESSION_ID: '93F57455-11C0-4A1F-AB9C-A59BCFC54129',
            CODEX_THREAD_ID: '',
          }),
          stderr: 'pipe',
        })
        const client = new ModernClient(
          { name: 'atribd-v2-proxy-context-test', version: '0.0.0' },
          { versionNegotiation: { mode: { pin: '2026-07-28' } } },
        )
        try {
          await client.connect(transport)
          const result = (await client.callTool({
            name: 'emit',
            arguments: { event_type: 'observation', content: { what: 'proxy session write' } },
          })) as { isError?: boolean; content: { text: string }[] }
          expect(result.isError, result.content[0]?.text).not.toBe(true)
          const records = readFileSync(recordFile, 'utf8').split('\n').filter(Boolean)
          expect(records).toHaveLength(1)
          const mirrored = JSON.parse(records[0]!) as { record?: { context_id?: string } }
          expect(mirrored.record?.context_id).toBe('93f5745511c04a1fab9ca59bcfc54129')
        } finally {
          await client.close().catch(() => {})
        }

        // Without a session in its environment the proxy forwards nothing,
        // even though the active-session files exist, and the strict daemon
        // refuses the write.
        const bareTransport = new ModernStdioClientTransport({
          command: 'node',
          args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', host.endpoint],
          env: processEnvWith({
            HOME: tmp,
            ATRIB_AGENT: 'test-agent',
            ATRIB_CONTEXT_ID: '',
            CLAUDE_CODE_SESSION_ID: '',
            CODEX_THREAD_ID: '',
          }),
          stderr: 'pipe',
        })
        const bareClient = new ModernClient(
          { name: 'atribd-v2-proxy-no-session-test', version: '0.0.0' },
          { versionNegotiation: { mode: { pin: '2026-07-28' } } },
        )
        try {
          await bareClient.connect(bareTransport)
          const refused = (await bareClient.callTool({
            name: 'emit',
            arguments: { event_type: 'observation', content: { what: 'proxy without session' } },
          })) as { isError?: boolean; content: { text: string }[] }
          expect(refused.isError, refused.content[0]?.text).toBe(true)
          expect(readFileSync(recordFile, 'utf8').split('\n').filter(Boolean)).toHaveLength(1)
        } finally {
          await bareClient.close().catch(() => {})
        }
      } finally {
        await host.close()
      }
    },
  )
})

interface ProxyExit {
  code: number | null
  elapsedMs: number
  stderr: string
  stdout: string
}

/**
 * Spawn the proxy with an open stdin (as an MCP client would) and resolve
 * when it exits on its own. Fails the test if it outlives `limitMs`.
 */
function runProxyUntilExit(
  endpoint: string,
  extraArgs: string[],
  limitMs: number,
  drive?: (child: ChildProcessWithoutNullStreams) => void,
) {
  return new Promise<ProxyExit>((resolveExit, rejectExit) => {
    const startedAt = Date.now()
    const child = spawn(
      'node',
      [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint, ...extraArgs],
      { env: processEnvWith({}), stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stderr = ''
    let stdout = ''
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    drive?.(child)
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectExit(new Error(`proxy did not exit within ${limitMs}ms. stderr=${stderr}`))
    }, limitMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolveExit({ code, elapsedMs: Date.now() - startedAt, stderr, stdout })
    })
  })
}

describe('atribd stdio proxy startup retry', () => {
  it('classifies connection-level failures as retryable and HTTP answers as final', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
      code: 'ECONNREFUSED',
    })
    const fetchFailed = new TypeError('fetch failed', { cause: refused })
    const sdkWrapped = Object.assign(
      new Error('Version negotiation probe failed: fetch failed', { cause: fetchFailed }),
      { code: 'ERA_NEGOTIATION_FAILED' },
    )
    expect(isUpstreamConnectionError(sdkWrapped)).toBe(true)
    expect(isUpstreamConnectionError(fetchFailed)).toBe(true)
    expect(
      isUpstreamConnectionError(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })),
    ).toBe(true)
    expect(
      isUpstreamConnectionError(
        new Error('Connection closed during the version negotiation probe'),
      ),
    ).toBe(true)

    const forbidden = Object.assign(new Error('the server denied access (HTTP 403)'), {
      code: 'CLIENT_HTTP_FORBIDDEN',
      status: 403,
    })
    expect(isUpstreamConnectionError(forbidden)).toBe(false)
    const serverError = Object.assign(new Error('probe answered with HTTP 503'), {
      code: 'ERA_NEGOTIATION_FAILED',
      status: 503,
    })
    expect(isUpstreamConnectionError(serverError)).toBe(false)
    expect(
      isUpstreamConnectionError(
        Object.assign(new Error('Version negotiation probe failed: unusable reply'), {
          code: 'ERA_NEGOTIATION_FAILED',
        }),
      ),
    ).toBe(false)
    expect(isUpstreamConnectionError('fetch failed')).toBe(false)
  })

  it(
    'answers initialize while the daemon is down and serves tools once it starts',
    { timeout: 60_000 },
    async () => {
      const port = await freeTcpPort()
      const endpoint = `http://127.0.0.1:${port}/mcp`
      const transport = new ModernStdioClientTransport({
        command: 'node',
        args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint],
        env: processEnvWith({ ATRIB_RECORD_FILE: recordFile }),
        stderr: 'pipe',
      })
      let proxyStderr = ''
      transport.stderr?.on('data', (chunk: Buffer) => {
        proxyStderr += chunk.toString('utf8')
      })
      const client = new ModernClient(
        { name: 'atribd-v2-proxy-retry-test', version: '0.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      )
      let host: HttpHostProcess | undefined
      try {
        // Nothing listens on the port yet, as at login before launchd starts
        // the daemon. The proxy still completes the client handshake.
        await client.connect(transport)
        expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28')
        const listing = client.listTools()
        await delay(1_000)
        host = await startHttpHostProcess(
          { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
          ['--port', String(port)],
        )
        const listed = await listing
        expect(listed.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
        const result = await client.callTool({
          name: 'recall_my_attribution_history',
          arguments: { compact: true },
        })
        const payload = JSON.parse(
          (result as { content: { text: string }[] }).content[0]!.text,
        ) as { total: number }
        expect(payload.total).toBe(0)
        expect(proxyStderr).toMatch(/is not reachable yet .*fetch failed.*retrying/)
        expect(proxyStderr).toMatch(/connected to .* after \d+ attempts/)
      } finally {
        await client.close().catch(() => {})
        await host?.close()
      }
    },
  )

  it(
    'answers tools/list from the last tool list while the daemon is down, then calls through',
    { timeout: 90_000 },
    async () => {
      const port = await freeTcpPort()
      const endpoint = `http://127.0.0.1:${port}/mcp`
      const cacheFile = join(tmp, 'proxy-tools.json')
      const spawnClient = async (name: string) => {
        const transport = new ModernStdioClientTransport({
          command: 'node',
          args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint],
          env: processEnvWith({
            ATRIB_RECORD_FILE: recordFile,
            ATRIBD_PROXY_TOOLS_CACHE: cacheFile,
          }),
          stderr: 'pipe',
        })
        const client = new ModernClient(
          { name, version: '0.0.0' },
          { versionNegotiation: { mode: { pin: '2026-07-28' } } },
        )
        await client.connect(transport)
        return client
      }

      // A first start with the daemon up leaves its tool list behind.
      let host: HttpHostProcess | undefined = await startHttpHostProcess(
        { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
        ['--port', String(port)],
      )
      const first = await spawnClient('atribd-proxy-cache-first')
      try {
        await first.listTools()
      } finally {
        await first.close().catch(() => {})
        await host.close()
        host = undefined
      }
      const kept = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
        endpoint: string
        fetched_at: string
        tools: { name: string }[]
      }
      expect(kept.endpoint).toBe(endpoint)
      expect(Date.now() - Date.parse(kept.fetched_at)).toBeLessThan(60_000)
      expect(kept.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)

      // The next start, with the daemon down, lists the tools at once.
      const second = await spawnClient('atribd-proxy-cache-second')
      try {
        const startedAt = Date.now()
        const listed = await second.listTools()
        expect(Date.now() - startedAt).toBeLessThan(5_000)
        expect(listed.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
        // A call waits for the daemon and goes through once it is up.
        const call = second.callTool({
          name: 'recall_my_attribution_history',
          arguments: { compact: true },
        })
        await delay(1_000)
        host = await startHttpHostProcess(
          { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
          ['--port', String(port)],
        )
        const result = await call
        const payload = JSON.parse(
          (result as { content: { text: string }[] }).content[0]!.text,
        ) as {
          total: number
        }
        expect(payload.total).toBe(0)
        // The same list from the daemon is not written again.
        const after = JSON.parse(readFileSync(cacheFile, 'utf8')) as { fetched_at: string }
        expect(after.fetched_at).toBe(kept.fetched_at)
      } finally {
        await second.close().catch(() => {})
        await host?.close()
      }
    },
  )

  it(
    'ignores a cached list that is too old, future-dated, for another endpoint, or one a client would reject',
    { timeout: 30_000 },
    async () => {
      const port = await freeTcpPort()
      const endpoint = `http://127.0.0.1:${port}/mcp`
      const cacheFile = join(tmp, 'proxy-tools.json')
      const day = 24 * 60 * 60 * 1000
      const caches = [
        {
          fetched_at: new Date(Date.now() - 40 * day).toISOString(),
          tools: [{ name: 'old_tool', inputSchema: { type: 'object' } }],
        },
        {
          fetched_at: new Date().toISOString(),
          tools: [{ name: 'bad_tool', inputSchema: 'not a schema' }],
        },
        { tools: [{ name: 'undated_tool', inputSchema: { type: 'object' } }] },
        {
          fetched_at: new Date(Date.now() + 2 * day).toISOString(),
          tools: [{ name: 'future_tool', inputSchema: { type: 'object' } }],
        },
        {
          endpoint: `http://127.0.0.1:${port}/other`,
          fetched_at: new Date().toISOString(),
          tools: [{ name: 'elsewhere_tool', inputSchema: { type: 'object' } }],
        },
      ]
      for (const cache of caches) {
        writeFileSync(
          cacheFile,
          JSON.stringify({ schema: 'atribd.proxy-tools.v1', endpoint, ...cache }),
        )
        const transport = new LegacyStdioClientTransport({
          command: 'node',
          args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint],
          env: processEnvWith({
            ATRIB_RECORD_FILE: recordFile,
            ATRIBD_PROXY_TOOLS_CACHE: cacheFile,
            ATRIBD_PROXY_UPSTREAM_WAIT_MS: '500',
          }),
          stderr: 'pipe',
        })
        const client = new Client({ name: 'atribd-proxy-cache-ignored', version: '0.0.0' })
        try {
          await client.connect(transport)
          // With no usable cache, tools/list waits for the daemon and errors.
          await expect(client.listTools()).rejects.toThrow(/has not answered/)
        } finally {
          await client.close().catch(() => {})
        }
      }
    },
  )

  it(
    'answers a held call with an error after the wait and connects once the daemon is up',
    { timeout: 60_000 },
    async () => {
      const port = await freeTcpPort()
      const endpoint = `http://127.0.0.1:${port}/mcp`
      const transport = new LegacyStdioClientTransport({
        command: 'node',
        args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint],
        env: processEnvWith({
          ATRIB_RECORD_FILE: recordFile,
          ATRIBD_PROXY_UPSTREAM_WAIT_MS: '500',
        }),
        stderr: 'pipe',
      })
      const client = new Client({ name: 'atribd-proxy-held-call', version: '0.0.0' })
      let host: HttpHostProcess | undefined
      try {
        await client.connect(transport)
        const call = { name: 'recall_my_attribution_history', arguments: { compact: true } }
        await expect(client.callTool(call)).rejects.toThrow(/still retrying/)
        host = await startHttpHostProcess(
          { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
          ['--port', String(port)],
        )
        // Retrying went on, so a later call reaches the daemon.
        let result: unknown
        for (let tries = 0; tries < 20 && result === undefined; tries++) {
          result = await client.callTool(call).catch(async () => {
            await delay(250)
            return undefined
          })
        }
        const payload = JSON.parse(
          (result as { content: { text: string }[] }).content[0]!.text,
        ) as {
          total: number
        }
        expect(payload.total).toBe(0)
      } finally {
        await client.close().catch(() => {})
        await host?.close()
      }
    },
  )

  it(
    "tells a legacy client when the daemon's tools differ from the cached list it served",
    { timeout: 60_000 },
    async () => {
      const port = await freeTcpPort()
      const endpoint = `http://127.0.0.1:${port}/mcp`
      const cacheFile = join(tmp, 'proxy-tools.json')
      writeFileSync(
        cacheFile,
        JSON.stringify({
          schema: 'atribd.proxy-tools.v1',
          endpoint,
          fetched_at: new Date().toISOString(),
          tools: [{ name: 'old_tool', inputSchema: { type: 'object' } }],
        }),
      )
      // Claude Desktop negotiates the legacy era with this proxy, where the
      // server pushes list_changed on stdio.
      const transport = new LegacyStdioClientTransport({
        command: 'node',
        args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint],
        env: processEnvWith({ ATRIB_RECORD_FILE: recordFile, ATRIBD_PROXY_TOOLS_CACHE: cacheFile }),
        stderr: 'pipe',
      })
      const client = new Client({ name: 'atribd-proxy-cache-changed', version: '0.0.0' })
      let host: HttpHostProcess | undefined
      try {
        let changed!: () => void
        const heard = new Promise<void>((resolveHeard) => {
          changed = resolveHeard
        })
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => changed())
        await client.connect(transport)
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['old_tool'])
        host = await startHttpHostProcess(
          { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
          ['--port', String(port)],
        )
        await heard
        expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
          EXPECTED_TOOL_NAMES,
        )
      } finally {
        await client.close().catch(() => {})
        await host?.close()
      }
    },
  )

  it(
    'logs a cache answer once and sends no list_changed when the daemon has the same tools',
    { timeout: 60_000 },
    async () => {
      const port = await freeTcpPort()
      const endpoint = `http://127.0.0.1:${port}/mcp`
      const cacheFile = join(tmp, 'proxy-tools.json')
      const spawnLegacy = (name: string) => {
        const transport = new LegacyStdioClientTransport({
          command: 'node',
          args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint],
          env: processEnvWith({
            ATRIB_RECORD_FILE: recordFile,
            ATRIBD_PROXY_TOOLS_CACHE: cacheFile,
          }),
          stderr: 'pipe',
        })
        let stderr = ''
        transport.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        return {
          transport,
          client: new Client({ name, version: '0.0.0' }),
          stderr: () => stderr,
        }
      }

      // Leave the daemon's real tool list in the cache.
      let host: HttpHostProcess | undefined = await startHttpHostProcess(
        { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
        ['--port', String(port)],
      )
      const first = spawnLegacy('atribd-proxy-cache-same-first')
      try {
        await first.client.connect(first.transport)
        await first.client.listTools()
      } finally {
        await first.client.close().catch(() => {})
        await host.close()
        host = undefined
      }

      const second = spawnLegacy('atribd-proxy-cache-same-second')
      let notified = 0
      second.client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        notified += 1
      })
      try {
        await second.client.connect(second.transport)
        await second.client.listTools()
        await second.client.listTools()
        host = await startHttpHostProcess(
          { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
          ['--port', String(port)],
        )
        await second.client.callTool({
          name: 'recall_my_attribution_history',
          arguments: { compact: true },
        })
        // list_changed would go out when the connection lands, before the
        // call's own answer; the pause only leaves room for a late one.
        await delay(500)
        expect(notified).toBe(0)
        const answered = second
          .stderr()
          .match(/answered tools\/list from .* while .* is not reachable/g)
        expect(answered).toHaveLength(1)
        expect(second.stderr()).toContain(cacheFile)
      } finally {
        await second.client.close().catch(() => {})
        await host?.close()
      }
    },
  )

  it(
    'retries an attempt that times out against a daemon that never answers',
    {
      timeout: 60_000,
    },
    async () => {
      const port = await freeTcpPort()
      const endpoint = `http://127.0.0.1:${port}/mcp`
      // A listener that accepts connections and never answers, as a daemon
      // still busy loading its modules can.
      const held = new Set<Socket>()
      const stall = createServer((socket) => {
        socket.on('error', () => {})
        held.add(socket)
      })
      await new Promise<void>((resolveListen) => stall.listen(port, '127.0.0.1', resolveListen))
      const lines: string[] = []
      const proxy = startAtribdHttpProxyRuntime(endpoint, {
        connectRetryMs: 30_000,
        connectAttemptMaxMs: 300,
        toolsCacheFile: false,
        log: (line) => lines.push(line),
      })
      let host: HttpHostProcess | undefined
      try {
        await delay(1_000)
        await new Promise<void>((resolveClose) => {
          for (const socket of held) socket.destroy()
          stall.close(() => resolveClose())
        })
        host = await startHttpHostProcess(
          { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
          ['--port', String(port)],
        )
        await proxy.ready
        expect(lines.join('\n')).toMatch(
          /not reachable yet \(atribd: no answer from .* within 300ms\)/,
        )
        expect(lines.join('\n')).toMatch(/connected to .* after \d+ attempts/)
      } finally {
        for (const socket of held) socket.destroy()
        stall.close()
        await proxy.close()
        await host?.close()
      }
    },
  )

  it('logs a tool-list cache it cannot write', { timeout: 60_000 }, async () => {
    const port = await freeTcpPort()
    const endpoint = `http://127.0.0.1:${port}/mcp`
    // A regular file where the cache directory should be makes the write fail.
    const blocker = join(tmp, 'not-a-directory')
    writeFileSync(blocker, '')
    const host = await startHttpHostProcess(
      { ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile },
      ['--port', String(port)],
    )
    const lines: string[] = []
    const proxy = startAtribdHttpProxyRuntime(endpoint, {
      toolsCacheFile: join(blocker, 'tools.json'),
      log: (line) => lines.push(line),
    })
    try {
      await proxy.ready
      expect(lines.join('\n')).toMatch(/could not write the tool-list cache .*not-a-directory/)
    } finally {
      await proxy.close()
      await host.close()
    }
  })

  it(
    'exits non-zero with the connect error once the retry budget is spent',
    { timeout: 30_000 },
    async () => {
      const port = await freeTcpPort()
      const exit = await runProxyUntilExit(
        `http://127.0.0.1:${port}/mcp`,
        ['--connect-retry-ms', '2000'],
        15_000,
      )
      expect(exit.code).toBe(1)
      expect(exit.elapsedMs).toBeGreaterThanOrEqual(2_000)
      expect(exit.stderr).toContain('retrying for up to 2000ms')
      expect(exit.stderr).toMatch(/gave up on .* after \d+ attempts/)
      expect(exit.stderr).toContain(
        'atribd: fatal SdkError: Version negotiation probe failed: fetch failed',
      )
    },
  )

  it('exits at once without retrying when the budget is 0', { timeout: 30_000 }, async () => {
    const port = await freeTcpPort()
    const exit = await runProxyUntilExit(
      `http://127.0.0.1:${port}/mcp`,
      ['--connect-retry-ms', '0'],
      15_000,
    )
    expect(exit.code).toBe(1)
    expect(exit.elapsedMs).toBeLessThan(10_000)
    expect(exit.stderr).not.toContain('retrying')
    expect(exit.stderr).toContain(
      'atribd: fatal SdkError: Version negotiation probe failed: fetch failed',
    )
  })

  it(
    'does not retry when the endpoint answers with an HTTP error',
    { timeout: 30_000 },
    async () => {
      let requests = 0
      const server = createHttpServer((_req, res) => {
        requests += 1
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('forbidden')
      })
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('no test server port')
      try {
        // A large budget: a retry would keep the proxy alive far past the limit.
        const exit = await runProxyUntilExit(
          `http://127.0.0.1:${address.port}/mcp`,
          ['--connect-retry-ms', '60000'],
          10_000,
        )
        expect(exit.code).toBe(1)
        expect(exit.stderr).not.toContain('retrying')
        expect(exit.stderr).toContain('HTTP 403')
        expect(requests).toBe(1)
      } finally {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      }
    },
  )
})

const PROXY_INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'atribd-proxy-retry-test', version: '0.0.0' },
  },
}

function sendJsonRpc(child: ChildProcessWithoutNullStreams, messages: object[]): void {
  for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`)
}

function jsonRpcLines(stdout: string): { id?: unknown; result?: unknown; error?: unknown }[] {
  return stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { id?: unknown; result?: unknown; error?: unknown })
}

describe('atribd stdio proxy shutdown and give-up paths', () => {
  it(
    'answers held requests with an error before exiting when the budget is spent',
    { timeout: 30_000 },
    async () => {
      const port = await freeTcpPort()
      const exit = await runProxyUntilExit(
        `http://127.0.0.1:${port}/mcp`,
        ['--connect-retry-ms', '1500'],
        15_000,
        (child) => {
          sendJsonRpc(child, [
            PROXY_INITIALIZE,
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
            {
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: { name: 'recall', arguments: {} },
            },
          ])
        },
      )
      expect(exit.code).toBe(1)
      const lines = jsonRpcLines(exit.stdout)
      expect(lines.find((line) => line.id === 1)?.result).toBeDefined()
      expect(lines.find((line) => line.id === 2)?.error).toBeDefined()
      expect(lines.find((line) => line.id === 3)?.error).toBeDefined()
      expect(exit.stderr).toContain('atribd: fatal')
    },
  )

  it('stops retrying and exits 0 when the client closes stdin', { timeout: 30_000 }, async () => {
    const port = await freeTcpPort()
    const exit = await runProxyUntilExit(
      `http://127.0.0.1:${port}/mcp`,
      ['--connect-retry-ms', '60000'],
      15_000,
      (child) => {
        sendJsonRpc(child, [PROXY_INITIALIZE])
        // Close once the first attempt has failed and the retry has begun.
        child.stderr.once('data', () => child.stdin.end())
      },
    )
    expect(exit.code).toBe(0)
    expect(exit.elapsedMs).toBeLessThan(10_000)
    expect(exit.stderr).toContain('retrying for up to 60000ms')
    expect(exit.stderr).not.toContain('atribd: fatal')
  })

  it('stops retrying and exits 0 on SIGTERM', { timeout: 30_000 }, async () => {
    const port = await freeTcpPort()
    const exit = await runProxyUntilExit(
      `http://127.0.0.1:${port}/mcp`,
      ['--connect-retry-ms', '60000'],
      15_000,
      (child) => {
        child.stderr.once('data', () => {
          setTimeout(() => child.kill('SIGTERM'), 500)
        })
      },
    )
    expect(exit.code).toBe(0)
    expect(exit.elapsedMs).toBeLessThan(10_000)
    expect(exit.stderr).not.toContain('atribd: fatal')
  })

  it(
    'drops a held tools/call the client cancels before the daemon is up',
    { timeout: 60_000 },
    async () => {
      const port = await freeTcpPort()
      let host: HttpHostProcess | undefined
      let hostStarted: Promise<void> | undefined
      const exit = await runProxyUntilExit(
        `http://127.0.0.1:${port}/mcp`,
        ['--connect-retry-ms', '30000'],
        45_000,
        (child) => {
          const emit = (id: number, which: string) => ({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: {
              name: 'emit',
              arguments: { event_type: 'observation', context_id: CONTEXT_A, content: { which } },
            },
          })
          sendJsonRpc(child, [
            PROXY_INITIALIZE,
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            emit(3, 'cancelled-write'),
            { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } },
            emit(5, 'kept-write'),
          ])
          hostStarted = delay(1_000).then(async () => {
            host = await startHttpHostProcess(
              {
                HOME: tmp,
                ATRIB_AGENT: 'test-agent',
                ATRIB_PRIVATE_KEY: TEST_PRIVATE_KEY,
                ATRIB_SIGNER_SOCK: '',
                ATRIB_SIGNER_PUBKEY: '',
                ATRIB_RECORD_FILE: recordFile,
                ATRIB_MIRROR_FILE: recordFile,
              },
              ['--port', String(port)],
            )
          })
          let seen = ''
          child.stdout.on('data', (chunk: Buffer) => {
            seen += chunk.toString('utf8')
            if (jsonRpcLines(seen).some((line) => line.id === 5)) child.stdin.end()
          })
        },
      )
      try {
        await hostStarted
        expect(exit.code).toBe(0)
        const lines = jsonRpcLines(exit.stdout)
        expect(lines.find((line) => line.id === 5)?.result).toBeDefined()
        expect(lines.some((line) => line.id === 3)).toBe(false)
        const records = readFileSync(recordFile, 'utf8')
        expect(records).toContain('kept-write')
        expect(records).not.toContain('cancelled-write')
      } finally {
        await host?.close()
      }
    },
  )

  it('gives up on an endpoint that accepts and never answers', { timeout: 30_000 }, async () => {
    const sockets = new Set<Socket>()
    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('error', () => {})
    })
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no test server port')
    try {
      const exit = await runProxyUntilExit(
        `http://127.0.0.1:${address.port}/mcp`,
        ['--connect-retry-ms', '1000'],
        20_000,
      )
      expect(exit.code).toBe(1)
      // One attempt gets at least five seconds, then the proxy gives up.
      expect(exit.elapsedMs).toBeGreaterThanOrEqual(4_500)
      expect(exit.elapsedMs).toBeLessThan(15_000)
      expect(exit.stderr).toMatch(/no answer from .* within 5000ms/)
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  })
})

describe('atribd process replacement', () => {
  it(
    'recovers discovery, reads, writes, receipts, and retries without session repair',
    { timeout: 90_000 },
    async () => {
      const port = await freeTcpPort()
      const contextId = '9'.repeat(32)
      const idempotencyKey = 'process-replacement-write-0001'
      const env = {
        HOME: tmp,
        NODE_ENV: 'production',
        ATRIB_AGENT: 'resilience-test',
        ATRIBD_IDEMPOTENCY_STATE_FILE: join(tmp, 'idempotency.json'),
        ATRIB_PRIVATE_KEY: TEST_PRIVATE_KEY,
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_MIRROR_FILE: recordFile,
        ATRIB_LOG_ENDPOINT: 'http://127.0.0.1:9/v1/entries',
      }
      const args = ['--port', String(port), '--tools-list-ttl-ms', '100']
      const headers = {
        ...MODERN_HEADERS,
        'mcp-method': 'tools/call',
        'mcp-name': 'emit',
      }
      const requestMeta = {
        ...modernMeta(),
        'dev.atrib/idempotencyKey': idempotencyKey,
        'io.modelcontextprotocol/clientCapabilities': {
          extensions: {
            'dev.atrib/attribution': { version: '0.1', accept: ['record'] },
          },
        },
      }
      const write = toolsCallBody(
        501,
        'emit',
        {
          context_id: contextId,
          event_type: 'observation',
          content: { what: 'survives process replacement' },
        },
        requestMeta,
      )

      const first = await startHttpHostProcess(env, args)
      let second: HttpHostProcess | undefined
      try {
        const discover = await postJson(first.endpoint, modernRequest(499, 'server/discover'), {
          ...MODERN_HEADERS,
          'mcp-method': 'server/discover',
        })
        expect(discover.status).toBe(200)

        const read = await postJson(
          first.endpoint,
          toolsCallBody(500, 'recall_my_attribution_history', { compact: true }, modernMeta()),
          {
            ...MODERN_HEADERS,
            'mcp-method': 'tools/call',
            'mcp-name': 'recall_my_attribution_history',
          },
        )
        expect(read.status).toBe(200)

        const initialWrite = await postJson(first.endpoint, write, headers)
        expect(initialWrite.status).toBe(200)
        const initialPayload = (await initialWrite.json()) as {
          result?: {
            _meta?: {
              'dev.atrib/attribution'?: { receipt?: { record_hash?: string } }
            }
          }
        }
        expect(
          initialPayload.result?._meta?.['dev.atrib/attribution']?.receipt?.record_hash,
        ).toMatch(/^sha256:[0-9a-f]{64}$/)

        first.child.kill('SIGKILL')
        await waitForExit(first.child)

        const retry = retryPost(first.endpoint, write, headers)
        second = await startHttpHostProcess(env, args)
        const retriedWrite = await retry
        expect(retriedWrite.status).toBe(200)
        const retriedPayload = (await retriedWrite.json()) as { result?: unknown }
        expect(retriedPayload.result).toEqual(initialPayload.result)

        const list = await postJson(second.endpoint, modernRequest(502, 'tools/list'), {
          ...MODERN_HEADERS,
          'mcp-method': 'tools/list',
        })
        const listed = (await list.json()) as {
          result?: { ttlMs?: number; cacheScope?: string; tools?: unknown[] }
        }
        expect(listed.result?.ttlMs).toBe(100)
        expect(listed.result?.cacheScope).toBe('private')
        expect(listed.result?.tools?.length).toBe(EXPECTED_TOOL_NAMES.length)

        const records = readFileSync(recordFile, 'utf8').split('\n').filter(Boolean)
        expect(records).toHaveLength(1)
      } finally {
        if (second) await second.close()
        else await first.close()
      }
    },
  )

  it(
    'retries requests that lose their connection while the daemon is stopped',
    { timeout: 120_000 },
    async () => {
      const port = await freeTcpPort()
      const contextId = '8'.repeat(32)
      const env = {
        HOME: tmp,
        NODE_ENV: 'production',
        ATRIB_AGENT: 'in-flight-kill-test',
        ATRIBD_IDEMPOTENCY_STATE_FILE: join(tmp, 'idempotency-in-flight.json'),
        ATRIB_PRIVATE_KEY: TEST_PRIVATE_KEY,
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_MIRROR_FILE: recordFile,
        ATRIB_LOG_ENDPOINT: 'http://127.0.0.1:9/v1/entries',
      }
      const args = ['--port', String(port), '--tools-list-ttl-ms', '100']
      const cases = [
        {
          name: 'discovery',
          body: modernRequest(601, 'server/discover'),
          headers: { ...MODERN_HEADERS, 'mcp-method': 'server/discover' },
        },
        {
          name: 'tool listing',
          body: modernRequest(602, 'tools/list'),
          headers: { ...MODERN_HEADERS, 'mcp-method': 'tools/list' },
        },
        {
          name: 'read',
          body: toolsCallBody(
            603,
            'recall_my_attribution_history',
            { compact: true },
            modernMeta(),
          ),
          headers: {
            ...MODERN_HEADERS,
            'mcp-method': 'tools/call',
            'mcp-name': 'recall_my_attribution_history',
          },
        },
        {
          name: 'write with negotiated receipt',
          body: toolsCallBody(
            604,
            'emit',
            {
              context_id: contextId,
              event_type: 'observation',
              content: { what: 'survives an in-flight connection loss' },
            },
            {
              ...modernMeta(),
              'dev.atrib/idempotencyKey': 'in-flight-kill-write-0001',
              'io.modelcontextprotocol/clientCapabilities': {
                extensions: {
                  'dev.atrib/attribution': { version: '0.1', accept: ['record'] },
                },
              },
            },
          ),
          headers: {
            ...MODERN_HEADERS,
            'mcp-method': 'tools/call',
            'mcp-name': 'emit',
          },
        },
      ]

      for (const requestCase of cases) {
        const first = await startHttpHostProcess(env, args)
        let settled = false
        const pending = postJson(first.endpoint, requestCase.body, requestCase.headers).finally(
          () => {
            settled = true
          },
        )
        void pending.catch(() => {})
        first.child.kill('SIGSTOP')
        await delay(20)

        expect(settled, `${requestCase.name} settled while the daemon was stopped`).toBe(false)

        first.child.kill('SIGKILL')
        await waitForExit(first.child)
        await pending.catch(() => undefined)

        const second = await startHttpHostProcess(env, args)
        try {
          const response = await retryPost(second.endpoint, requestCase.body, requestCase.headers)
          expect(response.status, requestCase.name).toBe(200)
          const payload = (await response.json()) as {
            result?: {
              _meta?: {
                'dev.atrib/attribution'?: { receipt?: { record_hash?: string } }
              }
            }
          }
          if (requestCase.name === 'write with negotiated receipt') {
            expect(payload.result?._meta?.['dev.atrib/attribution']?.receipt?.record_hash).toMatch(
              /^sha256:[0-9a-f]{64}$/,
            )
          }
        } finally {
          await second.close()
        }
      }

      const records = readFileSync(recordFile, 'utf8').split('\n').filter(Boolean)
      expect(records).toHaveLength(1)
    },
  )

  it(
    'keeps stable request paths within local daemon latency budgets',
    { timeout: 90_000 },
    async () => {
      const port = await freeTcpPort()
      const contextId = '7'.repeat(32)
      const env = {
        HOME: tmp,
        NODE_ENV: 'production',
        ATRIB_AGENT: 'request-budget-test',
        ATRIBD_IDEMPOTENCY_STATE_FILE: join(tmp, 'idempotency-benchmark.json'),
        ATRIB_PRIVATE_KEY: TEST_PRIVATE_KEY,
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_MIRROR_FILE: recordFile,
        ATRIB_LOG_ENDPOINT: 'http://127.0.0.1:9/v1/entries',
      }
      const host = await startHttpHostProcess(env, [
        '--port',
        String(port),
        '--tools-list-ttl-ms',
        '100',
      ])
      try {
        const coldDiscoveryMs = await timedRequest(() =>
          postJson(host.endpoint, modernRequest(700, 'server/discover'), {
            ...MODERN_HEADERS,
            'mcp-method': 'server/discover',
          }),
        )
        const cachedListMs: number[] = []
        const readMs: number[] = []
        const writeReceiptMs: number[] = []
        const compatibilityMs: number[] = []

        for (let index = 0; index < 8; index += 1) {
          cachedListMs.push(
            await timedRequest(() =>
              postJson(host.endpoint, modernRequest(710 + index, 'tools/list'), {
                ...MODERN_HEADERS,
                'mcp-method': 'tools/list',
              }),
            ),
          )
          readMs.push(
            await timedRequest(() =>
              postJson(
                host.endpoint,
                toolsCallBody(
                  720 + index,
                  'recall_my_attribution_history',
                  { compact: true },
                  modernMeta(),
                ),
                {
                  ...MODERN_HEADERS,
                  'mcp-method': 'tools/call',
                  'mcp-name': 'recall_my_attribution_history',
                },
              ),
            ),
          )
          writeReceiptMs.push(
            await timedRequest(() =>
              postJson(
                host.endpoint,
                toolsCallBody(
                  730 + index,
                  'emit',
                  {
                    context_id: contextId,
                    event_type: 'observation',
                    content: { what: `request budget sample ${index}` },
                  },
                  {
                    ...modernMeta(),
                    'dev.atrib/idempotencyKey': `request-budget-write-${index}`,
                    'io.modelcontextprotocol/clientCapabilities': {
                      extensions: {
                        'dev.atrib/attribution': { version: '0.1', accept: ['record'] },
                      },
                    },
                  },
                ),
                {
                  ...MODERN_HEADERS,
                  'mcp-method': 'tools/call',
                  'mcp-name': 'emit',
                },
              ),
            ),
          )
          compatibilityMs.push(
            await timedRequest(() =>
              postJson(host.endpoint, TOOLS_LIST_BODY, { 'mcp-method': 'tools/list' }),
            ),
          )
        }

        expect(coldDiscoveryMs).toBeLessThan(2_000)
        expect(percentile(cachedListMs, 0.95)).toBeLessThan(500)
        expect(percentile(readMs, 0.95)).toBeLessThan(1_500)
        expect(percentile(writeReceiptMs, 0.95)).toBeLessThan(2_000)
        expect(percentile(compatibilityMs, 0.95)).toBeLessThan(500)
      } finally {
        await host.close()
      }
    },
  )
})

describe('atribd CLI options', () => {
  it('accepts the deprecated --session-idle-ms as an ignored no-op', () => {
    const options = parseCliOptions([
      '--transport',
      'streamable-http',
      '--session-idle-ms',
      '60000',
    ])
    expect(options.transport).toBe('streamable-http')
  })

  it('rejects unknown arguments', () => {
    expect(() => parseCliOptions(['--sessions'])).toThrow(/unknown argument/)
  })

  it('parses the proxy connect retry budget from the flag and env', () => {
    expect(parseCliOptions([]).connectRetryMs).toBe(DEFAULT_CONNECT_RETRY_MS)
    expect(DEFAULT_CONNECT_RETRY_MS).toBe(300_000)
    expect(parseCliOptions(['--connect-retry-ms', '0']).connectRetryMs).toBe(0)
    expect(parseCliOptions(['--connect-retry-ms', '5000']).connectRetryMs).toBe(5000)
    expect(() => parseCliOptions(['--connect-retry-ms', '-1'])).toThrow(/non-negative integer/)
    expect(() => parseCliOptions(['--connect-retry-ms', 'soon'])).toThrow(/non-negative integer/)
    vi.stubEnv('ATRIBD_CONNECT_RETRY_MS', '1500')
    try {
      expect(parseCliOptions([]).connectRetryMs).toBe(1500)
      expect(parseCliOptions(['--connect-retry-ms', '0']).connectRetryMs).toBe(0)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('parses the ambient-context flag and ttl override', () => {
    const options = parseCliOptions(['--ambient-context', '--tools-list-ttl-ms', '5000'])
    expect(options.ambientContext).toBe(true)
    expect(options.toolsListTtlMs).toBe(5000)
  })
})
