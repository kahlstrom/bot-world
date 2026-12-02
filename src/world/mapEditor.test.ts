import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { withNoUnhandledRejections } from "../../test/support/rejectionHelpers.ts";
import { createTownStore } from "../server/townStore.ts";
import {
  EDITOR_DECOR_PALETTE,
  EDITOR_FLOOR_PALETTE,
  EDITOR_ITEM_PALETTE,
  EDITOR_ROOM_PALETTE,
  createMapEditorController,
  createMapEditorPanel,
  evaluateMapEditAtTile,
  type AssignableBot,
  type MapEditGhost,
  type MapEditorDomButton,
  type MapEditorDomDocument,
  type MapEditorDomElement,
  type MapEditorDomInput,
  type MapEditorDomOption,
  type MapEditorDomSelect,
  type MapEditorHostElement,
} from "./mapEditor.ts";
import { createWorldLayoutFromTownMap, placeBots } from "./placement.ts";
import {
  FLOOR_MATERIALS,
  ITEM_CATALOG,
  ITEM_ROLE_LABELS,
  ROOM_CATALOG,
  WALL_PALETTE_KEYS,
} from "./rooms.ts";
import { findTileRoute } from "./route.ts";
import {
  EXPAND_DIRECTIONS,
  PAINTABLE_FLOOR_KINDS,
  expandFreeformTown,
  placeFreeformOutdoorDecor,
  resetFreeformTownSpec,
  setFreeformPathTile,
  stampRoom,
} from "./townEdits.ts";
import * as townSpecModule from "./townSpec.ts";
import {
  TownSpecValidationError,
  canonicalEdgeKey,
  compileFreeformTownSpec,
  type FreeformTownSpec,
  type TownSpec,
} from "./townSpec.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-editor-");

afterEach(async () => {
  await cleanup();
});

interface FakeKeyEventInit {
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly target?: unknown;
}

type FakeKeyDownListener = (event: {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly target?: unknown;
  readonly preventDefault: () => void;
}) => void;

function dispatchKeyEvent(
  listeners: ReadonlySet<FakeKeyDownListener>,
  key: string,
  init: FakeKeyEventInit = {},
): { readonly defaultPrevented: boolean } {
  let defaultPrevented = false;
  const event = {
    key,
    ...(init.ctrlKey !== undefined ? { ctrlKey: init.ctrlKey } : {}),
    ...(init.metaKey !== undefined ? { metaKey: init.metaKey } : {}),
    ...(init.altKey !== undefined ? { altKey: init.altKey } : {}),
    ...(init.target !== undefined ? { target: init.target } : {}),
    preventDefault: () => {
      defaultPrevented = true;
    },
  };
  for (const listener of [...listeners]) {
    listener(event);
  }
  return { defaultPrevented };
}

function compareTestLabels(a: string, b: string): number {
  return a.localeCompare(b, "en", { sensitivity: "base" }) || a.localeCompare(b, "en");
}

class FakeDomElement implements MapEditorDomElement<FakeDomElement> {
  readonly tagName: string;
  id = "";
  className = "";
  hidden: boolean | string = false;
  textContent: string | null = "";
  parentNode: FakeDomElement | null = null;
  readonly children: FakeDomElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly clickListeners = new Set<() => void>();
  private readonly doc: FakeDomDocument;

  constructor(tagName: string, doc: FakeDomDocument) {
    this.tagName = tagName.toLowerCase();
    this.doc = doc;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(node: FakeDomElement): FakeDomElement {
    if (node.parentNode !== null) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node: FakeDomElement): FakeDomElement {
    const idx = this.children.indexOf(node);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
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

  focus(): void {
    this.doc.focusedElement = this;
  }

  click(): void {
    for (const listener of [...this.clickListeners]) {
      listener();
    }
  }

  findAll(predicate: (el: FakeDomElement) => boolean): FakeDomElement[] {
    const matches: FakeDomElement[] = [];
    const visit = (node: FakeDomElement): void => {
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

class FakeDomButton extends FakeDomElement implements MapEditorDomButton<FakeDomElement> {
  type = "button";
  disabled = false;
  readonly keydownListeners = new Set<FakeKeyDownListener>();

  constructor(doc: FakeDomDocument) {
    super("button", doc);
  }

  override addEventListener(type: "click", listener: () => void): void;
  override addEventListener(type: "keydown", listener: FakeKeyDownListener): void;
  override addEventListener(
    ...args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: FakeKeyDownListener]
  ): void {
    if (args[0] === "click") {
      super.addEventListener("click", args[1]);
    } else {
      this.keydownListeners.add(args[1]);
    }
  }

  override removeEventListener(type: "click", listener: () => void): void;
  override removeEventListener(type: "keydown", listener: FakeKeyDownListener): void;
  override removeEventListener(
    ...args:
      | readonly [type: "click", listener: () => void]
      | readonly [type: "keydown", listener: FakeKeyDownListener]
  ): void {
    if (args[0] === "click") {
      super.removeEventListener("click", args[1]);
    } else {
      this.keydownListeners.delete(args[1]);
    }
  }

  override click(): void {
    if (this.disabled) {
      return;
    }
    super.click();
  }

  dispatchKeyDown(key: string): { readonly defaultPrevented: boolean } {
    return dispatchKeyEvent(this.keydownListeners, key);
  }
}

class FakeDomInput extends FakeDomElement implements MapEditorDomInput<FakeDomElement> {
  type = "text";
  value = "";
  min = "";
  max = "";
  step = "";
  disabled = false;
  readonly inputListeners = new Set<() => void>();
  readonly changeListeners = new Set<() => void>();

  constructor(doc: FakeDomDocument) {
    super("input", doc);
  }

  override addEventListener(type: "click" | "input" | "change", listener: () => void): void {
    if (type === "click") {
      super.addEventListener("click", listener);
    } else if (type === "input") {
      this.inputListeners.add(listener);
    } else {
      this.changeListeners.add(listener);
    }
  }

  override removeEventListener(type: "click" | "input" | "change", listener: () => void): void {
    if (type === "click") {
      super.removeEventListener("click", listener);
    } else if (type === "input") {
      this.inputListeners.delete(listener);
    } else {
      this.changeListeners.delete(listener);
    }
  }

  setValue(next: string): void {
    if (this.disabled) {
      return;
    }
    this.value = next;
    for (const listener of [...this.inputListeners]) {
      listener();
    }
    for (const listener of [...this.changeListeners]) {
      listener();
    }
  }
}

class FakeDomOption extends FakeDomElement implements MapEditorDomOption<FakeDomElement> {
  value = "";

  constructor(doc: FakeDomDocument) {
    super("option", doc);
  }
}

class FakeDomSelect extends FakeDomElement implements MapEditorDomSelect<FakeDomElement> {
  value = "";
  disabled = false;
  readonly changeListeners = new Set<() => void>();

  constructor(doc: FakeDomDocument) {
    super("select", doc);
  }

  override addEventListener(type: "click" | "change", listener: () => void): void {
    if (type === "click") {
      super.addEventListener("click", listener);
    } else {
      this.changeListeners.add(listener);
    }
  }

  override removeEventListener(type: "click" | "change", listener: () => void): void {
    if (type === "click") {
      super.removeEventListener("click", listener);
    } else {
      this.changeListeners.delete(listener);
    }
  }

  selectValue(next: string): void {
    if (this.disabled) {
      return;
    }
    this.value = next;
    for (const listener of [...this.changeListeners]) {
      listener();
    }
  }
}

class FakeDomDocument
  implements
    MapEditorDomDocument<
      FakeDomElement,
      FakeDomButton,
      FakeDomInput,
      FakeDomSelect,
      FakeDomOption
    >
{
  readonly head: FakeDomElement;
  readonly body: FakeHostElement;
  focusedElement: FakeDomElement | null = null;
  readonly keydownListeners = new Set<FakeKeyDownListener>();

  get activeElement(): FakeDomElement | null {
    return this.focusedElement;
  }

  constructor() {
    this.head = new FakeDomElement("head", this);
    this.body = new FakeHostElement(this);
  }

  createElement(tagName: "button"): FakeDomButton;
  createElement(tagName: "input"): FakeDomInput;
  createElement(tagName: "select"): FakeDomSelect;
  createElement(tagName: "option"): FakeDomOption;
  createElement(tagName: string): FakeDomElement;
  createElement(tagName: string): FakeDomElement {
    const lower = tagName.toLowerCase();
    if (lower === "button") {
      return new FakeDomButton(this);
    }
    if (lower === "input") {
      return new FakeDomInput(this);
    }
    if (lower === "select") {
      return new FakeDomSelect(this);
    }
    if (lower === "option") {
      return new FakeDomOption(this);
    }
    return new FakeDomElement(tagName, this);
  }

  getElementById(id: string): FakeDomElement | null {
    const inHead = this.head.findAll((el) => el.id === id)[0];
    if (inHead !== undefined) {
      return inHead;
    }
    return this.body.findAll((el) => el.id === id)[0] ?? null;
  }

  addEventListener(type: "keydown", listener: FakeKeyDownListener): void {
    if (type === "keydown") {
      this.keydownListeners.add(listener);
    }
  }

  removeEventListener(type: "keydown", listener: FakeKeyDownListener): void {
    if (type === "keydown") {
      this.keydownListeners.delete(listener);
    }
  }

  dispatchKeyDown(key: string, init?: FakeKeyEventInit): { readonly defaultPrevented: boolean } {
    return dispatchKeyEvent(this.keydownListeners, key, init);
  }
}

class FakeHostElement
  extends FakeDomElement
  implements
    MapEditorHostElement<
      FakeDomElement,
      FakeDomButton,
      FakeDomInput,
      FakeDomSelect,
      FakeDomOption
    >
{
  readonly ownerDocument: FakeDomDocument;

  constructor(doc: FakeDomDocument) {
    super("body", doc);
    this.ownerDocument = doc;
  }
}

function findSelect(
  root: FakeDomElement,
  predicate: (select: FakeDomSelect) => boolean,
  description: string,
): FakeDomSelect {
  const found = root.findAll(
    (el): el is FakeDomSelect => el instanceof FakeDomSelect && predicate(el),
  )[0];
  if (found === undefined || !(found instanceof FakeDomSelect)) {
    throw new Error(`Expected select: ${description}`);
  }
  return found;
}

function findButton(
  root: FakeDomElement,
  predicate: (button: FakeDomButton) => boolean,
  description: string,
): FakeDomButton {
  const found = root.findAll(
    (el): el is FakeDomButton => el instanceof FakeDomButton && predicate(el),
  )[0];
  if (found === undefined || !(found instanceof FakeDomButton)) {
    throw new Error(`Expected button: ${description}`);
  }
  return found;
}

function findInput(
  root: FakeDomElement,
  predicate: (input: FakeDomInput) => boolean,
  description: string,
): FakeDomInput {
  const found = root.findAll(
    (el): el is FakeDomInput => el instanceof FakeDomInput && predicate(el),
  )[0];
  if (found === undefined || !(found instanceof FakeDomInput)) {
    throw new Error(`Expected input: ${description}`);
  }
  return found;
}

describe("EDITOR_ROOM_PALETTE", () => {
  it("lists every room type from ROOM_CATALOG (including Home) sorted A–Z by label with its exact label and footprint", () => {
    const expectedTypes = Object.values(ROOM_CATALOG)
      .sort((a, b) => compareTestLabels(a.defaultLabel, b.defaultLabel))
      .map((def) => def.type);
    expect(EDITOR_ROOM_PALETTE.map((entry) => entry.type)).toEqual(expectedTypes);
    expect(EDITOR_ROOM_PALETTE.some((entry) => entry.type === "home")).toBe(true);
    expect(EDITOR_ROOM_PALETTE).toContainEqual({
      type: "ceo-office",
      label: "CEO Office",
      footprint: { width: 8, height: 7 },
    });
    expect(EDITOR_ROOM_PALETTE).toContainEqual({
      type: "usage-vault",
      label: "Usage Vault",
      footprint: { width: 4, height: 4 },
    });

    for (const entry of EDITOR_ROOM_PALETTE) {
      const def = ROOM_CATALOG[entry.type];
      expect(entry.label).toBe(def.defaultLabel);
      expect(entry.footprint).toEqual(def.footprint);
    }
  });
});

describe("EDITOR_DECOR_PALETTE", () => {
  it("lists Flowerbed, Lamp post, and Tree in A–Z order as 1x1 placeable outdoor decor", () => {
    expect(EDITOR_DECOR_PALETTE).toEqual([
      { kind: "flower-bed", label: "Flowerbed", footprint: { width: 1, height: 1 } },
      { kind: "lamp-post", label: "Lamp post", footprint: { width: 1, height: 1 } },
      { kind: "tree", label: "Tree", footprint: { width: 1, height: 1 } },
    ]);
  });
});

describe("evaluateMapEditAtTile", () => {
  it("evaluates Schema 4 room stamping, auto-shell joining, role items, overlaps, limits, and bounds with friendly reasons", () => {
    const base = resetFreeformTownSpec();

    // Valid standalone Café stamp on southwest lawn (1, 17): emits floors, doors, role/decor items (snack/food/table/coffee), and region.
    const validCafe = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "cafe" },
      { x: 1, y: 17 },
    );
    expect(validCafe.ghost).toMatchObject({
      rect: { x: 1, y: 17, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(validCafe.changed).toBe(true);
    expect(validCafe.nextSpec?.regions?.find((r) => r.id === "cafe-1-17")).toBeDefined();
    expect(
      validCafe.nextSpec?.floors.some((f) => f.x === 1 && f.y === 17 && f.kind === "cafe-tile"),
    ).toBe(true);
    expect(
      validCafe.nextSpec?.items
        .filter((item) => item.id.startsWith("cafe-1-17-"))
        .map((item) => item.kind),
    ).toEqual([
      "cafe-counter",
      "snack-counter",
      "food-counter",
      "cafe-table",
      "cafe-table",
      "cafe-table",
    ]);
    expect(validCafe.nextSpec?.doors.some((d) => d.x === 1 && d.y === 21 && d.edge === "south")).toBe(
      true,
    );

    // Adjacent indoor Library stamp at (6, 11) auto-joins Café's shell (dissolves east wall & prunes shared east doors).
    const merged = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "library" },
      { x: 6, y: 11 },
    );
    expect(merged.ghost.valid).toBe(true);
    expect(merged.nextSpec).not.toBeNull();
    if (merged.nextSpec !== null) {
      expect(merged.nextSpec.regions?.find((r) => r.id === "library-6-11")).toBeDefined();
      expect(
        merged.nextSpec.items
          .filter((item) => item.id.startsWith("library-6-11-"))
          .map((item) => item.kind),
      ).toEqual(["bookshelf", "bookshelf", "bookshelf", "reading-chair", "reading-chair"]);
      // Shared edge between x=5 (Café) and x=6 (Library) has no wall and no stale door.
      expect(merged.nextSpec.doors.some((d) => d.x === 5 && d.y >= 11 && d.y <= 15 && d.edge === "east")).toBe(
        false,
      );
      const compiledMerged = compileFreeformTownSpec(merged.nextSpec);
      expect(
        compiledMerged.wallSegments?.some(
          (w) =>
            (w.tile.x === 5 && w.edge === "east" && w.tile.y >= 11 && w.tile.y <= 15) ||
            (w.tile.x === 6 && w.edge === "west" && w.tile.y >= 11 && w.tile.y <= 15),
        ),
      ).toBe(false);
    }

    // CEO Office: first placement succeeds on expanded space with waiting-sofa + waiting-chair + desk; second is rejected with friendly reason.
    const expanded = expandFreeformTown(base, "E", 10);
    const firstCeo = evaluateMapEditAtTile(
      expanded,
      expanded,
      { kind: "place-room", roomType: "ceo-office" },
      { x: 24, y: 1 },
    );
    expect(firstCeo.ghost).toMatchObject({
      rect: { x: 24, y: 1, width: 8, height: 7 },
      valid: true,
      reason: null,
    });
    expect(firstCeo.nextSpec).not.toBeNull();

    if (firstCeo.nextSpec !== null) {
      const ceoItems = firstCeo.nextSpec.items.filter((item) =>
        item.id.startsWith("ceo-office-24-1-"),
      );
      expect(ceoItems.filter((item) => item.kind === "waiting-sofa")).toHaveLength(2);
      expect(ceoItems.filter((item) => item.kind === "waiting-chair")).toHaveLength(4);
      expect(ceoItems.filter((item) => item.kind === "desk")).toHaveLength(1);

      const secondCeo = evaluateMapEditAtTile(
        firstCeo.nextSpec,
        expanded,
        { kind: "place-room", roomType: "ceo-office" },
        { x: 24, y: 10 },
      );
      expect(secondCeo.ghost).toMatchObject({
        rect: { x: 24, y: 10, width: 8, height: 7 },
        valid: false,
        reason: "Only one CEO Office is allowed per town",
      });
      expect(secondCeo.nextSpec).toBeNull();
    }

    // Usage Vault: first placement succeeds on expanded space; second is rejected with friendly reason.
    const firstVault = evaluateMapEditAtTile(
      expanded,
      expanded,
      { kind: "place-room", roomType: "usage-vault" },
      { x: 24, y: 1 },
    );
    expect(firstVault.ghost).toMatchObject({
      rect: { x: 24, y: 1, width: 4, height: 4 },
      valid: true,
      reason: null,
    });
    expect(firstVault.nextSpec).not.toBeNull();

    if (firstVault.nextSpec !== null) {
      const secondVault = evaluateMapEditAtTile(
        firstVault.nextSpec,
        expanded,
        { kind: "place-room", roomType: "usage-vault" },
        { x: 24, y: 10 },
      );
      expect(secondVault.ghost).toMatchObject({
        rect: { x: 24, y: 10, width: 4, height: 4 },
        valid: false,
        reason: "Only one Usage Vault is allowed per town",
      });
      expect(secondVault.nextSpec).toBeNull();
    }

    // Overlapping an existing region fails with a friendly label reason (no internal ids).
    const overlap = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "post-office" },
      { x: 1, y: 11 },
    );
    expect(overlap.ghost.valid).toBe(false);
    expect(overlap.ghost.reason).toBe("Overlaps the Café");
    expect(overlap.ghost.reason).not.toContain("cafe");
    expect(overlap.ghost.reason).not.toContain("post-office-1-11");
    expect(overlap.nextSpec).toBeNull();

    const overlapOffice = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "post-office" },
      { x: 1, y: 5 },
    );
    expect(overlapOffice.ghost.valid).toBe(false);
    expect(overlapOffice.ghost.reason).toBe("Overlaps the Office");
    expect(overlapOffice.ghost.reason).not.toContain("office-desks");

    // Out-of-bounds placement fails with friendly expand hint.
    const outOfBounds = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "cafe" },
      { x: base.cols - 2, y: 11 },
    );
    expect(outOfBounds.ghost.valid).toBe(false);
    expect(outOfBounds.ghost.reason).toBe("Outside the map — expand the map first");

