import type { T3ServerEntry } from "./config.ts";
import { T3Client, type T3ClientStatus, type ThreadUpdateEvent } from "./t3Client.ts";
import type {
  T3ProjectShell,
  T3Provider,
  T3ThreadProjection,
  T3ThreadShell,
} from "./types.ts";

export interface T3ServerStatus extends T3ClientStatus {
  id: string;
  label: string;
  enabled: boolean;
}

export interface T3PoolStatus extends T3ClientStatus {
  servers: T3ServerStatus[];
}

export interface PoolThreadUpdateEvent extends ThreadUpdateEvent {
  serverId: string;
  serverLabel: string;
  environmentId: string | null;
}

export interface PoolServerVersionEvent {
  serverId: string;
  serverLabel: string;
  version: string;
}

interface PoolEntry {
  entry: T3ServerEntry;
  client: T3Client | null;
}

export class T3Pool {
  private readonly statePath: string;
  private readonly entries = new Map<string, PoolEntry>();
  private running = false;
  private readonly threadListeners = new Set<(event: PoolThreadUpdateEvent) => void>();
  private readonly snapshotListeners = new Set<
    (event: { serverId: string; threads: T3ThreadShell[] }) => void
  >();
  private readonly serverVersionListeners = new Set<(event: PoolServerVersionEvent) => void>();

  constructor(options: { servers: readonly T3ServerEntry[]; statePath: string }) {
    this.statePath = options.statePath;
    for (const entry of options.servers) {
      this.entries.set(entry.id, { entry: { ...entry }, client: null });
    }
  }

  private createClient(entry: T3ServerEntry): T3Client {
    const client = new T3Client({
      getServerUrl: () => this.entries.get(entry.id)?.entry.serverUrl ?? entry.serverUrl,
      getToken: () => this.entries.get(entry.id)?.entry.t3Token ?? entry.t3Token,
      statePath: this.statePath,
    });
    client.onThreadUpdate((event) => {
      const current = this.entries.get(entry.id)?.entry ?? entry;
      const envId = client.getStatus().environmentId;
      for (const listener of this.threadListeners) {
        listener({
          ...event,
          serverId: current.id,
          serverLabel: current.label,
          environmentId: envId,
        });
      }
    });
    client.onSnapshot((threads) => {
      const current = this.entries.get(entry.id)?.entry ?? entry;
      for (const listener of this.snapshotListeners) {
        listener({ serverId: current.id, threads });
      }
    });
    client.onServerVersion((version) => {
      const current = this.entries.get(entry.id)?.entry ?? entry;
      for (const listener of this.serverVersionListeners) {
        listener({
          serverId: current.id,
          serverLabel: current.label,
          version,
        });
      }
    });
    return client;
  }

  onThreadUpdate(listener: (event: PoolThreadUpdateEvent) => void): () => void {
    this.threadListeners.add(listener);
    return () => this.threadListeners.delete(listener);
  }

  onSnapshot(
    listener: (event: { serverId: string; threads: T3ThreadShell[] }) => void,
  ): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  onServerVersion(listener: (event: PoolServerVersionEvent) => void): () => void {
    this.serverVersionListeners.add(listener);
    return () => this.serverVersionListeners.delete(listener);
  }

  start(): void {
    this.running = true;
    for (const slot of this.entries.values()) {
      if (slot.entry.enabled && !slot.client) {
        slot.client = this.createClient(slot.entry);
        slot.client.start();
      }
    }
  }

  stop(): void {
    this.running = false;
    for (const slot of this.entries.values()) {
      if (slot.client) {
        slot.client.stop();
        slot.client = null;
      }
    }
  }

  syncServers(servers: readonly T3ServerEntry[]): void {
    const nextIds = new Set(servers.map((entry) => entry.id));

    for (const [id, slot] of this.entries) {
      if (!nextIds.has(id)) {
        slot.client?.stop();
        this.entries.delete(id);
      }
    }

    for (const nextEntry of servers) {
      const existing = this.entries.get(nextEntry.id);
      if (!existing) {
        const client = this.running && nextEntry.enabled ? this.createClient(nextEntry) : null;
        this.entries.set(nextEntry.id, { entry: { ...nextEntry }, client });
        client?.start();
        continue;
      }

      const connectionChanged =
        existing.entry.serverUrl !== nextEntry.serverUrl ||
        existing.entry.t3Token !== nextEntry.t3Token;
      const enabledChanged = existing.entry.enabled !== nextEntry.enabled;
      existing.entry = { ...nextEntry };

      if (!nextEntry.enabled) {
        if (existing.client) {
          existing.client.stop();
          existing.client = null;
        }
        continue;
      }

      if (this.running && (!existing.client || connectionChanged || enabledChanged)) {
        existing.client?.stop();
        existing.client = this.createClient(existing.entry);
        existing.client.start();
      }
    }
  }

