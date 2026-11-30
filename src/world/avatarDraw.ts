import { Container, Graphics } from "pixi.js";
import type {
  AvatarAppearance,
  AvatarBuild,
  AvatarRace,
  AvatarSex,
} from "../shared/avatar.ts";
import { AVATAR_SPRITE_HEIGHT_SCALE } from "./avatarArtSpec.ts";
import {
  AVATAR_BOOT_COLOR,
  AVATAR_CLOTHING_PALETTE,
  AVATAR_HAIR_PALETTE,
  AVATAR_OUTLINE_COLOR,
  AVATAR_SHADOW_COLOR,
  AVATAR_SKIN_PALETTE,
} from "./theme.ts";

interface RaceProportions {
  readonly heightScale: number;
  readonly widthScale: number;
  readonly headScale: number;
}

interface SexSilhouette {
  readonly shoulderScale: number;
  readonly hemScale: number;
}

const AVATAR_FOOT_Y_RATIO = 0.88;

const BUILD_WIDTH_SCALE: Readonly<Record<AvatarBuild, number>> = {
  slim: 0.8,
  medium: 1.0,
  stocky: 1.24,
};

const RACE_PROPORTIONS: Readonly<Record<AvatarRace, RaceProportions>> = {
  human: { heightScale: 1.0, widthScale: 1.0, headScale: 0.41 },
  "dark-elf": { heightScale: 1.04, widthScale: 0.94, headScale: 0.4 },
  dwarf: { heightScale: 0.84, widthScale: 1.24, headScale: 0.43 },
};

const SEX_SILHOUETTE: Readonly<Record<AvatarSex, SexSilhouette>> = {
  male: { shoulderScale: 1.05, hemScale: 0.96 },
  female: { shoulderScale: 0.94, hemScale: 1.12 },
};

/** Screen-space bounds shared by procedural and pixel-sprite avatars for cue and hit-area layout. */
export interface AvatarVisualMetrics {
  readonly footY: number;
  readonly topY: number;
  readonly bottomY: number;
  readonly halfWidth: number;
  readonly outerExtent: number;
}

/** Screen-space radius and font size for a state badge ("!" or "z"). */
interface BadgeSizing {
  readonly radius: number;
  readonly fontSize: number;
}

/** Marker-local screen geometry for a state badge ("!" or "z") around an avatar. */
interface AvatarBadgeGeometry extends BadgeSizing {
  readonly x: number;
  readonly y: number;
}

/** Computes radius and font size for a state badge at the given marker or legend scale. */
export function computeBadgeSizing(radius: number): BadgeSizing {
  return {
    radius: Math.max(3.5, Math.min(9, Math.round(radius * 0.45))),
    fontSize: Math.max(7, Math.min(13, Math.round(radius * 0.65))),
  };
}

/** Computes marker-local position and sizing for an avatar's state badge. */
export function computeAvatarBadgeGeometry(
  metrics: AvatarVisualMetrics,
  radius: number,
): AvatarBadgeGeometry {
  const sizing = computeBadgeSizing(radius);
  return {
    x: Math.round(Math.max(radius * 0.8, metrics.halfWidth + 1)),
    y: Math.round(Math.min(-radius * 0.8, metrics.topY + 1)),
    radius: sizing.radius,
    fontSize: sizing.fontSize,
  };
}

/** Screen-space dimensions for a procedural avatar centered on a tile origin `(0, 0)`. */
interface AvatarMetrics extends AvatarVisualMetrics {
  readonly neckY: number;
  readonly torsoWidth: number;
  readonly torsoHeight: number;
  readonly shoulderHalfW: number;
  readonly hemHalfW: number;
  readonly headRadius: number;
  readonly headCenterY: number;
  readonly shadowRy: number;
}

/** Tile-relative Y coordinate where an avatar's feet rest on the diamond tile. */
export function avatarFootY(radius: number): number {
  return radius * AVATAR_FOOT_Y_RATIO;
}

/** Vertical radius of the ground shadow ellipse beneath an avatar's feet. */
export function avatarShadowRy(radius: number): number {
  return Math.max(2, radius * 0.24);
}

/** Draws the soft ground shadow ellipse beneath an avatar's feet. */
export function drawAvatarShadow(
  graphics: Graphics,
  footY: number,
  rx: number,
  ry: number,
): void {
  graphics
    .clear()
    .ellipse(0, footY + 0.5, rx, ry)
    .fill({ color: AVATAR_SHADOW_COLOR, alpha: 0.4 });
}

