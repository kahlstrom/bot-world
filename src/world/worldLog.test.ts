import { describe, expect, it } from "vitest";
import type { BuildLogEntry } from "../server/buildLogStore.ts";
import {
  DEFAULT_WORLD_LOG_MAX_ENTRIES,
  buildBotNameLookup,
  createWorldLogPanel,
  formatBuildLogEntries,
  formatBuildLogEntry,
  formatBuildLogTimestamp,
  type WorldLogDomButton,
  type WorldLogDomDocument,
  type WorldLogDomElement,
  type WorldLogHost,
  type WorldLogKeyEvent,
} from "./worldLog.ts";

class FakeLogElement implements WorldLogDomElement<FakeLogElement> {
  readonly tagName: string;
  id = "";
  className = "";
  hidden: boolean | string = false;
  textContent: string | null = "";
  parentNode: FakeLogElement | null = null;
  readonly children: FakeLogElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly keydownListeners = new Set<(event: WorldLogKeyEvent) => void>();

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(node: FakeLogElement): FakeLogElement {
    if (node.parentNode !== null) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node: FakeLogElement): FakeLogElement {
    const idx = this.children.indexOf(node);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  addEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void {
    if (type === "keydown") {
      this.keydownListeners.add(listener);
    }
  }

  removeEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void {
    if (type === "keydown") {
      this.keydownListeners.delete(listener);
    }
  }

  dispatchKeyDown(key: string): { readonly defaultPrevented: boolean } {
    let defaultPrevented = false;
    const event: WorldLogKeyEvent = {
      key,
      preventDefault: () => {
        defaultPrevented = true;
      },
    };
    for (const listener of [...this.keydownListeners]) {
      listener(event);
    }
    return { defaultPrevented };
  }

  findAll(predicate: (el: FakeLogElement) => boolean): FakeLogElement[] {
    const matches: FakeLogElement[] = [];
    const visit = (node: FakeLogElement): void => {
      if (predicate(node)) {
        matches.push(node);
      }
      for (const child of node.children) {
        visit(child);
      }
    };
    visit(this);
    return matches;
  }
}

class FakeLogButton extends FakeLogElement implements WorldLogDomButton<FakeLogElement> {
  type = "button";
  readonly clickListeners = new Set<() => void>();
  private readonly doc: FakeLogDocument;

  constructor(doc: FakeLogDocument) {
    super("button");
    this.doc = doc;
  }

  focus(): void {
    this.doc.focusedElement = this;
  }

  private mutateListener(
    op: "add" | "remove",
    args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: (event: WorldLogKeyEvent) => void],
  ): void {
    if (args[0] === "click") {
      if (op === "add") {
        this.clickListeners.add(args[1]);
      } else {
        this.clickListeners.delete(args[1]);
      }
      return;
    }
    if (op === "add") {
      super.addEventListener("keydown", args[1]);
    } else {
      super.removeEventListener("keydown", args[1]);
    }
  }

  override addEventListener(type: "click", listener: () => void): void;
  override addEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
  override addEventListener(
    ...args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: (event: WorldLogKeyEvent) => void]
  ): void {
    this.mutateListener("add", args);
  }

  override removeEventListener(type: "click", listener: () => void): void;
  override removeEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
  override removeEventListener(
    ...args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: (event: WorldLogKeyEvent) => void]
  ): void {
    this.mutateListener("remove", args);
  }

  click(): void {
    for (const listener of [...this.clickListeners]) {
      listener();
    }
  }
}

class FakeLogHost extends FakeLogElement implements WorldLogHost<FakeLogElement, FakeLogButton> {
  readonly ownerDocument: FakeLogDocument;

  constructor(doc: FakeLogDocument) {
    super("body");
    this.ownerDocument = doc;
  }
}

class FakeLogDocument implements WorldLogDomDocument<FakeLogElement, FakeLogButton> {
  readonly head = new FakeLogElement("head");
  readonly body: FakeLogHost;
  focusedElement: FakeLogElement | null = null;

  constructor() {
    this.body = new FakeLogHost(this);
  }

  createElement(tagName: "button"): FakeLogButton;
  createElement(tagName: string): FakeLogElement;
  createElement(tagName: string): FakeLogElement {
    if (tagName.toLowerCase() === "button") {
      return new FakeLogButton(this);
    }
    return new FakeLogElement(tagName);
  }

