import type { DatabaseSync } from "node:sqlite";

import type { PoolEntry, PoolId, RoutingConfig } from "../config.ts";
import { buildThreadLaunch, newCommandId } from "../threadLaunch.ts";
import type {
  T3DelegatedTaskRequest,
  T3Provider,
  T3ThreadLaunchInput,
  T3ThreadProjection,
} from "../types.ts";

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

export interface RoutePickResult {
  providerInstanceId: string;
  model: string;
  pool: PoolId;
  escalatedFrom: PoolId | null;
  tier: "subscription" | "unknown_allowance" | "pay_per_token" | "override";
  tightestRemainingPct: number | null;
  reason: string;
}

export interface RoutingLogEntry {
  id: number;
  parentThreadId: string | null;
  childThreadId: string | null;
  projectId: string | null;
  pool: string;
  providerInstanceId: string;
  model: string;
  reason: string;
  attempt: number;
  escalatedFrom: string | null;
  status: string;
  createdAt: string;
}

interface RawRoutingLogRow {
  id: number;
  parent_thread_id: string | null;
  child_thread_id: string | null;
  project_id: string | null;
  pool: string;
  provider_instance_id: string;
  model: string;
  reason: string;
  attempt: number;
  escalated_from: string | null;
  status: string;
  created_at: string;
}

export function escalatePool(pool: PoolId, attempt: number): { pool: PoolId; escalatedFrom: PoolId | null } {
  if (attempt < 3) return { pool, escalatedFrom: null };
  if (pool === "quick" || pool === "explore") return { pool: "build", escalatedFrom: pool };
  if (pool === "build") return { pool: "plan", escalatedFrom: pool };
  return { pool, escalatedFrom: null };
}

export function providerIdOf(provider: T3Provider): string {
  return provider.instanceId ?? provider.provider ?? provider.driver ?? "unknown";
}

export function remainingPctForModel(provider: T3Provider, modelSlug: string): number | null {
  const limits = provider.usageLimits;
  if (!limits) return null;
  if (limits.zeroSpendCap === true) return 0;
  if (limits.unavailable || limits.needsUsageAccess) return null;
  const applicable = limits.windows.filter(
    (window) => !window.modelIds || window.modelIds.length === 0 || window.modelIds.includes(modelSlug),
  );
  if (applicable.length === 0) return null;
  return Math.min(...applicable.map((window) => Math.max(0, 100 - window.usedPercent)));
}

function isPayPerToken(provider: T3Provider): boolean {
  const mode = (provider.billingMode ?? "").toLowerCase();
  return mode === "api_key" || mode === "pay_per_token" || mode === "metered" || mode === "bedrock";
}

function matchesEntry(provider: T3Provider, modelSlug: string, entry: PoolEntry): boolean {
  const pid = providerIdOf(provider);
  if (entry.providerInstanceId && entry.providerInstanceId !== pid) return false;
  return modelSlug.toLowerCase().includes(entry.modelPattern.toLowerCase());
}

