// SPDX-License-Identifier: Apache-2.0

import manifest from '../package.json' with { type: 'json' }

/** package.json pins both exactly, so a dependency update moves what the trace records with it. */
export const CODEMODE_VERSION = manifest.dependencies['@cloudflare/codemode']
export const CODEMODE_RUNTIME_VERSION = `@cloudflare/codemode@${CODEMODE_VERSION}`
export const AGENTS_SDK_VERSION = `agents@${manifest.dependencies.agents}`
