// SPDX-License-Identifier: Apache-2.0

const ROWS_PER_CHUNK = 4096

/**
 * An append-only list of byte strings that all have one length.
 *
 * As separate Uint8Arrays, an entry and its hashes cost about four times their
 * size in object overhead, on the JavaScript heap. Here they sit back to back in
 * large buffers outside it, so a row costs its own bytes.
 */
export class PackedRows {
  private readonly chunks: Uint8Array[] = []
  private count = 0

  constructor(private readonly rowBytes: number) {}

  get length(): number {
    return this.count
  }

  push(row: Uint8Array): void {
    if (row.length !== this.rowBytes) {
      throw new Error(`PackedRows: expected ${this.rowBytes} bytes, got ${row.length}`)
    }
    const slot = this.count % ROWS_PER_CHUNK
    if (slot === 0) this.chunks.push(new Uint8Array(ROWS_PER_CHUNK * this.rowBytes))
    this.chunks.at(-1)!.set(row, slot * this.rowBytes)
    this.count += 1
  }

  /** The row at `index`, as a view that must not be written to. */
  get(index: number): Uint8Array | undefined {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) return undefined
    const start = (index % ROWS_PER_CHUNK) * this.rowBytes
    return this.chunks[Math.floor(index / ROWS_PER_CHUNK)]!.subarray(start, start + this.rowBytes)
  }
}
