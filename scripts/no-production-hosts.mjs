// SPDX-License-Identifier: Apache-2.0
//
// Refuses every connection from a test to a production atrib service. Records
// that tests sent to log.atrib.dev cannot be taken out of the public log again.
//
// Loaded as a setup file by vitest.shared.ts, so it runs in every test worker.
// It also adds itself to NODE_OPTIONS, so it runs in the Node processes a test
// starts, unless the test gives them an environment of their own.
//
// Two layers: `fetch` throws at the call, with a message that names the URL.
// `dns.lookup` refuses the name for http, https and anything else built on net.

import dns from 'node:dns'

const INSTALLED = Symbol.for('atrib.no-production-hosts')

const isProduction = (host) => /(^|\.)atrib\.dev$/i.test(host.replace(/\.$/, ''))

function refusal(target) {
  return new Error(
    `[atrib test guard] refusing to reach production at ${target}. ` +
      'Point the test at a local endpoint or mock fetch, see scripts/no-production-hosts.mjs.',
  )
}

function hostOf(input) {
  try {
    return new URL(typeof input === 'object' && 'url' in input ? input.url : String(input)).hostname
  } catch {
    return ''
  }
}

if (!globalThis[INSTALLED]) {
  globalThis[INSTALLED] = true

  const realFetch = globalThis.fetch
  globalThis.fetch = function fetch(input, init) {
    if (isProduction(hostOf(input)))
      throw refusal(typeof input === 'object' && 'url' in input ? input.url : input)
    return realFetch(input, init)
  }

  const realLookup = dns.lookup
  dns.lookup = function lookup(hostname, ...rest) {
    if (isProduction(String(hostname))) {
      const callback = rest.at(-1)
      process.nextTick(callback, refusal(hostname))
      return
    }
    return realLookup.call(this, hostname, ...rest)
  }

  const self = new URL(import.meta.url).href
  if (!process.env.NODE_OPTIONS?.includes(self)) {
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import=${self}`.trim()
  }
}
