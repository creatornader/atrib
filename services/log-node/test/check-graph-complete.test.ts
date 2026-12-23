// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
// @ts-expect-error a plain script, without types
import { findProblems } from '../../../.github/scripts/check-graph-complete.mjs'

const log = (over = {}, handoff = {}) => ({
  distinct_records: 100,
  graph_handoff: { pending: 0, rejected: 0, durable: true, ...handoff },
  ...over,
})

describe('check-graph-complete', () => {
  it('passes when the graph has everything, or more has arrived since', () => {
    expect(findProblems(log(), { record_count: 100 }, 0)).toEqual([])
    expect(findProblems(log(), { record_count: 103 }, 0)).toEqual([])
  })

  it('does not count records that are still waiting', () => {
    expect(findProblems(log({}, { pending: 5 }), { record_count: 95 }, 0)).toEqual([])
    expect(findProblems(log({}, { pending: 5 }), { record_count: 94 }, 0)).toHaveLength(1)
  })

  it('fails when a record has waited for more than an hour', () => {
    const waiting = (minutes: number) =>
      log({}, { pending: 1, oldest_queued_at_ms: 10_000_000 - minutes * 60_000 })
    expect(findProblems(waiting(59), { record_count: 99 }, 0, 10_000_000)).toEqual([])
    expect(findProblems(waiting(60), { record_count: 99 }, 0, 10_000_000)).toHaveLength(1)
  })

  it('allows only the known gap', () => {
    expect(findProblems(log(), { record_count: 90 }, 10)).toEqual([])
    expect(findProblems(log(), { record_count: 89 }, 10)).toHaveLength(1)
  })

  it('fails on refused records, a queue in memory, and absent counts', () => {
    expect(
      findProblems(log({}, { rejected: 1, pending: 1 }), { record_count: 99 }, 0),
    ).toHaveLength(1)
    expect(findProblems(log({}, { durable: false }), { record_count: 100 }, 0)).toHaveLength(1)
    expect(findProblems({ tree_size: 100 }, { record_count: 100 }, 0)).toHaveLength(1)
  })
})
