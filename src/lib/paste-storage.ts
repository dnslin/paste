import { mkdir } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { pastes, textStorageUsage, type NewPaste } from '@/lib/db/schema';
import { getDatabaseDirectory, insufficientStorage, isStorageFull, reserveDiskSpace, SQLITE_WRITE_OVERHEAD_BYTES, storageLimit } from '@/lib/storage-quota';

const TEXT_STORAGE_LIMIT = 256 * 1024 * 1024;

export async function createPaste(paste: NewPaste): Promise<void> {
  const bytes = Buffer.byteLength(paste.content, 'utf8');
  const limit = storageLimit('TEXT_STORAGE_MAX_BYTES', TEXT_STORAGE_LIMIT);
  const directory = getDatabaseDirectory();
  let release: (() => void) | undefined;
  try {
    await mkdir(directory, { recursive: true });
    // SQLite writes both database pages and WAL frames, plus record/index metadata.
    release = await reserveDiskSpace(directory, bytes * 2 + SQLITE_WRITE_OVERHEAD_BYTES, 2);
    db.transaction((tx) => {
      const usage = tx.select().from(textStorageUsage).where(eq(textStorageUsage.id, 1)).get();
      if (!usage) throw new Error('Text storage usage is not initialized');
      if (usage.usedBytes + bytes > limit) throw insufficientStorage();
      tx.insert(pastes).values(paste).run();
    }, { behavior: 'immediate' });
  } catch (error) {
    if (isStorageFull(error)) throw insufficientStorage();
    throw error;
  } finally { release?.(); }
}
