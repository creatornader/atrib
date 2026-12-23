// SPDX-License-Identifier: Apache-2.0

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { __test_only__ } from '../src/index.js'
import { callLlm, resolveLlmConfig } from '../src/llm.js'
import { buildUserMessage } from '../src/prompt.js'
import type { IndexedRecord } from '../src/storage.js'

const { selectRecords, handleSummarize } = __test_only__

const ENV_KEYS = [
  'ATRIB_CONTEXT_ID',
  'ATRIB_AGENT',
  'ATRIB_ACTIVE_SESSION_PROFILE',
  'ATRIB_SUMMARIZE_API_KEY',
  'ATRIB_SUMMARIZE_API_KEY_COMMAND',
  'ATRIB_SUMMARIZE_BASE_URL',
  'ATRIB_SUMMARIZE_MODEL',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'NVIDIA_API_KEY',
  'NVIDIA_NIM_API_KEY',
  'CEREBRAS_API_KEY',
  'CLOUDFLARE_API_KEY',
]
const ORIGINAL_HOME = process.env['HOME']
let testHome: string | undefined

function clearTestEnv() {
  for (const key of ENV_KEYS) delete process.env[key]
}

beforeEach(() => {
  clearTestEnv()
  testHome = mkdtempSync(join(tmpdir(), 'atrib-summarize-test-home-'))
  process.env['HOME'] = testHome
})

afterEach(() => {
  clearTestEnv()
  if (testHome !== undefined) {
    rmSync(testHome, { recursive: true, force: true })
    testHome = undefined
  }
  if (ORIGINAL_HOME === undefined) delete process.env['HOME']
  else process.env['HOME'] = ORIGINAL_HOME
  vi.restoreAllMocks()
})

function fakeIndexed(
  hashSuffix: string,
  contextId: string,
  timestamp: number,
  withSidecar = false,
): IndexedRecord {
  return {
    record: {
      spec_version: 'atrib/1.0' as const,
      content_id: 'sha256:' + 'a'.repeat(64),
      creator_key: 'k'.repeat(43),
      chain_root: 'sha256:' + '0'.repeat(64),
      event_type: 'https://atrib.dev/v1/types/observation',
      context_id: contextId,
      timestamp,
      signature: 's'.repeat(86),
    },
    record_hash: `sha256:${hashSuffix.padEnd(64, '0')}`,
    source: 'test.jsonl',
    ...(withSidecar
      ? { local: { content: { what: 'sample observation', topics: ['t1'] }, producer: 'test' } }
      : {}),
  }
}

describe('selectRecords', () => {
  it('returns records by record_hashes', () => {
    const r1 = fakeIndexed('11', 'a'.repeat(32), 1000)
    const r2 = fakeIndexed('22', 'a'.repeat(32), 2000)
    const byHash = new Map([
      [r1.record_hash, r1],
      [r2.record_hash, r2],
    ])
    const result = selectRecords({ record_hashes: [r1.record_hash] }, byHash, [r2, r1])
    expect(result).toHaveLength(1)
    expect(result[0]!.record_hash).toBe(r1.record_hash)
  })

  it('returns records by context_id', () => {
    const r1 = fakeIndexed('11', 'a'.repeat(32), 1000)
    const r2 = fakeIndexed('22', 'a'.repeat(32), 2000)
    const r3 = fakeIndexed('33', 'b'.repeat(32), 3000)
    const byHash = new Map([
      [r1.record_hash, r1],
      [r2.record_hash, r2],
      [r3.record_hash, r3],
    ])
    const result = selectRecords({ context_id: 'a'.repeat(32) }, byHash, [r3, r2, r1])
    expect(result).toHaveLength(2)
    expect(result.map((r) => r.record_hash).sort()).toEqual([r1.record_hash, r2.record_hash].sort())
  })

  it('unions context_id + record_hashes without duplicates', () => {
    const r1 = fakeIndexed('11', 'a'.repeat(32), 1000)
    const r2 = fakeIndexed('22', 'a'.repeat(32), 2000)
    const r3 = fakeIndexed('33', 'b'.repeat(32), 3000)
    const byHash = new Map([
      [r1.record_hash, r1],
      [r2.record_hash, r2],
      [r3.record_hash, r3],
    ])
    const result = selectRecords(
      { record_hashes: [r1.record_hash, r3.record_hash], context_id: 'a'.repeat(32) },
      byHash,
      [r3, r2, r1],
    )
    expect(result).toHaveLength(3)
  })

  it('skips record_hashes not in the local mirror', () => {
    const r1 = fakeIndexed('11', 'a'.repeat(32), 1000)
    const byHash = new Map([[r1.record_hash, r1]])
    const result = selectRecords(
      { record_hashes: [r1.record_hash, 'sha256:' + 'f'.repeat(64)] },
      byHash,
      [r1],
    )
    expect(result).toHaveLength(1)
  })
})

