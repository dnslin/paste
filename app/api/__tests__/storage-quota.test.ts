// @vitest-environment node
import { mkdir, mkdtemp, opendir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from './database';
import { fileShares, pastes, passwordAttempts, textStorageUsage } from '@/lib/db/schema';
import { POST as create } from '../pastes/route';
import { POST as upload } from '../files/route';
import { DELETE as remove } from '../admin/pastes/[id]/route';
import { getFileStorageUsage, reserveFileUpload } from '@/lib/file-storage';
import { MAX_FILE_BYTES } from '@/lib/file-rules';
import { DISK_RESERVE_BYTES, reserveDiskSpace, SQLITE_WRITE_OVERHEAD_BYTES } from '@/lib/storage-quota';

vi.mock('@/lib/db', async () => await import('./database'));
vi.mock('@/lib/admin/session', () => ({ verifySession: vi.fn(async () => true) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, opendir: vi.fn(fs.opendir), stat: vi.fn(fs.stat), statfs: vi.fn(fs.statfs), rename: vi.fn(fs.rename) };
});

let directory: string;
let sequence = 0;
function request(content = 'x') {
  return new NextRequest('http://localhost/api/pastes', { method: 'POST', body: JSON.stringify({ content }),
    headers: { 'content-type': 'application/json', 'x-real-ip': `quota-${++sequence}` } });
}
function fileRequest() {
  const form = new FormData();
  form.set('file', new File([''], 'empty.txt'));
  return new NextRequest('http://localhost/api/files', { method: 'POST', body: form, headers: { 'x-real-ip': `quota-${++sequence}` } });
}
function usage() { return db.select().from(textStorageUsage).get()!.usedBytes; }
function totalContentBytes() {
  return db.$client.prepare('SELECT coalesce(sum(length(CAST(content AS BLOB))), 0) AS bytes FROM pastes').get();
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'paste-quota-'));
  vi.stubEnv('FILE_STORAGE_DIR', directory);
  vi.stubEnv('ENCRYPTION_KEY', 'a'.repeat(64));
  vi.stubEnv('TRUST_PROXY', 'true');
  db.delete(passwordAttempts).run();
  db.delete(pastes).run();
  db.delete(fileShares).run();
});
afterEach(async () => {
  vi.mocked(opendir).mockReset(); vi.mocked(stat).mockReset(); vi.mocked(statfs).mockReset(); vi.mocked(rename).mockReset();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

describe('text storage admission', () => {
  it('budgets ciphertext bytes atomically and frees capacity only after a real deletion', async () => {
    vi.stubEnv('TEXT_STORAGE_MAX_BYTES', '35');
    const statements: string[] = [];
    const prepare = db.$client.prepare.bind(db.$client);
    vi.spyOn(db.$client, 'prepare').mockImplementation((sql) => { statements.push(sql); return prepare(sql); });
    const responses = await Promise.all([create(request()), create(request())]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 507]);
    expect(statements.filter((sql) => /sum\s*\(/i.test(sql))).toHaveLength(0);
    expect(usage()).toBe(35);
    expect(totalContentBytes()).toEqual({ bytes: 35 });
    const paste = db.select().from(pastes).get()!;
    db.update(pastes).set({ burnCount: 0, expiresAt: new Date(0) }).run();
    expect((await create(request())).status).toBe(507);
    expect(usage()).toBe(35);
    expect((await remove(new NextRequest('http://localhost/remove'), { params: Promise.resolve({ id: paste.id }) })).status).toBe(200);
    expect(usage()).toBe(0);
    expect((await create(request())).status).toBe(201);
  });

  it('retains readable historical content when the configured budget is already exceeded', async () => {
    db.insert(pastes).values({ id: 'historical', content: '历史正文', createdAt: new Date(0), expiresAt: new Date(1) }).run();
    vi.stubEnv('TEXT_STORAGE_MAX_BYTES', '1');
    expect((await create(request())).status).toBe(507);
    expect(db.select().from(pastes).get()?.content).toBe('历史正文');
    expect(usage()).toBe(12);
  });

  it('allows only one overlapping create when the volume has room for one SQLite write', async () => {
    const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const disk = await original.statfs(directory);
    let reads = 0;
    let unblock = () => {};
    const snapshots = new Promise<void>((resolve) => { unblock = resolve; });
    vi.mocked(statfs).mockImplementation(async () => {
      if (++reads === 2) unblock();
      await snapshots;
      return { ...disk, bsize: 1, bavail: DISK_RESERVE_BYTES + SQLITE_WRITE_OVERHEAD_BYTES + 70 };
    });
    const responses = await Promise.all([create(request()), create(request())]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 507]);
    expect(db.select().from(pastes).all()).toHaveLength(1);
    expect(usage()).toBe(35);
    vi.mocked(statfs).mockReset();
    expect((await create(request())).status).toBe(201);
  });

  it.each(['text', 'file'])('admits the %s request first when text and file uploads overlap on one volume', async (first) => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const disk = await fs.statfs(directory);
    vi.mocked(stat).mockImplementation(async (path) => ({ ...await fs.stat(path), dev: 1 }));
    let reads = 0;
    let started = () => {};
    const firstSnapshot = new Promise<void>((resolve) => { started = resolve; });
    let unblock = () => {};
    const snapshots = new Promise<void>((resolve) => { unblock = resolve; });
    vi.mocked(statfs).mockImplementation(async () => {
      if (++reads === 1) started();
      if (reads === 2) unblock();
      await snapshots;
      return { ...disk, bsize: 1, bavail: DISK_RESERVE_BYTES + MAX_FILE_BYTES + 28 + SQLITE_WRITE_OVERHEAD_BYTES };
    });
    const firstResponse = first === 'text' ? create(request()) : upload(fileRequest());
    await firstSnapshot;
    const secondResponse = first === 'text' ? upload(fileRequest()) : create(request());
    const responses = await Promise.all([firstResponse, secondResponse]);
    expect(responses.map((response) => response.status)).toEqual([201, 507]);
    expect(statfs).toHaveBeenCalledTimes(2);
    expect(db.select().from(pastes).all().length + db.select().from(fileShares).all().length).toBe(1);
    expect(await getFileStorageUsage()).toMatchObject({ reservedFiles: 0, reservedBytes: 0 });
    vi.mocked(stat).mockReset();
    vi.mocked(statfs).mockReset();
    expect((await create(request())).status).toBe(201);
    expect((await upload(fileRequest())).status).toBe(201);
  });

  it('rolls back failed writes without leaking reservations', async () => {
    db.$client.exec("CREATE TRIGGER fail_quota_write AFTER INSERT ON pastes BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await create(request())).status).toBe(500);
      expect(db.select().from(pastes).all()).toHaveLength(0);
      expect(usage()).toBe(0);
    } finally { db.$client.exec('DROP TRIGGER fail_quota_write'); }
    expect((await create(request())).status).toBe(201);
  });

  it('reports real SQLite exhaustion as 507 and keeps the counter and inserted rows rolled back', async () => {
    const previousLimit = db.$client.pragma('max_page_count', { simple: true }) as number;
    const pages = db.$client.pragma('page_count', { simple: true }) as number;
    db.$client.pragma(`max_page_count = ${pages}`);
    try {
      expect((await create(request('x'.repeat(100000)))).status).toBe(507);
      expect(db.select().from(pastes).all()).toHaveLength(0);
      expect(usage()).toBe(0);
    } finally { db.$client.pragma(`max_page_count = ${previousLimit}`); }
    expect((await create(request())).status).toBe(201);
  });
});

