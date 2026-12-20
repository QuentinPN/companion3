import * as crypto from "node:crypto";
import * as http from "node:http";

import {
  mergeConfig,
  redactConfig,
  saveConfig,
  type CompanionConfig,
  type PoolId,
} from "./config.ts";
import type { DreamService } from "./modules/dream.ts";
import type { MemoryScope, MemoryService, MemoryStatus } from "./modules/memory.ts";
import type { NtfyModule } from "./modules/ntfy.ts";
import type { RoutingService } from "./modules/routing.ts";
import type { T3Pool } from "./t3Pool.ts";

const ALLOWED_EXACT_ORIGINS = new Set(["t3code://app", "t3code-dev://app"]);

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  if (/^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)) return true;
  return /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net(?::\d+)?$/i.test(origin);
}

export function isAuthorizedRequest(authHeader: string | undefined, apiToken: string): boolean {
  const expected = apiToken.trim();
  if (!expected) return true;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice("Bearer ".length).trim();
  if (!provided) return false;
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

function buildCorsHeaders(origin: string | undefined): Record<string, string> {
  return {
    "access-control-allow-origin": origin ?? "*",
    "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    "access-control-allow-private-network": "true",
    vary: "Origin",
  };
}

function sendNoContent(res: http.ServerResponse, origin: string | undefined): void {
  res.writeHead(204, {
    "cache-control": "no-store",
    ...buildCorsHeaders(origin),
  });
  res.end();
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  origin?: string,
  includeCors: boolean = true,
): void {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(includeCors ? buildCorsHeaders(origin) : {}),
  };
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) throw new Error("Request body too large");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as unknown;
}

export interface CompanionHttpDeps {
  getConfig: () => CompanionConfig;
  setConfig: (next: CompanionConfig) => void;
  onConfigUpdated?: (next: CompanionConfig) => void;
  configPath: string;
  t3Pool: T3Pool;
  ntfy: NtfyModule;
  memory: MemoryService;
  dream: DreamService;
  routing: RoutingService;
}

