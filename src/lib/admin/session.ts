import { createHmac, randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { cookies } from 'next/headers';
import { eq, lte } from 'drizzle-orm';
import { db } from '@/lib/db';
import { adminSessionRevocations } from '@/lib/db/schema';
import { validateSessionSecret } from '@/lib/runtime-credentials.mjs';

export const SESSION_COOKIE_NAME = 'admin_session';
const SESSION_DURATION = 60 * 60 * 24 * 7;

function getSessionSecret(): Uint8Array {
  const secret = process.env.SESSION_SECRET;
  const passwordHash = process.env.ADMIN_PASSWORD_HASH;
  if (process.env.NODE_ENV === 'production') {
    validateSessionSecret(secret);
    if (!passwordHash) throw new Error('ADMIN_PASSWORD_HASH must be configured');
  }
  return createHmac('sha256', secret || 'fallback-secret-for-development')
    .update('paste:admin-session:v1\0')
    .update(passwordHash || '')
    .digest();
}

interface SessionPayload {
  isAdmin: true;
  jti: string;
  iat: number;
  exp: number;
}

export async function encrypt(payload: Pick<SessionPayload, 'isAdmin'>): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION}s`)
    .sign(getSessionSecret());
}

async function readSession(token: string): Promise<SessionPayload | null> {
  const verified = await jwtVerify(token, getSessionSecret(), {
    algorithms: ['HS256'],
    requiredClaims: ['jti', 'iat', 'exp'],
  }).catch(() => null);
  if (!verified) return null;
  const { isAdmin, jti, iat, exp } = verified.payload;
  if (isAdmin !== true || typeof jti !== 'string' || !jti ||
      typeof iat !== 'number' || !Number.isInteger(iat) || iat > Math.floor(Date.now() / 1000) ||
      typeof exp !== 'number' || !Number.isInteger(exp) || exp <= iat) return null;
  if (db.select({ jti: adminSessionRevocations.jti }).from(adminSessionRevocations)
      .where(eq(adminSessionRevocations.jti, jti)).get()) return null;
  return { isAdmin, jti, iat, exp };
}

export async function decrypt(token: string): Promise<SessionPayload | null> {
  try {
    return await readSession(token);
  } catch {
    return null;
  }
}

export async function createSession(): Promise<void> {
  const token = await encrypt({ isAdmin: true });
  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: SESSION_DURATION,
    path: '/',
  });
}

export async function deleteSession(): Promise<void> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (token) {
    const payload = await readSession(token);
    if (payload) {
      db.transaction((tx) => {
        tx.delete(adminSessionRevocations).where(lte(adminSessionRevocations.expiresAt, new Date())).run();
        tx.insert(adminSessionRevocations).values({ jti: payload.jti, expiresAt: new Date(payload.exp * 1000) })
          .onConflictDoNothing().run();
      }, { behavior: 'immediate' });
    }
  }
  cookieStore.delete(SESSION_COOKIE_NAME);
}

export async function verifySession(): Promise<boolean> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  return token ? await decrypt(token) !== null : false;
}
