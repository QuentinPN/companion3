import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type PoolId = "plan" | "build" | "review" | "quick" | "explore";

export const POOL_IDS: readonly PoolId[] = ["plan", "build", "review", "quick", "explore"];

export interface PoolEntry {
  providerInstanceId?: string;
  modelPattern: string;
}

export interface NtfyConfig {
  enabled: boolean;
  serverUrl: string;
  topic: string;
  token: string;
  deepLinkScheme: string;
}

export interface MemoryConfig {
  enabled: boolean;
  autoCapture: boolean;
  captureCommand: string;
  maxBriefBytes: number;
}

export interface DreamConfig {
  enabled: boolean;
  autoSchedule: boolean;
  minRuns: number;
  quietMinutes: number;
  cooldownHours: number;
  reviewerCommand: string;
}

export interface RoutingConfig {
  enabled: boolean;
  minAllowancePct: number;
  allowPayPerToken: Record<PoolId, boolean>;
  excludedAccounts: string[];
  pools: Record<PoolId, PoolEntry[]>;
}

export interface T3ServerEntry {
  id: string;
  label: string;
  serverUrl: string;
  t3Token: string;
  enabled: boolean;
}

export interface RedactedT3ServerEntry {
  id: string;
  label: string;
  serverUrl: string;
  hasT3Token: boolean;
  enabled: boolean;
}

export interface CompanionConfig {
  serverUrl: string;
  t3Token: string;
  httpHost: string;
  httpPort: number;
  apiToken: string;
  servers: T3ServerEntry[];
  ntfy: NtfyConfig;
  memory: MemoryConfig;
  dream: DreamConfig;
  routing: RoutingConfig;
}

