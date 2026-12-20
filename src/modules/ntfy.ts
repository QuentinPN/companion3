import type { DatabaseSync } from "node:sqlite";

import type { NtfyConfig } from "../config.ts";
import type { T3ProjectShell, T3ThreadShell } from "../types.ts";

const TERMINAL_FRESHNESS_MS = 2 * 60 * 1_000;
const COMPLETION_HOLD_MS = 5_000;
const PUBLISH_TIMEOUT_MS = 10_000;
const PRIORITY_DEFAULT = 3;
const PRIORITY_HIGH = 4;

export type ThreadPhase =
  | "idle"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed";

export interface NtfyMessage {
  title: string;
  message: string;
  priority: number;
  tags: string[];
  click?: string;
}

export interface NtfySendResult {
  ok: boolean;
  status?: number;
  error?: string;
}

export function isAttentionPhase(phase: ThreadPhase): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

function isTerminalPhase(phase: ThreadPhase | undefined): boolean {
  return phase === "completed" || phase === "failed";
}

export function phaseChangeAlerts(input: {
  previousPhase: ThreadPhase | undefined;
  phase: ThreadPhase;
  updatedAtMs: number;
  nowMs: number;
  observedSinceMs: number;
}): boolean {
  if (isAttentionPhase(input.phase)) {
    return input.previousPhase === undefined
      ? input.updatedAtMs >= input.observedSinceMs
      : !isAttentionPhase(input.previousPhase);
  }
  return (
    isTerminalPhase(input.phase) &&
    !isTerminalPhase(input.previousPhase) &&
    Number.isFinite(input.updatedAtMs) &&
    input.nowMs - input.updatedAtMs <= TERMINAL_FRESHNESS_MS
  );
}

function backgroundWorkHoldsCompletion(
  tasks: T3ThreadShell["pendingBackgroundTasks"],
): boolean {
  return (tasks ?? []).some(
    (task) => task.awaited === true || task.kind === "subagent" || task.kind === "background_task",
  );
}

function monitorHoldsWakeCompletion(thread: T3ThreadShell): boolean {
  return (
    thread.latestRunBackgroundWake === true &&
    (thread.pendingBackgroundTasks ?? []).some(
      (task) => task.kind === "monitor" && !(task.taskId ?? "").startsWith("pull-request-watch:"),
    )
  );
}

export function deriveThreadPhase(thread: T3ThreadShell, nowMs: number = Date.now()): ThreadPhase | null {
  if (thread.archivedAt != null || thread.deletedAt != null) return null;
  if (thread.snoozedUntil && Date.parse(thread.snoozedUntil) > nowMs) return null;
  if (thread.lineage?.relationshipToParent != null) return null;

  const request = thread.pendingRuntimeRequest;
  if (request && request.kind !== "auth_refresh") {
    return request.kind === "user_input" ? "waiting_for_input" : "waiting_for_approval";
  }
  if ((thread.pendingBackgroundTasks ?? []).some((task) => task.needsUserAction === true)) {
    return "waiting_for_input";
  }

  const effectiveStatus = thread.activityRunStatus ?? thread.status ?? "idle";
  switch (effectiveStatus) {
    case "preparing":
    case "starting":
    case "running":
    case "waiting":
      return "running";
    case "failed":
    case "error":
      if (thread.delegatedFrom != null || thread.settledOverride === "settled") return null;
      return "failed";
    case "completed":
      if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks) || monitorHoldsWakeCompletion(thread)) {
        return "running";
      }
      if (
        thread.latestRunStopRequested ||
        thread.latestRunQuiet ||
        thread.delegatedFrom != null ||
        thread.settledOverride === "settled"
      ) {
        return null;
      }
      return "completed";
    case "queued":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return null;
    case "idle":
    default:
      if (thread.activeRunId != null) return "running";
      if (thread.latestRunStopRequested || thread.latestRunQuiet || thread.latestRunBackgroundWake) {
        return "idle";
      }
      if (thread.lastError != null && thread.lastError !== "") {
        if (thread.delegatedFrom != null || thread.settledOverride === "settled") return null;
        return "failed";
      }
      if (thread.latestRunCompletedAt != null) {
        if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks) || monitorHoldsWakeCompletion(thread)) {
          return "running";
        }
        if (thread.delegatedFrom != null || thread.settledOverride === "settled") return null;
        return "completed";
      }
      return "idle";
  }
}

