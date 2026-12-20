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
  defaultModelSelection?: unknown;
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
  modelSelection?: {
    providerInstanceId?: string;
    provider?: string;
    model?: string;
    options?: Record<string, unknown>;
  };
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
  thread?: T3ThreadShell & {
    activeRunId?: string | null;
    latestRunId?: string | null;
  };
  messages?: T3ThreadProjectionMessage[];
  runs?: Array<{
    id: string;
    status?: string;
    nodeId?: string | null;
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
