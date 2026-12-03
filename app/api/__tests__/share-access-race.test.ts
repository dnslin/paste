// @vitest-environment node
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { db } from './database';
import { pastes, fileShares, passwordAttempts } from '@/lib/db/schema';
import { deletePaste, readPaste } from '@/lib/paste';
import { claimFileDownload, deleteFileShare } from '@/lib/file-share';

vi.mock('@/lib/db', async () => await import('./database'));
vi.mock('@/lib/file-storage', () => ({ removeStoredFile: vi.fn().mockResolvedValue(undefined) }));

type Kind = 'text' | 'file';
let sequence = 0;
function seed(id: string) {
  const createdAt = new Date();
  const expiresAt = new Date(Date.now() + 60000);
  db.insert(pastes).values({ id, content: 'private text', passwordHash: 'hash', expiresAt, burnCount: 1, createdAt }).run();
  db.insert(fileShares).values({ id, storageKey: `storage-${id}`, fileName: 'private.txt', size: 1,
    passwordHash: 'hash', expiresAt, downloadsRemaining: 1, createdAt }).run();
}
function claim(kind: Kind, id: string, ip: string) {
  return kind === 'text' ? readPaste(id, 'wrong', ip) : claimFileDownload(id, 'wrong', ip);
}

beforeEach(() => {
  db.delete(passwordAttempts).run();
  db.delete(pastes).run();
  db.delete(fileShares).run();
});
afterEach(() => { vi.restoreAllMocks(); });

describe.each(['text', 'file'] as const)('%s password attempt after concurrent state changes', (kind) => {
  const changes = kind === 'text' ? ['deleted', 'expired', 'exhausted'] as const :
    ['deleted', 'expired', 'exhausted', 'pending_delete', 'delete_failed'] as const;

  it.each(changes)('does not recreate an attempt after becoming %s during password comparison', async (state) => {
    const id = `race-${++sequence}`;
    const ip = `race-ip-${sequence}`;
    seed(id);
    let pause: () => void = () => {};
    let entered: () => void = () => {};
    const paused = new Promise<void>((resolve) => { pause = resolve; });
    const comparing = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(bcrypt, 'compare').mockImplementation(async () => { entered(); await paused; return false; });
    const pending = claim(kind, id, ip);
    const expectedCode = state === 'expired' && kind === 'file' ? 'FILE_EXPIRED' :
      state === 'exhausted' && kind === 'file' ? 'FILE_EXHAUSTED' : 'NOT_FOUND';
    const rejected = expect(pending).rejects.toMatchObject({ code: expectedCode });
    try {
      await comparing;
      if (state === 'deleted') {
        if (kind === 'text') expect(deletePaste(id)).toBe(true);
        else expect(await deleteFileShare(id)).toEqual({ found: true, deleted: true });
      } else if (kind === 'text') {
        db.update(pastes).set(state === 'expired' ? { expiresAt: new Date(Date.now() - 1000) } : { burnCount: 0 })
          .where(eq(pastes.id, id)).run();
      } else {
        db.update(fileShares).set(state === 'expired' ? { expiresAt: new Date(Date.now() - 1000) } :
          state === 'exhausted' ? { downloadsRemaining: 0 } : { status: state })
          .where(eq(fileShares.id, id)).run();
      }
    } finally { pause(); }
    await rejected;
    expect(db.select().from(passwordAttempts).all()).toEqual([]);
  });

  it('still accumulates wrong-password attempts for an active share', async () => {
    const id = `active-${++sequence}`;
    seed(id);
    vi.spyOn(bcrypt, 'compare').mockImplementation(async () => false);
    for (let i = 0; i < 2; i++) await expect(claim(kind, id, `active-${sequence}`))
      .rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(db.select().from(passwordAttempts).all()).toMatchObject([
      { shareId: id, shareKind: kind, attempts: 2, lockedUntil: null },
    ]);
  });
});
