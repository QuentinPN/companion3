import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { openCompanionDb } from "../src/db.ts";
import { createCompanionHttpServer } from "../src/httpServer.ts";
import { DreamService } from "../src/modules/dream.ts";
import { MemoryService } from "../src/modules/memory.ts";
import { NtfyModule } from "../src/modules/ntfy.ts";
import { RoutingService } from "../src/modules/routing.ts";
import { T3Pool } from "../src/t3Pool.ts";

describe("httpServer auth and multi-server config", () => {
  it("enforces Bearer apiToken, redacts unauthenticated health, exposes authorization CORS header, and preserves server t3Token on PATCH", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "c3-http-test-"));
    const configPath = path.join(tmpDir, "config.json");
    const db = openCompanionDb(":memory:");
    let config = {
      ...defaultConfig(),
      apiToken: "test-api-token-123",
      servers: [
        {
          id: "home",
          label: "Homeserver",
          serverUrl: "",
          t3Token: "super-secret-t3-token",
          enabled: true,
        },
      ],
    };
    const t3Pool = new T3Pool({
      servers: config.servers,
      statePath: path.join(tmpDir, "missing.json"),
    });
    const memory = new MemoryService(db);
    const ntfy = new NtfyModule({
      getConfig: () => config.ntfy,
      getEnvironmentId: () => t3Pool.getStatus().environmentId,
    });
    const dream = new DreamService({
      db,
      memory,
      getConfig: () => config.dream,
      listThreads: () => [],
      getProjection: (threadId) => t3Pool.getThreadProjection(threadId),
      launchEditBranch: async () => null,
    });
    const routing = new RoutingService({
      db,
      getConfig: () => config.routing,
      getProviders: () => [],
      getProjection: (threadId) => t3Pool.getThreadProjection(threadId),
      dispatchCommand: async () => ({}),
      launchThread: async () => ({}),
    });

    let syncedCount = 0;
    const server = createCompanionHttpServer({
      getConfig: () => config,
      setConfig: (next) => {
        config = next;
      },
      onConfigUpdated: (next) => {
        syncedCount += 1;
        t3Pool.syncServers(next.servers);
      },
      configPath,
      t3Pool,
      ntfy,
      memory,
      dream,
      routing,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const healthAnon = await fetch(`${baseUrl}/health`);
      assert.equal(healthAnon.status, 200);
      const healthAnonBody = (await healthAnon.json()) as Record<string, unknown>;
      assert.equal(healthAnonBody.ok, true);
      assert.equal(healthAnonBody.authRequired, true);
      assert.equal("t3" in healthAnonBody, false);

      const unauthConfig = await fetch(`${baseUrl}/api/config`);
      assert.equal(unauthConfig.status, 401);
      assert.equal(unauthConfig.headers.get("access-control-allow-origin"), "*");

      const originlessPreflight = await fetch(`${baseUrl}/api/config`, { method: "OPTIONS" });
      assert.equal(originlessPreflight.status, 204);
      assert.equal(await originlessPreflight.text(), "");
      assert.equal(originlessPreflight.headers.get("access-control-allow-origin"), "*");
      assert.match(
        originlessPreflight.headers.get("access-control-allow-headers") ?? "",
        /authorization/i,
      );
      assert.equal(
        originlessPreflight.headers.get("access-control-allow-private-network"),
        "true",
      );

      const evilRes = await fetch(`${baseUrl}/health`, {
        headers: { origin: "https://evil.example" },
      });
      assert.equal(evilRes.status, 403);
      assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

      const preflight = await fetch(`${baseUrl}/api/config`, {
        method: "OPTIONS",
        headers: {
          origin: "t3code://app",
          "access-control-request-private-network": "true",
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(await preflight.text(), "");
      assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /authorization/i);
      assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");

      const tsPreflight = await fetch(`${baseUrl}/api/config`, {
        method: "OPTIONS",
        headers: {
          origin: "https://ushy-pc.hamster-danio.ts.net",
        },
      });
      assert.equal(tsPreflight.status, 204);
      assert.equal(
        tsPreflight.headers.get("access-control-allow-origin"),
        "https://ushy-pc.hamster-danio.ts.net",
      );
      assert.equal(tsPreflight.headers.get("access-control-allow-private-network"), "true");

      const authHeaders = {
        authorization: "Bearer test-api-token-123",
        "content-type": "application/json",
      };

      const healthAuth = await fetch(`${baseUrl}/health`, { headers: authHeaders });
      const healthAuthBody = (await healthAuth.json()) as { t3?: { servers?: unknown[] } };
      assert.equal(healthAuthBody.t3?.servers?.length, 1);

      const patchRes = await fetch(`${baseUrl}/api/config`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          servers: [
            { id: "home", label: "Homeserver Renamed", serverUrl: "", enabled: true },
            {
              id: "pi",
              label: "Raspberry Pi",
              serverUrl: "http://100.117.219.96:3773",
              t3Token: "pi-secret",
              enabled: true,
            },
          ],
        }),
      });
      assert.equal(patchRes.status, 200);
      const patchBody = (await patchRes.json()) as {
        config: {
          hasApiToken: boolean;
          servers: Array<{ id: string; label: string; hasT3Token: boolean }>;
        };
        t3: { servers: Array<{ id: string }> };
      };
      assert.equal(syncedCount, 1);
      assert.equal(patchBody.config.hasApiToken, true);
      assert.equal(config.servers[0]?.t3Token, "super-secret-t3-token");
      assert.equal(patchBody.config.servers[0]?.label, "Homeserver Renamed");
      assert.equal(patchBody.config.servers[0]?.hasT3Token, true);
      assert.equal(patchBody.config.servers[1]?.id, "pi");
      assert.equal(patchBody.config.servers[1]?.hasT3Token, true);
      assert.equal(patchBody.t3.servers.length, 2);
    } finally {
      ntfy.dispose();
      t3Pool.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
