// SPDX-License-Identifier: Apache-2.0

/* eslint-disable no-console -- This is a CLI check script: stdout is its output. */

/**
 * Compare what the log holds with what the graph holds.
 *
 * The log hands each record to graph-node and keeps it queued until graph-node
 * takes it (D202 in DECISIONS.md). This is the independent check that the two
 * still agree, by count, whatever the reason they might not.
 *
 * Env:
 *   LOG_ORIGIN           default https://log.atrib.dev
 *   GRAPH_ORIGIN         default https://graph.atrib.dev
 *   GRAPH_KNOWN_MISSING  records already known to be missing, default 0
 */

import { pathToFileURL } from 'node:url'

const MAX_WAIT_MINUTES = 60

/**
 * @param log log-node's /v1/stats, read before the graph's so that a record
 *   arriving in between cannot look missing
 * @param graph graph-node's /v1/stats
 * @param now the current time in milliseconds
 * @returns the problems found, empty when the graph is complete
 */
export function findProblems(log, graph, knownMissing, now = Date.now()) {
  const handoff = log.graph_handoff
  if (![log.distinct_records, graph.record_count, handoff?.pending].every(Number.isInteger)) {
    return ['a count is absent from /v1/stats, so nothing was compared']
  }
  const problems = []
  const missing = log.distinct_records - graph.record_count - handoff.pending
  if (missing > knownMissing) {
    problems.push(
      `the graph lacks ${missing} records that are not waiting to be handed over (${knownMissing} known)`,
    )
  }
  if (handoff.rejected > 0) problems.push(`the graph refused ${handoff.rejected} records`)
  if (!handoff.durable) problems.push('the queue of records for the graph has failed or is full')
  const waitedMinutes = Math.floor((now - (handoff.oldest_queued_at_ms ?? now)) / 60_000)
  if (waitedMinutes >= MAX_WAIT_MINUTES) {
    problems.push(`the graph has not taken a record in ${waitedMinutes} minutes of trying`)
  }
  return problems
}

async function readStats(origin) {
  const response = await fetch(`${origin.replace(/\/$/, '')}/v1/stats`, {
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`${origin}/v1/stats returned ${response.status}`)
  return response.json()
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const log = await readStats(process.env.LOG_ORIGIN ?? 'https://log.atrib.dev')
  const graph = await readStats(process.env.GRAPH_ORIGIN ?? 'https://graph.atrib.dev')
  console.log(
    `log: ${log.distinct_records} records, handoff ${JSON.stringify(log.graph_handoff)}; graph: ${graph.record_count} records`,
  )
  const problems = findProblems(log, graph, Number(process.env.GRAPH_KNOWN_MISSING ?? 0))
  for (const problem of problems) console.error(`::error::${problem}`)
  if (problems.length > 0) process.exitCode = 1
}
