/**
 * LSP guidance — the prompt section that says where `lsp_*` will actually work.
 *
 * The tool descriptions are static: they explain the four tools and how to use
 * them. What they cannot say is which languages this machine can serve, and the
 * model finding that out by calling a tool costs a turn per guess. So this
 * section lists the supported languages of the current project and points the
 * four tools at them.
 *
 * It is computed once per (session, cwd) and cached: the text only changes when
 * the project or the installed servers do, and a section that changes every turn
 * would defeat the prompt's cached prefix.
 */

import { projectServerAvailability } from "../tools/lsp/servers.js";
import type { Module } from "./skeleton.js";

/** Section key carrying the availability note. */
export const LSP_GUIDANCE_SECTION = "decorated_pi_lsp";

/** The section text, or undefined when no language in this project has a
 *  server (nothing the model can act on). */
export function buildLspGuidance(cwd: string): string | undefined {
  const { installed } = projectServerAvailability(cwd);
  if (installed.length === 0) return undefined;

  const languages = installed.flatMap((entry) => entry.languages);
  return [
    "### Language servers",
    `- Supported languages: ${languages.join(", ")}.`,
    "- For a file in one of these languages, use the lsp_* tools first when working on a single file: "
      + "renaming a symbol, locating a definition, or finding every reference and call site.",
    "- Call lsp_references before changing a symbol's signature or meaning: it sees call sites in files "
      + "you have not opened.",
    "- For a symbol rename, use lsp_rename instead of patch, sed or a python script: one call returns the "
      + "exact edits across every file that references the symbol. After it applies, read the renamed file "
      + "again before patching it.",
  ].join("\n");
}

/** Build the guidance module. The cache belongs to the closure, so a reload or
 *  a second session starts from a fresh scan. */
export function createLspGuidanceModule(): Module {
  let cached: { cwd: string; text: string | undefined } | undefined;

  return {
    name: "lsp-guidance",
    hooks: {
      session_start: [
        () => {
          cached = undefined;
        },
      ],
      before_agent_start: [
        (event, ctx) => {
          const options = event.systemPromptOptions;
          if (!options) return undefined;

          const cwd = ctx.cwd ?? process.cwd();
          if (cached?.cwd !== cwd) cached = { cwd, text: buildLspGuidance(cwd) };
          if (cached.text) options.sections[LSP_GUIDANCE_SECTION] = cached.text;
          return undefined;
        },
      ],
    },
  };
}
