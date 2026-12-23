// SPDX-License-Identifier: Apache-2.0

import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

/** Keeps tests away from production. Every package's vitest.config.ts loads it. */
export const noProductionHosts = fileURLToPath(
  new URL('./scripts/no-production-hosts.mjs', import.meta.url),
)

export default defineConfig({ test: { setupFiles: [noProductionHosts] } })
