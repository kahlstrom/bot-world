import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withNoUnhandledRejections } from "../../test/support/rejectionHelpers.ts";
import {
  EDITOR_DECOR_PALETTE,
  EDITOR_ROOM_PALETTE,
  createMapEditorController,
  createMapEditorPanel,
  evaluateMapEditAtTile,
  type HomeAssignableBot,
  type MapEditGhost,
  type MapEditorDomButton,
  type MapEditorDomDocument,
  type MapEditorDomElement,
  type MapEditorDomInput,
  type MapEditorDomOption,
  type MapEditorDomSelect,
  type MapEditorHostElement,
} from "./mapEditor.ts";
import { ROOM_CATALOG } from "./rooms.ts";
import {
  EXPAND_DIRECTIONS,
  expandTown,
  placeOutdoorDecor,
  placeRoom,
  resetTownSpec,
  setPathTile,
} from "./townEdits.ts";
import { DEFAULT_TOWN_SPEC, TownSpecValidationError, type TownSpec } from "./townSpec.ts";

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

  constructor(doc: FakeDomDocument) {
    super("button", doc);
  }

  override click(): void {
    if (this.disabled) {
      return;
    }
    super.click();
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
  readonly keydownListeners = new Set<
    (event: { readonly key: string; readonly preventDefault: () => void }) => void
  >();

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

  addEventListener(
    type: "keydown",
    listener: (event: { readonly key: string; readonly preventDefault: () => void }) => void,
  ): void {
    if (type === "keydown") {
      this.keydownListeners.add(listener);
    }
  }

  removeEventListener(
    type: "keydown",
    listener: (event: { readonly key: string; readonly preventDefault: () => void }) => void,
  ): void {
    if (type === "keydown") {
      this.keydownListeners.delete(listener);
    }
  }

  dispatchKeyDown(key: string): { readonly defaultPrevented: boolean } {
    let defaultPrevented = false;
    const event = {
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
  it("lists every room type from ROOM_CATALOG (including Home) with its exact label and footprint", () => {
    const expectedTypes = Object.keys(ROOM_CATALOG);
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
  it("lists Tree, Flowerbed, and Lamp post as 1x1 placeable outdoor decor", () => {
    expect(EDITOR_DECOR_PALETTE).toEqual([
      { kind: "tree", label: "Tree", footprint: { width: 1, height: 1 } },
      { kind: "flower-bed", label: "Flowerbed", footprint: { width: 1, height: 1 } },
      { kind: "lamp-post", label: "Lamp post", footprint: { width: 1, height: 1 } },
    ]);
  });
});

describe("evaluateMapEditAtTile", () => {
  it("evaluates room placement validity, auto-building merge, overlaps, bounds, and 7x7 home reserves", () => {
    const base = DEFAULT_TOWN_SPEC();

    // Valid standalone placement on southwest lawn (1, 17).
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
    expect(validCafe.nextSpec?.rooms.find((r) => r.id === "cafe-1-17")).toBeDefined();

    // Adjacent indoor placement at (6, 11) merges with café (1, 11) into one building group.
    const merged = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "library" },
      { x: 6, y: 11 },
    );
    expect(merged.ghost.valid).toBe(true);
    const mergedCafe = merged.nextSpec?.rooms.find((r) => r.id === "cafe");
    const mergedLib = merged.nextSpec?.rooms.find((r) => r.id === "library-6-11");
    expect(mergedCafe?.buildingGroup).toBeDefined();
    expect(mergedLib?.buildingGroup).toBe(mergedCafe?.buildingGroup);

    // CEO Office: first placement succeeds on expanded space, second placement is rejected with friendly reason.
    const expanded = expandTown(base, "E", 10);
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

    // Usage Vault: first placement succeeds on expanded space, second is rejected with friendly reason.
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

    // Overlapping an existing room fails with a friendly label reason (no internal room ids).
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

    // Overlapping a home's 7x7 plot reserve fails with friendly yard-reserve reason.
    const onReserve = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "corridor" },
      { x: 17, y: 10 },
    );
    expect(onReserve.ghost.valid).toBe(false);
    expect(onReserve.ghost.reason).toBe("Keeps a home's yard free (reserved for growing houses)");
    expect(onReserve.ghost.reason).not.toContain("home-1");

    // Overlapping an outdoor tree shows a friendly tree reason.
    const specWithTree: TownSpec = {
      ...base,
      outdoorDecor: [
        {
          id: "test-tree",
          kind: "tree",
          origin: { x: 2, y: 18 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    };
    const onTree = evaluateMapEditAtTile(
      specWithTree,
      specWithTree,
      { kind: "place-room", roomType: "cafe" },
      { x: 1, y: 17 },
    );
    expect(onTree.ghost.valid).toBe(false);
    expect(onTree.ghost.reason).toBe("Can't place a tree inside the Café");
    expect(onTree.ghost.reason).not.toMatch(/test-tree|cafe-1-17/);

    // Placing a Home at (1, 16) fits its 8x8 plot and keeps its 7x7 reserve clear.
    const validHome = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "home" },
      { x: 1, y: 16 },
    );
    expect(validHome.ghost).toMatchObject({
      rect: { x: 1, y: 16, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(validHome.changed).toBe(true);
    expect(validHome.nextSpec?.rooms.find((r) => r.id === "home-1-16")).toMatchObject({
      type: "home",
      x: 1,
      y: 16,
    });

    // Home whose 8x8 plot extends past the map edge is rejected with expand hint.
    const homeOutOfBounds = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "home" },
      { x: 1, y: 17 },
    );
    expect(homeOutOfBounds.ghost.valid).toBe(false);
    expect(homeOutOfBounds.ghost.reason).toBe("Outside the map — expand the map first");

    // Home whose 7x7 reserve overlaps the central path (x=10) is rejected.
    const homeReserveHitsPath = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "home" },
      { x: 4, y: 16 },
    );
    expect(homeReserveHitsPath.ghost.valid).toBe(false);
    expect(homeReserveHitsPath.ghost.reason).toBe(
      "Keeps a home's yard free (reserved for growing houses)",
    );

    // Home whose 8x8 plot overlaps Home 1's 8x8 plot is rejected with friendly label.
    const homeOverlapsPlot = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-room", roomType: "home" },
      { x: 12, y: 11 },
    );
    expect(homeOverlapsPlot.ghost.valid).toBe(false);
    expect(homeOverlapsPlot.ghost.reason).toBe("Overlaps Home 1");
  });

  it("evaluates path painting and erasing including room interior, reserve, home, and last-room removals", () => {
    const base = DEFAULT_TOWN_SPEC();

    // Valid path paint on open grass.
    const paintGrass = evaluateMapEditAtTile(base, base, { kind: "path" }, { x: 2, y: 17 });
    expect(paintGrass.ghost).toMatchObject({
      rect: { x: 2, y: 17, width: 1, height: 1 },
      valid: true,
      reason: null,
    });
    expect(paintGrass.changed).toBe(true);
    expect(paintGrass.nextSpec?.pathTiles).toHaveLength(base.pathTiles.length + 1);

    // Painting on an existing path tile is valid and reports changed=false (idempotent drag).
    const paintExisting = evaluateMapEditAtTile(base, base, { kind: "path" }, { x: 10, y: 9 });
    expect(paintExisting.ghost.valid).toBe(true);
    expect(paintExisting.changed).toBe(false);

    // Painting inside a non-home room is rejected.
    const paintInOffice = evaluateMapEditAtTile(base, base, { kind: "path" }, { x: 3, y: 3 });
    expect(paintInOffice.ghost.valid).toBe(false);
    expect(paintInOffice.ghost.reason).toMatch(/inside/i);

    // Painting on a home 7x7 reserve is rejected with friendly reason.
    const paintInReserve = evaluateMapEditAtTile(base, base, { kind: "path" }, { x: 18, y: 12 });
    expect(paintInReserve.ghost.valid).toBe(false);
    expect(paintInReserve.ghost.reason).toBe(
      "Keeps a home's yard free (reserved for growing houses)",
    );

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

    // Erasing a home room succeeds and removes that home.
    const eraseHome = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 13, y: 12 });
    expect(eraseHome.ghost).toMatchObject({
      rect: { x: 12, y: 11, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(eraseHome.nextSpec?.rooms.some((r) => r.id === "home-1")).toBe(false);

    // Erasing the last café succeeds and removes it.
    const eraseLastCafe = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 2, y: 12 });
    expect(eraseLastCafe.ghost).toMatchObject({
      rect: { x: 1, y: 11, width: 5, height: 5 },
      valid: true,
      reason: null,
    });
    expect(eraseLastCafe.nextSpec?.rooms.some((r) => r.id === "cafe")).toBe(false);

    // Erasing a duplicate café succeeds.
    const withSecondCafe = placeRoom(base, "cafe", 1, 17);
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
    expect(eraseSecondCafe.nextSpec).toEqual(base);
  });

  it("evaluates placing tree, flowerbed, and lamp-post, rejecting invalid spots with friendly reasons, and erases decor before room or path", () => {
    const base = DEFAULT_TOWN_SPEC();

    // Valid placement on grass and inside Park (grass and plaza) via placeOutdoorDecor.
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
    expect(placeTree.nextSpec).toEqual(placeOutdoorDecor(base, "tree", 1, 0));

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
    expect(placeFlowerbed.nextSpec).toEqual(placeOutdoorDecor(base, "flower-bed", 14, 2));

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
    expect(placeLamp.nextSpec).toEqual(placeOutdoorDecor(base, "lamp-post", 16, 3));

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

    const treeOnReserve = evaluateMapEditAtTile(
      base,
      base,
      { kind: "place-decor", decorKind: "tree" },
      { x: 17, y: 16 },
    );
    expect(treeOnReserve.ghost.valid).toBe(false);
    expect(treeOnReserve.ghost.reason).toBe("Keeps a home's yard free (reserved for growing houses)");
    expect(treeOnReserve.ghost.reason).not.toMatch(/home-1|tree-17-16/);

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

    // Erase removes decor on the clicked tile first, keeping the Park room intact.
    const eraseParkTree = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 12, y: 1 });
    expect(eraseParkTree.ghost).toEqual({
      rect: { x: 12, y: 1, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Remove Tree",
    });
    expect(eraseParkTree.nextSpec?.rooms.some((r) => r.id === "park")).toBe(true);
    expect(eraseParkTree.nextSpec?.outdoorDecor.some((d) => d.id === "park-tree-1")).toBe(false);

    const eraseParkFlower = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 13, y: 1 });
    expect(eraseParkFlower.ghost).toEqual({
      rect: { x: 13, y: 1, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Remove Flowerbed",
    });
    expect(eraseParkFlower.nextSpec?.rooms.some((r) => r.id === "park")).toBe(true);
    expect(eraseParkFlower.nextSpec?.outdoorDecor.some((d) => d.id === "park-flowers-1")).toBe(false);

    // Placing a lamp-post inside the Park and erasing it removes only the lamp-post; erasing again targets the Park.
    const withParkLamp = placeOutdoorDecor(base, "lamp-post", 14, 2);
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
    expect(eraseParkLamp.nextSpec?.rooms.some((r) => r.id === "park")).toBe(true);

    const eraseEmptyParkTile = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 14, y: 2 });
    expect(eraseEmptyParkTile.ghost).toEqual({
      rect: { x: 12, y: 1, width: 11, height: 8 },
      valid: true,
      reason: null,
      actionLabel: "Remove Park",
    });
    expect(eraseEmptyParkTile.nextSpec?.rooms.some((r) => r.id === "park")).toBe(false);

    // Erasing a street tree on grass removes it cleanly.
    const eraseStreetTree = evaluateMapEditAtTile(base, base, { kind: "erase" }, { x: 0, y: 0 });
    expect(eraseStreetTree.ghost).toEqual({
      rect: { x: 0, y: 0, width: 1, height: 1 },
      valid: true,
      reason: null,
      actionLabel: "Remove Tree",
    });
    expect(eraseStreetTree.nextSpec?.outdoorDecor.some((d) => d.id === "street-tree-1")).toBe(false);
  });
});

