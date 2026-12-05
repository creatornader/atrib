// Local JSONL mirror, same convention as the wrapper, so atrib-recall
// surfaces emit-signed records identically to wrapper-signed ones. Each
// line is one envelope around a signed AtribRecord plus optional proof
// and an OPTIONAL `_local` sidecar carrying pre-sign payload content.
//
// The `_local` sidecar is the local-only complement to the public log.
// Public log gets only the signed AtribRecord. For explicit emits, args_hash
// commits to the original content by default, while the local mirror keeps
// the pre-sign content so consumers (recall, trace, summarize) can surface
// semantic context, `topics`, `what`, `why_noted`, alongside the
// cryptographic evidence. Without the sidecar, mirror readers see only
// event_type + hashes and must guess at semantics.
//
// Sidecar shape rules:
//   - Lives at the ENVELOPE level (not inside `record`). Never affects
//     the signature, the signed bytes only ever contain the canonical
//     AtribRecord fields.
//   - Marked with underscore prefix (`_local`) per Python/etc. convention
//     for "private to this layer".
//   - Stripped at submission time by construction: the submission queue
//     only ever sees the bare AtribRecord, so the sidecar can never
//     leak to the public log.
//   - Backward-compatible: existing mirror entries with no `_local`
//     parse identically; readers must tolerate its absence.
//
// v1 keeps this minimal: append-only, no rotation, no compression. Path
// defaults to ATRIB_MIRROR_FILE, then to a per-agent file under
// ~/.atrib/records.

import { createFileSubmissionOutbox, type SubmissionOutbox } from '@atrib/mcp'
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AtribRecord, DelegationCertificate } from '@atrib/mcp'
import type { ProofBundle } from '@atrib/mcp'

/**
 * Pre-sign payload preserved locally. For atrib-emit, this is the original
 * `content: { what, why_noted, topics, ... }` object the caller passed.
 * Free-form per event_type (the same way `content` is on the input schema).
 */
export type LocalSidecar = {
  /** Original pre-sign content payload as supplied by the caller. */
  content?: Record<string, unknown>
  /** Producer that emitted this record, for cross-source disambiguation. */
  producer?: string
  /** The §1.11 certificate for the signing key, when the caller passed one. */
  delegation_cert?: DelegationCertificate
}

export interface MirrorLine {
  record: AtribRecord
  proof: ProofBundle | null
  written_at: number
  /** Optional local-only sidecar; absent on legacy entries. */
  _local?: LocalSidecar
}

let ensuredDirs = new Set<string>()

export function resolveMirrorWritePath(explicitPath?: string): string {
  return (
    explicitPath ??
    process.env['ATRIB_MIRROR_FILE'] ??
    join(
      homedir(),
      '.atrib',
      'records',
      `atrib-emit-${process.env['ATRIB_AGENT'] ?? 'claude-code'}.jsonl`,
    )
  )
}

/**
 * Append one record + optional proof + optional local sidecar to the
 * mirror file. Failures log with the atrib-emit prefix and otherwise
 * no-op, per §5.8 the mirror is best-effort and never blocks the
 * agent.
 */
export async function mirrorRecord(
  record: AtribRecord,
  proof: ProofBundle | null,
  localSidecar?: LocalSidecar,
  explicitPath?: string,
): Promise<void> {
  const path = resolveMirrorWritePath(explicitPath)
  const line: MirrorLine = { record, proof, written_at: Date.now() }
  if (localSidecar) {
    line._local = localSidecar
  }
  try {
    if (!ensuredDirs.has(path)) {
      await mkdir(dirname(path), { recursive: true })
      ensuredDirs.add(path)
    }
    await appendFile(path, JSON.stringify(line) + '\n', 'utf-8')
  } catch (e) {
    console.warn('atrib-emit: mirror append failed', e instanceof Error ? e.message : String(e))
  }
}

const SUBMISSION_OUTBOX_DIR_NAME = '.atrib-submission-outbox-v1'

/**
 * The durable outbox kept beside a mirror file. A signer killed after it
 * mirrored a record but before the log confirmed it leaves an entry here,
 * and the next write process that shares the mirror directory resends it.
 * `ATRIB_SUBMISSION_OUTBOX=off` disables it for a host that wants none.
 */
export function resolveSubmissionOutbox(
  option: SubmissionOutbox | false | undefined,
  mirrorPath: string | undefined,
): SubmissionOutbox | undefined {
  if (option === false) return undefined
  if (option !== undefined) return option
  if (process.env['ATRIB_SUBMISSION_OUTBOX'] === 'off') return undefined
  return createFileSubmissionOutbox({
    dir: join(dirname(resolveMirrorWritePath(mirrorPath)), SUBMISSION_OUTBOX_DIR_NAME),
  })
}
