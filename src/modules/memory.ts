import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { extractJsonObject, runPromptCommand } from "../commandRunner.ts";
import type { MemoryConfig } from "../config.ts";
import type { T3ThreadProjection } from "../types.ts";

export type MemoryScope = "main" | "project" | "personal";
export type MemoryStatus = "active" | "code_changed" | "archived" | "forgotten";
export type MemorySourceKind = "manual" | "auto" | "dream";

export interface MemoryCitation {
  path: string;
  startLine: number;
  endLine?: number;
  snippet?: string;
}

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  projectId: string | null;
  title: string;
  body: string;
  citations: MemoryCitation[];
  status: MemoryStatus;
  sourceKind: MemorySourceKind;
  sourceThreadId: string | null;
  sourceExcerpt: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRevision {
  id: number;
  memoryId: string;
  revision: number;
  title: string;
  body: string;
  citations: MemoryCitation[];
  status: MemoryStatus;
  changedBy: string;
  createdAt: string;
}

interface RawMemoryRow {
  id: string;
  scope: string;
  project_id: string | null;
  title: string;
  body: string;
  citations_json: string;
  status: string;
  source_kind: string;
  source_thread_id: string | null;
  source_excerpt: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

interface RawRevisionRow {
  id: number;
  memory_id: string;
  revision: number;
  title: string;
  body: string;
  citations_json: string;
  status: string;
  changed_by: string;
  created_at: string;
}

function parseCitations(json: string): MemoryCitation[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .map((item) => {
        const citation: MemoryCitation = {
          path: typeof item.path === "string" ? item.path : "",
          startLine: typeof item.startLine === "number" ? item.startLine : 1,
        };
        if (typeof item.endLine === "number") citation.endLine = item.endLine;
        if (typeof item.snippet === "string") citation.snippet = item.snippet;
        return citation;
      })
      .filter((citation) => citation.path.length > 0 && citation.startLine >= 1);
  } catch {
    return [];
  }
}

