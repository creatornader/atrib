// SPDX-License-Identifier: Apache-2.0

/**
 * Device bindings (§1.13.13, D198): a machine key's word that a host's
 * device key is that machine's. A binding is a JWS object like a §1.13
 * statement, with a `typ` of its own, and is not a statement.
 */

import * as ed from '@noble/ed25519'
import canonicalize from 'canonicalize'
import { base64urlDecode, base64urlEncode } from '@atrib/mcp'
import { STATEMENT_ALG, ed25519Jwk, jwkThumbprint, type Ed25519Jwk } from './person-machine.js'
import { isRecord } from './signer-socket.js'

export const DEVICE_BINDING_TYPE = 'atrib/device-binding/v1'
export const DEVICE_BINDING_TYP = 'atrib-device-binding+json'

/** The device a binding names: what a caller asks a holder to bind. */
export interface MachineDevice {
  /** The device's X25519 public key, base64url. */
  box: string
  /** The host's Ed25519 device key, base64url. */
  device: string
  /** The host's id for the join that added the device, or `""` when there was none. */
  join: string
  /** The host's id for the group of devices. */
  workspace: string
}

export interface DeviceBindingClaims extends MachineDevice {
  binding_type: typeof DEVICE_BINDING_TYPE
  machine_key: Ed25519Jwk
}

const ID_PATTERN = /^[\x21-\x7e]{1,256}$/
const CLAIM_NAMES = 'binding_type,box,device,join,machine_key,workspace'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Why `device` can't be bound to `machineKey` (§1.13.13), or null. */
export function machineDeviceError(device: MachineDevice, machineKey: string): string | null {
  if (!isKey(device.box)) return 'box is not a 32-byte base64url key'
  if (!isPoint(device.device)) return 'device is not an Ed25519 public key'
  if (device.device === machineKey) return 'device is the machine key'
  if (typeof device.join !== 'string' || (device.join !== '' && !ID_PATTERN.test(device.join))) {
    return 'join is not at most 256 printable ASCII characters'
  }
  if (typeof device.workspace !== 'string' || !ID_PATTERN.test(device.workspace)) {
    return 'workspace is not 1 to 256 printable ASCII characters'
  }
  return null
}

/** The claims of a binding of `device` by `machineKey`. */
export function deviceBindingClaims(
  device: MachineDevice,
  machineKey: string,
): DeviceBindingClaims {
  return {
    binding_type: DEVICE_BINDING_TYPE,
    box: device.box,
    device: device.device,
    join: device.join,
    machine_key: ed25519Jwk(machineKey),
    workspace: device.workspace,
  }
}

/**
 * Check a device binding by `machineKey` (§1.13.13). Returns its claims, or
 * a string saying why it is not a valid binding by that key. The caller still
 * checks that it holds a valid machine statement for the key, that the binding
 * came from the device it names, that `workspace` is its own group, and,
 * during a join, that `join` is that join's id.
 */
export async function checkDeviceBinding(
  binding: unknown,
  machineKey: string,
): Promise<DeviceBindingClaims | string> {
  if (!isRecord(binding) || Object.keys(binding).sort().join() !== 'payload,signatures') {
    return 'not a JWS object with payload and signatures'
  }
  const entries = binding['signatures']
  if (!Array.isArray(entries) || entries.length !== 1) return 'not exactly one signature entry'
  const entry: unknown = entries[0]
  if (!isRecord(entry) || Object.keys(entry).sort().join() !== 'protected,signature') {
    return 'malformed signature entry'
  }
  if (!isKey(machineKey)) return 'the machine key is not a 32-byte base64url key'
  if (entry['protected'] !== deviceBindingHeader(machineKey)) return 'not by the machine key'
  const payload = binding['payload']
  const bytes = canonicalBytes(payload)
  const signature = canonicalBytes(entry['signature'])
  if (bytes === null) return 'payload is not canonical base64url'
  if (signature === null || signature.length !== 64) return 'signature is not 64 bytes'
  let claims: unknown
  try {
    const text = decoder.decode(bytes)
    claims = JSON.parse(text)
    if (canonicalize(claims) !== text) return 'payload is not in JCS form'
  } catch {
    return 'payload is not JSON'
  }
  if (!isRecord(claims) || Object.keys(claims).sort().join() !== CLAIM_NAMES) {
    return 'claims are not exactly those of a device binding'
  }
  if (claims['binding_type'] !== DEVICE_BINDING_TYPE) return 'another binding_type'
  if (canonicalize(claims['machine_key']) !== canonicalize(ed25519Jwk(machineKey))) {
    return 'claims name another machine key'
  }
  const why = machineDeviceError(claims as unknown as MachineDevice, machineKey)
  if (why !== null) return why
  const verified = await ed
    .verifyAsync(
      signature,
      encoder.encode(`${entry['protected'] as string}.${payload as string}`),
      base64urlDecode(machineKey),
      { zip215: false },
    )
    .catch(() => false)
  return verified ? (claims as unknown as DeviceBindingClaims) : 'signature does not verify'
}

function deviceBindingHeader(machineKey: string): string {
  return base64urlEncode(
    encoder.encode(
      canonicalize({
        alg: STATEMENT_ALG,
        kid: jwkThumbprint(machineKey),
        typ: DEVICE_BINDING_TYP,
      })!,
    ),
  )
}

function isKey(value: unknown): value is string {
  return canonicalBytes(value)?.length === 32
}

/** A canonical prime-order point: no other key can sign what a device must. */
function isPoint(value: unknown): value is string {
  const bytes = canonicalBytes(value)
  if (bytes?.length !== 32) return false
  try {
    const point = ed.Point.fromBytes(bytes, false)
    return point.isTorsionFree() && !point.isSmallOrder()
  } catch {
    return false
  }
}

function canonicalBytes(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) return null
  try {
    const bytes = base64urlDecode(value)
    return base64urlEncode(bytes) === value ? bytes : null
  } catch {
    return null
  }
}
