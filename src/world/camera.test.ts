import { describe, expect, it } from "vitest";
import { buildFullCatalogTownMap } from "../../test/support/townFixtures.ts";
import {
  DEFAULT_CAMERA_STATE,
  applyCameraToProjection,
  camerasEqual,
  clampCameraPan,
  clampZoom,
  computeGridWorldBounds,
  computeMapViewport,
  panCameraBy,
  pickTileAtScreen,
  pickTileEdgeAtScreen,
  rebaseCameraOnResize,
  screenToTile as cameraScreenToTile,
  screenToWorld,
  wheelZoomFactor,
  worldToScreen,
  zoomCameraAtPoint,
  type CameraState,
} from "./camera.ts";
import {
  computeViewportEdgePadding,
  fitGridProjection,
  screenToTile,
  tileDiamondPoints,
  tileToScreen,
} from "./grid.ts";
import { DEFAULT_TOWN_MAP } from "./townMap.ts";

function expectedWholeMapFitZoom(
  worldBounds: ReturnType<typeof computeGridWorldBounds>,
  size: { readonly width: number; readonly height: number },
): number {
  const padX = computeViewportEdgePadding(size.width);
  const padY = computeViewportEdgePadding(size.height);
  const availW = Math.max(1, size.width - padX * 2);
  const availH = Math.max(1, size.height - padY * 2);
  const worldW = Math.max(1, worldBounds.maxX - worldBounds.minX);
  const worldH = Math.max(1, worldBounds.maxY - worldBounds.minY);
  return Math.max(0.05, Math.min(1, availW / worldW, availH / worldH));
}

