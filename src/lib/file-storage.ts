import { randomBytes } from 'node:crypto';
import { mkdir, opendir, stat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { encryptBytes, decryptBytes } from '@/lib/crypto';
import { ApiError, RATE_LIMITED } from '@/lib/api-response';
import { MAX_FILE_BYTES } from '@/lib/file-rules';
import { getDatabaseDirectory, insufficientStorage, reserveDiskSpace, SQLITE_WRITE_OVERHEAD_BYTES, storageLimit } from '@/lib/storage-quota';

const STORAGE_LIMIT = 1024 * 1024 * 1024;
const FILE_COUNT_LIMIT = 4096;
const UPLOAD_SCAN_LIMIT = 8192;
const ENCRYPTED_MAX = MAX_FILE_BYTES + 28;
const keyPattern = /^[a-f0-9]{48}\.(bin|tmp)$/;
const globalResources = globalThis as unknown as { fileResources?: { uploads: number; downloads: number; reserved: number; activeKeys: Set<string>; orphanRetries?: Map<string, Set<string>> } };
const resources = globalResources.fileResources ??= { uploads: 0, downloads: 0, reserved: 0, activeKeys: new Set() };
const orphanRetries = resources.orphanRetries ??= new Map<string, Set<string>>();

export function getFileStorageDirectory(): string {
  // Uploaded files are runtime data, not assets to copy into the build.
  return path.resolve(/* turbopackIgnore: true */ process.env.FILE_STORAGE_DIR || path.join(process.cwd(), 'data', 'files'));
}

function storagePath(key: string): string {
  if (!keyPattern.test(key)) throw new Error(`Invalid file storage key: ${key}`);
  return path.join(getFileStorageDirectory(), key);
}

async function ensureDirectory() { await mkdir(getFileStorageDirectory(), { recursive: true, mode: 0o700 }); }

async function scanStorage(limits?: { bytes: number; files: number }) {
  const directory = getFileStorageDirectory();
  let usedBytes = 0;
  let usedFiles = 0;
  let entries = 0;
  for await (const entry of await opendir(directory)) {
    entries++;
    usedFiles++;
    // Every directory entry occupies an inode, including temporary files and orphans.
    if (limits && (entries >= UPLOAD_SCAN_LIMIT || usedFiles > limits.files)) throw insufficientStorage();
    if (!entry.isFile()) continue;
    try { usedBytes += (await stat(path.join(directory, entry.name))).size; }
    catch (error) { if (isMissing(error)) { usedFiles--; continue; } throw error; }
    if (limits && usedBytes > limits.bytes) throw insufficientStorage();
  }
  return { usedBytes, usedFiles };
}

export async function getFileStorageUsage() {
  await ensureDirectory();
  return { ...await scanStorage(), reservedBytes: resources.reserved, limitBytes: STORAGE_LIMIT,
    reservedFiles: resources.uploads, limitFiles: storageLimit('FILE_STORAGE_MAX_FILES', FILE_COUNT_LIMIT) };
}

export async function reserveFileUpload(): Promise<() => void> {
  if (resources.uploads >= 2) throw new ApiError(RATE_LIMITED, '上传繁忙，请稍后重试');
  resources.uploads++;
  resources.reserved += ENCRYPTED_MAX;
  const diskReleases: Array<() => void> = [];
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    resources.uploads--;
    resources.reserved -= ENCRYPTED_MAX;
    for (const release of diskReleases) release();
  };
  const reservedAtStart = resources.reserved;
  const filesAtStart = resources.uploads;
  try {
    const fileLimit = storageLimit('FILE_STORAGE_MAX_FILES', FILE_COUNT_LIMIT);
    if (filesAtStart > fileLimit) throw insufficientStorage();
    const databaseDirectory = getDatabaseDirectory();
    await Promise.all([ensureDirectory(), mkdir(databaseDirectory, { recursive: true })]);
    const fileDirectory = getFileStorageDirectory();
    const [fileVolume, databaseVolume] = await Promise.all([stat(fileDirectory), stat(databaseDirectory)]);
    // Reserve all of an upload's writes together when both directories share a device.
    const diskReservations = fileVolume.dev === databaseVolume.dev
      ? [reserveDiskSpace(fileDirectory, ENCRYPTED_MAX + SQLITE_WRITE_OVERHEAD_BYTES, 3)]
      : [reserveDiskSpace(fileDirectory, ENCRYPTED_MAX, 1), reserveDiskSpace(databaseDirectory, SQLITE_WRITE_OVERHEAD_BYTES, 2)];
    const [scan, ...disks] = await Promise.allSettled([
      scanStorage({ bytes: STORAGE_LIMIT - reservedAtStart, files: fileLimit - filesAtStart }),
      ...diskReservations,
    ]);
    for (const disk of disks) if (disk.status === 'fulfilled') diskReleases.push(disk.value);
    if (scan.status === 'rejected') throw scan.reason;
    for (const disk of disks) if (disk.status === 'rejected') throw disk.reason;
    return release;
  } catch (error) { release(); throw error; }
}

