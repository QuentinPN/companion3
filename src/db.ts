import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openCompanionDb(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      project_id TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      citations_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      source_kind TEXT NOT NULL DEFAULT 'manual',
      source_thread_id TEXT,
      source_excerpt TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memories_scope_project_status
      ON memories (scope, project_id, status);

    CREATE TABLE IF NOT EXISTS memory_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      citations_json TEXT NOT NULL,
      status TEXT NOT NULL,
      changed_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memory_revisions_memory_id
      ON memory_revisions (memory_id, revision DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      memory_id UNINDEXED,
      title,
      body,
      scope,
      project_id
    );

    CREATE TABLE IF NOT EXISTS dream_reviews (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      project_id TEXT,
      status TEXT NOT NULL,
      summary TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS dream_proposals (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target_memory_id TEXT,
      target_file TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      rationale TEXT NOT NULL,
      source_thread_id TEXT,
      source_excerpt TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      applied_memory_id TEXT,
      branch_thread_id TEXT,
      created_at TEXT NOT NULL,
      decided_at TEXT,
      FOREIGN KEY (review_id) REFERENCES dream_reviews(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_dream_proposals_review_id
      ON dream_proposals (review_id);

    CREATE TABLE IF NOT EXISTS routing_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_thread_id TEXT,
      child_thread_id TEXT,
      project_id TEXT,
      pool TEXT NOT NULL,
      provider_instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      reason TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      escalated_from TEXT,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS captured_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT,
      captured_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daemon_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_daemon_runs_thread_id
      ON daemon_runs (thread_id);

    CREATE TABLE IF NOT EXISTS companion_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
