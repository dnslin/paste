// @vitest-environment node
import { mkdtemp, mkdir, readFile, readdir, writeFile, stat, symlink, link, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compareSync, hashSync } from 'bcryptjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOrCreateSecrets, parseSecrets } from '../startup.mjs';
import { prepareVolume } from '../prepare-volume.mjs';
import { assertProductionCredentials, prepareAdminPassword } from '../../src/lib/runtime-credentials.mjs';

const key = '0123456789abcdef'.repeat(4);
const sessionSecret = Buffer.alloc(32, 183).toString('base64');
const legacySecrets = `ENCRYPTION_KEY=${key}\nSESSION_SECRET=${sessionSecret}\n`;
const roots: string[] = [];
async function temporary() {
  const root = await mkdtemp(join(tmpdir(), 'paste-startup-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('runtime credentials', () => {
  it.each([undefined, '', ' ', 'your-admin-password', 'your-password', '密'.repeat(25)])('rejects invalid plaintext credentials without including them in errors', (password) => {
    expect(() => prepareAdminPassword({ ADMIN_PASSWORD: password })).toThrow(/^ADMIN_PASSWORD must/);
  });

  it('accepts a 72-byte password and validates directly supplied hashes', () => {
    const password = '密'.repeat(24);
    const hash = prepareAdminPassword({ ADMIN_PASSWORD: password });
    expect(compareSync(password, hash)).toBe(true);
    expect(prepareAdminPassword({ ADMIN_PASSWORD_HASH: hash })).toBe(hash);
    expect(() => prepareAdminPassword({ ADMIN_PASSWORD_HASH: 'invalid' })).toThrow(/^ADMIN_PASSWORD_HASH must/);
    expect(() => prepareAdminPassword({ ADMIN_PASSWORD_HASH: hashSync('your-admin-password', 4) })).toThrow(/published example/);
    expect(() => prepareAdminPassword({ ADMIN_PASSWORD_HASH: hashSync('your-password', 4) })).toThrow(/published example/);
  });

  it.each([undefined, '', 'your-session-secret-here', 'fallback-secret-for-development', 'a'.repeat(31)])('rejects weak production session secrets', (secret) => {
    expect(() => assertProductionCredentials({ NODE_ENV: 'production', ADMIN_PASSWORD_HASH: hashSync('private-admin', 4), SESSION_SECRET: secret })).toThrow(/^SESSION_SECRET must/);
  });

  it('requires a valid private admin hash in production and leaves development optional', () => {
    expect(() => assertProductionCredentials({ NODE_ENV: 'production', SESSION_SECRET: sessionSecret })).toThrow(/^ADMIN_PASSWORD_HASH must/);
    expect(() => assertProductionCredentials({ NODE_ENV: 'development' })).not.toThrow();
    expect(() => assertProductionCredentials({ NODE_ENV: 'production', ADMIN_PASSWORD_HASH: hashSync('private-admin', 4), SESSION_SECRET: '密'.repeat(11), ENCRYPTION_KEY: key })).not.toThrow();
  });

  it.each([undefined, '', 'g'.repeat(64), 'a'.repeat(63)])('rejects invalid production AES keys', (encryptionKey) => {
    expect(() => assertProductionCredentials({ NODE_ENV: 'production', ADMIN_PASSWORD_HASH: hashSync('private-admin', 4), SESSION_SECRET: sessionSecret, ENCRYPTION_KEY: encryptionKey })).toThrow(/^ENCRYPTION_KEY must/);
  });

  it('rejects invalid standalone production config before starting cleanup', async () => {
    const startFileCleanup = vi.fn();
    vi.doMock('@/lib/file-cleanup-job', () => ({ startFileCleanup }));
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ADMIN_PASSWORD_HASH', hashSync('your-admin-password', 4));
    vi.stubEnv('SESSION_SECRET', sessionSecret);
    const { register } = await import('../../instrumentation');
    await expect(register()).rejects.toThrow(/ADMIN_PASSWORD_HASH/);
    expect(startFileCleanup).not.toHaveBeenCalled();
    vi.doUnmock('@/lib/file-cleanup-job');
  });

  it('does not require runtime credentials during a production build', async () => {
    const startFileCleanup = vi.fn();
    vi.doMock('@/lib/file-cleanup-job', () => ({ startFileCleanup }));
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ADMIN_PASSWORD_HASH', '');
    const { register } = await import('../../instrumentation');
    await expect(register()).resolves.toBeUndefined();
    expect(startFileCleanup).toHaveBeenCalledOnce();
    vi.doUnmock('@/lib/file-cleanup-job');
  });
});

describe('persisted secrets', () => {
  it('creates one private file on an empty volume and reuses its exact bytes after restart', async () => {
    const root = await temporary();
    await mkdir(join(root, 'files'));
    const first = await loadOrCreateSecrets(root);
    const original = await readFile(join(root, '.secrets'));
    expect(first.ENCRYPTION_KEY).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.from(first.SESSION_SECRET, 'base64')).toHaveLength(32);
    expect((await stat(join(root, '.secrets'))).mode & 0o777).toBe(0o600);
    expect(await loadOrCreateSecrets(root)).toEqual(first);
    expect(await readFile(join(root, '.secrets'))).toEqual(original);
  });

  it.each(['partial', legacySecrets])('retries an empty volume after an interrupted candidate write', async (contents) => {
    const root = await temporary();
    await mkdir(join(root, '.secrets-pending'), { mode: 0o700 });
    const pending = join(root, '.secrets-pending', `${'a'.repeat(24)}.tmp`);
    await writeFile(pending, contents, { mode: 0o600 });
    const first = await loadOrCreateSecrets(root);
    expect(await loadOrCreateSecrets(root)).toEqual(first);
    expect(await readFile(pending, 'utf8')).toBe(contents);
  });

  it('recovers publication interrupted before unlinking the winning candidate', async () => {
    const root = await temporary();
    await mkdir(join(root, '.secrets-pending'), { mode: 0o700 });
    const pending = join(root, '.secrets-pending', `${'a'.repeat(24)}.tmp`);
    await writeFile(pending, legacySecrets, { mode: 0o600 });
    await link(pending, join(root, '.secrets'));
    await prepareVolume(root, process.getuid!(), process.getgid!());
    expect((await stat(pending)).nlink).toBe(2);
    expect(await loadOrCreateSecrets(root)).toEqual({ ENCRYPTION_KEY: key, SESSION_SECRET: sessionSecret });
    expect((await stat(join(root, '.secrets'))).nlink).toBe(1);
    await expect(stat(pending)).rejects.toHaveProperty('code', 'ENOENT');
    expect(await readFile(join(root, '.secrets'), 'utf8')).toBe(legacySecrets);
  });

  it('lets simultaneous starters reuse the winner without overwriting its key', async () => {
    const root = await temporary();
    const starters = await Promise.all(Array.from({ length: 8 }, () => loadOrCreateSecrets(root)));
    for (const secrets of starters) expect(secrets).toEqual(starters[0]);
    expect(await loadOrCreateSecrets(root)).toEqual(starters[0]);
    expect(await readdir(join(root, '.secrets-pending'))).toEqual([]);
    expect((await stat(join(root, '.secrets'))).nlink).toBe(1);
  });

  it('preserves legacy Base64 padding and decrypts legacy text and file bytes with the same key', async () => {
    const root = await temporary();
    await writeFile(join(root, '.secrets'), legacySecrets, { mode: 0o600 });
    await writeFile(join(root, 'paste.db'), 'historical database');
    const content = Buffer.from('旧版内容\nfile and text');
    const iv = Buffer.alloc(12, 7);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
    const encrypted = Buffer.concat([cipher.update(content), cipher.final()]);
    const file = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    const loaded = await loadOrCreateSecrets(root);
    expect(loaded.SESSION_SECRET).toBe(sessionSecret);
    expect(Buffer.from(loaded.ENCRYPTION_KEY, 'hex')).toEqual(Buffer.from(key, 'hex'));
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(loaded.ENCRYPTION_KEY, 'hex'), file.subarray(0, 12));
    decipher.setAuthTag(file.subarray(12, 28));
    expect(Buffer.concat([decipher.update(file.subarray(28)), decipher.final()])).toEqual(content);
    expect(await readFile(join(root, '.secrets'), 'utf8')).toBe(legacySecrets);
  });

  it.each([
    `ENCRYPTION_KEY=${key}\nSESSION_SECRET=${sessionSecret}\nEXTRA=ignored\n`,
    `ENCRYPTION_KEY=${key}\nSESSION_SECRET=${sessionSecret}\nSESSION_SECRET=duplicate\n`,
    `ENCRYPTION_KEY=${'g'.repeat(64)}\nSESSION_SECRET=${sessionSecret}\n`,
    `ENCRYPTION_KEY=${key}\n`,
    `ENCRYPTION_KEY=${key}\nSESSION_SECRET=short\n`,
    `ENCRYPTION_KEY=${key}\nSESSION_SECRET=${sessionSecret}\n\n`,
  ])('keeps malformed legacy files unchanged', async (contents) => {
    const root = await temporary();
    await writeFile(join(root, '.secrets'), contents);
    await expect(loadOrCreateSecrets(root)).rejects.toThrow(/restore its backup/);
    expect(await readFile(join(root, '.secrets'), 'utf8')).toBe(contents);
  });

  it('treats shell syntax as literal values without executing it', async () => {
    const root = await temporary();
    const marker = join(root, 'executed');
    const literal = `$(touch ${marker})${sessionSecret}`;
    await writeFile(join(root, '.secrets'), `ENCRYPTION_KEY=${key}\nSESSION_SECRET=${literal}\n`);
    expect((await loadOrCreateSecrets(root)).SESSION_SECRET).toBe(literal);
    await expect(stat(marker)).rejects.toHaveProperty('code', 'ENOENT');
    expect(() => parseSecrets(`${legacySecrets}touch ${marker}\n`)).toThrow(/unknown field/);
  });

  it.each(['paste.db', 'files/old.bin'])('does not replace a lost key on a volume with %s', async (historicalPath) => {
    const root = await temporary();
    await mkdir(join(root, 'files'));
    await writeFile(join(root, historicalPath), 'historical data');
    await mkdir(join(root, '.secrets-pending'), { mode: 0o700 });
    await writeFile(join(root, '.secrets-pending', `${'a'.repeat(24)}.tmp`), legacySecrets);
    await expect(loadOrCreateSecrets(root)).rejects.toThrow(/restore its backup/);
    await expect(stat(join(root, '.secrets'))).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('rejects secret symlinks, hard links, and directories without modifying their targets', async () => {
    for (const kind of ['symlink', 'hardlink', 'directory']) {
      const root = await temporary();
      const target = join(root, 'backup');
      await writeFile(target, legacySecrets);
      if (kind === 'symlink') await symlink(target, join(root, '.secrets'));
      else if (kind === 'hardlink') await link(target, join(root, '.secrets'));
      else await mkdir(join(root, '.secrets'));
      await expect(loadOrCreateSecrets(root)).rejects.toThrow(/restore its backup/);
      expect(await readFile(target, 'utf8')).toBe(legacySecrets);
    }
  });
});

describe('volume preparation and startup command', () => {
  it('repairs only known paths and rejects symlinks without changing targets', async () => {
    const root = await temporary();
    await mkdir(join(root, 'files'));
    await writeFile(join(root, '.secrets'), legacySecrets, { mode: 0o644 });
    await writeFile(join(root, 'untouched'), 'not application data', { mode: 0o644 });
    const uid = process.getuid!();
    const gid = process.getgid!();
    await prepareVolume(root, uid, gid);
    await prepareVolume(root, uid, gid);
    expect((await stat(join(root, '.secrets'))).mode & 0o777).toBe(0o600);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(join(root, 'untouched'))).mode & 0o777).toBe(0o644);
    await symlink(join(root, 'untouched'), join(root, 'paste.db'));
    await expect(prepareVolume(root, uid, gid)).rejects.toThrow(/invalid path/);
    expect((await stat(join(root, 'untouched'))).mode & 0o777).toBe(0o644);
  });

  it('never changes the ownership or permissions of a hardlinked key', async () => {
    const root = await temporary();
    const backup = join(root, 'backup');
    await writeFile(backup, legacySecrets, { mode: 0o644 });
    await link(backup, join(root, '.secrets'));
    const before = await stat(backup);
    await prepareVolume(root, process.getuid!(), process.getgid!());
    const after = await stat(backup);
    expect([after.uid, after.gid, after.mode]).toEqual([before.uid, before.gid, before.mode]);
    await expect(loadOrCreateSecrets(root)).rejects.toThrow(/restore its backup/);
    expect(await readFile(backup, 'utf8')).toBe(legacySecrets);
  });

  it('stops the real startup command on invalid credentials before creating a key or launching the command', async () => {
    const root = await temporary();
    const marker = join(root, 'listening');
    const result = spawnSync(process.execPath, [resolve('scripts/startup.mjs'), '--volume-secrets', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'started')`], {
      cwd: root, env: { ...process.env, NODE_ENV: 'production', ADMIN_PASSWORD: 'your-admin-password', ADMIN_PASSWORD_HASH: '' }, encoding: 'utf8', timeout: 10000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ADMIN_PASSWORD must');
    expect(result.stderr).not.toContain('your-admin-password');
    await expect(stat(marker)).rejects.toHaveProperty('code', 'ENOENT');
    await expect(stat(join(root, 'data/.secrets'))).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('migrates and launches with persisted keys without exposing the plaintext admin password', async () => {
    const root = await temporary();
    await mkdir(join(root, 'data'));
    await writeFile(join(root, 'data/.secrets'), legacySecrets, { mode: 0o600 });
    const marker = join(root, 'started.json');
    const result = spawnSync(process.execPath, [resolve('scripts/startup.mjs'), '--volume-secrets', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({key:process.env.ENCRYPTION_KEY,session:process.env.SESSION_SECRET,passwordPresent:'ADMIN_PASSWORD' in process.env,hash:process.env.ADMIN_PASSWORD_HASH}))`], {
      cwd: root, env: { ...process.env, NODE_ENV: 'production', ADMIN_PASSWORD: 'startup-private-password', ADMIN_PASSWORD_HASH: '' }, encoding: 'utf8', timeout: 15000,
    });
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(await readFile(marker, 'utf8'));
    expect(observed.key).toBe(key);
    expect(observed.session).toBe(sessionSecret);
    expect(observed.passwordPresent).toBe(false);
    expect(compareSync('startup-private-password', observed.hash)).toBe(true);
    expect((await stat(join(root, 'data/paste.db'))).size).toBeGreaterThan(0);
    expect(await readFile(join(root, 'data/.secrets'), 'utf8')).toBe(legacySecrets);
  }, 20000);

  it('forwards termination to the launched service and preserves its graceful exit status', async () => {
    const root = await temporary();
    const marker = join(root, 'terminated');
    const code = `process.on('SIGTERM',()=>{require('node:fs').writeFileSync(${JSON.stringify(marker)},'graceful');process.exit(0)});console.log('READY');setTimeout(()=>process.exit(98),10000)`;
    const child = spawn(process.execPath, [resolve('scripts/startup.mjs'), '--volume-secrets', process.execPath, '-e', code], {
      cwd: root, env: { ...process.env, NODE_ENV: 'production', ADMIN_PASSWORD_HASH: hashSync('private-admin', 4) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const result = await new Promise<number | null>((resolveExit, reject) => {
        child.once('error', reject);
        child.once('exit', resolveExit);
        child.stdout.on('data', (data: Buffer) => { if (data.toString().includes('READY')) child.kill('SIGTERM'); });
      });
      expect(result).toBe(0);
      expect(await readFile(marker, 'utf8')).toBe('graceful');
    } finally { child.kill('SIGKILL'); }
  }, 20000);

  it.each(['ADMIN_PASSWORD_HASH', 'SESSION_SECRET', 'ENCRYPTION_KEY'])('rejects invalid direct Node %s before the application can listen', async (field) => {
    const root = await temporary();
    const marker = join(root, 'listening');
    const env = { ...process.env, ADMIN_PASSWORD_HASH: hashSync('private-admin', 4), SESSION_SECRET: sessionSecret, ENCRYPTION_KEY: key, [field]: 'invalid' };
    const result = spawnSync(process.execPath, [resolve('scripts/startup.mjs'), process.execPath, '-e', `require('node:net').createServer().listen(0,()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'listening'))`], {
      cwd: root, env, encoding: 'utf8', timeout: 10000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(field);
    await expect(stat(marker)).rejects.toHaveProperty('code', 'ENOENT');
    await expect(stat(join(root, 'data'))).rejects.toHaveProperty('code', 'ENOENT');
  });

  it('loads production Next environment files and starts without generating keys or migrating', async () => {
    const root = await temporary();
    const hash = hashSync('private-admin', 4);
    await writeFile(join(root, '.env'), `ENCRYPTION_KEY=invalid\nSESSION_SECRET=invalid\nADMIN_PASSWORD_HASH=invalid\n`);
    await writeFile(join(root, '.env.production'), `ENCRYPTION_KEY=${key}\nSESSION_SECRET=${sessionSecret}\nADMIN_PASSWORD_HASH=${hash.replaceAll('$', '\\$')}\n`);
    const marker = join(root, 'started.json');
    const env = { ...process.env };
    for (const field of ['NODE_ENV', 'ENCRYPTION_KEY', 'SESSION_SECRET', 'ADMIN_PASSWORD_HASH', '__NEXT_PROCESSED_ENV']) delete env[field];
    const result = spawnSync(process.execPath, [resolve('scripts/startup.mjs'), process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({key:process.env.ENCRYPTION_KEY,session:process.env.SESSION_SECRET,hash:process.env.ADMIN_PASSWORD_HASH,mode:process.env.NODE_ENV}))`], {
      cwd: root, env, encoding: 'utf8', timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual({ key, session: sessionSecret, hash, mode: 'production' });
    await expect(stat(join(root, 'data'))).rejects.toHaveProperty('code', 'ENOENT');
    const { scripts } = JSON.parse(await readFile(resolve('package.json'), 'utf8'));
    expect(scripts.start).toBe('node scripts/startup.mjs node node_modules/next/dist/bin/next start');
  });
});
