import * as fs from "node:fs";

import type {
  T3DelegatedTaskRequest,
  T3ProjectShell,
  T3ServerConfig,
  T3ShellStreamItem,
  T3ThreadLaunchInput,
  T3ThreadProjection,
  T3ThreadShell,
} from "./types.ts";

export interface T3ClientStatus {
  connected: boolean;
  origin: string | null;
  environmentId: string | null;
  projectCount: number;
  threadCount: number;
  lastError: string | null;
}

export interface ThreadUpdateEvent {
  previous: T3ThreadShell | undefined;
  next: T3ThreadShell;
  project: T3ProjectShell | undefined;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface StreamHandler {
  onChunk: (items: unknown[]) => void;
  onExit?: (error?: Error) => void;
}

interface RuntimeStateFile {
  origin?: string;
  serverVersion?: string;
}

export interface EffectRpcFrame {
  _tag: string;
  id?: string;
  requestId?: string;
  values?: unknown[];
  exit?: { _tag: string; value?: unknown; cause?: unknown };
}

export function normalizeRpcFrames(raw: string): EffectRpcFrame[] {
  const parsed: unknown = JSON.parse(raw);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  return items.filter(
    (item): item is EffectRpcFrame =>
      typeof item === "object" && item !== null && typeof (item as { _tag?: unknown })._tag === "string",
  );
}

export function encodeRpcRequest(id: string, tag: string, payload: unknown): string {
  return JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] });
}

export function encodeRpcAck(requestId: string): string {
  return JSON.stringify({ _tag: "Ack", requestId });
}

export function encodeRpcPing(): string {
  return JSON.stringify({ _tag: "Ping" });
}

export function applyShellStreamItem(
  projects: Map<string, T3ProjectShell>,
  threads: Map<string, T3ThreadShell>,
  item: T3ShellStreamItem,
): ThreadUpdateEvent[] {
  const updates: ThreadUpdateEvent[] = [];
  switch (item.kind) {
    case "snapshot": {
      const isEnrichment = Array.isArray(item.resolvedRepositoryIdentityRoots);
      if (!isEnrichment) {
        projects.clear();
        threads.clear();
      }
      for (const project of item.snapshot?.projects ?? []) {
        projects.set(project.id, project);
      }
      for (const thread of item.snapshot?.threads ?? []) {
        threads.set(thread.id, thread);
      }
      break;
    }
    case "project.updated": {
      if (item.project) projects.set(item.project.id, item.project);
      break;
    }
    case "project.removed": {
      if (item.projectId) projects.delete(item.projectId);
      break;
    }
    case "thread.updated": {
      if (!item.thread || item.location === "archive") break;
      const previous = threads.get(item.thread.id);
      threads.set(item.thread.id, item.thread);
      updates.push({ previous, next: item.thread, project: projects.get(item.thread.projectId) });
      break;
    }
    case "thread.patched": {
      if (!item.threadId || !item.patch || item.location === "archive") break;
      const previous = threads.get(item.threadId);
      if (!previous) break;
      const next: T3ThreadShell = { ...previous, ...item.patch };
      threads.set(item.threadId, next);
      updates.push({ previous, next, project: projects.get(next.projectId) });
      break;
    }
    case "thread.removed": {
      if (item.threadId) threads.delete(item.threadId);
      break;
    }
    default:
      break;
  }
  return updates;
}

export function discoverT3Origin(configuredUrl: string, statePath: string): string | null {
  if (configuredUrl.trim().length > 0) return configuredUrl.trim().replace(/\/+$/, "");
  if (!fs.existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as RuntimeStateFile;
    if (typeof parsed.origin === "string" && parsed.origin.trim().length > 0) {
      return parsed.origin.trim().replace(/\/+$/, "");
    }
  } catch {
    return null;
  }
  return null;
}

export class T3Client {
  private readonly getServerUrl: () => string;
  private readonly getToken: () => string;
  private readonly statePath: string;
  private socket: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<string, PendingRpc>();
  private streams = new Map<string, StreamHandler>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 1_000;
  private stopped = false;
  private connected = false;
  private lastOrigin: string | null = null;
  private environmentId: string | null = null;
  private lastError: string | null = null;
  private lastConfig: T3ServerConfig | null = null;

