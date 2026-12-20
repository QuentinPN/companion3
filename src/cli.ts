import * as fs from "node:fs";
import * as path from "node:path";

import {
  defaultConfig,
  loadConfig,
  resolveConfigPath,
  resolveDbPath,
  resolveT3StatePath,
  saveConfig,
} from "./config.ts";
import { openCompanionDb } from "./db.ts";
import { createCompanionHttpServer } from "./httpServer.ts";
import { startMcpStdioServer } from "./mcpServer.ts";
import { DreamService } from "./modules/dream.ts";
import { MemoryCaptureWorker, MemoryService } from "./modules/memory.ts";
import { NtfyModule } from "./modules/ntfy.ts";
import { RoutingService } from "./modules/routing.ts";
import { T3Client } from "./t3Client.ts";

function runDaemon(): void {
  const configPath = resolveConfigPath();
  let config = loadConfig(configPath);
  const db = openCompanionDb(resolveDbPath());
  const memory = new MemoryService(db);

  const t3Client = new T3Client({
    getServerUrl: () => config.serverUrl,
    getToken: () => config.t3Token,
    statePath: resolveT3StatePath(),
  });

  const ntfy = new NtfyModule({
    getConfig: () => config.ntfy,
    getEnvironmentId: () => t3Client.getStatus().environmentId,
  });

  const capture = new MemoryCaptureWorker({
    db,
    memory,
    getConfig: () => config.memory,
    getProjection: (threadId) => t3Client.getThreadProjection(threadId),
  });

  const dream = new DreamService({
    db,
    memory,
    getConfig: () => config.dream,
    listThreads: () => Array.from(t3Client.threads.values()),
    getProjection: (threadId) => t3Client.getThreadProjection(threadId),
    launchEditBranch: async ({ projectId, targetFile, title, body, rationale }) => {
      if (!projectId) return null;
      const response = (await t3Client.launchThread({
        projectId,
        prompt: `Apply this proposed update to ${targetFile}:\n\n# ${title}\n${body}\n\nRationale: ${rationale}`,
        worktree: true,
      })) as { threadId?: string } | null;
      if (response?.threadId) memory.recordDaemonThread(response.threadId);
      return response?.threadId ?? null;
    },
  });

  const routing = new RoutingService({
    db,
    getConfig: () => config.routing,
    getProviders: () => t3Client.getCachedConfig()?.providers ?? [],
    getProjection: (threadId) => t3Client.getThreadProjection(threadId),
    dispatchCommand: async (command) => {
      const response = await t3Client.dispatchCommand(command);
      if (typeof command === "object" && command !== null && "threadId" in command) {
        const tid = (command as { threadId?: unknown }).threadId;
        if (typeof tid === "string") memory.recordDaemonThread(tid);
      }
      return response;
    },
    launchThread: async (input) => {
      const response = (await t3Client.launchThread(input)) as { threadId?: string } | null;
      if (response?.threadId) memory.recordDaemonThread(response.threadId);
      return response;
    },
  });

  t3Client.onServerVersion((version) => {
    void ntfy.notifyServerVersion(version, db);
  });

  t3Client.onThreadUpdate(({ previous, next, project }) => {
    ntfy.handleThreadUpdate(next, project);
    const newlyCompleted =
      next.latestRunId != null &&
      next.latestRunCompletedAt != null &&
      next.activeRunId == null &&
      previous?.latestRunCompletedAt !== next.latestRunCompletedAt &&
      !next.latestRunStopRequested &&
      !next.latestRunQuiet;
    if (newlyCompleted) {
      dream.recordCompletedRun(next.projectId || null);
      void capture
        .captureRun({
          runId: next.latestRunId!,
          threadId: next.id,
          projectId: next.projectId || null,
        })
        .catch(() => {
          // Keep daemon alive if external capture CLI fails.
        });
    }
  });

  const server = createCompanionHttpServer({
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    configPath,
    t3Client,
    ntfy,
    memory,
    dream,
    routing,
  });

  server.listen(config.httpPort, "127.0.0.1", () => {
    process.stdout.write(`Companion3 (C3) listening on http://127.0.0.1:${config.httpPort}\n`);
  });

  t3Client.start();
  dream.startScheduler();

  const shutdown = () => {
    dream.stopScheduler();
    ntfy.dispose();
    t3Client.stop();
    server.close(() => {
      db.close();
      process.exit(0);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function runInit(): void {
  const configPath = resolveConfigPath();
  if (!fs.existsSync(configPath)) {
    saveConfig(defaultConfig(), configPath);
    process.stdout.write(`Created config: ${configPath} (mode 0600)\n\n`);
  } else {
    process.stdout.write(`Config already exists: ${configPath}\n\n`);
  }

  const cliPath = path.resolve(import.meta.dirname, "cli.ts");
  const hookPath = path.resolve(import.meta.dirname, "..", "bin", "claude-memory-hook.mjs");

  process.stdout.write(`Companion3 (C3) — unofficial standalone companion tool for T3 Code (not affiliated with T3 Tools, Inc.).

1. Issue a T3 Code session token and paste it into ${configPath} ("t3Token"):
   t3 auth session issue --scope orchestration:read,orchestration:operate --label companion3 --ttl 90d --token-only

2. Disable official telemetry via /etc/t3code/policy.json:
   { "schemaVersion": 1, "organization": "Personal", "limits": { "telemetry": false } }

3. Optional systemd --user unit (~/.config/systemd/user/companion3.service):
   [Unit]
   Description=Companion3 (C3) Daemon
   After=network.target

   [Service]
   ExecStart=${process.execPath} ${cliPath} daemon
   Restart=on-failure
   RestartSec=3

   [Install]
   WantedBy=default.target

   Then run: systemctl --user enable --now companion3.service

4. Register the stdio MCP server in T3 Code:
   Command: ${process.execPath}
   Args:    ${cliPath} mcp

5. Optional Claude Code UserPromptSubmit hook (~/.claude/settings.json):
   { "type": "command", "command": "${process.execPath} ${hookPath}" }
`);
}

const command = process.argv[2] ?? "daemon";
switch (command) {
  case "daemon":
    runDaemon();
    break;
  case "mcp":
    startMcpStdioServer();
    break;
  case "init":
    runInit();
    break;
  default:
    process.stderr.write(`Unknown command: ${command}\nUsage: node src/cli.ts <daemon|mcp|init>\n`);
    process.exitCode = 1;
}
