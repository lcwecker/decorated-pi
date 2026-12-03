/**
 * LSP guidance — the prompt section naming the servers this project can use.
 *
 * The section is the model's only cheap way to know where `lsp_*` will work:
 * without it, a call on a language with no server costs a turn to discover.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const whichState = vi.hoisted(() => ({
  impl: ((_name: string) => null) as (name: string) => string | null,
  calls: 0,
}));
vi.mock("../utils/which.js", () => ({
  which: (name: string) => {
    whichState.calls += 1;
    return whichState.impl(name);
  },
}));

import { buildLspGuidance, createLspGuidanceModule, LSP_GUIDANCE_SECTION } from "../hooks/lsp-guidance.js";

let root: string;

function onPath(...names: string[]): void {
  whichState.impl = (name) => (names.includes(name) ? `/opt/bin/${name}` : null);
}

function write(relative: string): void {
  const full = join(root, relative);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, "x");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lsp-guidance-"));
  whichState.impl = () => null;
  whichState.calls = 0;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("buildLspGuidance", () => {
  it("lists the languages this project can be served for", () => {
    onPath("clangd", "ty");
    write("src/main.c");
    write("tools/deploy.py");

    const text = buildLspGuidance(root);

    expect(text).toContain("### Language servers");
    expect(text).toContain("- Supported languages: c, python.");
    // The server binary is an implementation detail the model never acts on.
    expect(text).not.toContain("clangd");
    expect(text).not.toContain("/opt/bin");
  });

  it("names typescript without a suffix", () => {
    write("index.ts");
    expect(buildLspGuidance(root)).toContain("- Supported languages: typescript.");
  });

  it("lists both languages of a shared server", () => {
    onPath("clangd");
    write("a.c");
    write("b.cpp");
    expect(buildLspGuidance(root)).toContain("- Supported languages: c, cpp.");
  });

  it("tells the model to reach for the lsp tools on a single file", () => {
    write("index.ts");
    const text = buildLspGuidance(root);
    expect(text).toContain("use the lsp_* tools first when working on a single file");
    expect(text).toContain("renaming a symbol");
    expect(text).toContain("finding every reference and call site");
    // The rename rule names what it replaces: patch, sed, a python script.
    expect(text).toContain("use lsp_rename instead of patch, sed or a python script");
  });

  it("says nothing about a language it cannot serve", () => {
    write("index.ts");
    write("README.md");
    const text = buildLspGuidance(root);
    expect(text).not.toContain("markdown");
    expect(text).not.toContain("No language server");
  });

  it("says nothing when no language in the project has a server", () => {
    write("README.md");
    write("notes.txt");
    expect(buildLspGuidance(root)).toBeUndefined();
  });

  it("walks the project once per build", () => {
    onPath("clangd");
    write("a.c");
    write("b.c");
    const before = whichState.calls;
    buildLspGuidance(root);
    expect(whichState.calls - before).toBeLessThanOrEqual(1);
  });
});

describe("createLspGuidanceModule", () => {
  const context = () => ({ cwd: root }) as any;

  it("adds the section on the first turn", () => {
    onPath("clangd");
    write("a.c");
    const module = createLspGuidanceModule();
    const options: { sections: Record<string, string> } = { sections: {} };

    module.hooks.before_agent_start![0]!({ systemPromptOptions: options } as any, context(), {} as any);

    expect(options.sections[LSP_GUIDANCE_SECTION]).toContain("Supported languages: c.");
  });

  it("caches the text for the session", () => {
    onPath("clangd");
    write("a.c");
    const module = createLspGuidanceModule();
    const first: { sections: Record<string, string> } = { sections: {} };
    module.hooks.before_agent_start![0]!({ systemPromptOptions: first } as any, context(), {} as any);
    const callsAfterFirst = whichState.calls;

    const second: { sections: Record<string, string> } = { sections: {} };
    module.hooks.before_agent_start![0]!({ systemPromptOptions: second } as any, context(), {} as any);

    expect(second.sections[LSP_GUIDANCE_SECTION]).toBe(first.sections[LSP_GUIDANCE_SECTION]);
    expect(whichState.calls).toBe(callsAfterFirst);
  });

  it("scans again for a different cwd", () => {
    write("a.c");
    const module = createLspGuidanceModule();
    module.hooks.before_agent_start![0]!({ systemPromptOptions: { sections: {} } } as any, context(), {} as any);

    const other = mkdtempSync(join(tmpdir(), "lsp-guidance-2-"));
    try {
      mkdirSync(join(other, "x"));
      writeFileSync(join(other, "x/y.md"), "x");
      const options: { sections: Record<string, string> } = { sections: {} };
      module.hooks.before_agent_start![0]!(
        { systemPromptOptions: options } as any,
        { cwd: other } as any,
        {} as any,
      );
      expect(options.sections[LSP_GUIDANCE_SECTION]).toBeUndefined();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("forgets the cache when a session starts", () => {
    onPath("clangd");
    write("a.c");
    const module = createLspGuidanceModule();
    module.hooks.before_agent_start![0]!({ systemPromptOptions: { sections: {} } } as any, context(), {} as any);
    const callsBefore = whichState.calls;

    module.hooks.session_start![0]!({} as any, context(), {} as any);
    module.hooks.before_agent_start![0]!({ systemPromptOptions: { sections: {} } } as any, context(), {} as any);

    expect(whichState.calls).toBeGreaterThan(callsBefore);
  });

  it("leaves the prompt alone when there is nothing to report", () => {
    const module = createLspGuidanceModule();
    const options: { sections: Record<string, string> } = { sections: {} };
    module.hooks.before_agent_start![0]!({ systemPromptOptions: options } as any, context(), {} as any);
    expect(options.sections[LSP_GUIDANCE_SECTION]).toBeUndefined();
  });
});