  getStatus(): T3PoolStatus {
    const servers: T3ServerStatus[] = [];
    let projectCount = 0;
    let threadCount = 0;
    for (const slot of this.entries.values()) {
      const status: T3ClientStatus = slot.client
        ? slot.client.getStatus()
        : {
            connected: false,
            origin: slot.entry.serverUrl.trim() || null,
            environmentId: null,
            projectCount: 0,
            threadCount: 0,
            lastError: slot.entry.enabled ? null : "Disabled",
          };
      projectCount += status.projectCount;
      threadCount += status.threadCount;
      servers.push({
        id: slot.entry.id,
        label: slot.entry.label,
        enabled: slot.entry.enabled,
        ...status,
      });
    }
    const primary = servers.find((s) => s.connected) ?? servers.find((s) => s.enabled) ?? servers[0];
    return {
      connected: servers.some((s) => s.connected),
      origin: primary?.origin ?? null,
      environmentId: primary?.environmentId ?? null,
      projectCount,
      threadCount,
      lastError: primary?.lastError ?? null,
      servers,
    };
  }

  findThread(
    threadId: string,
  ):
    | { serverId: string; serverLabel: string; environmentId: string | null; thread: T3ThreadShell }
    | undefined {
    for (const slot of this.entries.values()) {
      const thread = slot.client?.threads.get(threadId);
      if (thread && slot.client) {
        return {
          serverId: slot.entry.id,
          serverLabel: slot.entry.label,
          environmentId: slot.client.getStatus().environmentId,
          thread,
        };
      }
    }
    return undefined;
  }

  findProject(
    projectId: string,
  ): { serverId: string; serverLabel: string; project: T3ProjectShell } | undefined {
    for (const slot of this.entries.values()) {
      const project = slot.client?.projects.get(projectId);
      if (project) {
        return {
          serverId: slot.entry.id,
          serverLabel: slot.entry.label,
          project,
        };
      }
    }
    return undefined;
  }

  listThreads(): T3ThreadShell[] {
    const out: T3ThreadShell[] = [];
    for (const slot of this.entries.values()) {
      if (slot.client) out.push(...slot.client.threads.values());
    }
    return out;
  }

  getProviders(projectId?: string | null): T3Provider[] {
    if (projectId) {
      for (const slot of this.entries.values()) {
        if (slot.client?.projects.has(projectId)) {
          return slot.client.getCachedConfig()?.providers ?? [];
        }
      }
    }
    for (const slot of this.entries.values()) {
      if (slot.client?.getStatus().connected) {
        const providers = slot.client.getCachedConfig()?.providers;
        if (providers) return providers;
      }
    }
    return [];
  }

  private resolveClient(serverId?: string): T3Client {
    if (serverId) {
      const slot = this.entries.get(serverId);
      if (slot?.client) return slot.client;
      throw new Error(`T3 server '${serverId}' is not connected`);
    }
    for (const slot of this.entries.values()) {
      if (slot.client?.getStatus().connected) return slot.client;
    }
    throw new Error("No T3 Code server is connected");
  }

  getThreadProjection(threadId: string): Promise<T3ThreadProjection> {
    const found = this.findThread(threadId);
    const client = found ? this.resolveClient(found.serverId) : this.resolveClient();
    return client.getThreadProjection(threadId);
  }

  dispatchCommand(command: unknown, serverId?: string): Promise<unknown> {
    const targetServerId =
      serverId ??
      (typeof command === "object" && command !== null && "threadId" in command && typeof (command as { threadId?: unknown }).threadId === "string"
        ? this.findThread((command as { threadId: string }).threadId)?.serverId
        : undefined);
    return this.resolveClient(targetServerId).dispatchCommand(command);
  }

  launchThread(input: unknown, serverId?: string): Promise<unknown> {
    const targetServerId =
      serverId ??
      (typeof input === "object" && input !== null && "projectId" in input && typeof (input as { projectId?: unknown }).projectId === "string"
        ? this.findProject((input as { projectId: string }).projectId)?.serverId
        : undefined);
    return this.resolveClient(targetServerId).launchThread(input);
  }
}
