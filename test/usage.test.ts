/**
 * Usage Aggregation — Unit Tests
 *
 * Pure-function tests for commands/usage.ts:
 *   - formatTokens / formatCost / formatHitRate
 *   - formatOutputBreakdown
 *   - pickColumns
 *   - aggregate
 *   - formatCell
 *   - pickModelDisplay
 *
 * Plus one render test for ui/usage.ts: the hint line must name the keys the
 * component actually listens for, so a remapped `tui.select.confirm` cannot
 * still read "Enter".
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, setKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { UsageReportComponent } from "../ui/usage.js";
import {
  formatTokens,
  formatCost,
  formatHitRate,
  pickColumns,
  aggregate,
  formatCell,
  formatOutputBreakdown,
  formatRow,
  pickModelDisplay,
  type Aggregate,
  type ColumnId,
} from "../commands/usage.js";

// ─── formatTokens ───────────────────────────────────────────────────────────

describe("formatTokens", () => {
  it("returns '—' for zero", () => {
    expect(formatTokens(0)).toBe("—");
  });

  it("returns raw number for small values", () => {
    expect(formatTokens(12)).toBe("12");
    expect(formatTokens(800)).toBe("800");
  });

  it("formats with 'k' suffix (1 decimal)", () => {
    expect(formatTokens(1_200)).toBe("1.2k");
    expect(formatTokens(12_400)).toBe("12.4k");
    expect(formatTokens(99_900)).toBe("99.9k");
  });

  it("formats with 'k' suffix (no decimal when >=100k)", () => {
    expect(formatTokens(100_000)).toBe("100k");
    expect(formatTokens(512_000)).toBe("512k");
  });

  it("formats with 'M' suffix (2 decimals)", () => {
    expect(formatTokens(1_200_000)).toBe("1.20M");
    expect(formatTokens(8_420_000)).toBe("8.42M");
    expect(formatTokens(23_100_000)).toBe("23.10M");
  });

  it("formats with 'M' suffix (no decimal when >=100M)", () => {
    expect(formatTokens(100_000_000)).toBe("100M");
  });
});

// ─── formatCost ─────────────────────────────────────────────────────────────

describe("formatCost", () => {
  it("returns '—' for zero", () => {
    expect(formatCost(0)).toBe("—");
  });

  it("shows '<$0.01' for very small values", () => {
    expect(formatCost(0.005)).toBe("<$0.01");
  });

  it("formats with 2 decimal places", () => {
    expect(formatCost(0.07)).toBe("$0.07");
    expect(formatCost(44.12)).toBe("$44.12");
  });

  it("formats with 'k' suffix", () => {
    expect(formatCost(1_200)).toBe("$1.2k");
    expect(formatCost(2_610)).toBe("$2.6k");
  });
});

// ─── formatHitRate ─────────────────────────────────────────────────────────

describe("formatHitRate", () => {
  it("returns '—' when no turns", () => {
    expect(formatHitRate(77, 0)).toBe("—");
  });

  it("returns percentage string with 1 decimal when turns > 0", () => {
    expect(formatHitRate(77, 10)).toBe("77.0%");
    expect(formatHitRate(77.34, 10)).toBe("77.3%");
    expect(formatHitRate(0, 1)).toBe("0.0%");
  });

  it("truncates beyond 1 decimal — never rounds 99.9x up to 100.0", () => {
    // 99.92 and 99.97 both display as 99.9%; only an exact 100 shows 100.0%.
    expect(formatHitRate(99.92, 10)).toBe("99.9%");
    expect(formatHitRate(99.95, 10)).toBe("99.9%");
    expect(formatHitRate(99.97, 10)).toBe("99.9%");
    expect(formatHitRate(99.997, 10)).toBe("99.9%");
    // true 100 (input=0, cacheWrite=0, cacheRead>0) is the only path to 100.0%
    expect(formatHitRate(100, 10)).toBe("100.0%");
  });
});

// ─── pickColumns ────────────────────────────────────────────────────────────

describe("pickColumns", () => {
  it("returns 6 cols for width >= 80", () => {
    const got = pickColumns(80);
    expect(got).toHaveLength(6);
    expect(got).toContain("cacheRead");
    expect(got).toContain("cacheWrite");
  });

  it("returns 4 cols for 50 <= width < 80", () => {
    const got = pickColumns(50);
    expect(got).toHaveLength(4);
    expect(got).toContain("input");
    expect(got).toContain("output");
    expect(got).toContain("hitRate");
    expect(got).toContain("cost");
    expect(got).not.toContain("cacheRead");
    expect(got).not.toContain("cacheWrite");
  });

  it("returns 2 cols for width < 50", () => {
    const got = pickColumns(30);
    expect(got).toHaveLength(2);
    expect(got).toEqual(["hitRate", "cost"]);
  });
});

// ─── formatCell ─────────────────────────────────────────────────────────────

describe("formatCell", () => {
  const agg: Aggregate = {
    input: 12_400,
    output: 800,
    reasoning: 0,
    imageOutput: 0,
    cacheRead: 41_200,
    cacheWrite: 0,
    cost: 0.07,
    turns: 1,
    hitRate: 77.4,
  };

  it("formats input as total prompt (input + cacheRead + cacheWrite)", () => {
    expect(formatCell("input", agg)).toBe("53.6k"); // 12.4k + 41.2k + 0
  });

  it("includes cacheWrite in total prompt", () => {
    const withW: Aggregate = { ...agg, cacheWrite: 12_300 };
    expect(formatCell("input", withW)).toBe("65.9k"); // 12.4k + 41.2k + 12.3k
  });

  it("formats output", () => {
    expect(formatCell("output", agg)).toBe("800");
  });

  it("formats cacheRead", () => {
    expect(formatCell("cacheRead", agg)).toBe("41.2k");
  });

  it("formats cacheWrite", () => {
    expect(formatCell("cacheWrite", agg)).toBe("—");
  });

  it("formats hitRate", () => {
    expect(formatCell("hitRate", agg)).toBe("77.4%");
  });

  it("formats cost", () => {
    expect(formatCell("cost", agg)).toBe("$0.07");
  });

  it("returns '—' for hitRate with zero turns", () => {
    const empty: Aggregate = { ...agg, turns: 0, hitRate: 0 };
    expect(formatCell("hitRate", empty)).toBe("—");
  });
});

// ─── formatOutputBreakdown ──────────────────────────────────────────────────

describe("formatOutputBreakdown", () => {
  const base: Aggregate = {
    input: 0,
    output: 1000,
    reasoning: 0,
    imageOutput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    turns: 1,
    hitRate: 0,
  };

  it("returns undefined when no provider reported a split", () => {
    expect(formatOutputBreakdown(base)).toBeUndefined();
  });

  it("labels reasoning and image tokens as inside Output", () => {
    expect(formatOutputBreakdown({ ...base, reasoning: 1200, imageOutput: 300 })).toBe(
      "Reasoning 1.2k  ·  Image 300  (both inside Output)",
    );
  });

  it("names only the reported half of the split", () => {
    expect(formatOutputBreakdown({ ...base, reasoning: 500 })).toBe("Reasoning 500  (inside Output)");
  });
});

// ─── pickModelDisplay ───────────────────────────────────────────────────────

describe("pickModelDisplay", () => {
  it("returns full name if short enough", () => {
    expect(pickModelDisplay("anthropic/claude-sonnet-4", 30)).toBe("anthropic/claude-sonnet-4");
  });

  it("truncates with ellipsis", () => {
    expect(pickModelDisplay("anthropic/claude-sonnet-4", 10)).toBe("anthropic…");
  });

  it("handles exactly maxLen", () => {
    expect(pickModelDisplay("abc", 3)).toBe("abc");
  });

  it("handles very short maxLen", () => {
    expect(pickModelDisplay("abc", 1)).toBe("a");
  });
});

// ─── formatRow ──────────────────────────────────────────────────────────────

describe("formatRow", () => {
  const agg: Aggregate = {
    input: 1000,
    output: 200,
    reasoning: 0,
    imageOutput: 0,
    cacheRead: 500,
    cacheWrite: 300,
    cost: 0.05,
    turns: 1,
    hitRate: 28,
  };
  const cols: ColumnId[] = ["input", "output", "hitRate", "cost"];
  const colWidths: Record<ColumnId, number> = {
    input: 6,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    hitRate: 5,
    cost: 6,
  };

  it("pads label and aligns columns", () => {
    const row = formatRow("Today", 10, agg, cols, colWidths);
    expect(row).toContain("Today");
    expect(row).toContain("1.8k"); // 1000+500+300
    expect(row).toContain("200");
  });
});

// ─── aggregate ───────────────────────────────────────────────────────────────

describe("aggregate", () => {
  const mk = (overrides: Record<string, unknown> = {}) => ({
    ts: Date.now(),
    model: "test/m",
    sessionFile: "sessions/p/test.jsonl",
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    ...overrides,
  });

  it("returns empty report for no entries", () => {
    const report = aggregate([]);
    expect(report.allTime.turns).toBe(0);
    expect(report.currentSession.turns).toBe(0);
    expect(report.byModel).toHaveLength(0);
  });

  it("accumulates single entry across all periods", () => {
    const report = aggregate([mk({ input: 100, output: 50, cacheRead: 200, cacheWrite: 10, cost: 0.01 })]);
    expect(report.allTime.turns).toBe(1);
    expect(report.today.turns).toBe(1);
    expect(report.allTime.hitRate).toBeCloseTo(64.5, 1);
    expect(report.byModel).toHaveLength(1);
    expect(report.byModel[0]!.model).toBe("test/m");
  });

  it("sums the reasoning and image breakdown without adding it to output", () => {
    const report = aggregate([
      mk({ output: 100, reasoning: 60, imageOutput: 10 }),
      mk({ output: 50, reasoning: 20 }),
    ]);
    expect(report.allTime.output).toBe(150);
    expect(report.allTime.reasoning).toBe(80);
    expect(report.allTime.imageOutput).toBe(10);
    expect(report.byModel[0]!.allTime.reasoning).toBe(80);
    expect(report.byModel[0]!.allTime.imageOutput).toBe(10);
  });

  it("keeps the breakdown at zero for entries written before pi 1.7.0", () => {
    const report = aggregate([mk({ output: 40 })]);
    expect(report.allTime.reasoning).toBe(0);
    expect(report.allTime.imageOutput).toBe(0);
    expect(report.allTime.output).toBe(40);
  });

  it("filters currentSession when file matches", () => {
    const report = aggregate(
      [
        mk({ input: 100, sessionFile: "a.jsonl" }),
        mk({ input: 200, sessionFile: "b.jsonl" }),
      ],
      "a.jsonl",
    );
    expect(report.currentSession.input).toBe(100);
    expect(report.allTime.input).toBe(300);
  });

  it("currentSession is zero when no file matches", () => {
    const report = aggregate([mk({ input: 100 })], "nonexistent.jsonl");
    expect(report.currentSession.turns).toBe(0);
    expect(report.allTime.turns).toBe(1);
  });

  it("groups by model correctly", () => {
    const report = aggregate([
      mk({ model: "a/a", input: 100, cost: 1 }),
      mk({ model: "b/b", input: 200, cost: 3 }),
      mk({ model: "a/a", input: 300, cost: 2 }),
    ]);
    expect(report.byModel).toHaveLength(2);
    expect(report.byModel[0]!.model).toBe("a/a");
    expect(report.byModel[0]!.allTime.cost).toBe(3);
    expect(report.byModel[0]!.allTime.input).toBe(400);
    expect(report.byModel[1]!.model).toBe("b/b");
  });

  it("only includes entries in today if timestamp is after midnight", () => {
    const yesterday = Date.now() - 25 * 60 * 60 * 1000;
    const today = Date.now();
    const report = aggregate([
      mk({ ts: yesterday, model: "x/x", input: 100 }),
      mk({ ts: today, model: "y/y", input: 200 }),
    ]);
    expect(report.today.input).toBe(200);
    expect(report.allTime.input).toBe(300);
  });

  it("computes hitRate correctly", () => {
    const report = aggregate([mk({ input: 100, output: 50, cacheRead: 300 })]);
    expect(report.allTime.hitRate).toBe(75);
  });

  it("hitRate is 0 when denominator is 0", () => {
    const report = aggregate([mk()]);
    expect(report.allTime.hitRate).toBe(0);
  });

  it("sorts models by most recent usage, then alphabetically", () => {
    const base = Date.now();
    const report = aggregate([
      mk({ model: "b/b", ts: base - 2000 }),
      mk({ model: "a/a", ts: base - 1000 }),
      mk({ model: "c/c", ts: base }),
    ]);
    expect(report.byModel[0]!.model).toBe("c/c");
    expect(report.byModel[1]!.model).toBe("a/a");
    expect(report.byModel[2]!.model).toBe("b/b");
  });

  it("falls back to alphabetical when last-used is the same", () => {
    const ts = Date.now();
    const report = aggregate([
      mk({ model: "b/b", ts }),
      mk({ model: "a/a", ts }),
    ]);
    expect(report.byModel[0]!.model).toBe("a/a");
    expect(report.byModel[1]!.model).toBe("b/b");
  });
});

// ─── UsageReportComponent hint ─────────────────────────────────────────────

/** Only the theme surface the report touches. */
const plainTheme = {
  fg: (_key: string, text: string) => text,
  bold: (text: string) => text,
} as any;