describe("camera pure helpers", () => {
  const cols = DEFAULT_TOWN_MAP.cols;
  const rows = DEFAULT_TOWN_MAP.rows;
  const viewport = { width: 1440, height: 900 } as const;
  const baseProjection = fitGridProjection(cols, rows, viewport.width, viewport.height);
  const bounds = computeGridWorldBounds(cols, rows, baseProjection);

  it("clamps zoom to [min, max] and handles non-finite inputs", () => {
    expect(clampZoom(1, 0.75)).toBe(1);
    expect(clampZoom(0.75, 0.75)).toBe(0.75);
    expect(clampZoom(3, 0.75)).toBe(3);
    expect(clampZoom(0.1, 0.75)).toBe(0.75);
    expect(clampZoom(-2, 0.75)).toBe(0.75);
    expect(clampZoom(0.5, 1)).toBe(1);
    expect(clampZoom(0.01, 0.05)).toBe(0.05);
    expect(clampZoom(8, 0.75)).toBe(3);
    expect(clampZoom(Number.NaN, 0.75)).toBe(1);
    expect(clampZoom(Number.POSITIVE_INFINITY, 0.75)).toBe(1);
  });

  it("round-trips screenToWorld and worldToScreen and matches applyCameraToProjection", () => {
    const camera: CameraState = { zoom: 1.85, panX: -240, panY: 115 };
    const worldPoint = { x: 512.5, y: 340.25 };
    const screenPoint = worldToScreen(worldPoint, camera);

    expect(screenToWorld(screenPoint, camera).x).toBeCloseTo(worldPoint.x, 8);
    expect(screenToWorld(screenPoint, camera).y).toBeCloseTo(worldPoint.y, 8);

    const viewProjection = applyCameraToProjection(baseProjection, camera);
    const sampleTile = { x: 12, y: 7 };
    const viaProjection = tileToScreen(sampleTile, viewProjection);
    const viaTransform = worldToScreen(tileToScreen(sampleTile, baseProjection), camera);
    expect(viaProjection.x).toBeCloseTo(viaTransform.x, 8);
    expect(viaProjection.y).toBeCloseTo(viaTransform.y, 8);
  });

  it("keeps the fitted default camera unchanged under clampCameraPan and clamps extreme pans on screen", () => {
    const clampedDefault = clampCameraPan(DEFAULT_CAMERA_STATE, bounds, viewport);
    expect(camerasEqual(clampedDefault, DEFAULT_CAMERA_STATE)).toBe(true);

    // Zoomed in (2.5x): map stays covering the viewport even after huge pan attempts.
    const zoomedIn: CameraState = { zoom: 2.5, panX: 0, panY: 0 };
    const farPositive = panCameraBy(zoomedIn, 50_000, 50_000, bounds, viewport);
    expect(bounds.minX * farPositive.zoom + farPositive.panX).toBeLessThanOrEqual(40);
    expect(bounds.minY * farPositive.zoom + farPositive.panY).toBeLessThanOrEqual(40);

    const farNegative = panCameraBy(zoomedIn, -50_000, -50_000, bounds, viewport);
    expect(bounds.maxX * farNegative.zoom + farNegative.panX).toBeGreaterThanOrEqual(
      viewport.width - 40,
    );
    expect(bounds.maxY * farNegative.zoom + farNegative.panY).toBeGreaterThanOrEqual(
      viewport.height - 40,
    );

    // Zoomed out past whole-map fit clamps back to fit and keeps the entire map inside the viewport after huge pan attempts.
    const zoomedOut: CameraState = { zoom: 0.5, panX: 0, panY: 0 };
    const expectedMinZoom = expectedWholeMapFitZoom(bounds, viewport);
    for (const [dx, dy] of [
      [50_000, 50_000],
      [-50_000, -50_000],
    ] as const) {
      const clamped = panCameraBy(zoomedOut, dx, dy, bounds, viewport);
      expect(clamped.zoom).toBeCloseTo(expectedMinZoom, 6);
      expect(bounds.minX * clamped.zoom + clamped.panX).toBeGreaterThanOrEqual(0);
      expect(bounds.maxX * clamped.zoom + clamped.panX).toBeLessThanOrEqual(viewport.width);
      expect(bounds.minY * clamped.zoom + clamped.panY).toBeGreaterThanOrEqual(0);
      expect(bounds.maxY * clamped.zoom + clamped.panY).toBeLessThanOrEqual(viewport.height);
    }
  });

  it("zooms about the cursor, pinning the underlying world point and clamping at bounds", () => {
    const cursor = { x: 920, y: 410 };
    const worldBefore = screenToWorld(cursor, DEFAULT_CAMERA_STATE);

    const zoomed = zoomCameraAtPoint(DEFAULT_CAMERA_STATE, 2, cursor, bounds, viewport);
    expect(zoomed.zoom).toBe(2);
    const screenAfter = worldToScreen(worldBefore, zoomed);
    expect(screenAfter.x).toBeCloseTo(cursor.x, 6);
    expect(screenAfter.y).toBeCloseTo(cursor.y, 6);

    // Further zooming past max clamps at 3x without drifting on repeated zoom-in events.
    const atMax = zoomCameraAtPoint(zoomed, 4, cursor, bounds, viewport);
    expect(atMax.zoom).toBe(3);
    const repeatedMax = zoomCameraAtPoint(atMax, 2, cursor, bounds, viewport);
    expect(repeatedMax).toEqual(atMax);

    // Zooming far out clamps at whole-map fit (1x when the default map already fits the viewport).
    const atMin = zoomCameraAtPoint(DEFAULT_CAMERA_STATE, 0.1, cursor, bounds, viewport);
    expect(atMin.zoom).toBeCloseTo(expectedWholeMapFitZoom(bounds, viewport), 6);
    expect(atMin.zoom).toBe(1);
    const repeatedMin = zoomCameraAtPoint(atMin, 0.5, cursor, bounds, viewport);
    expect(repeatedMin).toEqual(atMin);
  });

  it("maps wheel deltaY and trackpad pinch (ctrlKey wheel) to smooth multiplicative zoom factors", () => {
    expect(wheelZoomFactor(0)).toBe(1);
    expect(wheelZoomFactor(0, true)).toBe(1);
    expect(wheelZoomFactor(Number.NaN)).toBe(1);
    expect(wheelZoomFactor(Number.NaN, true)).toBe(1);
    expect(wheelZoomFactor(-100)).toBeGreaterThan(1);
    expect(wheelZoomFactor(100)).toBeLessThan(1);
    expect(wheelZoomFactor(-100) * wheelZoomFactor(100)).toBeCloseTo(1, 8);
    expect(wheelZoomFactor(-10_000)).toBeCloseTo(wheelZoomFactor(-300), 8);

    // Trackpad pinch (ctrlKey: true) zooms around the cursor with higher sensitivity for small deltas.
    const pinchIn = wheelZoomFactor(-12, true);
    const pinchOut = wheelZoomFactor(12, true);
    expect(pinchIn).toBeGreaterThan(wheelZoomFactor(-12, false));
    expect(pinchOut).toBeLessThan(wheelZoomFactor(12, false));
    expect(pinchIn * pinchOut).toBeCloseTo(1, 8);
    expect(wheelZoomFactor(-10_000, true)).toBeCloseTo(wheelZoomFactor(-100, true), 8);

    const cursor = { x: 840, y: 380 };
    const worldBefore = screenToWorld(cursor, DEFAULT_CAMERA_STATE);
    const afterPinch = zoomCameraAtPoint(DEFAULT_CAMERA_STATE, pinchIn, cursor, bounds, viewport);
    expect(afterPinch.zoom).toBeCloseTo(pinchIn, 8);
    const screenAfter = worldToScreen(worldBefore, afterPinch);
    expect(screenAfter.x).toBeCloseTo(cursor.x, 6);
    expect(screenAfter.y).toBeCloseTo(cursor.y, 6);
  });

  it("keeps default camera exact on resize and preserves relative zoom and centered tile when zoomed/panned", () => {
    const nextViewport = { width: 960, height: 640 } as const;
    const nextBase = fitGridProjection(cols, rows, nextViewport.width, nextViewport.height);
    const nextBounds = computeGridWorldBounds(cols, rows, nextBase);

    const resizedDefault = rebaseCameraOnResize({
      camera: DEFAULT_CAMERA_STATE,
      previousBaseProjection: baseProjection,
      nextBaseProjection: nextBase,
      previousViewport: viewport,
      nextViewport,
      nextBounds,
    });
    expect(resizedDefault).toEqual(DEFAULT_CAMERA_STATE);

    // Zoom in toward the park area, then resize and confirm zoom and center tile stay sensible.
    const parkFocus = tileToScreen({ x: 17, y: 5 }, baseProjection);
    const zoomed = zoomCameraAtPoint(DEFAULT_CAMERA_STATE, 2.2, parkFocus, bounds, viewport);
    const prevCenterTile = screenToTile(
      { x: viewport.width / 2, y: viewport.height / 2 },
      applyCameraToProjection(baseProjection, zoomed),
    );

    const rebased = rebaseCameraOnResize({
      camera: zoomed,
      previousBaseProjection: baseProjection,
      nextBaseProjection: nextBase,
      previousViewport: viewport,
      nextViewport,
      nextBounds,
    });
    expect(rebased.zoom).toBeCloseTo(zoomed.zoom, 6);

    const nextCenterTile = screenToTile(
      { x: nextViewport.width / 2, y: nextViewport.height / 2 },
      applyCameraToProjection(nextBase, rebased),
    );
    expect(nextCenterTile.x).toBeCloseTo(prevCenterTile.x, 1);
    expect(nextCenterTile.y).toBeCloseTo(prevCenterTile.y, 1);
  });

  const TEST_VIEWPORTS = [
    { width: 1440, height: 900 },
    { width: 960, height: 640 },
  ] as const;

  function fitMapAtViewport(
    mapCols: number,
    mapRows: number,
    size: { readonly width: number; readonly height: number },
  ) {
    const fitted = fitGridProjection(mapCols, mapRows, size.width, size.height);
    const fittedBounds = computeGridWorldBounds(mapCols, mapRows, fitted);
    return { fitted, fittedBounds, expectedFitZoom: expectedWholeMapFitZoom(fittedBounds, size) };
  }

  function assertFittedBoundsInViewport(
    mapCols: number,
    mapRows: number,
    size: { readonly width: number; readonly height: number },
  ) {
    const { fitted, fittedBounds } = fitMapAtViewport(mapCols, mapRows, size);

    expect(fittedBounds.minX).toBeGreaterThanOrEqual(0);
    expect(fittedBounds.maxX).toBeLessThanOrEqual(size.width);
    expect(fittedBounds.minY).toBeGreaterThanOrEqual(0);
    expect(fittedBounds.maxY).toBeLessThanOrEqual(size.height);

    return { fitted, fittedBounds };
  }

  function assertTileInViewport(
    tile: { readonly x: number; readonly y: number },
    fitted: ReturnType<typeof fitGridProjection>,
    size: { readonly width: number; readonly height: number },
    fittedBounds?: ReturnType<typeof computeGridWorldBounds>,
  ): void {
    for (const corner of tileDiamondPoints(tile, fitted)) {
      if (fittedBounds !== undefined) {
        expect(corner.x).toBeGreaterThanOrEqual(fittedBounds.minX - 1e-6);
        expect(corner.x).toBeLessThanOrEqual(fittedBounds.maxX + 1e-6);
        expect(corner.y).toBeGreaterThanOrEqual(fittedBounds.minY - 1e-6);
        expect(corner.y).toBeLessThanOrEqual(fittedBounds.maxY + 1e-6);
      }
      expect(corner.x).toBeGreaterThanOrEqual(0);
      expect(corner.x).toBeLessThanOrEqual(size.width);
      expect(corner.y).toBeGreaterThanOrEqual(0);
      expect(corner.y).toBeLessThanOrEqual(size.height);
    }
  }

  it("fits the 24x24 default map directly and supports whole-map fit zoom and panning on larger multi-home maps", () => {
    expect(cols).toBe(24);
    expect(rows).toBe(24);

    // The 24x24 default map fits completely at default zoom on both viewports.
    for (const size of TEST_VIEWPORTS) {
      const fullDefault = assertFittedBoundsInViewport(cols, rows, size);
      for (const tile of [
        { x: 0, y: 0 },
        { x: 23, y: 0 },
        { x: 0, y: 23 },
        { x: 23, y: 23 },
      ] as const) {
        assertTileInViewport(tile, fullDefault.fitted, size, fullDefault.fittedBounds);
      }
    }

    // On a larger 29x55 multi-home map at 960x640 (tileHeight floored at 12 px), whole-map fit zoom frames every tile.
    const tallMap = buildFullCatalogTownMap(8);
    const tallBaseProj = fitGridProjection(tallMap.cols, tallMap.rows, viewport.width, viewport.height);
    const tallBounds = computeGridWorldBounds(tallMap.cols, tallMap.rows, tallBaseProj);
    const smallViewport = TEST_VIEWPORTS[1];
    const smallFit = fitMapAtViewport(tallMap.cols, tallMap.rows, smallViewport);
    const smallZoomedOut = zoomCameraAtPoint(
      DEFAULT_CAMERA_STATE,
      0.05,
      { x: smallViewport.width / 2, y: smallViewport.height / 2 },
      smallFit.fittedBounds,
      smallViewport,
    );
    expect(smallZoomedOut.zoom).toBeCloseTo(smallFit.expectedFitZoom, 6);
    const smallFittedProj = applyCameraToProjection(smallFit.fitted, smallZoomedOut);
    for (let y = 19; y < tallMap.rows; y += 1) {
      for (const x of [0, 3, 9, 15, 20, 26, 28]) {
        assertTileInViewport({ x, y }, smallFittedProj, smallViewport);
      }
    }

    // Zooming onto a residential row pins the tile under the cursor; panning stays clamped on screen.
    const southRowAnchor = tileToScreen({ x: 9, y: tallMap.rows - 4 }, tallBaseProj);
    const zoomedSouthRow = zoomCameraAtPoint(
      DEFAULT_CAMERA_STATE,
      2.2,
      southRowAnchor,
      tallBounds,
      viewport,
    );
    const southRowAfter = worldToScreen(southRowAnchor, zoomedSouthRow);
    expect(southRowAfter.x).toBeCloseTo(southRowAnchor.x, 5);
    expect(southRowAfter.y).toBeCloseTo(southRowAnchor.y, 5);

    const pannedSouth = panCameraBy(zoomedSouthRow, 0, -50_000, tallBounds, viewport);
    const bottomCornerScreen = worldToScreen({ x: 0, y: tallBounds.maxY }, pannedSouth);
    expect(bottomCornerScreen.y).toBeGreaterThanOrEqual(viewport.height - 40);

    // Zooming near the bottom-right corner keeps the point clamped to the viewport.
    const bottomRightAnchor = tileToScreen({ x: 26, y: tallMap.rows - 4 }, tallBaseProj);
    const zoomedCorner = zoomCameraAtPoint(
      DEFAULT_CAMERA_STATE,
      2.2,
      bottomRightAnchor,
      tallBounds,
      viewport,
    );
    const cornerScreen = worldToScreen(bottomRightAnchor, zoomedCorner);
    expect(cornerScreen.x).toBeGreaterThanOrEqual(0);
    expect(cornerScreen.x).toBeLessThanOrEqual(viewport.width);
    expect(cornerScreen.y).toBeGreaterThanOrEqual(0);
    expect(cornerScreen.y).toBeLessThanOrEqual(viewport.height);
  });

  it.each([1, 8, 13, 30])(
    "keeps tileHeight >= 12, frames the civic core, allows pan clamp to reach the bottom plot, and allows whole-map zoom-out for a %i-home map",
    (homeCount) => {
      const map = buildFullCatalogTownMap(homeCount);
      const homeRegions = (map.regions ?? []).filter((region) => region.roomType === "home");
      const bottomHome = homeRegions[homeRegions.length - 1];
      const bottomRowLeftHome = homeRegions.find(
        (region) => region.rect.y === bottomHome?.rect.y && region.rect.x <= (bottomHome?.rect.x ?? 0),
      );
      if (bottomHome === undefined || bottomRowLeftHome === undefined) {
        throw new Error("Expected generated bottom-row home regions");
      }

      for (const size of TEST_VIEWPORTS) {
        const { fitted, fittedBounds, expectedFitZoom } = fitMapAtViewport(map.cols, map.rows, size);

        // Readable minimum tile height of 12 px at every viewport and map size.
        expect(fitted.tileHeight).toBeGreaterThanOrEqual(12);
        expect(fitted.tileWidth).toBe(fitted.tileHeight * 2);

        // Default camera is always valid under clampCameraPan.
        expect(camerasEqual(clampCameraPan(DEFAULT_CAMERA_STATE, fittedBounds, size), DEFAULT_CAMERA_STATE)).toBe(
          true,
        );

        // At 1440x900, the <=13-home town fits completely inside the viewport at default zoom.
        if (homeCount <= 13 && size.width >= 1440) {
          assertFittedBoundsInViewport(map.cols, map.rows, size);
        }

        // Initial view always frames both the civic core (y0..y18) and the second civic row (y19..y25) inside the viewport.
        for (const civicTile of [
          { x: 0, y: 0 },
          { x: 28, y: 0 },
          { x: 0, y: 18 },
          { x: 28, y: 18 },
          { x: 0, y: 25 },
          { x: 28, y: 25 },
        ] as const) {
          assertTileInViewport(civicTile, fitted, size, fittedBounds);
        }

        // Drag-to-pan (pan clamp) can reach every home, including the bottom-most and bottom-left homes.
        for (const targetHome of [bottomHome, bottomRowLeftHome] as const) {
          const homeCenterWorld = tileToScreen(
            {
              x: targetHome.rect.x + (targetHome.rect.width - 1) / 2,
              y: targetHome.rect.y + (targetHome.rect.height - 1) / 2,
            },
            fitted,
          );
          const panned = panCameraBy(
            DEFAULT_CAMERA_STATE,
            size.width / 2 - homeCenterWorld.x,
            size.height / 2 - homeCenterWorld.y,
            fittedBounds,
            size,
          );
          const pannedProjection = applyCameraToProjection(fitted, panned);
          const homeCorners = [
            { x: targetHome.rect.x, y: targetHome.rect.y },
            { x: targetHome.rect.x + targetHome.rect.width - 1, y: targetHome.rect.y },
            { x: targetHome.rect.x, y: targetHome.rect.y + targetHome.rect.height - 1 },
            {
              x: targetHome.rect.x + targetHome.rect.width - 1,
              y: targetHome.rect.y + targetHome.rect.height - 1,
            },
          ];
          for (const tile of homeCorners) {
            assertTileInViewport(tile, pannedProjection, size);
          }
        }

        // Zooming out stops at the exact whole-map fit zoom so the entire town fits inside the viewport
        // without shrinking past fit, and repeated zoom-out stays clamped at that exact fit zoom.
        const zoomedOut = zoomCameraAtPoint(
          DEFAULT_CAMERA_STATE,
          0.05,
          { x: size.width / 2, y: size.height / 2 },
          fittedBounds,
          size,
        );
        expect(zoomedOut.zoom).toBeCloseTo(expectedFitZoom, 6);
        const zoomedOutAgain = zoomCameraAtPoint(
          zoomedOut,
          0.5,
          { x: size.width / 2, y: size.height / 2 },
          fittedBounds,
          size,
        );
        expect(zoomedOutAgain.zoom).toBeCloseTo(expectedFitZoom, 6);
        expect(zoomedOutAgain).toEqual(zoomedOut);
        const zoomedOutProjection = applyCameraToProjection(fitted, zoomedOut);
        for (const corner of [
          { x: 0, y: 0 },
          { x: map.cols - 1, y: 0 },
          { x: 0, y: map.rows - 1 },
          { x: map.cols - 1, y: map.rows - 1 },
        ] as const) {
          assertTileInViewport(corner, zoomedOutProjection, size);
        }
      }
    },
  );

  it.each([8, 13, 30])(
    "stops repeated wheel/pinch zoom-out exactly at whole-map fit for a %i-home map without zooming past fit",
    (homeCount) => {
      const map = buildFullCatalogTownMap(homeCount);

      for (const size of TEST_VIEWPORTS) {
        const { fittedBounds, expectedFitZoom } = fitMapAtViewport(map.cols, map.rows, size);
        const center = { x: size.width / 2, y: size.height / 2 };

        // Start zoomed in, then repeatedly zoom out with wheel/pinch steps.
        let cam = zoomCameraAtPoint(DEFAULT_CAMERA_STATE, 2.5, center, fittedBounds, size);
        expect(cam.zoom).toBe(2.5);
        for (let step = 0; step < 20; step += 1) {
          cam = zoomCameraAtPoint(cam, wheelZoomFactor(120, false), center, fittedBounds, size);
        }
        expect(cam.zoom).toBeCloseTo(expectedFitZoom, 6);

        // Additional pinch zoom-out steps never zoom out past fit.
        const afterExtraPinch = zoomCameraAtPoint(
          cam,
          wheelZoomFactor(80, true),
          center,
          fittedBounds,
          size,
        );
        expect(afterExtraPinch.zoom).toBeCloseTo(expectedFitZoom, 6);
        expect(afterExtraPinch).toEqual(cam);

        // At fit zoom < 1, the map spans the exact padded viewport on the limiting axis.
        if (expectedFitZoom < 1) {
          const padX = computeViewportEdgePadding(size.width);
          const padY = computeViewportEdgePadding(size.height);
          const fittedW = (fittedBounds.maxX - fittedBounds.minX) * cam.zoom;
          const fittedH = (fittedBounds.maxY - fittedBounds.minY) * cam.zoom;
          expect(
            Math.min(
              Math.abs(fittedW - (size.width - padX * 2)),
              Math.abs(fittedH - (size.height - padY * 2)),
            ),
          ).toBeLessThan(1e-4);
        }
      }
    },
  );

  it("picks discrete tiles accurately via camera screenToTile across zoom, pan, cell corners, and bounds", () => {
    const cameras: readonly CameraState[] = [
      DEFAULT_CAMERA_STATE,
      zoomCameraAtPoint(DEFAULT_CAMERA_STATE, 2.4, { x: 820, y: 410 }, bounds, viewport),
      panCameraBy(
        zoomCameraAtPoint(DEFAULT_CAMERA_STATE, 1.8, { x: 640, y: 360 }, bounds, viewport),
        -180,
        140,
        bounds,
        viewport,
      ),
    ];

    const sampleTiles = [
      { x: 0, y: 0 },
      { x: 1, y: 12 },
      { x: 14, y: 20 },
      { x: cols - 1, y: rows - 1 },
    ] as const;

    for (const cam of cameras) {
      const viewProj = applyCameraToProjection(baseProjection, cam);
      for (const tile of sampleTiles) {
        const center = tileToScreen(tile, viewProj);
        const fractional = cameraScreenToTile(center, baseProjection, cam);
        expect(fractional.x).toBeCloseTo(tile.x, 8);
        expect(fractional.y).toBeCloseTo(tile.y, 8);

        const pickedCenter = pickTileAtScreen(center, baseProjection, cam, { cols, rows });
        expect(pickedCenter).toEqual(tile);
        // Never produce -0 on (0,0).
        if (pickedCenter !== null) {
          expect(Object.is(pickedCenter.x, -0)).toBe(false);
          expect(Object.is(pickedCenter.y, -0)).toBe(false);
        }

        // Points just inside all four diamond corners map to the exact same tile.
        const corners = tileDiamondPoints(tile, viewProj);
        for (const corner of corners) {
          const inset = {
            x: center.x + (corner.x - center.x) * 0.85,
            y: center.y + (corner.y - center.y) * 0.85,
          };
          expect(pickTileAtScreen(inset, baseProjection, cam, { cols, rows })).toEqual(tile);
        }
      }

      // Out-of-bounds tiles return null when bounds are provided, and integer coords when omitted.
      const outsideTile = { x: -1, y: 4 };
      const outsidePoint = tileToScreen(outsideTile, viewProj);
      expect(pickTileAtScreen(outsidePoint, baseProjection, cam, { cols, rows })).toBeNull();
      expect(pickTileAtScreen(outsidePoint, baseProjection, cam)).toEqual(outsideTile);

      const beyondBottom = tileToScreen({ x: cols, y: rows }, viewProj);
      expect(pickTileAtScreen(beyondBottom, baseProjection, cam, { cols, rows })).toBeNull();

      // Non-finite screen points always return null.
      expect(
        pickTileAtScreen({ x: Number.NaN, y: 100 }, baseProjection, cam, { cols, rows }),
      ).toBeNull();
      expect(
        pickTileAtScreen({ x: 100, y: Number.POSITIVE_INFINITY }, baseProjection, cam, {
          cols,
          rows,
        }),
      ).toBeNull();
    }
  });

  it("picks the nearest cardinal tile edge (north, east, south, west) under default and zoomed/panned cameras", () => {
    const cols = 12;
    const rows = 10;
    const baseProjection = fitGridProjection(cols, rows, 960, 640);
    const cameras: readonly CameraState[] = [
      DEFAULT_CAMERA_STATE,
      { zoom: 1.75, panX: -120, panY: 45 },
    ];
    const tile = { x: 4, y: 5 };

    for (const cam of cameras) {
      const viewProj = applyCameraToProjection(baseProjection, cam);
      const corners = tileDiamondPoints(tile, viewProj);
      const center = tileToScreen(tile, viewProj);
      const edgeMidpoints = [
        { edge: "north" as const, mid: { x: (corners[0].x + corners[1].x) / 2, y: (corners[0].y + corners[1].y) / 2 } },
        { edge: "east" as const, mid: { x: (corners[1].x + corners[2].x) / 2, y: (corners[1].y + corners[2].y) / 2 } },
        { edge: "south" as const, mid: { x: (corners[2].x + corners[3].x) / 2, y: (corners[2].y + corners[3].y) / 2 } },
        { edge: "west" as const, mid: { x: (corners[3].x + corners[0].x) / 2, y: (corners[3].y + corners[0].y) / 2 } },
      ];

      for (const { edge, mid } of edgeMidpoints) {
        const inset = {
          x: center.x + (mid.x - center.x) * 0.7,
          y: center.y + (mid.y - center.y) * 0.7,
        };
        expect(pickTileEdgeAtScreen(inset, baseProjection, cam, { cols, rows })).toEqual({
          tile,
          edge,
        });
      }

      expect(
        pickTileEdgeAtScreen({ x: Number.NaN, y: 10 }, baseProjection, cam, { cols, rows }),
      ).toBeNull();
    }
  });

  it("computes the map viewport above the footer and applies fit, min zoom, and pan clamps strictly inside it", () => {
    expect(computeMapViewport(1440, 900, 52)).toEqual({ width: 1440, height: 848 });
    expect(computeMapViewport(1024, 640, 52)).toEqual({ width: 1024, height: 588 });
    expect(computeMapViewport(390, 700, 142)).toEqual({ width: 390, height: 558 });
    expect(computeMapViewport(390, 100, 142)).toEqual({ width: 390, height: 1 });
    expect(computeMapViewport(0, 0, -20)).toEqual({ width: 1, height: 1 });
    expect(computeMapViewport(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN)).toEqual({
      width: 1,
      height: 1,
    });

    const cases = [
      { windowWidth: 1440, windowHeight: 900, footerHeight: 52 },
      { windowWidth: 1024, windowHeight: 640, footerHeight: 52 },
      { windowWidth: 390, windowHeight: 700, footerHeight: 142 },
    ] as const;

    for (const c of cases) {
      const mapViewport = computeMapViewport(c.windowWidth, c.windowHeight, c.footerHeight);
      const { fitted, fittedBounds, expectedFitZoom } = fitMapAtViewport(cols, rows, mapViewport);

      // Zooming out clamps at whole-map fit for the reduced map viewport so no corner sits under the footer.
      const zoomedOut = zoomCameraAtPoint(
        DEFAULT_CAMERA_STATE,
        0.05,
        { x: mapViewport.width / 2, y: mapViewport.height / 2 },
        fittedBounds,
        mapViewport,
      );
      expect(zoomedOut.zoom).toBeCloseTo(expectedFitZoom, 6);
      const fitProj = applyCameraToProjection(fitted, zoomedOut);
      for (const corner of [
        { x: 0, y: 0 },
        { x: cols - 1, y: 0 },
        { x: 0, y: rows - 1 },
        { x: cols - 1, y: rows - 1 },
      ] as const) {
        assertTileInViewport(corner, fitProj, mapViewport);
      }

      // Extreme upward pan when zoomed in stops above the footer line (mapViewport.height).
      const zoomedIn = zoomCameraAtPoint(
        DEFAULT_CAMERA_STATE,
        2.5,
        { x: mapViewport.width / 2, y: mapViewport.height / 2 },
        fittedBounds,
        mapViewport,
      );
      const pannedUp = panCameraBy(zoomedIn, 0, -50_000, fittedBounds, mapViewport);
      const padY = computeViewportEdgePadding(mapViewport.height);
      const bottomEdgeY = fittedBounds.maxY * pannedUp.zoom + pannedUp.panY;
      expect(bottomEdgeY).toBeCloseTo(mapViewport.height - padY, 4);
      expect(bottomEdgeY).toBeLessThan(mapViewport.height);
    }
  });
});
