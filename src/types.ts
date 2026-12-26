export interface T3UsageWindow {
  id: string;
  kind: "session" | "weekly" | "monthly" | "other";
  label: string;
  modelIds?: string[];
  providerIds?: string[];
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
}

export interface T3ProviderUsageLimits {
  checkedAt: string;
  windows: T3UsageWindow[];
  zeroSpendCap?: boolean;
  needsUsageAccess?: true;
  unavailable?: {
    reason: "unsupported" | "probeFailed";
    message?: string;
  };
}

export interface T3ProviderModel {
  slug: string;
  name?: string;
}

export interface T3Provider {
  instanceId?: string;
  provider?: string;
  driver?: string;
  enabled?: boolean;
  status?: string;
  billingMode?: string;
  models: T3ProviderModel[];
  usageLimits?: T3ProviderUsageLimits;
}

export interface T3ProjectShell {
  id: string;
  title: string;
  workspaceRoot: string;
  defaultModelSelection?: T3ModelSelection | null;
}

export interface T3ModelSelection {
  instanceId: string;
  model: string;
  options?: unknown;
}

/** Payload of `orchestration.launchThread` (`OrchestrationV2ThreadLaunchInput` in T3 Code). */
export interface T3ThreadLaunchInput {
  commandId: string;
  projectId: string;
  title: string;
  modelSelection: T3ModelSelection;
  runtimeMode: string;
  interactionMode: string;
  workspaceStrategy: { type: "root" } | { type: "worktree"; baseRef: string };
  initialMessage: { text: string; attachments: [] };
}

/** The `delegated_task.request` member of `OrchestrationV2Command` in T3 Code. */
export interface T3DelegatedTaskRequest {
  type: "delegated_task.request";
  createdBy: "user" | "agent" | "system";
  creationSource: "web" | "mobile" | "mcp" | "provider" | "server";
  commandId: string;
  parentThreadId: string;
  parentRunId: string;
  parentNodeId: string;
  task: string;
  modelSelection: T3ModelSelection;
  runtimeMode: string;
  interactionMode: string;
}

export interface T3PendingRuntimeRequest {
  id: string;
  kind: string;
  createdAt: string;
  blocking?: boolean;
  userOnly?: boolean;
}

export interface T3PendingBackgroundTask {
  id?: string;
  taskId?: string;
  kind?: string;
  awaited?: boolean;
  needsUserAction?: boolean;
}

export interface T3ThreadShell {
  id: string;
  projectId: string;
  title: string;
  providerInstanceId?: string;
  modelSelection?: T3ModelSelection;
  runtimeMode?: string;
  interactionMode?: string;
  worktreePath?: string | null;
  branch?: string | null;
  status?: string;
  activityRunStatus?: string | null;
  lineage?: {
    relationshipToParent?: string | null;
    sideChat?: boolean;
  } | null;
  delegatedFrom?: unknown | null;
  settledOverride?: "settled" | "active" | null;
  activeRunId?: string | null;
  latestRunId?: string | null;
  latestRunCompletedAt?: string | null;
  latestRunStopRequested?: boolean;
  latestRunQuiet?: boolean;
  latestRunBackgroundWake?: boolean;
  lastError?: string | null;
  pendingRuntimeRequest?: T3PendingRuntimeRequest | null;
  pendingBackgroundTasks?: T3PendingBackgroundTask[];
  archivedAt?: string | null;
  deletedAt?: string | null;
  snoozedUntil?: string | null;
  updatedAt?: string;
  createdAt?: string;
}

export interface T3ShellStreamItem {
  kind: string;
  sequence?: number;
  location?: "active" | "archive";
  resolvedRepositoryIdentityRoots?: string[];
  snapshot?: {
    projects?: T3ProjectShell[];
    threads?: T3ThreadShell[];
    archivedThreads?: T3ThreadShell[];
  };
  project?: T3ProjectShell;
  projectId?: string;
  thread?: T3ThreadShell;
  threadId?: string;
  patch?: Partial<T3ThreadShell>;
}

export interface T3ServerConfig {
  environment?: {
    environmentId?: string;
    label?: string;
    serverVersion?: string;
  };
  providers?: T3Provider[];
}

export interface T3ThreadProjectionMessage {
  id: string;
  role: string;
  text?: string;
  createdBy?: string;
  workflowScript?: boolean;
  createdAt?: string;
}

export interface T3ThreadProjection {
  /** Unlike the shell, the projected thread has no `activeRunId`: read `runs` instead. */
  thread?: Omit<T3ThreadShell, "activeRunId" | "latestRunId">;
  messages?: T3ThreadProjectionMessage[];
  runs?: Array<{
    id: string;
    status?: string;
    rootNodeId?: string | null;
    userMessageId?: string | null;
    completedAt?: string | null;
  }>;
  turnItems?: Array<{
    id: string;
    type?: string;
    runId?: string | null;
    nodeId?: string | null;
  }>;
}
