// SPDX-License-Identifier: Apache-2.0

import { createJsonCommitment, createToolNameCommitment, verifyJsonCommitment } from '@atrib/mcp'
import type { AttestInput, AttestResult } from './attest.js'

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export interface ActionExecutionContext {
  /** Signed request record. Null record_hash means attribution degraded. */
  request: AttestResult
}

export interface ActionInput<TArgs extends JsonObject, TResult extends JsonValue> {
  /** Verbatim local action name. Only its SHA-256 commitment enters signed bytes. */
  name: string
  /** JSON arguments committed with a fresh 16-byte salt. */
  args: TArgs
  /** Application-owned execution boundary. */
  execute: (context: ActionExecutionContext) => Promise<TResult> | TResult
  context_id?: string
  informed_by?: string[]
  allow_unresolved_informed_by?: boolean
}

export interface ActionSuccess<TResult extends JsonValue> {
  ok: true
  /** What `execute` returned, unchanged, even when it could not be committed. */
  result: TResult
  request: AttestResult
  outcome: AttestResult
}

export interface ActionFailure {
  ok: false
  /** What `execute` threw. Recording failures never appear here. */
  error: unknown
  request: AttestResult
  outcome: AttestResult
}

export type ActionResult<TResult extends JsonValue> = ActionSuccess<TResult> | ActionFailure

export type AttestActionRecord = (input: AttestInput) => Promise<AttestResult>

interface CommittedJson {
  /** Copy of the committed value. Later changes to the original do not reach it. */
  body: JsonValue
  hash: string
  salt: string
}

/** Commit to a value and copy it. Throws when the value is not JCS JSON. */
function commitJson(value: unknown): CommittedJson {
  const commitment = createJsonCommitment(value, 'salted-sha256')
  const body = JSON.parse(JSON.stringify(value)) as JsonValue
  if (!verifyJsonCommitment(body, commitment)) {
    throw new TypeError('atrib: value changed while it was being committed')
  }
  return { body, hash: commitment.hash, salt: commitment.salt }
}

function commitFailure(error: unknown): CommittedJson {
  try {
    return commitJson({
      isError: true,
      error: {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      },
    })
  } catch {
    // The error's own text cannot be committed. The failure itself still can.
    return commitJson({ isError: true })
  }
}

/** Never throws, even for a thrown value that has no string form. */
function describeError(error: unknown): string {
  try {
    return String(error)
  } catch {
    return 'unknown error'
  }
}

function warn(message: string): string {
  // eslint-disable-next-line no-console
  console.warn(message)
  return message
}

function notRecorded(warning: string): AttestResult {
  return {
    record_hash: null,
    context_id: null,
    log_index: null,
    inclusion_proof: null,
    via: 'none',
    warnings: [warning],
  }
}

/**
 * The exported runner accepts any `attest`. Reject a value that is not a
 * result here, so that reading it later cannot throw after execution.
 */
function requireAttestResult(value: unknown): AttestResult {
  const result = value as Partial<AttestResult> | null | undefined
  if (result?.record_hash !== null && typeof result?.record_hash !== 'string') {
    throw new TypeError('atrib: attest returned no result')
  }
  return Array.isArray(result.warnings)
    ? (result as AttestResult)
    : ({ ...result, warnings: [] } as unknown as AttestResult)
}

/** §5.8: a recording error becomes a warning and never reaches the caller. */
async function attestSafely(
  attest: AttestActionRecord,
  phase: 'request' | 'outcome',
  input: AttestInput,
): Promise<AttestResult> {
  try {
    return requireAttestResult(await attest(input))
  } catch (error) {
    return notRecorded(warn(`atrib: action ${phase} not recorded: ${describeError(error)}`))
  }
}

type Execution<TResult> = { ok: true; result: TResult } | { ok: false; error: unknown }

