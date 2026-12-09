// SPDX-License-Identifier: Apache-2.0

/**
 * Local mirror reader for atrib-trace.
 *
 * Reads either one ATRIB_RECORD_FILE mirror or every *.jsonl mirror under
 * ~/.atrib/records/ and normalizes to bare AtribRecord shape regardless of
 * producer (wrapper-signed or emit envelope).
 *
 * Builds an in-memory index by record_hash so trace can walk informed_by
 * chains in O(1) per hop. The hash key is sha256:<64-hex> (the same form
 * informed_by entries use), so no transformation needed at lookup time.
 */

import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { loadMirrorRowIndex, type AtribRecord, type OnRecordSidecar } from '@atrib/mcp'

export interface IndexedRecord {
  record: AtribRecord
  /** sha256:<64-hex> form, matching informed_by entries. */
  record_hash: string
  /** Source file the record was read from (for debugging). */
  source: string
  /**
   * Pre-sign payload context, when the producer wrote it to the local
   * mirror as a `_local` sidecar on the envelope. Carries semantic content
   * (toolName, args, result, content) the signed AtribRecord COMMITS TO
   * via content_id / args_hash / result_hash but does not itself contain.
   * Absent on legacy bare-record entries from older mirror writes.
   */
  local?: SidecarPayload | undefined
  /**
   * Present on rows from the mirror row index, which reads `record` and
   * `local` from the file on each access. Hot loops read these instead.
   */
  context_id?: string
  timestamp?: number
  informed_by?: readonly string[]
}

/**
 * Combined sidecar shape, superset of every producer's local payload
 * (mcp-wrap writes toolName/args/result; atrib-emit writes content).
 */
export interface SidecarPayload extends OnRecordSidecar {
  content?: unknown
  producer?: string
}

const RECORDS_FILE = process.env.ATRIB_RECORD_FILE
const RECORDS_DIR = process.env.ATRIB_RECORDS_DIR ?? join(homedir(), '.atrib', 'records')

/**
 * Read every *.jsonl mirror in ATRIB_RECORDS_DIR and return an index keyed
 * by sha256:<64-hex> record_hash. Both shapes (bare AtribRecord and emit's
 * { record, proof, written_at } envelope) are supported.
 *
 * Returns the indexed map AND a flat list (newest-first by timestamp) for
 * callers that want recall-style enumeration without by-hash lookup.
 */
export function loadAllRecords(dir: string = RECORDS_DIR): {
  byHash: Map<string, IndexedRecord>
  newestFirst: IndexedRecord[]
} {
  const paths: { path: string; source: string }[] = []
  if (RECORDS_FILE) {
    paths.push({ path: RECORDS_FILE, source: basename(RECORDS_FILE) })
  } else {
    if (!existsSync(dir)) return { byHash: new Map(), newestFirst: [] }
    try {
      for (const fname of readdirSync(dir).filter((f) => f.endsWith('.jsonl'))) {
        paths.push({ path: join(dir, fname), source: fname })
      }
    } catch {
      return { byHash: new Map(), newestFirst: [] }
    }
  }
  // Indexed once per file and updated as files grow, so a long-lived host
  // does not reread and rehash the whole mirror on every walk.
  return loadMirrorRowIndex(paths)
}
