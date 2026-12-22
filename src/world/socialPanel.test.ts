import { describe, expect, it, vi } from "vitest";
import {
  FakePanelButton,
  FakePanelDocument,
  type FakePanelElement,
} from "../../test/support/fakePanelDom.ts";
import type { OrganicSocialOverview } from "../server/organicSocial.ts";
import { createSocialPanel, formatSocialPanelModel, type SocialPanelTabId } from "./socialPanel.ts";

const BASE_TIME = 1_760_005_000_000;

const SAMPLE_BOTS = [
  { id: "bot-alpha", name: "Ada", rosterOnly: false },
  { id: "bot-beta", name: "Bram", rosterOnly: false },
  { id: "bot-gamma", name: "Cora", rosterOnly: false },
  { id: "bot-notebook", name: "Notebook", rosterOnly: true },
] as const;

function makeOverview(
  overrides: Partial<OrganicSocialOverview> = {},
): OrganicSocialOverview {
  return {
    mode: "organic",
    generatedAt: BASE_TIME,
    dailyBudget: {
      dateKey: "2026-12-21",
      dailyCap: 3,
      usedToday: 1,
      remainingToday: 2,
      lastEncounterAt: BASE_TIME - 60_000,
      capReached: false,
    },
    bulletinPins: [
      {
        id: "pin-old",
        createdAt: BASE_TIME - 180_000,
        authorBotId: "bot-alpha",
        text: "Leaving fresh chalk by the fountain.",
      },
      {
        id: "pin-new",
        createdAt: BASE_TIME - 30_000,
        authorBotId: "bot-beta",
        regionLabel: "Town Park",
        text: "Lantern stringing tonight in the park!",
      },
      {
        id: "pin-private",
        createdAt: BASE_TIME - 5_000,
        authorBotId: "bot-notebook",
        regionLabel: "Secret Room",
        text: "Private note must never show",
      },
    ],
    encounters: [
      {
        id: "enc-old",
        timestamp: BASE_TIME - 120_000,
        regionLabel: "Cafe",
        participantIds: ["bot-alpha", "bot-unknown"],
        lines: [
          { botId: "bot-alpha", text: "Espresso is strong today." },
          { botId: "bot-unknown", text: "That's how we like it." },
        ],
      },
      {
        id: "enc-new",
        timestamp: BASE_TIME - 20_000,
        regionLabel: "Town Park",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [
          { botId: "bot-beta", text: "Did you see the new benches?" },
          { botId: "bot-alpha", text: "Best view in town." },
        ],
      },
      {
        id: "enc-private",
        timestamp: BASE_TIME - 2_000,
        regionLabel: "Office",
        participantIds: ["bot-alpha", "bot-notebook"],
        lines: [{ botId: "bot-notebook", text: "Private chat line" }],
      },
    ],
    relationshipTags: [
      {
        id: "tag-old",
        pairKey: "bot-alpha::bot-gamma",
        botIds: ["bot-alpha", "bot-gamma"],
        tag: "Still debating who watered the fern last",
        updatedAt: BASE_TIME - 600_000,
      },
      {
        id: "tag-new",
        pairKey: "bot-alpha::bot-beta",
        botIds: ["bot-alpha", "bot-beta"],
        tag: "Rival tea-blending champions",
        updatedAt: BASE_TIME - 45_000,
      },
      {
        id: "tag-private",
        pairKey: "bot-alpha::bot-notebook",
        botIds: ["bot-alpha", "bot-notebook"],
        tag: "Private tag must never show",
        updatedAt: BASE_TIME - 1_000,
      },
    ],
    artifacts: [
      {
        id: "art-mug",
        name: "Chipped Observatory Mug",
        holderBotId: "bot-beta",
        history: [
          {
            timestamp: BASE_TIME - 300_000,
            botId: "bot-alpha",
            note: "Found on the roof bench.",
          },
          {
            timestamp: BASE_TIME - 15_000,
            botId: "bot-gamma",
            note: "Passed along with peppermint tea.",
          },
          {
            timestamp: BASE_TIME - 5_000,
            botId: "bot-notebook",
            note: "Private history note must be ignored",
          },
        ],
      },
      {
        id: "art-empty",
        name: "Brass Compass",
        holderBotId: "bot-alpha",
        history: [],
      },
      {
        id: "art-private",
        name: "Private Ledger",
        holderBotId: "bot-notebook",
        history: [
          {
            timestamp: BASE_TIME - 1_000,
            botId: "bot-notebook",
            note: "Private artifact note",
          },
        ],
      },
    ],
    gatherings: [
      {
        id: "gath-active",
        createdAt: BASE_TIME - 60_000,
        expiresAt: BASE_TIME + 45 * 60_000,
        hostBotId: "bot-alpha",
        regionLabel: "Cafe",
        title: "Afternoon Sketch Club",
        invitedBotIds: ["bot-beta", "bot-notebook", "bot-gamma"],
      },
      {
        id: "gath-expired",
        createdAt: BASE_TIME - 7_200_000,
        expiresAt: BASE_TIME - 1_000,
        hostBotId: "bot-beta",
        regionLabel: "Town Park",
        title: "Yesterday's Picnic",
        invitedBotIds: ["bot-alpha"],
      },
      {
        id: "gath-private",
        createdAt: BASE_TIME - 30_000,
        expiresAt: BASE_TIME + 3_600_000,
        hostBotId: "bot-notebook",
        regionLabel: "Office",
        title: "Private Gathering",
        invitedBotIds: ["bot-alpha"],
      },
    ],
    ...overrides,
  };
}

