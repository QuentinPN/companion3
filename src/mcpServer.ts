import * as readline from "node:readline";

import { loadConfig, resolveDbPath, type PoolId } from "./config.ts";
import { openCompanionDb } from "./db.ts";
import { MemoryService, type MemoryScope } from "./modules/memory.ts";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: "c3_memory_brief",
    description: "Return the compact Markdown memory brief for the current project and cross-project rules.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        query: { type: "string" },
      },
    },
  },
  {
    name: "c3_memory_search",
    description: "Full-text search saved memories across project, main, and personal scopes.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        scope: { type: "string", enum: ["main", "project", "personal"] },
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "c3_memory_save",
    description: "Save a durable decision or learning to Companion3 memory.",
    inputSchema: {
      type: "object",
      required: ["scope", "title", "body"],
      properties: {
        scope: { type: "string", enum: ["main", "project", "personal"] },
        projectId: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        citations: {
          type: "array",
          items: {
            type: "object",
            required: ["path", "startLine"],
            properties: {
              path: { type: "string" },
              startLine: { type: "number" },
              endLine: { type: "number" },
              snippet: { type: "string" },
            },
          },
        },
      },
    },
  },
  {
    name: "c3_memory_forget",
    description: "Permanently forget a saved memory entry by ID.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string" },
      },
    },
  },
  {
    name: "c3_dream_start",
    description: "Start a Dream consolidation review for main or a project.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["main", "project"] },
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "c3_route_pick",
    description: "Preview the best available provider and model for a routing pool based on live quotas.",
    inputSchema: {
      type: "object",
      required: ["pool"],
      properties: {
        pool: { type: "string", enum: ["plan", "build", "review", "quick", "explore"] },
        attempt: { type: "number" },
      },
    },
  },
  {
    name: "c3_delegate_routed",
    description: "Delegate or launch a task using the best eligible model from a quota-aware routing pool.",
    inputSchema: {
      type: "object",
      required: ["projectId", "task", "pool"],
      properties: {
        projectId: { type: "string" },
        task: { type: "string" },
        pool: { type: "string", enum: ["plan", "build", "review", "quick", "explore"] },
        attempt: { type: "number" },
      },
    },
  },
  {
    name: "c3_ntfy_send",
    description: "Send a test or status notification through the configured ntfy server.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

async function daemonFetch(
  baseUrl: string,
  pathname: string,
  apiToken: string,
  init?: RequestInit,
): Promise<unknown> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}),
  };
  if (init?.headers) {
    for (const [key, value] of new Headers(init.headers).entries()) {
      headers[key] = value;
    }
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json()) as unknown;
  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "error" in body
        ? String((body as { error: unknown }).error)
        : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body;
}