function rowToRecord(row: RawMemoryRow): MemoryRecord {
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    projectId: row.project_id,
    title: row.title,
    body: row.body,
    citations: parseCitations(row.citations_json),
    status: row.status as MemoryStatus,
    sourceKind: row.source_kind as MemorySourceKind,
    sourceThreadId: row.source_thread_id,
    sourceExcerpt: row.source_excerpt,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function sanitizeFtsQuery(query: string): string {
  const tokens = query
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .map((token) => `"${token.replaceAll('"', '""')}"*`);
  return tokens.join(" ");
}

function isCitationStale(workspaceRoot: string, citation: MemoryCitation): boolean {
  const resolvedRoot = path.resolve(workspaceRoot);
  const fullPath = path.resolve(resolvedRoot, citation.path);
  if (!fullPath.startsWith(resolvedRoot + path.sep) && fullPath !== resolvedRoot) {
    return true;
  }
  if (!fs.existsSync(fullPath)) return true;
  try {
    const content = fs.readFileSync(fullPath, "utf8");
    const lines = content.split(/\r?\n/);
    if (citation.startLine > lines.length) return true;
    if (citation.snippet && citation.snippet.trim().length > 0) {
      const start = Math.max(0, citation.startLine - 6);
      const end = Math.min(lines.length, (citation.endLine ?? citation.startLine) + 5);
      const windowText = lines.slice(start, end).join("\n");
      if (!windowText.includes(citation.snippet.trim())) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export class MemoryService {
  private readonly db: DatabaseSync;
  private readonly now: () => string;

  constructor(db: DatabaseSync, options?: { now?: () => string }) {
    this.db = db;
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  private syncFts(record: MemoryRecord): void {
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(record.id);
    if (record.status !== "forgotten") {
      this.db
        .prepare(
          "INSERT INTO memories_fts (memory_id, title, body, scope, project_id) VALUES (?, ?, ?, ?, ?)",
        )
        .run(record.id, record.title, record.body, record.scope, record.projectId ?? "");
    }
  }

  private insertRevision(record: MemoryRecord, changedBy: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_revisions (memory_id, revision, title, body, citations_json, status, changed_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.revision,
        record.title,
        record.body,
        JSON.stringify(record.citations),
        record.status,
        changedBy,
        record.updatedAt,
      );
  }

  get(id: string): MemoryRecord | null {
    const row = this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as unknown as
      | RawMemoryRow
      | undefined;
    return row ? rowToRecord(row) : null;
  }

  history(id: string): MemoryRevision[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_revisions WHERE memory_id = ? ORDER BY revision DESC")
      .all(id) as unknown as RawRevisionRow[];
    return rows.map((row) => ({
      id: row.id,
      memoryId: row.memory_id,
      revision: row.revision,
      title: row.title,
      body: row.body,
      citations: parseCitations(row.citations_json),
      status: row.status as MemoryStatus,
      changedBy: row.changed_by,
      createdAt: row.created_at,
    }));
  }

  list(filter: {
    scope?: MemoryScope | undefined;
    projectId?: string | null | undefined;
    status?: MemoryStatus | undefined;
    query?: string | undefined;
    limit?: number | undefined;
  } = {}): MemoryRecord[] {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const clauses: string[] = ["m.status != 'forgotten'"];
    const params: Array<string | number> = [];

    if (filter.scope) {
      clauses.push("m.scope = ?");
      params.push(filter.scope);
    }
    if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        clauses.push("m.project_id IS NULL");
      } else {
        clauses.push("m.project_id = ?");
        params.push(filter.projectId);
      }
    }
    if (filter.status) {
      clauses.push("m.status = ?");
      params.push(filter.status);
    }

    const ftsQuery = filter.query ? sanitizeFtsQuery(filter.query) : "";
    if (ftsQuery.length > 0) {
      const sql = `
        SELECT m.* FROM memories m
        INNER JOIN memories_fts f ON f.memory_id = m.id
        WHERE f.memories_fts MATCH ? AND ${clauses.join(" AND ")}
        ORDER BY bm25(memories_fts), m.updated_at DESC
        LIMIT ?
      `;
      const rows = this.db.prepare(sql).all(ftsQuery, ...params, limit) as unknown as RawMemoryRow[];
      return rows.map(rowToRecord);
    }

    const sql = `
      SELECT m.* FROM memories m
      WHERE ${clauses.join(" AND ")}
      ORDER BY m.updated_at DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params, limit) as unknown as RawMemoryRow[];
    return rows.map(rowToRecord);
  }

  save(input: {
    id?: string | undefined;
    scope: MemoryScope;
    projectId?: string | null | undefined;
    title: string;
    body: string;
    citations?: MemoryCitation[] | undefined;
    status?: MemoryStatus | undefined;
    sourceKind?: MemorySourceKind | undefined;
    sourceThreadId?: string | null | undefined;
    sourceExcerpt?: string | null | undefined;
    changedBy?: string | undefined;
  }): MemoryRecord {
    const timestamp = this.now();
    const existing = input.id ? this.get(input.id) : null;
    const citations = input.citations ?? existing?.citations ?? [];
    const status = input.status ?? "active";
    const projectId = input.scope === "project" ? (input.projectId ?? existing?.projectId ?? null) : null;

    if (existing) {
      const updated: MemoryRecord = {
        ...existing,
        scope: input.scope,
        projectId,
        title: input.title.trim(),
        body: input.body.trim(),
        citations,
        status,
        sourceKind: input.sourceKind ?? existing.sourceKind,
        sourceThreadId: input.sourceThreadId ?? existing.sourceThreadId,
        sourceExcerpt: input.sourceExcerpt ?? existing.sourceExcerpt,
        revision: existing.revision + 1,
        updatedAt: timestamp,
      };
      this.db
        .prepare(
          `UPDATE memories
           SET scope = ?, project_id = ?, title = ?, body = ?, citations_json = ?, status = ?,
               source_kind = ?, source_thread_id = ?, source_excerpt = ?, revision = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          updated.scope,
          updated.projectId,
          updated.title,
          updated.body,
          JSON.stringify(updated.citations),
          updated.status,
          updated.sourceKind,
          updated.sourceThreadId,
          updated.sourceExcerpt,
          updated.revision,
          updated.updatedAt,
          updated.id,
        );
      this.syncFts(updated);
      this.insertRevision(updated, input.changedBy ?? updated.sourceKind);
      return updated;
    }

    const record: MemoryRecord = {
      id: input.id ?? `mem_${crypto.randomUUID()}`,
      scope: input.scope,
      projectId,
      title: input.title.trim(),
      body: input.body.trim(),
      citations,
      status,
      sourceKind: input.sourceKind ?? "manual",
      sourceThreadId: input.sourceThreadId ?? null,
      sourceExcerpt: input.sourceExcerpt ?? null,
      revision: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.db
      .prepare(
        `INSERT INTO memories
         (id, scope, project_id, title, body, citations_json, status, source_kind, source_thread_id, source_excerpt, revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.scope,
        record.projectId,
        record.title,
        record.body,
        JSON.stringify(record.citations),
        record.status,
        record.sourceKind,
        record.sourceThreadId,
        record.sourceExcerpt,
        record.revision,
        record.createdAt,
        record.updatedAt,
      );
    this.syncFts(record);
    this.insertRevision(record, input.changedBy ?? record.sourceKind);
    return record;
  }

  archive(id: string, changedBy: string = "user"): MemoryRecord | null {
    const existing = this.get(id);
    if (!existing) return null;
    return this.save({
      id: existing.id,
      scope: existing.scope,
      projectId: existing.projectId,
      title: existing.title,
      body: existing.body,
      citations: existing.citations,
      status: "archived",
      changedBy,
    });
  }

  forget(id: string): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    this.db.prepare("DELETE FROM memory_revisions WHERE memory_id = ?").run(id);
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    return true;
  }

  undo(id: string): { action: "deleted" | "restored" | "missing"; record: MemoryRecord | null } {
    const existing = this.get(id);
    if (!existing) return { action: "missing", record: null };
    const revisions = this.history(id);
    if (existing.revision <= 1 || revisions.length < 2) {
      this.forget(id);
      return { action: "deleted", record: null };
    }
    const previous = revisions[1]!;
    const timestamp = this.now();
    const restored: MemoryRecord = {
      ...existing,
      title: previous.title,
      body: previous.body,
      citations: previous.citations,
      status: previous.status,
      revision: previous.revision,
      updatedAt: timestamp,
    };
    this.db
      .prepare(
        `UPDATE memories
         SET title = ?, body = ?, citations_json = ?, status = ?, revision = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        restored.title,
        restored.body,
        JSON.stringify(restored.citations),
        restored.status,
        restored.revision,
        restored.updatedAt,
        restored.id,
      );
    this.db.prepare("DELETE FROM memory_revisions WHERE id = ?").run(revisions[0]!.id);
    this.syncFts(restored);
    return { action: "restored", record: restored };
  }

  verifyCitations(projectId: string, workspaceRoot: string): number {
    const records = this.list({ scope: "project", projectId, status: "active", limit: 500 });
    let flagged = 0;
    for (const record of records) {
      if (record.citations.length === 0) continue;
      const stale = record.citations.some((citation) => isCitationStale(workspaceRoot, citation));
      if (stale) {
        this.save({
          id: record.id,
          scope: record.scope,
          projectId: record.projectId,
          title: record.title,
          body: record.body,
          citations: record.citations,
          status: "code_changed",
          changedBy: "citation-check",
        });
        flagged += 1;
      }
    }
    return flagged;
  }

  buildBrief(input: {
    projectId?: string | null | undefined;
    workspaceRoot?: string | null | undefined;
    query?: string | undefined;
    maxBytes?: number | undefined;
  }): string {
    const maxBytes = Math.max(256, input.maxBytes ?? 6000);
    if (input.projectId && input.workspaceRoot) {
      this.verifyCitations(input.projectId, input.workspaceRoot);
    }

    const sections: Array<{ heading: string; items: MemoryRecord[] }> = [];
    if (input.projectId) {
      const items = this.list({
        scope: "project",
        projectId: input.projectId,
        status: "active",
        query: input.query,
        limit: 40,
      });
      if (items.length > 0) sections.push({ heading: "## Project Decisions", items });
    }
    const cross = [
      ...this.list({ scope: "main", status: "active", query: input.query, limit: 20 }),
      ...this.list({ scope: "personal", status: "active", query: input.query, limit: 20 }),
    ];
    if (cross.length > 0) sections.push({ heading: "## Cross-Project & Personal Memory", items: cross });
    if (sections.length === 0) return "";

    const lines: string[] = [];
    let bytes = 0;
    const appendLine = (line: string): boolean => {
      const nextBytes = Buffer.byteLength(`${line}\n`, "utf8");
      if (bytes + nextBytes > maxBytes) return false;
      lines.push(line);
      bytes += nextBytes;
      return true;
    };

    for (const section of sections) {
      if (!appendLine(section.heading)) break;
      for (const item of section.items) {
        const cite =
          item.citations.length > 0
            ? ` (${item.citations.map((c) => `${c.path}:${c.startLine}`).join(", ")})`
            : "";
        const entry = `- **${item.title}**${cite}: ${item.body.replace(/\s+/g, " ").trim()}`;
        if (!appendLine(entry)) break;
      }
      if (!appendLine("")) break;
    }
    return lines.join("\n").trim();
  }

  markRunCaptured(runId: string, threadId: string, projectId: string | null): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO captured_runs (run_id, thread_id, project_id, captured_at) VALUES (?, ?, ?, ?)",
      )
      .run(runId, threadId, projectId, this.now());
  }

  isRunCaptured(runId: string): boolean {
    const row = this.db.prepare("SELECT 1 FROM captured_runs WHERE run_id = ?").get(runId);
    return row !== undefined;
  }

  recordDaemonThread(threadId: string, runId?: string): void {
    this.db
      .prepare("INSERT INTO daemon_runs (thread_id, run_id, created_at) VALUES (?, ?, ?)")
      .run(threadId, runId ?? null, this.now());
  }

  isDaemonRun(threadId: string, runId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM daemon_runs WHERE thread_id = ? AND (run_id = ? OR run_id IS NULL)")
      .get(threadId, runId);
    return row !== undefined;
  }
}

