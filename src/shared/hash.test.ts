import { describe, expect, it } from "vitest";
import { claimStableHashSlot, fnv1a32 } from "./hash.ts";

describe("fnv1a32", () => {
  it("matches pinned 32-bit FNV-1a vectors bit-for-bit", () => {
    expect(fnv1a32("")).toBe(0x811c9dc5);
    expect(fnv1a32("bot-alpha")).toBe(2413646655);
    expect(fnv1a32("00000000-0000-4000-8000-000000000002")).toBe(3463461903);
  });
});

describe("claimStableHashSlot", () => {
  it("claims slots by FNV-1a hash with linear probe wrapping and returns null when empty or full", () => {
    const emptyOccupied = new Set<string>();
    expect(claimStableHashSlot("bot-a", [], emptyOccupied, (slot: string) => slot)).toBeNull();
    expect(emptyOccupied.size).toBe(0);

    const slots = [
      { id: "slot-0" },
      { id: "slot-1" },
      { id: "slot-2" },
    ] as const;
    const occupied = new Set<string>();

    const first = claimStableHashSlot("bot-alpha", slots, occupied, (slot) => slot.id);
    const expectedIndex = fnv1a32("bot-alpha") % slots.length;
    const expectedFirst = slots[expectedIndex];
    expect(first).toEqual(expectedFirst);
    expect(expectedFirst !== undefined && occupied.has(expectedFirst.id)).toBe(true);

    // Probing a second time with the same id skips the occupied slot and wraps linearly.
    const second = claimStableHashSlot("bot-alpha", slots, occupied, (slot) => slot.id);
    const secondIndex = (expectedIndex + 1) % slots.length;
    expect(second).toEqual(slots[secondIndex]);

    const third = claimStableHashSlot("bot-alpha", slots, occupied, (slot) => slot.id);
    const thirdIndex = (expectedIndex + 2) % slots.length;
    expect(third).toEqual(slots[thirdIndex]);

    // All slots occupied -> returns null without mutating occupied further.
    expect(claimStableHashSlot("bot-beta", slots, occupied, (slot) => slot.id)).toBeNull();
    expect(occupied.size).toBe(3);
  });
});