describe('buildUserMessage', () => {
  it('renders OpenInference sidecar fields into the cognitive summary prompt', () => {
    const r = fakeIndexed('44', 'a'.repeat(32), 3000)
    r.local = {
      content: {
        source: 'openinference',
        span_kind: 'LLM',
        span_name: 'generate-text',
        model_name: 'qwen3.5',
        intent: 'compare proof traces without storing prompts in public records',
        rationale: 'the operator needs recall-readable local context',
        prompt_version: 'billing-v4',
        prompt: 'compare Langfuse trace shape to atrib evidence shape',
        output: 'keep observability data local and recall-readable',
        usage_details: { input: 12, output: 34 },
        metadata: { release: 'canary' },
      },
      producer: 'openinference',
    }
    const text = buildUserMessage([r], undefined)
    expect(text).toContain('source: openinference')
    expect(text).toContain('span_kind: LLM')
    expect(text).toContain('model: qwen3.5')
    expect(text).toContain('intent: compare proof traces')
    expect(text).toContain('rationale: the operator needs recall-readable local context')
    expect(text).toContain('prompt_version: billing-v4')
    expect(text).toContain('compare Langfuse trace shape')
    expect(text).toContain('keep observability data local')
    expect(text).toContain('usage_details')
    expect(text).toContain('canary')
  })
})

