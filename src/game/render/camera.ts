export interface CameraState {
  readonly camX: number;
  readonly camY: number;
  readonly zoom: number;
}

export interface ViewportMetrics {
  /** Logical PixiJS v8 stage width (`app.screen.width`, already divided by resolution). */
  readonly screenWidth: number;
  /** Logical PixiJS v8 stage height (`app.screen.height`, already divided by resolution). */
  readonly screenHeight: number;
  /** Canvas DOMRect from `canvas.getBoundingClientRect()`. */
  readonly rectLeft: number;
  readonly rectTop: number;
  readonly rectWidth: number;
  readonly rectHeight: number;
}

export interface WorldContainerTransform {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

export interface StagePoint {
  readonly stageX: number;
  readonly stageY: number;
}

export interface WorldPoint {
  readonly worldX: number;
  readonly worldY: number;
}

export interface ClientPoint {
  readonly clientX: number;
  readonly clientY: number;
}

export interface TileCoord {
  readonly tx: number;
  readonly ty: number;
}

export interface HudSafeInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/**
 * Compute a HUD-safe fit camera that centers the full world inside the playable
 * viewport rectangle excluding top/bottom/side HUD chrome.
 *
 * Offsets `camX`/`camY` in world space so `computeWorldContainerTransform` and
 * `clientToWorld`/`worldToClient` round-trips remain untouched.
 */
export function computeSafeFitCamera(
  worldWidth: number,
  worldHeight: number,
  screenWidth: number,
  screenHeight: number,
  insets: HudSafeInsets,
  fitZoomMargin: number,
  minZoom: number,
  fitZoomMax: number,
): CameraState {
  const safeWorldW = Math.max(1, worldWidth);
  const safeWorldH = Math.max(1, worldHeight);
  const top = Math.max(0, insets.top);
  const right = Math.max(0, insets.right);
  const bottom = Math.max(0, insets.bottom);
  const left = Math.max(0, insets.left);

  const safeW = Math.max(1, screenWidth - left - right);
  const safeH = Math.max(1, screenHeight - top - bottom);

  const rawZoom = Math.min(safeW / safeWorldW, safeH / safeWorldH) * fitZoomMargin;
  const zoom = Math.max(minZoom, Math.min(fitZoomMax, rawZoom));

  return {
    camX: safeWorldW * 0.5 + (right - left) / (2 * zoom),
    camY: safeWorldH * 0.5 + (bottom - top) / (2 * zoom),
    zoom,
  };
}

/**
 * Pan the camera onto the world midpoint inside the HUD-safe playable rectangle
 * while preserving the player's current zoom level.
 */
export function computeSafeCenterCamera(
  worldWidth: number,
  worldHeight: number,
  insets: HudSafeInsets,
  zoom: number,
): CameraState {
  const safeWorldW = Math.max(1, worldWidth);
  const safeWorldH = Math.max(1, worldHeight);
  const safeZoom = Math.max(1e-4, zoom);
  const top = Math.max(0, insets.top);
  const right = Math.max(0, insets.right);
  const bottom = Math.max(0, insets.bottom);
  const left = Math.max(0, insets.left);

  return {
    camX: safeWorldW * 0.5 + (right - left) / (2 * safeZoom),
    camY: safeWorldH * 0.5 + (bottom - top) / (2 * safeZoom),
    zoom: safeZoom,
  };
}

/**
 * Compute PixiJS v8 worldContainer scale and position in logical stage space.
 * Note: In PixiJS v8, `app.screen.width/height` (and `app.renderer.width/height`)
 * are ALREADY in logical CSS units (`pixelWidth / resolution`), never physical pixels.
 */
export function computeWorldContainerTransform(
  camera: CameraState,
  screenWidth: number,
  screenHeight: number,
): WorldContainerTransform {
  return {
    scale: camera.zoom,
    x: screenWidth * 0.5 - camera.camX * camera.zoom,
    y: screenHeight * 0.5 - camera.camY * camera.zoom,
  };
}

/**
 * Map a browser viewport pointer coordinate (`clientX`, `clientY`) into PixiJS
 * logical stage coordinates, accounting for canvas offset and any CSS stretch
 * between `getBoundingClientRect()` and `app.screen`.
 */
export function clientToStage(
  clientX: number,
  clientY: number,
  viewport: ViewportMetrics,
): StagePoint {
  const localX = clientX - viewport.rectLeft;
  const localY = clientY - viewport.rectTop;
  const stageX =
    viewport.rectWidth > 0
      ? (localX / viewport.rectWidth) * viewport.screenWidth
      : 0;
  const stageY =
    viewport.rectHeight > 0
      ? (localY / viewport.rectHeight) * viewport.screenHeight
      : 0;
  return { stageX, stageY };
}

/** Exact inverse of `clientToStage`. */
export function stageToClient(
  stageX: number,
  stageY: number,
  viewport: ViewportMetrics,
): ClientPoint {
  const clientX =
    viewport.rectLeft +
    (viewport.screenWidth > 0
      ? (stageX / viewport.screenWidth) * viewport.rectWidth
      : 0);
  const clientY =
    viewport.rectTop +
    (viewport.screenHeight > 0
      ? (stageY / viewport.screenHeight) * viewport.rectHeight
      : 0);
  return { clientX, clientY };
}

/** Map a browser client coordinate to world-space pixels. */
export function clientToWorld(
  clientX: number,
  clientY: number,
  camera: CameraState,
  viewport: ViewportMetrics,
): WorldPoint {
  const { stageX, stageY } = clientToStage(clientX, clientY, viewport);
  return {
    worldX: camera.camX + (stageX - viewport.screenWidth * 0.5) / camera.zoom,
    worldY: camera.camY + (stageY - viewport.screenHeight * 0.5) / camera.zoom,
  };
}

/** Exact inverse of `clientToWorld`: projects world-space pixels to browser client coords. */
export function worldToClient(
  worldX: number,
  worldY: number,
  camera: CameraState,
  viewport: ViewportMetrics,
): ClientPoint {
  const transform = computeWorldContainerTransform(
    camera,
    viewport.screenWidth,
    viewport.screenHeight,
  );
  const stageX = worldX * transform.scale + transform.x;
  const stageY = worldY * transform.scale + transform.y;
  return stageToClient(stageX, stageY, viewport);
}

/** Map a browser client coordinate to integer tile coordinates. */
export function clientToTile(
  clientX: number,
  clientY: number,
  camera: CameraState,
  viewport: ViewportMetrics,
  tilePx: number,
): TileCoord {
  const { worldX, worldY } = clientToWorld(clientX, clientY, camera, viewport);
  return {
    tx: Math.floor(worldX / tilePx),
    ty: Math.floor(worldY / tilePx),
  };
}

/**
 * Zoom around a browser client coordinate so the world point directly under
 * `(clientX, clientY)` stays stationary after zooming.
 */
export function zoomCameraAtClientPoint(
  camera: CameraState,
  clientX: number,
  clientY: number,
  factor: number,
  minZoom: number,
  maxZoom: number,
  viewport: ViewportMetrics,
): CameraState {
  const nextZoom = Math.max(minZoom, Math.min(maxZoom, camera.zoom * factor));
  if (nextZoom === camera.zoom) {
    return camera;
  }
  const { stageX, stageY } = clientToStage(clientX, clientY, viewport);
  const worldBeforeX =
    camera.camX + (stageX - viewport.screenWidth * 0.5) / camera.zoom;
  const worldBeforeY =
    camera.camY + (stageY - viewport.screenHeight * 0.5) / camera.zoom;
  return {
    camX: worldBeforeX - (stageX - viewport.screenWidth * 0.5) / nextZoom,
    camY: worldBeforeY - (stageY - viewport.screenHeight * 0.5) / nextZoom,
    zoom: nextZoom,
  };
}

/**
 * Pan the camera by a browser client pointer drag delta `(dxClient, dyClient)`,
 * scaling by the live stage-to-rect ratio so dragged world points stick to the cursor.
 */
export function panCameraByClientDelta(
  camera: CameraState,
  dxClient: number,
  dyClient: number,
  viewport: ViewportMetrics,
): CameraState {
  const scaleX =
    viewport.rectWidth > 0 ? viewport.screenWidth / viewport.rectWidth : 1;
  const scaleY =
    viewport.rectHeight > 0 ? viewport.screenHeight / viewport.rectHeight : 1;
  return {
    camX: camera.camX - (dxClient * scaleX) / camera.zoom,
    camY: camera.camY - (dyClient * scaleY) / camera.zoom,
    zoom: camera.zoom,
  };
}
