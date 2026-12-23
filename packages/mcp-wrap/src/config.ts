// Wrapper config schema. The single contract by which an operator configures
// any MCP server to be wrapped: a JSON object describing the upstream
// command, identity (agent name), where to mirror records, and optional
// per-tool overrides.
//
// Two ways to source the config:
//   1. JSON file at $ATRIB_WRAP_CONFIG (default: ~/.atrib/wrap-config.json)
//   2. Environment variables (ATRIB_WRAP_*), overrides the file when both
//      present so operators can flip behavior without editing the file.

import { z } from 'zod'

/**
 * Per-tool override. When `transactionTool: true`, the named tool emits a
 * transaction record (event_type=transaction) instead of a tool_call record
 * when a call completes. A failed or unfinished call never does.
 *
 * `injectReceiptId: true` enables the @atrib/mcp preCallTransform hook for
 * this specific tool, useful when the upstream tool writes data to durable
 * storage and downstream consumers want to anchor `informed_by` references
 * to the row produced by the call. The receipt_id is injected into the tool
 * args under the name `atrib_receipt_id` (the convention established by
 * Loop 5 / D057).
 */
export const ToolOverrideSchema = z.object({
  transactionTool: z.boolean().optional(),
  injectReceiptId: z.boolean().optional(),
  informedByPaths: z.array(z.string().min(1)).optional(),
})

export type ToolOverride = z.infer<typeof ToolOverrideSchema>

export const DisclosureSchema = z.object({
  tool_name: z.enum(['omit', 'verbatim', 'hashed']).optional(),
  args: z.enum(['omit', 'plain-sha256', 'salted-sha256']).optional(),
  result: z.enum(['omit', 'plain-sha256', 'salted-sha256']).optional(),
})

export type DisclosureConfig = z.infer<typeof DisclosureSchema>

export const ArchiveSubmissionSchema = z.object({
  endpoint: z.string().url(),
  timeoutMs: z.number().int().positive().optional(),
})

export type ArchiveSubmissionConfig = z.infer<typeof ArchiveSubmissionSchema>

export const LocalSubstrateSchema = z.object({
  mode: z.enum(['shadow', 'commit']).default('shadow'),
  endpoint: z.string().url(),
  timeoutMs: z.number().int().positive().optional(),
  headers: z.record(z.string(), z.string()).optional(),
})

export type LocalSubstrateConfig = z.infer<typeof LocalSubstrateSchema>

const StdioUpstreamSchema = z.object({
  type: z.literal('stdio').optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
})

const HttpUpstreamSchema = z.object({
  type: z.literal('http'),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
})

