import { defineConfig } from 'vitest/config'
import { noProductionHosts } from '../../vitest.shared.js'

export default defineConfig({
  test: {
    setupFiles: [noProductionHosts, './test/setup.ts'],
  },
})