export interface RedactedCompanionConfig {
  serverUrl: string;
  hasT3Token: boolean;
  httpHost: string;
  httpPort: number;
  hasApiToken: boolean;
  servers: RedactedT3ServerEntry[];
  ntfy: Omit<NtfyConfig, "token"> & { hasToken: boolean };
  memory: MemoryConfig;
  dream: DreamConfig;
  routing: RoutingConfig;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function resolveConfigPath(): string {
  return (
    process.env.COMPANION3_CONFIG ?? path.join(os.homedir(), ".config", "companion3", "config.json")
  );
}

export function resolveDbPath(): string {
  return (
    process.env.COMPANION3_DB ??
    path.join(os.homedir(), ".local", "share", "companion3", "companion3.sqlite")
  );
}

export function resolveT3StatePath(): string {
  return (
    process.env.COMPANION3_SERVER_STATE ??
    path.join(os.homedir(), ".t3", "userdata", "server-runtime.json")
  );
}

export function defaultConfig(): CompanionConfig {
  return {
    serverUrl: "",
    t3Token: "",
    httpHost: "127.0.0.1",
    httpPort: 47831,
    apiToken: "",
    servers: [
      {
        id: "local",
        label: "Local",
        serverUrl: "",
        t3Token: "",
        enabled: true,
      },
    ],
    ntfy: {
      enabled: false,
      serverUrl: "https://ntfy.sh",
      topic: "",
      token: "",
      deepLinkScheme: "t3code",
    },
    memory: {
      enabled: true,
      autoCapture: false,
      captureCommand: "",
      maxBriefBytes: 6000,
    },
    dream: {
      enabled: true,
      autoSchedule: false,
      minRuns: 3,
      quietMinutes: 30,
      cooldownHours: 24,
      reviewerCommand: "",
    },
    routing: {
      enabled: false,
      minAllowancePct: 10,
      allowPayPerToken: {
        plan: false,
        build: false,
        review: false,
        quick: false,
        explore: false,
      },
      excludedAccounts: [],
      pools: {
        plan: [
          { modelPattern: "claude-sonnet" },
          { modelPattern: "gpt-6" },
          { modelPattern: "gemini-pro-orchestrator-neon" },
          { modelPattern: "gemini-4-neon" },
        ],
        build: [
          { modelPattern: "claude-sonnet" },
          { modelPattern: "gpt-6" },
          { modelPattern: "gemini-4-neon" },
          { modelPattern: "composer" },
        ],
        review: [
          { modelPattern: "claude-sonnet" },
          { modelPattern: "glm-5" },
          { modelPattern: "gpt-6" },
          { modelPattern: "gemini-4-neon" },
        ],
        quick: [
          { modelPattern: "claude-haiku" },
          { modelPattern: "gemini-4-hydrogen" },
          { modelPattern: "deepseek" },
          { modelPattern: "gpt-6-terra" },
          { modelPattern: "composer" },
        ],
        explore: [
          { modelPattern: "claude-haiku" },
          { modelPattern: "gemini-4-hydrogen" },
          { modelPattern: "deepseek" },
          { modelPattern: "gpt-6-terra" },
          { modelPattern: "composer" },
        ],
      },
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergePools(
  base: Record<PoolId, PoolEntry[]>,
  raw: unknown,
): Record<PoolId, PoolEntry[]> {
  if (!isPlainObject(raw)) return base;
  const out = { ...base };
  for (const poolId of POOL_IDS) {
    const entries = raw[poolId];
    if (!Array.isArray(entries)) continue;
    out[poolId] = entries
      .filter((entry): entry is Record<string, unknown> => isPlainObject(entry))
      .map((entry) => {
        const modelPattern = typeof entry.modelPattern === "string" ? entry.modelPattern.trim() : "";
        const providerInstanceId =
          typeof entry.providerInstanceId === "string" && entry.providerInstanceId.trim().length > 0
            ? entry.providerInstanceId.trim()
            : undefined;
        return providerInstanceId ? { providerInstanceId, modelPattern } : { modelPattern };
      })
      .filter((entry) => entry.modelPattern.length > 0);
  }
  return out;
}

function mergeAllowPayPerToken(
  base: Record<PoolId, boolean>,
  raw: unknown,
): Record<PoolId, boolean> {
  if (!isPlainObject(raw)) return base;
  const out = { ...base };
  for (const poolId of POOL_IDS) {
    if (typeof raw[poolId] === "boolean") out[poolId] = raw[poolId];
  }
  return out;
}

function normalizeServers(
  baseServers: T3ServerEntry[],
  patch: Record<string, unknown>,
): T3ServerEntry[] {
  const existingById = new Map(baseServers.map((entry) => [entry.id, entry]));

  if (Array.isArray(patch.servers)) {
    const out: T3ServerEntry[] = [];
    const seen = new Set<string>();
    for (const raw of patch.servers) {
      if (!isPlainObject(raw)) continue;
      const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
      const rawLabel = typeof raw.label === "string" ? raw.label.trim() : "";
      const id =
        rawId ||
        rawLabel
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "");
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const previous = existingById.get(id);
      const serverUrl =
        typeof raw.serverUrl === "string" ? raw.serverUrl.trim() : (previous?.serverUrl ?? "");
      const t3Token =
        typeof raw.t3Token === "string" ? raw.t3Token.trim() : (previous?.t3Token ?? "");
      const enabled = typeof raw.enabled === "boolean" ? raw.enabled : (previous?.enabled ?? true);
      const label = rawLabel || previous?.label || id;

      out.push({ id, label, serverUrl, t3Token, enabled });
    }
    return out;
  }

  const servers = baseServers.map((entry) => ({ ...entry }));
  if (typeof patch.serverUrl === "string" || typeof patch.t3Token === "string") {
    if (servers.length === 0) {
      servers.push({
        id: "local",
        label: "Local",
        serverUrl: "",
        t3Token: "",
        enabled: true,
      });
    }
    const primary = servers[0]!;
    if (typeof patch.serverUrl === "string") primary.serverUrl = patch.serverUrl.trim();
    if (typeof patch.t3Token === "string") primary.t3Token = patch.t3Token.trim();
  }
  return servers;
}

export function mergeConfig(base: CompanionConfig, patch: unknown): CompanionConfig {
  if (!isPlainObject(patch)) return base;
  const ntfyRaw = isPlainObject(patch.ntfy) ? patch.ntfy : {};
  const memoryRaw = isPlainObject(patch.memory) ? patch.memory : {};
  const dreamRaw = isPlainObject(patch.dream) ? patch.dream : {};
  const routingRaw = isPlainObject(patch.routing) ? patch.routing : {};
  const servers = normalizeServers(base.servers, patch);
  const primary = servers[0];

  return {
    serverUrl: primary?.serverUrl ?? "",
    t3Token: primary?.t3Token ?? "",
    httpHost:
      typeof patch.httpHost === "string" && patch.httpHost.trim().length > 0
        ? patch.httpHost.trim()
        : base.httpHost,
    httpPort:
      typeof patch.httpPort === "number" && Number.isInteger(patch.httpPort) && patch.httpPort > 0 && patch.httpPort < 65536
        ? patch.httpPort
        : base.httpPort,
    apiToken: typeof patch.apiToken === "string" ? patch.apiToken.trim() : base.apiToken,
    servers,
    ntfy: {
      enabled: typeof ntfyRaw.enabled === "boolean" ? ntfyRaw.enabled : base.ntfy.enabled,
      serverUrl: typeof ntfyRaw.serverUrl === "string" ? ntfyRaw.serverUrl.trim() : base.ntfy.serverUrl,
      topic: typeof ntfyRaw.topic === "string" ? ntfyRaw.topic.trim() : base.ntfy.topic,
      token:
        typeof ntfyRaw.token === "string"
          ? ntfyRaw.token.trim()
          : base.ntfy.token,
      deepLinkScheme:
        typeof ntfyRaw.deepLinkScheme === "string" && ntfyRaw.deepLinkScheme.trim().length > 0
          ? ntfyRaw.deepLinkScheme.trim()
          : base.ntfy.deepLinkScheme,
    },
    memory: {
      enabled: typeof memoryRaw.enabled === "boolean" ? memoryRaw.enabled : base.memory.enabled,
      autoCapture:
        typeof memoryRaw.autoCapture === "boolean" ? memoryRaw.autoCapture : base.memory.autoCapture,
      captureCommand:
        typeof memoryRaw.captureCommand === "string"
          ? memoryRaw.captureCommand.trim()
          : base.memory.captureCommand,
      maxBriefBytes:
        typeof memoryRaw.maxBriefBytes === "number" &&
        Number.isFinite(memoryRaw.maxBriefBytes) &&
        memoryRaw.maxBriefBytes >= 256
          ? Math.floor(memoryRaw.maxBriefBytes)
          : base.memory.maxBriefBytes,
    },
    dream: {
      enabled: typeof dreamRaw.enabled === "boolean" ? dreamRaw.enabled : base.dream.enabled,
      autoSchedule:
        typeof dreamRaw.autoSchedule === "boolean" ? dreamRaw.autoSchedule : base.dream.autoSchedule,
      minRuns:
        typeof dreamRaw.minRuns === "number" && Number.isInteger(dreamRaw.minRuns) && dreamRaw.minRuns >= 1
          ? dreamRaw.minRuns
          : base.dream.minRuns,
      quietMinutes:
        typeof dreamRaw.quietMinutes === "number" &&
        Number.isFinite(dreamRaw.quietMinutes) &&
        dreamRaw.quietMinutes >= 0
          ? dreamRaw.quietMinutes
          : base.dream.quietMinutes,
      cooldownHours:
        typeof dreamRaw.cooldownHours === "number" &&
        Number.isFinite(dreamRaw.cooldownHours) &&
        dreamRaw.cooldownHours >= 0
          ? dreamRaw.cooldownHours
          : base.dream.cooldownHours,
      reviewerCommand:
        typeof dreamRaw.reviewerCommand === "string"
          ? dreamRaw.reviewerCommand.trim()
          : base.dream.reviewerCommand,
    },
    routing: {
      enabled: typeof routingRaw.enabled === "boolean" ? routingRaw.enabled : base.routing.enabled,
      minAllowancePct:
        typeof routingRaw.minAllowancePct === "number" &&
        Number.isFinite(routingRaw.minAllowancePct) &&
        routingRaw.minAllowancePct >= 0 &&
        routingRaw.minAllowancePct <= 100
          ? routingRaw.minAllowancePct
          : base.routing.minAllowancePct,
      allowPayPerToken: mergeAllowPayPerToken(base.routing.allowPayPerToken, routingRaw.allowPayPerToken),
      excludedAccounts: Array.isArray(routingRaw.excludedAccounts)
        ? routingRaw.excludedAccounts.filter((item): item is string => typeof item === "string")
        : base.routing.excludedAccounts,
      pools: mergePools(base.routing.pools, routingRaw.pools),
    },
  };
}

export function loadConfig(configPath: string = resolveConfigPath()): CompanionConfig {
  const base = defaultConfig();
  if (!fs.existsSync(configPath)) return base;
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return mergeConfig(base, parsed);
  } catch {
    return base;
  }
}

export function saveConfig(config: CompanionConfig, configPath: string = resolveConfigPath()): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tempPath = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tempPath, configPath);
}

