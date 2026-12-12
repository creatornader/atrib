// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { McpServer } from '@modelcontextprotocol/server'
import {
  bindAtribPrimitivesHttpHost,
  createAtribPrimitivesBackend,
  type AtribPrimitivesBackend,
  type AtribPrimitivesDiagnostics,
} from '../src/index.js'

const BINARY = resolve(__dirname, '..', 'dist', 'index.js')
// The alias-window union: the fifteen legacy tool names plus the attest
// (write) and recall (read) verbs, served by three mounts.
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
const EXPECTED_PRIMITIVE_CONTRACTS = {
  attest: {
    package: '@atrib/attest',
    tools: ['atrib-annotate', 'atrib-revise', 'attest', 'emit'],
    mutates: true,
  },
  recall: {
    package: '@atrib/recall',
    tools: [
      'atrib-verify',
      'recall',
      'recall_annotations',
      'recall_by_content',
      'recall_by_signer',
      'recall_my_attribution_history',
      'recall_orphans',
      'recall_revisions',
      'recall_session_chain',
      'recall_walk',
      'trace',
      'trace_forward',
    ],
    mutates: false,
  },
  summarize: { package: '@atrib/summarize', tools: ['summarize'], mutates: false },
}

interface HttpHost {
  child: ChildProcessWithoutNullStreams
  endpoint: string
  healthEndpoint: string
  close(): Promise<void>
}

function processEnvWith(env: NodeJS.ProcessEnv): Record<string, string> {
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (typeof value === 'string') merged[key] = value
  }
  return merged
}

function testPrivateKey(): string {
  return Buffer.from(new Uint8Array(32).fill(13)).toString('base64url')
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

/** Health once the daemon's first background probe run has finished. */
async function settledHealth(healthEndpoint: string, timeoutMs = 20_000): Promise<unknown> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const body = (await (await fetch(healthEndpoint)).json()) as { status?: string }
    if (body.status !== 'starting' || Date.now() > deadline) return body
    await delay(100)
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function emptyDiagnostics(toolTimeoutMs = 45_000): AtribPrimitivesDiagnostics {
  return {
    tool_timeout_ms: toolTimeoutMs,
    active_tool_calls: 0,
    calls_started: 0,
    calls_succeeded: 0,
    calls_failed: 0,
    calls_timed_out: 0,
    calls_settled_after_timeout: 0,
    in_flight_tool_calls: [],
  }
}

function fakeRuntimeContracts() {
  const behavioralProbes = Object.fromEntries(
    Object.entries(EXPECTED_PRIMITIVE_CONTRACTS).map(([primitive, contract]) => [
      primitive,
      {
        status: contract.mutates ? ('skipped' as const) : ('pass' as const),
        primitive,
        tool_names: contract.tools,
        probe_kind: contract.mutates
          ? ('not-available' as const)
          : primitive === 'summarize'
            ? ('schema-only' as const)
            : ('read-only' as const),
        mutates_log_on_call: contract.mutates,
        ...(contract.mutates
          ? { reason: 'write primitive has no validate-only contract' }
          : { observed: { test: true } }),
      },
    ]),
  )
  return {
    primitives: Object.fromEntries(
      Object.entries(EXPECTED_PRIMITIVE_CONTRACTS).map(([primitive, contract]) => [
        primitive,
        {
          status: 'pass' as const,
          primitive,
          package: contract.package,
          version: '0.0.0',
          expected_tools: contract.tools,
          mounted_tools: contract.tools,
          missing_tools: [],
          unexpected_tools: [],
          mutates_log_on_call: contract.mutates,
          probe_mode:
            primitive === 'recall'
              ? ('read-only-behavioral-probe' as const)
              : ('package-and-tool-surface' as const),
        },
      ]),
    ),
    behavioral_probes: behavioralProbes,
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

function fakeBackend(): AtribPrimitivesBackend {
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

async function connectStdioClient(env: NodeJS.ProcessEnv): Promise<Client> {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [BINARY],
    env: processEnvWith(env),
    stderr: 'pipe',
  })
  const client = new Client({
    name: 'atrib-primitives-stdio-test',
    version: '0.0.0',
  })
  try {
    await client.connect(transport)
    return client
  } catch (error) {
    await transport.close().catch(() => {})
    throw error
  }
}

async function connectProxyClient(endpoint: string, env: NodeJS.ProcessEnv): Promise<Client> {
  const transport = new StdioClientTransport({
    command: 'node',
    args: [BINARY, '--transport', 'stdio-http-proxy', '--endpoint', endpoint],
    env: processEnvWith(env),
    stderr: 'pipe',
  })
  const client = new Client({
    name: 'atrib-primitives-stdio-http-proxy-test',
    version: '0.0.0',
  })
  try {
    await client.connect(transport)
    return client
  } catch (error) {
    await transport.close().catch(() => {})
    throw error
  }
}

async function connectHttpClient(endpoint: string, name: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint))
  const client = new Client({
    name,
    version: '0.0.0',
  })
  try {
    await client.connect(transport)
    return client
  } catch (error) {
    await transport.close().catch(() => {})
    throw error
  }
}

