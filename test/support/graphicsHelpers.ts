import type { Graphics } from "pixi.js";

/** Collects every fill RGB color recorded on a Pixi `Graphics` context. */
export function fillColorsOf(graphics: Graphics): number[] {
  const colors: number[] = [];
  for (const inst of graphics.context.instructions) {
    if (inst.action === "fill") {
      colors.push(inst.data.style.color);
    }
  }
  return colors;
}

/** Collects every stroke RGB color recorded on a Pixi `Graphics` context. */
export function strokeColorsOf(graphics: Graphics): number[] {
  const colors: number[] = [];
  for (const inst of graphics.context.instructions) {
    if (inst.action === "stroke") {
      colors.push(inst.data.style.color);
    }
  }
  return colors;
}
