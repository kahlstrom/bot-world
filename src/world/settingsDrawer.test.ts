import { describe, expect, it, vi } from "vitest";
import type { ProviderHealth } from "../feed/provider.ts";
import type { BotWorldSettings } from "../server/settingsStore.ts";
import {
  SOCIAL_CAP_PRESETS,
  clampSocialDailyCap,
  createSettingsDrawer,
  formatProviderHealthHint,
  formatSocialDailyCapCaption,
  parseSocialDailyCapInput,
  type SettingsChangeFlags,
  type SettingsDomButton,
  type SettingsDomDocument,
  type SettingsDomElement,
  type SettingsDomInput,
  type SettingsDrawerHost,
  type SettingsKeyEvent,
} from "./settingsDrawer.ts";
import { DEFAULT_BOT_WORLD_SETTINGS, type BotWorldSettingsPatch } from "./townClient.ts";

function dispatchKeyDownTo(
  listeners: ReadonlySet<(event: SettingsKeyEvent) => void>,
  key: string,
): { readonly defaultPrevented: boolean } {
  let defaultPrevented = false;
  const event: SettingsKeyEvent = {
    key,
    preventDefault: () => {
      defaultPrevented = true;
    },
  };
  for (const listener of [...listeners]) {
    listener(event);
  }
  return { defaultPrevented };
}

class FakeSettingsElement implements SettingsDomElement<FakeSettingsElement> {
  readonly tagName: string;
  readonly namespaceURI: string | null;
  id = "";
  className = "";
  hidden: boolean | string = false;
  textContent: string | null = "";
  parentNode: FakeSettingsElement | null = null;
  readonly children: FakeSettingsElement[] = [];
  readonly attributes = new Map<string, string>();