/** Persistent back-to-front Pixi `Graphics` layers for one procedural bot avatar. */
export interface AvatarLayerNodes {
  readonly root: Container;
  readonly shadow: Graphics;
  readonly body: Graphics;
  readonly ears: Graphics;
  readonly head: Graphics;
  readonly hair: Graphics;
  readonly beard: Graphics;
}

/** Returns true when two `AvatarAppearance` values match on all seven fields. */
export function appearancesEqual(a: AvatarAppearance, b: AvatarAppearance): boolean {
  return (
    a.race === b.race &&
    a.sex === b.sex &&
    a.height === b.height &&
    a.build === b.build &&
    a.hair === b.hair &&
    a.skin === b.skin &&
    a.clothing === b.clothing
  );
}

/** Computes deterministic avatar proportions from appearance fields and marker scale `radius`. */
function computeAvatarMetrics(
  appearance: AvatarAppearance,
  radius: number,
): AvatarMetrics {
  const heightScale = AVATAR_SPRITE_HEIGHT_SCALE[appearance.height];
  const buildScale = BUILD_WIDTH_SCALE[appearance.build];
  const raceProps = RACE_PROPORTIONS[appearance.race];
  const sexProps = SEX_SILHOUETTE[appearance.sex];

  const footY = avatarFootY(radius);
  const torsoHeight = radius * 0.95 * heightScale * raceProps.heightScale;
  const torsoWidth = radius * 1.1 * buildScale * raceProps.widthScale;
  const shoulderHalfW = (torsoWidth / 2) * sexProps.shoulderScale;
  const hemHalfW = (torsoWidth / 2) * sexProps.hemScale;
  const neckY = footY - torsoHeight;
  const headRadius = radius * raceProps.headScale * (0.94 + 0.06 * heightScale);
  const headCenterY = neckY - headRadius * 0.72;
  const shadowRy = avatarShadowRy(radius);
  const hairHalfW = headRadius * (appearance.sex === "female" ? 1.15 : 1.08);
  const earTipX = appearance.race === "dark-elf" ? headRadius * 2.38 : 0;
  const beardHalfW = appearance.race === "dwarf" ? headRadius * 1.08 : 0;
  const halfWidth = Math.max(shoulderHalfW, hemHalfW, hairHalfW, earTipX, beardHalfW);
  const topY = headCenterY - headRadius * 1.18;
  const bottomY = footY + shadowRy;
  const outerExtent = Math.max(halfWidth, Math.abs(topY), Math.abs(bottomY));

  return {
    footY,
    neckY,
    torsoWidth,
    torsoHeight,
    shoulderHalfW,
    hemHalfW,
    headRadius,
    headCenterY,
    shadowRy,
    topY,
    bottomY,
    halfWidth,
    outerExtent,
  };
}

/** Creates the reusable back-to-front Pixi `Graphics` layers for one procedural avatar. */
export function createAvatarLayers(): AvatarLayerNodes {
  const root = new Container({ label: "avatar" });
  const shadow = new Graphics({ label: "shadow" });
  const body = new Graphics({ label: "body" });
  const ears = new Graphics({ label: "ears" });
  const head = new Graphics({ label: "head" });
  const hair = new Graphics({ label: "hair" });
  const beard = new Graphics({ label: "beard" });

  root.addChild(shadow, body, ears, head, hair, beard);
  return { root, shadow, body, ears, head, hair, beard };
}

function avatarOutlineWidth(radius: number): number {
  return Math.max(1.0, Math.min(1.8, radius * 0.065));
}