    // Overlapping an outdoor tree shows a friendly tree reason with no internal ids.
    const specWithTree = placeFreeformOutdoorDecor(base, "tree", 2, 18);
    const onTree = evaluateMapEditAtTile(
      specWithTree,
      specWithTree,
      { kind: "place-room", roomType: "cafe" },
      { x: 1, y: 17 },
    );
    expect(onTree.ghost.valid).toBe(false);
    expect(onTree.ghost.reason).toBe("Can't place a tree inside the Café");
    expect(onTree.ghost.reason).not.toMatch(/tree-2-18|cafe-1-17/);

    // Placing a Home at (1, 17) succeeds in Schema 4 without imposing the legacy 7x7/8x8 reserve, emitting a bed item.
    const validHome = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "home" },
      { x: 1, y: 17 },
    );
    expect(validHome.ghost).toMatchObject({
      rect: { x: 1, y: 17, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(validHome.changed).toBe(true);
    expect(validHome.nextSpec?.regions?.find((r) => r.id === "home-1-17")).toMatchObject({
      roomType: "home",
      rect: { x: 1, y: 17, width: 5, height: 5 },
    });
    expect(validHome.nextSpec?.items.find((i) => i.id === "home-1-17-bed")).toMatchObject({
      kind: "bed",
      origin: { x: 3, y: 17 },
    });

    // Home overlapping Home 1 is rejected with friendly label.
    const homeOverlapsExisting = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "home" },
      { x: 12, y: 11 },
    );
    expect(homeOverlapsExisting.ghost.valid).toBe(false);
    expect(homeOverlapsExisting.ghost.reason).toBe("Overlaps Home 1");
    expect(homeOverlapsExisting.ghost.reason).not.toContain("home-1");
  });

  it("evaluates path painting, erasing, and Assign tool hover/selection with friendly reasons and no internal ids", () => {
    const base = resetFreeformTownSpec();
    const initialPathCount = base.floors.filter((f) => f.kind === "path").length;

    // Valid path paint on open grass.
    const paintGrass = evaluateMapEditAtTile(base, base, { kind: "path" }, { x: 2, y: 17 });
    expect(paintGrass.ghost).toMatchObject({
      rect: { x: 2, y: 17, width: 1, height: 1 },
      valid: true,
      reason: null,
    });
    expect(paintGrass.changed).toBe(true);
    expect(paintGrass.nextSpec?.floors.filter((f) => f.kind === "path")).toHaveLength(
      initialPathCount + 1,
    );

    // Painting on an existing path tile is valid and reports changed=false (idempotent drag).
    const paintExisting = evaluateMapEditAtTile(base, base, { kind: "path" }, { x: 10, y: 9 });
    expect(paintExisting.ghost.valid).toBe(true);
    expect(paintExisting.changed).toBe(false);

    // Painting inside a room region is rejected with friendly name.
    const paintInOffice = evaluateMapEditAtTile(base, base, { kind: "path" }, { x: 3, y: 3 });
    expect(paintInOffice.ghost.valid).toBe(false);
    expect(paintInOffice.ghost.reason).toMatch(/inside "Office"/i);
    expect(paintInOffice.ghost.reason).not.toContain("office-desks");

    // Erasing an existing path tile is valid.
    const erasePath = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 10, y: 9 });
    expect(erasePath.ghost).toMatchObject({
      rect: { x: 10, y: 9, width: 1, height: 1 },
      valid: true,
      reason: null,
    });
    expect(erasePath.changed).toBe(true);

    // Erasing empty grass reports invalid reason.
    const eraseEmpty = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 2, y: 17 });
    expect(eraseEmpty.ghost.valid).toBe(false);
    expect(eraseEmpty.ghost.reason).toBe("No decor, room, or path tile to erase");

    // Erasing a home region succeeds and removes that home and its bed.
    const eraseHome = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 13, y: 12 });
    expect(eraseHome.ghost).toMatchObject({
      rect: { x: 12, y: 11, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(eraseHome.nextSpec?.regions?.some((r) => r.id === "home-1")).toBe(false);
    expect(eraseHome.nextSpec?.items.some((i) => i.id === "home-1-bed")).toBe(false);

    // Erasing the last café succeeds and removes it.
    const eraseLastCafe = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 2, y: 12 });
    expect(eraseLastCafe.ghost).toMatchObject({
      rect: { x: 1, y: 11, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(eraseLastCafe.nextSpec?.regions?.some((r) => r.id === "cafe")).toBe(false);

    // Erasing a duplicate café succeeds cleanly.
    const withSecondCafe = stampRoom(base, "cafe", 1, 17);
    const eraseSecondCafe = evaluateMapEditAtTile(
      withSecondCafe,
      base,
      { kind: "erase" },
      { x: 2, y: 18 },
    );
    expect(eraseSecondCafe.ghost).toMatchObject({
      rect: { x: 1, y: 17, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(eraseSecondCafe.nextSpec?.regions?.some((r) => r.id === "cafe-1-17")).toBe(false);

    // Assign tool: hovering role items (bed, desk, snack-counter, bench-seat) yields valid Select ghost.
    const hoverBed = evaluateMapEditAtTile(base, base, { kind: "assign" }, { x: 14, y: 11 });
    expect(hoverBed.ghost).toEqual({
      rect: { x: 14, y: 11, width: 1, height: 2 },
      valid: true,
      reason: null,
      actionLabel: "Select Bed",
    });
    expect(hoverBed.selectedItemId).toBe("home-1-bed");

    const hoverDesk = evaluateMapEditAtTile(base, base, { kind: "assign" }, { x: 3, y: 2 });
    expect(hoverDesk.ghost.valid).toBe(true);
    expect(hoverDesk.ghost.actionLabel).toBe("Select Desk");
    expect(hoverDesk.selectedItemId).toBe("office-desks-desk-1");

    const hoverSnackCounter = evaluateMapEditAtTile(base, base, { kind: "assign" }, { x: 2, y: 11 });
    expect(hoverSnackCounter.ghost.valid).toBe(true);
    expect(hoverSnackCounter.ghost.actionLabel).toBe("Select Snack counter");
    expect(hoverSnackCounter.selectedItemId).toBe("cafe-snack-counter");

    // Assign tool: hovering decor (coffee machine, tree) or empty tile yields friendly invalid reason with no internal ids.
    const hoverCoffeeMachine = evaluateMapEditAtTile(base, base, { kind: "assign" }, { x: 1, y: 11 });
    expect(hoverCoffeeMachine.ghost.valid).toBe(false);
    expect(hoverCoffeeMachine.ghost.reason).toBe("Coffee machine can't be assigned to a bot");
    expect(hoverCoffeeMachine.ghost.reason).not.toContain("cafe-counter");

    const hoverEmpty = evaluateMapEditAtTile(base, base, { kind: "assign" }, { x: 2, y: 17 });
    expect(hoverEmpty.ghost.valid).toBe(false);
    expect(hoverEmpty.ghost.reason).toBe("No assignable station here");
  });

  it("evaluates placing tree, flowerbed, and lamp-post, rejecting invalid spots with friendly reasons, and erases decor before room or path", () => {
    const base = resetFreeformTownSpec();

    // Valid placement on grass and inside Park (grass and plaza).
    const placeTree = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "tree" },
      { x: 1, y: 0 },
    );
    expect(placeTree.ghost).toEqual({
      rect: { x: 1, y: 0, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Place Tree (1×1)",
    });
    expect(placeTree.changed).toBe(true);
    expect(placeTree.nextSpec).toEqual(placeFreeformOutdoorDecor(base, "tree", 1, 0));

    const placeFlowerbed = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "flower-bed" },
      { x: 14, y: 2 },
    );
    expect(placeFlowerbed.ghost).toEqual({
      rect: { x: 14, y: 2, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Place Flowerbed (1×1)",
    });
    expect(placeFlowerbed.nextSpec).toEqual(placeFreeformOutdoorDecor(base, "flower-bed", 14, 2));

    const placeLamp = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "lamp-post" },
      { x: 16, y: 3 },
    );
    expect(placeLamp.ghost).toEqual({
      rect: { x: 16, y: 3, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Place Lamp post (1×1)",
    });
    expect(placeLamp.nextSpec).toEqual(placeFreeformOutdoorDecor(base, "lamp-post", 16, 3));

    // Invalid placement returns friendly reasons with no internal ids.
    const treeInOffice = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "tree" },
      { x: 1, y: 2 },
    );
    expect(treeInOffice.ghost.valid).toBe(false);
    expect(treeInOffice.ghost.reason).toBe("Can't place a tree inside the Office");
    expect(treeInOffice.ghost.reason).not.toMatch(/office-desks|tree-1-2/);

    const lampOnPath = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "lamp-post" },
      { x: 5, y: 9 },
    );
    expect(lampOnPath.ghost.valid).toBe(false);
    expect(lampOnPath.ghost.reason).toBe("Can't place a lamp post on a path");
    expect(lampOnPath.ghost.reason).not.toMatch(/lamp-post-5-9/);

    const flowerOnParkPath = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "flower-bed" },
      { x: 13, y: 4 },
    );
    expect(flowerOnParkPath.ghost.valid).toBe(false);
    expect(flowerOnParkPath.ghost.reason).toBe("Can't place a flowerbed on a path");

    const flowerOnFountain = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "flower-bed" },
      { x: 17, y: 4 },
    );
    expect(flowerOnFountain.ghost.valid).toBe(false);
    expect(flowerOnFountain.ghost.reason).toBe("Overlaps existing furniture");

    const lampOnBench = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "lamp-post" },
      { x: 16, y: 1 },
    );
    expect(lampOnBench.ghost.valid).toBe(false);
    expect(lampOnBench.ghost.reason).toBe("Overlaps a seat");

    const treeOnDefaultFlower = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "tree" },
      { x: 13, y: 1 },
    );
    expect(treeOnDefaultFlower.ghost.valid).toBe(false);
    expect(treeOnDefaultFlower.ghost.reason).toBe("Overlaps a flowerbed");
    expect(treeOnDefaultFlower.ghost.reason).not.toMatch(/park-flowers-1|tree-13-1/);

    // Erase removes decor on the clicked tile first, keeping the Park region intact.
    const eraseParkTree = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 12, y: 1 });
    expect(eraseParkTree.ghost).toEqual({
      rect: { x: 12, y: 1, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Remove Tree",
    });
    expect(eraseParkTree.nextSpec?.regions?.some((r) => r.id === "park")).toBe(true);
    expect(eraseParkTree.nextSpec?.items.some((d) => d.id === "park-tree-1")).toBe(false);

    const eraseParkFlower = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 13, y: 1 });
    expect(eraseParkFlower.ghost).toEqual({
      rect: { x: 13, y: 1, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Remove Flowerbed",
    });
    expect(eraseParkFlower.nextSpec?.regions?.some((r) => r.id === "park")).toBe(true);
    expect(eraseParkFlower.nextSpec?.items.some((d) => d.id === "park-flowers-1")).toBe(false);

    // Placing a lamp-post inside the Park and erasing it removes only the lamp-post; erasing again targets the Park.
    const withParkLamp = placeFreeformOutdoorDecor(base, "lamp-post", 14, 2);
    const eraseParkLamp = evaluateMapEditAtTile(
      withParkLamp,
      base,
      { kind: "erase" },
      { x: 14, y: 2 },
    );
    expect(eraseParkLamp.ghost).toEqual({
      rect: { x: 14, y: 2, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Remove Lamp post",
    });
    expect(eraseParkLamp.nextSpec).toEqual(base);
    expect(eraseParkLamp.nextSpec?.regions?.some((r) => r.id === "park")).toBe(true);

    const eraseEmptyParkTile = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 14, y: 2 });
    expect(eraseEmptyParkTile.ghost).toEqual({
      rect: { x: 12, y: 1, width: 11, height: 8 },
      valid: true,
      reason: null,
      actionLabel: "Remove Park",
    });
    expect(eraseEmptyParkTile.nextSpec?.regions?.some((r) => r.id === "park")).toBe(false);

    // Erasing a street tree on grass removes it cleanly.
    const eraseStreetTree = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 0, y: 0 });
    expect(eraseStreetTree.ghost).toEqual({
      rect: { x: 0, y: 0, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Remove Tree",
    });
    expect(eraseStreetTree.nextSpec?.items.some((d) => d.id === "street-tree-1")).toBe(false);
  });
});