export function reserveFileDownload(): () => void {
  if (resources.downloads >= 4) throw new ApiError(RATE_LIMITED, '下载繁忙，请稍后重试');
  resources.downloads++;
  let released = false;
  return () => { if (!released) { released = true; resources.downloads--; } };
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function removeStoredFile(key: string): Promise<void> {
  try { await unlink(storagePath(key)); }
  catch (error) { if (!isMissing(error)) throw error; }
}

export async function storeFile(bytes: Buffer): Promise<{ storageKey: string; finish: () => void }> {
  const token = randomBytes(24).toString('hex');
  const temporary = `${token}.tmp`;
  const storageKey = `${token}.bin`;
  resources.activeKeys.add(temporary);
  resources.activeKeys.add(storageKey);
  const finish = () => { resources.activeKeys.delete(temporary); resources.activeKeys.delete(storageKey); };
  try {
    await ensureDirectory();
    const encrypted = encryptBytes(bytes);
    const handle = await open(storagePath(temporary), 'wx', 0o600);
    try { await handle.writeFile(encrypted); await handle.sync(); }
    finally { await handle.close(); }
    await rename(storagePath(temporary), storagePath(storageKey));
    return { storageKey, finish };
  } catch (error) {
    for (const key of [temporary, storageKey]) {
      try { await removeStoredFile(key); }
      catch (cleanupError) { queueOrphanCleanup(key); console.error(`Failed to remove incomplete file ${key}:`, cleanupError); }
    }
    finish();
    throw error;
  }
}

export async function readStoredFile(key: string, expectedSize: number): Promise<Buffer> {
  const handle = await open(storagePath(key), 'r');
  try {
    const info = await handle.stat();
    if (info.size !== expectedSize + 28 || info.size > ENCRYPTED_MAX) throw new Error(`Invalid encrypted file size for ${key}`);
    const encrypted = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < encrypted.length) {
      const read = await handle.read(encrypted, offset, encrypted.length - offset, offset);
      if (read.bytesRead === 0) throw new Error(`Incomplete encrypted file ${key}`);
      offset += read.bytesRead;
    }
    return decryptBytes(encrypted);
  } finally { await handle.close(); }
}

export async function removeOrphanFiles(referencedKeys: Set<string>): Promise<{ removed: number; failed: number }> {
  await ensureDirectory();
  const result = { removed: 0, failed: 0 };
  for await (const entry of await opendir(getFileStorageDirectory())) {
    if (!entry.isFile() || !keyPattern.test(entry.name) || referencedKeys.has(entry.name) || resources.activeKeys.has(entry.name)) continue;
    try { await removeStoredFile(entry.name); result.removed++; }
    catch (error) {
      result.failed++;
      queueOrphanCleanup(entry.name);
      console.error(`Orphan file cleanup failed for ${storagePath(entry.name)}:`, error);
    }
  }
  return result;
}

export function queueOrphanCleanup(key: string): void {
  const directory = getFileStorageDirectory();
  const pending = orphanRetries.get(directory) ?? new Set<string>();
  pending.add(key);
  orphanRetries.set(directory, pending);
}

export async function retryOrphanFiles(isReferenced: (key: string) => boolean): Promise<{ removed: number; failed: number }> {
  const directory = getFileStorageDirectory();
  const pending = orphanRetries.get(directory);
  const result = { removed: 0, failed: 0 };
  if (!pending) return result;
  for (const key of pending) {
    if (isReferenced(key)) { pending.delete(key); continue; }
    if (resources.activeKeys.has(key)) continue;
    try { await removeStoredFile(key); pending.delete(key); result.removed++; }
    catch (error) { result.failed++; console.error(`Orphan file cleanup retry failed for ${storagePath(key)}:`, error); }
  }
  if (pending.size === 0) orphanRetries.delete(directory);
  return result;
}
