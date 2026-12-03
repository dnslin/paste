import { sqliteTable, text, integer, check } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import type { InferSelectModel, InferInsertModel } from 'drizzle-orm';

export const pastes = sqliteTable('pastes', {
  id: text('id').primaryKey(),
  content: text('content').notNull(),
  language: text('language').default('plaintext'),
  passwordHash: text('password_hash'),
  managementTokenHash: text('management_token_hash'),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
  burnCount: integer('burn_count'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  iv: text('iv'),
  encrypted: integer('encrypted', { mode: 'boolean' }).default(false),
});

export type Paste = InferSelectModel<typeof pastes>;
export type NewPaste = InferInsertModel<typeof pastes>;

export const textStorageUsage = sqliteTable('text_storage_usage', {
  id: integer('id').primaryKey(),
  usedBytes: integer('used_bytes').notNull(),
}, (table) => [check('text_storage_usage_singleton', sql`${table.id} = 1`)]);

export const passwordAttempts = sqliteTable('password_attempts', {
  id: text('id').primaryKey(),
  shareId: text('share_id').notNull(),
  shareKind: text('share_kind', { enum: ['text', 'file'] }).notNull(),
  ip: text('ip').notNull(),
  attempts: integer('attempts').notNull().default(0),
  lockedUntil: integer('locked_until', { mode: 'timestamp' }),
});

export type PasswordAttempt = InferSelectModel<typeof passwordAttempts>;
export type NewPasswordAttempt = InferInsertModel<typeof passwordAttempts>;

export const fileShares = sqliteTable('file_shares', {
  id: text('id').primaryKey(),
  storageKey: text('storage_key').notNull().unique(),
  fileName: text('file_name').notNull(),
  size: integer('size').notNull(),
  passwordHash: text('password_hash'),
  managementTokenHash: text('management_token_hash'),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  downloadsRemaining: integer('downloads_remaining'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  status: text('status', { enum: ['active', 'pending_delete', 'delete_failed'] }).notNull().default('active'),
});

export type FileShare = InferSelectModel<typeof fileShares>;

export const adminSessionRevocations = sqliteTable('admin_session_revocations', {
  jti: text('jti').primaryKey(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
});