function phaseHeadline(phase: ThreadPhase): { headline: string; detail?: string; tags: string[] } {
  switch (phase) {
    case "waiting_for_approval":
      return { headline: "Approval needed", tags: ["warning"] };
    case "waiting_for_input":
      return { headline: "Input needed", tags: ["warning"] };
    case "completed":
      return { headline: "Finished", detail: "Run completed.", tags: ["white_check_mark"] };
    case "failed":
      return { headline: "Failed", detail: "Run failed.", tags: ["x"] };
    default:
      return { headline: phase, tags: [] };
  }
}

export function buildNtfyMessage(input: {
  environmentId: string | null;
  thread: T3ThreadShell;
  projectTitle: string;
  phase: ThreadPhase;
  deepLinkScheme: string;
}): NtfyMessage {
  const meta = phaseHeadline(input.phase);
  const summary = `${meta.headline}: ${input.projectTitle}`;
  const click = input.environmentId
    ? `${input.deepLinkScheme}://threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.thread.id)}`
    : undefined;
  return {
    title: input.thread.title,
    message: meta.detail ? `${summary}\n${meta.detail}` : summary,
    priority: isAttentionPhase(input.phase) ? PRIORITY_HIGH : PRIORITY_DEFAULT,
    tags: meta.tags,
    ...(click ? { click } : {}),
  };
}

