/**
 * sqlite-store.test.ts
 *
 * Tests for SqliteSessionStore and SqliteIdempotencyStore using an in-memory
 * database (':memory:'). No files are created or left behind.
 */

import { SqliteSessionStore, SqliteIdempotencyStore } from '../sqlite-store';
import type { CheckoutSession } from '@stellarflow/core';

const MERCHANT = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const NOW = Date.now();

function makeSession(orderId: bigint, overrides: Partial<CheckoutSession> = {}): CheckoutSession {
  return {
    orderId,
    label: `Order #${orderId}`,
    asset: { code: 'XLM' },
    amount: '100.0000000',
    destination: MERCHANT,
    expiresAt: NOW + 300_000,
    status: 'pending',
    network: 'testnet',
    ...overrides,
  };
}

// ─── SqliteSessionStore ───────────────────────────────────────────────────────

describe('SqliteSessionStore', () => {
  let store: SqliteSessionStore;

  beforeEach(() => {
    store = new SqliteSessionStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('returns null for an unknown orderId', async () => {
    expect(await store.get(999n)).toBeNull();
  });

  it('creates and retrieves a session', async () => {
    const session = makeSession(1n);
    await store.create(session);
    const retrieved = await store.get(1n);
    expect(retrieved).toEqual(session);
  });

  it('round-trips a USDC session preserving asset issuer', async () => {
    const session = makeSession(2n, {
      asset: { code: 'USDC', issuer: MERCHANT },
    });
    await store.create(session);
    const retrieved = await store.get(2n);
    expect(retrieved!.asset).toEqual({ code: 'USDC', issuer: MERCHANT });
  });

  it('updateStatus changes the session status', async () => {
    await store.create(makeSession(1n));
    await store.updateStatus(1n, 'paid');
    expect((await store.get(1n))!.status).toBe('paid');
  });

  it('updateStatus is a no-op for unknown orderId', async () => {
    await expect(store.updateStatus(999n, 'paid')).resolves.toBeUndefined();
  });

  it('list returns all created sessions', async () => {
    await store.create(makeSession(1n));
    await store.create(makeSession(2n));
    await store.create(makeSession(3n));
    const all = await store.list();
    expect(all).toHaveLength(3);
  });

  it('list returns empty array when no sessions exist', async () => {
    expect(await store.list()).toEqual([]);
  });

  it('round-trips a large orderId (bigint)', async () => {
    const bigId = 9007199254740993n; // > Number.MAX_SAFE_INTEGER
    await store.create(makeSession(bigId));
    const retrieved = await store.get(bigId);
    expect(retrieved!.orderId).toBe(bigId);
  });

  it('updateStatus through all lifecycle statuses', async () => {
    await store.create(makeSession(1n));
    const statuses = ['submitting', 'paid', 'review_required', 'underpayment', 'wrong_asset', 'expired'] as const;
    for (const s of statuses) {
      await store.updateStatus(1n, s);
      expect((await store.get(1n))!.status).toBe(s);
    }
  });
});

// ─── SqliteIdempotencyStore ───────────────────────────────────────────────────

describe('SqliteIdempotencyStore', () => {
  let store: SqliteIdempotencyStore;

  beforeEach(() => {
    store = new SqliteIdempotencyStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('returns false for an unseen txHash', async () => {
    expect(await store.has('deadbeef')).toBe(false);
  });

  it('returns true after recording a txHash', async () => {
    await store.record('deadbeef');
    expect(await store.has('deadbeef')).toBe(true);
  });

  it('record is idempotent — recording twice does not throw', async () => {
    await store.record('deadbeef');
    await expect(store.record('deadbeef')).resolves.toBeUndefined();
    expect(await store.has('deadbeef')).toBe(true);
  });

  it('different hashes are independent', async () => {
    await store.record('hash-a');
    expect(await store.has('hash-a')).toBe(true);
    expect(await store.has('hash-b')).toBe(false);
  });

  it('records multiple hashes', async () => {
    const hashes = ['aaa', 'bbb', 'ccc'];
    for (const h of hashes) await store.record(h);
    for (const h of hashes) expect(await store.has(h)).toBe(true);
  });
});
