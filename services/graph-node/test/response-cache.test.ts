// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import { ResponseCache } from '../src/response-cache.js'

const body = (bytes: number) => Buffer.alloc(bytes, 1)

describe('ResponseCache', () => {
  it('drops the least recently used body once over its byte limit', () => {
    const cache = new ResponseCache(100)
    cache.set(1, 'a', body(40))
    cache.set(1, 'b', body(40))
    expect(cache.get(1, 'a')).not.toBeNull()
    cache.set(1, 'c', body(40))
    expect(cache.get(1, 'b')).toBeNull()
    expect(cache.get(1, 'a')).not.toBeNull()
    expect(cache.get(1, 'c')).not.toBeNull()
  })

  it('does not keep a body larger than the whole cache', () => {
    const cache = new ResponseCache(100)
    cache.set(1, 'a', body(40))
    cache.set(1, 'huge', body(101))
    expect(cache.get(1, 'huge')).toBeNull()
    expect(cache.get(1, 'a')).not.toBeNull()
  })

  it('counts a body that is set twice once', () => {
    const cache = new ResponseCache(100)
    cache.set(1, 'a', body(60))
    cache.set(1, 'a', body(60))
    cache.set(1, 'b', body(40))
    expect(cache.get(1, 'a')).not.toBeNull()
    expect(cache.get(1, 'b')).not.toBeNull()
  })

  it('serves nothing from an older revision', () => {
    const cache = new ResponseCache(100)
    cache.set(1, 'a', body(10))
    expect(cache.get(2, 'a')).toBeNull()
    cache.set(2, 'b', body(100))
    expect(cache.get(2, 'b')).not.toBeNull()
    expect(cache.get(1, 'a')).toBeNull()
  })
})