interface CapturedNoteCandidate {
  title?: unknown;
  body?: unknown;
  quote?: unknown;
}

export class MemoryCaptureWorker {
  private readonly db: DatabaseSync;
  private readonly memory: MemoryService;
  private readonly getConfig: () => MemoryConfig;
  private readonly getProjection: (threadId: string) => Promise<T3ThreadProjection>;
  private readonly runner: (command: string, prompt: string) => Promise<string>;

  constructor(options: {
    db: DatabaseSync;
    memory: MemoryService;
    getConfig: () => MemoryConfig;
    getProjection: (threadId: string) => Promise<T3ThreadProjection>;
    runner?: (command: string, prompt: string) => Promise<string>;
  }) {
    this.db = options.db;
    this.memory = options.memory;
    this.getConfig = options.getConfig;
    this.getProjection = options.getProjection;
    this.runner = options.runner ?? ((cmd, prompt) => runPromptCommand(cmd, prompt, 60_000));
  }

  async captureRun(input: {
    runId: string;
    threadId: string;
    projectId: string | null;
  }): Promise<MemoryRecord[]> {
    const config = this.getConfig();
    if (!config.enabled || !config.autoCapture || !config.captureCommand.trim()) return [];
    if (this.memory.isRunCaptured(input.runId)) return [];
    if (this.memory.isDaemonRun(input.threadId, input.runId)) return [];

    const projection = await this.getProjection(input.threadId);
    // T3 Code marks a delegated prompt as written by the user when it arrives over WebSocket.
    if (projection.thread?.lineage?.relationshipToParent === "subagent") return [];
    const messages = projection.messages ?? [];
    const userMessages = messages
      .filter((msg) => msg.role === "user" && !msg.workflowScript && msg.createdBy !== "agent")
      .map((msg) => (msg.text ?? "").trim())
      .filter((text) => text.length > 0);
    if (userMessages.length === 0) {
      this.memory.markRunCaptured(input.runId, input.threadId, input.projectId);
      return [];
    }

    const assistantTail = messages
      .filter((msg) => msg.role === "assistant")
      .slice(-3)
      .map((msg) => (msg.text ?? "").trim())
      .filter((text) => text.length > 0);

    const prompt = [
      "Extract up to 3 durable project decisions or rules explicitly stated by the user.",
      "Reply with ONLY a JSON array of objects: [{\"title\":\"...\",\"body\":\"...\",\"quote\":\"verbatim substring from user message\"}].",
      "If nothing durable was stated, reply with [].",
      "",
      "USER MESSAGES:",
      ...userMessages.slice(-8).map((text, idx) => `[U${idx + 1}] ${text.slice(0, 1000)}`),
      "",
      "ASSISTANT REPLIES:",
      ...assistantTail.map((text, idx) => `[A${idx + 1}] ${text.slice(0, 800)}`),
    ].join("\n");

    const raw = await this.runner(config.captureCommand, prompt);
    const parsed = extractJsonObject<CapturedNoteCandidate[]>(raw);
    this.memory.markRunCaptured(input.runId, input.threadId, input.projectId);
    if (!Array.isArray(parsed)) return [];

    const haystack = userMessages.join("\n").toLowerCase();
    const saved: MemoryRecord[] = [];
    for (const candidate of parsed.slice(0, 3)) {
      if (
        typeof candidate.title !== "string" ||
        typeof candidate.body !== "string" ||
        typeof candidate.quote !== "string"
      ) {
        continue;
      }
      const quote = candidate.quote.trim();
      if (quote.length < 4 || !haystack.includes(quote.toLowerCase())) continue;
      saved.push(
        this.memory.save({
          scope: input.projectId ? "project" : "main",
          projectId: input.projectId,
          title: candidate.title,
          body: candidate.body,
          sourceKind: "auto",
          sourceThreadId: input.threadId,
          sourceExcerpt: quote,
          changedBy: "auto-capture",
        }),
      );
    }
    return saved;
  }

  getStats(): { capturedRunCount: number } {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM captured_runs").get() as unknown as {
      count: number;
    };
    return { capturedRunCount: row.count };
  }
}