function reportWith(models: string[]): ReturnType<typeof aggregate> {
  return aggregate(
    models.map((model) => ({
      ts: Date.now(),
      model,
      sessionFile: "s",
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    })),
  );
}

function renderReport(report: ReturnType<typeof aggregate>): string {
  const component = new UsageReportComponent(plainTheme, report, () => {}, () => {});
  return stripTerminalSequences(component.render(100).join("\n"));
}

afterEach(() => {
  // Keybindings live in a module-level singleton; reset it per spec.
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
});

describe("UsageReportComponent hint", () => {
  it("names the default confirm key", () => {
    initTheme(undefined, false);
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
    expect(renderReport(reportWith(["a/a"]))).toContain("enter expand");
  });

  it("names a remapped confirm key instead", () => {
    initTheme(undefined, false);
    setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "space" }));
    const rendered = renderReport(reportWith(["a/a"]));
    expect(rendered).toContain("space expand");
    expect(rendered).not.toContain("enter expand");
  });
});

// ─── UsageReportComponent input ────────────────────────────────────────────
//
// The report is a live panel: q/Esc close it, r rebuilds it, ↑↓ move the model
// cursor, Enter / → expand a row and ← collapses it. Each case drives
// `handleInput` with the key the current bindings resolve to, so a changed
// binding surfaces here as a failure instead of a panel that ignores a key.

