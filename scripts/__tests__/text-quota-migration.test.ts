// @vitest-environment node
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { migrateDatabase } from '../migrate.mjs';

it('backfills all historical UTF-8 bytes once and keeps old SQL writers and rollbacks accurate', () => {
  const root = mkdtempSync(join(tmpdir(), 'paste-text-quota-'));
  const databasePath = join(root, 'paste.db');
  const folder = join(root, 'drizzle');
  cpSync('drizzle', folder, { recursive: true });
  const journalPath = join(folder, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  writeFileSync(journalPath, JSON.stringify({ ...journal, entries: journal.entries.filter((entry: { idx: number }) => entry.idx < 4) }));
  try {
    migrateDatabase(databasePath, folder);
    const previous = new Database(databasePath);
    previous.prepare('INSERT INTO pastes (id, content, expires_at, burn_count, encrypted, created_at) VALUES (?, ?, ?, ?, ?, 1)')
      .run('plaintext', '汉字', null, null, 0);
    previous.prepare('INSERT INTO pastes (id, content, expires_at, burn_count, encrypted, created_at) VALUES (?, ?, ?, ?, ?, 1)')
      .run('expired', 'é', 1, null, 0);
    previous.prepare('INSERT INTO pastes (id, content, expires_at, burn_count, encrypted, created_at) VALUES (?, ?, ?, ?, ?, 1)')
      .run('exhausted', 'abc:def', null, 0, 1);
    previous.close();
    writeFileSync(journalPath, JSON.stringify(journal));
    migrateDatabase(databasePath, folder);
    migrateDatabase(databasePath, folder);
    const current = new Database(databasePath);
    try {
      const usage = () => current.prepare('SELECT used_bytes AS bytes FROM text_storage_usage WHERE id = 1').get();
      const actual = () => current.prepare('SELECT sum(length(CAST(content AS BLOB))) AS bytes FROM pastes').get();
      expect(usage()).toEqual({ bytes: 15 });
      expect(usage()).toEqual(actual());
      current.prepare("INSERT INTO pastes (id, content, created_at) VALUES ('old-writer', '🙂', 1)").run();
      expect(usage()).toEqual({ bytes: 19 });
      current.prepare("UPDATE pastes SET content = '汉' WHERE id = 'old-writer'").run();
      expect(usage()).toEqual({ bytes: 18 });
      current.exec("BEGIN IMMEDIATE; DELETE FROM pastes WHERE id = 'plaintext'; ROLLBACK;");
      expect(usage()).toEqual({ bytes: 18 });
      current.prepare("DELETE FROM pastes WHERE id = 'old-writer'").run();
      expect(usage()).toEqual({ bytes: 15 });
      expect(usage()).toEqual(actual());
      expect(current.prepare('SELECT count(*) AS count FROM pastes').get()).toEqual({ count: 3 });
    } finally { current.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
