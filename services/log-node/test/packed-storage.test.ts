// SPDX-License-Identifier: Apache-2.0

import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { computeInclusionProof, computeRoot } from '@atrib/mcp'
import { ENTRY_SIZE } from '../src/entry.js'
import { PackedRows } from '../src/packed-rows.js'
import { RecordIndex } from '../src/record-index.js'
import { createMerkleTree } from '../src/tree.js'

/** An entry whose record hash starts with `prefix` and ends with `id`. */
function entry(id: number, prefix = id * 2_654_435_761): Uint8Array {
  const bytes = new Uint8Array(ENTRY_SIZE)
  const view = new DataView(bytes.buffer)
  view.setUint32(1, prefix >>> 0)
  view.setUint32(29, id)
  return bytes
}

const recordHash = (bytes: Uint8Array) => bytes.subarray(1, 33)

describe('PackedRows', () => {
  it('returns every row across chunk boundaries, and nothing outside', () => {
    const rows = new PackedRows(4)
    for (let i = 0; i < 9_000; i++) rows.push(new Uint8Array([i, i >> 8, 7, 9]))
    expect(rows.length).toBe(9_000)
    for (const i of [0, 1, 4_095, 4_096, 8_191, 8_192, 8_999]) {
      expect([...rows.get(i)!]).toEqual([i & 255, i >> 8, 7, 9])
    }
    for (const i of [-1, 9_000, 0.5, NaN]) expect(rows.get(i)).toBeUndefined()
  })

  it('refuses a row of another length', () => {
    expect(() => new PackedRows(4).push(new Uint8Array(3))).toThrow(/expected 4 bytes/)
  })
})

describe('MerkleTree across chunk boundaries', () => {
  it('matches the reference root and proof', () => {
    const tree = createMerkleTree()
    const entries = Array.from({ length: 4_099 }, (_, i) => entry(i))
    for (const e of entries) tree.append(e)
    expect(tree.root()).toEqual(computeRoot(entries))
    expect(tree.inclusionProof(4_097)).toEqual(computeInclusionProof(4_097, entries))
  })

  it('does not keep entries on the JavaScript heap', () => {
    setFlagsFromString('--expose-gc')
    const gc = runInNewContext('gc') as () => void
    const tree = createMerkleTree()
    const index = new RecordIndex(tree)
    gc()
    const before = process.memoryUsage().heapUsed
    const entries = 50_000
    for (let i = 0; i < entries; i++) tree.append(entry(i))
    expect(index.find(recordHash(entry(entries - 1)))).toBe(entries - 1)
    gc()
    expect((process.memoryUsage().heapUsed - before) / entries).toBeLessThan(100)
  })
})

describe('RecordIndex', () => {
  it('finds each record at its first entry, and counts the repeats', () => {
    const tree = createMerkleTree()
    const index = new RecordIndex(tree)
    for (let i = 0; i < 3_000; i++) tree.append(entry(i))
    expect(index.repeated).toBe(0)
    tree.append(entry(5))
    tree.append(entry(5))
    tree.append(entry(3_000))
    for (const i of [0, 5, 511, 512, 2_999]) expect(index.find(recordHash(entry(i)))).toBe(i)
    expect(index.find(recordHash(entry(3_000)))).toBe(3_002)
    expect(index.find(recordHash(entry(4_000)))).toBeUndefined()
    expect(index.repeated).toBe(2)
  })

  it('stays fast when hashes are chosen to share a slot', () => {
    const tree = createMerkleTree()
    const index = new RecordIndex(tree)
    const entries = 60_000
    // Equal low bits put all of them in one place without a secret in the mix.
    for (let i = 0; i < entries; i++) tree.append(entry(i, i * 2 ** 16))
    const start = performance.now()
    expect(index.find(recordHash(entry(entries - 1, (entries - 1) * 2 ** 16)))).toBe(entries - 1)
    expect(performance.now() - start).toBeLessThan(2_000)
  })

  it('tells apart records whose hashes start alike', () => {
    const tree = createMerkleTree()
    const index = new RecordIndex(tree)
    for (let i = 0; i < 40; i++) tree.append(entry(i, 0xffff_ffff))
    for (let i = 0; i < 40; i++) expect(index.find(recordHash(entry(i, 0xffff_ffff)))).toBe(i)
    expect(index.find(recordHash(entry(99, 0xffff_ffff)))).toBeUndefined()
    expect(index.repeated).toBe(0)
  })
})
