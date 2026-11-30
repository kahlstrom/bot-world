/** Deterministic 32-bit FNV-1a hash of a string. */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Claims the first unoccupied slot from `slots` for `id` using FNV-1a linear probing.
 * Marks the chosen slot's key in `occupied` and returns the slot, or `null` if all slots are taken.
 */
export function claimStableHashSlot<T, K = T>(
  id: string,
  slots: readonly T[],
  occupied: Set<K>,
  keyOf: (slot: T) => K,
): T | null {
  if (slots.length === 0) {
    return null;
  }
  const start = fnv1a32(id) % slots.length;
  for (let offset = 0; offset < slots.length; offset += 1) {
    const candidate = slots[(start + offset) % slots.length];
    if (candidate !== undefined) {
      const key = keyOf(candidate);
      if (!occupied.has(key)) {
        occupied.add(key);
        return candidate;
      }
    }
  }
  return null;
}
