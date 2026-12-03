/**
 * LSP Server Config — language detection, server commands, workspace roots.
 *
 * Three tables:
 *   - SERVERS   what a server is (command, args, how to install it),
 *   - LANGUAGES what a file is (LSP languageId, extensions, filenames, shebang
 *     interpreters) and which server answers for it,
 *   - the markers that decide where a workspace root is.
 *
 * Detection follows the shape cloc uses: extension first, then an exact
 * filename (`Dockerfile`), then the shebang of an extensionless script. A
 * server is the host's, never a dependency of this pack: nothing is installed
 * or announced, and a missing one reports itself through the tool that needed
 * it, with the server's install hint.
 */

import { closeSync, existsSync, openSync, readdirSync, readSync, type Dirent } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { getDependencyPath, resolveDependency } from "../../settings.js";
import { which } from "../../utils/which.js";

const require = createRequire(import.meta.url);

// ─── Servers ──────────────────────────────────────────────────────────────

interface ServerCandidate {
  command: string;
  args: string[];
}

interface ServerSpec extends ServerCandidate {
  /** Candidates tried before the primary, in order; the first one that exists
   *  on the machine wins. A language with several servers of its own (Python
   *  has three) is one entry with a chain, not three entries. */
  prefer?: ServerCandidate[];
}

const SERVERS = {
  /** Bundled: launched with `process.execPath`, never looked up on PATH. */
  typescript: {
    command: "tsc",
    args: ["--lsp", "--stdio"],
  },
  clangd: {
    command: "clangd",
    args: ["--background-index"],
  },
  pythonLs: {
    command: "pyright-langserver",
    args: ["--stdio"],
    prefer: [
      {
        command: "ty",
        args: ["server"],
      },
      {
        command: "basedpyright-langserver",
        args: ["--stdio"],
      },
    ],
  },
  rustAnalyzer: {
    command: "rust-analyzer",
    args: [],
  },
  gopls: {
    command: "gopls",
    args: ["serve"],
  },
  solargraph: {
    command: "solargraph",
    args: ["stdio"],
  },
  jdtls: {
    command: "jdtls",
    args: [],
  },
  luaLs: {
    command: "lua-language-server",
    args: [],
  },
  svelteLs: {
    command: "svelteserver",
    args: ["--stdio"],
  },
  htmlLs: {
    command: "vscode-html-language-server",
    args: ["--stdio"],
  },
  cssLs: {
    command: "vscode-css-language-server",
    args: ["--stdio"],
  },
  jsonLs: {
    command: "vscode-json-language-server",
    args: ["--stdio"],
  },
  markdownLs: {
    command: "vscode-markdown-language-server",
    args: ["--stdio"],
  },
  bashLs: {
    command: "bash-language-server",
    args: ["start"],
  },
  yamlLs: {
    command: "yaml-language-server",
    args: ["--stdio"],
  },
  vueLs: {
    command: "vue-language-server",
    args: ["--stdio"],
  },
  astroLs: {
    command: "astro-ls",
    args: ["--stdio"],
  },
  dockerLs: {
    command: "docker-langserver",
    args: ["--stdio"],
  },
  phpLs: {
    command: "intelephense",
    args: ["--stdio"],
  },
  csharpLs: {
    command: "csharp-ls",
    args: [],
  },
  kotlinLs: {
    command: "kotlin-language-server",
    args: [],
  },
  sourcekitLsp: {
    command: "sourcekit-lsp",
    args: [],
  },
  metals: {
    command: "metals",
    args: [],
  },
  dartLs: {
    command: "dart",
    args: ["language-server", "--protocol=lsp"],
  },
  zls: {
    command: "zls",
    args: [],
  },
  hls: {
    command: "haskell-language-server-wrapper",
    args: ["--lsp"],
  },
  ocamlLsp: {
    command: "ocamllsp",
    args: [],
  },
  nixd: {
    command: "nixd",
    args: [],
  },
  clojureLsp: {
    command: "clojure-lsp",
    args: [],
  },
  terraformLs: {
    command: "terraform-ls",
    args: ["serve"],
  },
  taplo: {
    command: "taplo",
    args: ["lsp", "stdio"],
  },
} satisfies Record<string, ServerSpec>;

type ServerName = keyof typeof SERVERS;

// ─── Languages ────────────────────────────────────────────────────────────

interface LanguageSpec {
  /** LSP languageId sent to the server, and the name a tool error uses. */
  language: string;
  server: ServerName;
  extensions: string[];
  /** Exact filenames served without an extension. */
  filenames?: string[];
  /** Interpreter names from a `#!` line, for extensionless scripts. */
  interpreters?: string[];
}

