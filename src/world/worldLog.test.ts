import { describe, expect, it } from "vitest";
import { FakePanelButton, FakePanelDocument } from "../../test/support/fakePanelDom.ts";
import type { BuildLogEntry } from "../server/buildLogStore.ts";
import {
  DEFAULT_WORLD_LOG_MAX_ENTRIES,
  buildBotNameLookup,
  createWorldLogPanel,
  formatBuildLogEntries,
  formatBuildLogEntry,
  formatBuildLogTimestamp,
} from "./worldLog.ts";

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
    const doc = new FakePanelDocument();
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

      if (!(toggleBtn instanceof FakePanelButton) || !(closeBtn instanceof FakePanelButton)) {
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
    const doc = new FakePanelDocument();
    const panel = createWorldLogPanel(doc.body, { visible: false });

    try {
      const styleEl = doc.getElementById("bot-world-log-styles");
      expect(styleEl?.textContent).toContain(".bw-world-log[hidden]");

      const root = doc.body.children[0];
      const toggleBtn = doc.body.findAll((el) => el.className === "bw-world-log-toggle")[0];
      const section = doc.getElementById("bw-world-log-panel");
      if (!(toggleBtn instanceof FakePanelButton)) {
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

  it("keeps plain names for single-provider rosters and appends provider tags when multiple providers are present", () => {
    const singleProvider = buildBotNameLookup([
      { id: "grok-1", name: "QA", provider: "grok", providerLabel: "Grok Bot" },
      { id: "grok-2", name: "Ada", provider: "grok", providerLabel: "Grok Bot" },
    ]);
    expect(singleProvider.namesById.get("grok-1")).toBe("QA");
    expect(singleProvider.namesById.get("grok-2")).toBe("Ada");

    const multiProvider = buildBotNameLookup([
      { id: "grok-1", name: "QA", provider: "grok", providerLabel: "Grok Bot" },
      { id: "orca:qa-1", name: "QA", provider: "orca", providerLabel: "Orca" },
      {
        id: "openbot:agent-1",
        name: "Ru'latrixia",
        provider: "openbot",
        providerLabel: "OpenBot",
      },
      { id: "hermes:default", name: "Hermes", provider: "hermes", providerLabel: "Hermes" },
    ]);
    expect(multiProvider.namesById.get("grok-1")).toBe("QA · Grok");
    expect(multiProvider.namesById.get("orca:qa-1")).toBe("QA · Orca");
    expect(multiProvider.namesById.get("openbot:agent-1")).toBe("Ru'latrixia · OpenBot");
    expect(multiProvider.namesById.get("hermes:default")).toBe("Hermes");

    // When two providers both have a bot literally named "Hermes", both stay disambiguated.
    const collidingHermes = buildBotNameLookup([
      { id: "grok-h", name: "Hermes", provider: "grok", providerLabel: "Grok Bot" },
      { id: "hermes:default", name: "Hermes", provider: "hermes", providerLabel: "Hermes" },
    ]);
    expect(collidingHermes.namesById.get("grok-h")).toBe("Hermes · Grok");
    expect(collidingHermes.namesById.get("hermes:default")).toBe("Hermes · Hermes");
  });
});
