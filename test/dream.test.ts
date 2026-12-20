import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { openCompanionDb } from "../src/db.ts";
import { DreamService } from "../src/modules/dream.ts";
import { MemoryService } from "../src/modules/memory.ts";

describe("dream module", () => {
  it("respects run count, quiet minutes, and cooldown eligibility", async () => {
    let clock = Date.parse("2026-12-20T12:00:00.000Z");
    const db = openCompanionDb(":memory:");
    try {
      const memory = new MemoryService(db);
      const dream = new DreamService({
        db,
        memory,
        nowMs: () => clock,
        getConfig: () => ({
          enabled: true,
          autoSchedule: true,
          minRuns: 3,
          quietMinutes: 30,
          cooldownHours: 24,
          reviewerCommand: "fake-reviewer",
        }),
        listThreads: () => [{ id: "t1", projectId: "p1", title: "Work" }],
        getProjection: async () => ({
          messages: [{ id: "m1", role: "user", text: "Keep commits atomic." }],
        }),
        launchEditBranch: async () => "branch-thread-1",
        runner: async () =>
          JSON.stringify({
            summary: "Found 2 proposals",
            proposals: [
              { action: "add", title: "Atomic commits", body: "Keep each commit focused.", rationale: "User stated it." },
              { action: "edit_file", targetFile: "AGENTS.md", title: "Document rule", body: "Add commit rule.", rationale: "Share rule." },
            ],
          }),
      });

      dream.recordCompletedRun("p1");
      dream.recordCompletedRun("p1");
      assert.equal(dream.isScopeEligible("project", "p1"), false);
      dream.recordCompletedRun("p1");
      assert.equal(dream.isScopeEligible("project", "p1"), false);
      clock += 31 * 60_000;
      assert.equal(dream.isScopeEligible("project", "p1"), true);

      const review = await dream.startReview({ scope: "project", projectId: "p1" });
      assert.equal(review.status, "completed");
      assert.equal(review.proposals.length, 2);
      assert.equal(dream.isScopeEligible("project", "p1"), false);

      const addProp = review.proposals.find((p) => p.action === "add")!;
      const accepted = await dream.decideProposal(addProp.id, "accept");
      assert.equal(accepted?.status, "accepted");
      assert.ok(accepted?.appliedMemoryId);
      assert.equal(memory.list({ scope: "project", projectId: "p1" }).length, 1);

      const undone = await dream.decideProposal(addProp.id, "undo");
      assert.equal(undone?.status, "undone");
      assert.equal(memory.list({ scope: "project", projectId: "p1" }).length, 0);

      const fileProp = review.proposals.find((p) => p.action === "edit_file")!;
      const fileAccepted = await dream.decideProposal(fileProp.id, "accept");
      assert.equal(fileAccepted?.branchThreadId, "branch-thread-1");
    } finally {
      db.close();
    }
  });
});