export const WrapConfigSchema = z.object({
  /**
   * Logical name for THIS wrapped server. Used in:
   *   - the proxy McpServer name surfaced to the host
   *   - default record mirror file path: ~/.atrib/records/<name>.jsonl
   *   - default debug log file path: ~/.atrib/logs/<name>.log
   *   - Keychain service lookup: atrib-creator-<agent> (when agent is set)
   */
  name: z.string().min(1),

  /**
   * Identity hint used in:
   *   - Keychain service lookup: atrib-creator-<agent>
   *   - serverUrl path segment: <serverUrl>/<agent>
   *   - default record mirror filename: <name>-<agent>.jsonl when distinct
   * Defaults to "claude-code" because that matches the most common operator
   * setup (see atrib-emit's resolveKey default).
   */
  agent: z.string().min(1).default('claude-code'),

  /**
   * Upstream MCP server command. Required. The wrapper spawns this as a
   * child process and proxies tool calls to it via stdio.
   */
  upstream: z.union([StdioUpstreamSchema, HttpUpstreamSchema]),

  /**
   * Canonical URL for content_id derivation per spec §1.2.2. Required for
   * unique content_ids across stdio MCP servers (no host header to derive
   * from). Path segment for `agent` is appended automatically.
   *
   * Example: `serverUrl: "mcp://my-server.local"` + `agent: "claude-code"`
   *          → effective serverUrl = "mcp://my-server.local/claude-code"
   */
  serverUrl: z.string().min(1),

  /** Log submission endpoint. Defaults to atrib production log. */
  logEndpoint: z.string().url().default('https://log.atrib.dev/v1/entries'),

  /**
   * Optional record body archive submission. Disabled unless explicitly set,
   * because archive submission sends signed record bodies and selected
   * verifier evidence outside the producer's local mirror.
   */
  archiveSubmission: ArchiveSubmissionSchema.optional(),

  /**
   * Optional startup-spawn local substrate path. Shadow mode sends the exact
   * unsigned record body to the coordinator while the wrapper still queues
   * locally. Commit mode skips the wrapper's local queue only after the
   * coordinator accepts the same record_hash.
   */
  localSubstrate: LocalSubstrateSchema.optional(),

  /**
   * Whether to chain successive tool calls within this wrapper's process
   * lifetime. Defaults true: the dogfood-loop's central claim ("agents
   * reason from a past they can prove") requires CHAIN_PRECEDES edges, and
   * stdio hosts (Claude Code, Cursor) do not propagate atrib's outbound
   * _meta token. Set false to opt out per-wrapper.
   */
  autoChain: z.boolean().default(true),

  /**
   * Where to derive a caller context_id when the MCP host does not propagate
   * `_meta.atrib` or traceparent.
   */
  contextIdSource: z.enum(['none', 'harness']).default('none'),

  /**
   * What autoChain should do when no caller context can be found.
   */
  autoChainFallback: z.enum(['stable-process', 'fresh']).default('stable-process'),

  /**
   * Extract sha256 record refs from structured reference fields. Defaults
   * false so wrappers do not turn unrelated hashes into provenance claims.
   * Prefer per-tool `informedByPaths` when a service has exact paths.
   */
  autoDetectInformedByFromArgs: z.boolean().default(false),

  /**
   * Opt-in `dev.atrib/attribution` MCP extension (D141 / spec §1.5.4.1).
   * When true, the wrapper presents the extension on behalf of the
   * non-adopting upstream: the proxy advertises the capability in its
   * initialize result and emits gated attestation receipts into
   * `result._meta` for clients that declare the extension on a request.
   * Default false: zero behavior change for existing wrap configs. The
   * legacy result keys are written unconditionally either way, and every
   * extension behavior degrades silently per §5.8.
   */
  extensionAttribution: z.boolean().default(false),

  /**
   * Signed action-evidence posture. The wrapper defaults to
   * `verifiable-action`; `minimal` is the explicit compatibility escape
   * hatch for operators that need the §8.1 omission posture.
   */
  evidenceMode: z.enum(['minimal', 'verifiable-action']).optional(),

  /**
   * Per-tool overrides keyed by tool name. Tools not listed get default
   * behavior (signed as tool_call records, no receipt injection).
   */
  tools: z.record(z.string(), ToolOverrideSchema).optional(),

  /**
   * Optional signed disclosure controls passed through to @atrib/mcp.
   * When present, these override the selected evidenceMode.
   *
   * `result` disclosure is incompatible with tools that use
   * `injectReceiptId`, because those records are signed before the upstream
   * result exists. @atrib/mcp logs a warning and omits result_hash on that
   * pre-call path.
   */
  disclosure: DisclosureSchema.optional(),

  /**
   * File paths. Both default to `~/.atrib/{logs,records}/<name>.{log,jsonl}`.
   * Set explicitly to override (or to an empty string to disable that file).
   */
  logFile: z.string().optional(),
  recordFile: z.string().optional(),
})

export type WrapConfig = z.infer<typeof WrapConfigSchema>

/** Load + validate config from a JSON object (already-parsed). */
export function parseConfig(raw: unknown): WrapConfig {
  return WrapConfigSchema.parse(raw)
}