export function redactConfig(config: CompanionConfig): RedactedCompanionConfig {
  const primary = config.servers[0];
  return {
    serverUrl: primary?.serverUrl ?? config.serverUrl,
    hasT3Token: (primary?.t3Token ?? config.t3Token).length > 0,
    httpHost: config.httpHost,
    httpPort: config.httpPort,
    hasApiToken: config.apiToken.length > 0,
    servers: config.servers.map((entry) => ({
      id: entry.id,
      label: entry.label,
      serverUrl: entry.serverUrl,
      hasT3Token: entry.t3Token.length > 0,
      enabled: entry.enabled,
    })),
    ntfy: {
      enabled: config.ntfy.enabled,
      serverUrl: config.ntfy.serverUrl,
      topic: config.ntfy.topic,
      hasToken: config.ntfy.token.length > 0,
      deepLinkScheme: config.ntfy.deepLinkScheme,
    },
    memory: { ...config.memory },
    dream: { ...config.dream },
    routing: {
      ...config.routing,
      allowPayPerToken: { ...config.routing.allowPayPerToken },
      excludedAccounts: [...config.routing.excludedAccounts],
      pools: {
        plan: config.routing.pools.plan.map((item) => ({ ...item })),
        build: config.routing.pools.build.map((item) => ({ ...item })),
        review: config.routing.pools.review.map((item) => ({ ...item })),
        quick: config.routing.pools.quick.map((item) => ({ ...item })),
        explore: config.routing.pools.explore.map((item) => ({ ...item })),
      },
    },
  };
}
