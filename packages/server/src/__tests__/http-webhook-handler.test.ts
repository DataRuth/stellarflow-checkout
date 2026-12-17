/**
 * http-webhook-handler.test.ts
 *
 * Tests for createHttpWebhookHandler() and computeSignature().
 *
 * All HTTP calls are intercepted via an injected fake fetch — no live network
 * calls are made. The tests verify:
 *   1. The correct endpoint and headers are sent.
 *   2. The X-StellarFlow-Signature header is sha256=<correct-hex>.
 *   3. Delivery errors (non-2xx, network throw) do not propagate into the caller.
 *   4. AbortController timeout fires when fetchImpl never resolves.
 */

import { createHmac } from 'node:crypto';
import { createHttpWebhookHandler, computeSignature } from '../http-webhook-handler';
import type { WebhookEvent } from '../session-manager';
import type { CheckoutSession } from '@stellarflow/core';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeSession(): CheckoutSession {
  return {
    orderId: 1234n,
    status: 'paid',
    asset: { code: 'XLM' },
    amount: '10.0000000',
    destination: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    expiresAt: Date.now() + 60_000,
    network: 'testnet',
  } as unknown as CheckoutSession;
}

function makeEvent(): WebhookEvent {
  return {
    type: 'payment.confirmed',
    session: makeSession(),
    txHash: 'abc123',
  };
}

function okResponse(): Response {
  return { ok: true, status: 200, statusText: 'OK' } as unknown as Response;
}

function errorResponse(status: number, statusText: string): Response {
  return { ok: false, status, statusText } as unknown as Response;
}

// ─── computeSignature ─────────────────────────────────────────────────────────

describe('computeSignature', () => {
  it('produces the correct HMAC-SHA256 hex digest', () => {
    const secret = 'test-secret';
    const body = '{"hello":"world"}';
    const expected = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
    expect(computeSignature(secret, body)).toBe(expected);
  });

  it('produces different digests for different secrets', () => {
    const body = '{"hello":"world"}';
    expect(computeSignature('secret-a', body)).not.toBe(computeSignature('secret-b', body));
  });
});

// ─── createHttpWebhookHandler — happy path ────────────────────────────────────

describe('createHttpWebhookHandler — happy path', () => {
  it('POSTs JSON to the configured URL with correct Content-Type and signature', async () => {
    const fakeFetch = jest.fn().mockResolvedValue(okResponse());
    const handler = createHttpWebhookHandler({
      url: 'https://example.com/webhook',
      secret: 'my-secret',
      fetchImpl: fakeFetch,
    });

    const event = makeEvent();
    await handler(event);

    expect(fakeFetch).toHaveBeenCalledTimes(1);
    const [url, init] = fakeFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.com/webhook');
    expect(init.method).toBe('POST');

    const headers = init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');

    // Verify the signature matches what we'd compute independently.
    const body = init.body as string;
    const expectedSig = `sha256=${computeSignature('my-secret', body)}`;
    expect(headers['X-StellarFlow-Signature']).toBe(expectedSig);
  });

  it('serialises BigInt excessStroops as a string in the JSON body', async () => {
    const fakeFetch = jest.fn().mockResolvedValue(okResponse());
    const handler = createHttpWebhookHandler({
      url: 'https://example.com/webhook',
      secret: 'secret',
      fetchImpl: fakeFetch,
    });

    const overpaidEvent: WebhookEvent = {
      type: 'payment.overpaid',
      session: makeSession(),
      txHash: 'abc123',
      reason: 'overpaid',
      excessStroops: 9007199254740993n,
    };
    await handler(overpaidEvent);

    const [, init] = fakeFetch.mock.calls[0] as [string, RequestInit];
    const parsed = JSON.parse(init.body as string);
    expect(typeof parsed.excessStroops).toBe('string');
    expect(parsed.excessStroops).toBe('9007199254740993');
  });

  it('signature is computed over the exact bytes sent in the body', async () => {
    const fakeFetch = jest.fn().mockResolvedValue(okResponse());
    const handler = createHttpWebhookHandler({
      url: 'https://example.com/webhook',
      secret: 'exact-bytes',
      fetchImpl: fakeFetch,
    });

    await handler(makeEvent());

    const [, init] = fakeFetch.mock.calls[0] as [string, RequestInit];
    const body = init.body as string;
    const headers = init.headers as Record<string, string>;
    const sigHeader = headers['X-StellarFlow-Signature'];

    // Recompute from the raw body bytes sent — must match the header exactly.
    const recomputed = `sha256=${createHmac('sha256', 'exact-bytes').update(body, 'utf8').digest('hex')}`;
    expect(sigHeader).toBe(recomputed);
  });
});

// ─── createHttpWebhookHandler — error handling ───────────────────────────────

describe('createHttpWebhookHandler — error handling', () => {
  it('swallows a non-2xx response and does not throw', async () => {
    const fakeFetch = jest.fn().mockResolvedValue(errorResponse(500, 'Internal Server Error'));
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const handler = createHttpWebhookHandler({
      url: 'https://example.com/webhook',
      secret: 'secret',
      fetchImpl: fakeFetch,
    });

    // Must not throw — delivery errors must not propagate into SessionManager.
    await expect(handler(makeEvent())).resolves.toBeUndefined();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('500'));

    consoleSpy.mockRestore();
  });

  it('swallows a network error (fetch throws) and does not propagate', async () => {
    const fakeFetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const handler = createHttpWebhookHandler({
      url: 'https://example.com/webhook',
      secret: 'secret',
      fetchImpl: fakeFetch,
    });

    await expect(handler(makeEvent())).resolves.toBeUndefined();
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));

    consoleSpy.mockRestore();
  });

  it('aborts the request and swallows the error when timeoutMs elapses', async () => {
    jest.useFakeTimers();

    // A fetch that never resolves until it is aborted.
    const fakeFetch = jest.fn().mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal as AbortSignal;
          signal.addEventListener('abort', () => reject(new DOMException('The user aborted a request.', 'AbortError')));
        }),
    );
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const handler = createHttpWebhookHandler({
      url: 'https://example.com/webhook',
      secret: 'secret',
      timeoutMs: 100,
      fetchImpl: fakeFetch,
    });

    const promise = handler(makeEvent());
    jest.advanceTimersByTime(200);
    await expect(promise).resolves.toBeUndefined();

    consoleSpy.mockRestore();
    jest.useRealTimers();
  });
});