describe('file count and filesystem admission', () => {
  it('counts empty files, crash leftovers, and concurrent reservations and releases failures', async () => {
    vi.stubEnv('FILE_STORAGE_MAX_FILES', '3');
    await Promise.all([writeFile(join(directory, 'empty'), ''), writeFile(join(directory, `${'a'.repeat(48)}.tmp`), '')]);
    const held = await reserveFileUpload();
    try { await expect(reserveFileUpload()).rejects.toMatchObject({ code: 'INSUFFICIENT_STORAGE' }); }
    finally { held(); held(); }
    expect(await getFileStorageUsage()).toMatchObject({ usedFiles: 2, usedBytes: 0, reservedFiles: 0, reservedBytes: 0, limitFiles: 3 });
    expect((await upload(fileRequest())).status).toBe(201);
    expect((await upload(fileRequest())).status).toBe(507);
    expect((await getFileStorageUsage()).usedFiles).toBe(3);
  });

  it('bounds upload enumeration and concurrent stat work while admin usage still completes', async () => {
    vi.stubEnv('FILE_STORAGE_MAX_FILES', '3');
    await Promise.all(Array.from({ length: 10 }, (_, index) => writeFile(join(directory, `file-${index}`), '')));
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let visited = 0;
    let pendingFileStats = 0;
    let peakFileStats = 0;
    vi.mocked(opendir).mockImplementation(async (path) => {
      const dir = await fs.opendir(path);
      const iterate = dir[Symbol.asyncIterator].bind(dir);
      dir[Symbol.asyncIterator] = async function* () { for await (const entry of iterate()) { visited++; yield entry; } };
      return dir;
    });
    vi.mocked(stat).mockImplementation(async (path) => {
      const file = String(path).startsWith(`${directory}/`);
      if (file) { pendingFileStats++; peakFileStats = Math.max(peakFileStats, pendingFileStats); }
      try { return await fs.stat(path); } finally { if (file) pendingFileStats--; }
    });
    await expect(reserveFileUpload()).rejects.toMatchObject({ code: 'INSUFFICIENT_STORAGE' });
    expect(visited).toBe(3);
    expect(peakFileStats).toBe(1);
    expect(await getFileStorageUsage()).toMatchObject({ usedFiles: 10, reservedFiles: 0 });
  });

  it('caps upload directory traversal even when the configured file budget is larger', async () => {
    vi.stubEnv('FILE_STORAGE_MAX_FILES', '10000');
    await mkdir(join(directory, 'unrelated-directory'));
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let visited = 0;
    vi.mocked(opendir).mockImplementation(async (path) => {
      const dir = await fs.opendir(path);
      const iterate = dir[Symbol.asyncIterator].bind(dir);
      dir[Symbol.asyncIterator] = async function* () {
        for await (const entry of iterate()) {
          for (let index = 0; index < 10000; index++) { visited++; yield entry; }
        }
      };
      return dir;
    });
    await expect(reserveFileUpload()).rejects.toMatchObject({ code: 'INSUFFICIENT_STORAGE' });
    expect(visited).toBe(8192);
    vi.mocked(opendir).mockReset();
    expect(await getFileStorageUsage()).toMatchObject({ usedFiles: 1, reservedFiles: 0, reservedBytes: 0 });
    const release = await reserveFileUpload(); release();
  });

  it('combines same-volume reservations, separates other volumes, and releases exactly once', async () => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const [info, disk] = await Promise.all([fs.stat(directory), fs.statfs(directory)]);
    vi.mocked(stat).mockImplementation(async (path) => ({ ...info, dev: path === 'other' ? 2 : 1 }));
    vi.mocked(statfs).mockResolvedValue({ ...disk, bsize: 1, bavail: DISK_RESERVE_BYTES + 60, files: 1000, ffree: 1000 });
    const first = await reserveDiskSpace('first', 40, 1);
    let other: (() => void) | undefined;
    try {
      await expect(reserveDiskSpace('same', 40, 1)).rejects.toMatchObject({ code: 'INSUFFICIENT_STORAGE' });
      other = await reserveDiskSpace('other', 40, 1);
    } finally { first(); first(); other?.(); }
    const again = await reserveDiskSpace('first', 40, 1); again();
  });

  it.each(['file', 'database'])('releases both distinct-device reservations when the %s device is full', async (full) => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const disk = await fs.statfs(directory);
    vi.mocked(stat).mockImplementation(async (path) => ({ ...await fs.stat(path), dev: path === directory ? 1 : 2 }));
    vi.mocked(statfs).mockImplementation(async (path) => {
      const file = path === directory;
      const fullDevice = file === (full === 'file');
      return { ...disk, bsize: 1, bavail: DISK_RESERVE_BYTES + (fullDevice ? 0 : file ? MAX_FILE_BYTES + 28 : SQLITE_WRITE_OVERHEAD_BYTES) };
    });
    await expect(reserveFileUpload()).rejects.toMatchObject({ code: 'INSUFFICIENT_STORAGE' });
    expect(statfs).toHaveBeenCalledTimes(2);
    expect(await getFileStorageUsage()).toMatchObject({ reservedFiles: 0, reservedBytes: 0 });
    vi.mocked(statfs).mockImplementation(async (path) => ({ ...disk, bsize: 1,
      bavail: DISK_RESERVE_BYTES + (path === directory ? MAX_FILE_BYTES + 28 : SQLITE_WRITE_OVERHEAD_BYTES) }));
    const release = await reserveFileUpload(); release(); release();
    const again = await reserveFileUpload(); again();
  });

  it('checks reported inode exhaustion and skips unavailable inode reporting', async () => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const disk = await fs.statfs(directory);
    vi.mocked(statfs).mockResolvedValue({ ...disk, files: 100, ffree: 16 });
    expect((await upload(fileRequest())).status).toBe(507);
    expect(await getFileStorageUsage()).toMatchObject({ reservedFiles: 0, reservedBytes: 0 });
    vi.mocked(statfs).mockResolvedValue({ ...disk, files: 0, ffree: 0 });
    expect((await upload(fileRequest())).status).toBe(201);
  });

  it('reports physical ENOSPC after cleaning incomplete upload bytes', async () => {
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    expect((await upload(fileRequest())).status).toBe(507);
    expect(await getFileStorageUsage()).toMatchObject({ usedFiles: 0, usedBytes: 0, reservedFiles: 0, reservedBytes: 0 });
    expect(db.select().from(fileShares).all()).toHaveLength(0);
    expect((await upload(fileRequest())).status).toBe(201);
  });
});
