// SPDX-License-Identifier: Apache-2.0

/**
 * Transaction detection conformance corpus (Gap #8).
 *
 * Tests every payment-related completion detection shape defined in §5.4.5 against
 * the canonical response shapes from the protocol specs. This is the
 * equivalent of the log's §2.6.1 conformance corpus but for the agent's
 * transaction detection.
 *
 * If a protocol spec changes its response shape, these tests break first.
 */

import { describe, it, expect } from 'vitest'
import { detectTransaction } from '../src/transaction.js'

// ─────────────────────────────────────────────────────────────────────────────
// ACP. Agentic Commerce Protocol (Stripe/OpenAI)
// ─────────────────────────────────────────────────────────────────────────────

describe('ACP detection corpus', () => {
  it('detects checkout session completion', () => {
    const response = {
      id: 'cs_test_123',
      status: 'completed',
      order: { id: 'order_456', permalink_url: 'https://merchant.com/orders/456' },
    }
    const result = detectTransaction('complete_checkout', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('ACP')
    expect(result.checkoutUrl).toBe('https://merchant.com/orders/456')
  })

  it('does not detect a non-terminal order_create webhook event', () => {
    const response = {
      type: 'order_create',
      data: {
        type: 'order',
        checkout_session_id: 'cs_123',
        permalink_url: 'https://merchant.com/o/789',
        status: 'open',
        adjustments: [],
      },
    }
    const result = detectTransaction('webhook_handler', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect a non-terminal order_update webhook event', () => {
    const response = {
      type: 'order_update',
      data: { type: 'order', status: 'paid' },
    }
    const result = detectTransaction('webhook_handler', response)
    expect(result.detected).toBe(false)
  })

  it('detects a terminal order webhook with stable identity', () => {
    const response = {
      type: 'order_update',
      data: {
        type: 'order',
        id: 'ord_456',
        permalink_url: 'https://merchant.com/o/456',
        status: 'completed',
      },
    }
    const result = detectTransaction('webhook_handler', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('ACP')
    expect(result.checkoutUrl).toBe('https://merchant.com/o/456')
  })

  it('does not detect incomplete checkout', () => {
    const response = { id: 'cs_test_123', status: 'pending', order: { id: 'order_456' } }
    const result = detectTransaction('get_status', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect missing order object', () => {
    const response = { id: 'cs_test_123', status: 'completed' }
    const result = detectTransaction('get_status', response)
    expect(result.detected).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// UCP. Universal Commerce Protocol (Google/Shopify)
// ─────────────────────────────────────────────────────────────────────────────

describe('UCP detection corpus', () => {
  it('detects UCP completion (ACP shape + ucp envelope)', () => {
    const response = {
      id: 'cs_ucp_1',
      status: 'completed',
      order: { id: 'order_ucp_1' },
      ucp: {
        version: '2026-08-25',
        capabilities: { 'dev.ucp.shopping.checkout': [{ version: '2026-08-25' }] },
        payment_handlers: {
          'dev.ucp.common.payment': [{ version: '2026-08-25', id: 'handler_1' }],
        },
      },
    }
    const result = detectTransaction('checkout', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('UCP')
  })

  it('ACP shape without ucp envelope is detected as ACP not UCP', () => {
    const response = {
      id: 'cs_1',
      status: 'completed',
      order: { id: 'order_1' },
    }
    const result = detectTransaction('checkout', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('ACP')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// x402. x402 Foundation
// ─────────────────────────────────────────────────────────────────────────────

describe('x402 detection corpus', () => {
  it('detects v2 PAYMENT-RESPONSE header', () => {
    const headers = { 'PAYMENT-RESPONSE': 'eyJzdWNjZXNzIjp0cnVlfQ==' }
    const result = detectTransaction('fetch_data', {}, headers)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('x402')
  })

  it('detects v1 X-PAYMENT-RESPONSE header (legacy)', () => {
    const headers = { 'X-PAYMENT-RESPONSE': 'eyJzdWNjZXNzIjp0cnVlfQ==' }
    const result = detectTransaction('fetch_data', {}, headers)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('x402')
  })

  it('detects case-insensitive header names', () => {
    const headers = { 'payment-response': 'eyJzdWNjZXNzIjp0cnVlfQ==' }
    const result = detectTransaction('fetch_data', {}, headers)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('x402')
  })

  it('x402 takes precedence over MPP when both headers present', () => {
    const headers = {
      'PAYMENT-RESPONSE': 'x402-receipt',
      'Payment-Receipt': 'mpp-receipt',
    }
    const result = detectTransaction('fetch_data', {}, headers)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('x402')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// MPP. Machine Payments Protocol (IETF draft)
// ─────────────────────────────────────────────────────────────────────────────

describe('MPP detection corpus', () => {
  it('detects Payment-Receipt header', () => {
    const headers = { 'Payment-Receipt': 'eyJzdGF0dXMiOiJzdWNjZXNzIn0' }
    const result = detectTransaction('paid_api_call', {}, headers)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('MPP')
  })

  it('detects case-insensitive Payment-Receipt', () => {
    const headers = { 'payment-receipt': 'base64url-receipt-data' }
    const result = detectTransaction('api_call', {}, headers)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('MPP')
  })

  it('does not detect without the header', () => {
    const headers = { 'Content-Type': 'application/json' }
    const result = detectTransaction('api_call', {}, headers)
    expect(result.detected).toBe(false)
  })

  it('detects successful MCP receipt metadata', () => {
    const result = detectTransaction('paid_tool', {
      _meta: {
        'org.paymentauth/receipt': {
          status: 'success',
          method: 'tempo',
          timestamp: '2026-09-02T12:00:15Z',
          reference: '0xtx789',
          challengeId: 'ch_mcp_789',
        },
      },
    })
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('MPP')
    expect(result.contentId).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AP2. Agent Payments Protocol (Google)
// ─────────────────────────────────────────────────────────────────────────────

describe('AP2 detection corpus', () => {
  it('detects AP2 v0.2 PaymentReceipt object in an A2A artifact', () => {
    const response = {
      artifacts: [
        {
          parts: [
            {
              kind: 'data',
              data: {
                'ap2.PaymentReceipt': {
                  status: 'Success',
                  iss: 'example-pisp.com',
                  iat: 1772020800,
                  reference: 'closed-payment-mandate-hash',
                  payment_id: 'pay_123',
                  psp_confirmation_id: 'psp_123',
                  network_confirmation_id: 'net_123',
                },
              },
            },
          ],
        },
      ],
    }
    const result = detectTransaction('agent_payment', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('AP2')
  })

  it('detects AP2 v0.2 payment receipt JWT result', () => {
    const response = {
      status: 'success',
      payment_receipt: 'eyJhbGciOiJFUzI1NiJ9.eyJzdGF0dXMiOiJTdWNjZXNzIn0.signature',
    }
    const result = detectTransaction('agent_payment', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('AP2')
  })

  it('detects AP2 v0.2 checkout receipt JWT result', () => {
    const response = {
      status: 'success',
      order_id: 'order_123',
      checkout_receipt: 'eyJhbGciOiJFUzI1NiJ9.eyJzdGF0dXMiOiJTdWNjZXNzIn0.signature',
    }
    const result = detectTransaction('agent_checkout', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('AP2')
  })

  it('does not detect PaymentMandate in A2A DataPart', () => {
    const response = {
      parts: [
        { kind: 'data', data: { 'ap2.mandates.PaymentMandate': { amount: 100, currency: 'USD' } } },
      ],
    }
    const result = detectTransaction('agent_payment', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect IntentMandate (upstream funnel, not transaction)', () => {
    const response = {
      parts: [{ kind: 'data', data: { 'ap2.mandates.IntentMandate': { intent: 'purchase' } } }],
    }
    const result = detectTransaction('agent_intent', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect CartMandate (upstream funnel)', () => {
    const response = {
      parts: [{ kind: 'data', data: { 'ap2.mandates.CartMandate': { items: [] } } }],
    }
    const result = detectTransaction('agent_cart', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect AP2 v0.2 mandate vct payloads as transactions', () => {
    const response = {
      issuer_signed_jwt: {
        payload: {
          vct: 'mandate.payment.1',
          transaction_id: 'checkout_hash_123',
        },
      },
      disclosures: [],
    }
    const result = detectTransaction('agent_mandate', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect AP2 v0.2 error receipts', () => {
    const response = {
      'ap2.PaymentReceipt': {
        status: 'Error',
        iss: 'example-pisp.com',
        iat: 1772020800,
        reference: 'closed-payment-mandate-hash',
        payment_id: 'pay_123',
        error: 'invalid_mandate',
        error_description: 'The mandate did not authorize this payment.',
      },
    }
    const result = detectTransaction('agent_payment', response)
    expect(result.detected).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// a2a-x402. Google A2A/x402 extension
// ─────────────────────────────────────────────────────────────────────────────

describe('a2a-x402 detection corpus', () => {
  it('detects payment-completed with successful receipt', () => {
    const response = {
      kind: 'task',
      status: {
        message: {
          metadata: {
            'x402.payment.status': 'payment-completed',
            'x402.payment.receipts': [{ success: true, transaction: '0xabc', network: 'base' }],
          },
        },
      },
    }
    const result = detectTransaction('a2a_task', response)
    expect(result.detected).toBe(true)
    expect(result.protocol).toBe('a2a-x402')
  })

  it('does not detect when kind !== "task"', () => {
    const response = {
      kind: 'message',
      status: {
        message: {
          metadata: {
            'x402.payment.status': 'payment-completed',
            'x402.payment.receipts': [{ success: true }],
          },
        },
      },
    }
    const result = detectTransaction('a2a_msg', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect when no receipts have success: true', () => {
    const response = {
      kind: 'task',
      status: {
        message: {
          metadata: {
            'x402.payment.status': 'payment-completed',
            'x402.payment.receipts': [{ success: false }],
          },
        },
      },
    }
    const result = detectTransaction('a2a_task', response)
    expect(result.detected).toBe(false)
  })

  it('does not detect payment-required (not completed)', () => {
    const response = {
      kind: 'task',
      status: {
        message: {
          metadata: {
            'x402.payment.status': 'payment-required',
          },
        },
      },
    }
    const result = detectTransaction('a2a_task', response)
    expect(result.detected).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Heuristic detection
// ─────────────────────────────────────────────────────────────────────────────

describe('tool-name false-positive corpus', () => {
  const keywords = [
    'create_order',
    'complete_checkout',
    'process_payment',
    'place_order',
    'purchase',
    'checkout',
  ]

  for (const keyword of keywords) {
    it(`does not detect tool name containing "${keyword}"`, () => {
      const result = detectTransaction(keyword, {})
      expect(result.detected).toBe(false)
      expect(result.protocol).toBeNull()
    })
  }

  it('detects case-insensitive match', () => {
    const result = detectTransaction('Process_Payment', {})
    expect(result.detected).toBe(false)
    expect(result.protocol).toBeNull()
  })

  it('does not detect unrelated tool names', () => {
    const result = detectTransaction('get_weather', {})
    expect(result.detected).toBe(false)
  })

  it('does not detect partial false matches', () => {
    const result = detectTransaction('check_output', {})
    // "check" is not "checkout"
    expect(result.detected).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Cross-protocol precedence
// ─────────────────────────────────────────────────────────────────────────────

describe('detection precedence', () => {
  it('ACP body is detected independently of tool name', () => {
    const response = { status: 'completed', order: { id: 'o1' } }
    const result = detectTransaction('checkout', response)
    expect(result.protocol).toBe('ACP')
  })

  it('x402 header is detected independently of tool name', () => {
    const headers = { 'PAYMENT-RESPONSE': 'receipt' }
    const result = detectTransaction('purchase', {}, headers)
    expect(result.protocol).toBe('x402')
  })

  it('null response and no headers is not completion evidence', () => {
    const result = detectTransaction('create_order', null)
    expect(result.detected).toBe(false)
    expect(result.protocol).toBeNull()
  })
})