export async function publishNtfy(
  config: NtfyConfig,
  message: NtfyMessage,
  fetchFn: typeof fetch = fetch,
): Promise<NtfySendResult> {
  if (!config.serverUrl.trim() || !config.topic.trim()) {
    return { ok: false, error: "ntfy serverUrl and topic are required" };
  }
  const url = `${config.serverUrl.replace(/\/+$/, "")}/`;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.token.trim().length > 0) {
    headers.authorization = `Bearer ${config.token.trim()}`;
  }
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ topic: config.topic.trim(), ...message }),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { ok: false, status: response.status, error: `HTTP ${response.status}` };
    }
    return { ok: true, status: response.status };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export class NtfyModule {
  private readonly getConfig: () => NtfyConfig;
  private readonly getEnvironmentId: () => string | null;
  private readonly fetchFn: typeof fetch;
  private readonly observedSinceMs: number;
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly lastPhase = new Map<string, ThreadPhase>();
  private readonly pendingCompletions = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: {
    getConfig: () => NtfyConfig;
    getEnvironmentId: () => string | null;
    fetchFn?: typeof fetch;
    observedSinceMs?: number;
    now?: () => number;
    holdMs?: number;
  }) {
    this.getConfig = options.getConfig;
    this.getEnvironmentId = options.getEnvironmentId;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.observedSinceMs = options.observedSinceMs ?? this.now();
    this.holdMs = options.holdMs ?? COMPLETION_HOLD_MS;
  }

  private cancelPending(threadId: string): void {
    const timer = this.pendingCompletions.get(threadId);
    if (timer) {
      clearTimeout(timer);
      this.pendingCompletions.delete(threadId);
    }
  }

  seedSnapshot(threads: readonly T3ThreadShell[], serverId?: string): void {
    const nowMs = this.now();
    for (const thread of threads) {
      const stateKey = serverId ? `${serverId}:${thread.id}` : thread.id;
      const phase = deriveThreadPhase(thread, nowMs);
      if (phase === null) {
        this.lastPhase.delete(stateKey);
      } else {
        this.lastPhase.set(stateKey, phase);
      }
    }
  }

  handleThreadUpdate(
    thread: T3ThreadShell,
    project: T3ProjectShell | undefined,
    context?: {
      serverId?: string;
      serverLabel?: string;
      environmentId?: string | null;
      multiServer?: boolean;
    },
  ): void {
    const stateKey = context?.serverId ? `${context.serverId}:${thread.id}` : thread.id;
    const nowMs = this.now();
    const phase = deriveThreadPhase(thread, nowMs);
    if (phase === null) {
      this.cancelPending(stateKey);
      this.lastPhase.delete(stateKey);
      return;
    }

    if (phase !== "completed") {
      this.cancelPending(stateKey);
    }

    const previousPhase = this.lastPhase.get(stateKey);
    this.lastPhase.set(stateKey, phase);

    const updatedAtRaw =
      phase === "completed"
        ? (thread.latestRunCompletedAt ?? thread.updatedAt)
        : (thread.pendingRuntimeRequest?.createdAt ?? thread.updatedAt);
    const updatedAtMs = updatedAtRaw ? Date.parse(updatedAtRaw) : nowMs;

    if (!phaseChangeAlerts({ previousPhase, phase, updatedAtMs, nowMs, observedSinceMs: this.observedSinceMs })) {
      return;
    }

    const config = this.getConfig();
    if (!config.enabled || !config.serverUrl.trim() || !config.topic.trim()) return;

    const baseProjectTitle = project?.title ?? thread.projectId;
    const projectTitle =
      context?.multiServer && context.serverLabel
        ? `${baseProjectTitle} (${context.serverLabel})`
        : baseProjectTitle;
    const message = buildNtfyMessage({
      environmentId: context?.environmentId ?? this.getEnvironmentId(),
      thread,
      projectTitle,
      phase,
      deepLinkScheme: config.deepLinkScheme || "t3code",
    });

    const serverLabel = context?.serverId ?? "default";
    const sendAndLog = () => {
      void publishNtfy(this.getConfig(), message, this.fetchFn).then((result) => {
        const outcome = result.ok ? "ok" : `fail(${result.error ?? result.status ?? "unknown"})`;
        process.stderr.write(
          `[companion3] ntfy ${outcome} phase=${phase} server=${serverLabel} title=${JSON.stringify(message.title)}\n`,
        );
      });
    };

    if (phase === "completed" && this.holdMs > 0) {
      this.cancelPending(stateKey);
      const timer = setTimeout(() => {
        this.pendingCompletions.delete(stateKey);
        sendAndLog();
      }, this.holdMs);
      this.pendingCompletions.set(stateKey, timer);
      return;
    }

    sendAndLog();
  }

  sendTest(): Promise<NtfySendResult> {
    return publishNtfy(
      this.getConfig(),
      {
        title: "Companion3",
        message: "Test notification from Companion3 (C3)",
        priority: PRIORITY_DEFAULT,
        tags: ["bell"],
      },
      this.fetchFn,
    );
  }

  /** Sends one ntfy alert when the official T3 Code server version changes after initial observation. */
  async notifyServerVersion(
    version: string | null | undefined,
    db: DatabaseSync,
    server?: { id: string; label?: string },
  ): Promise<boolean> {
    const normalized = version?.trim().replace(/^v/i, "") ?? "";
    if (!normalized) return false;
    const key = server ? `last_server_version:${server.id}` : "last_server_version";
    const row = db
      .prepare("SELECT value FROM companion_state WHERE key = ?")
      .get(key) as unknown as { value: string } | undefined;
    const nowIso = new Date(this.now()).toISOString();
    if (!row) {
      db.prepare(
        "INSERT INTO companion_state (key, value, updated_at) VALUES (?, ?, ?)",
      ).run(key, normalized, nowIso);
      return false;
    }
    if (row.value === normalized) return false;
    db.prepare(
      "UPDATE companion_state SET value = ?, updated_at = ? WHERE key = ?",
    ).run(normalized, nowIso, key);
    const config = this.getConfig();
    if (!config.enabled || !config.serverUrl.trim() || !config.topic.trim()) return false;
    const title = server?.label
      ? `T3 Code (${server.label}) updated to v${normalized}`
      : `T3 Code updated to v${normalized}`;
    const result = await publishNtfy(
      config,
      {
        title,
        message: "Rebase & rebuild your Custom Frontend (apps/web) and verify Companion3 compatibility.",
        priority: PRIORITY_DEFAULT,
        tags: ["package"],
      },
      this.fetchFn,
    );
    return result.ok;
  }

  dispose(): void {
    for (const timer of this.pendingCompletions.values()) clearTimeout(timer);
    this.pendingCompletions.clear();
  }
}