describe("createMapEditorController", () => {
  it("manages enter, tool selection, click/drag edits, expand, Escape/cancel restore, save errors, and confirmed reset", async () => {
    const previewed: (TownSpec | FreeformTownSpec | null)[] = [];
    const ghosts: (MapEditGhost | null)[] = [];
    const activeTransitions: boolean[] = [];
    const savedSpecs: FreeformTownSpec[] = [];
    const savedResetFlags: boolean[] = [];
    const saveSpec = vi.fn<(spec: FreeformTownSpec) => Promise<FreeformTownSpec>>();
    const resetSpec = vi.fn<() => Promise<FreeformTownSpec>>();

    const controller = createMapEditorController({
      saveSpec,
      resetSpec,
      onPreviewSpec: (spec) => previewed.push(spec),
      onGhostChange: (ghost) => ghosts.push(ghost),
      onActiveChange: (active) => activeTransitions.push(active),
      onSaved: (spec, meta) => {
        savedSpecs.push(spec);
        savedResetFlags.push(meta?.reset === true);
      },
    });

    expect(controller.getState().active).toBe(false);
    expect(controller.handleKeyDown("Escape")).toBe(false);

    // Enter edit mode on default town (savedSpec = null).
    controller.enter(null);
    expect(controller.getState().active).toBe(true);
    expect(activeTransitions).toEqual([true]);

    // Place a café stamp at (1, 17) via click; drag must NOT place rooms.
    controller.setTool({ kind: "place-room", roomType: "cafe" });
    controller.hover({ x: 1, y: 17 });
    expect(controller.getState().ghost?.valid).toBe(true);
    expect(controller.shouldDragPaintTile({ x: 1, y: 17 })).toBe(false);
    expect(controller.applyAt({ x: 1, y: 17 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 1, y: 17 }, "click")).toBe(true);
    expect(controller.getState().dirty).toBe(true);
    expect(controller.getState().draft?.regions?.some((r) => r.id === "cafe-1-17")).toBe(true);
    expect(previewed[previewed.length - 1]).toEqual(controller.getState().draft);
    // Ghost at (1, 17) immediately turns invalid because the stamp now occupies that spot.
    expect(controller.getState().ghost?.valid).toBe(false);

    // Switch to Path tool: drag paints tiles cleanly.
    controller.setTool({ kind: "path" });
    expect(controller.shouldDragPaintTile({ x: 0, y: 17 })).toBe(true);
    expect(controller.applyAt({ x: 0, y: 17 }, "drag")).toBe(true);
    expect(controller.applyAt({ x: 0, y: 18 }, "drag")).toBe(true);
    expect(controller.applyAt({ x: 0, y: 18 }, "drag")).toBe(false); // already painted

    // Switch to Erase tool: drag erases paths, NEVER removes rooms; click removes the extra café.
    controller.setTool({ kind: "erase" });
    expect(controller.shouldDragPaintTile({ x: 0, y: 17 })).toBe(true);
    expect(controller.shouldDragPaintTile({ x: 2, y: 18 })).toBe(false); // on cafe-1-17
    expect(controller.applyAt({ x: 2, y: 18 }, "drag")).toBe(false); // drag ignores rooms
    expect(controller.applyAt({ x: 0, y: 17 }, "drag")).toBe(true); // drag erases path
    expect(controller.applyAt({ x: 2, y: 18 }, "click")).toBe(true); // click removes room
    expect(controller.getState().draft?.regions?.some((r) => r.id === "cafe-1-17")).toBe(false);

    // Place a lamp-post in the Park via click (drag does not place decor), then erase it without removing the Park.
    controller.setTool({ kind: "place-decor", decorKind: "lamp-post" });
    expect(controller.shouldDragPaintTile({ x: 14, y: 2 })).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "click")).toBe(true);
    expect(controller.getState().draft?.items.some((d) => d.id === "lamp-post-14-2")).toBe(true);

    controller.setTool({ kind: "erase" });
    expect(controller.shouldDragPaintTile({ x: 14, y: 2 })).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "click")).toBe(true);
    expect(controller.getState().draft?.items.some((d) => d.id === "lamp-post-14-2")).toBe(false);
    expect(controller.getState().draft?.regions?.some((r) => r.id === "park")).toBe(true);

    // Directional expand: invalid inputs fail cleanly without mutating draft; valid N/E/S/W/all apply.
    const beforeExpand = controller.getState().draft;
    expect(beforeExpand).not.toBeNull();
    expect(controller.expand("S", 0)).toBe(false);
    expect(controller.getState().error).toMatch(/1 to 50/i);
    expect(controller.getState().draft).toEqual(beforeExpand);

    expect(controller.expand("S", 51)).toBe(false);
    expect(controller.getState().error).toMatch(/1 to 50/i);
    expect(controller.getState().draft).toEqual(beforeExpand);

    expect(controller.expand("S", 2.5)).toBe(false);
    expect(controller.getState().error).toMatch(/1 to 50/i);
    expect(controller.getState().draft).toEqual(beforeExpand);

    expect(Reflect.apply(controller.expand, controller, ["NE", 5])).toBe(false);
    expect(controller.getState().error).toMatch(/direction/i);
    expect(controller.getState().draft).toEqual(beforeExpand);

    const officeBefore = beforeExpand?.regions?.find((r) => r.id === "office-desks");
    expect(officeBefore).toBeDefined();

    expect(controller.expand("E", 4)).toBe(true);
    expect(controller.getState().error).toBeNull();
    expect(controller.getState().draft?.cols).toBe((beforeExpand?.cols ?? 0) + 4);
    expect(controller.getState().draft?.rows).toBe(beforeExpand?.rows);

    expect(controller.expand("W", 3)).toBe(true);
    expect(controller.getState().draft?.cols).toBe((beforeExpand?.cols ?? 0) + 7);
    expect(controller.getState().draft?.regions?.find((r) => r.id === "office-desks")?.rect.x).toBe(
      (officeBefore?.rect.x ?? 0) + 3,
    );

    expect(controller.expand("N", 2)).toBe(true);
    expect(controller.getState().draft?.rows).toBe((beforeExpand?.rows ?? 0) + 2);
    expect(controller.getState().draft?.regions?.find((r) => r.id === "office-desks")?.rect.y).toBe(
      (officeBefore?.rect.y ?? 0) + 2,
    );

    expect(controller.expand("all", 2)).toBe(true);
    expect(controller.getState().draft?.cols).toBe((beforeExpand?.cols ?? 0) + 11);
    expect(controller.getState().draft?.rows).toBe((beforeExpand?.rows ?? 0) + 6);
    expect(
      controller.getState().draft?.regions?.find((r) => r.id === "office-desks")?.rect,
    ).toMatchObject({
      x: (officeBefore?.rect.x ?? 0) + 5,
      y: (officeBefore?.rect.y ?? 0) + 4,
    });

    // Escape cancels and restores savedSpec (null).
    expect(controller.handleKeyDown("Escape")).toBe(true);
    expect(controller.getState().active).toBe(false);
    expect(previewed[previewed.length - 1]).toBeNull();
    expect(ghosts[ghosts.length - 1]).toBeNull();

    // Re-enter with a saved Schema 4 spec, edit, fail save with 4xx (keeps draft!), then succeed.
    const initialSaved = stampRoom(resetFreeformTownSpec(), "library", 1, 17);
    controller.enter(initialSaved);
    controller.setTool({ kind: "path" });
    expect(controller.applyAt({ x: 0, y: 17 }, "click")).toBe(true);
    const editedDraft = controller.getState().draft;
    expect(editedDraft).not.toBeNull();

    saveSpec.mockRejectedValueOnce(new Error("Town rows (24) cannot shrink below previous rows (34)"));
    expect(await controller.save()).toBe(false);
    expect(controller.getState().active).toBe(true);
    expect(controller.getState().draft).toEqual(editedDraft);
    expect(controller.getState().error).toBe(
      "Town rows (24) cannot shrink below previous rows (34)",
    );
    expect(savedSpecs).toHaveLength(0);

    saveSpec.mockImplementationOnce(async (spec) => spec);
    expect(await controller.save()).toBe(true);
    expect(controller.getState().active).toBe(false);
    expect(savedSpecs).toEqual([editedDraft]);

    // Enter again, expand, request reset -> cancel reset -> request reset -> confirm reset.
    const expandedSaved = expandFreeformTown(
      setFreeformPathTile(initialSaved, { x: 0, y: 17 }, true),
      "S",
      10,
    );
    controller.enter(expandedSaved);
    controller.requestReset();
    expect(controller.getState().confirmingReset).toBe(true);
    controller.cancelReset();
    expect(controller.getState().confirmingReset).toBe(false);

    // Confirm without requestReset is a no-op.
    expect(await controller.confirmReset()).toBe(false);

    controller.requestReset();
    const saveCallsBeforeReset = saveSpec.mock.calls.length;
    resetSpec.mockRejectedValueOnce(new Error("Server busy"));
    expect(await controller.confirmReset()).toBe(false);
    expect(controller.getState().active).toBe(true);
    expect(controller.getState().draft).toEqual(expandedSaved);
    expect(controller.getState().error).toBe("Server busy");
    expect(saveSpec).toHaveBeenCalledTimes(saveCallsBeforeReset);

    controller.requestReset();
    const expectedReset = resetFreeformTownSpec();
    resetSpec.mockResolvedValueOnce(expectedReset);
    expect(await controller.confirmReset()).toBe(true);
    expect(controller.getState().active).toBe(false);
    expect(saveSpec).toHaveBeenCalledTimes(saveCallsBeforeReset);
    expect(resetSpec).toHaveBeenCalledTimes(2);
    expect(savedSpecs[savedSpecs.length - 1]).toEqual(expectedReset);
    expect(savedResetFlags[savedResetFlags.length - 1]).toBe(true);
    expect(expectedReset.rows).toBe(24);
    expect(expectedReset.rows).toBeLessThan(expandedSaved.rows);
  });

  it("assigns and clears beds, desks, bookshelves, and other role objects with per-role uniqueness and persists on a temp town file", async () => {
    const dir = await makeTempDir();
    const tempTownFile = join(dir, "town.json");
    const store = createTownStore(tempTownFile);

    const previewed: (TownSpec | FreeformTownSpec | null)[] = [];
    const savedSpecs: FreeformTownSpec[] = [];

    const controller = createMapEditorController({
      saveSpec: (spec) => store.save(spec),
      resetSpec: () => store.reset(),
      onPreviewSpec: (spec) => previewed.push(spec),
      onSaved: (spec) => savedSpecs.push(spec),
    });

    controller.enter(null);

    // Stamp a second Home at (1, 17) and a Library at (6, 11).
    controller.setTool({ kind: "place-room", roomType: "home" });
    expect(controller.applyAt({ x: 1, y: 17 }, "click")).toBe(true);
    controller.setTool({ kind: "place-room", roomType: "library" });
    expect(controller.applyAt({ x: 6, y: 11 }, "click")).toBe(true);

    // Assign tool selects a desk on click (never on drag) and rejects decor.
    controller.setTool({ kind: "assign" });
    expect(controller.applyAt({ x: 3, y: 2 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 3, y: 2 }, "click")).toBe(true);
    expect(controller.getState().selectedItemId).toBe("office-desks-desk-1");
    expect(controller.applyAt({ x: 1, y: 11 }, "click")).toBe(false); // coffee machine decor
    expect(controller.getState().ghost?.reason).toBe("Coffee machine can't be assigned to a bot");

    // Assign bot-synth-alpha to bed, desk, bookshelf, and snack counter (different roles all allowed!).
    expect(controller.assignItem("home-1-bed", "bot-synth-alpha")).toBe(true);
    expect(controller.assignItem("office-desks-desk-1", "bot-synth-alpha")).toBe(true);
    expect(controller.assignItem("library-6-11-bookshelf-1", "bot-synth-alpha")).toBe(true);
    expect(controller.assignItem("cafe-snack-counter", "bot-synth-alpha")).toBe(true);
    expect(controller.getState().error).toBeNull();
    const afterAssign = controller.getState().draft;
    expect(previewed[previewed.length - 1]).toEqual(afterAssign);

    // Assigning the same bot to a second bed or second desk (same role!) fails cleanly without mutating draft.
    expect(controller.assignItem("home-1-17-bed", "bot-synth-alpha")).toBe(false);
    expect(controller.getState().error).toBe(
      "That bot is already assigned to another station of that role",
    );
    expect(controller.getState().draft).toEqual(afterAssign);

    expect(controller.assignItem("office-desks-desk-2", "bot-synth-alpha")).toBe(false);
    expect(controller.getState().error).toBe(
      "That bot is already assigned to another station of that role",
    );
    expect(controller.getState().draft).toEqual(afterAssign);

    // Trying to assign a decor item fails with a friendly reason and no internal id.
    expect(controller.assignItem("cafe-counter-1", "bot-synth-alpha")).toBe(false);
    expect(controller.getState().error).toBe("Coffee machine can't be assigned to a bot");
    expect(controller.getState().error).not.toContain("cafe-counter-1");

    // Save to temp town file and verify Schema 4 persistence of stamps & assignedBotId.
    expect(await controller.save()).toBe(true);
    const rawOnDisk: unknown = JSON.parse(await readFile(tempTownFile, "utf8"));
    expect(rawOnDisk).toEqual({
      schemaVersion: 4,
      spec: savedSpecs[0],
    });
    const reloaded = await store.load();
    expect(reloaded.error).toBeNull();
    expect(reloaded.spec?.items.find((i) => i.id === "home-1-bed")?.assignedBotId).toBe(
      "bot-synth-alpha",
    );
    expect(reloaded.spec?.items.find((i) => i.id === "office-desks-desk-1")?.assignedBotId).toBe(
      "bot-synth-alpha",
    );
    expect(
      reloaded.spec?.items.find((i) => i.id === "library-6-11-bookshelf-1")?.assignedBotId,
    ).toBe("bot-synth-alpha");
    expect(reloaded.spec?.items.find((i) => i.id === "cafe-snack-counter")?.assignedBotId).toBe(
      "bot-synth-alpha",
    );

    // Re-enter with reloaded spec, clear bed & desk assignments -> objects return to shared pool.
    controller.enter(reloaded.spec);
    expect(controller.assignItem("home-1-bed", null)).toBe(true);
    expect(controller.assignItem("office-desks-desk-1", null)).toBe(true);
    expect(controller.assignItem("home-1-17-bed", "bot-synth-alpha")).toBe(true);
    expect(await controller.save()).toBe(true);

    const afterClear = await store.load();
    expect(afterClear.spec?.items.find((i) => i.id === "home-1-bed")?.assignedBotId).toBeUndefined();
    expect(
      afterClear.spec?.items.find((i) => i.id === "office-desks-desk-1")?.assignedBotId,
    ).toBeUndefined();
    expect(afterClear.spec?.items.find((i) => i.id === "home-1-17-bed")?.assignedBotId).toBe(
      "bot-synth-alpha",
    );

    // Verify cleared bed is back in the shared pool for another sleeping bot via placeBots.
    expect(afterClear.spec).not.toBeNull();
    if (afterClear.spec !== null) {
      const layout = createWorldLayoutFromTownMap(compileFreeformTownSpec(afterClear.spec));
      const placed = placeBots(
        [
          { id: "bot-synth-alpha", state: "off", peers: [] },
          { id: "bot-synth-beta", state: "off", peers: [] },
        ],
        layout,
      );
      const betaTile = placed.find((entry) => entry.bot.id === "bot-synth-beta")?.tile;
      const alphaTile = placed.find((entry) => entry.bot.id === "bot-synth-alpha")?.tile;
      expect(alphaTile).toEqual({ x: 2, y: 18 }); // assigned home-1-17-bed bedside
      expect(betaTile).toEqual({ x: 13, y: 12 }); // cleared home-1-bed bedside (shared pool)
    }

    // 256-tile cap: two all x 50 expands from 24x24 succeed (124, then 224); a third fails cleanly.
    controller.enter(null);
    expect(controller.expand("all", 50)).toBe(true);
    expect({
      cols: controller.getState().draft?.cols,
      rows: controller.getState().draft?.rows,
    }).toEqual({ cols: 124, rows: 124 });

    expect(controller.expand("all", 50)).toBe(true);
    const draftAt224 = controller.getState().draft;
    expect({ cols: draftAt224?.cols, rows: draftAt224?.rows }).toEqual({ cols: 224, rows: 224 });

    expect(controller.expand("all", 50)).toBe(false);
    expect(controller.getState().error).toBe("The map can't be bigger than 256×256");
    expect(controller.getState().draft).toEqual(draftAt224);
  });
});