  constructor(tagName: string, namespaceURI: string | null = null) {
    this.tagName = tagName.toLowerCase();
    this.namespaceURI = namespaceURI;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(node: FakeSettingsElement): FakeSettingsElement {
    if (node.parentNode !== null) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node: FakeSettingsElement): FakeSettingsElement {
    const idx = this.children.indexOf(node);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  findAll(predicate: (el: FakeSettingsElement) => boolean): FakeSettingsElement[] {
    const matches: FakeSettingsElement[] = [];
    const visit = (node: FakeSettingsElement): void => {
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

class FakeSettingsButton
  extends FakeSettingsElement
  implements SettingsDomButton<FakeSettingsElement>
{
  type = "button";
  disabled = false;
  readonly clickListeners = new Set<() => void>();
  private readonly doc: FakeSettingsDocument;

  constructor(doc: FakeSettingsDocument) {
    super("button");
    this.doc = doc;
  }

  focus(): void {
    this.doc.focusedElement = this;
  }

  addEventListener(type: "click", listener: () => void): void {
    if (type === "click") {
      this.clickListeners.add(listener);
    }
  }

  removeEventListener(type: "click", listener: () => void): void {
    if (type === "click") {
      this.clickListeners.delete(listener);
    }
  }

  click(): void {
    for (const listener of [...this.clickListeners]) {
      listener();
    }
  }
}

class FakeSettingsInput
  extends FakeSettingsElement
  implements SettingsDomInput<FakeSettingsElement>
{
  type = "text";
  value = "";
  min = "";
  max = "";
  step = "";
  disabled = false;
  readonly inputListeners = new Set<() => void>();
  readonly changeListeners = new Set<() => void>();
  readonly keydownListeners = new Set<(event: SettingsKeyEvent) => void>();

  constructor() {
    super("input");
  }

  private mutateListener(
    op: "add" | "remove",
    args:
      | readonly [type: "input" | "change", listener: () => void]
      | readonly [type: "keydown", listener: (event: SettingsKeyEvent) => void],
  ): void {
    if (args[0] === "input") {
      if (op === "add") {
        this.inputListeners.add(args[1]);
      } else {
        this.inputListeners.delete(args[1]);
      }
      return;
    }
    if (args[0] === "change") {
      if (op === "add") {
        this.changeListeners.add(args[1]);
      } else {
        this.changeListeners.delete(args[1]);
      }
      return;
    }
    if (op === "add") {
      this.keydownListeners.add(args[1]);
    } else {
      this.keydownListeners.delete(args[1]);
    }
  }

  addEventListener(type: "input" | "change", listener: () => void): void;
  addEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void;
  addEventListener(
    ...args:
      | readonly [type: "input" | "change", listener: () => void]
      | readonly [type: "keydown", listener: (event: SettingsKeyEvent) => void]
  ): void {
    this.mutateListener("add", args);
  }

  removeEventListener(type: "input" | "change", listener: () => void): void;
  removeEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void;
  removeEventListener(
    ...args:
      | readonly [type: "input" | "change", listener: () => void]
      | readonly [type: "keydown", listener: (event: SettingsKeyEvent) => void]
  ): void {
    this.mutateListener("remove", args);
  }

  dispatchInput(nextValue: string): void {
    this.value = nextValue;
    for (const listener of [...this.inputListeners]) {
      listener();
    }
  }

  dispatchChange(nextValue: string): void {
    this.value = nextValue;
    for (const listener of [...this.changeListeners]) {
      listener();
    }
  }

  dispatchKeyDown(key: string): { readonly defaultPrevented: boolean } {
    return dispatchKeyDownTo(this.keydownListeners, key);
  }
}

class FakeSettingsHost
  extends FakeSettingsElement
  implements
    SettingsDrawerHost<
      FakeSettingsElement,
      FakeSettingsElement,
      FakeSettingsButton,
      FakeSettingsInput
    >
{
  readonly ownerDocument: FakeSettingsDocument;

  constructor(doc: FakeSettingsDocument) {
    super("body");
    this.ownerDocument = doc;
  }
}

class FakeSettingsDocument
  implements
    SettingsDomDocument<
      FakeSettingsElement,
      FakeSettingsElement,
      FakeSettingsButton,
      FakeSettingsInput
    >
{
  readonly head = new FakeSettingsElement("head");
  readonly body: FakeSettingsHost;
  focusedElement: FakeSettingsElement | null = null;
  readonly keydownListeners = new Set<(event: SettingsKeyEvent) => void>();

  constructor() {
    this.body = new FakeSettingsHost(this);
  }

  createElement(tagName: "button"): FakeSettingsButton;
  createElement(tagName: "input"): FakeSettingsInput;
  createElement(tagName: string): FakeSettingsElement;
  createElement(tagName: string): FakeSettingsElement {
    const lower = tagName.toLowerCase();
    if (lower === "button") {
      return new FakeSettingsButton(this);
    }
    if (lower === "input") {
      return new FakeSettingsInput();
    }
    return new FakeSettingsElement(lower);
  }

  createElementNS(namespaceURI: string, qualifiedName: string): FakeSettingsElement {
    return new FakeSettingsElement(qualifiedName, namespaceURI);
  }

  getElementById(id: string): FakeSettingsElement | null {
    return (
      this.head.findAll((el) => el.id === id)[0] ??
      this.body.findAll((el) => el.id === id)[0] ??
      null
    );
  }

  addEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void {
    if (type === "keydown") {
      this.keydownListeners.add(listener);
    }
  }

  removeEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void {
    if (type === "keydown") {
      this.keydownListeners.delete(listener);
    }
  }

  dispatchKeyDown(key: string): { readonly defaultPrevented: boolean } {
    return dispatchKeyDownTo(this.keydownListeners, key);
  }
}

function mergeSettings(base: BotWorldSettings, patch: BotWorldSettingsPatch): BotWorldSettings {
  return {
    providers: { ...base.providers, ...(patch.providers ?? {}) },
    social: { ...base.social, ...(patch.social ?? {}) },
    hud: { ...base.hud, ...(patch.hud ?? {}) },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function requireButton(el: FakeSettingsElement | undefined, label: string): FakeSettingsButton {
  if (!(el instanceof FakeSettingsButton)) {
    throw new Error(`Expected button for ${label}`);
  }
  return el;
}

function requireInput(el: FakeSettingsElement | undefined, label: string): FakeSettingsInput {
  if (!(el instanceof FakeSettingsInput)) {
    throw new Error(`Expected input for ${label}`);
  }
  return el;
}

function mountDrawer(options?: {
  readonly initialSettings?: BotWorldSettings;
  readonly patchSettings?: (patch: BotWorldSettingsPatch) => Promise<BotWorldSettings>;
  readonly onSettingsChanged?: (settings: BotWorldSettings, change: SettingsChangeFlags) => void;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const doc = new FakeSettingsDocument();
  let serverState = options?.initialSettings ?? DEFAULT_BOT_WORLD_SETTINGS;
  const patchSpy = vi.fn<(patch: BotWorldSettingsPatch) => Promise<BotWorldSettings>>(
    options?.patchSettings ??
      (async (patch) => {
        serverState = mergeSettings(serverState, patch);
        return serverState;
      }),
  );
  const onSettingsChanged = vi.fn<
    (settings: BotWorldSettings, change: SettingsChangeFlags) => void
  >(options?.onSettingsChanged);
  const onOpenChange = vi.fn<(open: boolean) => void>(options?.onOpenChange);

  const drawer = createSettingsDrawer(doc.body, {
    ...(options?.initialSettings !== undefined ? { initialSettings: options.initialSettings } : {}),
    patchSettings: patchSpy,
    onSettingsChanged,
    onOpenChange,
  });

  const toggleBtn = requireButton(doc.getElementById("bw-settings-toggle") ?? undefined, "toggle");
  const drawerEl = doc.getElementById("bw-settings-drawer");
  const closeBtn = requireButton(
    doc.body.findAll((el) => el.className === "bw-settings-close")[0],
    "close",
  );
  const errorEl = doc.body.findAll((el) => el.getAttribute("data-settings-error") === "true")[0];
  const capInput = requireInput(doc.getElementById("bw-settings-social-cap") ?? undefined, "cap");
  const capCaption = doc.body.findAll(
    (el) => el.getAttribute("data-settings-cap-caption") === "true",
  )[0];

  return {
    doc,
    drawer,
    patchSpy,
    onSettingsChanged,
    onOpenChange,
    toggleBtn,
    drawerEl,
    closeBtn,
    errorEl,
    capInput,
    capCaption,
  };
}

describe("settingsDrawer pure helpers", () => {
  it("clamps and parses social dailyCap inputs into 0..288", () => {
    expect(clampSocialDailyCap(-50)).toBe(0);
    expect(clampSocialDailyCap(0)).toBe(0);
    expect(clampSocialDailyCap(12.6)).toBe(13);
    expect(clampSocialDailyCap(288)).toBe(288);
    expect(clampSocialDailyCap(999)).toBe(288);
    expect(clampSocialDailyCap(Number.NaN)).toBe(0);

    expect(parseSocialDailyCapInput("")).toBeNull();
    expect(parseSocialDailyCapInput("   ")).toBeNull();
    expect(parseSocialDailyCapInput("abc")).toBeNull();
    expect(parseSocialDailyCapInput("-10")).toBe(0);
    expect(parseSocialDailyCapInput("24")).toBe(24);
    expect(parseSocialDailyCapInput("500")).toBe(288);
  });

  it("formats clear live cadence captions for dailyCap values", () => {
    expect(formatSocialDailyCapCaption(0)).toBe("Disabled");
    expect(formatSocialDailyCapCaption(1)).toBe("Up to 1 per day");
    expect(formatSocialDailyCapCaption(3)).toBe("Up to 3 per day");
    expect(formatSocialDailyCapCaption(12)).toBe("Up to 12 per day");
    expect(formatSocialDailyCapCaption(24)).toBe("Up to 1 per hour (24/day)");
    expect(formatSocialDailyCapCaption(48)).toBe("Up to 1 every 30 min (48/day)");
    expect(formatSocialDailyCapCaption(288)).toBe("Up to 1 every 5 min (288/day)");
  });

  it("formats provider health hints for enabled, stale, offline, and disabled providers", () => {
    const health: readonly ProviderHealth[] = [
      {
        providerId: "grok",
        type: "grok",
        label: "Grok Bot",
        ok: true,
        stale: false,
        botCount: 17,
        lastUpdatedAt: 1_760_000_000_000,
      },
      {
        providerId: "orca",
        type: "orca",
        label: "Orca",
        ok: true,
        stale: false,
        botCount: 1,
        lastUpdatedAt: 1_760_000_000_000,
      },
      {
        providerId: "openbot",
        type: "openbot",
        label: "OpenBot",
        ok: true,
        stale: true,
        botCount: 2,
        lastUpdatedAt: 1_760_000_000_000,
      },
      {
        providerId: "hermes",
        type: "hermes",
        label: "Hermes",
        ok: false,
        stale: true,
        botCount: 0,
        lastUpdatedAt: null,
        error: "Database missing",
      },
    ];

    expect(formatProviderHealthHint(false, "grok", health)).toBeNull();
    expect(formatProviderHealthHint(true, "grok", undefined)).toBeNull();
    expect(formatProviderHealthHint(true, "grok", health)).toEqual({
      text: "17 bots",
      tone: "ok",
    });
    expect(formatProviderHealthHint(true, "orca", health)).toEqual({
      text: "1 bot",
      tone: "ok",
    });
    expect(formatProviderHealthHint(true, "openbot", health)).toEqual({
      text: "2 bots · stale",
      tone: "warn",
    });
    expect(formatProviderHealthHint(true, "hermes", health)).toEqual({
      text: "offline",
      tone: "error",
    });
  });
});

describe("createSettingsDrawer DOM behavior", () => {
  it("renders Settings Wheel button with inline SVG gear, toggles open/close/Escape, and cleans up on destroy", () => {
    const { doc, drawer, toggleBtn, drawerEl, closeBtn, onOpenChange } = mountDrawer();
    try {
      const styleEl = doc.getElementById("bot-world-settings-drawer-styles");
      expect(styleEl).not.toBeNull();
      const css = styleEl?.textContent ?? "";
      expect(css).toMatch(/\.bw-settings-toggle\s*\{[^}]*right:\s*16px;[^}]*bottom:\s*10px;/s);
      expect(css).toMatch(/\.bw-settings-toggle\s*\{[^}]*width:\s*32px;[^}]*height:\s*30px;/s);

      // Accessible wheel trigger attributes and inline SVG icon.
      expect(toggleBtn.id).toBe("bw-settings-toggle");
      expect(toggleBtn.getAttribute("aria-label")).toBe("Settings");
      expect(toggleBtn.getAttribute("title")).toBe("Settings");
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(toggleBtn.getAttribute("aria-controls")).toBe("bw-settings-drawer");

      const svg = toggleBtn.findAll((el) => el.tagName === "svg")[0];
      expect(svg).toBeDefined();
      expect(svg?.namespaceURI).toBe("http://www.w3.org/2000/svg");
      expect(svg?.findAll((el) => el.tagName === "path").length).toBe(1);
      expect(svg?.findAll((el) => el.tagName === "circle").length).toBe(1);

      // Closed by default.
      expect(drawer.isOpen()).toBe(false);
      expect(drawerEl?.hidden).toBe(true);

      // Open via toggle click.
      toggleBtn.click();
      expect(drawer.isOpen()).toBe(true);
      expect(drawerEl?.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
      expect(doc.focusedElement).toBe(closeBtn);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);

      const expectClosedFocusedOnToggle = (): void => {
        expect(drawer.isOpen()).toBe(false);
        expect(drawerEl?.hidden).toBe(true);
        expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
        expect(doc.focusedElement).toBe(toggleBtn);
      };

      // Close via Close (×) button returns focus to toggle.
      closeBtn.click();
      expectClosedFocusedOnToggle();
      expect(onOpenChange).toHaveBeenLastCalledWith(false);

      // Reopen and close via Escape key.
      toggleBtn.click();
      expect(drawer.isOpen()).toBe(true);
      const esc = doc.dispatchKeyDown("Escape");
      expect(esc.defaultPrevented).toBe(true);
      expectClosedFocusedOnToggle();

      // Escape when already closed is ignored.
      const closedEsc = doc.dispatchKeyDown("Escape");
      expect(closedEsc.defaultPrevented).toBe(false);

      // Toggle click closes when open.
      toggleBtn.click();
      expect(drawer.isOpen()).toBe(true);
      toggleBtn.click();
      expect(drawer.isOpen()).toBe(false);
    } finally {
      drawer.destroy();
    }

    expect(doc.getElementById("bw-settings-toggle")).toBeNull();
    expect(doc.getElementById("bw-settings-drawer")).toBeNull();
    expect(doc.keydownListeners.size).toBe(0);
  });

  it("toggles all 4 providers with exact PATCH payloads, updates health hints, and notifies onSettingsChanged", async () => {
    const { doc, drawer, patchSpy, onSettingsChanged } = mountDrawer();
    try {
      const grokSwitch = requireButton(
        doc.body.findAll((el) => el.getAttribute("data-settings-provider") === "grok")[0],
        "grok switch",
      );
      const orcaSwitch = requireButton(
        doc.body.findAll((el) => el.getAttribute("data-settings-provider") === "orca")[0],
        "orca switch",
      );
      const openbotSwitch = requireButton(
        doc.body.findAll((el) => el.getAttribute("data-settings-provider") === "openbot")[0],
        "openbot switch",
      );
      const hermesSwitch = requireButton(
        doc.body.findAll((el) => el.getAttribute("data-settings-provider") === "hermes")[0],
        "hermes switch",
      );

      // Defaults: only grok enabled.
      expect(grokSwitch.getAttribute("aria-checked")).toBe("true");
      expect(orcaSwitch.getAttribute("aria-checked")).toBe("false");
      expect(openbotSwitch.getAttribute("aria-checked")).toBe("false");
      expect(hermesSwitch.getAttribute("aria-checked")).toBe("false");

      // Supply live provider health from WorldSnapshot.
      drawer.updateProviders([
        {
          providerId: "grok",
          type: "grok",
          label: "Grok Bot",
          ok: true,
          stale: false,
          botCount: 17,
          lastUpdatedAt: 1_760_000_000_000,
        },
        {
          providerId: "hermes",
          type: "hermes",
          label: "Hermes",
          ok: false,
          stale: true,
          botCount: 0,
          lastUpdatedAt: null,
          error: "offline",
        },
      ]);

      const grokHint = doc.body.findAll(
        (el) => el.getAttribute("data-settings-provider-hint") === "grok",
      )[0];
      const hermesHint = doc.body.findAll(
        (el) => el.getAttribute("data-settings-provider-hint") === "hermes",
      )[0];
      expect(grokHint?.hidden).toBe(false);
      expect(grokHint?.textContent).toBe("17 bots");
      // Disabled provider hides hint.
      expect(hermesHint?.hidden).toBe(true);

      // Toggle all 4 providers.
      orcaSwitch.click();
      await flushMicrotasks();
      expect(patchSpy).toHaveBeenLastCalledWith({ providers: { orca: true } });
      expect(orcaSwitch.getAttribute("aria-checked")).toBe("true");
      expect(onSettingsChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({
          providers: { grok: true, orca: true, openbot: false, hermes: false },
        }),
        { providersChanged: true, socialChanged: false, hudChanged: false },
      );

      openbotSwitch.click();
      await flushMicrotasks();
      expect(patchSpy).toHaveBeenLastCalledWith({ providers: { openbot: true } });
      expect(openbotSwitch.getAttribute("aria-checked")).toBe("true");

      hermesSwitch.click();
      await flushMicrotasks();
      expect(patchSpy).toHaveBeenLastCalledWith({ providers: { hermes: true } });
      expect(hermesSwitch.getAttribute("aria-checked")).toBe("true");
      expect(hermesHint?.hidden).toBe(false);
      expect(hermesHint?.textContent).toBe("offline");

      grokSwitch.click();
      await flushMicrotasks();
      expect(patchSpy).toHaveBeenLastCalledWith({ providers: { grok: false } });
      expect(grokSwitch.getAttribute("aria-checked")).toBe("false");
      expect(grokHint?.hidden).toBe(true);
    } finally {
      drawer.destroy();
    }
  });

  it("handles social dailyCap presets (0, 3, 288) and numeric input validation/clamping", async () => {
    const { doc, drawer, patchSpy, onSettingsChanged, capInput, capCaption } = mountDrawer();
    try {
      expect(SOCIAL_CAP_PRESETS.map((p) => p.value)).toEqual([0, 3, 12, 24, 288]);
      expect(capInput.min).toBe("0");
      expect(capInput.max).toBe("288");
      expect(capInput.step).toBe("1");
      expect(capInput.value).toBe("3");
      expect(capCaption?.textContent).toBe("Up to 3 per day");

      const findPreset = (value: number): FakeSettingsButton =>
        requireButton(
          doc.body.findAll((el) => el.getAttribute("data-social-cap-preset") === String(value))[0],
          `preset ${value}`,
        );

      expect(findPreset(3).getAttribute("aria-pressed")).toBe("true");
      expect(findPreset(0).getAttribute("aria-pressed")).toBe("false");

      const expectCapPatched = (expectedCap: number, expectedCaption: string): void => {
        expect(patchSpy).toHaveBeenLastCalledWith({ social: { dailyCap: expectedCap } });
        expect(capInput.value).toBe(String(expectedCap));
        expect(capCaption?.textContent).toBe(expectedCaption);
      };

      // Click None (0).
      findPreset(0).click();
      await flushMicrotasks();
      expectCapPatched(0, "Disabled");
      expect(findPreset(0).getAttribute("aria-pressed")).toBe("true");
      expect(onSettingsChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ social: { dailyCap: 0 } }),
        { providersChanged: false, socialChanged: true, hudChanged: false },
      );

      // Click Every 5m (288).
      findPreset(288).click();
      await flushMicrotasks();
      expectCapPatched(288, "Up to 1 every 5 min (288/day)");
      expect(findPreset(288).getAttribute("aria-pressed")).toBe("true");

      // Click 3/day.
      findPreset(3).click();
      await flushMicrotasks();
      expectCapPatched(3, "Up to 3 per day");

      // Numeric input clamping above max (999 -> 288).
      capInput.dispatchInput("999");
      expect(capCaption?.textContent).toBe("Up to 1 every 5 min (288/day)");
      capInput.dispatchChange("999");
      await flushMicrotasks();
      expectCapPatched(288, "Up to 1 every 5 min (288/day)");

      // Numeric input clamping below min (-5 -> 0) via Enter key.
      capInput.value = "-5";
      const enterResult = capInput.dispatchKeyDown("Enter");
      expect(enterResult.defaultPrevented).toBe(true);
      await flushMicrotasks();
      expectCapPatched(0, "Disabled");

      // Invalid non-numeric text reverts without calling patchSettings.
      const callsBefore = patchSpy.mock.calls.length;
      capInput.dispatchChange("not-a-number");
      await flushMicrotasks();
      expect(patchSpy.mock.calls.length).toBe(callsBefore);
      expect(capInput.value).toBe("0");
    } finally {
      drawer.destroy();
    }
  });

  it("defaults World Log OFF and Town Social ON, persists HUD toggles, hydrates via setSettings, and rolls back cleanly on PATCH error", async () => {
    let shouldFail = false;
    let serverState: BotWorldSettings = {
      providers: { grok: true, orca: false, openbot: false, hermes: false },
      social: { dailyCap: 3 },
      hud: { showWorldLog: false, showTownSocial: true },
    };

    const { doc, drawer, patchSpy, onSettingsChanged, errorEl } = mountDrawer({
      initialSettings: serverState,
      patchSettings: async (patch) => {
        if (shouldFail) {
          throw new Error("Disk full");
        }
        serverState = mergeSettings(serverState, patch);
        return serverState;
      },
    });

    try {
      const worldLogSwitch = requireButton(
        doc.body.findAll((el) => el.getAttribute("data-settings-hud") === "showWorldLog")[0],
        "world log switch",
      );
      const townSocialSwitch = requireButton(
        doc.body.findAll((el) => el.getAttribute("data-settings-hud") === "showTownSocial")[0],
        "town social switch",
      );

      // Default HUD states: World Log OFF, Town Social ON.
      expect(worldLogSwitch.getAttribute("aria-checked")).toBe("false");
      expect(townSocialSwitch.getAttribute("aria-checked")).toBe("true");
      expect(errorEl?.hidden).toBe(true);

      // Toggle World Log ON -> immediate optimistic HUD update + PATCH.
      worldLogSwitch.click();
      expect(worldLogSwitch.getAttribute("aria-checked")).toBe("true");
      expect(onSettingsChanged).toHaveBeenCalledTimes(1);
      expect(onSettingsChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ hud: { showWorldLog: true, showTownSocial: true } }),
        { providersChanged: false, socialChanged: false, hudChanged: true },
      );
      await flushMicrotasks();
      expect(patchSpy).toHaveBeenLastCalledWith({ hud: { showWorldLog: true } });
      expect(onSettingsChanged).toHaveBeenCalledTimes(1);

      // Toggle Town Social OFF -> PATCH fails -> rolls back toggle + notifies HUD rollback + shows inline error.
      shouldFail = true;
      townSocialSwitch.click();
      expect(townSocialSwitch.getAttribute("aria-checked")).toBe("false");
      await flushMicrotasks();

      expect(townSocialSwitch.getAttribute("aria-checked")).toBe("true");
      expect(drawer.getSettings().hud).toEqual({ showWorldLog: true, showTownSocial: true });
      expect(errorEl?.hidden).toBe(false);
      expect(errorEl?.textContent).toBe("Disk full");
      expect(onSettingsChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ hud: { showWorldLog: true, showTownSocial: true } }),
        { providersChanged: false, socialChanged: false, hudChanged: true },
      );

      // Next successful toggle clears the inline error.
      shouldFail = false;
      townSocialSwitch.click();
      await flushMicrotasks();
      expect(townSocialSwitch.getAttribute("aria-checked")).toBe("false");
      expect(errorEl?.hidden).toBe(true);

      // Hydrating from GET /api/settings updates UI without sending PATCH.
      const callsBeforeHydrate = patchSpy.mock.calls.length;
      drawer.setSettings({
        providers: { grok: true, orca: true, openbot: false, hermes: false },
        social: { dailyCap: 12 },
        hud: { showWorldLog: false, showTownSocial: true },
      });
      expect(patchSpy.mock.calls.length).toBe(callsBeforeHydrate);
      expect(worldLogSwitch.getAttribute("aria-checked")).toBe("false");
      expect(townSocialSwitch.getAttribute("aria-checked")).toBe("true");
    } finally {
      drawer.destroy();
    }
  });

  it("supports setDisabled(true/false) to close an open drawer, block opening, and re-enable cleanly", () => {
    const { doc, drawer, toggleBtn, drawerEl, onOpenChange } = mountDrawer();
    try {
      expect(toggleBtn.disabled).toBe(false);
      expect(toggleBtn.getAttribute("aria-disabled")).toBe("false");
      expect(toggleBtn.getAttribute("title")).toBe("Settings");

      // Open drawer first, then disable -> closes drawer without stealing focus to the disabled toggle.
      drawer.open();
      expect(drawer.isOpen()).toBe(true);
      expect(drawerEl?.hidden).toBe(false);
      onOpenChange.mockClear();

      drawer.setDisabled(true);
      expect(drawer.isOpen()).toBe(false);
      expect(drawerEl?.hidden).toBe(true);
      expect(toggleBtn.disabled).toBe(true);
      expect(toggleBtn.getAttribute("aria-disabled")).toBe("true");
      expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
      expect(toggleBtn.getAttribute("title")).toBe("Finish editing map to open Settings");
      expect(doc.focusedElement).not.toBe(toggleBtn);
      expect(onOpenChange).toHaveBeenCalledTimes(1);
      expect(onOpenChange).toHaveBeenLastCalledWith(false);

      // While disabled, open(), setOpen(true), and toggle clicks are no-ops.
      onOpenChange.mockClear();
      drawer.open();
      drawer.setOpen(true);
      toggleBtn.click();
      expect(drawer.isOpen()).toBe(false);
      expect(drawerEl?.hidden).toBe(true);
      expect(onOpenChange).not.toHaveBeenCalled();

      // Re-enabling restores toggle attributes and allows opening again.
      drawer.setDisabled(false);
      expect(toggleBtn.disabled).toBe(false);
      expect(toggleBtn.getAttribute("aria-disabled")).toBe("false");
      expect(toggleBtn.getAttribute("title")).toBe("Settings");
      expect(drawer.isOpen()).toBe(false);

      toggleBtn.click();
      expect(drawer.isOpen()).toBe(true);
      expect(drawerEl?.hidden).toBe(false);
      expect(onOpenChange).toHaveBeenLastCalledWith(true);

      drawer.close();
      expect(drawer.isOpen()).toBe(false);

      drawer.open();
      expect(drawer.isOpen()).toBe(true);
    } finally {
      drawer.destroy();
    }
  });
});