export async function handleToolCall(
  name: string,
  args: Record<string, unknown>,
  options: {
    baseUrl: string;
    apiToken?: string | undefined;
    threadId?: string | undefined;
    dbPath: string;
    maxBriefBytes: number;
  },
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
  const apiToken = options.apiToken?.trim() ?? "";
  const textResult = (value: unknown, isError: boolean = false) => ({
    content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  });

  try {
    switch (name) {
      case "c3_memory_brief": {
        const params = new URLSearchParams();
        if (options.threadId) params.set("threadId", options.threadId);
        if (typeof args.projectId === "string") params.set("projectId", args.projectId);
        if (typeof args.query === "string") params.set("query", args.query);
        try {
          const data = (await daemonFetch(options.baseUrl, `/api/memories/brief?${params}`, apiToken)) as {
            brief?: string;
          };
          return textResult(data.brief || "(no saved memories)");
        } catch {
          const db = openCompanionDb(options.dbPath);
          try {
            const memory = new MemoryService(db);
            const brief = memory.buildBrief({
              projectId: typeof args.projectId === "string" ? args.projectId : null,
              query: typeof args.query === "string" ? args.query : undefined,
              maxBytes: options.maxBriefBytes,
            });
            return textResult(brief || "(no saved memories)");
          } finally {
            db.close();
          }
        }
      }
      case "c3_memory_search": {
        const params = new URLSearchParams();
        if (typeof args.query === "string") params.set("query", args.query);
        if (typeof args.scope === "string") params.set("scope", args.scope);
        if (typeof args.projectId === "string") params.set("projectId", args.projectId);
        try {
          return textResult(await daemonFetch(options.baseUrl, `/api/memories?${params}`, apiToken));
        } catch {
          const db = openCompanionDb(options.dbPath);
          try {
            const memory = new MemoryService(db);
            const memories = memory.list({
              query: typeof args.query === "string" ? args.query : undefined,
              scope: args.scope as MemoryScope | undefined,
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
            });
            return textResult({ memories });
          } finally {
            db.close();
          }
        }
      }
      case "c3_memory_save": {
        const data = await daemonFetch(options.baseUrl, "/api/memories", apiToken, {
          method: "POST",
          body: JSON.stringify({
            scope: args.scope,
            projectId: args.projectId ?? null,
            title: args.title,
            body: args.body,
            citations: args.citations ?? [],
          }),
        });
        return textResult(data);
      }
      case "c3_memory_forget": {
        const id = typeof args.id === "string" ? args.id : "";
        return textResult(
          await daemonFetch(options.baseUrl, `/api/memories/${encodeURIComponent(id)}`, apiToken, {
            method: "DELETE",
          }),
        );
      }
      case "c3_dream_start": {
        return textResult(
          await daemonFetch(options.baseUrl, "/api/dreams/start", apiToken, {
            method: "POST",
            body: JSON.stringify({
              scope: args.scope ?? "main",
              projectId: args.projectId ?? null,
            }),
          }),
        );
      }
      case "c3_route_pick": {
        return textResult(
          await daemonFetch(options.baseUrl, "/api/routing/preview", apiToken, {
            method: "POST",
            body: JSON.stringify({
              pool: (args.pool ?? "build") as PoolId,
              attempt: typeof args.attempt === "number" ? args.attempt : 1,
            }),
          }),
        );
      }
      case "c3_delegate_routed": {
        return textResult(
          await daemonFetch(options.baseUrl, "/api/routing/dispatch", apiToken, {
            method: "POST",
            body: JSON.stringify({
              parentThreadId: options.threadId,
              projectId: args.projectId,
              task: args.task,
              pool: (args.pool ?? "build") as PoolId,
              attempt: typeof args.attempt === "number" ? args.attempt : 1,
            }),
          }),
        );
      }
      case "c3_ntfy_send": {
        return textResult(
          await daemonFetch(options.baseUrl, "/api/ntfy/test", apiToken, { method: "POST" }),
        );
      }
      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
  } catch (error) {
    return textResult(error instanceof Error ? error.message : String(error), true);
  }
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  options: {
    baseUrl: string;
    apiToken?: string | undefined;
    threadId?: string | undefined;
    dbPath: string;
    maxBriefBytes: number;
  },
): Promise<Record<string, unknown> | null> {
  if (req.id === undefined || req.id === null) {
    // Notification (no response expected).
    return null;
  }
  switch (req.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "companion3", version: "0.1.0" },
        },
      };
    case "ping":
      return { jsonrpc: "2.0", id: req.id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id: req.id, result: { tools: MCP_TOOLS } };
    case "tools/call": {
      const params = req.params ?? {};
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        typeof params.arguments === "object" && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};
      const result = await handleToolCall(name, args, options);
      return { jsonrpc: "2.0", id: req.id, result };
    }
    default:
      return {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not found: ${req.method ?? ""}` },
      };
  }
}

export function startMcpStdioServer(): void {
  const config = loadConfig();
  const baseUrl = process.env.COMPANION3_URL ?? `http://127.0.0.1:${config.httpPort}`;
  const apiToken = process.env.COMPANION3_API_TOKEN?.trim() || config.apiToken || undefined;
  const threadId = process.env.T3CODE_THREAD_ID?.trim() || undefined;
  const dbPath = resolveDbPath();
  const maxBriefBytes = config.memory.maxBriefBytes;

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      return;
    }
    void handleMcpRequest(parsed, { baseUrl, apiToken, threadId, dbPath, maxBriefBytes }).then(
      (response) => {
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      },
    );
  });
}
