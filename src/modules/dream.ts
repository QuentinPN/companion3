import * as crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { extractJsonObject, runPromptCommand } from "../commandRunner.ts";
import type { DreamConfig } from "../config.ts";
import type { T3ThreadProjection, T3ThreadShell } from "../types.ts";
import type { MemoryScope, MemoryService } from "./memory.ts";

export type DreamProposalAction = "add" | "update" | "archive" | "edit_file";
export type DreamProposalStatus = "pending" | "accepted" | "dismissed" | "undone";

export interface DreamProposal {
  id: string;
  reviewId: string;
  action: DreamProposalAction;
  targetMemoryId: string | null;
  targetFile: string | null;
  title: string;
  body: string;
  rationale: string;
  sourceThreadId: string | null;
  sourceExcerpt: string | null;
  status: DreamProposalStatus;
  appliedMemoryId: string | null;
  branchThreadId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface DreamReview {
  id: string;
  scope: "main" | "project";
  projectId: string | null;
  status: "running" | "completed" | "failed";
  summary: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
  proposals: DreamProposal[];
}

interface RawReviewRow {
  id: string;
  scope: string;
  project_id: string | null;
  status: string;
  summary: string | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

interface RawProposalRow {
  id: string;
  review_id: string;
  action: string;
  target_memory_id: string | null;
  target_file: string | null;
  title: string;
  body: string;
  rationale: string;
  source_thread_id: string | null;
  source_excerpt: string | null;
  status: string;
  applied_memory_id: string | null;
  branch_thread_id: string | null;
  created_at: string;
  decided_at: string | null;
}

interface ScopeActivity {
  runsSinceDream: number;
  lastActivityMs: number;
  lastDreamMs: number;
}

interface RawDreamResponse {
  summary?: unknown;
  proposals?: unknown;
}

function rowToProposal(row: RawProposalRow): DreamProposal {
  return {
    id: row.id,
    reviewId: row.review_id,
    action: row.action as DreamProposalAction,
    targetMemoryId: row.target_memory_id,
    targetFile: row.target_file,
    title: row.title,
    body: row.body,
    rationale: row.rationale,
    sourceThreadId: row.source_thread_id,
    sourceExcerpt: row.source_excerpt,
    status: row.status as DreamProposalStatus,
    appliedMemoryId: row.applied_memory_id,
    branchThreadId: row.branch_thread_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

export class DreamService {
  private readonly db: DatabaseSync;
  private readonly memory: MemoryService;
  private readonly getConfig: () => DreamConfig;
  private readonly listThreads: () => T3ThreadShell[];
  private readonly getProjection: (threadId: string) => Promise<T3ThreadProjection>;
  private readonly launchEditBranch: (input: {
    projectId: string | null;
    targetFile: string;
    title: string;
    body: string;
    rationale: string;
  }) => Promise<string | null>;
  private readonly runner: (command: string, prompt: string) => Promise<string>;
  private readonly nowMs: () => number;
  private readonly activity = new Map<string, ScopeActivity>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    db: DatabaseSync;
    memory: MemoryService;
    getConfig: () => DreamConfig;
    listThreads: () => T3ThreadShell[];
    getProjection: (threadId: string) => Promise<T3ThreadProjection>;
    launchEditBranch: (input: {
      projectId: string | null;
      targetFile: string;
      title: string;
      body: string;
      rationale: string;
    }) => Promise<string | null>;
    runner?: (command: string, prompt: string) => Promise<string>;
    nowMs?: () => number;
  }) {
    this.db = options.db;
    this.memory = options.memory;
    this.getConfig = options.getConfig;
    this.listThreads = options.listThreads;
    this.getProjection = options.getProjection;
    this.launchEditBranch = options.launchEditBranch;
    this.runner = options.runner ?? ((cmd, prompt) => runPromptCommand(cmd, prompt, 120_000));
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private scopeKey(scope: "main" | "project", projectId: string | null): string {
    return scope === "main" ? "main" : `project:${projectId ?? ""}`;
  }

  recordCompletedRun(projectId: string | null): void {
    const scope = projectId ? "project" : "main";
    const key = this.scopeKey(scope, projectId);
    const current = this.activity.get(key) ?? {
      runsSinceDream: 0,
      lastActivityMs: 0,
      lastDreamMs: 0,
    };
    current.runsSinceDream += 1;
    current.lastActivityMs = this.nowMs();
    this.activity.set(key, current);
  }

  isScopeEligible(scope: "main" | "project", projectId: string | null): boolean {
    const config = this.getConfig();
    if (!config.enabled || !config.autoSchedule || !config.reviewerCommand.trim()) return false;
    const state = this.activity.get(this.scopeKey(scope, projectId));
    if (!state) return false;
    const now = this.nowMs();
    const quietEnough = now - state.lastActivityMs >= config.quietMinutes * 60_000;
    const cooledDown =
      state.lastDreamMs === 0 || now - state.lastDreamMs >= config.cooldownHours * 3_600_000;
    return state.runsSinceDream >= config.minRuns && quietEnough && cooledDown;
  }

  startScheduler(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tickScheduler();
    }, 5 * 60_000);
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tickScheduler(): Promise<void> {
    for (const key of this.activity.keys()) {
      const scope: "main" | "project" = key === "main" ? "main" : "project";
      const projectId = scope === "project" ? key.slice("project:".length) : null;
      if (this.isScopeEligible(scope, projectId)) {
        try {
          await this.startReview({ scope, projectId });
        } catch {
          // Recorded on dream_reviews row.
        }
      }
    }
  }

  listReviews(limit: number = 20): DreamReview[] {
    const rows = this.db
      .prepare("SELECT * FROM dream_reviews ORDER BY created_at DESC LIMIT ?")
      .all(Math.min(Math.max(limit, 1), 100)) as unknown as RawReviewRow[];
    return rows.map((row) => {
      const proposals = this.db
        .prepare("SELECT * FROM dream_proposals WHERE review_id = ? ORDER BY created_at ASC")
        .all(row.id) as unknown as RawProposalRow[];
      return {
        id: row.id,
        scope: row.scope as "main" | "project",
        projectId: row.project_id,
        status: row.status as "running" | "completed" | "failed",
        summary: row.summary,
        error: row.error,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        proposals: proposals.map(rowToProposal),
      };
    });
  }

  async startReview(input: { scope: "main" | "project"; projectId?: string | null }): Promise<DreamReview> {
    const config = this.getConfig();
    if (!config.reviewerCommand.trim()) {
      throw new Error("dream.reviewerCommand is not configured");
    }
    const projectId = input.scope === "project" ? (input.projectId ?? null) : null;
    const reviewId = `dream_${crypto.randomUUID()}`;
    const createdAt = new Date(this.nowMs()).toISOString();
    this.db
      .prepare(
        "INSERT INTO dream_reviews (id, scope, project_id, status, created_at) VALUES (?, ?, ?, 'running', ?)",
      )
      .run(reviewId, input.scope, projectId, createdAt);

    try {
      const matchingThreads = this.listThreads()
        .filter((thread) =>
          input.scope === "project" ? thread.projectId === projectId : true,
        )
        .slice(0, 10);

      const excerpts: string[] = [];
      for (const thread of matchingThreads) {
        if (excerpts.length >= 60) break;
        const projection = await this.getProjection(thread.id);
        for (const message of (projection.messages ?? []).slice(-10)) {
          if (excerpts.length >= 60) break;
          const text = (message.text ?? "").trim();
          if (text.length === 0) continue;
          excerpts.push(`[thread=${thread.id} role=${message.role}] ${text.slice(0, 500)}`);
        }
      }

      const existingMemories = this.memory.list({
        scope: input.scope,
        projectId: input.scope === "project" ? projectId : undefined,
        limit: 60,
      });

      const prompt = [
        "Review the saved memories and recent message excerpts.",
        "Return ONLY valid JSON: {\"summary\":\"...\",\"proposals\":[{\"action\":\"add\"|\"update\"|\"archive\"|\"edit_file\",\"targetMemoryId\":\"optional\",\"targetFile\":\"optional\",\"title\":\"...\",\"body\":\"...\",\"rationale\":\"...\",\"sourceThreadId\":\"optional\",\"sourceExcerpt\":\"optional\"}]}.",
        "Propose only durable, well-supported improvements.",
        "",
        "EXISTING MEMORIES:",
        ...existingMemories.map(
          (m) => `- [${m.id}] (${m.status}) ${m.title}: ${m.body.slice(0, 300)}`,
        ),
        "",
        "RECENT EXCERPTS:",
        ...excerpts,
      ].join("\n");

      const raw = await this.runner(config.reviewerCommand, prompt);
      const parsed = extractJsonObject<RawDreamResponse>(raw);
      const summary = typeof parsed?.summary === "string" ? parsed.summary : "Review completed.";
      const rawProposals = Array.isArray(parsed?.proposals) ? parsed.proposals : [];
      const memoryIds = new Set(existingMemories.map((m) => m.id));

      for (const item of rawProposals.slice(0, 20)) {
        if (typeof item !== "object" || item === null) continue;
        const rec = item as Record<string, unknown>;
        const action = rec.action;
        if (action !== "add" && action !== "update" && action !== "archive" && action !== "edit_file") {
          continue;
        }
        if (typeof rec.title !== "string" || typeof rec.body !== "string") continue;
        const targetMemoryId =
          typeof rec.targetMemoryId === "string" && memoryIds.has(rec.targetMemoryId)
            ? rec.targetMemoryId
            : null;
        if ((action === "update" || action === "archive") && !targetMemoryId) continue;
        const targetFile =
          action === "edit_file" && typeof rec.targetFile === "string" ? rec.targetFile : null;
        if (action === "edit_file" && !targetFile) continue;

        this.db
          .prepare(
            `INSERT INTO dream_proposals
             (id, review_id, action, target_memory_id, target_file, title, body, rationale, source_thread_id, source_excerpt, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
          )
          .run(
            `prop_${crypto.randomUUID()}`,
            reviewId,
            action,
            targetMemoryId,
            targetFile,
            rec.title.trim(),
            rec.body.trim(),
            typeof rec.rationale === "string" ? rec.rationale.trim() : "",
            typeof rec.sourceThreadId === "string" ? rec.sourceThreadId : null,
            typeof rec.sourceExcerpt === "string" ? rec.sourceExcerpt : null,
            new Date(this.nowMs()).toISOString(),
          );
      }

      const completedAt = new Date(this.nowMs()).toISOString();
      this.db
        .prepare(
          "UPDATE dream_reviews SET status = 'completed', summary = ?, completed_at = ? WHERE id = ?",
        )
        .run(summary, completedAt, reviewId);

      const state = this.activity.get(this.scopeKey(input.scope, projectId)) ?? {
        runsSinceDream: 0,
        lastActivityMs: this.nowMs(),
        lastDreamMs: 0,
      };
      state.runsSinceDream = 0;
      state.lastDreamMs = this.nowMs();
      this.activity.set(this.scopeKey(input.scope, projectId), state);

      return this.listReviews(5).find((r) => r.id === reviewId)!;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.db
        .prepare("UPDATE dream_reviews SET status = 'failed', error = ?, completed_at = ? WHERE id = ?")
        .run(message, new Date(this.nowMs()).toISOString(), reviewId);
      throw error;
    }
  }

  async decideProposal(
    proposalId: string,
    decision: "accept" | "dismiss" | "undo",
  ): Promise<DreamProposal | null> {
    const row = this.db
      .prepare("SELECT * FROM dream_proposals WHERE id = ?")
      .get(proposalId) as unknown as RawProposalRow | undefined;
    if (!row) return null;
    const review = this.db
      .prepare("SELECT * FROM dream_reviews WHERE id = ?")
      .get(row.review_id) as unknown as RawReviewRow | undefined;
    const scope = (review?.scope ?? "main") as MemoryScope;
    const projectId = review?.project_id ?? null;
    const now = new Date(this.nowMs()).toISOString();

    if (decision === "dismiss") {
      this.db
        .prepare("UPDATE dream_proposals SET status = 'dismissed', decided_at = ? WHERE id = ?")
        .run(now, proposalId);
    } else if (decision === "undo") {
      if (row.applied_memory_id) {
        this.memory.undo(row.applied_memory_id);
      }
      this.db
        .prepare("UPDATE dream_proposals SET status = 'undone', decided_at = ? WHERE id = ?")
        .run(now, proposalId);
    } else if (decision === "accept") {
      let appliedMemoryId: string | null = null;
      let branchThreadId: string | null = null;
      if (row.action === "add") {
        const record = this.memory.save({
          scope,
          projectId,
          title: row.title,
          body: row.body,
          sourceKind: "dream",
          sourceThreadId: row.source_thread_id,
          sourceExcerpt: row.source_excerpt,
          changedBy: "dream",
        });
        appliedMemoryId = record.id;
      } else if (row.action === "update" && row.target_memory_id) {
        const record = this.memory.save({
          id: row.target_memory_id,
          scope,
          projectId,
          title: row.title,
          body: row.body,
          sourceKind: "dream",
          sourceThreadId: row.source_thread_id,
          sourceExcerpt: row.source_excerpt,
          changedBy: "dream",
        });
        appliedMemoryId = record.id;
      } else if (row.action === "archive" && row.target_memory_id) {
        const record = this.memory.archive(row.target_memory_id, "dream");
        appliedMemoryId = record?.id ?? null;
      } else if (row.action === "edit_file" && row.target_file) {
        branchThreadId = await this.launchEditBranch({
          projectId,
          targetFile: row.target_file,
          title: row.title,
          body: row.body,
          rationale: row.rationale,
        });
      }
      this.db
        .prepare(
          "UPDATE dream_proposals SET status = 'accepted', applied_memory_id = ?, branch_thread_id = ?, decided_at = ? WHERE id = ?",
        )
        .run(appliedMemoryId, branchThreadId, now, proposalId);
    }

    const updated = this.db
      .prepare("SELECT * FROM dream_proposals WHERE id = ?")
      .get(proposalId) as unknown as RawProposalRow;
    return rowToProposal(updated);
  }
}
