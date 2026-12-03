import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertProductionCredentials, prepareAdminPassword, validateEncryptionKey, validateSessionSecret } from '../src/lib/runtime-credentials.mjs';

const pendingDirectory = '.secrets-pending';
const candidateName = /^[a-f0-9]{24}\.tmp$/;

/** @param {string} contents */
export function parseSecrets(contents) {
  /** @type {Record<string, string>} */
  const values = {};
  const lines = contents.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const separator = line.indexOf('=');
    const field = line.slice(0, separator);
    if (separator < 0 || !['ENCRYPTION_KEY', 'SESSION_SECRET'].includes(field)) {
      throw new Error('Secrets file contains an unknown field');
    }
    if (Object.hasOwn(values, field)) throw new Error(`Secrets file contains duplicate ${field}`);
    values[field] = line.slice(separator + 1);
  }
  return {
    ENCRYPTION_KEY: validateEncryptionKey(values.ENCRYPTION_KEY),
    SESSION_SECRET: validateSessionSecret(values.SESSION_SECRET),
  };
}

/** @param {unknown} error */
function isMissing(error) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** @param {string} directory */
async function pendingCandidates(directory) {
  const path = join(directory, pendingDirectory);
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new Error('Secrets staging directory must be private and owned by the application');
    }
    const entries = await readdir(path, { withFileTypes: true });
    if (entries.some((entry) => !candidateName.test(entry.name) || !entry.isFile())) {
      throw new Error('Secrets staging directory contains an invalid candidate');
    }
    return entries.map((entry) => join(path, entry.name));
  } finally { await handle.close(); }
}

/** @param {string} path */
async function removeCandidate(path) {
  try { await unlink(path); } catch (error) { if (!isMissing(error)) throw error; }
}

/** @param {string} directory */
async function syncDirectory(directory) {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

/** @param {string} directory */
async function readSecrets(directory) {
  const handle = await open(join(directory, '.secrets'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    let info = await handle.stat();
    if (!info.isFile() || info.size > 4096) throw new Error('Secrets file must be a single regular file');
    if (info.nlink !== 1) {
      await syncDirectory(directory);
      for (const candidate of await pendingCandidates(directory)) {
        let pending;
        try { pending = await lstat(candidate); } catch (error) { if (isMissing(error)) continue; throw error; }
        if (pending.dev === info.dev && pending.ino === info.ino) await removeCandidate(candidate);
      }
      info = await handle.stat();
      if (info.nlink !== 1) throw new Error('Secrets file must be a single regular file');
    }
    return parseSecrets(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}

/** @param {string} directory */
async function assertEmptyVolume(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'files' && entry.isDirectory() && (await readdir(join(directory, 'files'))).length === 0) continue;
    if (entry.name === pendingDirectory && entry.isDirectory()) { await pendingCandidates(directory); continue; }
    throw new Error('Secrets file is missing from an existing data volume; restore its backup');
  }
}

/** @param {string} directory */
export async function loadOrCreateSecrets(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Data directory must not be a symbolic link');
  const secretsPath = join(directory, '.secrets');
  try {
    return await readSecrets(directory);
  } catch (error) {
    if (!isMissing(error)) throw new Error('Secrets file is invalid; restore its backup', { cause: error });
  }
  try { await assertEmptyVolume(directory); } catch (error) {
    // A concurrent starter may have published and migrated since our first read.
    try { return await readSecrets(directory); } catch (readError) { if (!isMissing(readError)) throw readError; }
    throw error;
  }
  const stagingPath = join(directory, pendingDirectory);
  await mkdir(stagingPath, { mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await pendingCandidates(directory);
  const values = { ENCRYPTION_KEY: randomBytes(32).toString('hex'), SESSION_SECRET: randomBytes(32).toString('base64') };
  const temporary = join(stagingPath, `${randomBytes(12).toString('hex')}.tmp`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`ENCRYPTION_KEY=${values.ENCRYPTION_KEY}\nSESSION_SECRET=${values.SESSION_SECRET}\n`);
    await handle.sync();
    await handle.close();
    try { await link(temporary, secretsPath); } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    await syncDirectory(directory);
  } finally {
    await handle.close();
    await removeCandidate(temporary);
  }
  return readSecrets(directory);
}

/** @param {string[]} command @param {boolean} [volumeSecrets] */
export async function startApplication(command, volumeSecrets = false) {
  if (!command.length) throw new Error('Application command is required');
  process.env.NODE_ENV = 'production';
  const { loadEnvConfig } = createRequire(import.meta.resolve('next/package.json'))('@next/env');
  loadEnvConfig(process.cwd(), false);
  if (volumeSecrets) {
    process.env.ADMIN_PASSWORD_HASH = prepareAdminPassword(process.env);
    Object.assign(process.env, await loadOrCreateSecrets(resolve('data')));
  }
  assertProductionCredentials();
  delete process.env.ADMIN_PASSWORD;
  if (volumeSecrets) {
    const { migrateDatabase } = await import('./migrate.mjs');
    migrateDatabase(resolve('data/paste.db'), fileURLToPath(new URL('../drizzle/', import.meta.url)));
    console.log('[startup] Database migrations applied; starting application');
  }
  const child = spawn(command[0], command.slice(1), { stdio: 'inherit', env: process.env });
  const signals = /** @type {const} */ (['SIGINT', 'SIGTERM']);
  for (const signal of signals) process.on(signal, () => child.kill(signal));
  child.once('error', () => { console.error('[startup] Application command failed'); process.exitCode = 1; });
  child.once('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143); });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const volumeSecrets = args[0] === '--volume-secrets';
  if (volumeSecrets) args.shift();
  startApplication(args, volumeSecrets).catch((error) => {
    console.error(`[startup] ${error.message}`);
    if (error.cause instanceof Error) console.error(`[startup] ${error.cause.message}`);
    process.exitCode = 1;
  });
}
