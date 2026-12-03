/**
 * /dp-model picker — the four tabs, the filter and what a selection writes.
 *
 * The component is driven through `handleInput` with the keys the default
 * keybindings resolve to, and read back through `render`, so a tab that stops
 * switching or a selection that writes the wrong key fails here instead of in a
 * terminal.
 */

import { beforeEach, describe, it, expect, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, setKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { ModelPickerComponent } from "../ui/model-picker.js";
import {
  getImageModelKey,
  getPdfModelKey,
  getCompactModelKey,
  getCodeReviewModelKey,
  setImageModelKey,
  setPdfModelKey,
  setCompactModelKey,
  setCodeReviewModelKey,
} from "../settings.js";

// ─── Harness ─────────────────────────────────────────────────────────────────

const TAB = "\t";
const ENTER = "\r";
const ESC = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";

// A Google API model: the one family whose converter carries a PDF document, so
// it is eligible on every tab.
const MODELS: any[] = [
  { provider: "acme", id: "gpt-alpha", name: "GPT Alpha", api: "google-generative-ai", input: ["text", "image"] },
  { provider: "acme", id: "gpt-beta", name: "GPT Beta", api: "google-generative-ai", input: ["text", "image"] },
];

/** Declares no image input, so neither the image tab nor the pdf tab can use it. */
const TEXT_ONLY: any = { provider: "local", id: "text-embed", name: "Text Embed", input: ["text"] };

/** Takes images, but its API has no file input: fine for the image tab, not for
 *  a PDF document. */
const GATEWAY: any = { provider: "gemini-ops", id: "gemini-flash", name: "Gemini Flash", api: "openai-completions", input: ["text", "image"] };

/** Only the theme surface the picker touches. */
const theme = {
  fg: (_key: string, text: string) => text,
  bold: (text: string) => text,
} as any;

function makeRegistry(models: any[] = MODELS) {
  return { refresh: vi.fn(), getAvailable: () => models };
}

function makeTui() {
  return { requestRender: vi.fn() };
}

/** The picker fills its list in a promise callback, so let that land first. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function build(models: any[] = MODELS, onDone = vi.fn()) {
  const component = new ModelPickerComponent(makeTui() as any, theme, makeRegistry(models), onDone);
  await flush();
  const render = () => stripTerminalSequences(component.render(80).join("\n"));
  return { component, render, onDone };
}

/** The one list row that carries the selection cursor. */
function cursorRow(rendered: string): string | undefined {
  return rendered.split("\n").find((line) => line.includes("→"));
}

beforeEach(() => {
  initTheme(undefined, false);
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
  setImageModelKey(null);
  setPdfModelKey(null);
  setCompactModelKey(null);
  setCodeReviewModelKey(null);
});

// ─── Tabs ───────────────────────────────────────────────────────────────────

describe("ModelPickerComponent tabs", () => {
  it("starts on Image with the clear row and every available model", async () => {
    const { render } = await build();
    const out = render();

    expect(out).toContain("Image");
    expect(out).toContain("No image model set");
    expect(out).toContain("clear");
    expect(out).toContain("gpt-alpha");
    expect(out).toContain("gpt-beta");
    expect(cursorRow(out)).toContain("clear");
  });

  it("cycles Image → PDF → Compact → Review → Image", async () => {
    const { component, render } = await build();

    component.handleInput(TAB);
    expect(render()).toContain("No pdf model set");

    component.handleInput(TAB);
    expect(render()).toContain("No compact model set");

    component.handleInput(TAB);
    expect(render()).toContain("No review model set");

    component.handleInput(TAB);
    expect(render()).toContain("No image model set");
  });

  it("shows the key that is configured for the active tab", async () => {
    setPdfModelKey("acme/gpt-beta");
    const { component, render } = await build();

    component.handleInput(TAB);
    const out = render();
    expect(out).toContain("Current pdf model: acme/gpt-beta");
    // The configured model carries the check mark and sits under the cursor.
    expect(out).toContain("✓");
    expect(cursorRow(out)).toContain("gpt-beta");
  });
});

// ─── Navigation and filtering ───────────────────────────────────────────────

describe("ModelPickerComponent navigation", () => {
  it("moves the cursor and names the selected model", async () => {
    const { component, render } = await build();
    expect(cursorRow(render())).toContain("clear");

    component.handleInput(DOWN);
    expect(cursorRow(render())).toContain("gpt-alpha");
    expect(render()).toContain("Name: GPT Alpha");

    component.handleInput(UP);
    expect(cursorRow(render())).toContain("clear");
  });

  it("wraps around at both ends", async () => {
    const { component, render } = await build();

    component.handleInput(UP); // clear → last model
    expect(cursorRow(render())).toContain("gpt-beta");

    component.handleInput(DOWN); // last → clear
    expect(cursorRow(render())).toContain("clear");
  });

  it("narrows the list while the user types, keeping the clear row on top", async () => {
    const { component, render } = await build();

    for (const char of "beta") {
      component.handleInput(char);
    }

    const filtered = render();
    expect(filtered).toContain("gpt-beta");
    expect(filtered).not.toContain("gpt-alpha");
    expect(cursorRow(filtered)).toContain("clear");

    component.handleInput(DOWN);
    component.handleInput(ENTER);
    expect(getImageModelKey()).toBe("acme/gpt-beta");
  });

  it("leaves out a model that cannot take images", async () => {
    const { render } = await build([...MODELS, TEXT_ONLY]);
    const out = render();

    expect(out).not.toContain("text-embed");
    expect(out).toContain("1 hidden (no image input)");
  });

  it("leaves out models whose API cannot carry a PDF document", async () => {
    const { component, render } = await build([...MODELS, TEXT_ONLY, GATEWAY]);
    component.handleInput(TAB); // PDF

    const out = render();
    expect(out).not.toContain("text-embed");
    // An OpenAI-compatible gateway has no file field at all — its models read
    // PDFs locally, so they are not offered here.
    expect(out).not.toContain("gemini-flash");
    expect(out).toContain("2 hidden (no PDF input)");
    expect(out).toContain("gpt-alpha");
  });

  it("keeps a gateway model on the image tab", async () => {
    const { render } = await build([...MODELS, GATEWAY]);
    expect(render()).toContain("gemini-flash");
  });

  it("keeps every model on the tabs that have no capability requirement", async () => {
    const { component, render } = await build([...MODELS, TEXT_ONLY]);

    component.handleInput(TAB); // PDF
    component.handleInput(TAB); // Compact
    expect(render()).toContain("text-embed");
    expect(render()).not.toContain("hidden");

    component.handleInput(TAB); // Review
    expect(render()).toContain("text-embed");
  });
});

// ─── Selection ──────────────────────────────────────────────────────────────

describe("ModelPickerComponent selection", () => {
  it("writes the chosen model to the active tab's key", async () => {
    const { component } = await build();

    component.handleInput(DOWN); // clear → gpt-alpha
    component.handleInput(ENTER);
    expect(getImageModelKey()).toBe("acme/gpt-alpha");

    component.handleInput(TAB); // PDF
    component.handleInput(DOWN); // clear → gpt-alpha
    component.handleInput(DOWN); // → gpt-beta
    component.handleInput(ENTER);
    expect(getPdfModelKey()).toBe("acme/gpt-beta");

    component.handleInput(TAB); // Compact
    component.handleInput(DOWN);
    component.handleInput(ENTER);
    expect(getCompactModelKey()).toBe("acme/gpt-alpha");

    component.handleInput(TAB); // Review
    component.handleInput(DOWN);
    component.handleInput(ENTER);
    expect(getCodeReviewModelKey()).toBe("acme/gpt-alpha");
  });

  it("writes nothing into the other tabs", async () => {
    const { component } = await build();

    component.handleInput(DOWN);
    component.handleInput(ENTER);

    expect(getImageModelKey()).toBe("acme/gpt-alpha");
    expect(getPdfModelKey()).toBeNull();
    expect(getCompactModelKey()).toBeNull();
    expect(getCodeReviewModelKey()).toBeNull();
  });

  it("clears the tab's model from the clear row", async () => {
    setImageModelKey("acme/gpt-beta");
    const { component, render } = await build();

    // Typing keeps clear at the top, so confirm on it unsets the tab.
    for (const char of "clear") {
      component.handleInput(char);
    }
    component.handleInput(ENTER);

    expect(getImageModelKey()).toBeNull();
    expect(render()).toContain("No image model set");
  });
});

// ─── Exit ───────────────────────────────────────────────────────────────────

describe("ModelPickerComponent exit", () => {
  it("closes on Esc and on Ctrl+C", async () => {
    for (const key of [ESC, "\x03"]) {
      const onDone = vi.fn();
      const { component } = await build(MODELS, onDone);
      component.handleInput(key);
      expect(onDone).toHaveBeenCalledTimes(1);
    }
  });

  it("asks for a render whenever the view changes", async () => {
    const tui = makeTui();
    const component = new ModelPickerComponent(tui as any, theme, makeRegistry(), vi.fn());
    await flush();
    const requestsAfterLoad = tui.requestRender.mock.calls.length;

    component.handleInput(DOWN);
    component.handleInput(TAB);

    expect(tui.requestRender.mock.calls.length).toBeGreaterThan(requestsAfterLoad);
  });
});