export function createCompanionHttpServer(deps: CompanionHttpDeps): http.Server {
  return http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${deps.getConfig().httpPort}`);
    const pathname = url.pathname;
    if (!isAllowedOrigin(origin)) {
      process.stderr.write(
        `[companion3] 403 rejected origin ${req.method ?? "GET"} ${pathname} origin=${origin ?? ""}\n`,
      );
      sendJson(res, 403, { error: "Origin not allowed" }, undefined, false);
      return;
    }
    if (req.method === "OPTIONS") {
      sendNoContent(res, origin);
      return;
    }

    const apiToken = deps.getConfig().apiToken;
    const authorized = isAuthorizedRequest(req.headers.authorization, apiToken);

    try {
      if (req.method === "GET" && pathname === "/health") {
        if (apiToken && !authorized) {
          sendJson(res, 200, { ok: true, version: "0.2.0", authRequired: true }, origin);
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, version: "0.2.0", authRequired: Boolean(apiToken), t3: deps.t3Pool.getStatus() },
          origin,
        );
        return;
      }

      if (pathname.startsWith("/api/") && !authorized) {
        process.stderr.write(
          `[companion3] 401 unauthorized ${req.method ?? "GET"} ${pathname} origin=${origin ?? ""}\n`,
        );
        sendJson(res, 401, { error: "Unauthorized" }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/api/config") {
        sendJson(res, 200, { config: redactConfig(deps.getConfig()), t3: deps.t3Pool.getStatus() }, origin);
        return;
      }

      if (req.method === "PATCH" && pathname === "/api/config") {
        const patch = await readJsonBody(req);
        const next = mergeConfig(deps.getConfig(), patch);
        deps.setConfig(next);
        saveConfig(next, deps.configPath);
        deps.onConfigUpdated?.(next);
        sendJson(res, 200, { config: redactConfig(next), t3: deps.t3Pool.getStatus() }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/ntfy/test") {
        const result = await deps.ntfy.sendTest();
        sendJson(res, result.ok ? 200 : 502, result, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/api/memories") {
        const scope = url.searchParams.get("scope") as MemoryScope | null;
        const projectId = url.searchParams.get("projectId");
        const status = url.searchParams.get("status") as MemoryStatus | null;
        const query = url.searchParams.get("query") ?? undefined;
        const items = deps.memory.list({
          scope: scope ?? undefined,
          projectId: projectId === null ? undefined : projectId === "" ? null : projectId,
          status: status ?? undefined,
          query,
        });
        sendJson(res, 200, { memories: items }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/api/memories/brief") {
        const threadId = url.searchParams.get("threadId");
        const foundThread = threadId ? deps.t3Pool.findThread(threadId) : undefined;
        const projectId = url.searchParams.get("projectId") ?? foundThread?.thread.projectId ?? null;
        const foundProject = projectId ? deps.t3Pool.findProject(projectId) : undefined;
        const query = url.searchParams.get("query") ?? undefined;
        const brief = deps.memory.buildBrief({
          projectId,
          workspaceRoot: foundProject?.project.workspaceRoot ?? null,
          query,
          maxBytes: deps.getConfig().memory.maxBriefBytes,
        });
        sendJson(res, 200, { brief, projectId }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/memories") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if (typeof body.title !== "string" || typeof body.body !== "string") {
          sendJson(res, 400, { error: "title and body are required" }, origin);
          return;
        }
        const scope = (body.scope === "project" || body.scope === "personal" ? body.scope : "main") as MemoryScope;
        const record = deps.memory.save({
          scope,
          projectId: typeof body.projectId === "string" ? body.projectId : null,
          title: body.title,
          body: body.body,
          citations: Array.isArray(body.citations) ? body.citations : undefined,
          sourceKind: "manual",
          changedBy: "user",
        });
        sendJson(res, 201, { memory: record }, origin);
        return;
      }

      const memoryHistoryMatch = pathname.match(/^\/api\/memories\/([^/]+)\/history$/);
      if (req.method === "GET" && memoryHistoryMatch) {
        sendJson(res, 200, { history: deps.memory.history(decodeURIComponent(memoryHistoryMatch[1]!)) }, origin);
        return;
      }

      const memoryUndoMatch = pathname.match(/^\/api\/memories\/([^/]+)\/undo$/);
      if (req.method === "POST" && memoryUndoMatch) {
        const result = deps.memory.undo(decodeURIComponent(memoryUndoMatch[1]!));
        sendJson(res, result.action === "missing" ? 404 : 200, result, origin);
        return;
      }

      const memoryIdMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (memoryIdMatch) {
        const id = decodeURIComponent(memoryIdMatch[1]!);
        if (req.method === "PATCH") {
          const existing = deps.memory.get(id);
          if (!existing) {
            sendJson(res, 404, { error: "Memory not found" }, origin);
            return;
          }
          const body = (await readJsonBody(req)) as Record<string, unknown>;
          const updated = deps.memory.save({
            id,
            scope: (body.scope as MemoryScope | undefined) ?? existing.scope,
            projectId:
              typeof body.projectId === "string"
                ? body.projectId
                : body.projectId === null
                  ? null
                  : existing.projectId,
            title: typeof body.title === "string" ? body.title : existing.title,
            body: typeof body.body === "string" ? body.body : existing.body,
            citations: Array.isArray(body.citations) ? body.citations : existing.citations,
            status: (body.status as MemoryStatus | undefined) ?? existing.status,
            changedBy: "user",
          });
          sendJson(res, 200, { memory: updated }, origin);
          return;
        }
        if (req.method === "DELETE") {
          const archive = url.searchParams.get("archive") === "1";
          if (archive) {
            const archived = deps.memory.archive(id);
            sendJson(res, archived ? 200 : 404, { memory: archived }, origin);
          } else {
            const deleted = deps.memory.forget(id);
            sendJson(res, deleted ? 200 : 404, { ok: deleted }, origin);
          }
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/dreams") {
        sendJson(res, 200, { reviews: deps.dream.listReviews(25) }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/dreams/start") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const scope = body.scope === "project" ? "project" : "main";
        const projectId = typeof body.projectId === "string" ? body.projectId : null;
        const review = await deps.dream.startReview({ scope, projectId });
        sendJson(res, 201, { review }, origin);
        return;
      }

      const dreamDecideMatch = pathname.match(/^\/api\/dreams\/proposals\/([^/]+)\/decide$/);
      if (req.method === "POST" && dreamDecideMatch) {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const decision = body.decision;
        if (decision !== "accept" && decision !== "dismiss" && decision !== "undo") {
          sendJson(res, 400, { error: "decision must be accept, dismiss, or undo" }, origin);
          return;
        }
        const proposal = await deps.dream.decideProposal(
          decodeURIComponent(dreamDecideMatch[1]!),
          decision,
        );
        sendJson(res, proposal ? 200 : 404, { proposal }, origin);
        return;
      }

      if (req.method === "GET" && pathname === "/api/routing/status") {
        sendJson(res, 200, deps.routing.getStatus(), origin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/routing/preview") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const pool = (typeof body.pool === "string" ? body.pool : "build") as PoolId;
        const attempt = typeof body.attempt === "number" ? body.attempt : 1;
        const pick = deps.routing.preview({ pool, attempt });
        sendJson(res, 200, { pick }, origin);
        return;
      }

      if (req.method === "POST" && pathname === "/api/routing/dispatch") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        if (typeof body.projectId !== "string" || typeof body.task !== "string") {
          sendJson(res, 400, { error: "projectId and task are required" }, origin);
          return;
        }
        const pool = (typeof body.pool === "string" ? body.pool : "build") as PoolId;
        const result = await deps.routing.dispatchRoutedTask({
          parentThreadId: typeof body.parentThreadId === "string" ? body.parentThreadId : undefined,
          projectId: body.projectId,
          task: body.task,
          pool,
          attempt: typeof body.attempt === "number" ? body.attempt : 1,
        });
        sendJson(res, 200, result, origin);
        return;
      }

      sendJson(res, 404, { error: "Not found" }, origin);
    } catch (error) {
      sendJson(
        res,
        500,
        { error: error instanceof Error ? error.message : String(error) },
        origin,
      );
    }
  });
}
