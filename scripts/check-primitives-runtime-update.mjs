#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/* global process */

import assert from 'node:assert/strict'
import {
  RUNTIME_MODES,
  endpointProbeSettled,
  healthSettled,
  normalizePrimitiveLaunchAgent,
  parseArgs,
  selectTargetLaunchAgents,
  validateHealthPayload,
  validateRecallProbePayload,
  validateToolSurfacePayload,
} from './update-primitives-runtime.mjs'

const root = '/workspace/atrib'
// The attest/recall two-verb surface (D164): three mounts serve the
// seventeen-tool alias-window union.
const expectedPrimitiveVersions = {
  attest: { package: '@atrib/attest', version: '0.0.0' },
  recall: { package: '@atrib/recall', version: '0.14.7' },
  summarize: { package: '@atrib/summarize', version: '0.4.23' },
}
const expectedPrimitiveTools = {
  attest: ['atrib-annotate', 'atrib-revise', 'attest', 'emit'],
  recall: [
    'atrib-verify',
    'recall',
    'recall_annotations',
    'recall_by_content',
    'recall_by_signer',
    'recall_my_attribution_history',
    'recall_orphans',
    'recall_revisions',
    'recall_session_chain',
    'recall_walk',
    'trace',
    'trace_forward',
  ],
  summarize: ['summarize'],
}
const allExpectedTools = Object.values(expectedPrimitiveTools).flat()

assert.equal(RUNTIME_MODES.atribd.topology, 'required')

function primitiveContractsFixture() {
  return Object.fromEntries(
    Object.entries(expectedPrimitiveTools).map(([primitive, mountedTools]) => [
      primitive,
      {
        status: 'pass',
        package: expectedPrimitiveVersions[primitive].package,
        version: expectedPrimitiveVersions[primitive].version,
        mounted_tools: mountedTools,
        missing_tools: [],
        unexpected_tools: [],
      },
    ]),
  )
}

function behavioralProbesFixture() {
  return {
    recall: {
      status: 'pass',
      probe_kind: 'read-only',
      mutates_log_on_call: false,
      tool_names: expectedPrimitiveTools.recall,
    },
    summarize: {
      status: 'pass',
      probe_kind: 'schema-only',
      mutates_log_on_call: false,
      tool_names: expectedPrimitiveTools.summarize,
    },
    attest: {
      status: 'skipped',
      probe_kind: 'not-available',
      mutates_log_on_call: true,
      tool_names: expectedPrimitiveTools.attest,
      reason: 'write primitive has no validate-only contract',
    },
  }
}

const validPlist = {
  Label: 'com.nader.atrib-primitives.codex',
  WorkingDirectory: root,
  ProgramArguments: [
    '/opt/homebrew/bin/node',
    '/workspace/atrib/services/atrib-primitives/dist/index.js',
    '--transport',
    'streamable-http',
    '--host',
    '127.0.0.1',
    '--port',
    '8796',
    '--path',
    '/mcp',
    '--json',
  ],
}

const valid = normalizePrimitiveLaunchAgent(validPlist, '/tmp/codex.plist', { root })
assert.equal(valid.eligible, true)
assert.equal(valid.profile, 'codex')
assert.equal(valid.endpoint, 'http://127.0.0.1:8796/mcp')
assert.equal(valid.health_endpoint, 'http://127.0.0.1:8796/mcp/health')

const wrongRoot = normalizePrimitiveLaunchAgent(
  { ...validPlist, WorkingDirectory: '/workspace/other' },
  '/tmp/codex.plist',
  { root },
)
assert.equal(wrongRoot.eligible, false)
assert.match(wrongRoot.reasons.join('\n'), /working directory/)

const remoteEndpoint = normalizePrimitiveLaunchAgent(
  {
    ...validPlist,
    ProgramArguments: validPlist.ProgramArguments.map((arg) =>
      arg === '127.0.0.1' ? 'example.com' : arg,
    ),
  },
  '/tmp/codex.plist',
  { root },
)
assert.equal(remoteEndpoint.eligible, false)
assert.match(remoteEndpoint.reasons.join('\n'), /endpoint is not loopback/)

const selected = selectTargetLaunchAgents([valid, wrongRoot], ['codex'])
assert.deepEqual(
  selected.map((agent) => agent.label),
  ['com.nader.atrib-primitives.codex'],
)

assert.deepEqual(parseArgs(['--', '--profile', 'codex,claude-code', '--skip-build']).profiles, [
  'codex',
  'claude-code',
])

assert.equal(
  endpointProbeSettled({
    report: {
      sessions: {
        active: 1,
        active_http_requests: 1,
        active_http_connections: 1,
      },
      tool_calls: {
        active_tool_calls: 0,
      },
    },
  }),
  true,
)

assert.equal(
  endpointProbeSettled({
    report: {
      sessions: {
        active: 1,
        active_http_requests: 1,
        active_http_connections: 1,
      },
      tool_calls: {
        active_tool_calls: 1,
      },
    },
  }),
  false,
)

