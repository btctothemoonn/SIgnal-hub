import { closeSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getRuntimeDataPath } from './runtime-storage.ts';

const PIN_WINDOW_MS = 15 * 60_000;

// A signed cookie also needs a live grant. A new/empty database never revives revoked cookies.
export class TradeAuthStore {
  private readonly path: string;
  constructor(env: Record<string, string | undefined>) {
    this.path = getRuntimeDataPath(env, 'trade-auth.sqlite');
  }

  private transaction<T>(run: (db: DatabaseSync) => T): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const fd = openSync(this.path, 'a', 0o600);
    try { fchmodSync(fd, 0o600); } finally { closeSync(fd); }
    const db = new DatabaseSync(this.path);
    try {
      db.exec(`
        PRAGMA busy_timeout = 2000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS grants (nonce TEXT PRIMARY KEY, session TEXT NOT NULL, exp INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT, started_ms INTEGER NOT NULL);
      `);
      const result = run(db);
      db.exec('COMMIT');
      return result;
    } finally {
      db.close(); // Rolls back any uncommitted changes.
    }
  }

  reserve(session: string, now: number) {
    return this.transaction(db => {
      db.prepare('DELETE FROM grants WHERE exp <= ?').run(Math.floor(now / 1000));
      db.prepare('DELETE FROM attempts WHERE started_ms <= ?').run(now - PIN_WINDOW_MS);
      if (db.prepare('SELECT COUNT(*) >= 5 AS limited FROM attempts').get()?.limited) return null;
      return db.prepare('INSERT INTO attempts (session, started_ms) VALUES (?, ?)').run(session, now).lastInsertRowid;
    });
  }

  grant(id: number | bigint, session: string, nonce: string, exp: number) {
    return this.transaction(db => {
      if (!db.prepare('SELECT 1 FROM attempts WHERE id = ? AND session = ?').get(id, session)) return false;
      db.prepare('INSERT INTO grants (session, nonce, exp) VALUES (?, ?, ?)').run(session, nonce, exp);
      db.prepare('DELETE FROM attempts WHERE id <= ?').run(id);
      return true;
    });
  }

  hasGrant(session: string, nonce: string, exp: number) {
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 2000');
      return !!db.prepare('SELECT 1 FROM grants WHERE nonce = ? AND session = ? AND exp = ?').get(nonce, session, exp);
    } finally { db.close(); }
  }

  revoke(session: string) {
    this.transaction(db => {
      db.prepare('DELETE FROM grants WHERE session = ?').run(session);
      // Cancel even an in-flight PIN check, without resetting the global failure count.
      db.prepare('UPDATE attempts SET session = NULL WHERE session = ?').run(session);
    });
  }
}
