import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthStore } from '../src/server/auth';

let directory = '';
let auth: AuthStore | undefined;

afterEach(() => {
  auth?.close();
  auth = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = '';
});

function createStore(): AuthStore {
  directory = mkdtempSync(join(tmpdir(), 'atlas-auth-'));
  auth = new AuthStore(join(directory, 'auth.sqlite'), 'test-pepper-that-is-long-enough-123456789', ['12345']);
  return auth;
}

describe('Telegram OTP authentication and ACL', () => {
  it('issues a single-use OTP only to an enabled Telegram identity', () => {
    const store = createStore();
    expect(store.createOtp('99999')).toBeNull();
    const code = store.createOtp('12345');
    expect(code).toMatch(/^\d{8}$/);
    const result = store.verifyOtp(code!);
    expect(result?.session.telegramId).toBe('12345');
    expect(result?.session.role).toBe('admin');
    expect(store.verifyOtp(code!)).toBeNull();
    expect(store.getSession(result?.token)?.telegramId).toBe('12345');
    expect(result!.session.expiresAt - Date.now()).toBeGreaterThan(15 * 60_000);

    // A service restart must not invalidate an otherwise-valid browser session.
    const dbPath = join(directory, 'auth.sqlite');
    store.close();
    auth = new AuthStore(dbPath, 'test-pepper-that-is-long-enough-123456789', ['12345']);
    expect(auth.getSession(result!.token)?.telegramId).toBe('12345');
  });

  it('filters mapped clients through explicit Telegram-to-Telegram grants', () => {
    const store = createStore();
    store.addUser('22222', 'user');
    store.addUser('33333', 'user');
    store.setClientMapping('22222', 'primary', 'pdns', true, '12345');
    store.setClientMapping('22222', 'secondary', 'pdns-non', true, '12345');
    const viewer = { telegramId: '33333', role: 'user' as const, expiresAt: Date.now() + 60_000 };
    expect(store.allowedClients(viewer)).toEqual([]);
    store.setGrant('33333', '22222', true, '12345');
    expect(store.allowedClients(viewer)).toEqual([
      { subjectId: '22222', instance: 'primary', clientId: 'pdns' },
      { subjectId: '22222', instance: 'secondary', clientId: 'pdns-non' },
    ]);
    store.renameInstance('primary', 'dnscore1');
    store.renameInstance('secondary', 'dnscore2');
    expect(store.allowedClients(viewer)).toEqual([
      { subjectId: '22222', instance: 'dnscore1', clientId: 'pdns' },
      { subjectId: '22222', instance: 'dnscore2', clientId: 'pdns-non' },
    ]);
    store.setGrant('33333', '22222', false, '12345');
    expect(store.allowedClients(viewer)).toEqual([]);
  });

  it('prevents self-disable and protects the last active administrator', () => {
    const store = createStore();
    expect(() => store.removeUser('12345', '12345')).toThrow('You cannot disable your own account');
    expect(() => store.setUserRole('12345', 'user', '12345')).toThrow('You cannot demote your own administrator account');
    expect(() => store.setUserRole('12345', 'user', '99999')).toThrow('Cannot demote the last active administrator');
    expect(() => store.addUser('12345', 'user', '99999')).toThrow('Cannot demote the last active administrator');
    expect(() => store.removeUser('12345', '99999')).toThrow('Cannot disable the last active administrator');
    store.addUser('22222', 'admin', '12345');
    store.setUserRole('12345', 'user', '22222');
    expect(store.listUsers().find(user => user.telegramId === '12345')?.role).toBe('user');
    store.removeUser('12345', '22222');
    expect(store.listUsers().find(user => user.telegramId === '12345')?.active).toBe(false);
  });

  it('allows role changes but never demotes the last active administrator', () => {
    const store = createStore();
    store.addUser('22222', 'user', '12345');
    store.setUserRole('22222', 'admin', '12345');
    expect(store.listUsers().find(user => user.telegramId === '22222')?.role).toBe('admin');
    store.setUserRole('22222', 'user', '12345');
    expect(store.listUsers().find(user => user.telegramId === '22222')?.role).toBe('user');
  });

  it('revokes active sessions when a Telegram user is disabled', () => {
    const store = createStore();
    store.addUser('22222', 'user', '12345');
    const code = store.createOtp('22222')!;
    const session = store.verifyOtp(code)!;
    store.removeUser('22222', '12345');
    expect(store.getSession(session.token)).toBeNull();
    expect(store.createOtp('22222')).toBeNull();
  });
});