const health = validateHealthPayload(
  {
    status: 'healthy',
    report: {
      primitive_runtime: {
        pid: 123,
        version: '0.1.17',
        recall_contract: {
          status: 'pass',
          coverage_version: 'coverage-v1',
          content_index_version: 'content-index-v1',
        },
        primitive_contracts: primitiveContractsFixture(),
        behavioral_probes: behavioralProbesFixture(),
      },
    },
  },
  { expectedRuntimeVersion: '0.1.17', expectedPrimitiveVersions },
)
assert.equal(health.pid, 123)
assert.equal(health.recall_contract, 'pass')
assert.equal(health.primitive_contracts.attest.status, 'pass')
assert.equal(health.primitive_contracts.recall.tool_count, 12)
assert.equal(health.behavioral_probes.recall.status, 'pass')
assert.equal(health.behavioral_probes.attest.status, 'skipped')

assert.throws(
  () =>
    validateHealthPayload(
      {
        status: 'healthy',
        report: {
          primitive_runtime: {
            version: '0.1.16',
            recall_contract: {},
            primitive_contracts: {},
            behavioral_probes: {},
          },
        },
      },
      { expectedRuntimeVersion: '0.1.17' },
    ),
  /primitive health contract failed/,
)

const recall = validateRecallProbePayload({
  runtime: {
    package: '@atrib/recall',
    version: '0.14.3',
    coverage_version: 'coverage-v1',
    content_index_version: 'content-index-v1',
  },
  evidence_mode: 'bounded',
  evidence_status: 'partial',
  searched_records: 10,
  coverage: {
    index: {
      version: 'content-index-v1',
      status: 'memory_only',
    },
  },
})
assert.equal(recall.coverage_index_status, 'memory_only')
assert.equal(recall.content_index_version, 'content-index-v1')

const toolSurface = validateToolSurfacePayload(allExpectedTools.map((name) => ({ name })))
assert.equal(toolSurface.tool_count, 17)

assert.throws(
  () => validateToolSurfacePayload([{ name: 'emit' }]),
  /primitive tool surface probe failed/,
)

assert.throws(
  () =>
    validateRecallProbePayload({
      runtime: { coverage_version: 'coverage-v1' },
      coverage: {},
    }),
  /runtime.content_index_version/,
)

// atribd runtime mode (P046): stateless daemon LaunchAgents, daemon health
// shape with top-level contract blocks, requests counters, and no sessions
// block.

const atribdPlist = {
  Label: 'com.nader.atribd.claude-code',
  WorkingDirectory: root,
  ProgramArguments: [
    '/opt/homebrew/bin/node',
    '/workspace/atrib/services/atribd/dist/index.js',
    '--transport',
    'streamable-http',
    '--host',
    '127.0.0.1',
    '--port',
    '8796',
    '--path',
    '/mcp',
    '--json',
  ],
}

const atribdAgent = normalizePrimitiveLaunchAgent(atribdPlist, '/tmp/atribd.plist', {
  root,
  mode: 'atribd',
})
assert.equal(atribdAgent.eligible, true)
assert.equal(atribdAgent.profile, 'claude-code')
assert.equal(atribdAgent.endpoint, 'http://127.0.0.1:8796/mcp')

const legacyUnderAtribd = normalizePrimitiveLaunchAgent(validPlist, '/tmp/codex.plist', {
  root,
  mode: 'atribd',
})
assert.equal(legacyUnderAtribd.eligible, false)
assert.match(legacyUnderAtribd.reasons.join('\n'), /not a atribd host/)

assert.equal(parseArgs(['--runtime', 'atribd']).runtime, 'atribd')
assert.throws(() => parseArgs(['--runtime', 'nonsense']), /unknown runtime mode/)

function atribdHealthBody() {
  return {
    status: 'healthy',
    report: {
      daemon: {
        name: 'atribd',
        pid: 456,
        version: '0.1.0',
        transport: 'streamable-http-stateless',
        transport_adapter: 'v2-dual-era-per-request',
        protocol_version: '2026-07-28',
      },
      recall_contract: {
        status: 'pass',
        coverage_version: 'coverage-v1',
        content_index_version: 'content-index-v1',
      },
      primitive_contracts: primitiveContractsFixture(),
      behavioral_probes: behavioralProbesFixture(),
      requests: {
        served: 3,
        rejected_header_mismatch: 0,
        rejected_missing_context: 0,
      },
      compatibility: {
        schema: 'atrib.mcp-compatibility-observability.v1',
        profile: 'claude-code',
        observation_started_at: '2026-07-28T00:00:00.000Z',
        updated_at: '2026-07-28T00:00:01.000Z',
        modern_requests: 3,
        legacy_requests: 0,
        legacy_after_modern_requests: 0,
        clients: {},
        protocols: {},
        expected_modern: true,
        privacy: {
          request_bodies_recorded: false,
          context_ids_recorded: false,
          network_identifiers_recorded: false,
          client_labels_bounded: 16,
          protocol_labels_bounded: 8,
        },
        removal_policy: {
          sustained_zero_window_ms: 2_592_000_000,
          announcement_required: true,
        },
        removal_readiness: {
          status: 'blocked',
          zero_since: '2026-07-28T00:00:00.000Z',
          observed_zero_ms: 1_000,
          remaining_ms: 2_591_999_000,
          reasons: ['sustained-zero window incomplete'],
        },
      },
      idempotency: {
        schema: 'atrib.mcp-write-idempotency.v1',
        window_ms: 604_800_000,
        max_entries: 10_000,
        pending: 0,
        completed: 3,
      },
    },
  }
}