  getElementById(id: string): FakeLogElement | null {
    return (
      this.head.findAll((el) => el.id === id)[0] ??
      this.body.findAll((el) => el.id === id)[0] ??
      null
    );
  }
}

describe("build-log formatting helpers", () => {
  it("formats relative timestamps across seconds, minutes, hours, days, future skew, and non-finite inputs", () => {
    const now = 1_760_000_000_000;
    expect(formatBuildLogTimestamp(now, now)).toBe("just now");
    expect(formatBuildLogTimestamp(now - 4_999, now)).toBe("just now");
    expect(formatBuildLogTimestamp(now + 10_000, now)).toBe("just now");
    expect(formatBuildLogTimestamp(now - 5_000, now)).toBe("5s ago");
    expect(formatBuildLogTimestamp(now - 59_000, now)).toBe("59s ago");
    expect(formatBuildLogTimestamp(now - 60_000, now)).toBe("1m ago");
    expect(formatBuildLogTimestamp(now - 45 * 60_000, now)).toBe("45m ago");
    expect(formatBuildLogTimestamp(now - 2 * 3_600_000, now)).toBe("2h ago");
    expect(formatBuildLogTimestamp(now - 3 * 86_400_000, now)).toBe("3d ago");
    expect(formatBuildLogTimestamp(Number.NaN, now)).toBe("just now");
    expect(formatBuildLogTimestamp(now - 10_000, Number.POSITIVE_INFINITY)).toBe("just now");
  });

  it("formats single entries with bot display name lookup, botId fallback, and optional reason", () => {
    const now = 1_760_000_060_000;
    const names = new Map<string, string>([
      ["bot-alpha", "Ada"],
      ["bot-blank-name", "   "],
    ]);

    const named = formatBuildLogEntry(
      {
        id: "e1",
        timestamp: now - 30_000,
        botId: "bot-alpha",
        action: "place-item",
        summary: "Placed oak desk at (4, 5)",
        reason: "Needed a quiet workstation",
        revision: 3,
      },
      names,
      now,
    );
    expect(named).toEqual({
      id: "e1",
      botLabel: "Ada",
      botId: "bot-alpha",
      action: "place-item",
      summary: "Placed oak desk at (4, 5)",
      reason: "Needed a quiet workstation",
      revision: 3,
      timestamp: now - 30_000,
      timeLabel: "30s ago",
      isoTimestamp: new Date(now - 30_000).toISOString(),
    });

    const fallback = formatBuildLogEntry(
      {
        id: "e2",
        timestamp: now - 2_000,
        botId: "bot-unknown",
        action: "expand",
        summary: "Expanded map south by 10",
      },
      names,
      now,
    );
    expect(fallback.botLabel).toBe("bot-unknown");
    expect(fallback.reason).toBeNull();
    expect(fallback.revision).toBeNull();
    expect(fallback.timeLabel).toBe("just now");

    const blankNameFallback = formatBuildLogEntry(
      {
        id: "e3",
        timestamp: now - 10_000,
        botId: "bot-blank-name",
        action: "persona",
        summary: "Updated persona",
        reason: "   ",
      },
      names,
      now,
    );
    expect(blankNameFallback.botLabel).toBe("bot-blank-name");
    expect(blankNameFallback.reason).toBeNull();
  });

  it("sorts newest first with revision and append-order tie-breakers, excludes roster-only bots, and caps count", () => {
    const now = 1_760_000_200_000;
    const { namesById, rosterOnlyIds } = buildBotNameLookup([
      { id: "bot-a", name: "Ada", rosterOnly: false },
      { id: "bot-b", name: "Bram", rosterOnly: false },
      { id: "bot-private", name: "Notebook", rosterOnly: true },
    ]);

    const entries: readonly BuildLogEntry[] = [
      {
        id: "oldest",
        timestamp: now - 120_000,
        botId: "bot-a",
        action: "place-item",
        summary: "Built floor",
        revision: 1,
      },
      {
        id: "private-should-hide",
        timestamp: now - 1_000,
        botId: "bot-private",
        action: "persona",
        summary: "Should never appear",
        revision: 99,
      },
      {
        id: "same-ts-earlier",
        timestamp: now - 30_000,
        botId: "bot-b",
        action: "place-item",
        summary: "First at T",
        revision: 2,
      },
      {
        id: "same-ts-later-rev",
        timestamp: now - 30_000,
        botId: "bot-a",
        action: "place-item",
        summary: "Higher revision at T",
        revision: 3,
      },
      {
        id: "newest",
        timestamp: now - 10_000,
        botId: "bot-b",
        action: "expand",
        summary: "Expanded east",
        reason: "Room for a garden",
        revision: 4,
      },
    ];

    const formatted = formatBuildLogEntries(entries, namesById, {
      nowMs: now,
      rosterOnlyIds,
    });
    expect(formatted.map((e) => e.id)).toEqual([
      "newest",
      "same-ts-later-rev",
      "same-ts-earlier",
      "oldest",
    ]);
    expect(formatted[0]?.botLabel).toBe("Bram");
    expect(formatted[0]?.reason).toBe("Room for a garden");

    // Equal timestamp and no revisions -> later array index comes first.
    const sameTsNoRev = formatBuildLogEntries(
      [
        { id: "first", timestamp: now - 5_000, botId: "bot-a", action: "a", summary: "First" },
        { id: "second", timestamp: now - 5_000, botId: "bot-a", action: "a", summary: "Second" },
      ],
      namesById,
      { nowMs: now },
    );
    expect(sameTsNoRev.map((e) => e.id)).toEqual(["second", "first"]);

    // Respects maxEntries cap.
    const many: BuildLogEntry[] = [];
    for (let i = 0; i < DEFAULT_WORLD_LOG_MAX_ENTRIES + 5; i += 1) {
      many.push({
        id: `entry-${i}`,
        timestamp: now - (100 - i) * 1_000,
        botId: "bot-a",
        action: "place-item",
        summary: `Action ${i}`,
      });
    }
    const capped = formatBuildLogEntries(many, namesById, { nowMs: now });
    expect(capped).toHaveLength(DEFAULT_WORLD_LOG_MAX_ENTRIES);
    expect(capped[0]?.id).toBe(`entry-${DEFAULT_WORLD_LOG_MAX_ENTRIES + 4}`);
  });
});