function drawBodyLayer(
  graphics: Graphics,
  metrics: AvatarMetrics,
  clothingColor: number,
  radius: number,
  outlineWidth: number,
): void {
  const { footY, neckY, torsoHeight, shoulderHalfW, hemHalfW } = metrics;
  const detailStroke = Math.max(0.85, outlineWidth * 0.8);
  const bootHeight = Math.max(1.6, radius * 0.19);
  const bootWidth = Math.max(1.8, hemHalfW * 0.36);
  const bootOffsetX = hemHalfW * 0.44;
  const tunicBottomY = footY - bootHeight * 0.55;
  const shoulderDrop = Math.min(radius * 0.2, torsoHeight * 0.18);

  graphics
    .ellipse(-bootOffsetX, footY - bootHeight * 0.35, bootWidth, bootHeight * 0.65)
    .fill(AVATAR_BOOT_COLOR)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: detailStroke })
    .ellipse(bootOffsetX, footY - bootHeight * 0.35, bootWidth, bootHeight * 0.65)
    .fill(AVATAR_BOOT_COLOR)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: detailStroke });

  graphics
    .poly([
      -shoulderHalfW,
      neckY + shoulderDrop,
      0,
      neckY,
      shoulderHalfW,
      neckY + shoulderDrop,
      hemHalfW,
      tunicBottomY,
      -hemHalfW,
      tunicBottomY,
    ])
    .fill(clothingColor)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: outlineWidth });

  const beltY = neckY + torsoHeight * 0.62;
  const beltHalfW = shoulderHalfW + (hemHalfW - shoulderHalfW) * 0.62;
  graphics
    .moveTo(-beltHalfW + 0.6, beltY)
    .lineTo(beltHalfW - 0.6, beltY)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: detailStroke, alpha: 0.4 });
}

function drawHeadLayer(
  graphics: Graphics,
  metrics: AvatarMetrics,
  skinColor: number,
  outlineWidth: number,
): void {
  const { headCenterY, headRadius } = metrics;
  const eyeOffsetX = headRadius * 0.34;
  const eyeY = headCenterY + headRadius * 0.04;
  const eyeRadius = Math.max(0.7, headRadius * 0.14);

  graphics
    .circle(0, headCenterY, headRadius)
    .fill(skinColor)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: outlineWidth })
    .circle(-eyeOffsetX, eyeY, eyeRadius)
    .fill(AVATAR_OUTLINE_COLOR)
    .circle(eyeOffsetX, eyeY, eyeRadius)
    .fill(AVATAR_OUTLINE_COLOR);
}

function drawHairLayer(
  graphics: Graphics,
  metrics: AvatarMetrics,
  sex: AvatarSex,
  hairColor: number,
  outlineWidth: number,
): void {
  const { headCenterY, headRadius, neckY, torsoHeight } = metrics;
  const crownTopY = headCenterY - headRadius * 1.18;
  const crownUpperY = headCenterY - headRadius * 0.88;
  const browY = headCenterY - headRadius * 0.32;
  const templeY = headCenterY - headRadius * 0.06;

  switch (sex) {
    case "male": {
      const capHalfW = headRadius * 1.08;
      const upperHalfW = headRadius * 0.82;
      graphics
        .poly([
          -capHalfW,
          templeY,
          -upperHalfW,
          crownUpperY,
          0,
          crownTopY,
          upperHalfW,
          crownUpperY,
          capHalfW,
          templeY,
          headRadius * 0.52,
          browY,
          0,
          browY - headRadius * 0.1,
          -headRadius * 0.52,
          browY,
        ])
        .fill(hairColor)
        .stroke({ color: AVATAR_OUTLINE_COLOR, width: outlineWidth });
      return;
    }
    case "female": {
      const outerHalfW = headRadius * 1.15;
      const upperHalfW = headRadius * 0.9;
      const innerCheekX = headRadius * 0.78;
      const lockBottomY = neckY + torsoHeight * 0.22;
      graphics
        .poly([
          -outerHalfW,
          lockBottomY,
          -outerHalfW,
          templeY,
          -upperHalfW,
          crownUpperY,
          0,
          crownTopY,
          upperHalfW,
          crownUpperY,
          outerHalfW,
          templeY,
          outerHalfW,
          lockBottomY,
          innerCheekX,
          lockBottomY - headRadius * 0.18,
          headRadius * 0.85,
          browY,
          0,
          browY - headRadius * 0.14,
          -headRadius * 0.85,
          browY,
          -innerCheekX,
          lockBottomY - headRadius * 0.18,
        ])
        .fill(hairColor)
        .stroke({ color: AVATAR_OUTLINE_COLOR, width: outlineWidth });
      return;
    }
    default: {
      const unreachable: never = sex;
      throw new Error(`Unhandled avatar sex: ${String(unreachable)}`);
    }
  }
}

