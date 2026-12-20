import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { openCompanionDb } from "../src/db.ts";
import { handleMcpRequest } from "../src/mcpServer.ts";
import { MemoryService } from "../src/modules/memory.ts";

describe("mcpServer", () => {
  it("handles initialize, tools/list, and SQLite fallback for memory search", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "c3-comp-mcp-"));
    const dbPath = path.join(tmpDir, "companion3.sqlite");
    const db = openCompanionDb(dbPath);
    try {
      const memory = new MemoryService(db);
      memory.save({ scope: "main", title: "Keep minimal", body: "Avoid unnecessary forks." });
      db.close();

      const opts = { baseUrl: "http://127.0.0.1:1", dbPath, maxBriefBytes: 6000, threadId: "t-1" };
      const init = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, opts);
      assert.ok(init && "result" in init);

      const list = (await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, opts)) as {
        result: { tools: Array<{ name: string }> };
      };
      assert.ok(list.result.tools.some((tool) => tool.name === "c3_delegate_routed"));
      assert.ok(list.result.tools.some((tool) => tool.name === "c3_memory_brief"));

      const search = (await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "c3_memory_search", arguments: { query: "minimal" } },
        },
        opts,
      )) as { result: { content: Array<{ text: string }> } };
      assert.match(search.result.content[0]!.text, /Keep minimal/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