const atribdHealth = validateHealthPayload(atribdHealthBody(), {
  expectedRuntimeVersion: '0.1.0',
  expectedPrimitiveVersions,
  mode: 'atribd',
})
assert.equal(atribdHealth.pid, 456)
assert.equal(atribdHealth.recall_contract, 'pass')
assert.equal(atribdHealth.primitive_contracts.recall.tool_count, 12)
assert.equal(atribdHealth.behavioral_probes.attest.status, 'skipped')
assert.equal(atribdHealth.compatibility.expected_modern, true)
assert.equal(atribdHealth.idempotency.completed, 3)

assert.throws(() => {
  const withLegacyAdapter = atribdHealthBody()
  withLegacyAdapter.report.daemon.transport_adapter = 'session-sdk-per-request'
  validateHealthPayload(withLegacyAdapter, {
    expectedRuntimeVersion: '0.1.0',
    expectedPrimitiveVersions,
    mode: 'atribd',
  })
}, /v2-dual-era-per-request/)

assert.throws(() => {
  const withSessions = atribdHealthBody()
  withSessions.report.sessions = { active: 1 }
  validateHealthPayload(withSessions, {
    expectedRuntimeVersion: '0.1.0',
    expectedPrimitiveVersions,
    mode: 'atribd',
  })
}, /retired sessions block/)

assert.throws(() => {
  const withoutRequests = atribdHealthBody()
  delete withoutRequests.report.requests
  validateHealthPayload(withoutRequests, {
    expectedRuntimeVersion: '0.1.0',
    expectedPrimitiveVersions,
    mode: 'atribd',
  })
}, /missing report.requests/)

assert.throws(() => {
  const withoutCompatibility = atribdHealthBody()
  delete withoutCompatibility.report.compatibility
  validateHealthPayload(withoutCompatibility, {
    expectedRuntimeVersion: '0.1.0',
    expectedPrimitiveVersions,
    mode: 'atribd',
  })
}, /missing report.compatibility/)

assert.throws(() => {
  const withLegacyRegression = atribdHealthBody()
  withLegacyRegression.report.compatibility.legacy_after_modern_requests = 1
  validateHealthPayload(withLegacyRegression, {
    expectedRuntimeVersion: '0.1.0',
    expectedPrimitiveVersions,
    mode: 'atribd',
  })
}, /modern-only profile regressed to legacy traffic/)

// A daemon that reports the windowed regression gates on it: lifetime
// legacy-after-modern traffic outside the window does not block an update.
{
  const settled = atribdHealthBody()
  settled.report.compatibility.legacy_after_modern_requests = 14
  settled.report.compatibility.regression = {
    active: false,
    window_ms: 86_400_000,
    last_legacy_after_modern_at: '2026-10-28T21:37:44.130Z',
  }
  validateHealthPayload(settled, {
    expectedRuntimeVersion: '0.1.0',
    expectedPrimitiveVersions,
    mode: 'atribd',
  })
  settled.report.compatibility.regression.active = true
  assert.throws(() => {
    validateHealthPayload(settled, {
      expectedRuntimeVersion: '0.1.0',
      expectedPrimitiveVersions,
      mode: 'atribd',
    })
  }, /regressed to legacy traffic \(last at 2026-10-28T21:37:44.130Z; 14 lifetime\)/)
}

assert.throws(() => {
  const withoutIdempotency = atribdHealthBody()
  delete withoutIdempotency.report.idempotency
  validateHealthPayload(withoutIdempotency, {
    expectedRuntimeVersion: '0.1.0',
    expectedPrimitiveVersions,
    mode: 'atribd',
  })
}, /missing report.idempotency/)

assert.equal(
  endpointProbeSettled({
    report: {
      requests: { served: 4 },
      tool_calls: { active_tool_calls: 0 },
    },
  }),
  true,
)

// atribd behavioral probes run after start and retry on failure: the updater
// waits through starting and through a degraded report whose rerun is due.
assert.equal(healthSettled({ status: 'starting' }), false)
assert.equal(
  healthSettled({
    status: 'degraded',
    report: { behavioral_probe_runs: { completed: 1, next_run_at: '2026-12-09T00:00:15Z' } },
  }),
  false,
)
assert.equal(
  healthSettled({ status: 'degraded', report: { behavioral_probe_runs: { completed: 3 } } }),
  true,
)
assert.equal(
  healthSettled({
    status: 'degraded',
    report: { behavioral_probe_runs: { completed: 1, running: true } },
  }),
  false,
)
assert.equal(healthSettled({ status: 'healthy', report: {} }), true)

process.stdout.write('primitives runtime update checks ok\n')