describe("createMapEditorPanel DOM behavior", () => {
  it("renders toolbar, room palette with footprints, tools (Path/Erase/Assign), live feedback, reset confirm, save errors, Esc cancel, and cleans up on destroy", async () => {
    const doc = new FakeDomDocument();
    const savedState: { current: FreeformTownSpec | null } = { current: null };
    const previewed: (TownSpec | FreeformTownSpec | null)[] = [];
    const saveSpec = vi.fn<(spec: FreeformTownSpec) => Promise<FreeformTownSpec>>();
    const resetSpec = vi.fn<() => Promise<FreeformTownSpec>>();

    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => savedState.current,
      saveSpec,
      resetSpec,
      onPreviewSpec: (spec) => previewed.push(spec),
      onSaved: (spec) => {
        savedState.current = spec;
      },
    });

    let capturedAmountInput: FakeDomInput | undefined;
    const capturedDirButtons: FakeDomButton[] = [];
    const capturedDecorButtons: FakeDomButton[] = [];

    try {
      // Style element injected once into document.head, anchoring the Edit map button at the footer's
      // right end and keeping the editor panel above --bw-footer-height.
      const styleEl = doc.getElementById("bot-world-map-editor-styles");
      expect(styleEl).not.toBeNull();
      const css = styleEl?.textContent ?? "";
      expect(css).toMatch(/\.bw-map-toolbar\s*\{[^}]*right:\s*16px;[^}]*bottom:\s*10px;/s);
      expect(css).not.toMatch(/\.bw-map-toolbar\s*\{[^}]*left:\s*292px;/s);
      expect(css).toMatch(
        /\.bw-map-editor\s*\{[^}]*max-height:\s*calc\(100vh - var\(--bw-footer-height, 0px\) - 32px\);/s,
      );

      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      const panel = doc.getElementById("bw-map-editor-panel");
      expect(panel).not.toBeNull();
      expect(panel?.hidden).toBe(true);
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

      // Open panel via toolbar toggle.
      toggleBtn.click();
      expect(panel?.hidden).toBe(false);
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
      expect(mounted.isActive()).toBe(true);

      // Every catalog room (including Home) appears with its footprint.
      for (const entry of EDITOR_ROOM_PALETTE) {
        const roomBtn = findButton(
          doc.body,
          (b) => b.getAttribute("data-room-type") === entry.type,
          `room ${entry.type}`,
        );
        const childTexts = roomBtn.children.map((c) => c.textContent).join(" ");
        expect(childTexts).toContain(entry.label);
        expect(childTexts).toContain(`${entry.footprint.width}×${entry.footprint.height}`);
      }
      expect(
        doc.body.findAll((el) => el.getAttribute("data-room-type") === "home"),
      ).toHaveLength(1);

      // Every placeable outdoor decor item (Tree, Flowerbed, Lamp post) appears with a 1×1 footprint.
      for (const entry of EDITOR_DECOR_PALETTE) {
        const decorBtn = findButton(
          doc.body,
          (b) => b.getAttribute("data-decor-kind") === entry.kind,
          `decor ${entry.kind}`,
        );
        const childTexts = decorBtn.children.map((c) => c.textContent).join(" ");
        expect(childTexts).toContain(entry.label);
        expect(childTexts).toContain("1×1");
        capturedDecorButtons.push(decorBtn);
      }

      // Click Path, Assign, Library, and Decor buttons -> aria-pressed tracks active tool.
      const pathBtn = findButton(doc.body, (b) => b.getAttribute("data-tool") === "path", "Path");
      const eraseBtn = findButton(doc.body, (b) => b.getAttribute("data-tool") === "erase", "Erase");
      const assignBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-tool") === "assign",
        "Assign",
      );
      const libraryBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-room-type") === "library",
        "Library",
      );
      const lampPostBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-decor-kind") === "lamp-post",
        "Lamp post",
      );
      const roomsTabBtn = findButton(
        doc.body,
        (b) => b.getAttribute("role") === "tab" && b.getAttribute("data-tab") === "rooms",
        "Rooms tab",
      );
      expect(doc.focusedElement).toBe(roomsTabBtn);

      pathBtn.click();
      expect(pathBtn.getAttribute("aria-pressed")).toBe("true");
      expect(eraseBtn.getAttribute("aria-pressed")).toBe("false");
      expect(assignBtn.getAttribute("aria-pressed")).toBe("false");

      assignBtn.click();
      expect(assignBtn.getAttribute("aria-pressed")).toBe("true");
      expect(pathBtn.getAttribute("aria-pressed")).toBe("false");

      lampPostBtn.click();
      expect(lampPostBtn.getAttribute("aria-pressed")).toBe("true");
      expect(assignBtn.getAttribute("aria-pressed")).toBe("false");

      const feedbackEl = doc.body.findAll((el) => el.className === "bw-map-feedback")[0];
      expect(feedbackEl).toBeDefined();

      mounted.controller.hover({ x: 1, y: 0 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("valid");
      expect(feedbackEl?.textContent).toBe("✓ Place Lamp post (1×1) at (1, 0)");

      mounted.controller.hover({ x: 5, y: 9 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("invalid");
      expect(feedbackEl?.textContent).toBe("✕ Can't place a lamp post on a path");

      libraryBtn.click();
      expect(libraryBtn.getAttribute("aria-pressed")).toBe("true");
      expect(lampPostBtn.getAttribute("aria-pressed")).toBe("false");

      // Hover feedback shows green valid and red invalid with friendly label reasons.
      mounted.controller.hover({ x: 1, y: 17 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("valid");
      expect(feedbackEl?.textContent).toContain("Place Library");

      mounted.controller.hover({ x: 1, y: 11 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("invalid");
      expect(feedbackEl?.textContent).toBe("✕ Overlaps the Café");

      mounted.controller.hover({ x: 22, y: 11 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("invalid");
      expect(feedbackEl?.textContent).toBe("✕ Outside the map — expand the map first");

      eraseBtn.click();
      mounted.controller.hover({ x: 13, y: 1 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("valid");
      expect(feedbackEl?.textContent).toBe("✓ Remove Flowerbed at (13, 1)");

      mounted.controller.hover({ x: 13, y: 12 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("valid");
      expect(feedbackEl?.textContent).toBe("✓ Remove Home 1 at (13, 12)");

      mounted.controller.hover({ x: 2, y: 12 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("valid");
      expect(feedbackEl?.textContent).toBe("✓ Remove Café at (2, 12)");

      mounted.controller.hover({ x: 2, y: 17 });
      expect(feedbackEl?.getAttribute("data-state")).toBe("invalid");
      expect(feedbackEl?.textContent).toBe("✕ No decor, room, or path tile to erase");

      // Save with client-side TownSpecValidationError shows friendly error (never raw id).
      const saveBtn = findButton(doc.body, (b) => b.getAttribute("data-action") === "save", "Save");
      const errorEl = doc.body.findAll((el) => el.getAttribute("role") === "alert")[0];
      expect(errorEl?.hidden).toBe(true);

      saveSpec.mockRejectedValueOnce(
        new TownSpecValidationError(
          'Room "post-office-1-5" overlaps room "office-desks" at (1,5)',
          { code: "room-overlap", existingRoomType: "office-desks", existingRoomLabel: "Office" },
        ),
      );
      saveBtn.click();
      await vi.waitFor(() => {
        expect(errorEl?.hidden).toBe(false);
      });
      expect(errorEl?.textContent).toBe("Overlaps the Office");

      // Directional expand controls render N/E/S/W/all picker, 1-50 amount input, and apply button.
      const metaEl = doc.body.findAll((el) => el.className === "bw-map-editor-meta")[0];
      expect(metaEl?.textContent).toContain("24×24");

      const dirButtons = new Map<string, FakeDomButton>();
      for (const direction of EXPAND_DIRECTIONS) {
        const dirBtn = findButton(
          doc.body,
          (b) => b.getAttribute("data-expand-direction") === direction,
          `expand direction ${direction}`,
        );
        expect(dirBtn.getAttribute("aria-label")).toBeTruthy();
        dirButtons.set(direction, dirBtn);
        capturedDirButtons.push(dirBtn);
      }
      expect(dirButtons.get("S")?.getAttribute("aria-pressed")).toBe("true");
      expect(dirButtons.get("W")?.getAttribute("aria-pressed")).toBe("false");

      const amountLabel = doc.body.findAll(
        (el) => el.tagName === "label" && el.getAttribute("for") === "bw-map-expand-amount",
      )[0];
      expect(amountLabel).toBeDefined();
      const amountInput = findInput(
        doc.body,
        (input) => input.id === "bw-map-expand-amount",
        "Expand amount",
      );
      capturedAmountInput = amountInput;
      expect(amountInput.type).toBe("number");
      expect(amountInput.min).toBe("1");
      expect(amountInput.max).toBe("50");
      expect(amountInput.step).toBe("1");
      expect(amountInput.getAttribute("aria-invalid")).toBe("false");

      const expandBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-action") === "expand",
        "Expand map",
      );

      // Invalid amount shows error alert, marks aria-invalid, and does not change the draft.
      amountInput.setValue("51");
      expect(amountInput.getAttribute("aria-invalid")).toBe("true");
      expandBtn.click();
      expect(errorEl?.hidden).toBe(false);
      expect(errorEl?.textContent).toMatch(/1 to 50/i);
      expect(metaEl?.textContent).toContain("24×24");

      amountInput.setValue("0");
      expect(amountInput.getAttribute("aria-invalid")).toBe("true");
      expandBtn.click();
      expect(metaEl?.textContent).toContain("24×24");

      // Pick W and expand by 5 -> cols 24 -> 29, office region shifts from x=1 to x=6, error clears.
      dirButtons.get("W")?.click();
      expect(dirButtons.get("W")?.getAttribute("aria-pressed")).toBe("true");
      expect(dirButtons.get("S")?.getAttribute("aria-pressed")).toBe("false");
      amountInput.setValue("5");
      expect(amountInput.getAttribute("aria-invalid")).toBe("false");
      expandBtn.click();
      expect(errorEl?.hidden).toBe(true);
      expect(metaEl?.textContent).toContain("29×24");
      expect(
        mounted.controller.getState().draft?.regions?.find((r) => r.id === "office-desks")?.rect,
      ).toMatchObject({ x: 6, y: 1 });

      // Pick All and expand by 3 -> 29x24 -> 35x30, office shifts from (6, 1) to (9, 4).
      dirButtons.get("all")?.click();
      expect(dirButtons.get("all")?.getAttribute("aria-pressed")).toBe("true");
      amountInput.setValue("3");
      expandBtn.click();
      expect(metaEl?.textContent).toContain("35×30");
      expect(
        mounted.controller.getState().draft?.regions?.find((r) => r.id === "office-desks")?.rect,
      ).toMatchObject({ x: 9, y: 4 });

      // Save 4xx shows error alert and keeps panel open and draft intact.
      expect(errorEl?.hidden).toBe(true);

      saveSpec.mockRejectedValueOnce(new Error("Validation failed on server"));
      saveBtn.click();
      await vi.waitFor(() => {
        expect(errorEl?.hidden).toBe(false);
      });
      expect(errorEl?.textContent).toBe("Validation failed on server");
      expect(panel?.hidden).toBe(false);
      expect(mounted.controller.getState().draft?.cols).toBe(35);
      expect(mounted.controller.getState().draft?.rows).toBe(30);

      // Reset to default requires inline confirmation; Keep editing cancels confirmation.
      const resetBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-action") === "reset",
        "Reset to default",
      );
      const confirmBox = doc.body.findAll((el) => el.getAttribute("role") === "alertdialog")[0];
      const confirmResetBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-action") === "confirm-reset",
        "Confirm reset",
      );
      const keepEditingBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-action") === "cancel-reset",
        "Keep editing",
      );

      expect(confirmBox?.hidden).toBe(true);
      resetBtn.click();
      expect(confirmBox?.hidden).toBe(false);
      expect(doc.focusedElement).toBe(confirmResetBtn);
      const confirmTextEl = doc.body.findAll((el) => el.className === "bw-map-confirm-text")[0];
      expect(confirmTextEl?.textContent).toContain("24×24");
      expect(confirmTextEl?.textContent?.toLowerCase()).toContain("default size");
      expect(confirmTextEl?.textContent?.toLowerCase()).not.toContain("current size is kept");
      expect(confirmTextEl?.textContent?.toLowerCase()).not.toContain("is kept");
      keepEditingBtn.click();
      expect(confirmBox?.hidden).toBe(true);

      // Escape cancels edit mode, restores savedSpec, closes panel, and returns focus to toggle.
      const keyResult = doc.dispatchKeyDown("Escape");
      expect(keyResult.defaultPrevented).toBe(true);
      expect(panel?.hidden).toBe(true);
      expect(mounted.isActive()).toBe(false);
      expect(doc.focusedElement).toBe(toggleBtn);
      expect(previewed[previewed.length - 1]).toBeNull();

      // Re-open, expand N by 4, confirm reset -> calls resetSpec (not saveSpec), returns to default 24x24 Schema 4, exits edit mode.
      toggleBtn.click();
      dirButtons.get("N")?.click();
      amountInput.setValue("4");
      expandBtn.click();
      expect(mounted.controller.getState().draft?.rows).toBe(28);
      expect(
        mounted.controller.getState().draft?.regions?.find((r) => r.id === "office-desks")?.rect,
      ).toMatchObject({ x: 1, y: 5 });
      resetBtn.click();
      const saveCallsBeforeReset = saveSpec.mock.calls.length;
      const expectedDefault = resetFreeformTownSpec();
      resetSpec.mockResolvedValueOnce(expectedDefault);
      confirmResetBtn.click();
      await vi.waitFor(() => {
        expect(mounted.isActive()).toBe(false);
      });
      expect(saveSpec).toHaveBeenCalledTimes(saveCallsBeforeReset);
      expect(resetSpec).toHaveBeenCalledTimes(1);
      expect(savedState.current).toEqual(expectedDefault);
      expect(savedState.current?.rows).toBe(24);
      expect(panel?.hidden).toBe(true);
    } finally {
      mounted.destroy();
    }

    expect(doc.body.children).toHaveLength(0);
    expect(doc.keydownListeners.size).toBe(0);
    expect(capturedAmountInput).toBeDefined();
    expect(capturedAmountInput?.inputListeners.size).toBe(0);
    expect(capturedAmountInput?.changeListeners.size).toBe(0);
    expect(capturedDirButtons).toHaveLength(EXPAND_DIRECTIONS.length);
    for (const dirBtn of capturedDirButtons) {
      expect(dirBtn.clickListeners.size).toBe(0);
    }
    expect(capturedDecorButtons).toHaveLength(EDITOR_DECOR_PALETTE.length);
    for (const decorBtn of capturedDecorButtons) {
      expect(decorBtn.clickListeners.size).toBe(0);
    }
  });

  it("renders station assignment dropdowns for all role objects, supports role filtering and map-click Assign tool, enforces per-role uniqueness, updates live roster, and cleans up listeners", async () => {
    const doc = new FakeDomDocument();
    const roster: AssignableBot[] = [
      { id: "bot-synth-b", name: "Synth Beta" },
      { id: "bot-synth-a", name: "Synth Alpha" },
    ];
    const savedState: { current: FreeformTownSpec | null } = { current: null };
    const saveSpec = vi.fn<(spec: FreeformTownSpec) => Promise<FreeformTownSpec>>(async (spec) => spec);

    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => savedState.current,
      getRosterBots: () => roster,
      saveSpec,
      onSaved: (spec) => {
        savedState.current = spec;
      },
    });

    const capturedSelects: FakeDomSelect[] = [];

    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      const roleFilter = findSelect(
        doc.body,
        (s) => s.getAttribute("data-role-filter") === "true",
        "Station role filter",
      );
      capturedSelects.push(roleFilter);

      // Default map lists every role object (bed, desks, snack/food counters, café tables, fountain, benches) and excludes decor.
      const defaultRoleCount = resetFreeformTownSpec().items.filter(
        (item) => ITEM_CATALOG[item.kind].role !== null,
      ).length;
      expect(
        doc.body.findAll((el) => el.getAttribute("data-item-id") !== null),
      ).toHaveLength(defaultRoleCount);
      expect(
        doc.body.findAll((el) => el.getAttribute("data-item-id") === "cafe-counter-1"),
      ).toHaveLength(0);

      // Bed dropdown has sorted synthetic bot options and friendly label (no internal id).
      const bedSelect = findSelect(
        doc.body,
        (s) => s.getAttribute("data-item-id") === "home-1-bed",
        "Home 1 bed assignment select",
      );
      capturedSelects.push(bedSelect);
      expect(bedSelect.value).toBe("");
      expect(bedSelect.getAttribute("aria-label")).toBe("Assign bot to Home 1 · Bed");
      expect(bedSelect.children.map((opt) => opt.textContent)).toEqual([
        "Unassigned",
        "Synth Alpha",
        "Synth Beta",
      ]);

      // Stamp a second Home at (1, 17) and a Library at (6, 11).
      const homeBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-room-type") === "home",
        "Home palette button",
      );
      homeBtn.click();
      expect(mounted.controller.applyAt({ x: 1, y: 17 }, "click")).toBe(true);

      const libBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-room-type") === "library",
        "Library palette button",
      );
      libBtn.click();
      expect(mounted.controller.applyAt({ x: 6, y: 11 }, "click")).toBe(true);

      // Filter by "sleep" -> only the two beds appear.
      roleFilter.selectValue("sleep");
      expect(doc.body.findAll((el) => el.getAttribute("data-item-id") !== null)).toHaveLength(2);

      // Assign Synth Alpha to Home 1 · Bed.
      const bed1Select = findSelect(
        doc.body,
        (s) => s.getAttribute("data-item-id") === "home-1-bed",
        "Home 1 bed select",
      );
      bed1Select.selectValue("bot-synth-a");
      expect(
        mounted.controller.getState().draft?.items.find((i) => i.id === "home-1-bed"),
      ).toMatchObject({ assignedBotId: "bot-synth-a" });

      // Attempting to also assign Synth Alpha to the second bed fails with friendly alert and snaps select back.
      const errorEl = doc.body.findAll((el) => el.getAttribute("role") === "alert")[0];
      const bed2Select = findSelect(
        doc.body,
        (s) => s.getAttribute("data-item-id") === "home-1-17-bed",
        "Second bed select",
      );
      capturedSelects.push(bed2Select);
      expect(
        bed2Select.children.some((opt) => opt.textContent === "Synth Alpha (Home 1 · Bed)"),
      ).toBe(true);

      bed2Select.selectValue("bot-synth-a");
      expect(errorEl?.hidden).toBe(false);
      expect(errorEl?.textContent).toBe(
        "That bot is already assigned to another station of that role",
      );
      expect(bed2Select.value).toBe("");
      expect(
        mounted.controller.getState().draft?.items.find((i) => i.id === "home-1-17-bed"),
      ).not.toHaveProperty("assignedBotId");

      // Assign tool: clicking a Desk on the map while filtered to "sleep" switches filter to "work", marks row selected, and focuses its select.
      const assignBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-tool") === "assign",
        "Assign tool",
      );
      assignBtn.click();
      expect(mounted.controller.applyAt({ x: 3, y: 2 }, "click")).toBe(true);
      expect(roleFilter.value).toBe("work");
      const desk1Select = findSelect(
        doc.body,
        (s) => s.getAttribute("data-item-id") === "office-desks-desk-1",
        "Office Desk #1 select",
      );
      capturedSelects.push(desk1Select);
      expect(doc.focusedElement).toBe(desk1Select);
      const desk1Row = doc.body.findAll(
        (el) => el.getAttribute("data-item-row") === "office-desks-desk-1",
      )[0];
      expect(desk1Row?.getAttribute("data-selected")).toBe("true");

      // Assign Synth Alpha to Office · Desk #1 (different role from bed -> succeeds!).
      desk1Select.selectValue("bot-synth-a");
      expect(errorEl?.hidden).toBe(true);
      expect(
        mounted.controller.getState().draft?.items.find((i) => i.id === "office-desks-desk-1"),
      ).toMatchObject({ assignedBotId: "bot-synth-a" });

      // Filter to "library" and assign Synth Beta to Bookshelf #1.
      roleFilter.selectValue("library");
      const shelf1Select = findSelect(
        doc.body,
        (s) => s.getAttribute("data-item-id") === "library-6-11-bookshelf-1",
        "Library Bookshelf #1 select",
      );
      capturedSelects.push(shelf1Select);
      shelf1Select.selectValue("bot-synth-b");
      expect(
        mounted.controller
          .getState()
          .draft?.items.find((i) => i.id === "library-6-11-bookshelf-1"),
      ).toMatchObject({ assignedBotId: "bot-synth-b" });

      // syncRoster adds a newly joined synthetic bot to station dropdowns.
      mounted.syncRoster([...roster, { id: "bot-synth-c", name: "Synth Gamma" }]);
      roleFilter.selectValue("sleep");
      const bed1AfterSync = findSelect(
        doc.body,
        (s) => s.getAttribute("data-item-id") === "home-1-bed",
        "Home 1 bed select after syncRoster",
      );
      capturedSelects.push(bed1AfterSync);
      expect(bed1AfterSync.children.some((opt) => opt.textContent === "Synth Gamma")).toBe(true);

      // Clearing Home 1 · Bed returns it to the shared pool.
      bed1AfterSync.selectValue("");
      expect(
        mounted.controller.getState().draft?.items.find((i) => i.id === "home-1-bed"),
      ).not.toHaveProperty("assignedBotId");

      // Expand all x 50 twice -> 224x224; third expand shows 256x256 cap error and leaves draft unchanged.
      const allBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-expand-direction") === "all",
        "Expand all direction",
      );
      const amountInput = findInput(
        doc.body,
        (input) => input.id === "bw-map-expand-amount",
        "Expand amount",
      );
      const expandBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-action") === "expand",
        "Expand button",
      );
      const metaEl = doc.body.findAll((el) => el.className === "bw-map-editor-meta")[0];

      allBtn.click();
      amountInput.setValue("50");
      expandBtn.click();
      expect(metaEl?.textContent).toContain("124×124");
      expandBtn.click();
      expect(metaEl?.textContent).toContain("224×224");
      expandBtn.click();
      expect(metaEl?.textContent).toContain("224×224");
      expect(errorEl?.hidden).toBe(false);
      expect(errorEl?.textContent).toBe("The map can't be bigger than 256×256");

      // Save persists the desk and bookshelf assignments across expand!
      const saveBtn = findButton(doc.body, (b) => b.getAttribute("data-action") === "save", "Save");
      saveBtn.click();
      await vi.waitFor(() => {
        expect(mounted.isActive()).toBe(false);
      });
      expect(
        savedState.current?.items.find((i) => i.id === "office-desks-desk-1"),
      ).toMatchObject({ assignedBotId: "bot-synth-a" });
      expect(
        savedState.current?.items.find((i) => i.id === "library-6-11-bookshelf-1"),
      ).toMatchObject({ assignedBotId: "bot-synth-b" });
      expect(
        savedState.current?.items.find((i) => i.id === "home-1-bed")?.assignedBotId,
      ).toBeUndefined();
    } finally {
      mounted.destroy();
    }

    for (const select of capturedSelects) {
      expect(select.changeListeners.size).toBe(0);
    }
  });

  it("reports errors without unhandled rejections when onSaved throws on Save or Confirm Reset", async () => {
    const doc = new FakeDomDocument();
    const saveError = new Error("Apply saved town failed");
    const saveSpec = vi.fn<(spec: FreeformTownSpec) => Promise<FreeformTownSpec>>(async (spec) => spec);
    const resetSpec = vi.fn<() => Promise<FreeformTownSpec>>(async () => resetFreeformTownSpec());

    await withNoUnhandledRejections(async (consoleErrorSpy) => {
      const mounted = createMapEditorPanel(doc.body, {
        getSavedSpec: () => null,
        saveSpec,
        resetSpec,
        onSaved: () => {
          throw saveError;
        },
      });

      try {
        // Direct controller call surfaces the onSaved rejection rather than swallowing it.
        const directController = createMapEditorController({
          saveSpec,
          onSaved: () => {
            throw saveError;
          },
        });
        directController.enter(null);
        await expect(directController.save()).rejects.toThrow("Apply saved town failed");

        const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
        const saveBtn = findButton(doc.body, (b) => b.getAttribute("data-action") === "save", "Save");
        const resetBtn = findButton(
          doc.body,
          (b) => b.getAttribute("data-action") === "reset",
          "Reset to default",
        );
        const confirmResetBtn = findButton(
          doc.body,
          (b) => b.getAttribute("data-action") === "confirm-reset",
          "Confirm reset",
        );

        toggleBtn.click();
        saveBtn.click();
        await vi.waitFor(() => {
          expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
        });
        expect(consoleErrorSpy).toHaveBeenLastCalledWith("Failed to save town:", saveError);

        toggleBtn.click();
        resetBtn.click();
        confirmResetBtn.click();
        await vi.waitFor(() => {
          expect(consoleErrorSpy).toHaveBeenCalledTimes(2);
        });
        expect(consoleErrorSpy).toHaveBeenLastCalledWith("Failed to reset town:", saveError);
      } finally {
        mounted.destroy();
      }
    });
  });

  it("uses browser-only APIs with zero Node or Electron imports in editor and town client modules", () => {
    for (const relPath of ["src/world/mapEditor.ts", "src/world/townClient.ts"]) {
      const source = readFileSync(join(process.cwd(), relPath), "utf8");
      expect(source).not.toMatch(/from\s+["']node:/);
      expect(source).not.toMatch(/from\s+["']electron["']/);
    }
  });

  it("supports painting and erasing indoor floor, placing/removing doors and partitions, enforcing walkability on commit, and never recompiling the town on drag-paint hover", async () => {
    const dir = await makeTempDir();
    const tempTownFile = join(dir, "town.json");
    const store = createTownStore(tempTownFile);
    const saveSpec = vi.fn<(spec: FreeformTownSpec) => Promise<FreeformTownSpec>>((spec) =>
      store.save(spec),
    );

    const controller = createMapEditorController({ saveSpec });
    controller.enter(null);

    // 1. Hovering with Path, Floor, and tile Erase never recompiles the town.
    const compileSpy = vi.spyOn(townSpecModule, "compileFreeformTownSpec");
    try {
      controller.setTool({ kind: "path" });
      for (let x = 0; x < 6; x += 1) {
        controller.hover({ x, y: 17 });
      }
      expect(controller.shouldDragPaintTile({ x: 0, y: 17 })).toBe(true);
      expect(controller.applyAt({ x: 0, y: 17 }, "drag")).toBe(true);
      expect(controller.applyAt({ x: 0, y: 18 }, "drag")).toBe(true);
      expect(compileSpy).not.toHaveBeenCalled();

      controller.setTool({ kind: "floor", floorKind: "house-wood" });
      for (let x = 1; x <= 6; x += 1) {
        controller.hover({ x, y: 17 });
      }
      expect(controller.shouldDragPaintTile({ x: 1, y: 17 })).toBe(true);
      expect(compileSpy).not.toHaveBeenCalled();

      controller.setTool({ kind: "erase" });
      controller.hover({ x: 0, y: 17 });
      controller.hover({ x: 0, y: 18 });
      controller.hover({ x: 2, y: 17 });
      expect(controller.applyAt({ x: 0, y: 17 }, "drag")).toBe(true);
      expect(controller.applyAt({ x: 0, y: 18 }, "drag")).toBe(true);
      expect(compileSpy).not.toHaveBeenCalled();

      // 2. Painting indoor floor next to Café grows its auto-walled shell (commit compiles once).
      controller.setTool({ kind: "floor", floorKind: "cafe-tile" });
      controller.hover({ x: 6, y: 12 });
      expect(compileSpy).not.toHaveBeenCalled();
      expect(controller.applyAt({ x: 6, y: 12 }, "drag")).toBe(true);
      expect(compileSpy).toHaveBeenCalledTimes(1);
      expect(controller.getState().draftNeedsDoor).toBe(false);
      // Hovering next tile after commit still does not compile.
      controller.hover({ x: 6, y: 13 });
      expect(compileSpy).toHaveBeenCalledTimes(1);
    } finally {
      compileSpy.mockRestore();
    }

    // 3. Paint a standalone 3x2 cottage on grass at (2..4, 18..19); Save is rejected until a door opens it.
    controller.setTool({ kind: "floor", floorKind: "house-wood" });
    for (let y = 18; y <= 19; y += 1) {
      for (let x = 2; x <= 4; x += 1) {
        expect(controller.applyAt({ x, y }, "drag")).toBe(true);
      }
    }
    expect(controller.getState().draftNeedsDoor).toBe(true);
    expect(await controller.save()).toBe(false);
    expect(controller.getState().error).toBe("Would leave a bot unable to reach part of the town");
    expect(saveSpec).not.toHaveBeenCalled();

    // Place a door on the south boundary edge of the cottage -> makes it reachable and clears draftNeedsDoor.
    controller.setTool({ kind: "door" });
    expect(controller.shouldDragPaintTile({ x: 3, y: 19 })).toBe(false);
    expect(controller.applyAt({ x: 3, y: 19 }, "drag", "south")).toBe(false);
    controller.hover({ x: 3, y: 19 }, "south");
    expect(controller.getState().ghost).toEqual({
      rect: { x: 3, y: 19, width: 1, height: 1 },
      edge: "south",
      valid: true,
      reason: null,
      actionLabel: "Place door",
    });
    expect(controller.applyAt({ x: 3, y: 19 }, "click", "south")).toBe(true);
    expect(controller.getState().draftNeedsDoor).toBe(false);

    // 4. Removing that only door splits walkability and is rejected with friendly ghost reason.
    controller.hover({ x: 3, y: 19 }, "south");
    expect(controller.getState().ghost?.valid).toBe(false);
    expect(controller.getState().ghost?.reason).toBe(
      "Would leave a bot unable to reach part of the town",
    );
    expect(controller.applyAt({ x: 3, y: 19 }, "click", "south")).toBe(false);

    // Opening a door off-map is rejected immediately with friendly reason.
    controller.hover({ x: 2, y: 0 }, "north");
    expect(controller.getState().ghost?.valid).toBe(false);
    expect(controller.getState().ghost?.reason).toBe("A door can't open off the map");
    expect(controller.applyAt({ x: 2, y: 0 }, "click", "north")).toBe(false);

    // 5. Place an interior partition between (2,18) and (3,18), then place a door on it,
    // then complete the partition at (2,19)|(3,19) -> crossing works ONLY through the door!
    controller.setTool({ kind: "partition" });
    expect(controller.applyAt({ x: 2, y: 18 }, "click", "east")).toBe(true);
    // Closing (2,19) east WITHOUT a door on (2,18) east splits the cottage and is rejected!
    expect(controller.applyAt({ x: 2, y: 19 }, "click", "east")).toBe(false);
    expect(controller.getState().ghost?.reason).toBe(
      "Would leave a bot unable to reach part of the town",
    );
    // Open a door on the (2,18) east partition, then close (2,19) east -> succeeds!
    controller.setTool({ kind: "door" });
    expect(controller.applyAt({ x: 2, y: 18 }, "click", "east")).toBe(true);
    controller.setTool({ kind: "partition" });
    expect(controller.applyAt({ x: 2, y: 19 }, "click", "east")).toBe(true);

    // Verify compiled route crosses through the partition door at y=18 and detours around the solid partition at y=19.
    const draftBeforeSave = controller.getState().draft;
    expect(draftBeforeSave).not.toBeNull();
    if (draftBeforeSave !== null) {
      const compiled = compileFreeformTownSpec(draftBeforeSave);
      expect(findTileRoute(compiled, { x: 2, y: 18 }, { x: 3, y: 18 })).toEqual([
        { x: 2, y: 18 },
        { x: 3, y: 18 },
      ]);
      expect(findTileRoute(compiled, { x: 2, y: 19 }, { x: 3, y: 19 })).toEqual([
        { x: 2, y: 19 },
        { x: 2, y: 18 },
        { x: 3, y: 18 },
        { x: 3, y: 19 },
      ]);
    }

    // Drag-erasing freeform indoor floor tile (6, 12) next to Café works cleanly.
    controller.setTool({ kind: "erase" });
    expect(controller.shouldDragPaintTile({ x: 6, y: 12 })).toBe(true);
    expect(controller.applyAt({ x: 6, y: 12 }, "drag")).toBe(true);

    // Save persists the edited Schema 4 town cleanly to the temp file.
    const finalDraft = controller.getState().draft;
    expect(finalDraft).not.toBeNull();
    expect(await controller.save()).toBe(true);
    expect(saveSpec).toHaveBeenCalledTimes(1);
    const reloaded = await store.load();
    expect(reloaded.error).toBeNull();
    expect(reloaded.spec).toEqual(finalDraft);
  });

  it("renders Door, Partition, and Floor brush buttons in the map editor panel and cleans up listeners on destroy", () => {
    expect(EDITOR_FLOOR_PALETTE).toHaveLength(PAINTABLE_FLOOR_KINDS.length);
    const doc = new FakeDomDocument();
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => null,
    });
    const capturedFloorButtons: FakeDomButton[] = [];
    let doorBtn: FakeDomButton | undefined;
    let partitionBtn: FakeDomButton | undefined;

    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      doorBtn = findButton(doc.body, (b) => b.getAttribute("data-tool") === "door", "Door");
      partitionBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-tool") === "partition",
        "Partition",
      );

      for (const entry of EDITOR_FLOOR_PALETTE) {
        const floorBtn = findButton(
          doc.body,
          (b) => b.getAttribute("data-floor-kind") === entry.kind,
          `floor ${entry.kind}`,
        );
        capturedFloorButtons.push(floorBtn);
      }

      const houseFloorBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-kind") === "house-wood",
        "House wood",
      );
      houseFloorBtn.click();
      expect(houseFloorBtn.getAttribute("aria-pressed")).toBe("true");
      expect(doorBtn.getAttribute("aria-pressed")).toBe("false");

      doorBtn.click();
      expect(doorBtn.getAttribute("aria-pressed")).toBe("true");
      expect(houseFloorBtn.getAttribute("aria-pressed")).toBe("false");

      const feedbackEl = doc.body.findAll((el) => el.className === "bw-map-feedback")[0];
      // (1, 11) holds Café's coffee machine -> rejected with clear blocked-door reason.
      mounted.controller.hover({ x: 1, y: 11 }, "north");
      expect(feedbackEl?.getAttribute("data-state")).toBe("invalid");
      expect(feedbackEl?.textContent).toBe("✕ A door needs clear walkable space on both sides");

      // (1, 12) west is an unobstructed Café shell edge -> valid Place door ghost with edge suffix.
      mounted.controller.hover({ x: 1, y: 12 }, "west");
      expect(feedbackEl?.getAttribute("data-state")).toBe("valid");
      expect(feedbackEl?.textContent).toBe("✓ Place door at (1, 12) west");

      partitionBtn.click();
      expect(partitionBtn.getAttribute("aria-pressed")).toBe("true");
      expect(doorBtn.getAttribute("aria-pressed")).toBe("false");
    } finally {
      mounted.destroy();
    }

    expect(doorBtn?.clickListeners.size).toBe(0);
    expect(partitionBtn?.clickListeners.size).toBe(0);
    expect(capturedFloorButtons).toHaveLength(EDITOR_FLOOR_PALETTE.length);
    for (const btn of capturedFloorButtons) {
      expect(btn.clickListeners.size).toBe(0);
    }
  });

  it("places a bed in a painted custom house, assigns it to a bot for sleep, rejects decor on illegal floor, and erases individual items", async () => {
    const dir = await makeTempDir();
    const townFile = join(dir, "town.json");
    const store = createTownStore(townFile);

    const controller = createMapEditorController({
      saveSpec: (spec) => store.save(spec),
      resetSpec: () => store.reset(),
    });
    controller.enter(null);

    // 1. Paint a custom 4x4 house on southwest grass (2..5, 17..20) and punch a south door at (3, 20).
    controller.setTool({ kind: "floor", floorKind: "house-wood" });
    for (let y = 17; y <= 20; y += 1) {
      for (let x = 2; x <= 5; x += 1) {
        expect(controller.applyAt({ x, y }, "drag")).toBe(true);
      }
    }
    expect(controller.getState().draftNeedsDoor).toBe(true);

    controller.setTool({ kind: "door" });
    expect(controller.applyAt({ x: 3, y: 20 }, "click", "south")).toBe(true);
    expect(controller.getState().draftNeedsDoor).toBe(false);

    // 2. Decor cannot be placed on illegal floor (indoor decor on grass/path; outdoor decor in painted room).
    controller.setTool({ kind: "place-item", itemKind: "reading-chair" });
    controller.hover({ x: 8, y: 17 });
    expect(controller.getState().ghost?.valid).toBe(false);
    expect(controller.getState().ghost?.reason).toBe("That item can't sit on this floor");
    expect(controller.applyAt({ x: 8, y: 17 }, "click")).toBe(false);

    controller.setTool({ kind: "place-item", itemKind: "plant" });
    controller.hover({ x: 10, y: 17 }); // path tile
    expect(controller.getState().ghost?.valid).toBe(false);
    expect(controller.getState().ghost?.reason).toBe("That item can't sit on this floor");
    expect(controller.applyAt({ x: 10, y: 17 }, "click")).toBe(false);

    controller.setTool({ kind: "place-decor", decorKind: "tree" });
    controller.hover({ x: 3, y: 18 }); // painted indoor room
    expect(controller.getState().ghost?.valid).toBe(false);
    expect(controller.getState().ghost?.reason).toBe("Can't place a tree indoors");
    expect(controller.applyAt({ x: 3, y: 18 }, "click")).toBe(false);

    // 3. Place a 1x2 bed and an indoor plant inside the painted room.
    controller.setTool({ kind: "place-item", itemKind: "bed" });
    expect(controller.shouldDragPaintTile({ x: 4, y: 17 })).toBe(false);
    expect(controller.applyAt({ x: 4, y: 17 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 4, y: 17 }, "click")).toBe(true);
    expect(controller.getState().draft?.items.some((item) => item.id === "bed-4-17")).toBe(true);

    controller.setTool({ kind: "place-item", itemKind: "plant" });
    expect(controller.applyAt({ x: 2, y: 17 }, "click")).toBe(true);
    expect(controller.getState().draft?.items.some((item) => item.id === "plant-2-17")).toBe(true);

    // 4. Erase tool removes the placed plant on click (never on drag) while keeping the painted floor.
    controller.setTool({ kind: "erase" });
    expect(controller.shouldDragPaintTile({ x: 2, y: 17 })).toBe(false);
    expect(controller.applyAt({ x: 2, y: 17 }, "drag")).toBe(false);
    controller.hover({ x: 2, y: 17 });
    expect(controller.getState().ghost).toMatchObject({
      rect: { x: 2, y: 17, width: 1, height: 1 },
      valid: true,
      actionLabel: "Remove Plant",
    });
    expect(controller.applyAt({ x: 2, y: 17 }, "click")).toBe(true);
    expect(controller.getState().draft?.items.some((item) => item.id === "plant-2-17")).toBe(false);
    expect(
      controller.getState().draft?.floors.some((f) => f.x === 2 && f.y === 17 && f.kind === "house-wood"),
    ).toBe(true);

    // 5. Assign the custom painted-room bed to bot-synth-sleep and save to the temp town file.
    controller.setTool({ kind: "assign" });
    expect(controller.applyAt({ x: 4, y: 17 }, "click")).toBe(true);
    expect(controller.getState().selectedItemId).toBe("bed-4-17");
    expect(controller.assignItem("bed-4-17", "bot-synth-sleep")).toBe(true);
    expect(await controller.save()).toBe(true);

    // 6. Reload from temp file, verify Schema 4 persistence, and confirm bot-synth-sleep sleeps at the custom bed.
    const diskRaw: unknown = JSON.parse(await readFile(townFile, "utf8"));
    expect(diskRaw).toMatchObject({ schemaVersion: 4 });
    const loaded = await store.load();
    expect(loaded.source).toBe("saved");
    expect(loaded.spec).not.toBeNull();
    if (loaded.spec !== null) {
      const compiled = compileFreeformTownSpec(loaded.spec);
      const layout = createWorldLayoutFromTownMap(compiled);
      const placed = placeBots(
        [
          { id: "bot-synth-sleep", state: "off", peers: [] },
          { id: "bot-synth-other", state: "off", peers: [] },
        ],
        layout,
        { seed: 7 },
      );
      const sleeper = placed.find((entry) => entry.bot.id === "bot-synth-sleep");
      expect(sleeper?.tile).toEqual({ x: 3, y: 18 });
      expect(sleeper?.homeTile).toEqual({ x: 3, y: 18 });
    }
  });

  it("blocks door removal and partition placement that isolate an assigned station in the editor with friendly reasons", () => {
    const controller = createMapEditorController();
    controller.enter(null);

    // Build a 5x4 custom room (2..6, 17..20) with one south door at (2, 20), an assigned bed at (5, 17),
    // and three partial partitions at x=3 east edge (y=17..19).
    controller.setTool({ kind: "floor", floorKind: "house-wood" });
    for (let y = 17; y <= 20; y += 1) {
      for (let x = 2; x <= 6; x += 1) {
        expect(controller.applyAt({ x, y }, "drag")).toBe(true);
      }
    }
    controller.setTool({ kind: "door" });
    expect(controller.applyAt({ x: 2, y: 20 }, "click", "south")).toBe(true);

    controller.setTool({ kind: "place-item", itemKind: "bed" });
    expect(controller.applyAt({ x: 5, y: 17 }, "click")).toBe(true);
    expect(controller.assignItem("bed-5-17", "bot-synth-alpha")).toBe(true);

    controller.setTool({ kind: "partition" });
    expect(controller.applyAt({ x: 3, y: 17 }, "click", "east")).toBe(true);
    expect(controller.applyAt({ x: 3, y: 18 }, "click", "east")).toBe(true);
    expect(controller.applyAt({ x: 3, y: 19 }, "click", "east")).toBe(true);

    const beforeBlocked = controller.getState().draft;

    // 1. Removing the only door isolates the assigned bed -> blocked with a friendly reason.
    controller.setTool({ kind: "door" });
    controller.hover({ x: 2, y: 20 }, "south");
    const doorGhost = controller.getState().ghost;
    expect(doorGhost?.valid).toBe(false);
    expect(doorGhost?.actionLabel).toBe("Remove door");
    expect(doorGhost?.reason).toMatch(/unable to reach/i);
    expect(doorGhost?.reason).not.toMatch(/bed-5-17|bot-synth-alpha/);
    expect(controller.applyAt({ x: 2, y: 20 }, "click", "south")).toBe(false);
    expect(controller.getState().draft).toBe(beforeBlocked);

    // 2. Placing the closing partition at (3, 20) east isolates the assigned bed -> blocked with a friendly reason.
    controller.setTool({ kind: "partition" });
    controller.hover({ x: 3, y: 20 }, "east");
    const partitionGhost = controller.getState().ghost;
    expect(partitionGhost?.valid).toBe(false);
    expect(partitionGhost?.actionLabel).toBe("Place partition");
    expect(partitionGhost?.reason).toMatch(/unable to reach/i);
    expect(partitionGhost?.reason).not.toMatch(/bed-5-17|bot-synth-alpha/);
    expect(controller.applyAt({ x: 3, y: 20 }, "click", "east")).toBe(false);
    expect(controller.getState().draft).toBe(beforeBlocked);
  });

  it("renders the catalog Items palette derived from ITEM_CATALOG and cleans up item button listeners on destroy", () => {
    const doc = new FakeDomDocument();
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => null,
    });
    const capturedItemButtons: FakeDomButton[] = [];

    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      for (const entry of EDITOR_ITEM_PALETTE) {
        const itemBtn = findButton(
          doc.body,
          (b) => b.getAttribute("data-item-kind") === entry.kind,
          `item ${entry.kind}`,
        );
        capturedItemButtons.push(itemBtn);
      }

      const bedBtn = findButton(doc.body, (b) => b.getAttribute("data-item-kind") === "bed", "Bed");
      const readingChairBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-item-kind") === "reading-chair",
        "Reading chair",
      );
      bedBtn.click();
      expect(bedBtn.getAttribute("aria-pressed")).toBe("true");
      expect(readingChairBtn.getAttribute("aria-pressed")).toBe("false");
      expect(mounted.controller.getState().tool).toEqual({ kind: "place-item", itemKind: "bed" });

      readingChairBtn.click();
      expect(readingChairBtn.getAttribute("aria-pressed")).toBe("true");
      expect(bedBtn.getAttribute("aria-pressed")).toBe("false");
    } finally {
      mounted.destroy();
    }

    expect(capturedItemButtons).toHaveLength(EDITOR_ITEM_PALETTE.length);
    expect(EDITOR_ITEM_PALETTE.length).toBe(
      Object.keys(ITEM_CATALOG).length - EDITOR_DECOR_PALETTE.length,
    );
    for (const btn of capturedItemButtons) {
      expect(btn.clickListeners.size).toBe(0);
    }
  });

  it("validates door and partition edits in a single pass while keeping friendly error reasons", () => {
    const emptyBase: FreeformTownSpec = {
      cols: 12,
      rows: 12,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
      regions: [],
    };
    // Build a 5x4 indoor room at (2..6, 2..5) with a south door at (2, 5), a 1x1 border room at (2, 0),
    // a solid desk at (2, 2), and a 2x1 sofa at (3..4, 4).
    const roomFloors: { x: number; y: number; kind: "house-wood" }[] = [
      { x: 2, y: 0, kind: "house-wood" },
    ];
    for (let y = 2; y <= 5; y += 1) {
      for (let x = 2; x <= 6; x += 1) {
        roomFloors.push({ x, y, kind: "house-wood" });
      }
    }
    const draft: FreeformTownSpec = {
      cols: 12,
      rows: 12,
      floors: roomFloors,
      wallEdges: [
        { x: 3, y: 2, edge: "east", kind: "partition" },
        { x: 3, y: 3, edge: "east", kind: "partition" },
      ],
      doors: [
        { x: 2, y: 0, edge: "south" },
        { x: 2, y: 5, edge: "south" },
      ],
      items: [
        {
          id: "desk-1",
          kind: "desk",
          origin: { x: 2, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
        {
          id: "sofa-1",
          kind: "sofa",
          origin: { x: 3, y: 4 },
          footprint: { width: 2, height: 1 },
          facing: "south",
        },
      ],
      regions: [],
    };

    const validateSpy = vi.spyOn(townSpecModule, "validateFreeformTownSpec");
    try {
      // 1. Valid door placement validates once.
      validateSpy.mockClear();
      const validDoor = evaluateMapEditAtTile(draft, emptyBase, { kind: "door" }, { x: 5, y: 5 }, "south");
      expect(validDoor.ghost.valid).toBe(true);
      expect(validDoor.nextSpec).not.toBeNull();
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 2. Off-map door validates once with friendly reason.
      validateSpy.mockClear();
      const offMapDoor = evaluateMapEditAtTile(draft, emptyBase, { kind: "door" }, { x: 2, y: 0 }, "north");
      expect(offMapDoor.ghost.valid).toBe(false);
      expect(offMapDoor.ghost.reason).toBe("A door can't open off the map");
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 3. Non-wall door validates once with friendly reason.
      validateSpy.mockClear();
      const noWallDoor = evaluateMapEditAtTile(draft, emptyBase, { kind: "door" }, { x: 5, y: 2 }, "east");
      expect(noWallDoor.ghost.valid).toBe(false);
      expect(noWallDoor.ghost.reason).toBe(
        "A door must sit on a wall with walkable space on both sides",
      );
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 4. Solid-item-blocked door validates once with friendly reason.
      validateSpy.mockClear();
      const blockedDoor = evaluateMapEditAtTile(draft, emptyBase, { kind: "door" }, { x: 2, y: 2 }, "north");
      expect(blockedDoor.ghost.valid).toBe(false);
      expect(blockedDoor.ghost.reason).toBe("A door needs clear walkable space on both sides");
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 5. Valid partition placement validates once.
      validateSpy.mockClear();
      const validPartition = evaluateMapEditAtTile(
        draft,
        emptyBase,
        { kind: "partition" },
        { x: 5, y: 2 },
        "east",
      );
      expect(validPartition.ghost.valid).toBe(true);
      expect(validPartition.nextSpec).not.toBeNull();
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 6. Exterior-shell partition validates once with friendly reason.
      validateSpy.mockClear();
      const shellPartition = evaluateMapEditAtTile(
        draft,
        emptyBase,
        { kind: "partition" },
        { x: 3, y: 2 },
        "north",
      );
      expect(shellPartition.ghost.valid).toBe(false);
      expect(shellPartition.ghost.reason).toBe(
        "That edge is already an exterior wall — use Door to open it",
      );
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 7. Outdoor partition validates once with friendly reason.
      validateSpy.mockClear();
      const outdoorPartition = evaluateMapEditAtTile(
        draft,
        emptyBase,
        { kind: "partition" },
        { x: 0, y: 0 },
        "east",
      );
      expect(outdoorPartition.ghost.valid).toBe(false);
      expect(outdoorPartition.ghost.reason).toBe("Interior partitions must sit between indoor tiles");
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 8. Item-straddling partition validates once with friendly reason.
      validateSpy.mockClear();
      const straddlingPartition = evaluateMapEditAtTile(
        draft,
        emptyBase,
        { kind: "partition" },
        { x: 3, y: 4 },
        "east",
      );
      expect(straddlingPartition.ghost.valid).toBe(false);
      expect(straddlingPartition.ghost.reason).toBe("That item can't straddle a wall");
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 9. Walkability-splitting partition validates once with friendly reason.
      const splitDraft: FreeformTownSpec = {
        ...draft,
        wallEdges: [
          ...draft.wallEdges,
          { x: 3, y: 4, edge: "east", kind: "partition" },
        ],
        items: [],
      };
      validateSpy.mockClear();
      const splitPartition = evaluateMapEditAtTile(
        splitDraft,
        emptyBase,
        { kind: "partition" },
        { x: 3, y: 5 },
        "east",
      );
      expect(splitPartition.ghost.valid).toBe(false);
      expect(splitPartition.ghost.reason).toBe("Would leave a bot unable to reach part of the town");
      expect(validateSpy).toHaveBeenCalledTimes(1);

      // 10. Door removal (valid and walkability-splitting) and partition removal validate once.
      if (validDoor.nextSpec === null) {
        throw new Error("Expected nextSpec from valid door placement");
      }
      validateSpy.mockClear();
      const removeExtraDoor = evaluateMapEditAtTile(
        validDoor.nextSpec,
        emptyBase,
        { kind: "door" },
        { x: 5, y: 5 },
        "south",
      );
      expect(removeExtraDoor.ghost.valid).toBe(true);
      expect(validateSpy).toHaveBeenCalledTimes(1);

      validateSpy.mockClear();
      const removeOnlyDoor = evaluateMapEditAtTile(
        draft,
        emptyBase,
        { kind: "door" },
        { x: 2, y: 5 },
        "south",
      );
      expect(removeOnlyDoor.ghost.valid).toBe(false);
      expect(removeOnlyDoor.ghost.reason).toBe("Would leave a bot unable to reach part of the town");
      expect(validateSpy).toHaveBeenCalledTimes(1);

      validateSpy.mockClear();
      const removePartition = evaluateMapEditAtTile(
        draft,
        emptyBase,
        { kind: "partition" },
        { x: 3, y: 2 },
        "east",
      );
      expect(removePartition.ghost.valid).toBe(true);
      expect(validateSpy).toHaveBeenCalledTimes(1);
    } finally {
      validateSpy.mockRestore();
    }
  });

  it("renders Rooms, Placements, and Assign tabs with ARIA, keyboard switching, sorted categorized sections, and shared actions on every tab", () => {
    const doc = new FakeDomDocument();
    const roster: AssignableBot[] = [
      { id: "bot-synth-a", name: "Synth Alpha" },
      { id: "bot-synth-b", name: "Synth Beta" },
    ];
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => null,
      getRosterBots: () => roster,
    });

    const isDescendantOf = (el: FakeDomElement, ancestor: FakeDomElement): boolean => {
      let cur: FakeDomElement | null = el.parentNode;
      while (cur !== null) {
        if (cur === ancestor) {
          return true;
        }
        cur = cur.parentNode;
      }
      return false;
    };

    const isVisibleInPanel = (el: FakeDomElement, panelEl: FakeDomElement): boolean => {
      let cur: FakeDomElement | null = el;
      while (cur !== null) {
        if (cur.hidden !== false && cur.hidden !== "") {
          return false;
        }
        if (cur === panelEl) {
          return true;
        }
        cur = cur.parentNode;
      }
      return false;
    };

    const capturedTabs: FakeDomButton[] = [];

    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      const panel = doc.getElementById("bw-map-editor-panel");
      expect(panel).not.toBeNull();
      if (panel === null) {
        throw new Error("Expected map editor panel");
      }

      toggleBtn.click();

      // Tablist with three tabs (Rooms, Placements, Assign), proper ARIA, opens on Rooms.
      const tablist = panel.findAll((el) => el.getAttribute("role") === "tablist")[0];
      expect(tablist).toBeDefined();
      if (tablist === undefined) {
        throw new Error("Expected tablist");
      }
      const tabs = tablist
        .findAll((el) => el.getAttribute("role") === "tab")
        .filter((el): el is FakeDomButton => el instanceof FakeDomButton);
      expect(tabs.map((tab) => tab.textContent)).toEqual(["Rooms", "Placements", "Assign"]);
      capturedTabs.push(...tabs);

      const [roomsTab, placementsTab, assignTab] = tabs;
      if (roomsTab === undefined || placementsTab === undefined || assignTab === undefined) {
        throw new Error("Expected three tabs");
      }

      const tabPanels = tabs.map((tab) => {
        const controlsId = tab.getAttribute("aria-controls");
        expect(controlsId).toBeTruthy();
        const controlled = controlsId !== null ? doc.getElementById(controlsId) : null;
        expect(controlled).not.toBeNull();
        expect(controlled?.getAttribute("role")).toBe("tabpanel");
        expect(controlled?.getAttribute("aria-labelledby")).toBe(tab.id);
        return controlled;
      });
      const [roomsPanel, placementsPanel, assignPanel] = tabPanels;
      if (
        roomsPanel === null ||
        roomsPanel === undefined ||
        placementsPanel === null ||
        placementsPanel === undefined ||
        assignPanel === null ||
        assignPanel === undefined
      ) {
        throw new Error("Expected three tab panels");
      }

      const expectActiveTab = (active: "rooms" | "placements" | "assign"): void => {
        expect(roomsTab.getAttribute("aria-selected")).toBe(active === "rooms" ? "true" : "false");
        expect(roomsTab.getAttribute("tabindex")).toBe(active === "rooms" ? "0" : "-1");
        expect(roomsPanel.hidden).toBe(active !== "rooms");

        expect(placementsTab.getAttribute("aria-selected")).toBe(
          active === "placements" ? "true" : "false",
        );
        expect(placementsTab.getAttribute("tabindex")).toBe(active === "placements" ? "0" : "-1");
        expect(placementsPanel.hidden).toBe(active !== "placements");

        expect(assignTab.getAttribute("aria-selected")).toBe(active === "assign" ? "true" : "false");
        expect(assignTab.getAttribute("tabindex")).toBe(active === "assign" ? "0" : "-1");
        expect(assignPanel.hidden).toBe(active !== "assign");
      };

      expectActiveTab("rooms");
      expect(doc.focusedElement).toBe(roomsTab);

      // Clicking switches tabs.
      placementsTab.click();
      expectActiveTab("placements");
      assignTab.click();
      expectActiveTab("assign");
      roomsTab.click();
      expectActiveTab("rooms");

      // Left/Right arrows (with wrap) and Home/End switch tabs and move focus; other keys pass through.
      expect(roomsTab.dispatchKeyDown("ArrowRight").defaultPrevented).toBe(true);
      expectActiveTab("placements");
      expect(doc.focusedElement).toBe(placementsTab);

      expect(placementsTab.dispatchKeyDown("ArrowRight").defaultPrevented).toBe(true);
      expectActiveTab("assign");
      expect(doc.focusedElement).toBe(assignTab);

      expect(assignTab.dispatchKeyDown("ArrowRight").defaultPrevented).toBe(true);
      expectActiveTab("rooms");
      expect(doc.focusedElement).toBe(roomsTab);

      expect(roomsTab.dispatchKeyDown("ArrowLeft").defaultPrevented).toBe(true);
      expectActiveTab("assign");
      expect(doc.focusedElement).toBe(assignTab);

      expect(assignTab.dispatchKeyDown("ArrowLeft").defaultPrevented).toBe(true);
      expectActiveTab("placements");
      expect(doc.focusedElement).toBe(placementsTab);

      expect(placementsTab.dispatchKeyDown("Home").defaultPrevented).toBe(true);
      expectActiveTab("rooms");
      expect(doc.focusedElement).toBe(roomsTab);

      expect(roomsTab.dispatchKeyDown("End").defaultPrevented).toBe(true);
      expectActiveTab("assign");
      expect(doc.focusedElement).toBe(assignTab);

      expect(assignTab.dispatchKeyDown("a").defaultPrevented).toBe(false);
      expectActiveTab("assign");

      // Closing from Assign and re-opening always lands back on Rooms.
      doc.dispatchKeyDown("Escape");
      expect(mounted.isActive()).toBe(false);
      toggleBtn.click();
      expectActiveTab("rooms");
      expect(doc.focusedElement).toBe(roomsTab);

      // Rooms tab: room stamps A-Z (Home included), then Expand map, plus one-line Erase hint (no Walls).
      const roomsLegends = roomsPanel
        .findAll((el) => el.tagName === "legend")
        .map((el) => el.textContent);
      expect(roomsLegends).toEqual(["Rooms", "Expand map"]);
      expect(roomsPanel.findAll((el) => el.getAttribute("data-tool") === "wall")).toHaveLength(0);
      expect(
        roomsPanel.findAll((el) => el.getAttribute("data-tool") === "wall-restyle"),
      ).toHaveLength(0);
      expect(
        roomsPanel.findAll((el) => el.getAttribute("data-wall-palette") === "true"),
      ).toHaveLength(0);

      const roomButtonLabels = roomsPanel
        .findAll((el) => el.getAttribute("data-room-type") !== null)
        .map((btn) => btn.children[0]?.textContent);
      expect(roomButtonLabels).toEqual([
        "Café",
        "CEO Office",
        "Clock Tower",
        "Corridor",
        "Gym",
        "Home",
        "Library",
        "Meeting",
        "Office",
        "Park",
        "Post Office",
        "Review Desk",
        "Usage Vault",
      ]);
      expect(roomsPanel.findAll((el) => el.getAttribute("data-action") === "expand")).toHaveLength(1);
      expect(roomsPanel.findAll((el) => el.getAttribute("data-tool") === "erase")).toHaveLength(0);
      const eraseHint = roomsPanel.findAll((el) => el.className === "bw-map-tab-hint")[0];
      expect(eraseHint?.textContent).toMatch(/Erase/i);
      expect(eraseHint?.textContent).toMatch(/Placements/i);

      // Placements tab: Tools (Door, Erase, Partition, Path, Rotate) + Rotate (R), Walls beside Partition/Door,
      // Floors A-Z, Floor look beside Floors, Outdoor (Flowerbed, Lamp post, Tree),
      // then Objects grouped by ITEM_ROLE_LABELS A-Z with Decor last and items A-Z inside each.
      const placementsLegends = placementsPanel
        .findAll((el) => el.tagName === "legend")
        .map((el) => el.textContent);
      expect(placementsLegends).toEqual([
        "Tools",
        "Walls",
        "Floors",
        "Floor look",
        "Outdoor",
        "Objects",
      ]);

      const toolButtonLabels = placementsPanel
        .findAll((el) => el.getAttribute("data-tool") !== null)
        .map((btn) => btn.textContent);
      expect(toolButtonLabels).toEqual([
        "Door",
        "Erase",
        "Partition",
        "Path",
        "Rotate",
        "Wall",
        "Restyle",
        "Default look",
      ]);
      expect(
        placementsPanel.findAll((el) => el.getAttribute("data-action") === "rotate-placement"),
      ).toHaveLength(1);

      const wallStyleLabels = placementsPanel
        .findAll((el) => el.getAttribute("data-wall-style") !== null)
        .map((btn) => btn.textContent);
      expect(wallStyleLabels).toEqual(["Blank", "Window"]);

      const wallPaletteSelect = findSelect(
        placementsPanel,
        (s) => s.getAttribute("data-wall-palette") === "true",
        "Wall palette select",
      );
      expect(
        wallPaletteSelect.children
          .filter((opt): opt is FakeDomOption => opt instanceof FakeDomOption)
          .map((opt) => opt.value),
      ).toEqual(["", ...WALL_PALETTE_KEYS]);

      const floorButtonLabels = placementsPanel
        .findAll((el) => el.getAttribute("data-floor-kind") !== null)
        .map((btn) => btn.children[0]?.textContent);
      expect(floorButtonLabels).toEqual([
        "Café tile",
        "CEO carpet",
        "Grass",
        "Gym mat",
        "House wood",
        "Kitchen tile",
        "Library wood",
        "Meeting wood",
        "Office carpet",
        "Post tile",
        "Review carpet",
      ]);

      const floorMaterialButtons = placementsPanel.findAll(
        (el) => el.getAttribute("data-floor-material") !== null,
      );
      expect(floorMaterialButtons.map((btn) => btn.getAttribute("data-floor-material"))).toEqual([
        ...FLOOR_MATERIALS,
      ]);
      expect(floorMaterialButtons.map((btn) => btn.textContent)).toEqual([
        "Wood",
        "Tile",
        "Carpet",
        "Stone",
      ]);

      const floorSwatches = placementsPanel.findAll(
        (el) => el.getAttribute("data-floor-color") !== null,
      );
      expect(floorSwatches).toHaveLength(10);
      for (const swatch of floorSwatches) {
        expect(swatch.getAttribute("data-floor-color")).toMatch(/^#[0-9a-f]{6}$/);
        expect(swatch.getAttribute("aria-label")).toBeTruthy();
      }
      const floorHexInput = findInput(
        placementsPanel,
        (input) => input.getAttribute("data-floor-hex") === "true",
        "Floor hex input",
      );
      expect(floorHexInput.getAttribute("aria-describedby")).toBe("bw-map-floor-hex-error");
      expect(doc.getElementById("bw-map-floor-hex-error")).not.toBeNull();
      expect(
        placementsPanel.findAll((el) => el.getAttribute("data-floor-look") === "default"),
      ).toHaveLength(1);

      const outdoorButtonLabels = placementsPanel
        .findAll((el) => el.getAttribute("data-decor-kind") !== null)
        .map((btn) => btn.children[0]?.textContent);
      expect(outdoorButtonLabels).toEqual(["Flowerbed", "Lamp post", "Tree"]);

      const objectGroups = placementsPanel.findAll(
        (el) => el.getAttribute("data-item-category") !== null,
      );
      const expectedRoleCategories = Object.values(ITEM_ROLE_LABELS).sort(compareTestLabels);
      const actualCategories = objectGroups.map(
        (group) => group.findAll((el) => el.tagName === "h3")[0]?.textContent,
      );
      expect(actualCategories).toEqual([...expectedRoleCategories, "Decor"]);

      for (const group of objectGroups) {
        const category = group.getAttribute("data-item-category");
        const labels = group
          .findAll((el) => el.getAttribute("data-item-kind") !== null)
          .map((btn) => btn.children[0]?.textContent ?? "");
        const sortedLabels = [...labels].sort(compareTestLabels);
        expect(labels, `items in ${category ?? ""}`).toEqual(sortedLabels);
      }

      const waitingGroup = objectGroups.find(
        (group) => group.getAttribute("data-item-category") === ITEM_ROLE_LABELS.waiting,
      );
      expect(
        waitingGroup
          ?.findAll((el) => el.getAttribute("data-item-kind") !== null)
          .map((btn) => btn.children[0]?.textContent),
      ).toEqual(["Waiting for Response chair", "Waiting for Response sofa"]);

      // Assign tab: Assign tool button, role filter, and station list in unchanged order.
      expect(
        assignPanel.findAll((el) => el.getAttribute("data-tool") === "assign").map((b) => b.textContent),
      ).toEqual(["Assign"]);
      const assignFilter = findSelect(
        assignPanel,
        (s) => s.getAttribute("data-role-filter") === "true",
        "Assign tab role filter",
      );
      expect(
        assignFilter.children
          .filter((opt): opt is FakeDomOption => opt instanceof FakeDomOption)
          .map((opt) => opt.value),
      ).toEqual([
        "all",
        "assigned",
        "sleep",
        "work",
        "cafe",
        "rest",
      ]);
      const stationRoles = assignPanel
        .findAll((el) => el.getAttribute("data-item-row") !== null)
        .map((row) => row.getAttribute("data-item-role"));
      expect(stationRoles[0]).toBe("sleep");
      expect(stationRoles.indexOf("work")).toBeGreaterThan(stationRoles.lastIndexOf("sleep"));
      expect(stationRoles.indexOf("cafe")).toBeGreaterThan(stationRoles.lastIndexOf("work"));
      expect(stationRoles.indexOf("rest")).toBeGreaterThan(stationRoles.lastIndexOf("cafe"));

      // Shared controls outside tab panels and visible on every tab; switching tabs preserves draft, tool, and selection.
      const feedbackEl = panel.findAll((el) => el.className === "bw-map-feedback")[0];
      const errorEl = panel.findAll((el) => el.getAttribute("role") === "alert")[0];
      const confirmBox = panel.findAll((el) => el.getAttribute("role") === "alertdialog")[0];
      const saveBtn = findButton(panel, (b) => b.getAttribute("data-action") === "save", "Save");
      const cancelBtn = findButton(
        panel,
        (b) => b.getAttribute("data-action") === "cancel",
        "Cancel",
      );
      const resetBtn = findButton(
        panel,
        (b) => b.getAttribute("data-action") === "reset",
        "Reset to default",
      );
      if (feedbackEl === undefined || errorEl === undefined || confirmBox === undefined) {
        throw new Error("Expected shared feedback, error, and reset confirm elements");
      }

      const sharedControls = [feedbackEl, errorEl, confirmBox, saveBtn, cancelBtn, resetBtn];
      for (const control of sharedControls) {
        expect(isDescendantOf(control, roomsPanel)).toBe(false);
        expect(isDescendantOf(control, placementsPanel)).toBe(false);
        expect(isDescendantOf(control, assignPanel)).toBe(false);
      }

      // Mutate draft, pick Assign tool, select a station, trigger an error and reset confirm, then cycle every tab.
      mounted.controller.setTool({ kind: "place-room", roomType: "library" });
      expect(mounted.controller.applyAt({ x: 6, y: 11 }, "click")).toBe(true);
      const assignToolBtn = findButton(
        assignPanel,
        (b) => b.getAttribute("data-tool") === "assign",
        "Assign tool",
      );
      assignToolBtn.click();
      expect(mounted.controller.applyAt({ x: 3, y: 2 }, "click")).toBe(true);

      // Verify error banner stays visible across all tabs.
      expect(mounted.controller.expand("S", 0)).toBe(false);
      for (const tabBtn of [roomsTab, placementsTab, assignTab]) {
        tabBtn.click();
        expect(isVisibleInPanel(errorEl, panel)).toBe(true);
      }

      // Open reset confirmation and cycle every tab while verifying draft, tool, and selection stay untouched.
      resetBtn.click();

      const snapshotBeforeSwitch = mounted.controller.getState();
      expect(snapshotBeforeSwitch.dirty).toBe(true);
      expect(snapshotBeforeSwitch.tool).toEqual({ kind: "assign" });
      expect(snapshotBeforeSwitch.selectedItemId).toBe("office-desks-desk-1");
      expect(snapshotBeforeSwitch.confirmingReset).toBe(true);

      for (const tabBtn of [roomsTab, placementsTab, assignTab]) {
        tabBtn.click();
        expect(isVisibleInPanel(feedbackEl, panel)).toBe(true);
        expect(isVisibleInPanel(confirmBox, panel)).toBe(true);
        expect(isVisibleInPanel(saveBtn, panel)).toBe(true);
        expect(isVisibleInPanel(cancelBtn, panel)).toBe(true);
        expect(isVisibleInPanel(resetBtn, panel)).toBe(true);

        const stateAfterSwitch = mounted.controller.getState();
        expect(stateAfterSwitch.draft).toBe(snapshotBeforeSwitch.draft);
        expect(stateAfterSwitch.dirty).toBe(true);
        expect(stateAfterSwitch.tool).toEqual(snapshotBeforeSwitch.tool);
        expect(stateAfterSwitch.selectedItemId).toBe(snapshotBeforeSwitch.selectedItemId);
        expect(stateAfterSwitch.confirmingReset).toBe(true);
      }
    } finally {
      mounted.destroy();
    }

    expect(capturedTabs).toHaveLength(3);
    for (const tab of capturedTabs) {
      expect(tab.clickListeners.size).toBe(0);
      expect(tab.keydownListeners.size).toBe(0);
    }
  });

  it("cycles placement ghost N->E->S->W via R key and Rotate button with swapped non-square footprints, places with facing, and ignores R while typing in an input", () => {
    const baseRoomSpec: FreeformTownSpec = {
      cols: 10,
      rows: 10,
      floors: buildFloorRect(2, 2, 7, 7, "house-wood"),
      wallEdges: [],
      doors: [{ x: 4, y: 7, edge: "south" }],
      items: [],
      regions: [],
    };
    const ghosts: (MapEditGhost | null)[] = [];
    const doc = new FakeDomDocument();
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => baseRoomSpec,
      onGhostChange: (ghost) => ghosts.push(ghost),
    });

    let rotatePlacementBtn: FakeDomButton | undefined;
    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      rotatePlacementBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-action") === "rotate-placement",
        "Rotate placement button",
      );
      const facingEl = doc.body.findAll(
        (el) => el.getAttribute("data-placement-facing") !== null,
      )[0];
      expect(facingEl).toBeDefined();

      // Non-item default tool (place-room) disables the Rotate (R) button and ignores R.
      expect(rotatePlacementBtn.disabled).toBe(true);
      expect(doc.dispatchKeyDown("r").defaultPrevented).toBe(false);

      // Select non-square item: Sofa (default 2x1, facing south).
      const sofaBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-item-kind") === "sofa",
        "Sofa item button",
      );
      sofaBtn.click();
      expect(rotatePlacementBtn.disabled).toBe(false);
      expect(facingEl?.getAttribute("data-placement-facing")).toBe("south");
      expect(facingEl?.textContent).toBe("Facing: S");

      mounted.controller.hover({ x: 3, y: 3 });
      expect(mounted.controller.getState().ghost).toMatchObject({
        rect: { x: 3, y: 3, width: 2, height: 1 },
        facing: "south",
        valid: true,
        actionLabel: "Place Sofa (2×1, S)",
      });

      // Press 'r' -> west (swapped 1x2).
      expect(doc.dispatchKeyDown("r").defaultPrevented).toBe(true);
      expect(facingEl?.getAttribute("data-placement-facing")).toBe("west");
      expect(mounted.controller.getState().ghost).toMatchObject({
        rect: { x: 3, y: 3, width: 1, height: 2 },
        facing: "west",
        valid: true,
        actionLabel: "Place Sofa (1×2, W)",
      });

      // Click Rotate button -> north (2x1).
      rotatePlacementBtn.click();
      expect(facingEl?.getAttribute("data-placement-facing")).toBe("north");
      expect(mounted.controller.getState().ghost).toMatchObject({
        rect: { x: 3, y: 3, width: 2, height: 1 },
        facing: "north",
        valid: true,
        actionLabel: "Place Sofa (2×1, N)",
      });

      // Press 'R' (uppercase) -> east (swapped 1x2).
      expect(doc.dispatchKeyDown("R").defaultPrevented).toBe(true);
      expect(facingEl?.getAttribute("data-placement-facing")).toBe("east");
      expect(mounted.controller.getState().ghost).toMatchObject({
        rect: { x: 3, y: 3, width: 1, height: 2 },
        facing: "east",
        valid: true,
        actionLabel: "Place Sofa (1×2, E)",
      });

      // Click Rotate button -> back to south (2x1), completing full N->E->S->W cycle.
      rotatePlacementBtn.click();
      expect(facingEl?.getAttribute("data-placement-facing")).toBe("south");
      expect(mounted.controller.getState().ghost).toMatchObject({
        rect: { x: 3, y: 3, width: 2, height: 1 },
        facing: "south",
        valid: true,
      });

      // Typing in an input or select or using modifier keys must NOT rotate.
      const expandInput = doc.getElementById("bw-map-expand-amount");
      expect(expandInput).not.toBeNull();
      expandInput?.focus();
      expect(doc.dispatchKeyDown("r").defaultPrevented).toBe(false);
      expect(doc.dispatchKeyDown("R", { target: expandInput }).defaultPrevented).toBe(false);
      expect(
        doc.dispatchKeyDown("r", { target: { tagName: "TEXTAREA" } }).defaultPrevented,
      ).toBe(false);
      expect(
        doc.dispatchKeyDown("r", { target: { isContentEditable: true } }).defaultPrevented,
      ).toBe(false);
      expect(facingEl?.getAttribute("data-placement-facing")).toBe("south");

      // Move focus away from input; modifier keys (Ctrl+R / Cmd+R / Alt+R) must still not hijack reload.
      sofaBtn.focus();
      expect(doc.dispatchKeyDown("r", { ctrlKey: true }).defaultPrevented).toBe(false);
      expect(doc.dispatchKeyDown("r", { metaKey: true }).defaultPrevented).toBe(false);
      expect(doc.dispatchKeyDown("r", { altKey: true }).defaultPrevented).toBe(false);
      expect(facingEl?.getAttribute("data-placement-facing")).toBe("south");

      // Rotate to east (S->W->N->E) and click to place with facing="east" and swapped 1x2 footprint.
      doc.dispatchKeyDown("r");
      doc.dispatchKeyDown("r");
      doc.dispatchKeyDown("r");
      expect(mounted.controller.getState().ghost?.facing).toBe("east");
      expect(mounted.controller.applyAt({ x: 3, y: 3 }, "click")).toBe(true);

      const placedSofa = mounted.controller
        .getState()
        .draft?.items.find((item) => item.kind === "sofa");
      expect(placedSofa).toMatchObject({
        origin: { x: 3, y: 3 },
        footprint: { width: 1, height: 2 },
        facing: "east",
      });
      expect(ghosts.some((g) => g?.facing === "east" && g.rect.width === 1 && g.rect.height === 2)).toBe(true);
    } finally {
      mounted.destroy();
    }

    expect(rotatePlacementBtn?.clickListeners.size).toBe(0);
  });

  it("rotates placed items in place with the Rotate tool and rejects blocked rotations with friendly reasons", () => {
    const spec: FreeformTownSpec = {
      cols: 10,
      rows: 10,
      floors: buildFloorRect(2, 2, 7, 7, "house-wood"),
      wallEdges: [],
      doors: [{ x: 4, y: 7, edge: "south" }],
      items: [
        {
          id: "bed-free",
          kind: "bed",
          origin: { x: 3, y: 3 },
          footprint: { width: 1, height: 2 },
          facing: "south",
          assignedBotId: "bot-synth-a",
        },
        {
          id: "sofa-blocked",
          kind: "sofa",
          origin: { x: 5, y: 6 },
          footprint: { width: 2, height: 1 },
          facing: "south",
        },
        {
          id: "chair-blocker",
          kind: "reading-chair",
          origin: { x: 5, y: 7 },
          footprint: { width: 1, height: 1 },
          facing: "north",
        },
      ],
      regions: [],
    };
    const doc = new FakeDomDocument();
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => spec,
    });

    let rotateToolBtn: FakeDomButton | undefined;
    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      rotateToolBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-tool") === "rotate",
        "Rotate tool button",
      );
      const feedbackEl = doc.body.findAll((el) => el.className === "bw-map-feedback")[0];

      rotateToolBtn.click();
      expect(rotateToolBtn.getAttribute("aria-pressed")).toBe("true");
      expect(mounted.controller.getState().tool).toEqual({ kind: "rotate" });

      // Empty tile cannot be rotated.
      mounted.controller.hover({ x: 2, y: 2 });
      expect(mounted.controller.getState().ghost).toMatchObject({
        valid: false,
        reason: "No item to rotate here",
      });
      expect(mounted.controller.applyAt({ x: 2, y: 2 }, "click")).toBe(false);

      // Drag does not rotate.
      expect(mounted.controller.applyAt({ x: 3, y: 3 }, "drag")).toBe(false);

      // Clicking bed-free rotates south (1x2) -> west (2x1), anchored at origin, keeping assignedBotId.
      mounted.controller.hover({ x: 3, y: 3 });
      expect(mounted.controller.getState().ghost).toMatchObject({
        rect: { x: 3, y: 3, width: 2, height: 1 },
        facing: "west",
        valid: true,
        actionLabel: "Rotate Bed (W)",
      });
      expect(mounted.controller.applyAt({ x: 3, y: 3 }, "click")).toBe(true);
      expect(
        mounted.controller.getState().draft?.items.find((item) => item.id === "bed-free"),
      ).toMatchObject({
        origin: { x: 3, y: 3 },
        footprint: { width: 2, height: 1 },
        facing: "west",
        assignedBotId: "bot-synth-a",
      });

      // Blocked rotation: rotating sofa-blocked at (5,6) from 2x1 to 1x2 overlaps chair-blocker at (5,7).
      const draftBeforeBlocked = mounted.controller.getState().draft;
      mounted.controller.hover({ x: 5, y: 6 });
      expect(mounted.controller.getState().ghost).toMatchObject({
        rect: { x: 5, y: 6, width: 1, height: 2 },
        facing: "west",
        valid: false,
        reason: "Overlaps existing furniture",
      });
      expect(feedbackEl?.getAttribute("data-state")).toBe("invalid");
      expect(feedbackEl?.textContent).toBe("✕ Overlaps existing furniture");
      expect(mounted.controller.applyAt({ x: 5, y: 6 }, "click")).toBe(false);
      expect(mounted.controller.getState().draft).toBe(draftBeforeBlocked);
      expect(
        mounted.controller.getState().draft?.items.find((item) => item.id === "sofa-blocked"),
      ).toMatchObject({
        origin: { x: 5, y: 6 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      });
    } finally {
      mounted.destroy();
    }

    expect(rotateToolBtn?.clickListeners.size).toBe(0);
  });

  it("places, erases, and restyles wall segments with Blank/Window and wall palette independently of floors", () => {
    const spec: FreeformTownSpec = {
      cols: 10,
      rows: 10,
      floors: buildFloorRect(2, 2, 6, 5, "office-carpet"),
      wallEdges: [{ x: 3, y: 3, edge: "east", kind: "partition" }],
      doors: [{ x: 4, y: 5, edge: "south" }],
      items: [
        {
          id: "sofa-1",
          kind: "sofa",
          origin: { x: 2, y: 3 },
          footprint: { width: 2, height: 1 },
          facing: "south",
        },
      ],
      regions: [],
    };
    const doc = new FakeDomDocument();
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => spec,
    });

    let wallBtn: FakeDomButton | undefined;
    let restyleBtn: FakeDomButton | undefined;
    let blankBtn: FakeDomButton | undefined;
    let windowBtn: FakeDomButton | undefined;
    let paletteSelect: FakeDomSelect | undefined;
    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      wallBtn = findButton(doc.body, (b) => b.getAttribute("data-tool") === "wall", "Wall tool");
      restyleBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-tool") === "wall-restyle",
        "Restyle tool",
      );
      blankBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-wall-style") === "blank",
        "Blank wall style",
      );
      windowBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-wall-style") === "window",
        "Window wall style",
      );
      paletteSelect = findSelect(
        doc.body,
        (s) => s.getAttribute("data-wall-palette") === "true",
        "Wall palette select",
      );
      const feedbackEl = doc.body.findAll((el) => el.className === "bw-map-feedback")[0];

      // Select Wall tool, switch to Window + library palette.
      wallBtn.click();
      windowBtn.click();
      paletteSelect.selectValue("library");
      expect(wallBtn.getAttribute("aria-pressed")).toBe("true");
      expect(windowBtn.getAttribute("aria-pressed")).toBe("true");
      expect(blankBtn.getAttribute("aria-pressed")).toBe("false");
      expect(mounted.controller.getState().tool).toEqual({
        kind: "wall",
        mode: "place",
        style: "window",
        palette: "library",
      });

      // Hover an outdoor grass tile edge -> edge preview works like Door/Partition.
      mounted.controller.hover({ x: 8, y: 8 }, "north");
      expect(mounted.controller.getState().ghost).toEqual({
        rect: { x: 8, y: 8, width: 1, height: 1 },
        edge: "north",
        valid: true,
        reason: null,
        actionLabel: "Place window wall",
      });
      expect(feedbackEl?.textContent).toBe("✓ Place window wall at (8, 8) north");

      // Drag does not place walls.
      expect(mounted.controller.applyAt({ x: 8, y: 8 }, "drag", "north")).toBe(false);

      // Click 1 places the wall segment independently of floor tiles.
      const floorsBeforeWall = mounted.controller.getState().draft?.floors;
      expect(mounted.controller.applyAt({ x: 8, y: 8 }, "click", "north")).toBe(true);
      const afterPlace = mounted.controller.getState().draft;
      expect(afterPlace?.floors).toEqual(floorsBeforeWall);
      expect(
        afterPlace?.wallEdges.find(
          (w) => canonicalEdgeKey(w.x, w.y, w.edge) === canonicalEdgeKey(8, 8, "north"),
        ),
      ).toMatchObject({
        kind: "shell",
        style: "window",
        palette: "library",
      });

      // Hovering from the opposite tile (8, 7) south recognizes the stored wall and offers Erase wall.
      mounted.controller.hover({ x: 8, y: 7 }, "south");
      expect(mounted.controller.getState().ghost).toEqual({
        rect: { x: 8, y: 7, width: 1, height: 1 },
        edge: "south",
        valid: true,
        reason: null,
        actionLabel: "Erase wall",
      });

      // Click 2 erases the stored wall without changing floors.
      expect(mounted.controller.applyAt({ x: 8, y: 7 }, "click", "south")).toBe(true);
      expect(
        mounted.controller
          .getState()
          .draft?.wallEdges.some(
            (w) => canonicalEdgeKey(w.x, w.y, w.edge) === canonicalEdgeKey(8, 8, "north"),
          ),
      ).toBe(false);
      expect(mounted.controller.getState().draft?.floors).toEqual(floorsBeforeWall);

      // Placing a wall that straddles a 2x1 sofa is rejected with friendly reason.
      mounted.controller.hover({ x: 2, y: 3 }, "east");
      expect(mounted.controller.getState().ghost).toMatchObject({
        edge: "east",
        valid: false,
        reason: "That item can't straddle a wall",
      });
      expect(mounted.controller.applyAt({ x: 2, y: 3 }, "click", "east")).toBe(false);

      // Restyle mode: applies Blank/Window + palette to derived shell edges and stored partitions via setFreeformWallLook.
      restyleBtn.click();
      paletteSelect.selectValue("cafe");
      expect(restyleBtn.getAttribute("aria-pressed")).toBe("true");

      // Empty edge (no wall) and doorway edge are rejected with friendly reason.
      mounted.controller.hover({ x: 8, y: 8 }, "north");
      expect(mounted.controller.getState().ghost).toMatchObject({
        edge: "north",
        valid: false,
        reason: "There's no wall on that edge",
      });
      expect(mounted.controller.applyAt({ x: 8, y: 8 }, "click", "north")).toBe(false);
      expect(mounted.controller.applyAt({ x: 4, y: 5 }, "click", "south")).toBe(false);

      // Restyle a derived shell wall (office north edge (3, 2) north) -> stored in wallLooks without storing shell edge.
      const storedCountBeforeShellRestyle = mounted.controller.getState().draft?.wallEdges.length;
      expect(mounted.controller.applyAt({ x: 3, y: 2 }, "click", "north")).toBe(true);
      expect(mounted.controller.getState().draft?.wallEdges.length).toBe(
        storedCountBeforeShellRestyle,
      );
      expect(mounted.controller.getState().draft?.wallLooks).toEqual([
        { x: 3, y: 2, edge: "north", style: "window", palette: "cafe" },
      ]);

      // Restyle an existing partition ((3, 3) east) -> updated directly in wallEdges while keeping kind: "partition".
      expect(mounted.controller.applyAt({ x: 3, y: 3 }, "click", "east")).toBe(true);
      expect(
        mounted.controller
          .getState()
          .draft?.wallEdges.find(
            (w) => canonicalEdgeKey(w.x, w.y, w.edge) === canonicalEdgeKey(3, 3, "east"),
          ),
      ).toMatchObject({
        kind: "partition",
        style: "window",
        palette: "cafe",
      });

      // Switch to Blank + Default palette and restyle the shell edge again -> clears palette override.
      blankBtn.click();
      paletteSelect.selectValue("");
      expect(mounted.controller.applyAt({ x: 3, y: 2 }, "click", "north")).toBe(true);
      expect(mounted.controller.getState().draft?.wallLooks).toEqual([
        { x: 3, y: 2, edge: "north", style: "blank" },
      ]);
    } finally {
      mounted.destroy();
    }

    expect(wallBtn?.clickListeners.size).toBe(0);
    expect(restyleBtn?.clickListeners.size).toBe(0);
    expect(blankBtn?.clickListeners.size).toBe(0);
    expect(windowBtn?.clickListeners.size).toBe(0);
    expect(paletteSelect?.changeListeners.size).toBe(0);
  });

  it("persists rotated placements, in-place rotations, placed walls, and wall restyles across Save and reload", async () => {
    const tempDir = await makeTempDir();
    const townFilePath = join(tempDir, "town.json");
    const store = createTownStore(townFilePath);
    const initial: FreeformTownSpec = {
      cols: 12,
      rows: 12,
      floors: buildFloorRect(2, 2, 8, 7, "house-wood"),
      wallEdges: [{ x: 5, y: 3, edge: "east", kind: "partition" }],
      doors: [{ x: 5, y: 7, edge: "south" }],
      items: [
        {
          id: "bed-1",
          kind: "bed",
          origin: { x: 2, y: 2 },
          footprint: { width: 1, height: 2 },
          facing: "south",
        },
      ],
      regions: [],
    };
    await store.save(initial);

    const savedSpecs: FreeformTownSpec[] = [];
    const controller = createMapEditorController({
      saveSpec: (spec) => store.save(spec),
      onSaved: (spec) => savedSpecs.push(spec),
    });

    const loadedBefore = await store.load();
    expect(loadedBefore.error).toBeNull();
    controller.enter(loadedBefore.spec);

    // 1. Place a rotated east-facing sofa (swapped 1x2 footprint).
    controller.setTool({ kind: "place-item", itemKind: "sofa" });
    expect(controller.handleKeyDown("r")).toBe(true); // south -> west
    expect(controller.handleKeyDown("r")).toBe(true); // west -> north
    expect(controller.handleKeyDown("r")).toBe(true); // north -> east
    expect(controller.applyAt({ x: 7, y: 3 }, "click")).toBe(true);

    // 2. Rotate existing bed-1 in place (south 1x2 -> west 2x1).
    controller.setTool({ kind: "rotate" });
    expect(controller.applyAt({ x: 2, y: 2 }, "click")).toBe(true);

    // 3. Place a windowed library wall segment on outdoor grass edge (10, 4) north.
    controller.setTool({
      kind: "wall",
      mode: "place",
      style: "window",
      palette: "library",
    });
    expect(controller.applyAt({ x: 10, y: 4 }, "click", "north")).toBe(true);

    // 4. Restyle derived shell edge (3, 2) north and partition (5, 3) east.
    controller.setTool({
      kind: "wall",
      mode: "restyle",
      style: "window",
      palette: "cafe",
    });
    expect(controller.applyAt({ x: 3, y: 2 }, "click", "north")).toBe(true);
    expect(controller.applyAt({ x: 5, y: 3 }, "click", "east")).toBe(true);

    expect(await controller.save()).toBe(true);
    expect(savedSpecs).toHaveLength(1);

    // Reload from disk via a fresh store instance.
    const reloadedStore = createTownStore(townFilePath);
    const reloadedResult = await reloadedStore.load();
    expect(reloadedResult.error).toBeNull();
    const reloaded = reloadedResult.spec;
    expect(reloaded).not.toBeNull();
    expect(reloaded?.items.find((i) => i.kind === "sofa")).toMatchObject({
      origin: { x: 7, y: 3 },
      footprint: { width: 1, height: 2 },
      facing: "east",
    });
    expect(reloaded?.items.find((i) => i.id === "bed-1")).toMatchObject({
      origin: { x: 2, y: 2 },
      footprint: { width: 2, height: 1 },
      facing: "west",
    });
    expect(
      reloaded?.wallEdges.find(
        (w) => canonicalEdgeKey(w.x, w.y, w.edge) === canonicalEdgeKey(10, 4, "north"),
      ),
    ).toMatchObject({
      kind: "shell",
      style: "window",
      palette: "library",
    });
    expect(
      reloaded?.wallEdges.find(
        (w) => canonicalEdgeKey(w.x, w.y, w.edge) === canonicalEdgeKey(5, 3, "east"),
      ),
    ).toMatchObject({
      kind: "partition",
      style: "window",
      palette: "cafe",
    });
    expect(reloaded?.wallLooks).toEqual([
      { x: 3, y: 2, edge: "north", style: "window", palette: "cafe" },
    ]);
  });

  it("paints floor material, color swatches, valid/invalid hex input, and clears with Default look without changing room kind", () => {
    const spec: FreeformTownSpec = {
      cols: 10,
      rows: 10,
      floors: [
        ...buildFloorRect(2, 2, 5, 5, "house-wood"),
        ...buildFloorRect(6, 2, 7, 5, "cafe-tile"),
      ],
      wallEdges: [{ x: 4, y: 3, edge: "east", kind: "partition" }],
      doors: [{ x: 4, y: 5, edge: "south" }],
      items: [],
      regions: [],
    };
    const doc = new FakeDomDocument();
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => spec,
    });

    const floorCellAt = (x: number, y: number) =>
      mounted.controller.getState().draft?.floors.find((cell) => cell.x === x && cell.y === y);

    let stoneBtn: FakeDomButton | undefined;
    let carpetBtn: FakeDomButton | undefined;
    let swatchBtn: FakeDomButton | undefined;
    let hexInput: FakeDomInput | undefined;
    let defaultLookBtn: FakeDomButton | undefined;
    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      stoneBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-material") === "stone",
        "Stone material button",
      );
      carpetBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-material") === "carpet",
        "Carpet material button",
      );
      swatchBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-color") === "#3d5169",
        "Slate blue swatch",
      );
      hexInput = findInput(
        doc.body,
        (input) => input.getAttribute("data-floor-hex") === "true",
        "Floor hex input",
      );
      defaultLookBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-look") === "default",
        "Default look button",
      );
      const hexErrorEl = doc.getElementById("bw-map-floor-hex-error");
      const feedbackEl = doc.body.findAll((el) => el.className === "bw-map-feedback")[0];
      expect(hexErrorEl?.hidden).toBe(true);

      const wallsBefore = mounted.controller.getState().draft?.wallEdges;

      // 1. Material-only paint changes material while preserving room kind and walls.
      stoneBtn.click();
      expect(stoneBtn.getAttribute("aria-pressed")).toBe("true");
      expect(mounted.controller.getState().tool).toEqual({
        kind: "floor-look",
        mode: "paint",
        material: "stone",
      });
      expect(mounted.controller.shouldDragPaintTile({ x: 3, y: 3 })).toBe(true);
      expect(mounted.controller.applyAt({ x: 3, y: 3 }, "click")).toBe(true);
      expect(floorCellAt(3, 3)).toEqual({ x: 3, y: 3, kind: "house-wood", material: "stone" });
      expect(mounted.controller.getState().draft?.wallEdges).toEqual(wallsBefore);

      // Re-painting the same look is a no-op with an informative ghost label.
      mounted.controller.hover({ x: 3, y: 3 });
      expect(mounted.controller.getState().ghost).toMatchObject({
        valid: true,
        actionLabel: "Floor look already here",
      });
      expect(mounted.controller.applyAt({ x: 3, y: 3 }, "click")).toBe(false);

      // 2. Color swatch combines with selected material and supports drag painting.
      swatchBtn.click();
      expect(swatchBtn.getAttribute("aria-pressed")).toBe("true");
      expect(swatchBtn.textContent).toBe("✓");
      expect(hexInput.value).toBe("#3d5169");
      expect(mounted.controller.getState().tool).toEqual({
        kind: "floor-look",
        mode: "paint",
        material: "stone",
        color: "#3d5169",
      });
      expect(mounted.controller.applyAt({ x: 4, y: 3 }, "click")).toBe(true);
      expect(mounted.controller.applyAt({ x: 4, y: 4 }, "drag")).toBe(true);
      expect(floorCellAt(4, 3)).toEqual({
        x: 4,
        y: 3,
        kind: "house-wood",
        material: "stone",
        color: "#3d5169",
      });
      expect(floorCellAt(4, 4)).toEqual({
        x: 4,
        y: 4,
        kind: "house-wood",
        material: "stone",
        color: "#3d5169",
      });

      // Clicking the active material again while color is set switches to color-only paint.
      stoneBtn.click();
      expect(stoneBtn.getAttribute("aria-pressed")).toBe("false");
      expect(swatchBtn.getAttribute("aria-pressed")).toBe("true");
      expect(mounted.controller.applyAt({ x: 6, y: 3 }, "click")).toBe(true);
      expect(floorCellAt(6, 3)).toEqual({ x: 6, y: 3, kind: "cafe-tile", color: "#3d5169" });

      // 3. Invalid hex values are rejected with a clear reason and never paint.
      const draftBeforeInvalidHex = mounted.controller.getState().draft;
      for (const badHex of ["not-a-color", "#123", "#gggggg", "a8825a"]) {
        hexInput.setValue(badHex);
        expect(hexInput.getAttribute("aria-invalid"), badHex).toBe("true");
        expect(hexErrorEl?.hidden, badHex).toBe(false);
        expect(hexErrorEl?.textContent, badHex).toMatch(/6-digit hex/i);
        expect(feedbackEl?.getAttribute("data-state"), badHex).toBe("invalid");
        expect(feedbackEl?.textContent, badHex).toMatch(/6-digit hex/i);

        mounted.controller.hover({ x: 5, y: 3 });
        expect(mounted.controller.getState().ghost, badHex).toMatchObject({
          valid: false,
          reason: "Enter a 6-digit hex color like #a8825a",
        });
        expect(mounted.controller.applyAt({ x: 5, y: 3 }, "click"), badHex).toBe(false);
        expect(mounted.controller.applyAt({ x: 5, y: 3 }, "drag"), badHex).toBe(false);
        expect(mounted.controller.getState().draft, badHex).toBe(draftBeforeInvalidHex);
      }

      // 4. Valid hex input (case-insensitive) clears the error and paints normalized lowercase hex.
      hexInput.setValue("#22AA88");
      expect(hexInput.getAttribute("aria-invalid")).toBe("false");
      expect(hexErrorEl?.hidden).toBe(true);
      expect(swatchBtn.getAttribute("aria-pressed")).toBe("false");
      expect(mounted.controller.applyAt({ x: 5, y: 3 }, "click")).toBe(true);
      expect(floorCellAt(5, 3)).toEqual({ x: 5, y: 3, kind: "house-wood", color: "#22aa88" });

      // Clearing the hex input removes color override so selecting Carpet paints material-only.
      hexInput.setValue("");
      carpetBtn.click();
      expect(mounted.controller.applyAt({ x: 7, y: 3 }, "click")).toBe(true);
      expect(floorCellAt(7, 3)).toEqual({ x: 7, y: 3, kind: "cafe-tile", material: "carpet" });

      // Painting floor look on an outdoor grass tile keeps kind "grass" and adds no walls.
      expect(mounted.controller.applyAt({ x: 8, y: 8 }, "click")).toBe(true);
      expect(floorCellAt(8, 8)).toEqual({ x: 8, y: 8, kind: "grass", material: "carpet" });
      expect(mounted.controller.getState().draft?.wallEdges).toEqual(wallsBefore);

      // 5. Default look clears material and color while keeping the tile's room kind.
      defaultLookBtn.click();
      expect(defaultLookBtn.getAttribute("aria-pressed")).toBe("true");
      expect(carpetBtn.getAttribute("aria-pressed")).toBe("false");
      mounted.controller.hover({ x: 4, y: 3 });
      expect(mounted.controller.getState().ghost).toMatchObject({
        valid: true,
        actionLabel: "Reset floor look",
      });
      expect(mounted.controller.applyAt({ x: 4, y: 3 }, "click")).toBe(true);
      expect(floorCellAt(4, 3)).toEqual({ x: 4, y: 3, kind: "house-wood" });

      // Default look on an already-default tile reports no-op.
      mounted.controller.hover({ x: 4, y: 3 });
      expect(mounted.controller.getState().ghost).toMatchObject({
        valid: true,
        actionLabel: "Default look already here",
      });
      expect(mounted.controller.applyAt({ x: 4, y: 3 }, "click")).toBe(false);

      // Default look on a styled grass tile removes the explicit floor entry cleanly.
      expect(mounted.controller.applyAt({ x: 8, y: 8 }, "drag")).toBe(true);
      expect(floorCellAt(8, 8)).toBeUndefined();
      expect(mounted.controller.getState().draft?.wallEdges).toEqual(wallsBefore);
    } finally {
      mounted.destroy();
    }

    expect(stoneBtn?.clickListeners.size).toBe(0);
    expect(carpetBtn?.clickListeners.size).toBe(0);
    expect(swatchBtn?.clickListeners.size).toBe(0);
    expect(hexInput?.inputListeners.size).toBe(0);
    expect(hexInput?.changeListeners.size).toBe(0);
    expect(defaultLookBtn?.clickListeners.size).toBe(0);
  });

  it("persists painted floor looks and default-look clearing across Save and reload", async () => {
    const tempDir = await makeTempDir();
    const townFilePath = join(tempDir, "town.json");
    const store = createTownStore(townFilePath);
    const initial: FreeformTownSpec = {
      cols: 10,
      rows: 10,
      floors: [
        ...buildFloorRect(2, 2, 6, 5, "office-carpet").map((cell) =>
          cell.x === 5 && cell.y === 3
            ? { ...cell, material: "wood" as const, color: "#a8825a" }
            : cell,
        ),
      ],
      wallEdges: [],
      doors: [{ x: 4, y: 5, edge: "south" }],
      items: [],
      regions: [],
    };
    await store.save(initial);

    const doc = new FakeDomDocument();
    const mounted = createMapEditorPanel(doc.body, {
      getSavedSpec: () => initial,
      saveSpec: (spec) => store.save(spec),
    });

    try {
      const toggleBtn = findButton(doc.body, (b) => b.textContent === "Edit map", "Edit map toggle");
      toggleBtn.click();

      const woodBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-material") === "wood",
        "Wood material button",
      );
      const swatchBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-color") === "#a8825a",
        "Warm oak swatch",
      );
      const hexInput = findInput(
        doc.body,
        (input) => input.getAttribute("data-floor-hex") === "true",
        "Floor hex input",
      );
      const defaultLookBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-floor-look") === "default",
        "Default look button",
      );

      // Paint (3, 3) with wood + Warm oak swatch, (4, 3) with wood + custom hex, and reset (5, 3) to default.
      woodBtn.click();
      swatchBtn.click();
      expect(mounted.controller.applyAt({ x: 3, y: 3 }, "click")).toBe(true);

      hexInput.setValue("#22aa88");
      expect(mounted.controller.applyAt({ x: 4, y: 3 }, "click")).toBe(true);

      defaultLookBtn.click();
      expect(mounted.controller.applyAt({ x: 5, y: 3 }, "click")).toBe(true);

      expect(await mounted.controller.save()).toBe(true);
    } finally {
      mounted.destroy();
    }

    const reloadedStore = createTownStore(townFilePath);
    const reloadedResult = await reloadedStore.load();
    expect(reloadedResult.error).toBeNull();
    const reloaded = reloadedResult.spec;
    expect(reloaded).not.toBeNull();
    expect(reloaded?.floors.find((cell) => cell.x === 3 && cell.y === 3)).toEqual({
      x: 3,
      y: 3,
      kind: "office-carpet",
      material: "wood",
      color: "#a8825a",
    });
    expect(reloaded?.floors.find((cell) => cell.x === 4 && cell.y === 3)).toEqual({
      x: 4,
      y: 3,
      kind: "office-carpet",
      material: "wood",
      color: "#22aa88",
    });
    expect(reloaded?.floors.find((cell) => cell.x === 5 && cell.y === 3)).toEqual({
      x: 5,
      y: 3,
      kind: "office-carpet",
    });
    expect(reloaded?.wallEdges).toEqual([]);
  });

  it("applies the Erase tool on an indoor tile beside a partition, removing that partition while keeping a placed shell wall elsewhere", () => {
    const spec: FreeformTownSpec = {
      cols: 12,
      rows: 12,
      floors: buildFloorRect(2, 2, 5, 5, "office-carpet"),
      wallEdges: [
        { x: 4, y: 2, edge: "west", kind: "partition" },
        { x: 4, y: 4, edge: "west", kind: "partition" },
        { x: 8, y: 3, edge: "north", kind: "shell", style: "window", palette: "cafe" },
      ],
      doors: [{ x: 2, y: 5, edge: "south" }],
      items: [],
      regions: [],
    };
    const controller = createMapEditorController({
      saveSpec: async (nextSpec) => nextSpec,
    });
    controller.enter(spec);
    controller.setTool({ kind: "erase" });

    controller.hover({ x: 3, y: 2 });
    expect(controller.getState().ghost).toEqual({
      rect: { x: 3, y: 2, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Erase floor",
    });

    expect(controller.applyAt({ x: 3, y: 2 }, "click")).toBe(true);
    const draft = controller.getState().draft;
    expect(draft?.floors.find((cell) => cell.x === 3 && cell.y === 2)).toBeUndefined();
    expect(draft?.wallEdges).toEqual([
      { x: 4, y: 4, edge: "west", kind: "partition" },
      { x: 8, y: 3, edge: "north", kind: "shell", style: "window", palette: "cafe" },
    ]);
  });
});

function buildFloorRect<TKind extends FreeformTownSpec["floors"][number]["kind"]>(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  kind: TKind,
): readonly { readonly x: number; readonly y: number; readonly kind: TKind }[] {
  const cells: { readonly x: number; readonly y: number; readonly kind: TKind }[] = [];
  for (let x = x0; x <= x1; x += 1) {
    for (let y = y0; y <= y1; y += 1) {
      cells.push({ x, y, kind });
    }
  }
  return cells;
}
