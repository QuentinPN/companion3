import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { resolveT3StatePath } from "../src/config.ts";
import {
  applyShellStreamItem,
  encodeRpcAck,
  normalizeRpcFrames,
} from "../src/t3Client.ts";
import type { T3ProjectShell, T3ThreadShell } from "../src/types.ts";

describe("t3Client protocol helpers", () => {
  it("normalizes both single-object and array Effect RPC frames", () => {
    const single = normalizeRpcFrames('{"_tag":"Pong"}');
    assert.equal(single.length, 1);
    assert.equal(single[0]?._tag, "Pong");

    const batch = normalizeRpcFrames('[{"_tag":"Chunk","requestId":"1","values":[{}]},{"_tag":"Exit","requestId":"2","exit":{"_tag":"Success","value":42}}]');
    assert.equal(batch.length, 2);
    assert.equal(batch[0]?._tag, "Chunk");
    assert.equal(batch[1]?.exit?.value, 42);
    assert.equal(encodeRpcAck("1"), '{"_tag":"Ack","requestId":"1"}');
  });

  it("applies shell snapshot, thread.updated, thread.patched, and removals", () => {
    const projects = new Map<string, T3ProjectShell>();
    const threads = new Map<string, T3ThreadShell>();

    applyShellStreamItem(projects, threads, {
      kind: "snapshot",
      snapshot: {
        projects: [{ id: "p1", title: "Demo", workspaceRoot: "/demo" }],
        threads: [{ id: "t1", projectId: "p1", title: "Initial", status: "idle" }],
      },
    });
    assert.equal(projects.size, 1);
    assert.equal(threads.get("t1")?.title, "Initial");

    applyShellStreamItem(projects, threads, {
      kind: "snapshot",
      resolvedRepositoryIdentityRoots: ["/demo"],
      snapshot: {
        projects: [{ id: "p1", title: "Demo Enriched", workspaceRoot: "/demo" }],
        threads: [],
      },
    });
    assert.equal(projects.size, 1);
    assert.equal(projects.get("p1")?.title, "Demo Enriched");
    assert.equal(threads.size, 1);
    assert.equal(threads.get("t1")?.title, "Initial");

    const patched = applyShellStreamItem(projects, threads, {
      kind: "thread.patched",
      location: "active",
      threadId: "t1",
      patch: { status: "running" },
    });
    assert.equal(patched.length, 1);
    assert.equal(patched[0]?.previous?.status, "idle");
    assert.equal(patched[0]?.next.status, "running");

    applyShellStreamItem(projects, threads, {
      kind: "thread.removed",
      location: "active",
      threadId: "t1",
    });
    assert.equal(threads.size, 0);
  });

  it("defaults runtime state discovery to server-runtime.json", () => {
    const previous = process.env.COMPANION3_SERVER_STATE;
    delete process.env.COMPANION3_SERVER_STATE;
    try {
      assert.equal(resolveT3StatePath().endsWith("server-runtime.json"), true);
    } finally {
      if (previous !== undefined) process.env.COMPANION3_SERVER_STATE = previous;
    }
  });
});
