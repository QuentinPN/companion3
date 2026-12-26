import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { openCompanionDb } from "../src/db.ts";
import { MemoryCaptureWorker, MemoryService } from "../src/modules/memory.ts";

describe("memory module", () => {
  it("supports CRUD, FTS5 search, revisions, undo, and forget", () => {
    const db = openCompanionDb(":memory:");
    try {
      const memory = new MemoryService(db);
      const created = memory.save({
        scope: "project",
        projectId: "p1",
        title: "Use SQLite FTS5",
        body: "Store notes locally with built-in node:sqlite.",
      });
      assert.equal(created.revision, 1);

      const updated = memory.save({
        id: created.id,
        scope: "project",
        projectId: "p1",
        title: "Use SQLite FTS5 WAL",
        body: "Enable WAL mode for concurrent reads.",
      });
      assert.equal(updated.revision, 2);
      assert.equal(memory.history(created.id).length, 2);

      const results = memory.list({ query: "concurrent" });
      assert.equal(results.length, 1);
      assert.equal(results[0]?.id, created.id);

      const undone = memory.undo(created.id);
      assert.equal(undone.action, "restored");
      assert.equal(undone.record?.title, "Use SQLite FTS5");

      const removed = memory.undo(created.id);
      assert.equal(removed.action, "deleted");
      assert.equal(memory.get(created.id), null);
    } finally {
      db.close();
    }
  });

  it("flags stale code citations and bounds brief size", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "c3-comp-mem-"));
    const filePath = path.join(tmpDir, "app.ts");
    fs.writeFileSync(filePath, "export const value = 1;\nexport const other = 2;\n");

    const db = openCompanionDb(":memory:");
    try {
      const memory = new MemoryService(db);
      const valid = memory.save({
        scope: "project",
        projectId: "p1",
        title: "Valid cite",
        body: "Keep value constant.",
        citations: [{ path: "app.ts", startLine: 1, snippet: "value = 1" }],
      });
      const stale = memory.save({
        scope: "project",
        projectId: "p1",
        title: "Stale cite",
        body: "Old line 99.",
        citations: [{ path: "app.ts", startLine: 99 }],
      });

      const brief = memory.buildBrief({ projectId: "p1", workspaceRoot: tmpDir, maxBytes: 400 });
      assert.match(brief, /Valid cite/);
      assert.doesNotMatch(brief, /Stale cite/);
      assert.equal(memory.get(valid.id)?.status, "active");
      assert.equal(memory.get(stale.id)?.status, "code_changed");
      assert.ok(Buffer.byteLength(brief, "utf8") <= 400);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("auto-capture verifies verbatim user quotes and skips daemon and subagent threads", async () => {
    const db = openCompanionDb(":memory:");
    try {
      const memory = new MemoryService(db);
      const worker = new MemoryCaptureWorker({
        db,
        memory,
        getConfig: () => ({
          enabled: true,
          autoCapture: true,
          captureCommand: "fake-cmd",
          maxBriefBytes: 6000,
        }),
        getProjection: async (threadId) => ({
          thread: {
            id: threadId,
            projectId: "p1",
            title: "Thread",
            lineage: { relationshipToParent: threadId === "t-subagent" ? "subagent" : null },
          },
          messages: [
            { id: "m1", role: "user", text: "Always use French for UI replies." },
            { id: "m2", role: "assistant", text: "Understood." },
          ],
        }),
        runner: async () =>
          JSON.stringify([
            { title: "French UI", body: "Reply in French.", quote: "Always use French for UI replies" },
            { title: "Hallucinated", body: "Nope", quote: "Never existed anywhere" },
          ]),
      });

      const saved = await worker.captureRun({ runId: "run-1", threadId: "t1", projectId: "p1" });
      assert.equal(saved.length, 1);
      assert.equal(saved[0]?.title, "French UI");
      assert.equal(saved[0]?.sourceKind, "auto");

      memory.recordDaemonThread("t-daemon");
      const skipped = await worker.captureRun({ runId: "run-2", threadId: "t-daemon", projectId: "p1" });
      assert.equal(skipped.length, 0);

      const subagent = await worker.captureRun({ runId: "run-3", threadId: "t-subagent", projectId: "p1" });
      assert.equal(subagent.length, 0);
    } finally {
      db.close();
    }
  });
});