describe('handleSummarize, input + degradation paths (no LLM call)', () => {
  it('warns + returns empty when neither context_id nor record_hashes supplied', async () => {
    const result = await handleSummarize({})
    expect(result.narrative).toBeNull()
    expect(result.warnings).toContain('one of context_id or record_hashes is required')
    expect(result.records_summarized).toBe(0)
  })

  it('warns + returns empty when no LLM key resolved', async () => {
    // Test setup.ts blocks production fetches; this path warns out before any fetch.
    delete process.env['ATRIB_SUMMARIZE_API_KEY']
    delete process.env['NVIDIA_API_KEY']
    delete process.env['NVIDIA_NIM_API_KEY']
    const home = mkdtempSync(join(tmpdir(), 'atrib-summarize-empty-home-'))
    try {
      process.env['HOME'] = home
      const result = await handleSummarize({
        record_hashes: ['sha256:' + 'a'.repeat(64)],
      })
      expect(result.narrative).toBeNull()
      expect(result.warnings.some((w) => w.includes('no LLM API key'))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('LLM config resolution', () => {
  it('reads the NVIDIA cache when env is absent', async () => {
    const home = mkdtempSync(join(tmpdir(), 'atrib-summarize-home-'))
    try {
      process.env['HOME'] = home
      const secretsDir = join(home, '.atrib', 'secrets')
      mkdirSync(secretsDir, { recursive: true })
      writeFileSync(join(secretsDir, 'nvidia-api-key'), 'cached-nvidia-key')

      const cfg = await resolveLlmConfig()

      expect(cfg?.apiKey).toBe('cached-nvidia-key')
      expect(cfg?.baseUrl).toBe('https://integrate.api.nvidia.com/v1')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('uses the Cloudflare cache when the base URL is Cloudflare', async () => {
    const home = mkdtempSync(join(tmpdir(), 'atrib-summarize-home-'))
    try {
      process.env['HOME'] = home
      process.env['ATRIB_SUMMARIZE_BASE_URL'] =
        'https://api.cloudflare.com/client/v4/accounts/acct/ai/v1'
      const secretsDir = join(home, '.atrib', 'secrets')
      mkdirSync(secretsDir, { recursive: true })
      writeFileSync(join(secretsDir, 'cloudflare-api-key'), 'cached-cf-key')

      const cfg = await resolveLlmConfig('@cf/moonshotai/kimi-k2.6')

      expect(cfg?.apiKey).toBe('cached-cf-key')
      expect(cfg?.model).toBe('@cf/moonshotai/kimi-k2.6')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('does not select Cloudflare from a URL substring', async () => {
    const home = mkdtempSync(join(tmpdir(), 'atrib-summarize-home-'))
    try {
      process.env['HOME'] = home
      process.env['ATRIB_SUMMARIZE_BASE_URL'] = 'https://cloudflare.com.evil.test/v1'
      const secretsDir = join(home, '.atrib', 'secrets')
      mkdirSync(secretsDir, { recursive: true })
      writeFileSync(join(secretsDir, 'cloudflare-api-key'), 'cached-cf-key')
      writeFileSync(join(secretsDir, 'nvidia-api-key'), 'cached-nvidia-key')

      const cfg = await resolveLlmConfig()

      expect(cfg?.apiKey).toBe('cached-nvidia-key')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  // `node` stands in for a keychain or password manager CLI.
  const node = (code: string) => `"${process.execPath}" -e "${code}"`
  const cacheNvidiaKey = () => {
    const secretsDir = join(testHome!, '.atrib', 'secrets')
    mkdirSync(secretsDir, { recursive: true })
    writeFileSync(join(secretsDir, 'nvidia-api-key'), 'cached-nvidia-key')
  }

  it('reads the key from the key command before the provider env and cache', async () => {
    cacheNvidiaKey()
    process.env['NVIDIA_API_KEY'] = 'env-nvidia-key'
    process.env['ATRIB_SUMMARIZE_API_KEY_COMMAND'] = node("console.log('command-key')")

    expect((await resolveLlmConfig())?.apiKey).toBe('command-key')
  })

  it('does not run the key command when ATRIB_SUMMARIZE_API_KEY is set', async () => {
    const marker = join(testHome!, 'ran')
    process.env['ATRIB_SUMMARIZE_API_KEY'] = 'direct-key'
    process.env['ATRIB_SUMMARIZE_API_KEY_COMMAND'] = `echo x > "${marker}"`

    expect((await resolveLlmConfig())?.apiKey).toBe('direct-key')
    expect(existsSync(marker)).toBe(false)
  })

  it('gives the key command no input to wait on', async () => {
    process.env['ATRIB_SUMMARIZE_API_KEY_COMMAND'] = node(
      "process.stdin.resume().on('end', () => console.log('after-eof'))",
    )

    expect((await resolveLlmConfig())?.apiKey).toBe('after-eof')
  })

  it('refuses a key with a line break without repeating it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    process.env['ATRIB_SUMMARIZE_API_KEY_COMMAND'] = node(
      "console.log('leaked-one'); console.log('leaked-two')",
    )

    const out = await handleSummarize({ context_id: 'a'.repeat(32) })

    expect(out.warnings).toHaveLength(1)
    // The atribd and atrib-primitives health checks look for this phrase.
    expect(out.warnings[0]).toContain('no LLM API key resolved')
    expect(out.warnings[0]).toContain('line breaks')
    expect(JSON.stringify(out)).not.toContain('leaked')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['fails', "console.log('leaked-out'); console.error('leaked-err'); process.exit(1)"],
    ['prints nothing', ''],
  ])('warns without the output or a fallback when the key command %s', async (_name, code) => {
    cacheNvidiaKey()
    process.env['ATRIB_SUMMARIZE_API_KEY_COMMAND'] = node(code)

    const out = await handleSummarize({ context_id: 'a'.repeat(32) })

    expect(out.narrative).toBeNull()
    expect(out.warnings).toEqual([
      'no LLM API key resolved: ATRIB_SUMMARIZE_API_KEY_COMMAND failed, timed out or printed no key; cannot synthesize',
    ])
  })
})

describe('callLlm', () => {
  it('reads reasoning_content when content is blank', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        model: 'reasoning-model',
        choices: [{ message: { content: null, reasoning_content: 'reasoned output' } }],
      }),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const result = await callLlm(
      {
        baseUrl: 'https://example.test/v1',
        model: 'reasoning-model',
        apiKey: 'test-key',
        maxTokens: 50,
        temperature: 0.1,
        timeoutMs: 1000,
      },
      'system',
      'user',
    )

    expect(result.content).toBe('reasoned output')
    expect(result.model).toBe('reasoning-model')
  })
})
