// @vitest-environment node
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { SignJWT, decodeJwt } from 'jose';
import { NextRequest } from 'next/server';
import { db } from './database';
import { adminSessionRevocations } from '@/lib/db/schema';
import { decrypt, SESSION_COOKIE_NAME } from '@/lib/admin/session';
import { POST as login } from '../admin/login/route';
import { POST as logout } from '../admin/logout/route';
import { GET as stats } from '../admin/stats/route';
import { proxy } from '../../../proxy';

const cookie = vi.hoisted(() => ({ value: undefined as string | undefined, set: vi.fn(), delete: vi.fn() }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => name === 'admin_session' && cookie.value ? { value: cookie.value } : undefined,
    set: (name: string, value: string, options: unknown) => { cookie.value = value; cookie.set(name, value, options); },
    delete: (name: string) => { cookie.value = undefined; cookie.delete(name); },
  }),
}));
vi.mock('@/lib/db', async () => await import('./database'));

let source = 0;
async function signIn() {
  const response = await login(new NextRequest('http://localhost/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': `session-${++source}` },
    body: JSON.stringify({ password: 'session-password' }),
  }));
  expect(response.status).toBe(200);
  expect(cookie.value).toBeTruthy();
  return cookie.value!;
}
function page(token: string) {
  return proxy(new NextRequest('http://localhost/admin', { headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` } }));
}
async function expectDenied(token: string) {
  cookie.value = token;
  expect((await stats()).status).toBe(401);
  expect((await page(token)).headers.get('location')).toBe('http://localhost/admin/login');
}

beforeEach(() => {
  db.delete(adminSessionRevocations).run();
  cookie.value = undefined;
  cookie.set.mockClear();
  cookie.delete.mockClear();
  vi.stubEnv('SESSION_SECRET', 'session-test-key-with-at-least-32-bytes');
  vi.stubEnv('ADMIN_PASSWORD_HASH', bcrypt.hashSync('session-password', 4));
  vi.stubEnv('TRUST_PROXY', 'true');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('admin session lifecycle through login, logout, API and page proxy', () => {
  it('revokes only the logged-out cookie, persists revocation, and allows a retry', async () => {
    const first = await signIn();
    const second = await signIn();
    const firstClaims = decodeJwt(first);
    const secondClaims = decodeJwt(second);
    expect(firstClaims.jti).toEqual(expect.any(String));
    expect(firstClaims.jti).not.toBe(secondClaims.jti);
    expect(firstClaims.exp! - firstClaims.iat!).toBe(7 * 86400);
    cookie.value = first;
    expect((await stats()).status).toBe(200);
    expect((await page(first)).headers.get('x-middleware-next')).toBe('1');
    expect((await logout()).status).toBe(200);
    expect(cookie.delete).toHaveBeenCalledWith(SESSION_COOKIE_NAME);
    expect(db.select().from(adminSessionRevocations).all()).toEqual([
      { jti: firstClaims.jti, expiresAt: new Date(firstClaims.exp! * 1000) },
    ]);
    await expectDenied(first);
    expect((await logout()).status).toBe(200);
    expect(db.select().from(adminSessionRevocations).all()).toHaveLength(1);
    cookie.value = second;
    expect((await stats()).status).toBe(200);
    expect((await page(second)).headers.get('x-middleware-next')).toBe('1');
  });

  it('keeps the seven-day production cookie attributes', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const token = await signIn();
    expect(cookie.set).toHaveBeenCalledWith(SESSION_COOKIE_NAME, token, {
      httpOnly: true, secure: true, sameSite: 'lax', maxAge: 7 * 86400, path: '/',
    });
  });

  it('rejects expired sessions and removes expired revocations on a later logout', async () => {
    const expired = await signIn();
    cookie.value = expired;
    await logout();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + (7 * 86400 + 1) * 1000);
    await expectDenied(expired);
    const current = await signIn();
    expect((await logout()).status).toBe(200);
    expect(db.select().from(adminSessionRevocations).all().map((row) => row.jti)).toEqual([decodeJwt(current).jti]);
  });

  it('invalidates old sessions when the password hash or session secret changes', async () => {
    const original = await signIn();
    vi.stubEnv('ADMIN_PASSWORD_HASH', bcrypt.hashSync('session-password', 4));
    await expectDenied(original);
    const afterRestart = await signIn();
    expect(await decrypt(afterRestart)).not.toBeNull();
    vi.stubEnv('ADMIN_PASSWORD_HASH', bcrypt.hashSync('new-password', 4));
    await expectDenied(afterRestart);
    vi.stubEnv('ADMIN_PASSWORD_HASH', bcrypt.hashSync('session-password', 4));
    const afterPasswordChange = await signIn();
    vi.stubEnv('SESSION_SECRET', 'another-session-key-with-at-least-32-bytes');
    await expectDenied(afterPasswordChange);
  });

  it('rejects legacy, missing, and invalid claims even with a valid signature', async () => {
    const legacy = await new SignJWT({ isAdmin: true }).setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt().setExpirationTime('7d').sign(new TextEncoder().encode(process.env.SESSION_SECRET));
    await expectDenied(legacy);
    const key = createHmac('sha256', process.env.SESSION_SECRET!).update('paste:admin-session:v1\0')
      .update(process.env.ADMIN_PASSWORD_HASH!).digest();
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [
      { isAdmin: true, iat: now, exp: now + 60 },
      { isAdmin: false, jti: 'non-admin', iat: now, exp: now + 60 },
      { isAdmin: true, jti: 'missing-exp', iat: now },
      { isAdmin: true, jti: 'future-iat', iat: now + 30, exp: now + 60 },
      { isAdmin: true, jti: '', iat: now, exp: now + 60 },
    ]) {
      await expectDenied(await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(key));
    }
    const signed = await signIn();
    await expectDenied(`${signed.slice(0, -10)}tampered00`);
  });

  it('denies access and refuses a successful logout while revocation storage is unavailable', async () => {
    const token = await signIn();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.$client.exec('ALTER TABLE admin_session_revocations RENAME TO unavailable_revocations');
    try {
      await expectDenied(token);
      expect((await logout()).status).toBe(500);
      expect(cookie.delete).not.toHaveBeenCalled();
    } finally {
      db.$client.exec('ALTER TABLE unavailable_revocations RENAME TO admin_session_revocations');
    }
    expect((await stats()).status).toBe(200);
    db.$client.exec("CREATE TRIGGER fail_revoke BEFORE INSERT ON admin_session_revocations BEGIN SELECT RAISE(ABORT, 'write failed'); END;");
    try {
      expect((await logout()).status).toBe(500);
      expect(cookie.delete).not.toHaveBeenCalled();
    } finally { db.$client.exec('DROP TRIGGER fail_revoke'); }
    expect((await logout()).status).toBe(200);
    await expectDenied(token);
  });
});