function startHttpHost(env: NodeJS.ProcessEnv, path = '/mcp'): Promise<HttpHost> {
  return new Promise((resolveHost, rejectHost) => {
    const child = spawn(
      'node',
      [
        BINARY,
        '--transport',
        'streamable-http',
        '--port',
        '0',
        '--path',
        path,
        '--json',
        '--session-idle-ms',
        '60000',
      ],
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
  tmp = mkdtempSync(join(tmpdir(), 'atrib-primitives-mcp-'))
  recordFile = join(tmp, 'records.jsonl')
  writeFileSync(recordFile, '')
})

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

describe('atrib-primitives MCP runtime', () => {
  it(
    'lists every cognitive primitive tool from one stdio process',
    { timeout: 30_000 },
    async () => {
      const client = await connectStdioClient({ ATRIB_RECORD_FILE: recordFile })
      try {
        const listed = await client.listTools()
        const tools = listed.tools
        expect(tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
      } finally {
        await client.close()
      }
    },
  )

  it(
    'routes a child primitive tool call through the combined server',
    { timeout: 30_000 },
    async () => {
      const client = await connectStdioClient({ ATRIB_RECORD_FILE: recordFile })
      try {
        const result = await client.callTool({
          name: 'recall_my_attribution_history',
          arguments: { compact: true },
        })
        const payload = JSON.parse(result.content[0]!.text) as { total: number; returned: number }
        expect(payload.total).toBe(0)
        expect(payload.returned).toBe(0)
      } finally {
        await client.close()
      }
    },
  )

  it(
    'surfaces write-primitive refusals as MCP tool errors through the combined server',
    { timeout: 30_000 },
    async () => {
      const refusalEnv = {
        HOME: tmp,
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_MIRROR_FILE: recordFile,
        ATRIB_PRIVATE_KEY: testPrivateKey(),
        ATRIB_REQUIRE_EXPLICIT_CONTEXT_ID: '1',
        ATRIB_CONTEXT_ID: '',
        CLAUDE_CODE_SESSION_ID: '',
        CODEX_THREAD_ID: '',
        ATRIB_ACTIVE_SESSION_PROFILE: '',
        ATRIB_AGENT: '',
      }
      const validHash = `sha256:${'a'.repeat(64)}`
      const client = await connectStdioClient(refusalEnv)
      try {
        const cases = [
          {
            name: 'emit',
            arguments: {
              event_type: 'https://atrib.dev/v1/types/observation',
              content: { what: 'primitive refusal emit' },
            },
          },
          {
            name: 'atrib-annotate',
            arguments: {
              annotates: validHash,
              importance: 'high',
              summary: 'primitive refusal annotate',
            },
          },
          {
            name: 'atrib-revise',
            arguments: {
              revises: validHash,
              prior_position: 'old position',
              new_position: 'new position',
              reason: 'primitive refusal revise',
            },
          },
        ]

        for (const testCase of cases) {
          const result = await client.callTool(testCase)
          expect(result.isError).toBe(true)
          expect(result.content[0]?.type).toBe('text')
          expect(result.content[0]?.text).toContain(
            'context_id is required by ATRIB_REQUIRE_EXPLICIT_CONTEXT_ID; no record signed',
          )
        }
      } finally {
        await client.close()
      }
    },
  )

  it(
    'proxies stdio clients into a host-owned Streamable HTTP runtime',
    { timeout: 30_000 },
    async () => {
      const host = await startHttpHost({ ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile })
      try {
        const client = await connectProxyClient(host.endpoint, {
          ATRIB_RECORD_FILE: recordFile,
        })
        try {
          const listed = await client.listTools()
          expect(listed.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
          const result = await client.callTool({
            name: 'recall_my_attribution_history',
            arguments: { compact: true },
          })
          const payload = JSON.parse(result.content[0]!.text) as {
            total: number
            returned: number
          }
          expect(payload.total).toBe(0)
          expect(payload.returned).toBe(0)
        } finally {
          await client.close()
        }
      } finally {
        await host.close()
      }
    },
  )

  it(
    'answers health while the shared HTTP backend is still mounting',
    { timeout: 30_000 },
    async () => {
      let releaseBackend!: () => void
      const backendGate = new Promise<void>((resolveBackend) => {
        releaseBackend = resolveBackend
      })
      const host = await bindAtribPrimitivesHttpHost({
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
        expect(startingPayload.report?.daemon?.tool_count).toBe(0)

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
    },
  )

  it(
    'degrades health when mounted recall lacks the content-index contract',
    { timeout: 30_000 },
    async () => {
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
      const host = await bindAtribPrimitivesHttpHost({
        port: 0,
        backendFactory: async () => backend,
      })
      try {
        const health = (await (await fetch(host.healthEndpoint)).json()) as {
          status?: string
          report?: {
            recall_contract?: {
              status?: string
              reason?: string
            }
          }
        }
        expect(health.status).toBe('degraded')
        expect(health.report?.recall_contract?.status).toBe('fail')
        expect(health.report?.recall_contract?.reason).toContain('getAtribRecallRuntimeContract')
      } finally {
        await host.close()
      }
    },
  )

  it('times out hung primitive calls and exposes in-flight diagnostics', async () => {
    let releaseTool!: () => void
    const toolGate = new Promise<void>((resolveTool) => {
      releaseTool = resolveTool
    })
    const backend = await createAtribPrimitivesBackend({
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
              async () => {
                await toolGate
                return { content: [{ type: 'text', text: 'released' }] }
              },
            )
            return { mcp }
          },
        ],
      ],
    })
    const host = await bindAtribPrimitivesHttpHost({
      port: 0,
      backendFactory: async () => backend,
      toolTimeoutMs: 25,
    })
    const client = await connectHttpClient(host.endpoint, 'atrib-primitives-timeout-test')

    try {
      const startedAt = Date.now()
      await expect(client.callTool({ name: 'slow_tool', arguments: {} })).rejects.toThrow(
        /slow_tool timed out after 25ms/,
      )
      expect(Date.now() - startedAt).toBeLessThan(1000)

      const degraded = (await (await fetch(host.healthEndpoint)).json()) as {
        status?: string
        report?: {
          tool_calls?: AtribPrimitivesDiagnostics
        }
      }
      expect(degraded.status).toBe('degraded')
      expect(degraded.report?.tool_calls?.active_tool_calls).toBe(1)
      expect(degraded.report?.tool_calls?.calls_timed_out).toBe(1)
      expect(degraded.report?.tool_calls?.in_flight_tool_calls[0]?.tool).toBe('slow_tool')
      expect(degraded.report?.tool_calls?.in_flight_tool_calls[0]?.timed_out).toBe(true)

      releaseTool()
      for (let i = 0; i < 20; i += 1) {
        const health = (await (await fetch(host.healthEndpoint)).json()) as {
          status?: string
          report?: {
            tool_calls?: AtribPrimitivesDiagnostics
          }
        }
        if (health.report?.tool_calls?.active_tool_calls === 0) {
          expect(health.status).toBe('degraded')
          expect(health.report.tool_calls.calls_settled_after_timeout).toBe(1)
          return
        }
        await delay(10)
      }
      throw new Error('timed-out primitive call did not settle')
    } finally {
      releaseTool()
      await client.close().catch(() => {})
      await host.close()
    }
  })

  it(
    'serves the same tools from one host-owned Streamable HTTP process',
    { timeout: 30_000 },
    async () => {
      const host = await startHttpHost({
        ATRIB_AGENT: 'test-agent',
        ATRIB_RECORD_FILE: recordFile,
        ATRIB_REQUIRE_EXPLICIT_CONTEXT_ID: '1',
      })
      try {
        const health = (await settledHealth(host.healthEndpoint)) as {
          status?: string
          report?: {
            daemon?: {
              backend?: string
              mounted_primitive_count?: number
              tool_count?: number
              transport?: string
            }
            recall_contract?: { status?: string; content_index_version?: string }
            primitive_contracts?: Record<
              string,
              {
                status?: string
                package?: string
                mounted_tools?: string[]
                mutates_log_on_call?: boolean
              }
            >
            behavioral_probes?: Record<
              string,
              {
                status?: string
                probe_kind?: string
                mutates_log_on_call?: boolean
                reason?: string
              }
            >
            profile?: {
              agent?: string
              context_id_policy?: string
              requires_explicit_context_id?: boolean
            }
            requests?: { served?: number }
          }
        }
        expect(health.status).toBe('healthy')
        expect(health.report?.daemon?.transport).toBe('streamable-http-stateless')
        expect(health.report?.daemon?.backend).toBe('shared')
        expect(health.report?.daemon?.mounted_primitive_count).toBe(3)
        expect(health.report?.daemon?.tool_count).toBe(EXPECTED_TOOL_NAMES.length)
        expect(health.report?.recall_contract?.status).toBe('pass')
        expect(health.report?.recall_contract?.content_index_version).toBe('content-index-v1')
        const primitiveContracts = health.report?.primitive_contracts ?? {}
        expect(Object.keys(primitiveContracts).sort()).toEqual(
          Object.keys(EXPECTED_PRIMITIVE_CONTRACTS).sort(),
        )
        for (const [primitive, expected] of Object.entries(EXPECTED_PRIMITIVE_CONTRACTS)) {
          expect(primitiveContracts[primitive]?.status).toBe('pass')
          expect(primitiveContracts[primitive]?.package).toBe(expected.package)
          expect(primitiveContracts[primitive]?.mounted_tools?.sort()).toEqual(expected.tools)
          expect(primitiveContracts[primitive]?.mutates_log_on_call).toBe(expected.mutates)
        }
        const behavioralProbes = health.report?.behavioral_probes ?? {}
        expect(Object.keys(behavioralProbes).sort()).toEqual(
          Object.keys(EXPECTED_PRIMITIVE_CONTRACTS).sort(),
        )
        for (const primitive of ['recall', 'summarize']) {
          expect(behavioralProbes[primitive]?.status).toBe('pass')
        }
        expect(behavioralProbes['attest']?.status).toBe('skipped')
        expect(behavioralProbes['attest']?.reason).toContain('validate-only')
        expect(health.report?.profile?.agent).toBe('test-agent')
        expect(health.report?.profile?.context_id_policy).toBe('explicit-required')
        expect(health.report?.profile?.requires_explicit_context_id).toBe(true)
        expect(health.report?.requests?.served).toBe(0)

        const client = await connectHttpClient(host.endpoint, 'atrib-primitives-http-test')
        try {
          const listed = await client.listTools()
          expect(listed.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
          const result = await client.callTool({
            name: 'recall_my_attribution_history',
            arguments: { compact: true },
          })
          const payload = JSON.parse(result.content[0]!.text) as {
            total: number
            returned: number
          }
          expect(payload.total).toBe(0)
          expect(payload.returned).toBe(0)
        } finally {
          await client.close()
        }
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
      const host = await startHttpHost({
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
    'shares one mounted primitive backend across stateless requests',
    { timeout: 30_000 },
    async () => {
      const host = await startHttpHost({ ATRIB_AGENT: 'test-agent', ATRIB_RECORD_FILE: recordFile })
      let first: Client | undefined
      let second: Client | undefined
      try {
        first = await connectHttpClient(host.endpoint, 'atrib-primitives-http-test-a')
        second = await connectHttpClient(host.endpoint, 'atrib-primitives-http-test-b')

        const health = (await (await fetch(host.healthEndpoint)).json()) as {
          report?: {
            daemon?: {
              backend?: string
              mounted_primitive_count?: number
              tool_count?: number
            }
            requests?: {
              served?: number
            }
          }
        }
        expect(health.report?.daemon?.backend).toBe('shared')
        expect(health.report?.daemon?.mounted_primitive_count).toBe(3)
        expect(health.report?.daemon?.tool_count).toBe(EXPECTED_TOOL_NAMES.length)
        expect(health.report?.requests?.served).toBeGreaterThanOrEqual(2)

        const [firstTools, secondTools] = await Promise.all([first.listTools(), second.listTools()])
        expect(firstTools.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)
        expect(secondTools.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOL_NAMES)

        await first.close()
        first = undefined

        const result = await second.callTool({
          name: 'recall_my_attribution_history',
          arguments: { compact: true },
        })
        const payload = JSON.parse(result.content[0]!.text) as {
          total: number
          returned: number
        }
        expect(payload.total).toBe(0)
        expect(payload.returned).toBe(0)
      } finally {
        await first?.close().catch(() => {})
        await second?.close().catch(() => {})
        await host.close()
      }
    },
  )

  it('normalizes repeated trailing slashes in the HTTP path', { timeout: 30_000 }, async () => {
    const host = await startHttpHost({ ATRIB_RECORD_FILE: recordFile }, 'nested/mcp////')
    try {
      expect(new URL(host.endpoint).pathname).toBe('/nested/mcp')
      expect(new URL(host.healthEndpoint).pathname).toBe('/nested/mcp/health')
      const health = (await settledHealth(host.healthEndpoint)) as { status?: string }
      expect(health.status).toBe('healthy')
    } finally {
      await host.close()
    }
  })
})