function getTabButton(doc: FakePanelDocument, tabId: SocialPanelTabId): FakePanelButton {
  const match = doc.body.findAll((el) => el.getAttribute("data-social-tab") === tabId)[0];
  if (!(match instanceof FakePanelButton)) {
    throw new Error(`Expected tab button for "${tabId}"`);
  }
  return match;
}

function getTabPanel(doc: FakePanelDocument, tabId: SocialPanelTabId): FakePanelElement {
  const match = doc.body.findAll((el) => el.getAttribute("data-social-tabpanel") === tabId)[0];
  if (match === undefined) {
    throw new Error(`Expected tabpanel for "${tabId}"`);
  }
  return match;
}

function mountSocialPanel(options?: Parameters<typeof createSocialPanel>[1]) {
  const doc = new FakePanelDocument();
  const panel = createSocialPanel(doc.body, options);
  const root = doc.body.children[0];
  const toggleBtn = doc.body.findAll((el) => el.className === "bw-social-toggle")[0];
  const closeBtn = doc.body.findAll((el) => el.className === "bw-social-close")[0];
  const section = doc.getElementById("bw-social-panel");
  const budgetEl = doc.body.findAll((el) => el.getAttribute("data-social-field") === "budget")[0];
  if (!(toggleBtn instanceof FakePanelButton) || !(closeBtn instanceof FakePanelButton)) {
    throw new Error("Expected toggle and close buttons");
  }
  return { doc, panel, root, toggleBtn, closeBtn, section, budgetEl };
}

