// SPDX-License-Identifier: Apache-2.0

/**
 * The framing shared by the holder clients (§1.13.11, §1.13.12): one
 * newline-terminated JSON request per connection, answered by one
 * newline-terminated JSON response with `"v":1`, and the checks a client
 * makes on the socket before it asks.
 */

import { connect } from 'node:net'
import { lstatSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_RESPONSE_BYTES = 64 * 1024

/**
 * Refuse a socket that is a symbolic link, that belongs to an account not
 * in `allowedUids`, or that is in a directory that belongs to an account
 * not in `allowedUids` or that a group or other users can write. Only that
 * directory is checked, not its ancestors. Where the platform has no uids,
 * only the link and directory-mode checks apply.
 */
export function checkHolderSocket(
  socketPath: string,
  label: string,
  allowedUids: ReadonlyArray<number>,
): void {
  let sock: ReturnType<typeof lstatSync>
  let dir: ReturnType<typeof statSync>
  try {
    sock = lstatSync(socketPath)
    dir = statSync(dirname(socketPath))
  } catch (error) {
    throw new Error(`atrib: ${label} socket: ${(error as Error).message}`, { cause: error })
  }
  if (sock.isSymbolicLink()) {
    throw new Error(`atrib: ${label} socket is a symbolic link`)
  }
  const checkUids = typeof process.getuid === 'function'
  if (checkUids && !allowedUids.includes(sock.uid)) {
    throw new Error(`atrib: ${label} socket belongs to another account`)
  }
  if (checkUids && !allowedUids.includes(dir.uid)) {
    throw new Error(`atrib: ${label} socket directory belongs to another account`)
  }
  if ((dir.mode & 0o022) !== 0) {
    throw new Error(`atrib: ${label} socket directory is writable by group or others`)
  }
}

/** Send one request and read one v1 answer, within `timeoutMs`. */
export function requestHolder(
  socketPath: string,
  body: unknown,
  timeoutMs: number,
  label: string,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect({ path: socketPath })
    const streamDecoder = new TextDecoder()
    let text = ''
    let size = 0
    let settled = false
    const finish = (error: Error | null, value?: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value as Record<string, unknown>)
    }
    const timer = setTimeout(
      () => finish(new Error(`atrib: ${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(body)}\n`)
    })
    socket.on('data', (chunk: Uint8Array) => {
      size += chunk.length
      if (size > MAX_RESPONSE_BYTES) {
        finish(new Error(`atrib: ${label} response too large`))
        return
      }
      text += streamDecoder.decode(chunk, { stream: true })
      const newline = text.indexOf('\n')
      if (newline === -1) return
      try {
        const parsed: unknown = JSON.parse(text.slice(0, newline))
        if (!isRecord(parsed) || parsed['v'] !== 1) {
          finish(new Error(`atrib: ${label} response is not a v1 object`))
          return
        }
        finish(null, parsed)
      } catch {
        finish(new Error(`atrib: ${label} response is not JSON`))
      }
    })
    socket.on('error', (error: Error) =>
      finish(new Error(`atrib: ${label} socket: ${error.message}`)),
    )
    socket.on('end', () =>
      finish(new Error(`atrib: ${label} closed the connection without answering`)),
    )
  })
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