function drawDarkElfEars(
  graphics: Graphics,
  metrics: AvatarMetrics,
  skinColor: number,
  outlineWidth: number,
): void {
  const { headCenterY, headRadius } = metrics;
  const baseX = headRadius * 0.76;
  const tipX = headRadius * 2.38;
  const topBaseY = headCenterY - headRadius * 0.38;
  const bottomBaseY = headCenterY + headRadius * 0.34;
  const tipY = headCenterY - headRadius * 0.74;
  const creaseStartX = headRadius * 0.92;
  const creaseStartY = headCenterY - headRadius * 0.02;
  const creaseEndX = headRadius * 1.9;
  const creaseEndY = headCenterY - headRadius * 0.46;
  const detailStroke = Math.max(0.8, outlineWidth * 0.75);

  graphics
    .poly([-baseX, topBaseY, -tipX, tipY, -baseX, bottomBaseY])
    .fill(skinColor)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: outlineWidth })
    .poly([baseX, topBaseY, tipX, tipY, baseX, bottomBaseY])
    .fill(skinColor)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: outlineWidth })
    .moveTo(-creaseStartX, creaseStartY)
    .lineTo(-creaseEndX, creaseEndY)
    .moveTo(creaseStartX, creaseStartY)
    .lineTo(creaseEndX, creaseEndY)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: detailStroke, alpha: 0.38 });
}

function drawDwarfBeard(
  graphics: Graphics,
  metrics: AvatarMetrics,
  hairColor: number,
  outlineWidth: number,
): void {
  const { headCenterY, headRadius } = metrics;
  const cheekX = headRadius * 1.08;
  const cheekY = headCenterY + headRadius * 0.14;
  const mustacheY = headCenterY + headRadius * 0.28;
  const midX = headRadius * 0.96;
  const midY = headCenterY + headRadius * 1.38;
  const tipY = headCenterY + headRadius * 2.02;
  const strandX = headRadius * 0.36;
  const strandTopY = headCenterY + headRadius * 0.56;
  const strandBottomY = headCenterY + headRadius * 1.56;
  const detailStroke = Math.max(0.8, outlineWidth * 0.75);

  graphics
    .poly([
      -cheekX,
      cheekY,
      0,
      mustacheY,
      cheekX,
      cheekY,
      midX,
      midY,
      0,
      tipY,
      -midX,
      midY,
    ])
    .fill(hairColor)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: outlineWidth })
    .moveTo(-strandX, strandTopY)
    .lineTo(-strandX * 0.7, strandBottomY)
    .moveTo(strandX, strandTopY)
    .lineTo(strandX * 0.7, strandBottomY)
    .stroke({ color: AVATAR_OUTLINE_COLOR, width: detailStroke, alpha: 0.3 });
}

/**
 * Redraws a procedural Pixi placeholder avatar in place across its persistent layers
 * and returns the resulting metrics for placing state cues around it.
 */
export function drawAvatar(
  layers: AvatarLayerNodes,
  appearance: AvatarAppearance,
  radius: number,
): AvatarMetrics {
  const metrics = computeAvatarMetrics(appearance, radius);
  const outlineWidth = avatarOutlineWidth(radius);
  const skinColor = AVATAR_SKIN_PALETTE[appearance.skin];
  const hairColor = AVATAR_HAIR_PALETTE[appearance.hair];
  const clothingColor = AVATAR_CLOTHING_PALETTE[appearance.clothing];

  layers.body.clear();
  layers.ears.clear();
  layers.head.clear();
  layers.hair.clear();
  layers.beard.clear();

  drawAvatarShadow(layers.shadow, metrics.footY, metrics.torsoWidth * 0.58, metrics.shadowRy);

  drawBodyLayer(layers.body, metrics, clothingColor, radius, outlineWidth);
  drawHeadLayer(layers.head, metrics, skinColor, outlineWidth);
  drawHairLayer(layers.hair, metrics, appearance.sex, hairColor, outlineWidth);

  switch (appearance.race) {
    case "dark-elf":
      drawDarkElfEars(layers.ears, metrics, skinColor, outlineWidth);
      break;
    case "dwarf":
      drawDwarfBeard(layers.beard, metrics, hairColor, outlineWidth);
      break;
    case "human":
      break;
    default: {
      const unreachable: never = appearance.race;
      throw new Error(`Unhandled avatar race: ${String(unreachable)}`);
    }
  }

  return metrics;
}