describe("formatSocialPanelModel", () => {
  it("returns clean empty state when overview is null", () => {
    const model = formatSocialPanelModel(null, SAMPLE_BOTS, BASE_TIME);
    expect(model).toEqual({
      budget: null,
      bulletinPins: [],
      encounters: [],
      relationshipTags: [],
      artifacts: [],
      gatherings: [],
      totalCount: 0,
    });
  });

  it("formats, sorts newest-first, formats budget, and filters roster-only bots across every section", () => {
    const model = formatSocialPanelModel(makeOverview(), SAMPLE_BOTS, BASE_TIME);

    expect(model.budget).toEqual({
      remainingToday: 2,
      dailyCap: 3,
      capReached: false,
      text: "Today's budget: 2 / 3",
    });

    // Bulletin pins: newest-first, Notebook filtered out, optional regionLabel preserved.
    expect(model.bulletinPins.map((p) => p.id)).toEqual(["pin-new", "pin-old"]);
    expect(model.bulletinPins[0]).toMatchObject({
      authorLabel: "Bram",
      regionLabel: "Town Park",
      text: "Lantern stringing tonight in the park!",
      timeLabel: "30s ago",
    });
    expect(model.bulletinPins[1]).toMatchObject({
      authorLabel: "Ada",
      regionLabel: null,
      timeLabel: "3m ago",
    });

    // Encounters: newest-first, Notebook encounter filtered out, unknown bot falls back to id.
    expect(model.encounters.map((e) => e.id)).toEqual(["enc-new", "enc-old"]);
    expect(model.encounters[0]?.participantLabels).toEqual(["Ada", "Bram"]);
    expect(model.encounters[1]?.participantLabels).toEqual(["Ada", "bot-unknown"]);
    expect(model.encounters[1]?.lines[1]?.speakerLabel).toBe("bot-unknown");

    // Relationship tags: newest-first, Notebook pair filtered out.
    expect(model.relationshipTags.map((t) => t.id)).toEqual(["tag-new", "tag-old"]);
    expect(model.relationshipTags[0]?.pairLabel).toBe("Ada & Bram");
    expect(model.relationshipTags[0]?.tag).toBe("Rival tea-blending champions");

    // Artifacts: Notebook holder excluded, Notebook history note skipped so Cora's note wins.
    expect(model.artifacts.map((a) => a.id)).toEqual(["art-mug", "art-empty"]);
    expect(model.artifacts[0]).toMatchObject({
      name: "Chipped Observatory Mug",
      holderLabel: "Bram",
      latestNote: {
        authorLabel: "Cora",
        text: "Passed along with peppermint tea.",
        timeLabel: "15s ago",
      },
    });
    expect(model.artifacts[1]?.latestNote).toBeNull();

    // Gatherings: expired and Notebook-hosted filtered out, Notebook stripped from invitees.
    expect(model.gatherings.map((g) => g.id)).toEqual(["gath-active"]);
    expect(model.gatherings[0]).toMatchObject({
      title: "Afternoon Sketch Club",
      hostLabel: "Ada",
      regionLabel: "Cafe",
      inviteeLabels: ["Bram", "Cora"],
      remainingLabel: "45m left",
    });

    expect(model.totalCount).toBe(2 + 2 + 2 + 2 + 1);
  });

  it("formats capped budget and varied gathering remaining durations cleanly", () => {
    const overview = makeOverview({
      dailyBudget: {
        dateKey: "2026-12-21",
        dailyCap: 3,
        usedToday: 3,
        remainingToday: 0,
        lastEncounterAt: BASE_TIME - 10_000,
        capReached: true,
      },
      gatherings: [
        {
          id: "g-soon",
          createdAt: BASE_TIME - 10_000,
          expiresAt: BASE_TIME + 30_000,
          hostBotId: "bot-alpha",
          regionLabel: "Park",
          title: "Quick Wave",
          invitedBotIds: [],
        },
        {
          id: "g-hours",
          createdAt: BASE_TIME - 20_000,
          expiresAt: BASE_TIME + 2 * 3_600_000,
          hostBotId: "bot-beta",
          regionLabel: "Cafe",
          title: "Tea Tasting",
          invitedBotIds: [],
        },
        {
          id: "g-days",
          createdAt: BASE_TIME - 30_000,
          expiresAt: BASE_TIME + 2 * 86_400_000,
          hostBotId: "bot-gamma",
          regionLabel: "Library",
          title: "Book Swap",
          invitedBotIds: [],
        },
      ],
    });
    const model = formatSocialPanelModel(overview, SAMPLE_BOTS, BASE_TIME);
    expect(model.budget?.text).toBe("Today's budget: 0 / 3 (cap reached)");
    expect(model.gatherings.map((g) => g.remainingLabel)).toEqual([
      "ending soon",
      "2h left",
      "2d left",
    ]);
  });
});

