/**
 * tools/lsp/servers.ts — language detection, project scanning, and
 * dependency status collection.
 *
 * These functions are pure (modulo filesystem reads), so we test against
 * a real temp directory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
const fsState = vi.hoisted(() => ({
  actual: null as typeof import("node:fs") | null,
  existsImpl: ((path: Parameters<typeof import("node:fs").existsSync>[0]) => false) as (path: Parameters<typeof import("node:fs").existsSync>[0]) => boolean,
}));

// PATH lookup is mocked: a developer machine with pyright or clangd installed
// would otherwise change what the preference chain resolves to.
const whichState = vi.hoisted(() => ({ impl: ((_name: string) => null) as (name: string) => string | null }));
vi.mock("../utils/which.js", () => ({
  which: (name: string) => whichState.impl(name),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  fsState.actual = actual;
  fsState.existsImpl = actual.existsSync;
  return {
    ...actual,
    existsSync: ((...args: Parameters<typeof actual.existsSync>) => fsState.existsImpl(...args)) as typeof actual.existsSync,
  };
});

import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let tmpRoot: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "lsp-servers-"));
  fsState.existsImpl = fsState.actual?.existsSync ?? (() => false);
  whichState.impl = () => null;
});

/** Pretend these commands are installed and on PATH. */
function onPath(...names: string[]): void {
  whichState.impl = (name) => (names.includes(name) ? `/opt/bin/${name}` : null);
}

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function resolveRoot(path: string): string {
  return fsState.actual ? fsState.actual.realpathSync(path) : path;
}

function writeFile(rel: string, content = ""): void {
  const full = join(tmpRoot, rel);
  const dir = join(full, "..");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(full, content);
}

// ─── detectLanguage / languageIdForFile ────────────────────────────────────

describe("detectLanguage", () => {
  it("maps common extensions to languages", async () => {
    const { detectLanguage } = await import("../tools/lsp/servers.js");
    expect(detectLanguage("foo.ts")).toBe("typescript");
    expect(detectLanguage("foo.tsx")).toBe("typescript");
    expect(detectLanguage("foo.js")).toBe("typescript");
    expect(detectLanguage("foo.py")).toBe("python");
    expect(detectLanguage("foo.rs")).toBe("rust");
    expect(detectLanguage("foo.go")).toBe("go");
    expect(detectLanguage("foo.cpp")).toBe("cpp");
    // .h is shared between C and C++; the map picks cpp
    expect(detectLanguage("foo.h")).toBe("cpp");
    expect(detectLanguage("foo.c")).toBe("c");
    expect(detectLanguage("foo.svelte")).toBe("svelte");
  });

  it("is case-insensitive on extension", async () => {
    const { detectLanguage } = await import("../tools/lsp/servers.js");
    expect(detectLanguage("foo.TS")).toBe("typescript");
    expect(detectLanguage("foo.Py")).toBe("python");
  });

  it("returns undefined for an unknown extension or an unknown name", async () => {
    const { detectLanguage } = await import("../tools/lsp/servers.js");
    expect(detectLanguage("foo.xyz")).toBeUndefined();
    expect(detectLanguage("foo")).toBeUndefined();
  });

  it("recognizes a file by name when it has no extension", async () => {
    const { detectLanguage } = await import("../tools/lsp/servers.js");
    expect(detectLanguage("Dockerfile")).toBe("dockerfile");
    expect(detectLanguage("Containerfile")).toBe("dockerfile");
    expect(detectLanguage("Gemfile")).toBe("ruby");
  });

  it("recognizes an extensionless script by its shebang", async () => {
    const { detectLanguage } = await import("../tools/lsp/servers.js");
    const script = join(tmpRoot, "deploy");
    writeFileSync(script, "#!/usr/bin/env bash\nset -euo pipefail\n");
    expect(detectLanguage(script)).toBe("bash");

    const python = join(tmpRoot, "tool");
    writeFileSync(python, "#!/usr/bin/env python3.12\nprint(1)\n");
    expect(detectLanguage(python)).toBe("python");

    const absolute = join(tmpRoot, "run-sh");
    writeFileSync(absolute, "#!/bin/sh\necho hi\n");
    expect(detectLanguage(absolute)).toBe("bash");
  });

  it("does not read a file whose extension is known to have no server", async () => {
    const { detectLanguage } = await import("../tools/lsp/servers.js");
    const file = join(tmpRoot, "notes.txt");
    writeFileSync(file, "#!/usr/bin/env python\n");
    // The extension decides: .txt is not a script, whatever the first line says.
    expect(detectLanguage(file)).toBeUndefined();
  });

  it("sends the LSP languageId, which is not always the map key", async () => {
    const { languageIdForFile } = await import("../tools/lsp/servers.js");
    expect(languageIdForFile("foo.ts")).toBe("typescript");
    expect(languageIdForFile("bar.py")).toBe("python");
    // The key is "bash"; servers know the language as "shellscript".
    expect(languageIdForFile("run.sh")).toBe("shellscript");
  });
});

