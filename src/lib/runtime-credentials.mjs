import { compareSync, hashSync } from 'bcryptjs';

const EXAMPLE_PASSWORDS = ['your-admin-password', 'your-password'];
const EXAMPLE_SESSION_SECRETS = new Set([
  'your-session-secret-here',
  'fallback-secret-for-development',
]);

/** @param {string | undefined} value */
export function validateSessionSecret(value) {
  if (!value || !value.trim() || Buffer.byteLength(value, 'utf8') < 32 || EXAMPLE_SESSION_SECRETS.has(value)) {
    throw new Error('SESSION_SECRET must be a private value of at least 32 UTF-8 bytes');
  }
  return value;
}

/** @param {string | undefined} value */
export function validateEncryptionKey(value) {
  if (!value || !/^[a-fA-F0-9]{64}$/.test(value)) {
    throw new Error('ENCRYPTION_KEY must contain 64 hexadecimal characters');
  }
  return value;
}

/** @param {string | undefined} value */
export function validateAdminPasswordHash(value) {
  if (!value || !/^\$2[aby]\$(0[4-9]|[12][0-9]|3[01])\$[./A-Za-z0-9]{53}$/.test(value)) {
    throw new Error('ADMIN_PASSWORD_HASH must be a valid bcrypt hash');
  }
  if (EXAMPLE_PASSWORDS.some((password) => compareSync(password, value))) {
    throw new Error('ADMIN_PASSWORD_HASH must not match the published example password');
  }
  return value;
}

/** @param {{ ADMIN_PASSWORD?: string, ADMIN_PASSWORD_HASH?: string }} env */
export function prepareAdminPassword(env) {
  if (env.ADMIN_PASSWORD_HASH) return validateAdminPasswordHash(env.ADMIN_PASSWORD_HASH);
  const password = env.ADMIN_PASSWORD;
  if (!password || !password.trim() || Buffer.byteLength(password, 'utf8') > 72 || EXAMPLE_PASSWORDS.includes(password)) {
    throw new Error('ADMIN_PASSWORD must be private, non-blank, and at most 72 UTF-8 bytes');
  }
  return hashSync(password, 10);
}

/** @param {{ NODE_ENV?: string, ADMIN_PASSWORD_HASH?: string, SESSION_SECRET?: string, ENCRYPTION_KEY?: string }} [env] */
export function assertProductionCredentials(env = process.env) {
  if (env.NODE_ENV !== 'production') return;
  validateAdminPasswordHash(env.ADMIN_PASSWORD_HASH);
  validateSessionSecret(env.SESSION_SECRET);
  validateEncryptionKey(env.ENCRYPTION_KEY);
}
