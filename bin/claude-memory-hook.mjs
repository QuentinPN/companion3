#!/usr/bin/env node
// Optional Claude Code UserPromptSubmit hook: injects Companion3 (C3) memory brief silently.
const threadId = process.env.T3CODE_THREAD_ID?.trim() ?? "";
const baseUrl = (process.env.COMPANION3_URL ?? "http://127.0.0.1:47831").replace(/\/+$/, "");
const apiToken = process.env.COMPANION3_API_TOKEN?.trim() ?? "";

if (threadId) {
  try {
    const url = `${baseUrl}/api/memories/brief?threadId=${encodeURIComponent(threadId)}`;
    const response = await fetch(url, {
      headers: apiToken ? { authorization: `Bearer ${apiToken}` } : undefined,
      signal: AbortSignal.timeout(500),
    });
    if (response.ok) {
      const data = await response.json();
      if (data && typeof data.brief === "string" && data.brief.trim().length > 0) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "UserPromptSubmit",
              additionalContext: data.brief.trim(),
            },
          }),
        );
      }
    }
  } catch {
    // Fail open silently when daemon is stopped or unreachable.
  }
}