describe("createMapEditorController", () => {
  it("manages enter, tool selection, click/drag edits, expand, Escape/cancel restore, save errors, and confirmed reset", async () => {
    const previewed: (TownSpec | null)[] = [];
    const ghosts: (MapEditGhost | null)[] = [];
    const activeTransitions: boolean[] = [];
    const savedSpecs: TownSpec[] = [];
    const savedResetFlags: boolean[] = [];
    const saveSpec = vi.fn<(spec: TownSpec) => Promise<TownSpec>>();
    const resetSpec = vi.fn<() => Promise<TownSpec>>();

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

    // Place a café at (1, 17) via click; drag must NOT place rooms.
    controller.setTool({ kind: "place-room", roomType: "cafe" });
    controller.hover({ x: 1, y: 17 });
    expect(controller.getState().ghost?.valid).toBe(true);
    expect(controller.shouldDragPaintTile({ x: 1, y: 17 })).toBe(false);
    expect(controller.applyAt({ x: 1, y: 17 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 1, y: 17 }, "click")).toBe(true);
    expect(controller.getState().dirty).toBe(true);
    expect(controller.getState().draft?.rooms.some((r) => r.id === "cafe-1-17")).toBe(true);
    expect(previewed[previewed.length - 1]).toEqual(controller.getState().draft);
    // Ghost at (1, 17) immediately turns invalid because the room now occupies that spot.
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
    expect(controller.getState().draft?.rooms.some((r) => r.id === "cafe-1-17")).toBe(false);

    // Place a lamp-post in the Park via click (drag does not place decor), then erase it without removing the Park.
    controller.setTool({ kind: "place-decor", decorKind: "lamp-post" });
    expect(controller.shouldDragPaintTile({ x: 14, y: 2 })).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "click")).toBe(true);
    expect(controller.getState().draft?.outdoorDecor.some((d) => d.id === "lamp-post-14-2")).toBe(
      true,
    );

    controller.setTool({ kind: "erase" });
    expect(controller.shouldDragPaintTile({ x: 14, y: 2 })).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "drag")).toBe(false);
    expect(controller.applyAt({ x: 14, y: 2 }, "click")).toBe(true);
    expect(controller.getState().draft?.outdoorDecor.some((d) => d.id === "lamp-post-14-2")).toBe(
      false,
    );
    expect(controller.getState().draft?.rooms.some((r) => r.id === "park")).toBe(true);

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

    const officeBefore = beforeExpand?.rooms.find((r) => r.id === "office-desks");
    expect(officeBefore).toBeDefined();

    expect(controller.expand("E", 4)).toBe(true);
    expect(controller.getState().error).toBeNull();
    expect(controller.getState().draft?.cols).toBe((beforeExpand?.cols ?? 0) + 4);
    expect(controller.getState().draft?.rows).toBe(beforeExpand?.rows);

    expect(controller.expand("W", 3)).toBe(true);
    expect(controller.getState().draft?.cols).toBe((beforeExpand?.cols ?? 0) + 7);
    expect(controller.getState().draft?.rooms.find((r) => r.id === "office-desks")?.x).toBe(
      (officeBefore?.x ?? 0) + 3,
    );

    expect(controller.expand("N", 2)).toBe(true);
    expect(controller.getState().draft?.rows).toBe((beforeExpand?.rows ?? 0) + 2);
    expect(controller.getState().draft?.rooms.find((r) => r.id === "office-desks")?.y).toBe(
      (officeBefore?.y ?? 0) + 2,
    );

    expect(controller.expand("all", 2)).toBe(true);
    expect(controller.getState().draft?.cols).toBe((beforeExpand?.cols ?? 0) + 11);
    expect(controller.getState().draft?.rows).toBe((beforeExpand?.rows ?? 0) + 6);
    expect(controller.getState().draft?.rooms.find((r) => r.id === "office-desks")).toMatchObject({
      x: (officeBefore?.x ?? 0) + 5,
      y: (officeBefore?.y ?? 0) + 4,
    });

    // Escape cancels and restores savedSpec (null).
    expect(controller.handleKeyDown("Escape")).toBe(true);
    expect(controller.getState().active).toBe(false);
    expect(previewed[previewed.length - 1]).toBeNull();
    expect(ghosts[ghosts.length - 1]).toBeNull();

    // Re-enter with a saved spec, edit, fail save with 4xx (keeps draft!), then succeed.
    const initialSaved = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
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
    const expandedSaved = expandTown(setPathTile(initialSaved, { x: 0, y: 17 }, true), "S", 10);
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
    const expectedReset = resetTownSpec();
    resetSpec.mockResolvedValueOnce(expectedReset);
    expect(await controller.confirmReset()).toBe(true);
    expect(controller.getState().active).toBe(false);
    expect(saveSpec).toHaveBeenCalledTimes(saveCallsBeforeReset);
    expect(resetSpec).toHaveBeenCalledTimes(2);
    expect(savedSpecs[savedSpecs.length - 1]).toEqual(expectedReset);
    expect(savedResetFlags[savedResetFlags.length - 1]).toBe(true);
    expect(expectedReset.rows).toBe(DEFAULT_TOWN_SPEC().rows);
    expect(expectedReset.rows).toBeLessThan(expandedSaved.rows);
  });

  it("places/removes homes, assigns/unassigns bots with duplicate rejection, and enforces the 256-tile cap on expand", async () => {
    const previewed: (TownSpec | null)[] = [];
    const savedSpecs: TownSpec[] = [];
    const saveSpec = vi.fn<(spec: TownSpec) => Promise<TownSpec>>(async (spec) => spec);

    const controller = createMapEditorController({
      saveSpec,
      onPreviewSpec: (spec) => previewed.push(spec),
      onSaved: (spec) => savedSpecs.push(spec),
    });

    controller.enter(null);

    // Place a second home at (1, 16) via the Home room tool.
    controller.setTool({ kind: "place-room", roomType: "home" });
    expect(controller.applyAt({ x: 1, y: 16 }, "click")).toBe(true);
    expect(controller.getState().draft?.rooms.filter((r) => r.type === "home")).toHaveLength(2);

    // Assign synthetic bot-alpha to home-1.
    expect(controller.assignHome("home-1", "bot-synth-alpha")).toBe(true);
    expect(controller.getState().error).toBeNull();
    const afterAssign = controller.getState().draft;
    expect(afterAssign?.rooms.find((r) => r.id === "home-1")).toMatchObject({
      type: "home",
      assignedBotId: "bot-synth-alpha",
    });
    expect(previewed[previewed.length - 1]).toEqual(afterAssign);

    // Assigning the same bot to the second home is rejected with a clear reason without mutating draft.
    expect(controller.assignHome("home-1-16", "bot-synth-alpha")).toBe(false);
    expect(controller.getState().error).toBe("That bot is already assigned to another home");
    expect(controller.getState().draft).toEqual(afterAssign);

    // Unassigning home-1 clears assignedBotId and frees bot-synth-alpha for home-1-16.
    expect(controller.assignHome("home-1", null)).toBe(true);
    expect(controller.getState().error).toBeNull();
    expect(controller.assignHome("home-1-16", "bot-synth-alpha")).toBe(true);
    expect(controller.getState().draft?.rooms.find((r) => r.id === "home-1-16")).toMatchObject({
      type: "home",
      assignedBotId: "bot-synth-alpha",
    });

    // Save persists the assignment.
    expect(await controller.save()).toBe(true);
    expect(savedSpecs[0]?.rooms.find((r) => r.id === "home-1-16")).toMatchObject({
      type: "home",
      assignedBotId: "bot-synth-alpha",
    });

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
  it("renders toolbar, room palette with footprints, tools, live feedback, reset confirm, save errors, Esc cancel, and cleans up on destroy", async () => {
    const doc = new FakeDomDocument();
    const savedState: { current: TownSpec | null } = { current: null };
    const previewed: (TownSpec | null)[] = [];
    const saveSpec = vi.fn<(spec: TownSpec) => Promise<TownSpec>>();
    const resetSpec = vi.fn<() => Promise<TownSpec>>();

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
      // Style element injected once into document.head.
      expect(doc.getElementById("bot-world-map-editor-styles")).not.toBeNull();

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

      // Click Path, Library, and Decor buttons -> aria-pressed tracks active tool.
      const pathBtn = findButton(doc.body, (b) => b.getAttribute("data-tool") === "path", "Path");
      const eraseBtn = findButton(doc.body, (b) => b.getAttribute("data-tool") === "erase", "Erase");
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
      expect(doc.focusedElement).toBe(pathBtn);

      pathBtn.click();
      expect(pathBtn.getAttribute("aria-pressed")).toBe("true");
      expect(eraseBtn.getAttribute("aria-pressed")).toBe("false");

      lampPostBtn.click();
      expect(lampPostBtn.getAttribute("aria-pressed")).toBe("true");
      expect(pathBtn.getAttribute("aria-pressed")).toBe("false");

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
      expect(pathBtn.getAttribute("aria-pressed")).toBe("false");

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

      // Pick W and expand by 5 -> cols 24 -> 29, office shifts from x=1 to x=6, error clears.
      dirButtons.get("W")?.click();
      expect(dirButtons.get("W")?.getAttribute("aria-pressed")).toBe("true");
      expect(dirButtons.get("S")?.getAttribute("aria-pressed")).toBe("false");
      amountInput.setValue("5");
      expect(amountInput.getAttribute("aria-invalid")).toBe("false");
      expandBtn.click();
      expect(errorEl?.hidden).toBe(true);
      expect(metaEl?.textContent).toContain("29×24");
      expect(
        mounted.controller.getState().draft?.rooms.find((r) => r.id === "office-desks"),
      ).toMatchObject({ x: 6, y: 1 });

      // Pick All and expand by 3 -> 29x24 -> 35x30, office shifts from (6, 1) to (9, 4).
      dirButtons.get("all")?.click();
      expect(dirButtons.get("all")?.getAttribute("aria-pressed")).toBe("true");
      amountInput.setValue("3");
      expandBtn.click();
      expect(metaEl?.textContent).toContain("35×30");
      expect(
        mounted.controller.getState().draft?.rooms.find((r) => r.id === "office-desks"),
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

      // Re-open, expand N by 4, confirm reset -> calls resetSpec (not saveSpec), returns to default 24x24 size, exits edit mode.
      toggleBtn.click();
      dirButtons.get("N")?.click();
      amountInput.setValue("4");
      expandBtn.click();
      expect(mounted.controller.getState().draft?.rows).toBe(28);
      expect(
        mounted.controller.getState().draft?.rooms.find((r) => r.id === "office-desks"),
      ).toMatchObject({ x: 1, y: 5 });
      resetBtn.click();
      const saveCallsBeforeReset = saveSpec.mock.calls.length;
      resetSpec.mockResolvedValueOnce(DEFAULT_TOWN_SPEC());
      confirmResetBtn.click();
      await vi.waitFor(() => {
        expect(mounted.isActive()).toBe(false);
      });
      expect(saveSpec).toHaveBeenCalledTimes(saveCallsBeforeReset);
      expect(resetSpec).toHaveBeenCalledTimes(1);
      expect(savedState.current).toEqual(DEFAULT_TOWN_SPEC());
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

  it("renders home assignment dropdowns, enforces unique owners, updates live roster, and surfaces the 256-tile expand cap", async () => {
    const doc = new FakeDomDocument();
    const roster: HomeAssignableBot[] = [
      { id: "bot-synth-b", name: "Synth Beta" },
      { id: "bot-synth-a", name: "Synth Alpha" },
    ];
    const savedState: { current: TownSpec | null } = { current: null };
    const saveSpec = vi.fn<(spec: TownSpec) => Promise<TownSpec>>(async (spec) => spec);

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

      // Default map starts with Home 1 unassigned and sorted synthetic bot options.
      const home1Select = findSelect(
        doc.body,
        (s) => s.getAttribute("data-home-id") === "home-1",
        "Home 1 assignment select",
      );
      capturedSelects.push(home1Select);
      expect(home1Select.value).toBe("");
      expect(home1Select.children.map((opt) => opt.textContent)).toEqual([
        "Unassigned",
        "Synth Alpha",
        "Synth Beta",
      ]);

      // Select Home in the palette and place a second home at (1, 16).
      const homeBtn = findButton(
        doc.body,
        (b) => b.getAttribute("data-room-type") === "home",
        "Home palette button",
      );
      homeBtn.click();
      expect(homeBtn.getAttribute("aria-pressed")).toBe("true");
      expect(mounted.controller.applyAt({ x: 1, y: 16 }, "click")).toBe(true);

      const secondHomeSelect = findSelect(
        doc.body,
        (s) => s.getAttribute("data-home-id") === "home-1-16",
        "Second home assignment select",
      );
      capturedSelects.push(secondHomeSelect);
      expect(secondHomeSelect.value).toBe("");

      // Assign Synth Alpha to Home 1.
      const home1SelectAfterPlace = findSelect(
        doc.body,
        (s) => s.getAttribute("data-home-id") === "home-1",
        "Home 1 select after placing second home",
      );
      home1SelectAfterPlace.selectValue("bot-synth-a");
      expect(
        mounted.controller.getState().draft?.rooms.find((r) => r.id === "home-1"),
      ).toMatchObject({ assignedBotId: "bot-synth-a" });

      // Attempting to also assign Synth Alpha to the second home fails with a clear alert and snaps select back.
      const errorEl = doc.body.findAll((el) => el.getAttribute("role") === "alert")[0];
      const secondHomeSelectRebuilt = findSelect(
        doc.body,
        (s) => s.getAttribute("data-home-id") === "home-1-16",
        "Second home select after Home 1 assigned",
      );
      capturedSelects.push(secondHomeSelectRebuilt);
      expect(
        secondHomeSelectRebuilt.children.some((opt) => opt.textContent === "Synth Alpha (Home 1)"),
      ).toBe(true);

      secondHomeSelectRebuilt.selectValue("bot-synth-a");
      expect(errorEl?.hidden).toBe(false);
      expect(errorEl?.textContent).toBe("That bot is already assigned to another home");
      expect(secondHomeSelectRebuilt.value).toBe("");
      expect(
        mounted.controller.getState().draft?.rooms.find((r) => r.id === "home-1-16"),
      ).not.toHaveProperty("assignedBotId");

      // Assigning Synth Beta succeeds and clears the error; syncRoster adds a newly joined synthetic bot.
      secondHomeSelectRebuilt.selectValue("bot-synth-b");
      expect(errorEl?.hidden).toBe(true);
      expect(
        mounted.controller.getState().draft?.rooms.find((r) => r.id === "home-1-16"),
      ).toMatchObject({ assignedBotId: "bot-synth-b" });

      mounted.syncRoster([
        ...roster,
        { id: "bot-synth-c", name: "Synth Gamma" },
      ]);
      const home1AfterSync = findSelect(
        doc.body,
        (s) => s.getAttribute("data-home-id") === "home-1",
        "Home 1 select after syncRoster",
      );
      capturedSelects.push(home1AfterSync);
      expect(home1AfterSync.children.some((opt) => opt.textContent === "Synth Gamma")).toBe(true);

      // Unassigning Home 1 clears assignedBotId.
      home1AfterSync.selectValue("");
      expect(
        mounted.controller.getState().draft?.rooms.find((r) => r.id === "home-1"),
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

      // Save persists the remaining home assignment.
      const saveBtn = findButton(doc.body, (b) => b.getAttribute("data-action") === "save", "Save");
      saveBtn.click();
      await vi.waitFor(() => {
        expect(mounted.isActive()).toBe(false);
      });
      expect(savedState.current?.rooms.find((r) => r.id === "home-1-16")).toMatchObject({
        assignedBotId: "bot-synth-b",
      });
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
    const saveSpec = vi.fn<(spec: TownSpec) => Promise<TownSpec>>(async (spec) => spec);
    const resetSpec = vi.fn<() => Promise<TownSpec>>(async () => DEFAULT_TOWN_SPEC());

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
});