/** The only place an application error is caught. No attribution code runs here. */
async function runExecute<TArgs extends JsonObject, TResult extends JsonValue>(
  input: ActionInput<TArgs, TResult>,
  request: AttestResult,
): Promise<Execution<TResult>> {
  try {
    return { ok: true, result: await input.execute({ request }) }
  } catch (error) {
    return { ok: false, error }
  }
}

/**
 * Run one application action through the recommended paired evidence path.
 *
 * The request is signed before execution. A linked terminal outcome is signed
 * for both success and failure. Attribution failures never block execution and
 * never change the reported outcome:
 *
 * - Arguments that cannot be committed: the action runs and nothing is signed.
 *   The write path would otherwise fill args_hash with a hash of other content.
 * - A result that cannot be committed: the outcome is signed without
 *   result_hash, with a warning. Only the unsigned local body then says it
 *   succeeded, and verifiers report the result as uncommitted.
 */
export async function runVerifiableAction<TArgs extends JsonObject, TResult extends JsonValue>(
  attest: AttestActionRecord,
  input: ActionInput<TArgs, TResult>,
): Promise<ActionResult<TResult>> {
  const name = input.name
  if (name.trim() === '') {
    throw new TypeError('atrib: action name must not be empty')
  }

  let toolName: string
  let args: CommittedJson
  try {
    toolName = createToolNameCommitment(name)
    args = commitJson(input.args)
  } catch (error) {
    const warning = warn(
      `atrib: action not recorded: arguments cannot be committed: ${describeError(error)}`,
    )
    const request = notRecorded(warning)
    const execution = await runExecute(input, request)
    return { ...execution, request, outcome: notRecorded(warning) }
  }

  // Copied, so that execute cannot change what the outcome cites.
  const informedBy = Array.isArray(input.informed_by) ? [...input.informed_by] : input.informed_by
  const references = {
    ...(informedBy !== undefined ? { informed_by: informedBy } : {}),
    ...(input.allow_unresolved_informed_by !== undefined
      ? { allow_unresolved_informed_by: input.allow_unresolved_informed_by }
      : {}),
  }

  const request = await attestSafely(attest, 'request', {
    event_type: 'tool_call',
    content: {
      action_phase: 'request',
      tool_name: name,
      args: args.body,
    },
    tool_name: toolName,
    args_hash: args.hash,
    args_salt: args.salt,
    ...(input.context_id !== undefined ? { context_id: input.context_id } : {}),
    ...references,
  })

  const linkedContext = request.context_id ?? input.context_id
  const linkedHash = request.record_hash
  const outcomeBase = {
    event_type: 'tool_call',
    tool_name: toolName,
    args_hash: args.hash,
    args_salt: args.salt,
    ...(linkedContext !== undefined && linkedContext !== null ? { context_id: linkedContext } : {}),
    ...(linkedHash !== null ? { chain_root: linkedHash, informed_by: [linkedHash] } : references),
  } satisfies Omit<AttestInput, 'content'>

  const execution = await runExecute(input, request)

  let committed: CommittedJson | undefined
  let commitWarning: string | undefined
  try {
    committed = execution.ok ? commitJson(execution.result) : commitFailure(execution.error)
  } catch (error) {
    commitWarning = warn(
      `atrib: action result cannot be committed, result_hash omitted: ${describeError(error)}`,
    )
  }

  const outcome = await attestSafely(attest, 'outcome', {
    ...outcomeBase,
    content: {
      action_phase: 'outcome',
      tool_name: name,
      args: args.body,
      ...(committed !== undefined ? { result: committed.body } : { result_committed: false }),
      is_error: !execution.ok,
    },
    ...(committed !== undefined
      ? { result_hash: committed.hash, result_salt: committed.salt }
      : {}),
  })

  return {
    ...execution,
    request,
    outcome:
      commitWarning !== undefined
        ? { ...outcome, warnings: [commitWarning, ...outcome.warnings] }
        : outcome,
  }
}
