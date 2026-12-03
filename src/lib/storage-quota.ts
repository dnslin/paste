import { stat, statfs } from 'node:fs/promises';
import path from 'node:path';
import { ApiError } from '@/lib/api-response';

export const DISK_RESERVE_BYTES = 100 * 1024 * 1024;
export const SQLITE_WRITE_OVERHEAD_BYTES = 64 * 1024;
const DISK_RESERVE_INODES = 16;
type Reservation = { bytes: number; inodes: number };
const globals = globalThis as unknown as { storageReservations?: Map<number, Reservation> };
const reservations = globals.storageReservations ??= new Map<number, Reservation>();

export function getDatabaseDirectory(): string {
  return path.join(/* turbopackIgnore: true */ process.cwd(), 'data');
}

export function storageLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`${name} must be a positive integer`);
  return limit;
}

export function insufficientStorage(): ApiError {
  return new ApiError('INSUFFICIENT_STORAGE', '存储空间不足，请稍后重试');
}

export function isStorageFull(error: unknown): boolean {
  return error instanceof Error &&
    (('code' in error && (error.code === 'ENOSPC' || error.code === 'EDQUOT' || error.code === 'SQLITE_FULL')) ||
      isStorageFull(error.cause));
}

export async function reserveDiskSpace(directory: string, bytes: number, inodes: number): Promise<() => void> {
  const { dev } = await stat(directory);
  const volume = reservations.get(dev) ?? { bytes: 0, inodes: 0 };
  reservations.set(dev, volume);
  volume.bytes += bytes;
  volume.inodes += inodes;
  // Keep reservations that may finish while this filesystem snapshot is pending.
  const atStart = { ...volume };
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    volume.bytes -= bytes;
    volume.inodes -= inodes;
    if (volume.bytes === 0 && volume.inodes === 0) reservations.delete(dev);
  };
  try {
    const disk = await statfs(directory);
    if (disk.bavail * disk.bsize < DISK_RESERVE_BYTES + atStart.bytes ||
      (disk.files > 0 && disk.ffree >= 0 && disk.ffree < DISK_RESERVE_INODES + atStart.inodes)) {
      throw insufficientStorage();
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
