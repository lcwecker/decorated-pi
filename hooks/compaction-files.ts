/** Supplement pi's read/write/edit lists with edits made by decorated-pi and
 *  with nested calls whose arguments pi dropped from the transcript. */
import { resolve } from "node:path";
import { getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, SessionBeforeCompactEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";

const NESTED_EDITS = "decorated-pi.nested-edits";

interface FileTouches {
  read: string[];
  modified: string[];
}

const NO_TOUCHES: FileTouches = { read: [], modified: [] };

function isPath(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function touchedFiles(name: string, input: Record<string, unknown> | undefined, details: unknown): FileTouches {
  if (name === "read") {
    return isPath(input?.path) ? { read: [input.path], modified: [] } : NO_TOUCHES;
  }
  if (name === "write" || name === "edit" || name === "patch") {
    return isPath(input?.path) ? { read: [], modified: [input.path] } : NO_TOUCHES;
  }
  if (name !== "lsp_rename" || input?.preview) return NO_TOUCHES;

  // An applied rename reports only rows it wrote, including the written
  // prefix of a partial failure. A preview reports proposed rows instead.
  const rename = details as { preview?: boolean; changes?: { file: string }[] } | undefined;
  if (rename?.preview || !Array.isArray(rename?.changes)) return NO_TOUCHES;
  const modified = [...new Set(rename.changes.map(row => row?.file).filter(isPath))];
  return { read: [], modified };
}

/** Pi omits nested results and may drop large arguments. Keep just the
 *  touched paths, on the same branch as the script that made the calls. */
export function recordNestedEdits(event: ToolResultEvent, pi: ExtensionAPI): void {
  const { parentToolCallId, toolName, input, details, isError } = event;
  if (!parentToolCallId || isError) return;
  const { read, modified } = touchedFiles(toolName, input, details);
  if (read.length === 0 && modified.length === 0) return;
  const data: { parentToolCallId: string; readFiles?: string[]; modifiedFiles?: string[] } = { parentToolCallId };
  if (read.length) data.readFiles = read;
  if (modified.length) data.modifiedFiles = modified;
  pi.appendEntry(NESTED_EDITS, data);
}

/** Nested calls get `<caller>/<n>` ids. Walk back up the id chain to the
 *  model-issued call whose tool result is in the summarized messages. */
function hasSummarizedCall(id: string, summarized: Set<string>): boolean {
  let current = id;
  for (;;) {
    if (summarized.has(current)) return true;
    const parent = current.replace(/\/\d+$/, "");
    if (parent === current) return false;
    current = parent;
  }
}

function addPaths(target: Set<string>, paths: unknown): void {
  if (!Array.isArray(paths)) return;
  for (const file of paths) {
    if (isPath(file)) target.add(file);
  }
}

export function supplementFileOps(
  { preparation, branchEntries = [] }: SessionBeforeCompactEvent,
  cwd = process.cwd(),
): void {
  const { fileOps, messagesToSummarize, turnPrefixMessages } = preparation;

  // Pi carries forward its own lists only. A summary from this extension
  // has the same details shape, but is marked fromHook.
  const previous = getLatestCompactionEntry(branchEntries);
  if (previous?.fromHook) {
    const lists = previous.details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
    addPaths(fileOps.read, lists?.readFiles);
    addPaths(fileOps.edited, lists?.modifiedFiles);
  }

  const calls = new Map<string, Record<string, unknown>>();
  const summarized = new Set<string>();
  for (const message of [...messagesToSummarize, ...turnPrefixMessages]) {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall" && (block.name === "patch" || block.name === "lsp_rename")) {
          calls.set(block.id, block.arguments);
        }
      }
    }
    if (message.role !== "toolResult") continue;
    summarized.add(message.toolCallId);
    if (!message.isError) {
      const { read, modified } = touchedFiles(message.toolName, calls.get(message.toolCallId), message.details);
      addPaths(fileOps.read, read);
      addPaths(fileOps.edited, modified);
    }
    // Sessions written before the custom entries existed still carry the
    // arguments of small nested calls on the parent result.
    for (const call of message.nestedCalls?.calls ?? []) {
      if (call.status !== "ok" || !isPath(call.arguments?.path)) continue;
      if (call.name === "read") fileOps.read.add(call.arguments.path);
      else if (call.name === "write" || call.name === "edit" || call.name === "patch") {
        fileOps.edited.add(call.arguments.path);
      }
    }
  }

  // Keep writes from a still-verbatim tail out of the summary. A script
  // can fail after a successful write, so match even failed parent results.
  for (const entry of branchEntries) {
    if (entry.type !== "custom" || entry.customType !== NESTED_EDITS) continue;
    const data = entry.data as {
      parentToolCallId?: unknown;
      readFiles?: unknown;
      modifiedFiles?: unknown;
    } | undefined;
    if (typeof data?.parentToolCallId !== "string") continue;
    if (!hasSummarizedCall(data.parentToolCallId, summarized)) continue;
    addPaths(fileOps.read, data.readFiles);
    addPaths(fileOps.edited, data.modifiedFiles);
  }

  // LSP uses absolute paths; a read or patch may name the same file
  // relatively. Use one spelling so pi can exclude modified files from reads.
  const names = new Map<string, string>();
  for (const files of [fileOps.read, fileOps.written, fileOps.edited]) {
    for (const file of files) {
      const absolute = resolve(cwd, file);
      const name = names.get(absolute);
      if (name === undefined) names.set(absolute, file);
      else if (name !== file) {
        files.delete(file);
        files.add(name);
      }
    }
  }
}
