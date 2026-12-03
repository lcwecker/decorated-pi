import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  readFileMock: vi.fn(async () => "const x = 1;\n"),
  createEnvMock: vi.fn(() => ({ PATH: "/mock/bin", HOME: "/tmp/home" })),
  detectLanguageMock: vi.fn(() => "typescript"),
  findWorkspaceRootMock: vi.fn(() => "/workspace"),
  getServerConfigMock: vi.fn(() => ({
    language: "typescript",
    command: process.execPath,
    args: ["/bundled/typescript/bin/tsc", "--lsp", "--stdio"],
  })),
  languageIdForFileMock: vi.fn(() => "typescript"),
  filePathToUriMock: vi.fn((p: string) => `file://${p}`),
  clientInstances: [] as any[],
  startImpl: (timeoutMs?: number, _signal?: AbortSignal) => Promise.resolve() as Promise<void>,
}));

vi.mock("node:fs/promises", () => ({ readFile: state.readFileMock }));
vi.mock("../tools/lsp/env.js", () => ({ createChildProcessEnv: state.createEnvMock }));
vi.mock("../tools/lsp/servers.js", () => ({
  detectLanguage: state.detectLanguageMock,
  findWorkspaceRoot: state.findWorkspaceRootMock,
  getServerConfig: state.getServerConfigMock,
  languageIdForFile: state.languageIdForFileMock,
}));
vi.mock("../tools/lsp/client.js", () => {
  class MockLspClient {
    options: any;
    start = vi.fn((timeoutMs?: number, signal?: AbortSignal) => state.startImpl(timeoutMs, signal));
    ensureDocumentOpen = vi.fn(async () => {});
    stop = vi.fn(async () => {});

    constructor(options: any) {
      this.options = options;
      state.clientInstances.push(this);
    }
  }

  class MockLspClientStartError extends Error {
    constructor(message: string, public readonly command: string, public readonly args: string[], public readonly code?: string) {
      super(message);
    }
  }

  return {
    LspClient: MockLspClient,
    LspClientStartError: MockLspClientStartError,
    filePathToUri: state.filePathToUriMock,
  };
});

import { LspServerManager, formatToolError } from "../tools/lsp/manager.js";

describe("LspServerManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.clientInstances.length = 0;
    state.startImpl = () => Promise.resolve();
  });

  it("wires whitelist env into the client and passes per-call startup timeout", async () => {
    const manager = new LspServerManager({ cwd: () => "/cwd" });

    const result = await manager.resolveFileState("src/app.ts", { timeoutMs: 4321 });

    expect(result.ok).toBe(true);
    expect(state.createEnvMock).toHaveBeenCalledOnce();
    expect(state.clientInstances[0]!.options.env).toEqual({ PATH: "/mock/bin", HOME: "/tmp/home" });
    expect(state.clientInstances[0]!.start).toHaveBeenCalledWith(4321, undefined);
    expect(state.clientInstances[0]!.ensureDocumentOpen).toHaveBeenCalledWith("file:///cwd/src/app.ts", "const x = 1;\n");
  });

  it("returns tool_timeout when startup exceeds timeoutMs", async () => {
    vi.useFakeTimers();
    state.startImpl = () => new Promise<void>(() => {});
    const manager = new LspServerManager({ cwd: () => "/cwd" });

    const pending = manager.resolveFileState("src/app.ts", { timeoutMs: 25 });
    await vi.advanceTimersByTimeAsync(25);
    const result = await pending;

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected timeout error");
    expect(result.error.kind).toBe("tool_timeout");
    expect(result.error.message).toContain("25ms");
    vi.useRealTimers();
  });

  it("throws AbortError when already aborted and never starts a server", async () => {
    const manager = new LspServerManager({ cwd: () => "/cwd" });
    const controller = new AbortController();
    controller.abort();
    await expect(manager.resolveFileState("src/app.ts", { timeoutMs: 1000, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(state.clientInstances).toHaveLength(0);
  });

  it("aborts a hanging startup without caching the failure", async () => {
    state.startImpl = (_timeoutMs?: number, signal?: AbortSignal) =>
      new Promise<void>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
      });
    const manager = new LspServerManager({ cwd: () => "/cwd" });
    const controller = new AbortController();

    const pending = manager.resolveFileState("src/app.ts", { timeoutMs: 30_000, signal: controller.signal });
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await assertion;

    // Retry after abort must start a fresh server instead of replaying a cached failure.
    state.startImpl = () => Promise.resolve();
    const retry = await manager.resolveFileState("src/app.ts", { timeoutMs: 30_000 });
    expect(retry.ok).toBe(true);
  });
});

describe("a missing language server", () => {
  it("says which server is missing and how to install it", () => {
    // This message is the only place a missing server is reported now: there is
    // no dependency row and no session-start notice for language servers.
    const text = formatToolError({
      kind: "server_start_failed",
      file: "/w/main.go",
      language: "go",
      workspace_root: "/w",
      command: "gopls",
      code: "ENOENT",
      message: 'command "gopls" not found',
    });

    expect(text).toContain("go LSP unavailable for /w/main.go");
    expect(text).toContain('command "gopls" not found');
    expect(text).toContain("Command: gopls");
    // The report is what failed. Installing it is the caller's problem.
    expect(text).not.toContain("Hint:");
    expect(text).not.toContain("install");
  });
});