describe("createWorldLogPanel DOM behavior", () => {
  it("mounts collapsed by default, toggles open/closed, renders entries newest first, refreshes timestamps, handles Escape, and cleans up", () => {
    const doc = new FakeLogDocument();
    const panel = createWorldLogPanel(doc.body);

    try {
      const styleEl = doc.getElementById("bot-world-log-styles");
      expect(styleEl).not.toBeNull();
      expect(styleEl?.textContent).toContain("--bw-footer-height");

      const root = doc.body.children[0];
      expect(root).toBeDefined();
      const toggleBtn = doc.body.findAll((el) => el.className === "bw-world-log-toggle")[0];
      const section = doc.getElementById("bw-world-log-panel");
      const closeBtn = doc.body.findAll((el) => el.className === "bw-world-log-close")[0];
      const emptyEl = doc.body.findAll((el) => el.className === "bw-world-log-empty")[0];
      const listEl = doc.body.findAll((el) => el.className === "bw-world-log-list")[0];

      if (!(toggleBtn instanceof FakeLogButton) || !(closeBtn instanceof FakeLogButton)) {
        throw new Error("Expected toggle and close buttons");
      }

      // Collapsed by default.
      expect(panel.isOpen()).toBe(false);
      expect(section?.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(toggleBtn.getAttribute("aria-controls")).toBe("bw-world-log-panel");
      expect(toggleBtn.textContent).toBe("World Log");

      // Expand when empty shows empty state cleanly.
      toggleBtn.click();
      expect(panel.isOpen()).toBe(true);
      expect(section?.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
      expect(emptyEl?.hidden).toBe(false);
      expect(listEl?.hidden).toBe(true);

      // Update with live entries (oldest first in raw array -> rendered newest first).
      const t0 = 1_760_001_000_000;
      panel.update(
        {
          entries: [
            {
              id: "log-1",
              timestamp: t0 - 65_000,
              botId: "bot-alpha",
              action: "place-item",
              summary: "Placed workbench at (3, 3)",
              reason: "Building a workshop",
              revision: 1,
            },
            {
              id: "log-2",
              timestamp: t0 - 10_000,
              botId: "bot-orphan",
              action: "expand",
              summary: "Expanded east by 8",
              revision: 2,
            },
            {
              id: "log-private",
              timestamp: t0 - 1_000,
              botId: "bot-notebook",
              action: "persona",
              summary: "Must not render",
              revision: 3,
            },
          ],
          bots: [
            { id: "bot-alpha", name: "Ada", rosterOnly: false },
            { id: "bot-notebook", name: "Notebook", rosterOnly: true },
          ],
        },
        t0,
      );

      expect(toggleBtn.textContent).toBe("World Log (2)");
      expect(emptyEl?.hidden).toBe(true);
      expect(listEl?.hidden).toBe(false);
      expect(listEl?.children).toHaveLength(2);

      const firstItem = listEl?.children[0];
      const secondItem = listEl?.children[1];
      expect(firstItem?.getAttribute("data-entry-id")).toBe("log-2");
      expect(firstItem?.findAll((el) => el.getAttribute("data-log-field") === "bot")[0]?.textContent).toBe(
        "bot-orphan",
      );
      expect(
        firstItem?.findAll((el) => el.getAttribute("data-log-field") === "summary")[0]?.textContent,
      ).toBe("Expanded east by 8");
      expect(
        firstItem?.findAll((el) => el.getAttribute("data-log-field") === "time")[0]?.textContent,
      ).toBe("10s ago");
      expect(firstItem?.findAll((el) => el.getAttribute("data-log-field") === "reason")).toHaveLength(
        0,
      );

      expect(secondItem?.getAttribute("data-entry-id")).toBe("log-1");
      expect(
        secondItem?.findAll((el) => el.getAttribute("data-log-field") === "bot")[0]?.textContent,
      ).toBe("Ada");
      expect(
        secondItem?.findAll((el) => el.getAttribute("data-log-field") === "reason")[0]?.textContent,
      ).toBe("Building a workshop");
      expect(
        secondItem?.findAll((el) => el.getAttribute("data-log-field") === "time")[0]?.textContent,
      ).toBe("1m ago");

      // Refresh timestamps in place without rebuilding list items.
      panel.refreshTimestamps(t0 + 25_000);
      expect(listEl?.children[0]).toBe(firstItem);
      expect(
        firstItem?.findAll((el) => el.getAttribute("data-log-field") === "time")[0]?.textContent,
      ).toBe("35s ago");

      // Escape inside panel collapses it and restores focus to toggle button.
      const escResult = root?.dispatchKeyDown("Escape");
      expect(escResult?.defaultPrevented).toBe(true);
      expect(panel.isOpen()).toBe(false);
      expect(section?.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(doc.focusedElement).toBe(toggleBtn);

      // Re-open and close via close button.
      toggleBtn.click();
      expect(panel.isOpen()).toBe(true);
      closeBtn.click();
      expect(panel.isOpen()).toBe(false);
      expect(doc.focusedElement).toBe(toggleBtn);
    } finally {
      panel.destroy();
    }

    expect(doc.body.children).toHaveLength(0);
  });

  it("supports initial hidden visibility and toggling visibility without allowing open while hidden", () => {
    const doc = new FakeLogDocument();
    const panel = createWorldLogPanel(doc.body, { visible: false });

    try {
      const styleEl = doc.getElementById("bot-world-log-styles");
      expect(styleEl?.textContent).toContain(".bw-world-log[hidden]");

      const root = doc.body.children[0];
      const toggleBtn = doc.body.findAll((el) => el.className === "bw-world-log-toggle")[0];
      const section = doc.getElementById("bw-world-log-panel");
      if (!(toggleBtn instanceof FakeLogButton)) {
        throw new Error("Expected toggle button");
      }

      expect(panel.isVisible()).toBe(false);
      expect(root?.hidden).toBe(true);
      expect(panel.isOpen()).toBe(false);

      // Cannot open while hidden.
      panel.setOpen(true);
      expect(panel.isOpen()).toBe(false);
      expect(section?.hidden).toBe(true);

      // Showing reveals root and allows opening.
      panel.setVisible(true);
      expect(panel.isVisible()).toBe(true);
      expect(root?.hidden).toBe(false);

      toggleBtn.click();
      expect(panel.isOpen()).toBe(true);
      expect(section?.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

      // Hiding again collapses the open panel and hides the root.
      panel.setVisible(false);
      expect(panel.isVisible()).toBe(false);
      expect(root?.hidden).toBe(true);
      expect(panel.isOpen()).toBe(false);
      expect(section?.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    } finally {
      panel.destroy();
    }
  });
});
