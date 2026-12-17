/**
 * sqlite-store.ts
 *
 * SQLite-backed implementations of SessionStore and IdempotencyStore.
 * Uses better-sqlite3 (synchronous API) which fits Node's single-process
 * event loop without requiring async/await overhead for every statement.
 *
 * Usage:
 *   import { SqliteSessionStore, SqliteIdempotencyStore } from '@stellarflow/server';
 *
 *   const sessionStore = new SqliteSessionStore('./sessions.db');
 *   const idempotencyStore = new SqliteIdempotencyStore('./sessions.db');
 *   // Or share one file:
 *   const store = new SqliteSessionStore('./data.db');
 *   const idem  = new SqliteIdempotencyStore('./data.db');
 *
 * For tests, pass ':memory:' as the path to use an in-memory database that
 * leaves no files behind.
 */

import Database from 'better-sqlite3';
import type { SessionStore } from './session-manager';
import type { IdempotencyStore } from '@stellarflow/core';
import type { CheckoutSession, PaymentStatus, Asset, StellarNetwork } from '@stellarflow/core';

// ─── SqliteSessionStore ───────────────────────────────────────────────────────

/**
 * SQLite-backed SessionStore.
 *
 * Schema (created automatically on first use):
 *   sessions (
 *     order_id   TEXT PRIMARY KEY,  -- BigInt stored as decimal string
 *     label      TEXT NOT NULL,
 *     asset_code TEXT NOT NULL,
 *     asset_issuer TEXT,            -- NULL for XLM
 *     amount     TEXT NOT NULL,
 *     destination TEXT NOT NULL,
 *     expires_at INTEGER NOT NULL,  -- Unix milliseconds
 *     status     TEXT NOT NULL,
 *     network    TEXT NOT NULL
 *   )
 */
export class SqliteSessionStore implements SessionStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        order_id    TEXT PRIMARY KEY,
        label       TEXT NOT NULL,
        asset_code  TEXT NOT NULL,
        asset_issuer TEXT,
        amount      TEXT NOT NULL,
        destination TEXT NOT NULL,
        expires_at  INTEGER NOT NULL,
        status      TEXT NOT NULL,
        network     TEXT NOT NULL
      )
    `);
  }

  async create(session: CheckoutSession): Promise<void> {
    const issuer = session.asset.code === 'USDC' ? (session.asset as { code: 'USDC'; issuer: string }).issuer : null;
    this.db.prepare(`
      INSERT OR REPLACE INTO sessions
        (order_id, label, asset_code, asset_issuer, amount, destination, expires_at, status, network)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      session.orderId.toString(),
      session.label,
      session.asset.code,
      issuer,
      session.amount,
      session.destination,
      session.expiresAt,
      session.status,
      session.network,
    );
  }

  async get(orderId: bigint): Promise<CheckoutSession | null> {
    const row = this.db.prepare('SELECT * FROM sessions WHERE order_id = ?').get(orderId.toString()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return rowToSession(row);
  }

  async updateStatus(orderId: bigint, status: PaymentStatus): Promise<void> {
    this.db.prepare('UPDATE sessions SET status = ? WHERE order_id = ?').run(status, orderId.toString());
  }

  async list(): Promise<CheckoutSession[]> {
    const rows = this.db.prepare('SELECT * FROM sessions').all() as Record<string, unknown>[];
    return rows.map(rowToSession);
  }

  /** Close the database connection. */
  close(): void {
    this.db.close();
  }
}

function rowToSession(row: Record<string, unknown>): CheckoutSession {
  const asset: Asset =
    row['asset_code'] === 'USDC'
      ? { code: 'USDC', issuer: row['asset_issuer'] as string }
      : { code: 'XLM' };
  return {
    orderId: BigInt(row['order_id'] as string),
    label: row['label'] as string,
    asset,
    amount: row['amount'] as string,
    destination: row['destination'] as string,
    expiresAt: row['expires_at'] as number,
    status: row['status'] as PaymentStatus,
    network: row['network'] as StellarNetwork,
  };
}

// ─── SqliteIdempotencyStore ───────────────────────────────────────────────────

/**
 * SQLite-backed IdempotencyStore.
 *
 * Schema (created automatically on first use):
 *   seen_tx_hashes (
 *     tx_hash TEXT PRIMARY KEY
 *   )
 */
export class SqliteIdempotencyStore implements IdempotencyStore {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seen_tx_hashes (
        tx_hash TEXT PRIMARY KEY
      )
    `);
  }

  async has(txHash: string): Promise<boolean> {
    const row = this.db.prepare('SELECT 1 FROM seen_tx_hashes WHERE tx_hash = ?').get(txHash);
    return row !== undefined;
  }

  async record(txHash: string): Promise<void> {
    this.db.prepare('INSERT OR IGNORE INTO seen_tx_hashes (tx_hash) VALUES (?)').run(txHash);
  }

  /** Close the database connection. */
  close(): void {
    this.db.close();
  }
}