const LANGUAGES: Record<string, LanguageSpec> = {
  typescript: {
    language: "typescript",
    server: "typescript",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    interpreters: ["node", "nodejs", "deno", "bun", "ts-node"],
  },
  c: { language: "c", server: "clangd", extensions: [".c"] },
  cpp: {
    language: "cpp",
    server: "clangd",
    extensions: [".h", ".hh", ".hpp", ".hxx", ".cc", ".cp", ".cpp", ".cxx", ".c++", ".h++"],
  },
  python: { language: "python", server: "pythonLs", extensions: [".py", ".pyi"], interpreters: ["python", "python3"] },
  rust: { language: "rust", server: "rustAnalyzer", extensions: [".rs"] },
  go: { language: "go", server: "gopls", extensions: [".go"] },
  ruby: {
    language: "ruby",
    server: "solargraph",
    extensions: [".rb", ".rake", ".gemspec", ".ru"],
    filenames: ["Rakefile", "Gemfile"],
    interpreters: ["ruby"],
  },
  java: { language: "java", server: "jdtls", extensions: [".java"] },
  lua: { language: "lua", server: "luaLs", extensions: [".lua"], interpreters: ["lua", "luajit"] },
  svelte: { language: "svelte", server: "svelteLs", extensions: [".svelte"] },
  html: { language: "html", server: "htmlLs", extensions: [".html", ".htm", ".xhtml"] },
  css: { language: "css", server: "cssLs", extensions: [".css"] },
  scss: { language: "scss", server: "cssLs", extensions: [".scss"] },
  less: { language: "less", server: "cssLs", extensions: [".less"] },
  json: { language: "json", server: "jsonLs", extensions: [".json", ".jsonc"] },
  markdown: { language: "markdown", server: "markdownLs", extensions: [".md", ".markdown", ".mdx"] },
  bash: {
    language: "shellscript",
    server: "bashLs",
    extensions: [".sh", ".bash", ".zsh", ".ksh"],
    filenames: [".bashrc", ".bash_profile", ".zshrc", ".profile"],
    interpreters: ["sh", "bash", "zsh", "ksh", "dash", "ash"],
  },
  yaml: { language: "yaml", server: "yamlLs", extensions: [".yaml", ".yml"] },
  vue: { language: "vue", server: "vueLs", extensions: [".vue"] },
  astro: { language: "astro", server: "astroLs", extensions: [".astro"] },
  dockerfile: {
    language: "dockerfile",
    server: "dockerLs",
    extensions: [".dockerfile"],
    filenames: ["Dockerfile", "Containerfile"],
  },
  php: { language: "php", server: "phpLs", extensions: [".php"], interpreters: ["php"] },
  csharp: { language: "csharp", server: "csharpLs", extensions: [".cs", ".csx"] },
  kotlin: { language: "kotlin", server: "kotlinLs", extensions: [".kt", ".kts"] },
  swift: { language: "swift", server: "sourcekitLsp", extensions: [".swift"] },
  scala: { language: "scala", server: "metals", extensions: [".scala", ".sc"] },
  dart: { language: "dart", server: "dartLs", extensions: [".dart"] },
  zig: { language: "zig", server: "zls", extensions: [".zig", ".zon"] },
  haskell: { language: "haskell", server: "hls", extensions: [".hs", ".lhs"] },
  ocaml: { language: "ocaml", server: "ocamlLsp", extensions: [".ml", ".mli"] },
  nix: { language: "nix", server: "nixd", extensions: [".nix"] },
  clojure: { language: "clojure", server: "clojureLsp", extensions: [".clj", ".cljs", ".cljc", ".edn"] },
  terraform: { language: "terraform", server: "terraformLs", extensions: [".tf", ".tfvars"] },
  toml: { language: "toml", server: "taplo", extensions: [".toml"] },
};

/** Language key → LSP languageId; the key is what `detectLanguage` returns. */
const LANGUAGE_IDS: Record<string, string> = Object.fromEntries(
  Object.entries(LANGUAGES).map(([key, spec]) => [key, spec.language]),
);

// Built once from LANGUAGES so the three lookup paths cannot drift apart.
const BY_EXTENSION = new Map<string, string>();
const BY_FILENAME = new Map<string, string>();
const BY_INTERPRETER = new Map<string, string>();
for (const [key, spec] of Object.entries(LANGUAGES)) {
  for (const extension of spec.extensions) BY_EXTENSION.set(extension, key);
  for (const filename of spec.filenames ?? []) BY_FILENAME.set(filename, key);
  for (const interpreter of spec.interpreters ?? []) BY_INTERPRETER.set(interpreter, key);
}

