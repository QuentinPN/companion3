import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  defaultConfig,
  isLoopbackHost,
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
import { T3Pool } from "./t3Pool.ts";
import { buildThreadLaunch } from "./threadLaunch.ts";

function runDaemon(): void {
  const configPath = resolveConfigPath();
  let config = loadConfig(configPath);
  const host = process.env.COMPANION3_HOST?.trim() || config.httpHost || "127.0.0.1";
  if (!isLoopbackHost(host) && !config.apiToken.trim()) {
    process.stderr.write(
      `Refusing to bind non-loopback host "${host}" without apiToken in ${configPath}. Run: node src/cli.ts init\n`,
    );
    process.exit(1);
  }

  const db = openCompanionDb(resolveDbPath());
  const memory = new MemoryService(db);

  const t3Pool = new T3Pool({
    servers: config.servers,
    statePath: resolveT3StatePath(),
  });

  const ntfy = new NtfyModule({
    getConfig: () => config.ntfy,
    getEnvironmentId: () => t3Pool.getStatus().environmentId,
  });

  const capture = new MemoryCaptureWorker({
    db,
    memory,
    getConfig: () => config.memory,
    getProjection: (threadId) => t3Pool.getThreadProjection(threadId),
  });

  const dream = new DreamService({
    db,
    memory,
    getConfig: () => config.dream,
    listThreads: () => t3Pool.listThreads(),
    getProjection: (threadId) => t3Pool.getThreadProjection(threadId),
    launchEditBranch: async ({ projectId, targetFile, title, body, rationale }) => {
      if (!projectId) return null;
      const pick = routing.preview({ pool: "build" });
      const modelSelection =
        t3Pool.findProject(projectId)?.project.defaultModelSelection ??
        (pick ? { instanceId: pick.providerInstanceId, model: pick.model } : null);
      if (!modelSelection) {
        throw new Error('The project has no default model and the "build" pool has no eligible one');
      }
      const response = (await t3Pool.launchThread(
        buildThreadLaunch({
          projectId,
          title,
          prompt: `Apply this proposed update to ${targetFile}:\n\n# ${title}\n${body}\n\nRationale: ${rationale}`,
          modelSelection,
          worktree: true,
        }),
      )) as { threadId?: string } | null;
      if (response?.threadId) memory.recordDaemonThread(response.threadId);
      return response?.threadId ?? null;
    },
  });

  const routing = new RoutingService({
    db,
    getConfig: () => config.routing,
    getProviders: () => t3Pool.getProviders(),
    getProjection: (threadId) => t3Pool.getThreadProjection(threadId),
    dispatchCommand: (command) => t3Pool.dispatchCommand(command),
    launchThread: async (input) => {
      const response = (await t3Pool.launchThread(input)) as { threadId?: string } | null;
      if (response?.threadId) memory.recordDaemonThread(response.threadId);
      return response;
    },
  });

  t3Pool.onServerVersion(({ serverId, serverLabel, version }) => {
    void ntfy.notifyServerVersion(version, db, { id: serverId, label: serverLabel });
  });

  t3Pool.onSnapshot(({ serverId, threads }) => {
    ntfy.seedSnapshot(threads, serverId);
  });

  t3Pool.onThreadUpdate(({ previous, next, project, serverId, serverLabel, environmentId }) => {
    const multiServer = config.servers.filter((server) => server.enabled).length > 1;
    ntfy.handleThreadUpdate(next, project, {
      serverId,
      serverLabel,
      environmentId,
      multiServer,
    });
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
    onConfigUpdated: (next) => {
      t3Pool.syncServers(next.servers);
    },
    configPath,
    t3Pool,
    ntfy,
    memory,
    dream,
    routing,
  });

  server.listen(config.httpPort, host, () => {
    process.stdout.write(`Companion3 (C3) listening on http://${host}:${config.httpPort}\n`);
  });

  t3Pool.start();
  dream.startScheduler();

  const shutdown = () => {
    dream.stopScheduler();
    ntfy.dispose();
    t3Pool.stop();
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
    const created = defaultConfig();
    created.apiToken = crypto.randomBytes(32).toString("hex");
    saveConfig(created, configPath);
    process.stdout.write(`Created config: ${configPath} (mode 0600, apiToken generated)\n\n`);
  } else {
    const existing = loadConfig(configPath);
    if (!existing.apiToken.trim()) {
      existing.apiToken = crypto.randomBytes(32).toString("hex");
      saveConfig(existing, configPath);
      process.stdout.write(`Updated existing config with generated apiToken: ${configPath}\n\n`);
    } else {
      process.stdout.write(`Config already exists: ${configPath}\n\n`);
    }
  }

  const cliPath = path.resolve(import.meta.dirname, "cli.ts");
  const hookPath = path.resolve(import.meta.dirname, "..", "bin", "claude-memory-hook.mjs");

  process.stdout.write(`Companion3 (C3) — unofficial standalone companion tool for T3 Code (not affiliated with T3 Tools, Inc.).

1. Issue a T3 Code session token and paste it into ${configPath} (servers[0].t3Token):
   t3 auth session issue --scope orchestration:read --scope orchestration:operate --label companion3 --ttl 365d --token-only

2. Disable official telemetry via /etc/t3code/policy.json:
   { "schemaVersion": 1, "organization": "Personal", "limits": { "telemetry": false } }

3. Optional systemd --user unit (~/.config/systemd/user/companion3.service):
   [Unit]
   Description=Companion3 (C3) Daemon
   After=network-online.target

   [Service]
   ExecStart=${process.execPath} ${cliPath} daemon
   Restart=on-failure
   RestartSec=3

   [Install]
   WantedBy=default.target

   Then run: systemctl --user enable --now companion3.service

4. Optional Tailscale HTTPS proxy (tailnet-only):
   tailscale serve --bg --https=10443 http://127.0.0.1:47831

5. Register the stdio MCP server in T3 Code:
   Command: ${process.execPath}
   Args:    ${cliPath} mcp

6. Optional Claude Code UserPromptSubmit hook (~/.claude/settings.json):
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
