import { pollUntil } from '../cdpHarness.mjs';
import {
  assert,
  capturePng,
  clickButtonByPrefix,
  clickSelectorTrusted,
  evalJs,
  mouseClick,
  mouseMove,
  pressKey,
  readHud,
  readHudSafeFrame,
  readMinVisibleFont,
  rectsOverlap,
  waitForOverlaySettled,
  waitForSimReady,
  waitFrames,
} from '../pageHelpers.mjs';
import {
  countPixelsInBoxCss,
  countPixelsNearCss,
  findOpenTerrainPoint,
  isBuildableFloor,
  isCoreCyan,
  isPortalViolet,
  isWallBlue,
} from '../pixels.mjs';

export async function runLarge1440pScenario(cdp, url) {
  const width = 2560;
  const height = 1440;
  const dpr = 1;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile: false,
  });
  await cdp.send('Page.navigate', { url });
  const readyHud = await waitForSimReady(cdp, 0);
  const readyFont = await readMinVisibleFont(cdp);

  // 1. 1440p fluid typography scale + centered Ready-Up card + controls ARIA
  check(
    readyFont.minVisibleFontPx >= 14.5,
    `Expected 1440p fluid typography to scale >=14.5px, got ${readyFont.minVisibleFontPx}px (${readyFont.minVisibleFontSample})`,
  );
  check(
    readyHud.controlsAriaControls === 'pf-controls-popover' &&
      readyHud.controlsAriaExpanded === 'false',
    `Expected ? Controls trigger aria-controls/aria-expanded, got controls="${readyHud.controlsAriaControls}" expanded="${readyHud.controlsAriaExpanded}"`,
  );
  check(
    readyHud.readyCardVisible &&
      readyHud.readyCardRect !== null &&
      Math.abs((readyHud.readyCardRect.left + readyHud.readyCardRect.right) * 0.5 - width * 0.5) <= 24,
    `Expected Ready-Up card horizontally centered on 2560x1440, got rect=${JSON.stringify(readyHud.readyCardRect)}`,
  );

  // 2. Inspector & Legend aligned inside centered 1680px HUD rail with zero overlap
  const safe80 = await readHudSafeFrame(cdp, width, height, 80);
  await clickSelectorTrusted(cdp, 'button.pf-legend-toggle');
  await waitForOverlaySettled(cdp, '#pf-legend-drawer', true);
  await mouseMove(cdp, safe80.coreX, safe80.coreY);
  await waitFrames(cdp, 3);
  const railHud = await readHud(cdp);
  check(
    railHud.topBarRect !== null &&
      railHud.legendRect !== null &&
      railHud.inspectorRect !== null &&
      Math.abs(railHud.legendRect.left - railHud.topBarRect.left) <= 6 &&
      Math.abs(railHud.inspectorRect.right - railHud.topBarRect.right) <= 6 &&
      !rectsOverlap(railHud.legendRect, railHud.inspectorRect),
    `Expected Legend & Inspector aligned to centered 1680px HUD rail at 2560x1440 (topBar=${JSON.stringify(railHud.topBarRect)}, legend=${JSON.stringify(railHud.legendRect)}, inspector=${JSON.stringify(railHud.inspectorRect)})`,
  );
  await clickSelectorTrusted(cdp, 'button.pf-legend-toggle');
  await waitForOverlaySettled(cdp, '#pf-legend-drawer', false);

  // 3. Hotbar hover spec card opens above button, swaps immediately on adjacent hover, and dismisses on Escape
  const pulseBtnRect = await evalJs(
    cdp,
    `(() => {
      const el = document.querySelector('.pf-hotbar-toolbar button[data-building-id="5"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`,
  );
  const gatlingBtnRect = await evalJs(
    cdp,
    `(() => {
      const el = document.querySelector('.pf-hotbar-toolbar button[data-building-id="6"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`,
  );
  assert(
    pulseBtnRect !== null && gatlingBtnRect !== null,
    'Expected Pulse and Gatling hotbar buttons to have bounding rects',
  );
  await mouseMove(cdp, pulseBtnRect.x, pulseBtnRect.y);
  const pulseCardHud =
    (await pollUntil(
      async () => {
        const h = await readHud(cdp);
        return h.hotbarCardVisible ? h : null;
      },
      { timeoutMs: 2000, intervalMs: 30, throwOnTimeout: false },
    )) ?? (await readHud(cdp));
  check(
    pulseCardHud.hotbarCardVisible &&
      pulseCardHud.hotbarCardTitle.includes('Pulse') &&
      pulseCardHud.hotbarCardCategory === 'turrets',
    `Expected hotbar hover spec card for Pulse Turret, got vis=${pulseCardHud.hotbarCardVisible} title="${pulseCardHud.hotbarCardTitle}" cat="${pulseCardHud.hotbarCardCategory}"`,
  );
  await mouseMove(cdp, gatlingBtnRect.x, gatlingBtnRect.y);
  await waitFrames(cdp, 1);
  const gatlingCardHud = await readHud(cdp);
  check(
    gatlingCardHud.hotbarCardVisible && gatlingCardHud.hotbarCardTitle.includes('Gatling'),
    `Expected 0ms adjacent hotbar card swap to Gatling, got vis=${gatlingCardHud.hotbarCardVisible} title="${gatlingCardHud.hotbarCardTitle}"`,
  );
  await pressKey(cdp, 'Escape', 'Escape', 27);
  await waitFrames(cdp, 2);
  const escCardHud = await readHud(cdp);
  check(
    !escCardHud.hotbarCardVisible,
    'Expected Escape to dismiss hotbar hover spec card',
  );

  // 4. Ready-Up quick setup: Randomize seed -> re-pin seed 1337 -> Open/Canyon toggle -> 192x192 Stress uncropped map
  const seedBefore = readyHud.readySeedVal;
  await clickButtonByPrefix(cdp, 'Randomize', '.pf-ready-card');
  await waitFrames(cdp, 4);
  const afterRandomHud = await readHud(cdp);
  check(
    afterRandomHud.readyCardVisible &&
      afterRandomHud.matchState === 'ready' &&
      afterRandomHud.readySeedVal !== seedBefore,
    `Expected Ready-Up Randomize to change seed while staying in READY (before="${seedBefore}", after="${afterRandomHud.readySeedVal}", state="${afterRandomHud.matchState}")`,
  );

  await clickButtonByPrefix(cdp, 'Open', '.pf-ready-card');
  await waitFrames(cdp, 3);
  const openPressed = await evalJs(
    cdp,
    `(() => {
      const btn = Array.from(document.querySelectorAll('.pf-ready-card button')).find(
        b => (b.textContent ?? '').trim() === 'Open'
      );
      return btn?.getAttribute('aria-pressed') === 'true';
    })()`,
  );
  check(openPressed === true, 'Expected Open layout button aria-pressed="true" after selection');
  await clickButtonByPrefix(cdp, 'Canyon', '.pf-ready-card');
  await waitFrames(cdp, 3);

  // Re-pin seed 1337 before 192x192 fixed-candidate terrain & uncropped lower-right Wall render check
  await evalJs(
    cdp,
    `(() => {
      const inp = document.getElementById('pf-ready-seed-input');
      if (inp instanceof HTMLInputElement) {
        inp.value = '1337';
        inp.dispatchEvent(new Event('blur'));
      }
    })()`,
  );
  const rePinned1440pHud = await pollUntil(
    async () => {
      const h = await readHud(cdp);
      return h.devSeed === '1337' && h.tick === 0 ? h : null;
    },
    {
      timeoutMs: 5000,
      intervalMs: 40,
      throwOnTimeout: false,
      description: 're-pin seed 1337 before 192x192 map check',
    },
  );
  check(
    rePinned1440pHud !== null,
    `Expected Ready-Up seed blur to re-pin 1440p live sim seed to 1337, got "${(await readHud(cdp)).devSeed}"`,
  );

  // Switch to 192x192 Stress -> Core at exact center (50% > 41.7% old crop cutoff!) + lower-right Wall placement check
  await clickButtonByPrefix(cdp, '192×192', '.pf-ready-card');
  await mouseMove(cdp, 16, 16);
  await waitFrames(cdp, 8);
  const frame192 = await readHudSafeFrame(cdp, width, height, 192);
  const png192 = await capturePng(cdp);
  const core192 = countPixelsNearCss(
    png192,
    frame192.coreX,
    frame192.coreY,
    width,
    height,
    8,
    isCoreCyan,
  );
  const eastPortal192 = countPixelsInBoxCss(
    png192,
    Math.round(frame192.coreX + frame192.mapHalfPx * 0.45),
    frame192.topInset,
    Math.round(frame192.coreX + frame192.mapHalfPx),
    height - frame192.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  check(
    core192.matches >= 6 && eastPortal192 >= 6,
    `Expected uncropped 192x192 Stress map (Core cyan=${core192.matches}, East Portal violet=${eastPortal192})`,
  );

  // Clicking to build while in READY gate must stage a paused blueprint (with 0%-burn cancel) and NOT silently start the wave timer
  const tile192 = frame192.tileCssPx;
  const readyBuildCandidates = [
    { x: Math.round(frame192.coreX + 6 * tile192), y: Math.round(frame192.coreY + 4 * tile192) },
    { x: Math.round(frame192.coreX + 5 * tile192), y: Math.round(frame192.coreY + 5 * tile192) },
    { x: Math.round(frame192.coreX - 6 * tile192), y: Math.round(frame192.coreY + 4 * tile192) },
    { x: Math.round(frame192.coreX + 7 * tile192), y: Math.round(frame192.coreY + 3 * tile192) },
    { x: Math.round(frame192.coreX + 4 * tile192), y: Math.round(frame192.coreY + 6 * tile192) },
  ];
  const readyBuildPt = findOpenTerrainPoint(
    png192,
    width,
    height,
    readyBuildCandidates,
    isBuildableFloor,
  );
  assert(
    readyBuildPt !== null,
    'Could not find open terrain point for READY gate blueprint check on 192x192 map',
  );
  await clickButtonByPrefix(cdp, '1: Wall');
  await mouseClick(cdp, readyBuildPt.x, readyBuildPt.y, 'left');
  await waitFrames(cdp, 4);
  const stillReadyHud = await readHud(cdp);
  check(
    stillReadyHud.matchState === 'ready' &&
      stillReadyHud.readyCardVisible &&
      stillReadyHud.creditsFull.includes('plan'),
    `Expected READY gate build click to stage paused blueprint & soft-reserve credits without auto-starting (matchState="${stillReadyHud.matchState}", card=${stillReadyHud.readyCardVisible}, credits="${stillReadyHud.creditsFull}")`,
  );
  // Right-click cancels solo paused blueprint with 0% credit burn
  await mouseClick(cdp, readyBuildPt.x, readyBuildPt.y, 'right');
  await waitFrames(cdp, 4);
  const afterCancelReadyHud = await readHud(cdp);
  check(
    afterCancelReadyHud.matchState === 'ready' &&
      !afterCancelReadyHud.creditsFull.includes('plan'),
    `Expected right-click during READY gate to cancel staged blueprint with 0% credit burn (credits="${afterCancelReadyHud.creditsFull}")`,
  );
  // Re-stage Wall blueprint, start explicitly, and confirm the lower-right Wall renders cleanly on 192x192 (uncropped buildingsTexture!)
  await mouseClick(cdp, readyBuildPt.x, readyBuildPt.y, 'left');
  await mouseMove(cdp, 16, 16);
  await waitFrames(cdp, 3);
  await clickSelectorTrusted(cdp, 'button.pf-ready-start-btn');
  await pollUntil(
    async () => {
      const poll = await readHud(cdp);
      return poll.matchState === 'live' && poll.credits < 650;
    },
    { timeoutMs: 6000, intervalMs: 50, throwOnTimeout: false },
  );
  await waitFrames(cdp, 4);
  const live192Png = await capturePng(cdp);
  const wall192 = countPixelsNearCss(
    live192Png,
    readyBuildPt.x,
    readyBuildPt.y,
    width,
    height,
    6,
    isWallBlue,
  );
  check(
    wall192.matches >= 4,
    `Expected Wall placed in lower-right quadrant of 192x192 Stress map to render uncropped (matched ${wall192.matches} wall-blue px)`,
  );

  return {
    name: '1440p (2560x1440) + Stress 192x192 + Ready-Up & Hotbar Card',
    backend: readyHud.backend,
    corePx: core192.matches,
    placedPx: wall192.matches,
    failures,
  };
}
