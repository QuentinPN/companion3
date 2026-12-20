import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { defaultConfig } from "../src/config.ts";
import { escalatePool, pickModelFromProviders } from "../src/modules/routing.ts";
import type { T3Provider } from "../src/types.ts";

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
});
