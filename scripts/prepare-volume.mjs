import { constants } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @param {string} path @param {boolean} directory @param {number} uid @param {number} gid @param {boolean} [pendingSecret] */
async function repair(path, directory, uid, gid, pendingSecret = false) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw new Error('Data volume contains an invalid path');
  }
  try {
    const info = await handle.stat();
    if (directory ? !info.isDirectory() : !info.isFile()) throw new Error('Data volume contains an invalid path');
    // Only the unprivileged loader reconciles interrupted key publication.
    if (!directory && info.nlink !== 1) {
      if (pendingSecret) return false;
      throw new Error('Data volume contains an invalid path');
    }
    if (info.uid !== uid || info.gid !== gid) await handle.chown(uid, gid);
    await handle.chmod(directory ? 0o700 : 0o600);
    return true;
  } finally { await handle.close(); }
}

/** @param {string} directory @param {number} uid @param {number} gid */
export async function prepareVolume(directory, uid, gid) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await repair(directory, true, uid, gid);
  await repair(join(directory, '.secrets'), false, uid, gid, true);
  for (const name of ['paste.db', 'paste.db-wal', 'paste.db-shm']) {
    await repair(join(directory, name), false, uid, gid);
  }
  await repair(join(directory, 'files'), true, uid, gid);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareVolume('/app/data', 1001, 1001).catch(() => {
    console.error('[entrypoint] Data volume permissions could not be prepared; check known data paths');
    process.exitCode = 1;
  });
}
