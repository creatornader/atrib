// SPDX-License-Identifier: Apache-2.0

/**
 * Tells the middleware that a tool result is unfinished when the result object
 * no longer says so itself.
 *
 * The MCP client removes `resultType` from the results the proxy gets back. The
 * proxy reads the field before that and marks the result here, so the result
 * still reaches the caller exactly as the client returned it. Internal: not
 * exported from the package.
 */

const unfinishedResults = new WeakSet<object>()

/** A present `resultType` other than `complete` means the tool has not finished. */
export function isUnfinishedResultType(resultType: unknown): boolean {
  return resultType !== undefined && resultType !== 'complete'
}

export function markUnfinishedResult(result: object): void {
  unfinishedResults.add(result)
}

export function isMarkedUnfinishedResult(result: object): boolean {
  return unfinishedResults.has(result)
}
