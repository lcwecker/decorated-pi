/**
 * /dp-settings module list — the Tools submenu.
 *
 * Driven through the real `SettingsList` widget with its real keybindings,
 * because the behaviour under test lives in that widget's contract: Enter on a
 * row cycles its value and reports it through the parent's `onChange`, which is
 * what writes the module state.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, setKeybindings } from "@earendil-works/pi-tui";
import { ModuleSettingsComponent } from "../ui/module-settings.js";
import {
  isModuleEnabled,
  setModuleEnabled,
  setDependencyPath,
  getDependencyPath,
  isDontBother,
  setDontBother,
  recordDependencyResolution,
} from "../settings.js";

// ─── Harness ─────────────────────────────────────────────────────────────────

const ENTER = "\r";
const DOWN = "\x1b[B";
const ESC = "\x1b";

/** Only the theme surface the settings UI touches. */
const theme = {
  fg: (_key: string, text: string) => text,
  bold: (text: string) => text,
} as any;

/** SettingsList reads keybindings from a module-level singleton. */
const keybindings = () => new KeybindingsManager(TUI_KEYBINDINGS);

function makeUi() {
  return { input: async () => undefined, notify: () => {} } as any;
}

function walk(component: any, keys: string[]) {
  for (const key of keys) component.handleInput(key);
  return component.render(80).join("\n");
}

beforeEach(() => {
  initTheme(undefined, false);
  setKeybindings(keybindings());
  setModuleEnabled("ask", true);
  setDependencyPath("wakatime-cli", null);
});

afterEach(() => {
  setKeybindings(keybindings());
});

// ═════════════════════════════════════════════════════════════════════════════
// Tools submenu
// ═════════════════════════════════════════════════════════════════════════════

