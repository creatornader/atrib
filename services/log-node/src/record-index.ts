// SPDX-License-Identifier: Apache-2.0

import { randomInt } from 'node:crypto'
import type { MerkleTree } from './tree.js'

/**
 * Finds the entry that holds a record, by record hash.
 *
 * An open-addressed table of entry indexes. The hashes stay in the tree, so a
 * record costs at most 16 bytes here. It catches up from the tree on each
 * lookup, which covers every append path.
 */
export class RecordIndex {
  private slots = new Uint32Array(1024) // entry index + 1, 0 when free
  private indexed = 0
  private repeatedCount = 0
  // Secret odd multipliers, so nobody can choose records whose hashes share a
  // slot and make every lookup long.
  private readonly mixA = randomInt(2 ** 31) * 2 + 1
  private readonly mixB = randomInt(2 ** 31) * 2 + 1

  constructor(private readonly tree: MerkleTree) {}

  /** The first entry that holds the record. */
  find(recordHash: Uint8Array): number | undefined {
    this.catchUp()
    const entry = this.slots[this.slotOf(recordHash)]!
    return entry === 0 ? undefined : entry - 1
  }

  /** How many entries hold a record that an earlier entry already holds. */
  get repeated(): number {
    this.catchUp()
    return this.repeatedCount
  }

  private catchUp(): void {
    for (; this.indexed < this.tree.size; this.indexed++) {
      if (this.indexed * 2 >= this.slots.length) this.grow()
      const slot = this.slotOf(this.recordHash(this.indexed))
      if (this.slots[slot] === 0) this.slots[slot] = this.indexed + 1
      else this.repeatedCount += 1
    }
  }

  private grow(): void {
    const entries = this.slots.filter((entry) => entry !== 0)
    this.slots = new Uint32Array(this.slots.length * 2)
    for (const entry of entries) this.slots[this.slotOf(this.recordHash(entry - 1))] = entry
  }

  /** The slot that holds this record, or the free one where it belongs. */
  private slotOf(recordHash: Uint8Array): number {
    const mask = this.slots.length - 1
    const words = new DataView(recordHash.buffer, recordHash.byteOffset, 8)
    let mixed = Math.imul(words.getUint32(0), this.mixA) ^ Math.imul(words.getUint32(4), this.mixB)
    mixed = Math.imul(mixed ^ (mixed >>> 16), this.mixA)
    mixed ^= mixed >>> 16
    for (let slot = mixed & mask; ; slot = (slot + 1) & mask) {
      const entry = this.slots[slot]!
      if (entry === 0 || bytesEqual(this.recordHash(entry - 1), recordHash)) return slot
    }
  }

  private recordHash(index: number): Uint8Array {
    return this.tree.entryBytes(index).subarray(1, 33)
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false
  return true
}
