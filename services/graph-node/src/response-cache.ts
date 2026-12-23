// SPDX-License-Identifier: Apache-2.0

/**
 * Serialized responses for one revision of the store, evicting the least
 * recently used.
 *
 * Bounded by bytes and not by entries: one large session's graph runs to
 * megabytes, so a count alone would let the cache outgrow everything else in
 * memory.
 */
export class ResponseCache {
  private readonly bodies = new Map<string, Buffer>()
  private revision = -1
  private bytes = 0

  constructor(private readonly maxBytes: number) {}

  get(revision: number, key: string): Buffer | null {
    if (revision !== this.revision) return null
    const body = this.bodies.get(key)
    if (!body) return null
    this.bodies.delete(key)
    this.bodies.set(key, body)
    return body
  }

  set(revision: number, key: string, body: Buffer): void {
    if (body.length > this.maxBytes) return
    if (revision !== this.revision) {
      this.bodies.clear()
      this.bytes = 0
      this.revision = revision
    }
    // Two requests for one graph can both miss and both arrive here.
    if (this.bodies.has(key)) return
    this.bodies.set(key, body)
    this.bytes += body.length
    for (const [oldestKey, oldest] of this.bodies) {
      if (this.bytes <= this.maxBytes) break
      this.bodies.delete(oldestKey)
      this.bytes -= oldest.length
    }
  }
}
