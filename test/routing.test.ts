import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { openCompanionDb } from "../src/db.ts";
import { escalatePool, pickModelFromProviders, RoutingService } from "../src/modules/routing.ts";
import type {
  T3DelegatedTaskRequest,
  T3Provider,
  T3ThreadLaunchInput,
  T3ThreadProjection,
} from "../src/types.ts";

describe("routing module", () => {
  const providers: T3Provider[] = [
    {
      instanceId: "claude-sub",
      status: "ready",
      billingMode: "subscription",
      models: [{ slug: "claude-sonnet-5-5" }, { slug: "claude-haiku-5-5" }],
      usageLimits: {
        checkedAt: "2026-12-20T12:00:00.000Z",
        windows: [{ id: "w1", kind: "weekly", label: "Weekly", usedPercent: 95 }],
      },
    },
    {
      instanceId: "codex-sub",
      status: "ready",
      billingMode: "subscription",
      models: [{ slug: "gpt-6.2-sol" }],
      usageLimits: {
        checkedAt: "2026-12-20T12:00:00.000Z",
        windows: [{ id: "w1", kind: "weekly", label: "Weekly", usedPercent: 25 }],
      },
    },
    {
      instanceId: "claude-api",
      status: "ready",
      billingMode: "api_key",
      models: [{ slug: "claude-sonnet-5-5" }],
    },
  ];

  it("skips low-allowance accounts and blocks pay-per-token unless allowed", () => {
    const config = defaultConfig().routing;
    const pick = pickModelFromProviders({ config, providers, pool: "build", attempt: 1 });
    assert.ok(pick);
    assert.equal(pick.providerInstanceId, "codex-sub");
    assert.equal(pick.model, "gpt-6.2-sol");
    assert.equal(pick.tightestRemainingPct, 75);
  });

  it("escalates quick -> build -> plan after 2 failures", () => {
    assert.deepEqual(escalatePool("quick", 2), { pool: "quick", escalatedFrom: null });
    assert.deepEqual(escalatePool("quick", 3), { pool: "build", escalatedFrom: "quick" });
    assert.deepEqual(escalatePool("build", 3), { pool: "plan", escalatedFrom: "build" });
  });

  it("allows pay-per-token only when explicitly enabled for the pool", () => {
    const config = defaultConfig().routing;
    config.allowPayPerToken.plan = true;
    const paidOnly = providers.filter((p) => p.instanceId === "claude-api");
    const blocked = pickModelFromProviders({ config, providers: paidOnly, pool: "build" });
    assert.equal(blocked, null);
    const allowed = pickModelFromProviders({ config, providers: paidOnly, pool: "plan" });
    assert.equal(allowed?.providerInstanceId, "claude-api");
    assert.equal(allowed?.tier, "pay_per_token");
  });

  describe("requests sent to T3 Code", () => {
    // Field names come from OrchestrationV2ThreadLaunchInput and OrchestrationV2Command.
    async function dispatch(runs: T3ThreadProjection["runs"]) {
      const launches: T3ThreadLaunchInput[] = [];
      const commands: T3DelegatedTaskRequest[] = [];
      const db = openCompanionDb(":memory:");
      try {
        const routing = new RoutingService({
          db,
          getConfig: () => defaultConfig().routing,
          getProviders: () => providers,
          getProjection: async () => ({
            thread: {
              id: "parent",
              projectId: "p1",
              title: "Parent",
              runtimeMode: "full-access",
              interactionMode: "plan",
            },
            runs,
          }),
          dispatchCommand: async (command) => commands.push(command),
          launchThread: async (input) => launches.push(input),
        });
        await routing.dispatchRoutedTask({
          parentThreadId: "parent",
          projectId: "p1",
          task: "Fix the login\nDetails",
          pool: "build",
        });
      } finally {
        db.close();
      }
      return { launches, commands };
    }

    it("delegates from the parent's active run", async () => {
      const { launches, commands } = await dispatch([
        { id: "r1", status: "completed", rootNodeId: "n1" },
        { id: "r2", status: "running", rootNodeId: "n2" },
        { id: "r3", status: "queued", rootNodeId: null },
      ]);
      assert.equal(launches.length, 0);
      assert.equal(commands.length, 1);
      const { commandId, ...command } = commands[0]!;
      assert.ok(commandId);
      assert.deepEqual(command, {
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        parentThreadId: "parent",
        parentRunId: "r2",
        parentNodeId: "n2",
        task: "Fix the login\nDetails",
        modelSelection: { instanceId: "codex-sub", model: "gpt-6.2-sol" },
        runtimeMode: "full-access",
        interactionMode: "plan",
      });
    });

    it("launches a thread when the parent has no active run", async () => {
      const { launches, commands } = await dispatch([
        { id: "r1", status: "completed", rootNodeId: "n1" },
      ]);
      assert.equal(commands.length, 0);
      assert.equal(launches.length, 1);
      const { commandId, ...launch } = launches[0]!;
      assert.ok(commandId);
      assert.deepEqual(launch, {
        projectId: "p1",
        title: "Fix the login",
        modelSelection: { instanceId: "codex-sub", model: "gpt-6.2-sol" },
        runtimeMode: "full-access",
        interactionMode: "plan",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: "Fix the login\nDetails", attachments: [] },
      });
    });
  });
});
