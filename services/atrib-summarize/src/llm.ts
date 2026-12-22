// SPDX-License-Identifier: Apache-2.0

import { exec } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * OpenAI-compatible chat completion client.
 *
 * Defaults to the env-configured endpoint and model. Designed for use
 * with NVIDIA NIM, Together, OpenRouter, or any OpenAI-compatible
 * provider. The summarize tool is the only consumer.
 */

export interface LlmConfig {
  baseUrl: string
  model: string
  apiKey: string
  maxTokens: number
  temperature: number
  timeoutMs: number
}

export interface LlmResult {
  content: string
  model: string
}

function readCacheSecret(cacheName: string): string {
  const home = process.env['HOME'] ?? homedir()
  const path = join(home, '.atrib', 'secrets', cacheName)
  if (!existsSync(path)) return ''
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

function firstSecret(...values: (string | undefined)[]): string {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return ''
}

function hostnameFor(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function hostnameMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

function providerApiKey(baseUrl: string): string {
  const hostname = hostnameFor(baseUrl)
  if (hostnameMatches(hostname, 'cerebras.ai')) {
    return firstSecret(process.env['CEREBRAS_API_KEY'], readCacheSecret('cerebras-api-key'))
  }
  if (hostnameMatches(hostname, 'cloudflare.com')) {
    return firstSecret(process.env['CLOUDFLARE_API_KEY'], readCacheSecret('cloudflare-api-key'))
  }
  return firstSecret(
    process.env['NVIDIA_API_KEY'],
    readCacheSecret('nvidia-api-key'),
    process.env['NVIDIA_NIM_API_KEY'],
  )
}

// Below the 5 seconds the atribd and atrib-primitives health checks allow a
// call, so a hung command ends in a warning and not in a failed check.
const KEY_COMMAND_TIMEOUT_MS = 4_000

/**
 * Run ATRIB_SUMMARIZE_API_KEY_COMMAND in a shell and return its trimmed
 * stdout, or '' when it fails, times out or prints nothing. Its output and
 * the error are never reported, because either can hold the key.
 */
function runKeyCommand(command: string): Promise<string> {
  return new Promise((resolve) => {
    const child = exec(
      command,
      {
        encoding: 'utf8',
        timeout: KEY_COMMAND_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
      (error, stdout) => resolve(error ? '' : stdout.trim()),
    )
    // A command that prompts gets end-of-file instead of waiting.
    child.stdin?.on('error', () => {})
    child.stdin?.end()
  })
}

/**
 * Resolve LLM config from env with documented defaults. Caller-supplied
 * model override (from the MCP tool input) wins over env.
 *
 * A key command that fails does not fall back to the provider key, so a
 * stale cache file cannot hide a broken command.
 *
 * Every warning here starts with "no LLM API key resolved". The atribd and
 * atrib-primitives health checks accept that phrase, so a missing or bad key
 * does not mark the daemon degraded.
 */
export async function resolveLlmConfig(
  modelOverride?: string,
  warnings: string[] = [],
): Promise<LlmConfig | null> {
  const baseUrl = process.env['ATRIB_SUMMARIZE_BASE_URL'] ?? 'https://integrate.api.nvidia.com/v1'
  let apiKey = firstSecret(process.env['ATRIB_SUMMARIZE_API_KEY'])
  const command = process.env['ATRIB_SUMMARIZE_API_KEY_COMMAND']?.trim()
  if (!apiKey && command) {
    apiKey = await runKeyCommand(command)
    if (!apiKey) {
      warnings.push(
        'no LLM API key resolved: ATRIB_SUMMARIZE_API_KEY_COMMAND failed, timed out or printed no key; cannot synthesize',
      )
      return null
    }
  }
  if (!apiKey) apiKey = providerApiKey(baseUrl)
  if (!apiKey) {
    warnings.push(
      'no LLM API key resolved (set ATRIB_SUMMARIZE_API_KEY, ATRIB_SUMMARIZE_API_KEY_COMMAND, NVIDIA_API_KEY, or ~/.atrib/secrets/nvidia-api-key); cannot synthesize',
    )
    return null
  }
  // fetch quotes a header value it rejects, so a key with a line break in it
  // would end up in the error text, and from there in the warnings.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    warnings.push(
      'no LLM API key resolved: the key holds spaces, line breaks or non-ASCII characters; cannot synthesize',
    )
    return null
  }
  return {
    baseUrl,
    model: modelOverride ?? process.env['ATRIB_SUMMARIZE_MODEL'] ?? 'qwen/qwen3.5-397b-a17b',
    apiKey,
    maxTokens: Number(process.env['ATRIB_SUMMARIZE_MAX_TOKENS'] ?? 4000),
    temperature: Number(process.env['ATRIB_SUMMARIZE_TEMPERATURE'] ?? 0.3),
    timeoutMs: Number(process.env['ATRIB_SUMMARIZE_TIMEOUT_MS'] ?? 120000),
  }
}

/**
 * POST one chat completion. Throws on HTTP error so the caller can
 * surface it via warnings; never silently returns empty content.
 */
export async function callLlm(
  cfg: LlmConfig,
  systemMsg: string,
  userMsg: string,
): Promise<LlmResult> {
  const url = cfg.baseUrl.replace(/\/$/, '') + '/chat/completions'
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: systemMsg },
          { role: 'user', content: userMsg },
        ],
        max_tokens: cfg.maxTokens,
        temperature: cfg.temperature,
      }),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '<no body>')
      throw new Error(`LLM POST ${res.status}: ${text.slice(0, 500)}`)
    }
    const json = (await res.json()) as {
      choices?: { message?: { content?: string | null; reasoning_content?: string | null } }[]
      model?: string
    }
    const message = json.choices?.[0]?.message
    const content = message?.content || message?.reasoning_content || ''
    if (!content) throw new Error('LLM response had empty content')
    return { content, model: json.model ?? cfg.model }
  } finally {
    clearTimeout(timer)
  }
}
