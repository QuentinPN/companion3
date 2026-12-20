import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { openCompanionDb } from "../src/db.ts";
import {
  NtfyModule,
  buildNtfyMessage,
  deriveThreadPhase,
  phaseChangeAlerts,
} from "../src/modules/ntfy.ts";
import type { T3ThreadShell } from "../src/types.ts";

function makeThread(overrides: Partial<T3ThreadShell> = {}): T3ThreadShell {
  return {
    id: "thread-1",
    projectId: "proj-1",
    title: "Fix login",
    status: "idle",
    ...overrides,
  };
}

describe("ntfy module", () => {
  it("suppresses archived, deleted, snoozed, quiet, stopped, and background-held completions", () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    assert.equal(deriveThreadPhase(makeThread({ archivedAt: "2026-12-20T11:00:00.000Z" }), now), null);
    assert.equal(deriveThreadPhase(makeThread({ deletedAt: "2026-12-20T11:00:00.000Z" }), now), null);
    assert.equal(deriveThreadPhase(makeThread({ snoozedUntil: "2026-12-20T13:00:00.000Z" }), now), null);
    assert.equal(
      deriveThreadPhase(makeThread({ latestRunCompletedAt: "2026-12-20T12:00:00.000Z", latestRunQuiet: true }), now),
      "idle",
    );
    assert.equal(
      deriveThreadPhase(makeThread({ latestRunCompletedAt: "2026-12-20T12:00:00.000Z", latestRunStopRequested: true }), now),
      "idle",
    );
    assert.equal(
      deriveThreadPhase(makeThread({ status: "completed", pendingBackgroundTasks: [{ id: "bg-1", kind: "subagent" }] }), now),
      "running",
    );
    assert.equal(
      deriveThreadPhase(makeThread({ status: "completed", pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command" }] }), now),
      "completed",
    );
    assert.equal(
      deriveThreadPhase(makeThread({ status: "completed", pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command", awaited: true }] }), now),
      "running",
    );
    assert.equal(deriveThreadPhase(makeThread({ status: "failed" }), now), "failed");
    assert.equal(deriveThreadPhase(makeThread({ status: "completed", activityRunStatus: "running" }), now), "running");
    assert.equal(deriveThreadPhase(makeThread({ status: "completed", lineage: { relationshipToParent: "subagent" } }), now), null);
    assert.equal(deriveThreadPhase(makeThread({ status: "completed", settledOverride: "settled" }), now), null);
    assert.equal(deriveThreadPhase(makeThread({ status: "completed", delegatedFrom: { threadId: "p1" } }), now), null);
    assert.equal(deriveThreadPhase(makeThread({ status: "failed", settledOverride: "settled" }), now), null);
    assert.equal(deriveThreadPhase(makeThread({ status: "completed", pendingBackgroundTasks: [{ taskId: "t1", kind: "command", needsUserAction: true }] }), now), "waiting_for_input");
  });

  it("enforces startup replay suppression and 2-minute terminal freshness", () => {
    const start = Date.parse("2026-12-20T12:00:00.000Z");
    assert.equal(
      phaseChangeAlerts({
        previousPhase: undefined,
        phase: "waiting_for_approval",
        updatedAtMs: start - 10_000,
        nowMs: start,
        observedSinceMs: start,
      }),
      false,
    );
    assert.equal(
      phaseChangeAlerts({
        previousPhase: undefined,
        phase: "waiting_for_approval",
        updatedAtMs: start + 5_000,
        nowMs: start + 5_000,
        observedSinceMs: start,
      }),
      true,
    );
    assert.equal(
      phaseChangeAlerts({
        previousPhase: "running",
        phase: "completed",
        updatedAtMs: start - 3 * 60_000,
        nowMs: start,
        observedSinceMs: start - 60_000,
      }),
      false,
    );
  });

  it("builds JSON notification payloads with t3code deep links", () => {
    const msg = buildNtfyMessage({
      environmentId: "env/1",
      thread: makeThread({ title: "Déploiement" }),
      projectTitle: "WebApp",
      phase: "waiting_for_approval",
      deepLinkScheme: "t3code",
    });
    assert.equal(msg.title, "Déploiement");
    assert.equal(msg.priority, 4);
    assert.deepEqual(msg.tags, ["warning"]);
    assert.equal(msg.click, "t3code://threads/env%2F1/thread-1");
  });

  it("holds completions and cancels notification if thread resumes running", async () => {
    const sent: unknown[] = [];
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    const module = new NtfyModule({
      getConfig: () => ({
        enabled: true,
        serverUrl: "https://ntfy.example.com",
        topic: "t3",
        token: "secret",
        deepLinkScheme: "t3code",
      }),
      getEnvironmentId: () => "env-1",
      now: () => now,
      observedSinceMs: now - 10_000,
      holdMs: 80,
      fetchFn: (async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    module.handleThreadUpdate(makeThread({ status: "running", activeRunId: "r1" }), { id: "proj-1", title: "App", workspaceRoot: "/tmp" });
    module.handleThreadUpdate(
      makeThread({ status: "idle", activeRunId: null, latestRunCompletedAt: "2026-12-20T12:00:00.000Z" }),
      { id: "proj-1", title: "App", workspaceRoot: "/tmp" },
    );
    module.handleThreadUpdate(makeThread({ status: "running", activeRunId: "r2" }), { id: "proj-1", title: "App", workspaceRoot: "/tmp" });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(sent.length, 0);

    module.handleThreadUpdate(
      makeThread({ status: "idle", activeRunId: null, latestRunCompletedAt: "2026-12-20T12:00:00.000Z" }),
      { id: "proj-1", title: "App", workspaceRoot: "/tmp" },
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(sent.length, 1);
    module.dispose();
  });

  it("sends one ntfy alert only when server version changes after initial observation", async () => {
    const sent: Array<{ title: string; message: string; tags: string[] }> = [];
    const db = openCompanionDb(":memory:");
    try {
      const module = new NtfyModule({
        getConfig: () => ({
          enabled: true,
          serverUrl: "https://ntfy.example.com",
          topic: "c3",
          token: "",
          deepLinkScheme: "t3code",
        }),
        getEnvironmentId: () => "env-1",
        fetchFn: (async (_url, init) => {
          sent.push(JSON.parse(String(init?.body)) as { title: string; message: string; tags: string[] });
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      });

      assert.equal(await module.notifyServerVersion("0.1.17", db), false);
      assert.equal(sent.length, 0);
      assert.equal(await module.notifyServerVersion("0.1.17", db), false);
      assert.equal(sent.length, 0);
      assert.equal(await module.notifyServerVersion("0.1.18", db), true);
      assert.equal(sent.length, 1);
      assert.match(sent[0]!.title, /0\.1\.18/);
      assert.deepEqual(sent[0]!.tags, ["package"]);
      assert.equal(await module.notifyServerVersion("0.1.18", db), false);
      assert.equal(sent.length, 1);

      assert.equal(
        await module.notifyServerVersion("0.1.17", db, { id: "pi", label: "raspberrypi" }),
        false,
      );
      assert.equal(sent.length, 1);
      assert.equal(
        await module.notifyServerVersion("0.1.18", db, { id: "pi", label: "raspberrypi" }),
        true,
      );
      assert.equal(sent.length, 2);
      assert.match(sent[1]!.title, /raspberrypi/);
      assert.match(sent[1]!.title, /0\.1\.18/);
      module.dispose();
    } finally {
      db.close();
    }
  });

  it("isolates thread phase tracking across servers and appends server label in multi-server mode", async () => {
    const sent: Array<{ title: string; message: string; click?: string }> = [];
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    const module = new NtfyModule({
      getConfig: () => ({
        enabled: true,
        serverUrl: "https://ntfy.example.com",
        topic: "c3",
        token: "",
        deepLinkScheme: "t3code",
      }),
      getEnvironmentId: () => "env-default",
      now: () => now,
      observedSinceMs: now - 10_000,
      holdMs: 0,
      fetchFn: (async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as { title: string; message: string; click?: string });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const project = { id: "proj-1", title: "App", workspaceRoot: "/tmp" };
    module.handleThreadUpdate(
      makeThread({ id: "same-id", status: "running", activeRunId: "r1" }),
      project,
      { serverId: "home", serverLabel: "homeserver", environmentId: "env-home", multiServer: true },
    );
    module.handleThreadUpdate(
      makeThread({ id: "same-id", status: "running", activeRunId: "r2" }),
      project,
      { serverId: "pi", serverLabel: "raspberrypi", environmentId: "env-pi", multiServer: true },
    );
    module.handleThreadUpdate(
      makeThread({ id: "same-id", status: "idle", activeRunId: null, latestRunCompletedAt: "2026-12-20T12:00:00.000Z" }),
      project,
      { serverId: "home", serverLabel: "homeserver", environmentId: "env-home", multiServer: true },
    );
    module.handleThreadUpdate(
      makeThread({ id: "same-id", status: "idle", activeRunId: null, latestRunCompletedAt: "2026-12-20T12:00:00.000Z" }),
      project,
      { serverId: "pi", serverLabel: "raspberrypi", environmentId: "env-pi", multiServer: true },
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sent.length, 2);
    assert.match(sent[0]!.message, /App \(homeserver\)/);
    assert.equal(sent[0]!.click, "t3code://threads/env-home/same-id");
    assert.match(sent[1]!.message, /App \(raspberrypi\)/);
    assert.equal(sent[1]!.click, "t3code://threads/env-pi/same-id");
    module.dispose();
  });

  it("seeds initial snapshot phases without alerting and notifies on the next completion transition", async () => {
    const sent: Array<{ title: string }> = [];
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    const module = new NtfyModule({
      getConfig: () => ({
        enabled: true,
        serverUrl: "https://ntfy.example.com",
        topic: "c3",
        token: "",
        deepLinkScheme: "t3code",
      }),
      getEnvironmentId: () => "env-1",
      now: () => now,
      observedSinceMs: now - 10_000,
      holdMs: 0,
      fetchFn: (async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as { title: string });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const project = { id: "proj-1", title: "App", workspaceRoot: "/tmp" };
    module.seedSnapshot(
      [
        makeThread({
          id: "t-seed",
          title: "Seeded",
          status: "completed",
          latestRunCompletedAt: "2026-12-20T11:59:50.000Z",
        }),
      ],
      "home",
    );
    module.handleThreadUpdate(
      makeThread({
        id: "t-seed",
        title: "Seeded",
        status: "completed",
        latestRunCompletedAt: "2026-12-20T11:59:50.000Z",
      }),
      project,
      { serverId: "home", environmentId: "env-1" },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sent.length, 0);

    module.handleThreadUpdate(
      makeThread({ id: "t-seed", title: "Seeded", status: "running", activityRunStatus: "running" }),
      project,
      { serverId: "home", environmentId: "env-1" },
    );
    module.handleThreadUpdate(
      makeThread({
        id: "t-seed",
        title: "Seeded",
        status: "completed",
        activityRunStatus: null,
        latestRunCompletedAt: "2026-12-20T12:00:00.000Z",
      }),
      project,
      { serverId: "home", environmentId: "env-1" },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.title, "Seeded");
    module.dispose();
  });
});