  readonly projects = new Map<string, T3ProjectShell>();
  readonly threads = new Map<string, T3ThreadShell>();

  private readonly threadListeners = new Set<(event: ThreadUpdateEvent) => void>();
  private readonly snapshotListeners = new Set<(threads: T3ThreadShell[]) => void>();
  private readonly connectedListeners = new Set<() => void>();
  private readonly serverVersionListeners = new Set<(version: string) => void>();

  constructor(options: {
    getServerUrl: () => string;
    getToken: () => string;
    statePath: string;
  }) {
    this.getServerUrl = options.getServerUrl;
    this.getToken = options.getToken;
    this.statePath = options.statePath;
  }

  onThreadUpdate(listener: (event: ThreadUpdateEvent) => void): () => void {
    this.threadListeners.add(listener);
    return () => this.threadListeners.delete(listener);
  }

  onSnapshot(listener: (threads: T3ThreadShell[]) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  onConnected(listener: () => void): () => void {
    this.connectedListeners.add(listener);
    return () => this.connectedListeners.delete(listener);
  }

  onServerVersion(listener: (version: string) => void): () => void {
    this.serverVersionListeners.add(listener);
    return () => this.serverVersionListeners.delete(listener);
  }

  private emitServerVersion(version: string | undefined): void {
    const trimmed = version?.trim();
    if (!trimmed) return;
    for (const listener of this.serverVersionListeners) listener(trimmed);
  }

  getStatus(): T3ClientStatus {
    return {
      connected: this.connected,
      origin: this.lastOrigin,
      environmentId: this.environmentId,
      projectCount: this.projects.size,
      threadCount: this.threads.size,
      lastError: this.lastError,
    };
  }

  getCachedConfig(): T3ServerConfig | null {
    return this.lastConfig;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.rejectAll(new Error("Client stopped"));
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private rejectAll(error: Error): void {
    this.connected = false;
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    for (const stream of this.streams.values()) stream.onExit?.(error);
    this.streams.clear();
  }

  private async fetchWsTicket(origin: string, token: string): Promise<string> {
    const response = await fetch(`${origin}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Ticket request failed with HTTP ${response.status}`);
    }
    const body = (await response.json()) as { ticket?: string };
    if (typeof body.ticket !== "string" || body.ticket.length === 0) {
      throw new Error("Ticket response did not contain a ticket");
    }
    return body.ticket;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const origin = discoverT3Origin(this.getServerUrl(), this.statePath);
    const token = this.getToken().trim();
    this.lastOrigin = origin;

    if (!origin) {
      this.lastError = "T3 Code server origin not found (server-runtime.json missing)";
      this.scheduleReconnect();
      return;
    }
    if (!token) {
      this.lastError = "Missing t3Token in config (run: t3 auth session issue)";
      this.scheduleReconnect();
      return;
    }

    try {
      const ticket = await this.fetchWsTicket(origin, token);
      if (this.stopped) return;
      const wsOrigin = origin.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
      const url = `${wsOrigin}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(url);
      this.socket = ws;

      ws.addEventListener("open", () => {
        if (this.socket !== ws) return;
        this.connected = true;
        this.lastError = null;
        this.reconnectDelayMs = 1_000;
        this.pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(encodeRpcPing());
        }, 25_000);
        void this.bootstrapStreams();
        for (const listener of this.connectedListeners) listener();
      });

      ws.addEventListener("message", (event) => {
        if (this.socket !== ws) return;
        const text = typeof event.data === "string" ? event.data : String(event.data);
        this.handleRawMessage(text);
      });

      ws.addEventListener("error", () => {
        this.lastError = "WebSocket error";
      });

      ws.addEventListener("close", (event) => {
        if (this.socket !== ws) return;
        this.socket = null;
        if (this.pingTimer) {
          clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        this.lastError = this.lastError ?? `WebSocket closed (${event.code})`;
        this.rejectAll(new Error(this.lastError));
        this.scheduleReconnect();
      });
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.scheduleReconnect();
    }
  }

  private async bootstrapStreams(): Promise<void> {
    this.subscribe("orchestration.subscribeShell", {}, {
      onChunk: (values) => {
        for (const value of values) {
          const item = value as T3ShellStreamItem;
          const updates = applyShellStreamItem(this.projects, this.threads, item);
          if (item.kind === "snapshot" && !Array.isArray(item.resolvedRepositoryIdentityRoots)) {
            const snapshotThreads = Array.from(this.threads.values());
            for (const listener of this.snapshotListeners) listener(snapshotThreads);
          }
          for (const update of updates) {
            for (const listener of this.threadListeners) listener(update);
          }
        }
      },
    });
    try {
      const stateVersion = fs.existsSync(this.statePath)
        ? (JSON.parse(fs.readFileSync(this.statePath, "utf8")) as RuntimeStateFile).serverVersion
        : undefined;
      this.emitServerVersion(stateVersion);
    } catch {
      // Ignore unreadable runtime state version field.
    }
    try {
      const config = await this.getServerConfig();
      this.lastConfig = config;
      this.environmentId = config.environment?.environmentId ?? this.environmentId;
      this.emitServerVersion(config.environment?.serverVersion);
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  handleRawMessage(raw: string): void {
    let frames: EffectRpcFrame[];
    try {
      frames = normalizeRpcFrames(raw);
    } catch {
      return;
    }
    for (const frame of frames) {
      if (frame._tag === "Chunk" && typeof frame.requestId === "string") {
        const stream = this.streams.get(frame.requestId);
        if (stream && Array.isArray(frame.values)) {
          stream.onChunk(frame.values);
        }
        if (this.socket?.readyState === WebSocket.OPEN) {
          this.socket.send(encodeRpcAck(frame.requestId));
        }
        continue;
      }
      if (frame._tag === "Exit" && typeof frame.requestId === "string") {
        const exit = frame.exit;
        const ok = exit?._tag === "Success";
        const error = ok ? undefined : new Error(JSON.stringify(exit?.cause ?? "RPC failure"));
        const pending = this.pending.get(frame.requestId);
        if (pending) {
          this.pending.delete(frame.requestId);
          if (ok) pending.resolve(exit.value);
          else pending.reject(error!);
          continue;
        }
        const stream = this.streams.get(frame.requestId);
        if (stream) {
          this.streams.delete(frame.requestId);
          stream.onExit?.(error);
        }
      }
    }
  }

  request<T = unknown>(tag: string, payload: unknown): Promise<T> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Not connected to T3 Code server"));
    }
    const id = String(this.nextId++);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`RPC ${tag} timed out`));
        }
      }, 30_000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket!.send(encodeRpcRequest(id, tag, payload));
    });
  }

  subscribe(tag: string, payload: unknown, handler: StreamHandler): string | null {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return null;
    const id = String(this.nextId++);
    this.streams.set(id, handler);
    this.socket.send(encodeRpcRequest(id, tag, payload));
    return id;
  }

  async getServerConfig(): Promise<T3ServerConfig> {
    const config = await this.request<T3ServerConfig>("server.getConfig", {});
    this.lastConfig = config;
    if (config.environment?.environmentId) this.environmentId = config.environment.environmentId;
    return config;
  }

  async refreshProviders(): Promise<T3ServerConfig | unknown> {
    const result = await this.request("server.refreshProviders", {});
    if (result && typeof result === "object" && "providers" in result) {
      this.lastConfig = { ...(this.lastConfig ?? {}), ...(result as T3ServerConfig) };
    }
    return result;
  }

  getThreadProjection(threadId: string): Promise<T3ThreadProjection> {
    return this.request<T3ThreadProjection>("orchestration.getThreadProjection", { threadId });
  }

  dispatchCommand(command: T3DelegatedTaskRequest): Promise<unknown> {
    return this.request("orchestration.dispatchCommand", command);
  }

  launchThread(input: T3ThreadLaunchInput): Promise<unknown> {
    return this.request("orchestration.launchThread", input);
  }
}