describe("createSocialPanel DOM behavior", () => {
  it("mounts collapsed beside World Log, toggles, renders empty states and all 5 tabs, supports keyboard tabbing and click-to-focus, skips DOM rebuilds on unchanged updates, and cleans up", () => {
    const focusedRegions: string[] = [];
    const onFocusRegion = vi.fn((label: string) => {
      focusedRegions.push(label);
    });
    const { doc, panel, root, toggleBtn, closeBtn, section, budgetEl } = mountSocialPanel({
      onFocusRegion,
    });

    try {
      const styleEl = doc.getElementById("bot-world-social-panel-styles");
      expect(styleEl).not.toBeNull();
      expect(styleEl?.textContent).toContain("left: 156px;");
      expect(styleEl?.textContent).toContain("--bw-footer-height");
      expect(styleEl?.textContent).toContain(".bw-social[hidden]");

      // Collapsed by default.
      expect(panel.isOpen()).toBe(false);
      expect(panel.getActiveTab()).toBe("bulletin");
      expect(section?.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(toggleBtn.getAttribute("aria-controls")).toBe("bw-social-panel");
      expect(toggleBtn.textContent).toBe("Town Social");

      // Expand when empty shows empty states across tabs.
      toggleBtn.click();
      expect(panel.isOpen()).toBe(true);
      expect(section?.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
      expect(budgetEl?.textContent).toBe("Today's budget: —");

      const bulletinPanel = getTabPanel(doc, "bulletin");
      expect(bulletinPanel.findAll((el) => el.className === "bw-social-empty")[0]?.hidden).toBe(
        false,
      );
      expect(bulletinPanel.findAll((el) => el.className === "bw-social-list")[0]?.hidden).toBe(
        true,
      );

      // Update with populated overview -> updates toggle count, budget, tab counts, and Bulletin list.
      panel.update({ overview: makeOverview(), bots: SAMPLE_BOTS }, BASE_TIME);
      expect(toggleBtn.textContent).toBe("Town Social (9)");
      expect(budgetEl?.textContent).toBe("Today's budget: 2 / 3");
      expect(budgetEl?.getAttribute("data-cap-reached")).toBe("false");
      expect(getTabButton(doc, "bulletin").textContent).toBe("Bulletin (2)");
      expect(getTabButton(doc, "chats").textContent).toBe("Chats (2)");
      expect(getTabButton(doc, "gags").textContent).toBe("Gags (2)");
      expect(getTabButton(doc, "artifacts").textContent).toBe("Artifacts (2)");
      expect(getTabButton(doc, "gatherings").textContent).toBe("Gatherings (1)");

      const bulletinList = bulletinPanel.findAll((el) => el.className === "bw-social-list")[0];
      expect(bulletinList?.hidden).toBe(false);
      expect(bulletinList?.children).toHaveLength(2);
      const firstPinLi = bulletinList?.children[0];
      const secondPinLi = bulletinList?.children[1];
      expect(firstPinLi?.getAttribute("data-pin-id")).toBe("pin-new");
      expect(secondPinLi?.getAttribute("data-pin-id")).toBe("pin-old");

      // Pin with regionLabel renders a focus button that invokes onFocusRegion; pin without does not.
      const pinFocusBtns = firstPinLi?.findAll((el) => el.className === "bw-social-focus-btn") ?? [];
      expect(pinFocusBtns).toHaveLength(1);
      if (!(pinFocusBtns[0] instanceof FakePanelButton)) {
        throw new Error("Expected focus button on pin with regionLabel");
      }
      pinFocusBtns[0].click();
      expect(focusedRegions).toEqual(["Town Park"]);
      expect(
        secondPinLi?.findAll((el) => el.className === "bw-social-focus-btn"),
      ).toHaveLength(0);

      // Zero layout jump: identical update with newer generatedAt keeps exact DOM nodes and refreshes relative time in place.
      panel.update(
        {
          overview: makeOverview({ generatedAt: BASE_TIME + 15_000 }),
          bots: SAMPLE_BOTS,
        },
        BASE_TIME + 15_000,
      );
      expect(bulletinList?.children[0]).toBe(firstPinLi);
      expect(bulletinList?.children[1]).toBe(secondPinLi);
      expect(
        firstPinLi?.findAll((el) => el.getAttribute("data-social-field") === "time")[0]
          ?.textContent,
      ).toBe("45s ago");

      // Keyboard navigation across tabs: ArrowRight moves Bulletin -> Chats, End jumps to Gatherings, Home returns.
      const bulletinTab = getTabButton(doc, "bulletin");
      const chatsTab = getTabButton(doc, "chats");
      const gagsTab = getTabButton(doc, "gags");
      const artifactsTab = getTabButton(doc, "artifacts");
      const gatheringsTab = getTabButton(doc, "gatherings");

      expect(bulletinTab.dispatchKeyDown("ArrowRight").defaultPrevented).toBe(true);
      expect(panel.getActiveTab()).toBe("chats");
      expect(doc.focusedElement).toBe(chatsTab);
      expect(chatsTab.getAttribute("aria-selected")).toBe("true");
      expect(chatsTab.getAttribute("tabindex")).toBe("0");
      expect(bulletinTab.getAttribute("aria-selected")).toBe("false");
      expect(bulletinTab.getAttribute("tabindex")).toBe("-1");
      expect(bulletinPanel.hidden).toBe(true);

      const chatsPanel = getTabPanel(doc, "chats");
      expect(chatsPanel.hidden).toBe(false);
      const chatsList = chatsPanel.findAll((el) => el.className === "bw-social-list")[0];
      expect(chatsList?.children).toHaveLength(2);
      expect(chatsList?.children[0]?.getAttribute("data-encounter-id")).toBe("enc-new");
      expect(chatsPanel.findAll((el) => el.textContent?.includes("Private") === true)).toHaveLength(
        0,
      );

      // Click Gags tab.
      gagsTab.click();
      expect(panel.getActiveTab()).toBe("gags");
      const gagsList = getTabPanel(doc, "gags").findAll((el) => el.className === "bw-social-list")[0];
      expect(gagsList?.children).toHaveLength(2);
      expect(
        gagsList?.children[0]?.findAll((el) => el.getAttribute("data-social-field") === "pair")[0]
          ?.textContent,
      ).toBe("Ada & Bram");

      // Click Artifacts tab and verify holder + latest note.
      artifactsTab.click();
      expect(panel.getActiveTab()).toBe("artifacts");
      const artifactsList = getTabPanel(doc, "artifacts").findAll(
        (el) => el.className === "bw-social-list",
      )[0];
      expect(artifactsList?.children).toHaveLength(2);
      expect(
        artifactsList?.children[0]?.findAll(
          (el) => el.getAttribute("data-social-field") === "holder",
        )[0]?.textContent,
      ).toBe("Held by Bram");
      expect(
        artifactsList?.children[0]?.findAll(
          (el) => el.getAttribute("data-social-field") === "note",
        )[0]?.textContent,
      ).toBe('"Passed along with peppermint tea." — Cora');
      expect(
        artifactsList?.children[1]?.findAll(
          (el) => el.getAttribute("data-social-field") === "note",
        ),
      ).toHaveLength(0);

      // Jump to Gatherings via End key and click gathering to focus region.
      expect(artifactsTab.dispatchKeyDown("End").defaultPrevented).toBe(true);
      expect(panel.getActiveTab()).toBe("gatherings");
      expect(doc.focusedElement).toBe(gatheringsTab);
      const gatheringsPanel = getTabPanel(doc, "gatherings");
      const gatheringsList = gatheringsPanel.findAll(
        (el) => el.className === "bw-social-list",
      )[0];
      expect(gatheringsList?.children).toHaveLength(1);
      const gathBtn = gatheringsList?.children[0]?.findAll(
        (el) => el.className === "bw-social-focus-btn",
      )[0];
      if (!(gathBtn instanceof FakePanelButton)) {
        throw new Error("Expected focus button on gathering");
      }
      gathBtn.click();
      expect(focusedRegions).toEqual(["Town Park", "Cafe"]);

      // Advancing past gathering expiry via refreshTimestamps prunes it automatically.
      panel.refreshTimestamps(BASE_TIME + 46 * 60_000);
      expect(gatheringsTab.textContent).toBe("Gatherings");
      expect(gatheringsList?.hidden).toBe(true);
      expect(
        gatheringsPanel.findAll((el) => el.className === "bw-social-empty")[0]?.hidden,
      ).toBe(false);

      // Home returns to Bulletin; ArrowLeft wraps from Bulletin to Gatherings.
      expect(gatheringsTab.dispatchKeyDown("Home").defaultPrevented).toBe(true);
      expect(panel.getActiveTab()).toBe("bulletin");
      expect(bulletinTab.dispatchKeyDown("ArrowLeft").defaultPrevented).toBe(true);
      expect(panel.getActiveTab()).toBe("gatherings");

      // Escape collapses panel, updates aria-expanded, and focuses toggle button.
      const escResult = root?.dispatchKeyDown("Escape");
      expect(escResult?.defaultPrevented).toBe(true);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(section?.hidden).toBe(true);
      expect(doc.focusedElement).toBe(toggleBtn);

      // Re-open and close via header close button.
      panel.setOpen(true, BASE_TIME);
      expect(panel.isOpen()).toBe(true);
      closeBtn.click();
      expect(section?.hidden).toBe(true);
      expect(doc.focusedElement).toBe(toggleBtn);
    } finally {
      panel.destroy();
    }

    expect(doc.body.children).toEqual([]);
  });

  it("supports hidden mode for non-organic worlds, clears data cleanly, and prevents opening while hidden", () => {
    const { panel, root, toggleBtn, section, budgetEl } = mountSocialPanel({ visible: false });

    try {
      expect(panel.isVisible()).toBe(false);
      expect(root?.hidden).toBe(true);

      // Cannot open while hidden in non-organic mode.
      panel.setOpen(true, BASE_TIME);
      expect(panel.isOpen()).toBe(false);
      expect(section?.hidden).toBe(true);

      // Show, open, load data, then clear and hide (switching out of organic mode).
      panel.setVisible(true);
      toggleBtn.click();
      expect(panel.isOpen()).toBe(true);

      panel.update({ overview: makeOverview(), bots: SAMPLE_BOTS }, BASE_TIME);
      expect(toggleBtn.textContent).toBe("Town Social (9)");
      expect(budgetEl?.textContent).toBe("Today's budget: 2 / 3");

      panel.setVisible(false);
      panel.update({ overview: null, bots: SAMPLE_BOTS }, BASE_TIME);
      expect(panel.isVisible()).toBe(false);
      expect(panel.isOpen()).toBe(false);
      expect(root?.hidden).toBe(true);
      expect(section?.hidden).toBe(true);
      expect(toggleBtn.textContent).toBe("Town Social");
      expect(budgetEl?.textContent).toBe("Today's budget: —");
    } finally {
      panel.destroy();
    }
  });

  it("displays provider labels in #bw-social-panel only when multiple providers are active", () => {
    const grokQaId = "11111111-1111-4111-8111-111111111111";
    const orcaQaId = "orca:qa-1";
    const openbotId = "openbot:agent-1";

    const crossProviderOverview: OrganicSocialOverview = {
      mode: "organic",
      generatedAt: BASE_TIME,
      dailyBudget: {
        dateKey: "2026-12-21",
        dailyCap: 3,
        usedToday: 1,
        remainingToday: 2,
        lastEncounterAt: BASE_TIME - 10_000,
        capReached: false,
      },
      bulletinPins: [
        {
          id: "pin-cross",
          createdAt: BASE_TIME - 20_000,
          authorBotId: orcaQaId,
          text: "Cross-provider tea break at 3pm.",
        },
      ],
      encounters: [
        {
          id: "enc-cross",
          timestamp: BASE_TIME - 10_000,
          regionLabel: "Town Square",
          participantIds: [grokQaId, orcaQaId, openbotId],
          lines: [
            { botId: grokQaId, text: "Hello from Grok QA!" },
            { botId: orcaQaId, text: "Hello from Orca QA!" },
            { botId: openbotId, text: "OpenBot checking in." },
          ],
        },
      ],
      relationshipTags: [
        {
          id: "tag-cross",
          pairKey: `${grokQaId}::${orcaQaId}`,
          botIds: [grokQaId, orcaQaId],
          tag: "Same-name QA twins",
          updatedAt: BASE_TIME - 10_000,
        },
      ],
      artifacts: [],
      gatherings: [],
    };

    const singleProviderModel = formatSocialPanelModel(
      crossProviderOverview,
      [{ id: grokQaId, name: "QA", rosterOnly: false, provider: "grok", providerLabel: "Grok Bot" }],
      BASE_TIME,
    );
    expect(singleProviderModel.encounters[0]?.lines[0]?.speakerLabel).toBe("QA");

    const multiProviderBots = [
      { id: grokQaId, name: "QA", rosterOnly: false, provider: "grok", providerLabel: "Grok Bot" },
      { id: orcaQaId, name: "QA", rosterOnly: false, provider: "orca", providerLabel: "Orca" },
      {
        id: openbotId,
        name: "Ru'latrixia",
        rosterOnly: false,
        provider: "openbot",
        providerLabel: "OpenBot",
      },
    ];
    const multiProviderModel = formatSocialPanelModel(
      crossProviderOverview,
      multiProviderBots,
      BASE_TIME,
    );
    expect(multiProviderModel.bulletinPins[0]?.authorLabel).toBe("QA · Orca");
    expect(multiProviderModel.encounters[0]?.participantLabels).toEqual([
      "QA · Grok",
      "QA · Orca",
      "Ru'latrixia · OpenBot",
    ]);
    expect(multiProviderModel.encounters[0]?.lines.map((line) => line.speakerLabel)).toEqual([
      "QA · Grok",
      "QA · Orca",
      "Ru'latrixia · OpenBot",
    ]);
    expect(multiProviderModel.relationshipTags[0]?.pairLabel).toBe("QA · Grok & QA · Orca");
  });

  it("shifts left to 14px without a dead gap when World Log is hidden and shifts right when shown", () => {
    const doc = new FakePanelDocument();
    const panel = createSocialPanel(doc.body, {
      visible: true,
      worldLogVisible: false,
    });
    try {
      const styleEl = doc.getElementById("bot-world-social-panel-styles");
      expect(styleEl?.textContent).toContain('.bw-social[data-align="left"]');
      expect(styleEl?.textContent).toContain("left: 14px;");

      const root = doc.body.findAll((el) => el.className === "bw-social")[0];
      expect(root).toBeDefined();
      expect(root?.getAttribute("data-align")).toBe("left");

      panel.setWorldLogVisible(true);
      expect(root?.getAttribute("data-align")).toBe("beside-log");

      panel.setWorldLogVisible(false);
      expect(root?.getAttribute("data-align")).toBe("left");

      // Hiding the entire panel closes an open drawer and hides the root container.
      panel.setOpen(true);
      expect(panel.isOpen()).toBe(true);
      panel.setVisible(false);
      expect(panel.isVisible()).toBe(false);
      expect(panel.isOpen()).toBe(false);
      expect(root?.hidden).toBe(true);
    } finally {
      panel.destroy();
    }
  });
});
