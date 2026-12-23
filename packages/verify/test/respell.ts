// SPDX-License-Identifier: Apache-2.0
import { base64urlDecode } from '@atrib/mcp'

/** Another base64url spelling of the same bytes: only unused trailing bits differ. */
export function respell(value: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const bytes = base64urlDecode(value).toString()
  for (const char of alphabet) {
    const other = value.slice(0, -1) + char
    if (other !== value && base64urlDecode(other).toString() === bytes) return other
  }
  throw new Error('value has no other spelling')
}