const ESC = "\x1b";
const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";

beforeEach(() => {
  initTheme(undefined, false);
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
});

function entry(
  model: string,
  extra: Partial<{ input: number; output: number; reasoning: number; imageOutput: number }> = {},
) {
  return {
    ts: Date.now(),
    model,
    sessionFile: "s",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    ...extra,
  };
}

function makePanel(
  report: ReturnType<typeof aggregate>,
  onRebuild?: () => Promise<ReturnType<typeof aggregate> | null>,
) {
  const done = vi.fn();
  const component = new UsageReportComponent(plainTheme, report, () => {}, done, onRebuild);
  /** Render and drop the escape sequences, so assertions read the visible text. */
  const render = () => stripTerminalSequences(component.render(100).join("\n"));
  return { component, done, render };
}

/** The one per-model row that carries the selection cursor. */
function cursorRow(rendered: string): string | undefined {
  return rendered.split("\n").find((line) => line.includes("→"));
}

describe("UsageReportComponent input", () => {
  it("closes on q and on the cancel binding", () => {
    for (const key of ["q", ESC]) {
      const { component, done } = makePanel(reportWith(["acme/one"]));
      component.handleInput(key);
      expect(done).toHaveBeenCalledTimes(1);
    }
  });

  it("moves the cursor with ↑↓ and stops at both ends", () => {
    const { component, render } = makePanel(reportWith(["acme/one", "acme/two"]));
    expect(cursorRow(render())).toContain("acme/one");

    component.handleInput(DOWN);
    expect(cursorRow(render())).toContain("acme/two");

    component.handleInput(DOWN); // last row: stays put
    expect(cursorRow(render())).toContain("acme/two");

    component.handleInput(UP);
    expect(cursorRow(render())).toContain("acme/one");

    component.handleInput(UP); // first row: stays put
    expect(cursorRow(render())).toContain("acme/one");
  });

  it("expands a row with confirm and collapses it again", () => {
    const { component, render } = makePanel(reportWith(["acme/one", "acme/two"]));
    component.handleInput(DOWN);
    component.handleInput(ENTER);

    const expanded = render();
    expect(expanded).toContain("enter collapse");
    // The child table repeats the slice labels under the model row.
    expect(expanded.match(/Session/g)?.length).toBe(2);

    component.handleInput(ENTER);
    expect(render()).toContain("enter expand");
    expect(render().match(/Session/g)?.length).toBe(1);
  });

  it("expands with → and collapses with ←", () => {
    const { component, render } = makePanel(reportWith(["acme/one"]));

    component.handleInput(RIGHT);
    expect(render()).toContain("enter collapse");

    component.handleInput(LEFT);
    expect(render()).toContain("enter expand");
  });

  it("leaves a collapsed row alone on ←", () => {
    const { component, render } = makePanel(reportWith(["acme/one"]));
    component.handleInput(LEFT);
    expect(render()).toContain("enter expand");
  });

  it("scrolls the model window and says what is off-screen", () => {
    const models = Array.from({ length: 8 }, (_, i) => `acme/m${i + 1}`);
    const { component, render } = makePanel(reportWith(models));

    expect(render()).toContain("2 more below");
    expect(render()).not.toContain("more above");

    for (let i = 0; i < 6; i++) component.handleInput(DOWN);
    expect(render()).toContain("1 more above");
    expect(render()).toContain("1 more below");

    // Walking back up past the top of the window pulls the window with it.
    for (let i = 0; i < 6; i++) component.handleInput(UP);
    expect(render()).not.toContain("more above");
    expect(cursorRow(render())).toContain("acme/m1");
  });

  it("rebuilds on r and adopts the new report", async () => {
    const onRebuild = vi.fn(async () => reportWith(["acme/one", "acme/two"]));
    const { component, render } = makePanel(reportWith(["acme/one"]), onRebuild);

    component.handleInput("r");
    expect(onRebuild).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => expect(render()).toContain("2 models"));
    expect(render()).toContain("acme/two");
  });

  it("ignores r while a rebuild is running and keeps the report when it returns nothing", async () => {
    let settle!: (value: ReturnType<typeof aggregate> | null) => void;
    const onRebuild = vi.fn(
      () => new Promise<ReturnType<typeof aggregate> | null>((resolve) => { settle = resolve; }),
    );
    const { component, render } = makePanel(reportWith(["acme/one"]), onRebuild);

    component.handleInput("r");
    component.handleInput("r");
    expect(onRebuild).toHaveBeenCalledTimes(1);
    expect(render()).toContain("Rebuilding stats");

    settle(null);
    await vi.waitFor(() => expect(render()).not.toContain("Rebuilding stats"));
    expect(render()).toContain("acme/one");
  });

  it("renders the empty state when nothing was recorded", () => {
    const { component, render } = makePanel(reportWith([]));
    component.handleInput(DOWN); // no rows to move through

    const rendered = render();
    expect(rendered).toContain("No usage data recorded yet.");
    expect(rendered).toContain("Start a session to begin tracking.");
    expect(rendered).toContain("q close");
    expect(rendered).not.toContain("expand");
  });

  it("spells out the reasoning and image split under the table", () => {
    const report = aggregate([entry("acme/one", { output: 9000, reasoning: 5000, imageOutput: 2000 })]);
    const { render } = makePanel(report);

    expect(render()).toContain("Reasoning 5.0k");
    expect(render()).toContain("Image 2.0k");
    expect(render()).toContain("(both inside Output)");
  });
});
