// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process'
import { get } from 'node:https'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

// The guard is shared by every package (scripts/no-production-hosts.mjs). It is
// tested here because @atrib/log-dev is what tests should talk to instead.
describe('the test guard against production', () => {
  it('refuses fetch at the call', () => {
    expect(() => fetch('https://log.atrib.dev/v1/entries')).toThrow(/refusing to reach production/)
    expect(() => fetch(new Request('https://archive.atrib.dev/v1'))).toThrow(/refusing/)
  })

  it('refuses https, which does not go through fetch', async () => {
    const error = await new Promise<Error>((resolve) => {
      get('https://log.atrib.dev/v1/stats').on('error', resolve)
    })
    expect(error.message).toMatch(/refusing to reach production/)
  })

  it('reaches the Node processes a test starts', async () => {
    const run = promisify(execFile)(process.execPath, [
      '-e',
      "fetch('https://log.atrib.dev/v1/stats')",
    ])
    await expect(run).rejects.toThrow(/refusing to reach production/)
  })

  it('leaves a local address alone, whatever its query says', async () => {
    await expect(fetch('http://127.0.0.1:1/?u=https://log.atrib.dev')).rejects.toThrow(
      /fetch failed/,
    )
  })
})