export function pickModelFromProviders(input: {
  config: RoutingConfig;
  providers: T3Provider[];
  pool: PoolId;
  attempt?: number;
  explicitOverride?: { providerInstanceId: string; model: string };
}): RoutePickResult | null {
  const attempt = input.attempt ?? 1;
  const { pool: effectivePool, escalatedFrom } = escalatePool(input.pool, attempt);
  const excluded = new Set(input.config.excludedAccounts);
  const allowPaid = input.config.allowPayPerToken[effectivePool] === true;

  if (input.explicitOverride) {
    const provider = input.providers.find(
      (item) => providerIdOf(item) === input.explicitOverride!.providerInstanceId,
    );
    if (!provider || excluded.has(providerIdOf(provider))) return null;
    if (isPayPerToken(provider) && !allowPaid) return null;
    const remaining = remainingPctForModel(provider, input.explicitOverride.model);
    if (remaining !== null && remaining <= 0) return null;
    return {
      providerInstanceId: providerIdOf(provider),
      model: input.explicitOverride.model,
      pool: effectivePool,
      escalatedFrom,
      tier: "override",
      tightestRemainingPct: remaining,
      reason: `Explicit override${remaining !== null ? ` (${Math.round(remaining)}% left)` : ""}`,
    };
  }

  interface Candidate {
    priority: number;
    tierRank: number;
    tier: RoutePickResult["tier"];
    providerInstanceId: string;
    model: string;
    remaining: number | null;
  }

  const entries = input.config.pools[effectivePool] ?? [];
  const candidates: Candidate[] = [];

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx]!;
    for (const provider of input.providers) {
      if (provider.enabled === false) continue;
      if (provider.status && provider.status !== "ready" && provider.status !== "connected") continue;
      const pid = providerIdOf(provider);
      if (excluded.has(pid)) continue;
      const paid = isPayPerToken(provider);
      if (paid && !allowPaid) continue;

      for (const model of provider.models) {
        if (!matchesEntry(provider, model.slug, entry)) continue;
        const remaining = remainingPctForModel(provider, model.slug);
        if (remaining !== null && remaining <= 0) continue;

        let tier: Candidate["tier"];
        let tierRank: number;
        if (paid) {
          tier = "pay_per_token";
          tierRank = 2;
        } else if (remaining !== null) {
          if (remaining < input.config.minAllowancePct) continue;
          tier = "subscription";
          tierRank = 0;
        } else {
          if (!entry.providerInstanceId && !allowPaid) continue;
          tier = "unknown_allowance";
          tierRank = 1;
        }

        candidates.push({
          priority: idx,
          tierRank,
          tier,
          providerInstanceId: pid,
          model: model.slug,
          remaining,
        });
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort(
    (a, b) =>
      a.tierRank - b.tierRank ||
      a.priority - b.priority ||
      (b.remaining ?? -1) - (a.remaining ?? -1),
  );
  const best = candidates[0]!;
  const pctNote =
    best.remaining !== null ? `${Math.round(best.remaining)}% left in tightest window` : "allowance unknown";
  const escalationNote = escalatedFrom ? ` (escalated from ${escalatedFrom})` : "";
  return {
    providerInstanceId: best.providerInstanceId,
    model: best.model,
    pool: effectivePool,
    escalatedFrom,
    tier: best.tier,
    tightestRemainingPct: best.remaining,
    reason: `${effectivePool} pool${escalationNote}. ${pctNote}.`,
  };
}

export class RoutingService {
  private readonly db: DatabaseSync;
  private readonly getConfig: () => RoutingConfig;
  private readonly getProviders: () => T3Provider[];
  private readonly getProjection: (threadId: string) => Promise<T3ThreadProjection>;
  private readonly dispatchCommand: (command: T3DelegatedTaskRequest) => Promise<unknown>;
  private readonly launchThread: (input: T3ThreadLaunchInput) => Promise<unknown>;

  constructor(options: {
    db: DatabaseSync;
    getConfig: () => RoutingConfig;
    getProviders: () => T3Provider[];
    getProjection: (threadId: string) => Promise<T3ThreadProjection>;
    dispatchCommand: (command: T3DelegatedTaskRequest) => Promise<unknown>;
    launchThread: (input: T3ThreadLaunchInput) => Promise<unknown>;
  }) {
    this.db = options.db;
    this.getConfig = options.getConfig;
    this.getProviders = options.getProviders;
    this.getProjection = options.getProjection;
    this.dispatchCommand = options.dispatchCommand;
    this.launchThread = options.launchThread;
  }

  preview(input: {
    pool: PoolId;
    attempt?: number;
    explicitOverride?: { providerInstanceId: string; model: string };
  }): RoutePickResult | null {
    return pickModelFromProviders({
      config: this.getConfig(),
      providers: this.getProviders(),
      pool: input.pool,
      attempt: input.attempt,
      explicitOverride: input.explicitOverride,
    });
  }

  listLog(limit: number = 30): RoutingLogEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM routing_log ORDER BY id DESC LIMIT ?")
      .all(Math.min(Math.max(limit, 1), 200)) as unknown as RawRoutingLogRow[];
    return rows.map((row) => ({
      id: row.id,
      parentThreadId: row.parent_thread_id,
      childThreadId: row.child_thread_id,
      projectId: row.project_id,
      pool: row.pool,
      providerInstanceId: row.provider_instance_id,
      model: row.model,
      reason: row.reason,
      attempt: row.attempt,
      escalatedFrom: row.escalated_from,
      status: row.status,
      createdAt: row.created_at,
    }));
  }

  getStatus(): {
    providers: Array<{
      id: string;
      status: string;
      billingMode: string;
      modelCount: number;
      windows: Array<{ id: string; label: string; kind: string; usedPercent: number; remainingPercent: number }>;
    }>;
    log: RoutingLogEntry[];
  } {
    const providers = this.getProviders().map((provider) => ({
      id: providerIdOf(provider),
      status: provider.status ?? "unknown",
      billingMode: provider.billingMode ?? "subscription",
      modelCount: provider.models.length,
      windows: (provider.usageLimits?.windows ?? []).map((window) => ({
        id: window.id,
        label: window.label,
        kind: window.kind,
        usedPercent: window.usedPercent,
        remainingPercent: Math.max(0, 100 - window.usedPercent),
      })),
    }));
    return { providers, log: this.listLog(25) };
  }

  async dispatchRoutedTask(input: {
    parentThreadId?: string;
    projectId: string;
    task: string;
    pool: PoolId;
    attempt?: number;
    explicitOverride?: { providerInstanceId: string; model: string };
  }): Promise<{ pick: RoutePickResult; mode: "delegated" | "launched"; response: unknown }> {
    const pick = this.preview({
      pool: input.pool,
      attempt: input.attempt,
      explicitOverride: input.explicitOverride,
    });
    if (!pick) {
      throw new Error(`No eligible model found in pool "${input.pool}"`);
    }

    let runtimeMode: string | undefined;
    let interactionMode: string | undefined;
    let parentRunId: string | null = null;
    let parentNodeId: string | null = null;

    if (input.parentThreadId) {
      const projection = await this.getProjection(input.parentThreadId);
      runtimeMode = projection.thread?.runtimeMode;
      interactionMode = projection.thread?.interactionMode;
      const activeRun = projection.runs?.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status ?? ""));
      parentRunId = activeRun?.id ?? null;
      parentNodeId = activeRun?.rootNodeId ?? null;
    }

    const modelSelection = {
      instanceId: pick.providerInstanceId,
      model: pick.model,
    };

    let mode: "delegated" | "launched" = "launched";
    let response: unknown;
    try {
      if (input.parentThreadId && parentRunId && parentNodeId) {
        mode = "delegated";
        response = await this.dispatchCommand({
          type: "delegated_task.request",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: newCommandId(),
          parentThreadId: input.parentThreadId,
          parentRunId,
          parentNodeId,
          task: input.task,
          modelSelection,
          runtimeMode: runtimeMode ?? "approval-required",
          interactionMode: interactionMode ?? "default",
        });
      } else {
        response = await this.launchThread(
          buildThreadLaunch({
            projectId: input.projectId,
            prompt: input.task,
            modelSelection,
            runtimeMode,
            interactionMode,
          }),
        );
      }

      this.db
        .prepare(
          `INSERT INTO routing_log
           (parent_thread_id, child_thread_id, project_id, pool, provider_instance_id, model, reason, attempt, escalated_from, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.parentThreadId ?? null,
          null,
          input.projectId,
          pick.pool,
          pick.providerInstanceId,
          pick.model,
          pick.reason,
          input.attempt ?? 1,
          pick.escalatedFrom,
          mode,
          new Date().toISOString(),
        );
      return { pick, mode, response };
    } catch (error) {
      this.db
        .prepare(
          `INSERT INTO routing_log
           (parent_thread_id, child_thread_id, project_id, pool, provider_instance_id, model, reason, attempt, escalated_from, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.parentThreadId ?? null,
          null,
          input.projectId,
          pick.pool,
          pick.providerInstanceId,
          pick.model,
          `${pick.reason} Error: ${error instanceof Error ? error.message : String(error)}`,
          input.attempt ?? 1,
          pick.escalatedFrom,
          "error",
          new Date().toISOString(),
        );
      throw error;
    }
  }
}
