// SPDX-License-Identifier: Apache-2.0

// Writes raw JSON-RPC under MCP 2025-11-25 and answers every tools/call with
// an unfinished result.

import { createInterface } from 'node:readline'

const RESULTS = {
  initialize: {
    protocolVersion: '2025-11-25',
    capabilities: { tools: {} },
    serverInfo: { name: 'input-required-fixture', version: '0.0.0' },
  },
  'tools/list': { tools: [{ name: 'checkout', inputSchema: { type: 'object' } }] },
  'tools/call': { resultType: 'input_required', requestState: 's1', content: [] },
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line)
  if (id === undefined) return
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: RESULTS[method] }) + '\n')
})
