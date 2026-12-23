// SPDX-License-Identifier: Apache-2.0
import { base64urlDecode, base64urlEncode } from '@atrib/mcp'

/**
 * The canonical base64url spelling of a key. The last character of a 32-byte
 * key has two unused bits, so four strings decode to the same key. A record
 * signed under another spelling does not verify; this is for keys nothing has
 * verified, such as `revoked_key` or a caller's own list, where a respelling
 * must not hide a revocation. A string that is not base64url
 * comes back unchanged.
 */
export function canonicalKey(key: string): string {
  try {
    return base64urlEncode(base64urlDecode(key))
  } catch {
    return key
  }
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** Whether a set names a canonical 32-byte key in any of its four spellings. */
export function namesKey(keys: ReadonlySet<string> | undefined, key: string): boolean {
  if (keys === undefined || keys.size === 0) return false
  const last = ALPHABET.indexOf(key.slice(-1))
  return [0, 1, 2, 3].some((bits) => keys.has(key.slice(0, -1) + ALPHABET[last + bits]))
}
