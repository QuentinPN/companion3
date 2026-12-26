import * as crypto from "node:crypto";

import type { T3ModelSelection, T3ThreadLaunchInput } from "./types.ts";

const MAX_TITLE_LENGTH = 80;

export function newCommandId(): string {
  return `cmd_${crypto.randomUUID()}`;
}

function titleFromPrompt(prompt: string): string {
  const firstLine = prompt.trim().split("\n", 1)[0]!.trim();
  if (firstLine.length === 0) return "Companion3 task";
  if (firstLine.length <= MAX_TITLE_LENGTH) return firstLine;
  return `${firstLine.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
}

export function buildThreadLaunch(input: {
  projectId: string;
  prompt: string;
  title?: string;
  modelSelection: T3ModelSelection;
  runtimeMode?: string;
  interactionMode?: string;
  worktree?: boolean;
}): T3ThreadLaunchInput {
  return {
    commandId: newCommandId(),
    projectId: input.projectId,
    title: titleFromPrompt(input.title?.trim() || input.prompt),
    modelSelection: input.modelSelection,
    runtimeMode: input.runtimeMode ?? "approval-required",
    interactionMode: input.interactionMode ?? "default",
    workspaceStrategy: input.worktree ? { type: "worktree", baseRef: "HEAD" } : { type: "root" },
    initialMessage: { text: input.prompt, attachments: [] },
  };
}
