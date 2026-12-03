/**
 * Source style — one indentation unit, two spaces, across the whole pack.
 *
 * The repo ships no formatter, so this spec is the mechanical gate: no tabs,
 * every code line indented by an even number of spaces, and the smallest
 * non-zero indent in a file is exactly 2 (which is what catches a file that
 * drifted to a four-space unit — its top level would report 4).
 *
 * Block-comment bodies are exempt. ` * text` carries a single leading space by
 * convention, and its column belongs to the comment, not to the code.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Directories that hold generated code or other people's sources. */
const SKIP_DIRS = new Set(["node_modules", ".git", "coverage", "dist"]);

function sourceFiles(dir = ROOT, into: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }
      sourceFiles(path.join(dir, entry.name), into);
    } else if (entry.name.endsWith(".ts")) {
      into.push(path.relative(ROOT, path.join(dir, entry.name)));
    }
  }
  return into;
}

/** Indentation of every line that holds code, with comment bodies removed. */
function codeIndents(source: string): Array<{ line: number; indent: number }> {
  const found: Array<{ line: number; indent: number }> = [];
  let inComment = false;

  source.split("\n").forEach((text, index) => {
    const trimmed = text.trim();
    if (inComment) {
      if (trimmed.includes("*/")) {
        inComment = false;
      }
      return;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) {
        inComment = true;
      }
      return;
    }
    if (trimmed.startsWith("*") || trimmed.length === 0) {
      return;
    }
    found.push({ line: index + 1, indent: /^( +)/.exec(text)?.[1].length ?? 0 });
  });

  return found;
}

const files = sourceFiles();

function read(file: string): string {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

describe("source style", () => {
  it("scans the pack's own sources", () => {
    expect(files).toContain("index.ts");
    expect(files).toContain("test/source-style.test.ts");
    expect(files.length).toBeGreaterThan(50);
  });

  it("never indents with tabs", () => {
    const offenders = files.filter((file) => read(file).includes("\t"));
    expect(offenders).toEqual([]);
  });

  it("indents by one unit of two spaces", () => {
    const offenders: string[] = [];

    for (const file of files) {
      const indents = codeIndents(read(file));
      const nested = indents.filter((entry) => entry.indent > 0);
      if (nested.length === 0) {
        continue;
      }
      const smallest = Math.min(...nested.map((entry) => entry.indent));
      if (smallest !== 2) {
        offenders.push(`${file}: smallest indent is ${smallest}, expected 2`);
      }
      for (const { line, indent } of indents) {
        if (indent % 2 !== 0) {
          offenders.push(`${file}:${line}: indent ${indent} is not a multiple of 2`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