const WORKSPACE_MARKERS = [
  "svelte.config.js", "svelte.config.ts", "tsconfig.json", "jsconfig.json",
  "package.json", "pyproject.toml", "Cargo.toml", "go.mod",
  "Gemfile", "pom.xml", "build.gradle", "build.gradle.kts",
  ".clangd", "compile_commands.json", "compile_flags.txt",
  "CMakeLists.txt", "meson.build", "Makefile",
  "astro.config.mjs", "astro.config.ts", "vite.config.ts", "vite.config.js",
  ".terraform.lock.hcl", "build.zig", "pubspec.yaml",
  "mix.exs", "stack.yaml", "dune-project", "devenv.nix", "flake.nix",
  "deps.edn", "project.clj", "build.sbt", "Package.swift", "project.godot",
];

const REPOSITORY_MARKERS = [
  "pnpm-workspace.yaml", "package-lock.json", "yarn.lock",
  "bun.lockb", "bun.lock", ".git",
];

/** Bytes read from the head of a file to see a `#!` line. */
const SHEBANG_BYTES = 128;

// ─── Public API ───────────────────────────────────────────────────────────

/** Language of a file: extension, then exact filename, then shebang.
 *
 *  The shebang step is what catches an extensionless script; it reads the first
 *  bytes of the file, so callers that only need a cheap answer (a project-wide
 *  scan) use `detectLanguageByPath` instead. */
export function detectLanguage(filePath: string): string | undefined {
  const byPath = detectLanguageByPath(filePath);
  if (byPath) return byPath;
  if (extname(filePath)) return undefined; // a known extension that maps to nothing
  return detectLanguageByShebang(filePath);
}

/** Extension and filename only — no file I/O. */
export function detectLanguageByPath(filePath: string): string | undefined {
  const byExtension = BY_EXTENSION.get(extname(filePath).toLowerCase());
  if (byExtension) return byExtension;
  return BY_FILENAME.get(basename(filePath));
}

function detectLanguageByShebang(filePath: string): string | undefined {
  const firstLine = readFirstLine(filePath);
  if (!firstLine?.startsWith("#!")) return undefined;
  const tokens = firstLine.slice(2).trim().split(/\s+/);
  // `#!/usr/bin/env python3` → "env" then the interpreter; `#!/bin/sh` → "sh".
  const command = tokens[0] === "env" || tokens[0]?.endsWith("/env")
    ? tokens.slice(1).find((token) => !token.startsWith("-"))
    : tokens[0];
  if (!command) return undefined;
  const interpreter = command.split("/").pop()!.replace(/\.exe$/, "").replace(/\d+(\.\d+)*$/, "");
  return BY_INTERPRETER.get(interpreter);
}

function readFirstLine(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(SHEBANG_BYTES);
    const bytes = readSync(fd, buffer, 0, SHEBANG_BYTES, 0);
    if (bytes <= 0) return undefined;
    const text = buffer.subarray(0, bytes).toString("utf8");
    return text.split("\n", 1)[0];
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  }
}

export function listSupportedLanguages(): string[] {
  return Object.keys(LANGUAGES).sort();
}

/** The server that answers for a language, resolved to a runnable command.
 *
 *  Priority: the bundled server (TypeScript), then a path from
 *  `dependencies[command].path`, then the project's `node_modules/.bin`, then
 *  the bare command for the OS to resolve on PATH. */
export function getServerConfig(
  language: string,
  cwd = process.cwd(),
): LanguageConfig | undefined {
  const spec = LANGUAGES[language];
  if (!spec) return undefined;
  const server: ServerSpec = SERVERS[spec.server];

  if (spec.server === "typescript") {
    return {
      language: spec.language,
      command: process.execPath,
      args: [resolveBundledTypeScriptCli(), ...server.args],
      is_project_local: false,
    };
  }

  const candidates = [...(server.prefer ?? []), server];
  for (const candidate of candidates) {
    const resolved = resolveCandidate(candidate.command, cwd);
    if (!resolved) continue;
    return {
      language: spec.language,
      command: resolved.command,
      args: candidate.args,
      is_project_local: resolved.is_project_local,
    };
  }

  // None of them exists. Hand the spawn the preferred name so its error reads
  // like a normal ENOENT, with the hint that lists every alternative.
  const first = candidates[0]!;
  return {
    language: spec.language,
    command: first.command,
    args: first.args,
    is_project_local: false,
  };
}

/** Where a candidate command would come from, or undefined when it is not on
 *  this machine. The order is the one `/dp-settings` documents: a configured
 *  path, the project's own bin, then `PATH`. */
