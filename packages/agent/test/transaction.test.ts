import { describe, it, expect } from 'vitest'
import { detectTransaction } from '../src/transaction.js'

import acpCompletedFixture from './fixtures/acp/checkout_session_completed.json'
import acpOrderCreateFixture from './fixtures/acp/order_create_event.json'
import acpOrderUpdateFixture from './fixtures/acp/order_update_event.json'
import ucpCompletedFixture from './fixtures/ucp/checkout_session_completed.json'
import ap2PaymentMandateFixture from './fixtures/ap2/payment_mandate_message.json'
import ap2PaymentReceiptArtifactFixture from './fixtures/ap2/payment_receipt_artifact.json'
import ap2PaymentReceiptResultFixture from './fixtures/ap2/payment_receipt_result.json'
import ap2CheckoutReceiptResultFixture from './fixtures/ap2/checkout_receipt_result.json'
import a2aX402PaymentCompletedFixture from './fixtures/ap2/a2a_x402_payment_completed.json'
import mppMcpReceiptFixture from './fixtures/mpp/payment_receipt_mcp.json'

describe('detectTransaction', () => {
  describe('ACP detection', () => {
    it('detects a real ACP completed checkout session response', () => {
      // Source: rfc.agentic_checkout.md (POST /checkout_sessions/{id}/complete success response)
      const result = detectTransaction('checkout', acpCompletedFixture)
      expect(result).toMatchObject({
        detected: true,
        protocol: 'ACP',
        checkoutUrl: 'https://example.com/orders/ord_abc123',
      })
    })

    it('does not detect a non-terminal ACP order_create webhook event', () => {
      const result = detectTransaction('webhook', acpOrderCreateFixture)
      expect(result.detected).toBe(false)
    })

    it('does not detect a non-terminal ACP order_update webhook event', () => {
      const result = detectTransaction('webhook', acpOrderUpdateFixture)
      expect(result.detected).toBe(false)
    })

    it('detects a terminal ACP webhook with stable order identity', () => {
      const result = detectTransaction('webhook', {
        type: 'order_update',
        data: {
          type: 'order',
          id: 'ord_abc123',
          status: 'completed',
          permalink_url: 'https://example.com/orders/ord_abc123',
        },
      })
      expect(result).toMatchObject({
        detected: true,
        protocol: 'ACP',
        checkoutUrl: 'https://example.com/orders/ord_abc123',
      })
    })

    it('does not detect a terminal ACP webhook without stable order identity', () => {
      const result = detectTransaction('webhook', {
        type: 'order_update',
        data: { type: 'order', status: 'completed' },
      })
      expect(result.detected).toBe(false)
    })

    it('does not detect a checkout session that is still incomplete', () => {
      const incomplete = { id: 'checkout_session_999', status: 'incomplete', order: null }
      // Use a non-heuristic tool name so we isolate the protocol detection path
      const result = detectTransaction('get_session', incomplete)
      expect(result.detected).toBe(false)
    })

    it('does not detect a completed checkout session without an order object', () => {
      const orderless = { id: 'checkout_session_999', status: 'completed' }
      const result = detectTransaction('get_session', orderless)
      expect(result.detected).toBe(false)
    })

    it('does not detect a completed checkout session with an empty order id', () => {
      const result = detectTransaction('get_session', {
        id: 'checkout_session_999',
        status: 'completed',
        order: { id: '' },
      })
      expect(result.detected).toBe(false)
    })
  })

  describe('UCP detection', () => {
    it('detects a real UCP completed checkout session response', () => {
      // Source: Universal-Commerce-Protocol/ucp v2026-08-25 checkout response
      const result = detectTransaction('checkout', ucpCompletedFixture)
      expect(result).toMatchObject({
        detected: true,
        protocol: 'UCP',
        checkoutUrl: 'https://merchant.com/orders/ord_99887766',
      })
    })

    it('distinguishes UCP from ACP by the top-level ucp envelope', () => {
      const noEnvelope = { id: 'chk_x', status: 'completed', order: { id: 'ord_x' } }
      const withEnvelope = {
        ucp: {
          version: '2026-08-25',
          capabilities: { 'dev.ucp.shopping.checkout': [{ version: '2026-08-25' }] },
          payment_handlers: {
            'dev.ucp.common.payment': [{ version: '2026-08-25', id: 'handler_1' }],
          },
        },
        id: 'chk_x',
        status: 'completed',
        order: { id: 'ord_x' },
      }
      expect(detectTransaction('checkout', noEnvelope).protocol).toBe('ACP')
      expect(detectTransaction('checkout', withEnvelope).protocol).toBe('UCP')
    })
  })

  describe('x402 detection', () => {
    // Source: github.com/x402-foundation/x402. v2 response header is PAYMENT-RESPONSE
    it('detects PAYMENT-RESPONSE header (v2, exact case from spec)', () => {
      const result = detectTransaction(
        'api_call',
        {},
        { 'PAYMENT-RESPONSE': 'eyJzdWNjZXNzIjp0cnVlfQ==' },
      )
      expect(result).toMatchObject({ detected: true, protocol: 'x402' })
    })

    it('detects PAYMENT-RESPONSE header (lowercase variant)', () => {
      const result = detectTransaction(
        'api_call',
        {},
        { 'payment-response': 'eyJzdWNjZXNzIjp0cnVlfQ==' },
      )
      expect(result).toMatchObject({ detected: true, protocol: 'x402' })
    })

    // Source: x402 v1 → v2 header rename per RFC 6648 X- deprecation
    it('detects X-PAYMENT-RESPONSE header (v1 legacy)', () => {
      const result = detectTransaction(
        'api_call',
        {},
        { 'X-PAYMENT-RESPONSE': 'eyJzdWNjZXNzIjp0cnVlfQ==' },
      )
      expect(result).toMatchObject({ detected: true, protocol: 'x402' })
    })

    // Source: x402 v2 HTTP transport, "Settlement Response Delivery": a failed
    // settlement answers 402 with this same header carrying success: false.
    it.each(['PAYMENT-RESPONSE', 'X-PAYMENT-RESPONSE'])(
      'does NOT detect a failed settlement in %s',
      (name) => {
        const declined = Buffer.from(
          JSON.stringify({ success: false, errorReason: 'insufficient_funds', transaction: '' }),
        ).toString('base64')
        expect(detectTransaction('api_call', {}, { [name]: declined }).detected).toBe(false)
      },
    )

    it('reads a failed settlement in base64url, with non-ASCII text', () => {
      const declined = Buffer.from(
        JSON.stringify({ success: false, errorReason: 'solde insuffisant: é ÿþ??>>' }),
      ).toString('base64url')
      expect(detectTransaction('api_call', {}, { 'PAYMENT-RESPONSE': declined }).detected).toBe(
        false,
      )
    })

    // D016: a misconfigured server's header still counts as a completion.
    it.each([
      ['does not decode', 'not a settlement'],
      ['is not an object', Buffer.from('true').toString('base64')],
      ['omits success', Buffer.from('{"transaction":"0x1"}').toString('base64')],
    ])('still detects a settlement header that %s', (_case, value) => {
      expect(detectTransaction('api_call', {}, { 'PAYMENT-RESPONSE': value })).toMatchObject({
        detected: true,
        protocol: 'x402',
      })
    })

    it('does not let a failed x402 settlement hide an MPP receipt', () => {
      const declined = Buffer.from('{"success":false}').toString('base64')
      expect(
        detectTransaction('api_call', {}, { 'PAYMENT-RESPONSE': declined, 'Payment-Receipt': 'r2' })
          .protocol,
      ).toBe('MPP')
    })

    it('does NOT detect Payment-Receipt as x402 (that is MPP)', () => {
      const result = detectTransaction('api_call', {}, { 'Payment-Receipt': 'r' })
      expect(result.protocol).not.toBe('x402')
    })
  })

  describe('MPP detection', () => {
    // Source: draft-ryan-httpauth-payment-01 §5.3. response header is Payment-Receipt
    it('detects Payment-Receipt header (canonical case from IETF draft)', () => {
      const result = detectTransaction(
        'api_call',
        {},
        { 'Payment-Receipt': 'eyJzdGF0dXMiOiJzdWNjZXNzIn0' },
      )
      expect(result).toMatchObject({ detected: true, protocol: 'MPP' })
    })

    it('detects Payment-Receipt header (lowercase variant per HTTP case insensitivity)', () => {
      const result = detectTransaction(
        'api_call',
        {},
        { 'payment-receipt': 'eyJzdGF0dXMiOiJzdWNjZXNzIn0' },
      )
      expect(result).toMatchObject({ detected: true, protocol: 'MPP' })
    })

    it('does NOT detect PAYMENT-RESPONSE as MPP (that is x402)', () => {
      const result = detectTransaction('api_call', {}, { 'PAYMENT-RESPONSE': 'r' })
      expect(result.protocol).not.toBe('MPP')
    })

    it('prefers x402 PAYMENT-RESPONSE over MPP Payment-Receipt when both are present', () => {
      // Should not realistically happen, but document the precedence so the
      // behavior is deterministic if a misconfigured server emits both.
      const result = detectTransaction(
        'api_call',
        {},
        { 'PAYMENT-RESPONSE': 'r1', 'Payment-Receipt': 'r2' },
      )
      expect(result.protocol).toBe('x402')
    })

    it('detects the official successful MPP MCP receipt metadata', () => {
      const result = detectTransaction('paid_tool', mppMcpReceiptFixture)
      expect(result).toMatchObject({ detected: true, protocol: 'MPP' })
      expect(result.contentId).toMatch(/^sha256:[0-9a-f]{64}$/)
    })

    it('detects nested MCP metadata even when the root metadata has no receipt', () => {
      const result = detectTransaction('paid_tool', {
        _meta: { unrelated: true },
        result: mppMcpReceiptFixture,
      })
      expect(result).toMatchObject({ detected: true, protocol: 'MPP' })
    })

    it('accepts an MCP receipt without the optional reference field', () => {
      const result = detectTransaction('paid_tool', {
        _meta: {
          'org.paymentauth/receipt': {
            status: 'success',
            method: 'tempo',
            timestamp: '2026-09-02T12:00:15Z',
            challengeId: 'ch_without_reference',
          },
        },
      })
      expect(result).toMatchObject({ detected: true, protocol: 'MPP' })
      expect(result.contentId).toMatch(/^sha256:[0-9a-f]{64}$/)
    })

    it.each([
      '2026-02-30T12:00:15Z',
      '2026-02-29T12:00:15Z',
      '2100-02-29T12:00:15Z',
      '2026-04-31T12:00:15+05:30',
      '2026-09-02T24:00:00Z',
      '2026-09-02T24:00:00.000-04:00',
      '2026-09-02T12:60:00Z',
      '2026-09-02T12:00:60Z',
      '2026-09-02T12:00:15+24:00',
      '2026-09-02T12:00:15+05:60',
      '2026-09-02T12:00:15Z\n',
    ])('does not detect an MPP receipt with invalid timestamp %s', (timestamp) => {
      const result = detectTransaction('paid_tool', {
        _meta: {
          'org.paymentauth/receipt': {
            status: 'success',
            method: 'tempo',
            challengeId: 'ch_123',
            timestamp,
          },
        },
      })
      expect(result.detected).toBe(false)
    })

    it.each([
      '2024-02-29T12:00:15Z',
      '2000-02-29T12:00:15.123456789Z',
      '2026-04-30T23:59:59.001+05:30',
      '2026-01-01T00:00:00-04:00',
      '2024-02-29T00:00:00+23:59',
      '2026-09-02T12:00:15-00:00',
    ])('detects an MPP receipt with valid timestamp %s', (timestamp) => {
      const result = detectTransaction('paid_tool', {
        _meta: {
          'org.paymentauth/receipt': {
            status: 'success',
            method: 'tempo',
            challengeId: 'ch_123',
            timestamp,
          },
        },
      })
      expect(result).toMatchObject({ detected: true, protocol: 'MPP' })
    })

    it('does not detect malformed MPP MCP receipt metadata', () => {
      const result = detectTransaction('paid_tool', {
        _meta: {
          'org.paymentauth/receipt': {
            status: 'success',
            method: 'tempo',
            timestamp: 'not-a-date',
            challengeId: 'ch_123',
          },
        },
      })
      expect(result.detected).toBe(false)
    })
  })

  describe('AP2 detection', () => {
    it('detects an AP2 v0.2 PaymentReceipt artifact', () => {
      // Source: google-agentic-commerce/AP2 code/sdk/schemas/ap2/payment_receipt.json
      const result = detectTransaction('payment_tool', ap2PaymentReceiptArtifactFixture)
      expect(result).toMatchObject({ detected: true, protocol: 'AP2' })
    })

    it('derives a stable AP2 content_id from decoded payment receipt identity', () => {
      const direct = detectTransaction('payment_tool', ap2PaymentReceiptArtifactFixture)
      const data = ap2PaymentReceiptArtifactFixture.artifacts[0]!.parts[0]!.data
      const wrapped = detectTransaction('payment_tool', { structuredContent: data })

      expect(direct.contentId).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(wrapped.contentId).toBe(direct.contentId)
    })

    it('detects an AP2 v0.2 payment receipt JWT result', () => {
      // Source: google-agentic-commerce/AP2 samples return { status, payment_receipt }.
      const result = detectTransaction('payment_tool', ap2PaymentReceiptResultFixture)
      expect(result).toMatchObject({ detected: true, protocol: 'AP2' })
    })

    it('detects an AP2 v0.2 checkout receipt JWT result', () => {
      // Source: google-agentic-commerce/AP2 samples return { status, checkout_receipt }.
      const result = detectTransaction('checkout_tool', ap2CheckoutReceiptResultFixture)
      expect(result).toMatchObject({ detected: true, protocol: 'AP2' })
    })

    it('derives AP2 content_id from compact receipt JWT hashes without decoding', () => {
      const payment = detectTransaction('payment_tool', ap2PaymentReceiptResultFixture)
      const checkout = detectTransaction('checkout_tool', ap2CheckoutReceiptResultFixture)

      expect(payment.contentId).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(checkout.contentId).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(payment.contentId).not.toBe(checkout.contentId)
    })

    it('does not detect an AP2 PaymentMandate Message (A2A DataPart)', () => {
      // Source: github.com/google-agentic-commerce/ap2 docs/specification.md v0.1
      const result = detectTransaction('payment_tool', ap2PaymentMandateFixture)
      expect(result).toMatchObject({ detected: false, protocol: null, contentId: null })
    })

    it('detects a real a2a-x402 payment-completed task message', () => {
      // Source: github.com/google-agentic-commerce/a2a-x402 spec/v0.1/spec.md
      const result = detectTransaction('payment_tool', a2aX402PaymentCompletedFixture)
      expect(result).toMatchObject({ detected: true, protocol: 'a2a-x402' })
    })

    it('does NOT detect an AP2 IntentMandate (upstream funnel, not transaction)', () => {
      const intentMandate = {
        messageId: 'e0b84c60-3f5f-4234-adc6-91f2b73b19e5',
        contextId: 'sample-payment-context',
        role: 'user',
        parts: [
          {
            kind: 'data',
            data: {
              'ap2.mandates.IntentMandate': {
                natural_language_description: "I'd like some cool red shoes",
              },
            },
          },
        ],
      }
      const result = detectTransaction('shopping_tool', intentMandate)
      expect(result.detected).toBe(false)
    })

    it('does NOT detect an AP2 CartMandate (cart commitment, not transaction)', () => {
      const cartMandate = {
        parts: [
          {
            kind: 'data',
            data: {
              'ap2.mandates.CartMandate': { contents: { id: 'cart_123' } },
            },
          },
        ],
      }
      const result = detectTransaction('cart_tool', cartMandate)
      expect(result.detected).toBe(false)
    })

    it('does NOT detect an AP2 v0.2 Payment Mandate SD-JWT payload', () => {
      const paymentMandate = {
        issuer_signed_jwt: {
          payload: {
            vct: 'mandate.payment.1',
            transaction_id: 'checkout_hash_123',
          },
        },
        disclosures: [],
      }
      const result = detectTransaction('credential_tool', paymentMandate)
      expect(result.detected).toBe(false)
    })

    it('does NOT detect an AP2 v0.2 error receipt', () => {
      const errorReceipt = {
        artifacts: [
          {
            parts: [
              {
                kind: 'data',
                data: {
                  'ap2.PaymentReceipt': {
                    status: 'Error',
                    iss: 'example-pisp.com',
                    iat: 1772020800,
                    reference: 'closed-payment-mandate-hash',
                    payment_id: 'pay_123',
                    error: 'invalid_mandate',
                    error_description: 'The mandate did not authorize this payment.',
                  },
                },
              },
            ],
          },
        ],
      }
      const result = detectTransaction('payment_tool', errorReceipt)
      expect(result.detected).toBe(false)
    })

    it('does NOT detect an AP2 receipt JWT field without success status', () => {
      const pendingReceipt = {
        payment_receipt: 'eyJhbGciOiJFUzI1NiJ9.eyJzdGF0dXMiOiJTdWNjZXNzIn0.signature',
      }
      const result = detectTransaction('credential_tool', pendingReceipt)
      expect(result.detected).toBe(false)
    })

    it('does NOT detect a2a-x402 payment-completed without a successful receipt', () => {
      const failed = {
        kind: 'task',
        status: {
          message: {
            metadata: {
              'x402.payment.status': 'payment-completed',
              'x402.payment.receipts': [{ success: false, error: 'insufficient funds' }],
            },
          },
        },
      }
      const result = detectTransaction('payment_tool', failed)
      expect(result.detected).toBe(false)
    })

    describe('legacy W3C VC mandate payloads', () => {
      it('does not detect v2 array-form Payment Mandate credential', () => {
        const response = {
          '@context': ['https://www.w3.org/ns/credentials/v2'],
          type: ['VerifiableCredential', 'PaymentMandateCredential'],
          credentialSubject: { 'io.atrib/context_id': 'abc' },
        }
        const result = detectTransaction('credential_tool', response)
        expect(result.detected).toBe(false)
      })

      it('does not detect v1-style string type with PaymentMandate credentialSubject', () => {
        const response = {
          type: 'VerifiableCredential',
          credentialSubject: { type: 'PaymentMandate' },
        }
        const result = detectTransaction('credential_tool', response)
        expect(result.detected).toBe(false)
      })

      it('does not detect a non-PaymentMandate VC', () => {
        const response = {
          type: ['VerifiableCredential', 'IdentityCredential'],
          credentialSubject: { id: 'did:example:123' },
        }
        const result = detectTransaction('credential_tool', response)
        expect(result.detected).toBe(false)
      })
    })
  })

  describe('tool names without completion evidence', () => {
    it.each([
      'create_order',
      'complete_checkout',
      'process_payment',
      'place_order',
      'purchase_item',
      'checkout',
    ])('does not detect keyword: %s', (toolName) => {
      const result = detectTransaction(toolName, {})
      expect(result).toMatchObject({ detected: false, protocol: null })
    })

    it('is case-insensitive', () => {
      const result = detectTransaction('Complete_Checkout', {})
      expect(result).toMatchObject({ detected: false, protocol: null })
    })

    it('does not match non-transaction tools', () => {
      const result = detectTransaction('search_web', {})
      expect(result).toMatchObject({ detected: false, protocol: null })
    })
  })

  describe('published completion evidence', () => {
    it('detects protocol evidence even when the tool name is generic', () => {
      const result = detectTransaction('checkout', acpCompletedFixture)
      expect(result.protocol).toBe('ACP')
    })
  })

  it('returns not detected for ordinary response', () => {
    const result = detectTransaction('search_web', { results: [] })
    expect(result).toMatchObject({ detected: false, protocol: null })
  })

  it('handles null/undefined response gracefully', () => {
    expect(detectTransaction('tool', null)).toMatchObject({ detected: false, protocol: null })
    expect(detectTransaction('tool', undefined)).toMatchObject({ detected: false, protocol: null })
  })
})