describe("Tools submenu — module rows", () => {
  it("toggles the ask module like any other row", () => {
    const component = new ModuleSettingsComponent({} as any, theme, makeUi(), () => {});
    walk(component, [DOWN, DOWN, DOWN, ENTER]); // Tools
    expect(isModuleEnabled("ask")).toBe(true);

    walk(component, [ENTER]); // ask: on → off
    expect(isModuleEnabled("ask")).toBe(false);

    walk(component, [ENTER]); // ask: off → on
    expect(isModuleEnabled("ask")).toBe(true);
  });

  it("still toggles plain modules from the same list", () => {
    const component = new ModuleSettingsComponent({} as any, theme, makeUi(), () => {});
    walk(component, [DOWN, DOWN, DOWN, ENTER]);
    // Tools rows: ask, lsp, patchOverrideEdit, webFetch, websearch.
    walk(component, [DOWN, ENTER]);
    expect(isModuleEnabled("lsp")).toBe(false);
    expect(isModuleEnabled("ask")).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Dependencies submenu
// ═════════════════════════════════════════════════════════════════════════════

describe("Dependencies submenu", () => {
  it("lists every builtin the pack looks up", () => {
    const component = new ModuleSettingsComponent({} as any, theme, makeUi(), () => {});
    walk(component, [DOWN, ENTER]); // Commands → Dependencies

    // The list shows ten rows at a time, so walk the whole thing.
    let seen = "";
    for (let step = 0; step < 30; step++) seen += walk(component, [DOWN]);

    expect(seen).toContain("wakatime-cli");
    // The pack ships no MCP server, so codegraph is not a dependency row.
    expect(seen).not.toContain("codegraph");
    // A language server is an optional tool the host already has, not a
    // dependency of this pack: it has no row here.
    expect(seen).not.toContain("clangd");
    expect(seen).not.toContain("gopls");
  });

  it("names the configured confirm key in its row descriptions", () => {
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "space" }));

    const component = new ModuleSettingsComponent({} as any, theme, makeUi(), () => {});
    walk(component, [DOWN, " "]); // Commands → Dependencies (space is now confirm)
    expect(walk(component, [])).toContain("Space to configure path override and dontBother");

    walk(component, [" "]); // first binary → its own submenu
    expect(walk(component, [])).toContain("Space to edit; empty to clear override");
    expect(walk(component, [])).not.toContain("Enter to");
  });
});

// ════════════════════════════════════════
// Submenu completion
// ════════════════════════════════════════

describe("submenu completion", () => {
  it("shows a category's summary once its submenu closes", () => {
    // Independent of whatever an earlier case left behind: start with all five
    // Tools modules on.
    for (const module of ["ask", "lsp", "patchOverrideEdit", "webFetch", "websearch"] as const) {
      setModuleEnabled(module, true);
    }
    const component = new ModuleSettingsComponent({} as any, theme, makeUi(), () => {});
    walk(component, [DOWN, DOWN, DOWN, ENTER]); // Commands, Dependencies, Hooks → Tools
    walk(component, [ENTER]); // first Tools row (ask, on by beforeEach): on → off
    expect(isModuleEnabled("ask")).toBe(false);
    walk(component, [ESC]); // close the submenu

    expect(walk(component, [])).toContain("4/5 on");
  });

  it("closes the whole view on cancel", () => {
    const onDone = vi.fn();
    const component = new ModuleSettingsComponent({} as any, theme, makeUi(), onDone);
    component.handleInput(ESC);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});

// ════════════════════════════════════════
// Dependency binary submenu
// ════════════════════════════════════════

describe("dependency binary submenu", () => {
  /** Open Commands → Dependencies and return the component plus the first row's
   *  binary name. The rows are sorted, so the first one is read back instead of
   *  being hardcoded. */
  function openDependencies(ui: any = makeUi()) {
    const component = new ModuleSettingsComponent({} as any, theme, ui, () => {});
    walk(component, [DOWN, ENTER]); // Commands → Dependencies
    const row = walk(component, [])
      .split("\n")
      .find((line: string) => line.includes("→"))!;
    return { component, name: /→ (\S+)/.exec(row)![1]! };
  }

  it("writes the path typed into the input dialog", async () => {
    let asked = "";
    const ui = {
      input: async (title: string) => {
        asked = title;
        return "/opt/bin/tool";
      },
      notify: () => {},
    };
    const { component, name } = openDependencies(ui);

    walk(component, [ENTER]); // binary → its submenu
    walk(component, [ENTER]); // Path override → edit

    await vi.waitFor(() => expect(getDependencyPath(name)).toBe("/opt/bin/tool"));
    expect(asked).toContain(`Path for ${name}`);
    expect(walk(component, [])).toContain("/opt/bin/tool");
    setDependencyPath(name, null);
  });

  it("clears the override on an empty answer and keeps it on cancel", async () => {
    const answers: Array<string | undefined> = ["   ", undefined];
    const ui = {
      input: async () => answers.shift(),
      notify: () => {},
    };
    const { component, name } = openDependencies(ui);
    setDependencyPath(name, "/opt/bin/tool");

    walk(component, [ENTER, ENTER]); // binary → path row → edit
    await vi.waitFor(() => expect(getDependencyPath(name)).toBeNull());

    walk(component, [ENTER]); // edit again, dialog cancelled
    await vi.waitFor(() => expect(answers).toHaveLength(0));
    expect(getDependencyPath(name)).toBeNull();
  });

  it("toggles dontBother for the binary", () => {
    const { component, name } = openDependencies();
    walk(component, [ENTER]); // binary → its submenu

    walk(component, [DOWN, ENTER]); // dontBother: off → on
    expect(isDontBother(name)).toBe(true);

    walk(component, [ENTER]); // dontBother: on → off
    expect(isDontBother(name)).toBe(false);
    setDependencyPath(name, null);
  });

  it("hands each row's value back to the list when its submenu closes", () => {
    const { component, name } = openDependencies();
    recordDependencyResolution(name, `/opt/bin/${name}`);

    walk(component, [ENTER, ESC]); // binary submenu → closed
    expect(walk(component, [])).toContain(`/opt/bin/${name}`);

    walk(component, [ESC]); // Dependencies → closed
    const top = walk(component, []);
    expect(top).toContain("Dependencies");
    expect(top).toContain("default");

    setDependencyPath(name, null);
  });

  it("shows a binary the resolver could not find", () => {
    // The only row the pack keeps is wakatime-cli. Recorded before
    // construction, because the row text is built from the resolution shadow
    // when the row is created.
    recordDependencyResolution("wakatime-cli", null);

    const { component, name } = openDependencies();
    expect(name).toBe("wakatime-cli");
    expect(walk(component, [])).toContain("(not found)");

    walk(component, [ENTER, DOWN, ENTER]); // dontBother: off → on
    expect(walk(component, [])).toContain("(not found, silenced)");

    setDontBother(name, false);
    setDependencyPath(name, null);
  });
});
