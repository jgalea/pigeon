import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

export type DB = Database.Database

export function openDb(dataDir: string): DB {
  mkdirSync(dataDir, { recursive: true })
  const db = new Database(join(dataDir, 'pigeon.sqlite'))
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      name TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'STOPPED',
      config TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_state (
      session TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (session, key)
    );
    CREATE TABLE IF NOT EXISTS messages (
      session TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      msg_id TEXT NOT NULL,
      from_me INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      type TEXT,
      body TEXT,
      caption TEXT,
      media_path TEXT,
      raw TEXT,
      PRIMARY KEY (session, chat_id, msg_id)
    );
    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages (session, chat_id, timestamp);
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session TEXT NOT NULL,
      event TEXT NOT NULL,
      url TEXT NOT NULL,
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_status TEXT,
      next_retry_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webhook_urls (
      session TEXT PRIMARY KEY,
      urls TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      text TEXT NOT NULL,
      send_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      sent_at INTEGER,
      message_id TEXT,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_scheduled_due ON scheduled_messages (status, send_at);
  `)
  const cols = new Set((db.prepare('PRAGMA table_info(messages)').all() as { name: string }[]).map((c) => c.name))
  if (!cols.has('edited_at_ms')) db.exec('ALTER TABLE messages ADD COLUMN edited_at_ms INTEGER')
  if (!cols.has('previous_text')) db.exec('ALTER TABLE messages ADD COLUMN previous_text TEXT')
  return db
}