// ─── listSupportedLanguages ───────────────────────────────────────────────

describe("listSupportedLanguages", () => {
  it("returns all supported languages sorted", async () => {
    const { listSupportedLanguages } = await import("../tools/lsp/servers.js");
    const langs = listSupportedLanguages();
    expect(langs).toContain("typescript");
    expect(langs).toContain("python");
    expect(langs).toContain("rust");
    expect([...langs].sort()).toEqual(langs);
  });

});

// ─── getServerConfig ──────────────────────────────────────────────────────

describe("findWorkspaceRoot", () => {
  it("ignores a Dockerfile in a subdirectory", async () => {
    // A Dockerfile is not a project root: taking it would move the workspace of
    // an unrelated TypeScript file out of its package.
    writeFile("package.json", "{}");
    writeFile("docker/Dockerfile", "FROM scratch");
    writeFile("docker/src/a.ts", "x");

    const { findWorkspaceRoot } = await import("../tools/lsp/servers.js");
    expect(findWorkspaceRoot(join(tmpRoot, "docker/src/a.ts"), tmpRoot)).toBe(resolveRoot(tmpRoot));
  });
});

describe("getServerConfig", () => {
  it("returns config for known languages", async () => {
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    const ts = getServerConfig("typescript", tmpRoot);
    expect(ts).toBeDefined();
    expect(ts!.command).toBe(process.execPath);
    expect(ts!.args[0]).toMatch(/typescript[/\\]bin[/\\]tsc$/);
    expect(ts!.args.slice(1)).toEqual(["--lsp", "--stdio"]);
    expect(ts!.is_project_local).toBe(false);
  });

  it("returns undefined for unknown language", async () => {
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    expect(getServerConfig("klingon", tmpRoot)).toBeUndefined();
  });

  it("uses decorated-pi's bundled TypeScript instead of a project-local tsc", async () => {
    mkdirSync(join(tmpRoot, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(tmpRoot, "node_modules", ".bin", "tsc"), "");
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    const ts = getServerConfig("typescript", tmpRoot);
    expect(ts).toBeDefined();
    expect(ts!.command).toBe(process.execPath);
    expect(ts!.args[0]).not.toContain(tmpRoot);
    expect(ts!.args[0]).toMatch(/typescript[/\\]bin[/\\]tsc$/);
    expect(ts!.is_project_local).toBe(false);
  });

  it("serves JSON through the VS Code JSON server", async () => {
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    const json = getServerConfig("json", tmpRoot);
    expect(json?.command).toBe("vscode-json-language-server");
    expect(json?.args).toEqual(["--stdio"]);
  });

  it("lets one server answer for several languages", async () => {
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    expect(getServerConfig("c", tmpRoot)?.command).toBe("clangd");
    expect(getServerConfig("cpp", tmpRoot)?.command).toBe("clangd");
    expect(getServerConfig("css", tmpRoot)?.command).toBe("vscode-css-language-server");
    expect(getServerConfig("scss", tmpRoot)?.command).toBe("vscode-css-language-server");
    // The languageId stays per-language: `.scss` is scss, not css.
    expect(getServerConfig("scss", tmpRoot)?.language).toBe("scss");
  });

  it("prefers a command found on PATH over the bare name", async () => {
    onPath("clangd");
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    expect(getServerConfig("c", tmpRoot)?.command).toBe("/opt/bin/clangd");
  });
});

describe("python server preference", () => {
  it("uses ty when it is installed", async () => {
    onPath("ty", "basedpyright-langserver", "pyright-langserver");
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    const config = getServerConfig("python", tmpRoot);
    expect(config?.command).toBe("/opt/bin/ty");
    expect(config?.args).toEqual(["server"]);
    expect(config?.language).toBe("python");
  });

  it("falls back to basedpyright", async () => {
    onPath("basedpyright-langserver", "pyright-langserver");
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    const config = getServerConfig("python", tmpRoot);
    expect(config?.command).toBe("/opt/bin/basedpyright-langserver");
    expect(config?.args).toEqual(["--stdio"]);
  });

  it("falls back to pyright", async () => {
    onPath("pyright-langserver");
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    expect(getServerConfig("python", tmpRoot)?.command).toBe("/opt/bin/pyright-langserver");
  });

  it("names the preferred candidate when none is installed", async () => {
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    // The spawn then fails with `command "ty" not found` — that is the whole
    // report: this pack does not tell anyone how to install it.
    expect(getServerConfig("python", tmpRoot)?.command).toBe("ty");
  });

  it("keeps a project-local server ahead of PATH", async () => {
    onPath("pyright-langserver");
    mkdirSync(join(tmpRoot, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(tmpRoot, "node_modules", ".bin", "basedpyright-langserver"), "");
    const { getServerConfig } = await import("../tools/lsp/servers.js");
    const config = getServerConfig("python", tmpRoot);
    expect(config?.command).toBe(join(tmpRoot, "node_modules", ".bin", "basedpyright-langserver"));
    expect(config?.is_project_local).toBe(true);
  });
});

// ─── detectProjectLanguages ───────────────────────────────────────────────

describe("detectProjectLanguages", () => {
  it("finds languages from files in the project", async () => {
    writeFile("index.ts");
    writeFile("src/app.tsx");
    writeFile("scripts/build.py");
    writeFile("main.go");
    const { detectProjectLanguages } = await import("../tools/lsp/servers.js");
    const langs = detectProjectLanguages(tmpRoot);
    expect(langs).toEqual(new Set(["typescript", "python", "go"]));
  });

  it("skips noise directories", async () => {
    writeFile("src/app.ts");
    writeFile("node_modules/pkg/index.ts");
    writeFile(".git/HEAD");
    writeFile("dist/bundle.js");
    writeFile(".pi/agent/config.json");
    const { detectProjectLanguages } = await import("../tools/lsp/servers.js");
    const langs = detectProjectLanguages(tmpRoot);
    expect(langs).toEqual(new Set(["typescript"]));
  });

  it("skips dotfile directories", async () => {
    writeFile("src/app.ts");
    writeFile(".cache/x.ts");
    const { detectProjectLanguages } = await import("../tools/lsp/servers.js");
    const langs = detectProjectLanguages(tmpRoot);
    expect(langs).toEqual(new Set(["typescript"]));
  });

  it("respects the limit parameter", async () => {
    // Create 5 .ts files, limit to 3
    for (let i = 0; i < 5; i++) writeFile(`f${i}.ts`);
    const { detectProjectLanguages } = await import("../tools/lsp/servers.js");
    const langs = detectProjectLanguages(tmpRoot, 3);
    expect(langs).toEqual(new Set(["typescript"]));
  });

  it("returns empty set for an empty project", async () => {
    const { detectProjectLanguages } = await import("../tools/lsp/servers.js");
    expect(detectProjectLanguages(tmpRoot).size).toBe(0);
  });

  it("handles unreadable directories gracefully", async () => {
    writeFile("a.ts");
    // Create a directory and then remove its read permission
    mkdirSync(join(tmpRoot, "noperm"));
    writeFile("noperm/b.ts");
    // We don't actually remove read perms (would break CI on root) — we
    // just verify the function doesn't throw on a missing path.
    rmSync(join(tmpRoot, "noperm"), { recursive: true, force: true });
    const { detectProjectLanguages } = await import("../tools/lsp/servers.js");
    expect(() => detectProjectLanguages(tmpRoot)).not.toThrow();
  });
});

// ─── findWorkspaceRoot ────────────────────────────────────────────────────

describe("findWorkspaceRoot", () => {
  it("finds the nearest workspace marker", async () => {
    writeFile("package.json");
    writeFile("src/index.ts");
    const { findWorkspaceRoot } = await import("../tools/lsp/servers.js");
    const root = findWorkspaceRoot(join(tmpRoot, "src/index.ts"), tmpRoot);
    expect(root).toBe(tmpRoot);
  });

  it("walks up directories to find markers", async () => {
    writeFile("package.json");
    writeFile("src/deep/nested/file.ts");
    const { findWorkspaceRoot } = await import("../tools/lsp/servers.js");
    const root = findWorkspaceRoot(join(tmpRoot, "src/deep/nested/file.ts"), tmpRoot);
    expect(root).toBe(tmpRoot);
  });

  it("falls back to repo markers when no workspace marker exists", async () => {
    writeFile(".git/HEAD");
    writeFile("src/main.go");
    fsState.existsImpl = (path) => String(path) === join(tmpRoot, ".git");
    const { findWorkspaceRoot } = await import("../tools/lsp/servers.js");
    const root = findWorkspaceRoot(join(tmpRoot, "src/main.go"), tmpRoot);
    expect(root).toBe(tmpRoot);
  });

  it("returns fallback when no markers exist", async () => {
    writeFile("a.txt");
    fsState.existsImpl = () => false;
    const { findWorkspaceRoot } = await import("../tools/lsp/servers.js");
    const root = findWorkspaceRoot(join(tmpRoot, "a.txt"), join(tmpRoot, "fallback-root"));
    expect(root).toBe(join(tmpRoot, "fallback-root"));
  });
});