function resolveCandidate(
  command: string,
  cwd: string,
): { command: string; is_project_local: boolean } | undefined {
  const override = getDependencyPath(command);
  if (override) {
    return { command: resolveDependency(command, { extendPath: [] }) ?? override, is_project_local: false };
  }
  const local = findLocalBinary(command, cwd);
  if (local) return local;
  const onPath = which(command);
  return onPath ? { command: onPath, is_project_local: false } : undefined;
}

export interface LanguageConfig {
  language: string;
  command: string;
  args: string[];
  is_project_local?: boolean;
}

/** The LSP languageId for a file. Servers care: `.h` is `cpp`, and the
 *  language key would be the wrong name to send. */
export function languageIdForFile(filePath: string): string | undefined {
  const language = detectLanguage(filePath);
  return language ? LANGUAGE_IDS[language] : undefined;
}

/** Languages present in a project, by extension and filename only — a scan
 *  must not read the head of every file it walks. */
export function detectProjectLanguages(cwd: string, limit = 1500): Set<string> {
  const found = new Set<string>();
  let seen = 0;
  const skipDirs = new Set([".git", "node_modules", ".pi", "dist", "build", "coverage"]);

  function walk(dir: string): void {
    if (seen >= limit) return;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (seen >= limit) return;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name) || entry.name.startsWith(".")) continue;
        walk(full);
      } else if (entry.isFile()) {
        seen++;
        const language = detectLanguageByPath(full);
        if (language) found.add(language);
      }
    }
  }

  walk(cwd);
  return found;
}

export interface ServerAvailability {
  /** What will be spawned: an absolute path, a bare command, or the bundled
   *  TypeScript entry point. */
  command: string;
  /** Language keys this one server answers for, sorted. */
  languages: string[];
}

/** Which servers the machine actually has, for the languages this project
 *  contains. Feeds the prompt section that tells the model where `lsp_*` will
 *  work — resolving every supported language would cost ~20 ms and name servers
 *  no file here uses. */
export function projectServerAvailability(cwd: string): {
  installed: ServerAvailability[];
  missing: string[];
} {
  const languages = [...detectProjectLanguages(cwd)].sort();
  const byCommand = new Map<string, string[]>();
  const missing: string[] = [];

  for (const language of languages) {
    const spec = LANGUAGES[language];
    if (!spec) continue;
    const server = SERVERS[spec.server] as ServerSpec;

    if (spec.server === "typescript") {
      byCommand.set("bundled tsc", [...(byCommand.get("bundled tsc") ?? []), language]);
      continue;
    }

    const candidates = [...(server.prefer ?? []), server];
    const resolved = candidates.map((candidate) => resolveCandidate(candidate.command, cwd)).find(Boolean);
    if (!resolved) {
      missing.push(language);
      continue;
    }
    const key = resolved.command;
    byCommand.set(key, [...(byCommand.get(key) ?? []), language]);
  }

  const installed = [...byCommand.entries()]
    .map(([command, served]) => ({ command, languages: served }))
    .sort((a, b) => a.languages[0]!.localeCompare(b.languages[0]!));
  return { installed, missing };
}

export function findWorkspaceRoot(
  filePath: string,
  fallback = process.cwd(),
): string {
  const start = resolve(dirname(filePath));
  const projectRoot = findNearestMarker(start, WORKSPACE_MARKERS);
  if (projectRoot) return projectRoot;
  const repoRoot = findNearestMarker(start, REPOSITORY_MARKERS);
  if (repoRoot) return repoRoot;
  return resolve(fallback);
}

// ─── Internal helpers ─────────────────────────────────────────────────────

function resolveBundledTypeScriptCli(): string {
  try {
    const packageJson = require.resolve("typescript/package.json");
    const cli = join(dirname(packageJson), "bin", "tsc");
    if (existsSync(cli)) return cli;
    throw new Error("missing bin/tsc");
  } catch {
    throw new Error("Bundled TypeScript 7 LSP is missing; reinstall decorated-pi");
  }
}

function findLocalBinary(
  command: string,
  cwd: string,
): { command: string; is_project_local: boolean } | undefined {
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) {
    return existsSync(command) ? { command, is_project_local: false } : undefined;
  }
  for (const dir of ancestorDirs(cwd)) {
    const localBin = join(dir, "node_modules", ".bin", command);
    if (existsSync(localBin)) return { command: localBin, is_project_local: true };
    if (existsSync(localBin + ".cmd")) return { command: localBin + ".cmd", is_project_local: true };
  }
  return undefined;
}

function findNearestMarker(start: string, markers: string[]): string | undefined {
  for (const dir of ancestorDirs(start)) {
    if (markers.some((m) => existsSync(join(dir, m)))) return dir;
  }
  return undefined;
}

function* ancestorDirs(start: string): Generator<string> {
  let current = resolve(start);
  while (true) {
    yield current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
