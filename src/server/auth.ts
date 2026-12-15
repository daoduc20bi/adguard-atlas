import { createHmac, randomInt, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export type UserRole = 'admin' | 'user';

export interface AuthSession {
  telegramId: string;
  role: UserRole;
  expiresAt: number;
}

const OTP_TTL_MS = 15 * 60_000;
// Server-side safety cap; the browser receives a session cookie (no Max-Age),
// so normal browser exit discards the credential while active browser sessions continue.
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

function validTelegramId(value: string): boolean {
  return /^\d{5,20}$/.test(value);
}

/**
 * Persistent identity/ACL store. DNS query data is deliberately never written here.
 * SQLite contains only Telegram identities, grants, OTP hashes, sessions and audit metadata.
 */
export class AuthStore {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly pepper: string, adminIds: string[]) {
    if (pepper.length < 32) throw new Error('AUTH_PEPPER must contain at least 32 characters');
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        telegram_id TEXT PRIMARY KEY,
        role TEXT NOT NULL CHECK(role IN ('admin','user')),
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS acl (
        viewer_id TEXT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
        PRIMARY KEY(viewer_id, subject_id)
      );
      CREATE TABLE IF NOT EXISTS client_mapping (
        subject_id TEXT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
        instance TEXT NOT NULL,
        client_id TEXT NOT NULL,
        PRIMARY KEY(subject_id, instance, client_id)
      );
      CREATE TABLE IF NOT EXISTS otp_challenges (
        id TEXT PRIMARY KEY,
        telegram_id TEXT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
        otp_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        telegram_id TEXT NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_id TEXT,
        action TEXT NOT NULL,
        target TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
      CREATE INDEX IF NOT EXISTS idx_otp_expiry ON otp_challenges(expires_at);
    `);
    // Keep valid sessions and pending OTP challenges across service restarts.
    // Their own expires_at values remain authoritative.
    for (const id of adminIds) {
      if (validTelegramId(id)) this.addUser(id, 'admin', 'bootstrap');
    }
  }

  private digest(value: string): string {
    return createHmac('sha256', this.pepper).update(value).digest('hex');
  }

  addUser(telegramId: string, role: UserRole = 'user', actorId: string | 'bootstrap' = 'bootstrap'): void {
    if (!validTelegramId(telegramId)) throw new Error('Invalid Telegram ID');
    const existing = this.db.prepare('SELECT role, active FROM users WHERE telegram_id=?').get(telegramId) as { role: UserRole; active: number } | undefined;
    if (actorId !== 'bootstrap' && telegramId === actorId && role !== 'admin') throw new Error('You cannot demote your own administrator account');
    if (actorId !== 'bootstrap' && existing?.active === 1 && existing.role === 'admin' && role !== 'admin' && this.activeAdminCount() <= 1) {
      throw new Error('Cannot demote the last active administrator');
    }
    this.db.prepare(
      'INSERT INTO users(telegram_id, role, active, created_at) VALUES(?, ?, 1, ?) ON CONFLICT(telegram_id) DO UPDATE SET role=excluded.role, active=1',
    ).run(telegramId, role, Date.now());
    // A user can always see their own mapped clients.
    this.db.prepare('INSERT OR IGNORE INTO acl(viewer_id, subject_id) VALUES(?, ?)').run(telegramId, telegramId);
    if (actorId !== 'bootstrap') this.audit(actorId, 'user.add_or_update', telegramId);
  }

  private activeAdminCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM users WHERE active=1 AND role='admin'").get() as { count: number };
    return row.count;
  }

  setUserRole(telegramId: string, role: UserRole, actorId: string): void {
    if (telegramId === actorId && role !== 'admin') throw new Error('You cannot demote your own administrator account');
    const user = this.db.prepare('SELECT role, active FROM users WHERE telegram_id=?').get(telegramId) as { role: UserRole; active: number } | undefined;
    if (!user || user.active !== 1) throw new Error('User is not active');
    if (user.role === 'admin' && role !== 'admin' && this.activeAdminCount() <= 1) {
      throw new Error('Cannot demote the last active administrator');
    }
    this.db.prepare('UPDATE users SET role=? WHERE telegram_id=?').run(role, telegramId);
    this.audit(actorId, 'user.role_change', telegramId + ':' + user.role + '->' + role);
  }

  removeUser(telegramId: string, actorId: string): void {
    if (telegramId === actorId) throw new Error('You cannot disable your own account');
    const user = this.db.prepare('SELECT role, active FROM users WHERE telegram_id=?').get(telegramId) as { role: UserRole; active: number } | undefined;
    if (!user || user.active !== 1) throw new Error('User is not active');
    if (user.role === 'admin' && this.activeAdminCount() <= 1) {
      throw new Error('Cannot disable the last active administrator');
    }
    this.db.prepare('UPDATE users SET active=0 WHERE telegram_id=?').run(telegramId);
    this.db.prepare('DELETE FROM sessions WHERE telegram_id=?').run(telegramId);
    this.db.prepare('DELETE FROM otp_challenges WHERE telegram_id=?').run(telegramId);
    this.audit(actorId, 'user.disable', telegramId);
  }

  setGrant(viewerId: string, subjectId: string, allowed: boolean, actorId: string): void {
    const activeUser = this.db.prepare('SELECT 1 FROM users WHERE telegram_id=? AND active=1');
    if (!activeUser.get(viewerId) || !activeUser.get(subjectId)) throw new Error('Viewer and target must both be active users');
    if (allowed) {
      this.db.prepare('INSERT OR IGNORE INTO acl(viewer_id, subject_id) VALUES(?, ?)').run(viewerId, subjectId);
    } else if (viewerId !== subjectId) {
      this.db.prepare('DELETE FROM acl WHERE viewer_id=? AND subject_id=?').run(viewerId, subjectId);
    }
    this.audit(actorId, allowed ? 'acl.grant' : 'acl.revoke', viewerId + '->' + subjectId);
  }

  setClientMapping(subjectId: string, instance: string, clientId: string, allowed: boolean, actorId: string): void {
    if (!this.db.prepare('SELECT 1 FROM users WHERE telegram_id=? AND active=1').get(subjectId)) {
      throw new Error('Target user is not active');
    }
    if (!instance.trim() || !clientId.trim()) throw new Error('Instance and Client ID are required');
    if (allowed) {
      this.db.prepare('INSERT OR IGNORE INTO client_mapping(subject_id, instance, client_id) VALUES(?, ?, ?)').run(subjectId, instance, clientId);
    } else {
      this.db.prepare('DELETE FROM client_mapping WHERE subject_id=? AND instance=? AND client_id=?').run(subjectId, instance, clientId);
    }
    this.audit(actorId, allowed ? 'client.grant' : 'client.revoke', subjectId + ':' + instance + ':' + clientId);
  }

  /** Rename stored ACL keys when an instance receives its stable display name. */
  renameInstance(previousName: string, nextName: string): void {
    if (!previousName || !nextName || previousName === nextName) return;
    this.db.prepare('UPDATE OR IGNORE client_mapping SET instance=? WHERE instance=?').run(nextName, previousName);
    this.db.prepare('DELETE FROM client_mapping WHERE instance=?').run(previousName);
  }

  createOtp(telegramId: string): string | null {
    const user = this.db.prepare('SELECT active FROM users WHERE telegram_id=?').get(telegramId) as { active: number } | undefined;
    if (!user || user.active !== 1) return null;
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    const id = randomBytes(16).toString('hex');
    const now = Date.now();
    this.db.prepare('DELETE FROM otp_challenges WHERE telegram_id=?').run(telegramId);
    this.db.prepare('INSERT INTO otp_challenges(id, telegram_id, otp_hash, expires_at) VALUES(?, ?, ?, ?)').run(
      id, telegramId, this.digest(code), now + OTP_TTL_MS,
    );
    return code;
  }

  verifyOtp(code: string): { token: string; session: AuthSession } | null {
    if (!/^\d{8}$/.test(code)) return null;
    const now = Date.now();
    const row = this.db.prepare(
      'SELECT id, telegram_id FROM otp_challenges WHERE otp_hash=? AND expires_at>? AND used_at IS NULL',
    ).get(this.digest(code), now) as { id: string; telegram_id: string } | undefined;
    if (!row) return null;
    this.db.prepare('UPDATE otp_challenges SET used_at=? WHERE id=? AND used_at IS NULL').run(now, row.id);
    const user = this.db.prepare('SELECT role, active FROM users WHERE telegram_id=?').get(row.telegram_id) as { role: UserRole; active: number } | undefined;
    if (!user || user.active !== 1) return null;
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now + SESSION_TTL_MS;
    this.db.prepare('INSERT INTO sessions(token_hash, telegram_id, expires_at, created_at) VALUES(?, ?, ?, ?)').run(
      this.digest(token), row.telegram_id, expiresAt, now,
    );
    this.audit(row.telegram_id, 'auth.login', user.role);
    return { token, session: { telegramId: row.telegram_id, role: user.role, expiresAt } };
  }

  getSession(token: string | undefined): AuthSession | null {
    if (!token) return null;
    const now = Date.now();
    const row = this.db.prepare(`
      SELECT s.telegram_id, s.expires_at, u.role, u.active
      FROM sessions s JOIN users u ON u.telegram_id=s.telegram_id
      WHERE s.token_hash=? AND s.expires_at>? AND u.active=1
    `).get(this.digest(token), now) as { telegram_id: string; expires_at: number; role: UserRole; active: number } | undefined;
    if (!row) return null;
    return { telegramId: row.telegram_id, role: row.role, expiresAt: row.expires_at };
  }

  revokeSession(token: string | undefined): void {
    if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash=?').run(this.digest(token));
  }

  canViewSubject(session: AuthSession, subjectId: string): boolean {
    if (session.role === 'admin') return true;
    return Boolean(this.db.prepare('SELECT 1 FROM acl WHERE viewer_id=? AND subject_id=?').get(session.telegramId, subjectId));
  }

  allowedClients(session: AuthSession): Array<{ subjectId: string; instance: string; clientId: string }> {
    const rows = this.db.prepare(`
      SELECT m.subject_id AS subjectId, m.instance AS instance, m.client_id AS clientId
      FROM client_mapping m
      JOIN users u ON u.telegram_id=m.subject_id AND u.active=1
      JOIN acl a ON a.subject_id=m.subject_id
      WHERE a.viewer_id=?
    `).all(session.telegramId) as Array<{ subjectId: string; instance: string; clientId: string }>;
    return rows;
  }

  listUsers(): Array<{ telegramId: string; role: UserRole; active: boolean }> {
    return this.db.prepare('SELECT telegram_id AS telegramId, role, active FROM users ORDER BY telegram_id').all()
      .map((row) => ({ ...(row as { telegramId: string; role: UserRole; active: number }), active: (row as { active: number }).active === 1 }));
  }

  listAcl(): Array<{ viewerId: string; subjectId: string }> {
    return this.db.prepare('SELECT viewer_id AS viewerId, subject_id AS subjectId FROM acl ORDER BY viewer_id, subject_id').all() as Array<{ viewerId: string; subjectId: string }>;
  }

  listMappings(): Array<{ subjectId: string; instance: string; clientId: string }> {
    return this.db.prepare('SELECT subject_id AS subjectId, instance, client_id AS clientId FROM client_mapping ORDER BY subject_id, instance, client_id').all() as Array<{ subjectId: string; instance: string; clientId: string }>;
  }

  audit(actorId: string | null, action: string, target: string | null): void {
    this.db.prepare('INSERT INTO audit(actor_id, action, target, created_at) VALUES(?, ?, ?, ?)').run(actorId, action, target, Date.now());
  }

  listAudit(limit = 200): Array<{ actorId: string | null; action: string; target: string | null; createdAt: number }> {
    return this.db.prepare(
      'SELECT actor_id AS actorId, action, target, created_at AS createdAt FROM audit ORDER BY id DESC LIMIT ?',
    ).all(Math.max(1, Math.min(limit, 1000))) as Array<{ actorId: string | null; action: string; target: string | null; createdAt: number }>;
  }

  pruneExpired(now = Date.now()): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(now);
    this.db.prepare('DELETE FROM otp_challenges WHERE expires_at<=? OR used_at IS NOT NULL').run(now);
  }

  close(): void {
    this.db.close();
  }
}

export const AUTH_TTL_MS = SESSION_TTL_MS;
