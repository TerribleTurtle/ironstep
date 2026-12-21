import { pollUntil } from '../cdpHarness.mjs';
import {
  assert,
  capturePng,
  clickButtonByPrefix,
  clickSelectorTrusted,
  ensurePaused,
  evalJs,
  focusStageCanvas,
  holdKey,
  mouseClick,
  mouseMove,
  mouseWheelZoom,
  parseFormattedInt,
  pressKey,
  readHud,
  readHudSafeFrame,
  readJsHeapUsedBytes,
  readMinVisibleFont,
  rectsOverlap,
  scrubRewindToTick,
  setDevDrawer,
  setMenuPopover,
  setTimelinePanel,
  stepTicks,
  waitForDevTick,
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
  isPowerPreviewCyan,
  isPulseEmerald,
  isPylonIndigo,
  isStarterOreAmber,
  isUnitBreaker,
  isUnitEmber,
  isUnitRunner,
  isWallBlue,
} from '../pixels.mjs';

export async function runDesktopScenario(
  cdp,
  url,
  { name, width, height, dpr, fullChecks = true, testZoomPanRewind, testResize },
) {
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
  check(
    readyHud.errorBanner === '',
    `Unexpected HUD error banner: ${readyHud.errorBanner}`,
  );
  check(
    readyHud.matchState === 'ready' &&
      readyHud.state === 'READY' &&
      readyHud.statePillVisible &&
      readyHud.readyCardVisible &&
      readyHud.waveTimer.startsWith('0:00'),
    `Expected solo boot in READY gate at 0:00 (matchState="${readyHud.matchState}", state="${readyHud.state}", pillVis=${readyHud.statePillVisible}, cardVis=${readyHud.readyCardVisible}, timer="${readyHud.waveTimer}")`,
  );

  // 1. Verify Core is visibly centered at HUD-safe playable midpoint & HTML .pf-core-plate is removed
  const safeFrame = await readHudSafeFrame(cdp, width, height);
  check(
    !safeFrame.hasCorePlateDom,
    'Expected legacy HTML .pf-core-plate removed in favor of canvas vector Core HP rim bar',
  );
  const startPng = await capturePng(cdp);
  const coreCenter = countPixelsNearCss(
    startPng,
    safeFrame.coreX,
    safeFrame.coreY,
    width,
    height,
    6,
    isCoreCyan,
  );
  check(
    coreCenter.matches >= 4,
    `Core not centered at HUD-safe (${safeFrame.coreX}, ${safeFrame.coreY}) [dpr=${dpr}]: matched ${coreCenter.matches} cyan px (center rgb=${JSON.stringify(coreCenter.centerRgb)})`,
  );

  // 1b. Verify all 4 Spawn Portal rift beacons & starter ore are unobstructed inside the HUD-safe rect
  const portalBeaconPx = countPixelsInBoxCss(
    startPng,
    24,
    safeFrame.topInset,
    width - 24,
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  check(
    portalBeaconPx >= 24,
    `Expected >=24 visible Spawn Portal violet beacon pixels on startup [dpr=${dpr}], found ${portalBeaconPx}`,
  );
  const mapLeft = Math.max(0, Math.floor(safeFrame.coreX - safeFrame.mapHalfPx));
  const mapRight = Math.min(width, Math.ceil(safeFrame.coreX + safeFrame.mapHalfPx));
  const northPortalPx = countPixelsInBoxCss(
    startPng,
    mapLeft,
    safeFrame.topInset,
    mapRight,
    Math.round(safeFrame.coreY - safeFrame.mapHalfPx * 0.55),
    width,
    height,
    isPortalViolet,
  );
  const southPortalPx = countPixelsInBoxCss(
    startPng,
    mapLeft,
    Math.round(safeFrame.coreY + safeFrame.mapHalfPx * 0.55),
    mapRight,
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  const westPortalPx = countPixelsInBoxCss(
    startPng,
    mapLeft,
    safeFrame.topInset,
    Math.round(safeFrame.coreX - safeFrame.mapHalfPx * 0.55),
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  const eastPortalPx = countPixelsInBoxCss(
    startPng,
    Math.round(safeFrame.coreX + safeFrame.mapHalfPx * 0.55),
    safeFrame.topInset,
    mapRight,
    height - safeFrame.bottomInset,
    width,
    height,
    isPortalViolet,
  );
  check(
    northPortalPx >= 6 && southPortalPx >= 6 && westPortalPx >= 6 && eastPortalPx >= 6,
    `Expected all 4 Spawn Portals unobstructed in HUD-safe rect (${width}x${height}, top=${safeFrame.topInset}, bottom=${safeFrame.bottomInset}), got N=${northPortalPx} E=${eastPortalPx} S=${southPortalPx} W=${westPortalPx}`,
  );
  const starterOreRadiusPx = Math.round(7 * safeFrame.tileCssPx);
  const starterOrePx = countPixelsInBoxCss(
    startPng,
    safeFrame.coreX - starterOreRadiusPx,
    Math.max(safeFrame.topInset, safeFrame.coreY - starterOreRadiusPx),
    safeFrame.coreX + starterOreRadiusPx,
    Math.min(height - safeFrame.bottomInset, safeFrame.coreY + starterOreRadiusPx),
    width,
    height,
    isStarterOreAmber,
  );
  check(
    starterOrePx >= 8,
    `Expected visible starter Ore Vein amber pixels near Core [dpr=${dpr}], found ${starterOrePx}`,
  );

  // Click Start Wave Timer (Space) -> transitions READY -> LIVE & unlocks Web Audio
  await clickSelectorTrusted(cdp, 'button.pf-ready-start-btn');
  await pollUntil(
    async () => {
      const livePoll = await readHud(cdp);
      return livePoll.matchState === 'live' && !livePoll.readyCardVisible;
    },
    { timeoutMs: 5000, intervalMs: 50, throwOnTimeout: false },
  );
  await waitFrames(cdp, 3);
  const initialHud = await readHud(cdp);
  const initialFont = await readMinVisibleFont(cdp);
  check(
    initialHud.waveBadge.includes('WAVE 1/5') && initialHud.waveBadge.includes('CALM'),
    `Expected Wave 1/5 Calm badge on startup, got "${initialHud.waveBadge}"`,
  );
  check(
    initialHud.waveTimer.includes('/ 5:00'),
    `Expected 5:00 match timer in HUD, got "${initialHud.waveTimer}"`,
  );
  check(
    initialHud.waveForecast.includes('IN ') &&
      initialHud.waveForecast.includes('NORTH') &&
      initialHud.waveForecast.includes('32 Swarmers'),
    `Expected directional Wave 1 forecast HUD ("IN ... · NORTH · 32 Swarmers"), got "${initialHud.waveForecast}"`,
  );
  check(
    initialHud.hotbarCount === 8,
    `Expected 8 buildable buttons in hotbar, found ${initialHud.hotbarCount}`,
  );
  check(
    !initialHud.devDrawerOpen && initialHud.devDrawerHeight === 0,
    `Expected Dev telemetry drawer collapsed by default (open=${initialHud.devDrawerOpen}, h=${initialHud.devDrawerHeight})`,
  );
  check(
    !initialHud.dialogOpen,
    'Expected Victory/Defeat modal dialog closed during active match',
  );
  check(
    initialHud.hasMainLandmark,
    'Expected exactly one <main> landmark in document',
  );
  check(
    initialHud.h1Count === 1,
    `Expected exactly one <h1> heading in document, found ${initialHud.h1Count}`,
  );
  check(
    initialHud.grid === 'Ready',
    `Expected idle GRID metric to read "Ready", got "${initialHud.grid}"`,
  );
  check(
    !initialHud.statePillVisible && initialHud.matchState === 'live',
    `Expected LIVE state pill stripped from primary rail while live (visible=${initialHud.statePillVisible}, matchState="${initialHud.matchState}")`,
  );
  const forbiddenPrimaryTokens = ['WebGPU', 'WebGL2', 'LIVE', 'UNITS', 'Shake', 'Dev'];
  const leakedPrimary = initialHud.primaryRailVisibleTexts.filter((t) =>
    forbiddenPrimaryTokens.some((tok) => t === tok || t.startsWith(`${tok} `)),
  );
  check(
    leakedPrimary.length === 0,
    `Expected WebGPU/LIVE/UNITS/Shake/Dev stripped from primary top rail, found ${JSON.stringify(leakedPrimary)}`,
  );
  check(
    JSON.stringify(initialHud.deckGroups) === JSON.stringify(['INFRA', 'TURRETS', 'TOOLS']),
    `Expected Build Deck group headers ["INFRA","TURRETS","TOOLS"], got ${JSON.stringify(initialHud.deckGroups)}`,
  );
  check(
    initialHud.blueprintSpecName === '1: Wall' && initialHud.blueprintSpecText.includes('HP'),
    `Expected Selected Blueprint Spec Strip initialized to "1: Wall", got name="${initialHud.blueprintSpecName}" specs="${initialHud.blueprintSpecText}"`,
  );
  check(
    !initialHud.pauseHasAriaPressed,
    'Expected dynamic Pause/Play button not to combine changing label with aria-pressed',
  );
  check(
    !initialHud.mutePressed && initialHud.shakePressed,
    `Expected default Mute=false & Shake=true toggles on startup, got mute=${initialHud.mutePressed} shake=${initialHud.shakePressed}`,
  );
  check(
    initialHud.themeColor.toLowerCase() === '#0a0d12' && initialHud.brandTranslate === 'no',
    `Expected <meta name="theme-color" content="#0a0d12"> and translate="no" on brand, got theme="${initialHud.themeColor}" translate="${initialHud.brandTranslate}"`,
  );
  check(
    initialHud.canvasTabIndex === 0 && initialHud.canvasRole === 'application',
    `Expected focusable canvas (tabIndex=0, role="application"), got tabIndex=${initialHud.canvasTabIndex} role="${initialHud.canvasRole}"`,
  );
  check(
    initialHud.unaffordableHintExists && initialHud.buildButtonAriaOk,
    `Expected ARIA affordability wiring on build buttons (hintExists=${initialHud.unaffordableHintExists}, ariaOk=${initialHud.buildButtonAriaOk})`,
  );
  check(
    initialFont.minVisibleFontPx >= 11.99,
    `Expected live-DOM text floor >=12px, found ${initialFont.minVisibleFontPx}px (${initialFont.minVisibleFontSample})`,
  );

  let unitPx = 0;
  let breakerPx = 0;
  let runnerPx = 0;

  if (fullChecks) {
    const expectedCoreText = await evalJs(
      cdp,
      `(() => { const fmt = new Intl.NumberFormat(); return fmt.format(5000) + '/' + fmt.format(5000); })()`,
    );
    check(
      initialHud.coreText === expectedCoreText,
      `Expected Intl.NumberFormat formatted CORE counter ("${expectedCoreText}"), got "${initialHud.coreText}"`,
    );

    // 1c. Verify live Player Menu popover (decoupled from Dev Drawer), Shake toggle & Web Audio digital signal probe
    await setMenuPopover(cdp, true);
    const menuOpenHud = await readHud(cdp);
    const defaultRoomId = await evalJs(
      cdp,
      `document.getElementById('pf-coop-room-input')?.value ?? ''`,
    );
    check(
      menuOpenHud.menuOpen &&
        !menuOpenHud.devDrawerOpen &&
        menuOpenHud.menuSeed === 'Seed 1337' &&
        /^[a-z]+-[a-z0-9]{4}$/.test(defaultRoomId) &&
        defaultRoomId !== 'canyon-1' &&
        menuOpenHud.menuButtons.includes('Retry Seed') &&
        menuOpenHud.menuButtons.includes('New Seed'),
      `Expected live Player Menu popover open with pinned Seed 1337 & randomized room ID while Dev Drawer closed (open=${menuOpenHud.menuOpen}, devOpen=${menuOpenHud.devDrawerOpen}, seed="${menuOpenHud.menuSeed}", room="${defaultRoomId}", btns=${JSON.stringify(menuOpenHud.menuButtons)})`,
    );
    await clickSelectorTrusted(cdp, 'button.pf-btn-shake');
    await waitFrames(cdp, 2);
    const shakeOffHud = await readHud(cdp);
    check(
      !shakeOffHud.shakePressed,
      'Expected Shake button aria-pressed="false" after clicking Shake toggle in Menu',
    );
    await clickSelectorTrusted(cdp, 'button.pf-btn-shake');
    await waitFrames(cdp, 2);
    const shakeOnHud = await readHud(cdp);
    check(
      shakeOnHud.shakePressed,
      'Expected Shake button aria-pressed="true" after re-enabling Shake toggle in Menu',
    );
    await setMenuPopover(cdp, false);

    // Probe digital audio signal after real user gesture (multi-window retry avoids single-window CI audio scheduling races)
    const audioProbe = await evalJs(
      cdp,
      `(async () => {
        const probe = window.__pfAudioProbe;
        if (!probe) return { available: false };
        const stateDeadline = performance.now() + 1000;
        while (probe.getState() !== 'running' && performance.now() < stateDeadline) {
          await new Promise(r => setTimeout(r, 15));
        }
        let triggered1 = false;
        let peakUnmuted = 0;
        for (let attempt = 0; attempt < 3 && peakUnmuted <= 0.001; attempt++) {
          triggered1 = probe.triggerProbeCue() || triggered1;
          const winDeadline = performance.now() + 180;
          while (performance.now() < winDeadline) {
            peakUnmuted = Math.max(peakUnmuted, probe.samplePeak());
            if (peakUnmuted > 0.001) break;
            await new Promise(r => setTimeout(r, 8));
          }
        }
        return {
          available: true,
          state: probe.getState(),
          triggered1,
          peakUnmuted,
        };
      })()`,
    );
    check(
      audioProbe.available && audioProbe.state === 'running',
      `Expected Web Audio AudioContext running after user gesture [dpr=${dpr}], got ${JSON.stringify(audioProbe)}`,
    );
    check(
      audioProbe.triggered1 && audioProbe.peakUnmuted > 0.001,
      `Expected unmuted Web Audio digital signal peak > 0.001 [dpr=${dpr}], got ${JSON.stringify(audioProbe)}`,
    );

    // Press M hotkey to mute -> aria-pressed="true", localStorage persisted, digital peak <= 0.0005
    await pressKey(cdp, 'm', 'KeyM', 77);
    await waitFrames(cdp, 2);
    const mutedHud = await readHud(cdp);
    const mutedCheck = await evalJs(
      cdp,
      `(async () => {
        const probe = window.__pfAudioProbe;
        const decayDeadline = performance.now() + 900;
        let quietStreak = 0;
        while (probe && quietStreak < 6 && performance.now() < decayDeadline) {
          if (probe.samplePeak() <= 0.0005) {
            quietStreak++;
          } else {
            quietStreak = 0;
          }
          if (quietStreak < 6) {
            await new Promise(r => setTimeout(r, 15));
          }
        }
        const blocked = probe ? probe.triggerProbeCue() : false;
        let peakMuted = probe ? probe.samplePeak() : -1;
        for (let i = 0; i < 5 && probe; i++) {
          await new Promise(r => setTimeout(r, 10));
          peakMuted = Math.max(peakMuted, probe.samplePeak());
        }
        const stored = window.localStorage.getItem('pylonfall.audio.muted');
        return { blocked, peakMuted, stored };
      })()`,
    );
    check(
      mutedHud.mutePressed && mutedCheck.stored === '1',
      `Expected M hotkey to set Mute aria-pressed="true" and persist localStorage="1", got pressed=${mutedHud.mutePressed} stored="${mutedCheck.stored}"`,
    );
    check(
      !mutedCheck.blocked && mutedCheck.peakMuted <= 0.0005,
      `Expected muted Web Audio digital silence (<=0.0005) [dpr=${dpr}], got ${JSON.stringify(mutedCheck)}`,
    );

    // Unmute via Mute button -> aria-pressed="false" and signal restores > 0.001
    await clickButtonByPrefix(cdp, 'Mute');
    await waitFrames(cdp, 2);
    const unmutedCheck = await evalJs(
      cdp,
      `(async () => {
        await new Promise(r => setTimeout(r, 35));
        const probe = window.__pfAudioProbe;
        let triggered2 = false;
        let peakRestored = 0;
        for (let attempt = 0; attempt < 3 && peakRestored <= 0.001 && probe; attempt++) {
          triggered2 = probe.triggerProbeCue() || triggered2;
          const winDeadline = performance.now() + 180;
          while (performance.now() < winDeadline) {
            peakRestored = Math.max(peakRestored, probe.samplePeak());
            if (peakRestored > 0.001) break;
            await new Promise(r => setTimeout(r, 8));
          }
        }
        return { triggered2, peakRestored };
      })()`,
    );
    const unmutedHud = await readHud(cdp);
    check(
      !unmutedHud.mutePressed && unmutedCheck.triggered2 && unmutedCheck.peakRestored > 0.001,
      `Expected unmuting via Mute button to restore audio peak > 0.001 [dpr=${dpr}], got pressed=${unmutedHud.mutePressed} check=${JSON.stringify(unmutedCheck)}`,
    );

    await setDevDrawer(cdp, true);
    const devOpenHud = await waitForDevTick(cdp, 6);
    check(
      devOpenHud.devDrawerOpen && devOpenHud.devDrawerHeight > 40 && !devOpenHud.menuOpen,
      `Expected Dev telemetry drawer visible after clicking Dev toggle in Menu (open=${devOpenHud.devDrawerOpen}, h=${devOpenHud.devDrawerHeight}, menuOpen=${devOpenHud.menuOpen})`,
    );
    await setDevDrawer(cdp, false);
    const devClosedHud = await readHud(cdp);
    check(
      !devClosedHud.devDrawerOpen && devClosedHud.devDrawerHeight === 0,
      `Expected Dev telemetry drawer collapsed after second Dev toggle (open=${devClosedHud.devDrawerOpen}, h=${devClosedHud.devDrawerHeight})`,
    );

    // 1d. Verify non-colliding Field Guide (zero Legend/Inspector overlap, solo auto-pause, focus restore) & Esc brush disarm
    await clickSelectorTrusted(cdp, 'button.pf-legend-toggle');
    await waitForOverlaySettled(cdp, '#pf-legend-drawer', true);
    // Hover Core while Field Guide is open so both Legend & Hover Inspector are visibly rendered simultaneously
    await mouseMove(cdp, safeFrame.coreX, safeFrame.coreY);
    await waitFrames(cdp, 3);
    const legendOpenHud = await readHud(cdp);
    check(
      legendOpenHud.legendOpen &&
        legendOpenHud.matchState === 'paused' &&
        legendOpenHud.legendPausePillVisible,
      `Expected Field Guide to open and auto-pause solo LIVE match (open=${legendOpenHud.legendOpen}, matchState="${legendOpenHud.matchState}", pausePill=${legendOpenHud.legendPausePillVisible})`,
    );
    check(
      legendOpenHud.inspectorVisible &&
        legendOpenHud.legendRect !== null &&
        legendOpenHud.inspectorRect !== null &&
        !rectsOverlap(legendOpenHud.legendRect, legendOpenHud.inspectorRect),
      `Expected zero Field Guide / Hover Inspector overlap (legend=${JSON.stringify(legendOpenHud.legendRect)}, inspector=${JSON.stringify(legendOpenHud.inspectorRect)})`,
    );
    await pressKey(cdp, 'Escape', 'Escape', 27);
    await waitForOverlaySettled(cdp, '#pf-legend-drawer', false);
    await pollUntil(
      async () => {
        const h = await readHud(cdp);
        return !h.legendOpen && h.matchState === 'live';
      },
      { timeoutMs: 2500, intervalMs: 30, throwOnTimeout: false },
    );
    const legendClosedHud = await readHud(cdp);
    check(
      !legendClosedHud.legendOpen &&
        legendClosedHud.matchState === 'live' &&
        legendClosedHud.activeIsLegendToggle,
      `Expected Esc to close Field Guide, auto-resume LIVE, and restore focus to Legend trigger (open=${legendClosedHud.legendOpen}, matchState="${legendClosedHud.matchState}", restoredFocus=${legendClosedHud.activeIsLegendToggle})`,
    );

    // Esc with no overlays open disarms active build brush to neutral 'inspect'
    await pressKey(cdp, 'Escape', 'Escape', 27);
    await waitFrames(cdp, 2);
    const disarmedHud = await readHud(cdp);
    check(
      disarmedHud.pressedHotbarCount === 0 && disarmedHud.blueprintSpecName === 'Inspect Mode',
      `Expected Esc with no overlays open to disarm brush to Inspect Mode (pressed=${disarmedHud.pressedHotbarCount}, spec="${disarmedHud.blueprintSpecName}")`,
    );
    await clickButtonByPrefix(cdp, '1: Wall');
    await waitFrames(cdp, 2);

    // 2. Spawn a mixed 1k sandbox wave (polling UNITS in Dev Drawer) and verify COMBAT pill + all 3 enemy archetypes
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    await clickButtonByPrefix(cdp, '+1k', '#pf-dev-drawer');
    await pollUntil(
      async () => {
        const h = await readHud(cdp);
        return parseFormattedInt((h.units ?? '0').split('/')[0]) >= 500;
      },
      { timeoutMs: 8000, intervalMs: 60, throwOnTimeout: false },
    );
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    await mouseMove(cdp, 16, 16);
    await waitFrames(cdp, 4);
    const combatSpawnHud = await readHud(cdp);
    check(
      combatSpawnHud.matchState === 'combat' &&
        combatSpawnHud.state === 'COMBAT' &&
        combatSpawnHud.statePillVisible,
      `Expected live COMBAT status pill while enemies are active (matchState="${combatSpawnHud.matchState}", state="${combatSpawnHud.state}", pillVis=${combatSpawnHud.statePillVisible})`,
    );
    const swarmPng = await capturePng(cdp);
    unitPx = countPixelsInBoxCss(
      swarmPng,
      40,
      110,
      width - 40,
      height - 120,
      width,
      height,
      isUnitEmber,
    );
    breakerPx = countPixelsInBoxCss(
      swarmPng,
      40,
      110,
      width - 40,
      height - 120,
      width,
      height,
      isUnitBreaker,
    );
    runnerPx = countPixelsInBoxCss(
      swarmPng,
      40,
      110,
      width - 40,
      height - 120,
      width,
      height,
      isUnitRunner,
    );
    check(
      unitPx >= 100,
      `Expected >=100 visible Swarmer (ember) pixels on canvas [dpr=${dpr}], found ${unitPx}`,
    );
    check(
      breakerPx >= 20,
      `Expected >=20 visible Breaker (crimson) pixels on canvas [dpr=${dpr}], found ${breakerPx}`,
    );
    check(
      runnerPx >= 20,
      `Expected >=20 visible Runner (magenta) pixels on canvas [dpr=${dpr}], found ${runnerPx}`,
    );

    // 2b. Verify live passive credits tick up while LIVE without any building edit
    const creditsBeforeLive = initialHud.credits;
    let afterLiveHud = initialHud;
    await pollUntil(
      async () => {
        afterLiveHud = await readHud(cdp);
        return afterLiveHud.credits > creditsBeforeLive;
      },
      { timeoutMs: 8000, intervalMs: 80, throwOnTimeout: false },
    );
    check(
      afterLiveHud.credits > creditsBeforeLive,
      `Expected live passive CREDITS to increase while LIVE, stayed at ${creditsBeforeLive}->${afterLiveHud.credits}`,
    );
  }

  // Pause so units don't cover or attack placed walls
  await ensurePaused(cdp);
  await mouseMove(cdp, 16, 16);
  await waitFrames(cdp, 2);
  const pausedPng = await capturePng(cdp);

  // 3. Pick a clean open terrain coordinate near HUD-safe Core Plaza and verify click-to-wall pixel alignment
  const tilePx = safeFrame.tileCssPx;
  const openCandidates = [
    { x: Math.round(safeFrame.coreX + 5.5 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX - 5.5 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX + 4 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX - 4 * tilePx), y: safeFrame.coreY },
    { x: Math.round(safeFrame.coreX + 4.5 * tilePx), y: Math.round(safeFrame.coreY + 3.5 * tilePx) },
    { x: Math.round(safeFrame.coreX - 4.5 * tilePx), y: Math.round(safeFrame.coreY - 3.5 * tilePx) },
    { x: Math.round(safeFrame.coreX), y: Math.round(safeFrame.coreY + 5 * tilePx) },
  ];
  const target = findOpenTerrainPoint(pausedPng, width, height, openCandidates);
  assert(target !== null, `Could not find open dark terrain point in scenario "${name}"`);

  await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
  const wallsBefore = (await readHud(cdp)).walls;
  await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
  await mouseClick(cdp, target.x, target.y, 'left');
  await mouseMove(cdp, 16, 16);
  await stepTicks(cdp, 2);

  await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
  const afterPlaceHud = await readHud(cdp);
  await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
  await waitFrames(cdp, 2);
  const afterPlacePng = await capturePng(cdp);
  const placedHere = countPixelsNearCss(
    afterPlacePng,
    target.x,
    target.y,
    width,
    height,
    4,
    isWallBlue,
  );
  check(
    afterPlaceHud.walls === wallsBefore + 1,
    `Expected WALLS to increment from ${wallsBefore} to ${wallsBefore + 1}, got ${afterPlaceHud.walls}`,
  );
  check(
    placedHere.matches >= 4,
    `Wall pixel missing at clicked point (${target.x}, ${target.y}) [dpr=${dpr}]: matched ${placedHere.matches} wall-blue px (center rgb=${JSON.stringify(placedHere.centerRgb)})`,
  );

  // 4. Right-click at the EXACT same coordinate to erase the wall
  await mouseClick(cdp, target.x, target.y, 'right');
  // Move cursor away so hover outline doesn't sit on the erased cell
  await mouseMove(cdp, 16, 16);
  await stepTicks(cdp, 2);
  const afterEraseHud = await readHud(cdp);
  const afterErasePng = await capturePng(cdp);
  const erasedHere = countPixelsNearCss(
    afterErasePng,
    target.x,
    target.y,
    width,
    height,
    3,
    isWallBlue,
  );
  check(
    afterEraseHud.credits > afterPlaceHud.credits &&
      erasedHere.matches <= 1 &&
      erasedHere.matches < placedHere.matches,
    `Expected wall erased with refund at (${target.x}, ${target.y}) [dpr=${dpr}], credits=${afterPlaceHud.credits}->${afterEraseHud.credits}, wall-blue px=${erasedHere.matches}`,
  );

  if (fullChecks) {
    // 4b. Pre-click placement clarity: click-gated "Tile Occupied", passive "Needs Ore Vein",
    //     live cyan power-link preview + amber unpowered warning
    await mouseMove(cdp, safeFrame.coreX, safeFrame.coreY);
    await waitFrames(cdp, 3);
    const occupiedHoverHud = await readHud(cdp);
    check(
      !occupiedHoverHud.placementBadgeVisible,
      `Expected passive hover over Core to suppress "Tile Occupied" badge [dpr=${dpr}], got visible=${occupiedHoverHud.placementBadgeVisible} text="${occupiedHoverHud.placementBadgeText}"`,
    );
    await mouseClick(cdp, safeFrame.coreX, safeFrame.coreY, 'left');
    await waitFrames(cdp, 3);
    const occupiedClickHud = await readHud(cdp);
    check(
      occupiedClickHud.placementBadgeVisible &&
        occupiedClickHud.placementBadgeTone === 'error' &&
        occupiedClickHud.placementBadgeText === 'Tile Occupied',
      `Expected clicking occupied Core to pulse "Tile Occupied" badge [dpr=${dpr}], got visible=${occupiedClickHud.placementBadgeVisible} tone="${occupiedClickHud.placementBadgeTone}" text="${occupiedClickHud.placementBadgeText}"`,
    );

    await clickButtonByPrefix(cdp, '3: Extractor');
    await mouseMove(cdp, target.x, target.y);
    await waitFrames(cdp, 3);
    const invalidHoverHud = await readHud(cdp);
    check(
      invalidHoverHud.placementBadgeVisible &&
        invalidHoverHud.placementBadgeTone === 'error' &&
        invalidHoverHud.placementBadgeText === 'Needs Ore Vein',
      `Expected invalid-placement badge "Needs Ore Vein" when hovering Extractor on open ground [dpr=${dpr}], got visible=${invalidHoverHud.placementBadgeVisible} tone="${invalidHoverHud.placementBadgeTone}" text="${invalidHoverHud.placementBadgeText}"`,
    );

    // Hover a Pulse Turret inside Core 5-tile relay range (~3.5-4.5 tiles from Core) -> live cyan dashed power-link preview
    const poweredTarget = findOpenTerrainPoint(afterErasePng, width, height, [
      { x: Math.round(safeFrame.coreX + 4 * tilePx), y: safeFrame.coreY },
      { x: Math.round(safeFrame.coreX - 4 * tilePx), y: safeFrame.coreY },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY + 4 * tilePx) },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY - 4 * tilePx) },
      { x: Math.round(safeFrame.coreX + 3 * tilePx), y: Math.round(safeFrame.coreY + 3 * tilePx) },
      { x: Math.round(safeFrame.coreX - 3 * tilePx), y: Math.round(safeFrame.coreY - 3 * tilePx) },
    ]);
    assert(
      poweredTarget !== null,
      `Could not find open tile inside Core relay range for power-link preview check [dpr=${dpr}]`,
    );
    await clickButtonByPrefix(cdp, '4: Pulse');
    await mouseMove(cdp, poweredTarget.x, poweredTarget.y);
    await waitFrames(cdp, 3);
    const validPowerHoverHud = await readHud(cdp);
    check(
      validPowerHoverHud.blueprintSpecName === '4: Pulse' &&
        validPowerHoverHud.blueprintSpecText.includes('DMG'),
      `Expected Selected Blueprint Spec Strip to update to "4: Pulse" turret specs, got name="${validPowerHoverHud.blueprintSpecName}" specs="${validPowerHoverHud.blueprintSpecText}"`,
    );
    const previewPng = await capturePng(cdp);
    const midLinkX = Math.round((safeFrame.coreX + poweredTarget.x) * 0.5);
    const midLinkY = Math.round((safeFrame.coreY + poweredTarget.y) * 0.5);
    const previewLinkPx = countPixelsNearCss(
      previewPng,
      midLinkX,
      midLinkY,
      width,
      height,
      10,
      isPowerPreviewCyan,
    );
    check(
      !validPowerHoverHud.placementBadgeVisible,
      `Expected no warning badge when hovering powered Pulse Turret inside Core range, got "${validPowerHoverHud.placementBadgeText}"`,
    );
    check(
      previewLinkPx.matches >= 4,
      `Expected live cyan power-link preview pixels midway between Core and (${poweredTarget.x}, ${poweredTarget.y}) [dpr=${dpr}], matched ${previewLinkPx.matches}`,
    );

    // Hover Pulse Turret outside Core 12-tile relay range on a buildable canyon tile -> amber unpowered warning badge
    const farCandidates = [];
    for (const dxTiles of [19, 22, -19, -22]) {
      for (const dyTiles of [0, -2.5, 2.5, -5, 5, -7.5, 7.5]) {
        farCandidates.push({
          x: Math.max(40, Math.min(width - 40, Math.round(safeFrame.coreX + dxTiles * tilePx))),
          y: Math.max(
            safeFrame.topInset + 12,
            Math.min(height - safeFrame.bottomInset - 12, Math.round(safeFrame.coreY + dyTiles * tilePx)),
          ),
        });
      }
    }
    const farBuildable = findOpenTerrainPoint(
      afterErasePng,
      width,
      height,
      farCandidates,
      isBuildableFloor,
    );
    assert(
      farBuildable !== null,
      `Expected buildable terrain outside Core power range [dpr=${dpr}]`,
    );
    await mouseMove(cdp, farBuildable.x, farBuildable.y);
    await waitFrames(cdp, 3);
    const unpoweredHoverHud = await readHud(cdp);
    check(
      unpoweredHoverHud.placementBadgeVisible &&
        unpoweredHoverHud.placementBadgeTone === 'warn' &&
        unpoweredHoverHud.placementBadgeText.includes('Out of Power Range'),
      `Expected amber unpowered warning badge when hovering Pulse outside Core range [dpr=${dpr}], got visible=${unpoweredHoverHud.placementBadgeVisible} tone="${unpoweredHoverHud.placementBadgeTone}" text="${unpoweredHoverHud.placementBadgeText}"`,
    );

    // Clear hover cursor & return to Wall tool cleanly for downstream checks
    await mouseMove(cdp, 16, 16);
    await clickButtonByPrefix(cdp, '1: Wall');
    await waitFrames(cdp, 2);

    // 4c. Keyboard canvas reticle: focusable canvas, Arrow steps without panning,
    //     WASD pan suppresses refreshHoverFromLastPointer, Enter places, Delete erases, aria-live="polite"
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    await mouseMove(cdp, 16, 16);
    await focusStageCanvas(cdp);
    let kbdFocusHud = await readHud(cdp);
    await pollUntil(
      async () => {
        kbdFocusHud = await readHud(cdp);
        return kbdFocusHud.tileLiveText.includes('Core HQ');
      },
      { timeoutMs: 2500, intervalMs: 30, throwOnTimeout: false },
    );
    check(
      kbdFocusHud.tileLiveAttr === 'polite' && kbdFocusHud.tileLiveText.includes('Core HQ'),
      `Expected canvas focus to announce Core HQ via aria-live="polite", got live="${kbdFocusHud.tileLiveAttr}" text="${kbdFocusHud.tileLiveText}"`,
    );
    for (let step = 0; step < 4; step++) {
      await pressKey(cdp, 'ArrowRight', 'ArrowRight', 39);
    }
    await waitFrames(cdp, 3);
    const kbdStepHud = await readHud(cdp);
    const kbdStepPng = await capturePng(cdp);
    const coreAfterArrow = countPixelsNearCss(
      kbdStepPng,
      safeFrame.coreX,
      safeFrame.coreY,
      width,
      height,
      6,
      isCoreCyan,
    );
    check(
      kbdStepHud.tileLiveText.includes('tile 44, 40'),
      `Expected 4x ArrowRight to step keyboard reticle to tile 44, 40, got "${kbdStepHud.tileLiveText}"`,
    );
    check(
      coreAfterArrow.matches >= 4,
      `Expected ArrowRight on focused canvas NOT to pan camera (Core cyan px at center=${coreAfterArrow.matches})`,
    );
    // WASD pan while keyboard reticle is active must keep refreshHoverFromLastPointer suppressed
    await holdKey(cdp, 'd', 'KeyD', 120);
    await waitFrames(cdp, 3);
    const kbdAfterWasdHud = await readHud(cdp);
    check(
      kbdAfterWasdHud.tileLiveText.includes('tile 44, 40'),
      `Expected WASD pan to suppress refreshHoverFromLastPointer and keep reticle at tile 44, 40, got "${kbdAfterWasdHud.tileLiveText}"`,
    );
    await pressKey(cdp, 'c', 'KeyC', 67);
    await waitFrames(cdp, 3);
    await pressKey(cdp, 'Enter', 'Enter', 13);
    await stepTicks(cdp, 2);
    const kbdPlacedHud = await readHud(cdp);
    check(
      kbdPlacedHud.tileLiveText.includes('Wall') && kbdPlacedHud.tileLiveText.includes('tile 44, 40'),
      `Expected Enter at keyboard reticle to place Wall at tile 44, 40, got "${kbdPlacedHud.tileLiveText}"`,
    );
    await pressKey(cdp, 'Delete', 'Delete', 46);
    await stepTicks(cdp, 2);
    const kbdErasedHud = await readHud(cdp);
    check(
      !kbdErasedHud.tileLiveText.includes('Wall') && kbdErasedHud.tileLiveText.includes('tile 44, 40'),
      `Expected Delete at keyboard reticle to erase Wall at tile 44, 40, got "${kbdErasedHud.tileLiveText}"`,
    );
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    // Real pointermove restores pointer hover cleanly
    await mouseMove(cdp, safeFrame.coreX, safeFrame.coreY);
    await waitFrames(cdp, 3);
    const restoredPointerHud = await readHud(cdp);
    check(
      restoredPointerHud.inspectorTitleText === 'Core HQ',
      `Expected real pointermove over Core to restore pointer hover inspection, got "${restoredPointerHud.inspectorTitleText}"`,
    );
    await mouseMove(cdp, 16, 16);
    await waitFrames(cdp, 2);
  }

  // 5. Relay Pylon power-link visual + Zoom-under-cursor anchor + Zoom-preserving Center + WASD pan + Timeline Rewind/Branch visual truth
  if (testZoomPanRewind) {
    const startCoreArea = countPixelsNearCss(
      pausedPng,
      safeFrame.coreX,
      safeFrame.coreY,
      width,
      height,
      20,
      isCoreCyan,
    );

    // Select Relay Pylon tool and place one inside Core power range (~4 tiles from HUD-safe Core)
    await clickButtonByPrefix(cdp, '2: Relay Pylon');
    const pylonTarget = findOpenTerrainPoint(afterErasePng, width, height, [
      { x: Math.round(safeFrame.coreX + 4 * tilePx), y: safeFrame.coreY },
      { x: Math.round(safeFrame.coreX - 4 * tilePx), y: safeFrame.coreY },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY + 4 * tilePx) },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY - 4 * tilePx) },
    ]);
    assert(pylonTarget !== null, 'Could not find open tile near Core for Relay Pylon check');
    await mouseClick(cdp, pylonTarget.x, pylonTarget.y, 'left');
    await mouseMove(cdp, 16, 16);
    await stepTicks(cdp, 2);
    const pylonHud = await readHud(cdp);
    const pylonPng = await capturePng(cdp);
    const pylonPx = countPixelsNearCss(
      pylonPng,
      pylonTarget.x,
      pylonTarget.y,
      width,
      height,
      5,
      isPylonIndigo,
    );
    check(
      pylonHud.grid.startsWith('1/1'),
      `Expected GRID HUD "1/1" after placing Relay Pylon near Core, got "${pylonHud.grid}"`,
    );
    check(
      pylonPx.matches >= 4,
      `Expected Relay Pylon pixels at (${pylonTarget.x}, ${pylonTarget.y}), matched ${pylonPx.matches}`,
    );

    // Erase the Relay Pylon and return to Wall tool
    await mouseClick(cdp, pylonTarget.x, pylonTarget.y, 'right');
    await stepTicks(cdp, 2);
    const afterPylonEraseHud = await readHud(cdp);
    check(
      afterPylonEraseHud.grid === 'Ready',
      `Expected GRID HUD "Ready" after erasing Relay Pylon, got "${afterPylonEraseHud.grid}"`,
    );
    await clickButtonByPrefix(cdp, '1: Wall');

    // Place wall again at target
    await mouseClick(cdp, target.x, target.y, 'left');
    await stepTicks(cdp, 2);

    // Zoom IN directly at (target.x, target.y) — wall must remain under cursor
    await mouseWheelZoom(cdp, target.x, target.y, -240);
    await mouseWheelZoom(cdp, target.x, target.y, -240);
    const zoomedPng = await capturePng(cdp);
    const zoomedHere = countPixelsNearCss(
      zoomedPng,
      target.x,
      target.y,
      width,
      height,
      5,
      isWallBlue,
    );
    check(
      zoomedHere.matches >= 8,
      `After wheel-zoom at (${target.x}, ${target.y}), wall drifted away from cursor (matched ${zoomedHere.matches} wall-blue px)`,
    );

    // Pan right with KeyD, then click a fresh open spot and verify alignment
    await holdKey(cdp, 'd', 'KeyD', 220);
    await mouseMove(cdp, 16, 16);
    await waitFrames(cdp, 4);

    const pannedPng = await capturePng(cdp);
    const panCandidates = [];
    for (const fx of [0.44, 0.52, 0.36, 0.6, 0.28, 0.68]) {
      for (const fy of [0.5, 0.42, 0.58, 0.34, 0.66]) {
        panCandidates.push({
          x: Math.round(width * fx),
          y: Math.round(height * fy),
        });
      }
    }
    // Exclude #0a0d12 canvas void (b=18) so post-pan lookup stays strictly on in-bounds floor (b>=24)
    const isInBoundsBuildableFloor = (px) => isBuildableFloor(px) && px.b >= 22;
    let panTarget = null;
    for (const cand of panCandidates) {
      const openHit = findOpenTerrainPoint(
        pannedPng,
        width,
        height,
        [cand],
        isInBoundsBuildableFloor,
      );
      if (openHit === null) continue;
      await mouseMove(cdp, openHit.x, openHit.y);
      await waitFrames(cdp, 2);
      const hoverHud = await readHud(cdp);
      if (!hoverHud.placementBadgeVisible) {
        panTarget = openHit;
        break;
      }
    }
    assert(panTarget !== null, 'Could not find valid buildable open tile after WASD pan');
    await mouseClick(cdp, panTarget.x, panTarget.y, 'left');
    await mouseMove(cdp, 16, 16);
    await stepTicks(cdp, 2);
    await waitFrames(cdp, 3);
    const afterPanPlacePng = await capturePng(cdp);
    const panPlaced = countPixelsNearCss(
      afterPanPlacePng,
      panTarget.x,
      panTarget.y,
      width,
      height,
      5,
      isWallBlue,
    );
    check(
      panPlaced.matches >= 8,
      `After WASD pan, wall pixel missing at (${panTarget.x}, ${panTarget.y}) (matched ${panPlaced.matches} wall-blue px)`,
    );

    // Verify manual Center (C) re-centers on Core while PRESERVING player zoom level
    await pressKey(cdp, 'c', 'KeyC', 67);
    await waitFrames(cdp, 4);
    const centeredZoomedPng = await capturePng(cdp);
    const centeredZoomedCore = countPixelsNearCss(
      centeredZoomedPng,
      safeFrame.coreX,
      safeFrame.coreY,
      width,
      height,
      6,
      isCoreCyan,
    );
    const centeredZoomedArea = countPixelsNearCss(
      centeredZoomedPng,
      safeFrame.coreX,
      safeFrame.coreY,
      width,
      height,
      20,
      isCoreCyan,
    );
    check(
      centeredZoomedCore.matches >= 4 &&
        centeredZoomedArea.matches > Math.round(startCoreArea.matches * 1.4),
      `Expected Center (C) to center Core while preserving zoomed-in scale (centerPx=${centeredZoomedCore.matches}, zoomedArea=${centeredZoomedArea.matches} vs fitArea=${startCoreArea.matches})`,
    );

    // Rewind to tick 0 via promoted player-facing Timeline pill & panel (outside Dev Drawer)
    // Move pointer off map so hover ghost does not sit on vacated cells
    await mouseMove(cdp, 16, 16);
    await setTimelinePanel(cdp, true);
    const timelineOpenHud = await readHud(cdp);
    check(
      timelineOpenHud.timelineOpen &&
        !timelineOpenHud.devDrawerOpen &&
        timelineOpenHud.timelinePillText.startsWith('Timeline ·'),
      `Expected player-facing Timeline panel open outside Dev Drawer (open=${timelineOpenHud.timelineOpen}, devOpen=${timelineOpenHud.devDrawerOpen}, pill="${timelineOpenHud.timelinePillText}")`,
    );
    await clickButtonByPrefix(cdp, '+ Bookmark', '#pf-timeline-panel');
    await waitFrames(cdp, 2);
    const bookmarkedHud = await readHud(cdp);
    check(
      bookmarkedHud.timelineBookmarkCount >= 1,
      `Expected + Bookmark to pin a local timeline bookmark, count=${bookmarkedHud.timelineBookmarkCount}`,
    );
    await scrubRewindToTick(cdp, 0);
    await waitFrames(cdp, 8);
    // Test Escape works even while <input type="range"> scrubber is focused (closes Timeline panel)
    await evalJs(cdp, `document.getElementById('pf-rewind-scrubber')?.focus();`);
    await pressKey(cdp, 'Escape', 'Escape', 27);
    await waitFrames(cdp, 2);
    const escFromRangeHud = await readHud(cdp);
    check(
      !escFromRangeHud.timelineOpen,
      'Expected Escape while <input type="range"> scrubber is focused to close Timeline panel',
    );
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    const rewoundHud = await readHud(cdp);
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    // Zoom back out to fit zoom & re-center before checking walls / running 5b
    await mouseWheelZoom(cdp, safeFrame.coreX, safeFrame.coreY, 240);
    await mouseWheelZoom(cdp, safeFrame.coreX, safeFrame.coreY, 240);
    await clickButtonByPrefix(cdp, 'Center');
    await mouseMove(cdp, 16, 16);
    await waitFrames(cdp, 4);
    const rewoundFitPng = await capturePng(cdp);
    const rewoundWall = countPixelsNearCss(
      rewoundFitPng,
      target.x,
      target.y,
      width,
      height,
      4,
      isWallBlue,
    );
    check(
      rewoundHud.tick === 0 && rewoundHud.state.includes('REWIND'),
      `Expected tick 0 REWIND state after scrub, got tick=${rewoundHud.tick} state="${rewoundHud.state}"`,
    );
    check(
      rewoundWall.matches <= 1 &&
        rewoundWall.matches < placedHere.matches &&
        rewoundFitPng.width > 0,
      `Expected placed wall to disappear after rewind to tick 0, found ${rewoundWall.matches} wall-blue px`,
    );

    // Branch Here via Timeline panel -> branchId increments to #1 AND lands PAUSED (pause-on-rewind)
    await setTimelinePanel(cdp, true);
    await clickButtonByPrefix(cdp, 'Branch Here', '#pf-timeline-panel');
    await waitFrames(cdp, 6);
    await setTimelinePanel(cdp, false);
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    const branchedHud = await readHud(cdp);
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    check(
      branchedHud.branch === '#1' && branchedHud.matchState === 'paused',
      `Expected BRANCH #1 and PAUSED state after Branch Here (pause-on-rewind), got branch="${branchedHud.branch}" matchState="${branchedHud.matchState}"`,
    );

    // 5b. Live multi-turret combat check: relay chain + Pulse & Laser turrets firing & killing swarmers
    await ensurePaused(cdp);
    await clickButtonByPrefix(cdp, 'Center');
    await waitFrames(cdp, 4);
    const combatFrame = await readHudSafeFrame(cdp, width, height);
    const combatTilePx = combatFrame.tileCssPx;
    const combatBasePng = await capturePng(cdp);

    // Build a 4-hop Relay Pylon chain east from HUD-safe Core (hop 1 <= 5t Core range, hops 2..4 <= 12t Pylon range)
    await clickButtonByPrefix(cdp, '2: Relay Pylon');
    const centerX = combatFrame.coreX;
    const centerY = combatFrame.coreY;
    const hopOffsets = [4.0, 10.0, 16.0, 21.0].map((t) => Math.round(t * combatTilePx));
    const hop1DyScan = [0, -1, 1, -2, 2].map((t) => Math.round(t * combatTilePx));
    const dyScanOffsets = [0, -1.2, 1.2, -2.4, 2.4, -3.8, 3.8, -5.2, 5.2, -6.6, 6.6, -8, 8].map(
      (t) => Math.round(t * combatTilePx),
    );
    const minPlayableY = combatFrame.topInset + 12;
    const maxPlayableY = height - combatFrame.bottomInset - 12;
    let chainY = centerY;
    let lastHop = { x: centerX, y: centerY };
    for (let hopIdx = 0; hopIdx < hopOffsets.length; hopIdx++) {
      const dx = hopOffsets[hopIdx];
      const scanList = hopIdx === 0 ? hop1DyScan : dyScanOffsets;
      const hopCandidates = scanList.map((dy) => ({
        x: centerX + dx,
        y: Math.max(minPlayableY, Math.min(maxPlayableY, chainY + dy)),
      }));
      const hopPt = findOpenTerrainPoint(
        combatBasePng,
        width,
        height,
        hopCandidates,
        isBuildableFloor,
      );
      assert(hopPt !== null, `Could not find buildable canyon tile for Relay Pylon hop dx=${dx}`);
      await mouseClick(cdp, hopPt.x, hopPt.y, 'left');
      chainY = hopPt.y;
      lastHop = hopPt;
    }

    // Place a Pulse turret & Mortar turret behind the forward Relay Pylon so they shred incoming waves before Runners reach them
    const pulseCandidates = [];
    for (const dxTiles of [-1.5, -2.5, 1.5, 2.5, -3.5, 3.5]) {
      for (const dyTiles of [-1.5, -2.5, 1.5, 2.5, -3.5, 3.5, 0, -4.5, 4.5]) {
        pulseCandidates.push({
          x: Math.min(width - 40, Math.round(lastHop.x + dxTiles * combatTilePx)),
          y: Math.max(
            minPlayableY,
            Math.min(maxPlayableY, Math.round(lastHop.y + dyTiles * combatTilePx)),
          ),
        });
      }
    }
    const pulsePt = findOpenTerrainPoint(
      combatBasePng,
      width,
      height,
      pulseCandidates,
      isBuildableFloor,
    );
    assert(pulsePt !== null, 'Could not find buildable tile for Pulse turret');
    await clickButtonByPrefix(cdp, '4: Pulse');
    await mouseClick(cdp, pulsePt.x, pulsePt.y, 'left');

    const mortarCandidates = [];
    for (const dxTiles of [-2.2, -1.2, 0, 1.2, 2.2, -3.2, 3.2]) {
      for (const dyTiles of [1.5, -1.5, 2.6, -2.6, 3.8, -3.8, 0, 5.0, -5.0]) {
        const cand = {
          x: Math.min(width - 40, Math.round(lastHop.x + dxTiles * combatTilePx)),
          y: Math.max(
            minPlayableY,
            Math.min(maxPlayableY, Math.round(lastHop.y + dyTiles * combatTilePx)),
          ),
        };
        if (
          Math.hypot(cand.x - pulsePt.x, cand.y - pulsePt.y) >=
          Math.max(10, Math.round(1.6 * combatTilePx))
        ) {
          mortarCandidates.push(cand);
        }
      }
    }
    const mortarPt = findOpenTerrainPoint(
      combatBasePng,
      width,
      height,
      mortarCandidates,
      isBuildableFloor,
    );
    assert(mortarPt !== null, 'Could not find buildable tile for Mortar turret');
    await clickButtonByPrefix(cdp, '6: Mortar');
    await mouseClick(cdp, mortarPt.x, mortarPt.y, 'left');
    await mouseMove(cdp, 16, 16);

    await stepTicks(cdp, 2);
    const turretPlacedPng = await capturePng(cdp);
    const pulsePlaced = countPixelsNearCss(
      turretPlacedPng,
      pulsePt.x,
      pulsePt.y,
      width,
      height,
      6,
      isPulseEmerald,
    );
    check(
      pulsePlaced.matches >= 4,
      `Expected powered Pulse turret emerald pixels at (${pulsePt.x}, ${pulsePt.y}), matched ${pulsePlaced.matches}`,
    );

    // Spawn a dense mixed wave and unpause so powered turrets fire & kill approaching enemies
    await clickButtonByPrefix(cdp, '+5k', '#pf-dev-drawer');
    await clickButtonByPrefix(cdp, 'Play');
    let combatHud = await readHud(cdp);
    let maxPulseFxPx = 0;
    await pollUntil(
      async () => {
        combatHud = await readHud(cdp);
        if (combatHud.kills >= 1 && maxPulseFxPx < 6) {
          const fxPng = await capturePng(cdp);
          const sampledPx = countPixelsInBoxCss(
            fxPng,
            Math.max(20, pulsePt.x - 60),
            Math.max(100, pulsePt.y - 80),
            Math.min(width - 20, pulsePt.x + 60),
            Math.min(height - 100, pulsePt.y + 80),
            width,
            height,
            isPulseEmerald,
          );
          maxPulseFxPx = Math.max(maxPulseFxPx, sampledPx);
        }
        return combatHud.kills >= 5 && maxPulseFxPx >= 6;
      },
      { timeoutMs: 10000, intervalMs: 140, throwOnTimeout: false },
    );
    check(
      combatHud.kills >= 5,
      `Expected live turret combat to record >=5 KILLS, got ${combatHud.kills}`,
    );
    check(
      maxPulseFxPx >= 6,
      `Expected visible turret/bolt emerald pixels near combat frontline, found ${maxPulseFxPx}`,
    );

    // 5c. Live Defeat overlay scorecard, native modal Tab focus-trap, Retry Same Seed, New Seed & JSHeapUsedSize check
    const heapBeforeDefeat = await readJsHeapUsedBytes(cdp);
    await mouseClick(cdp, pulsePt.x, pulsePt.y, 'right');
    await mouseClick(cdp, mortarPt.x, mortarPt.y, 'right');
    await clickButtonByPrefix(cdp, '+5k', '#pf-dev-drawer');
    let defeatHud = await readHud(cdp);
    await pollUntil(
      async () => {
        defeatHud = await readHud(cdp);
        return defeatHud.dialogOpen;
      },
      { timeoutMs: 24000, intervalMs: 150, throwOnTimeout: false },
    );
    if (defeatHud.dialogOpen) {
      await waitForOverlaySettled(cdp, 'dialog.pf-match-dialog', true);
      defeatHud = await readHud(cdp);
    }
    check(
      defeatHud.dialogOpen &&
        defeatHud.dialogOutcome === 'defeat' &&
        defeatHud.dialogTitle === 'DEFEAT',
      `Expected Defeat modal dialog after Core breach (open=${defeatHud.dialogOpen}, outcome="${defeatHud.dialogOutcome}", title="${defeatHud.dialogTitle}", state="${defeatHud.state}")`,
    );
    if (defeatHud.dialogOpen) {
      const expectedStats = [
        'Time Survived',
        'Wave Reached',
        'Core HP Left',
        'Enemies Defeated',
        'Peak Income/s',
        'Buildings / Pylons Lost',
        'Map Seed',
      ];
      for (const statLabel of expectedStats) {
        const val = defeatHud.dialogStats[statLabel] ?? '';
        check(
          val.length > 0 && val !== '—',
          `Expected Defeat scorecard stat "${statLabel}" populated, got "${val}"`,
        );
      }
      const expectedButtons = [
        'Retry Same Seed',
        'New Seed',
        'Rewind 15s & Retry',
        'Continue Sandbox',
      ];
      check(
        expectedButtons.every((lbl) => defeatHud.dialogButtons.includes(lbl)),
        `Expected all 4 scorecard action buttons ${JSON.stringify(expectedButtons)}, got ${JSON.stringify(defeatHud.dialogButtons)}`,
      );
      check(
        defeatHud.activeInDialog && defeatHud.activeText === 'Retry Same Seed',
        `Expected Defeat modal autofocus on "Retry Same Seed", got inDialog=${defeatHud.activeInDialog} active="${defeatHud.activeText}"`,
      );

      // Verify native modal Tab focus-trap: page behind <dialog:modal> stays strictly inert
      // (focus never escapes to background HUD controls) and cycles across all 4 modal buttons
      const seenFocusedButtons = new Set([defeatHud.activeText]);
      let focusEscapedToPage = false;
      for (let tabStep = 0; tabStep < 8; tabStep++) {
        await pressKey(cdp, 'Tab', 'Tab', 9);
        await waitFrames(cdp, 1);
        const tabHud = await readHud(cdp);
        if (tabHud.activeEscapedToPage) {
          focusEscapedToPage = true;
          break;
        }
        if (tabHud.activeInDialog && tabHud.activeText) {
          seenFocusedButtons.add(tabHud.activeText);
        }
      }
      check(
        !focusEscapedToPage && seenFocusedButtons.size >= 4,
        `Expected modal Tab focus-trap to keep background inert and visit all 4 dialog buttons, escapedToPage=${focusEscapedToPage} visited=${JSON.stringify([...seenFocusedButtons])}`,
      );

      // Canvas keyboard hotkeys must stay blocked while Victory/Defeat <dialog> is open
      const toolBeforeDialogKey = (await readHud(cdp)).pressedHotbarLabel;
      await pressKey(cdp, '2', 'Digit2', 50);
      await pressKey(cdp, 'x', 'KeyX', 88);
      await waitFrames(cdp, 2);
      const afterDialogKeyHud = await readHud(cdp);
      check(
        afterDialogKeyHud.dialogOpen &&
          afterDialogKeyHud.pressedHotbarLabel === toolBeforeDialogKey,
        `Expected open Defeat <dialog> to block canvas hotkeys (before="${toolBeforeDialogKey}", after="${afterDialogKeyHud.pressedHotbarLabel}", open=${afterDialogKeyHud.dialogOpen})`,
      );

      const originalSeed = defeatHud.dialogStats['Map Seed'] ?? '';

      // Verify 1-click Copy Run Summary (clipboard path + blocked-clipboard manual fallback)
      await clickButtonByPrefix(cdp, 'Copy Run Summary', 'dialog.pf-match-dialog');
      await waitFrames(cdp, 3);
      const afterCopySummaryHud = await readHud(cdp);
      check(
        afterCopySummaryHud.dialogCopyStatusVisible &&
          afterCopySummaryHud.dialogCopyStatusRole === 'status' &&
          afterCopySummaryHud.dialogCopyStatusText.includes('Run summary copied') &&
          afterCopySummaryHud.dialogLastCopiedSummary.includes('Pylon Fall Run Summary') &&
          afterCopySummaryHud.dialogLastCopiedSummary.includes('Outcome: DEFEAT') &&
          afterCopySummaryHud.dialogLastCopiedSummary.includes(`Map Seed: ${originalSeed}`),
        `Expected Copy Run Summary to copy structured telemetry with role="status", got vis=${afterCopySummaryHud.dialogCopyStatusVisible} role="${afterCopySummaryHud.dialogCopyStatusRole}" text="${afterCopySummaryHud.dialogCopyStatusText}" payloadLen=${afterCopySummaryHud.dialogLastCopiedSummary.length}`,
      );

      // Verify manual fallback textarea appears when clipboard + execCommand are blocked
      await evalJs(
        cdp,
        `(() => {
          window.__pfOrigClipboard = navigator.clipboard;
          window.__pfOrigExecCommand = document.execCommand;
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: () => Promise.reject(new Error('blocked')) },
          });
          document.execCommand = () => false;
        })()`,
      );
      try {
        await clickButtonByPrefix(cdp, 'Copy Run Summary', 'dialog.pf-match-dialog');
        await waitFrames(cdp, 3);
        const fallbackHud = await readHud(cdp);
        check(
          fallbackHud.dialogCopyFallbackVisible &&
            fallbackHud.dialogCopyFallbackValue.includes('Pylon Fall Run Summary') &&
            fallbackHud.dialogCopyStatusText.includes('Clipboard blocked'),
          `Expected blocked clipboard to reveal selectable Run Summary fallback textarea, got visible=${fallbackHud.dialogCopyFallbackVisible} status="${fallbackHud.dialogCopyStatusText}"`,
        );
      } finally {
        await evalJs(
          cdp,
          `(() => {
            if ('__pfOrigClipboard' in window) {
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: window.__pfOrigClipboard,
              });
              delete window.__pfOrigClipboard;
            }
            if ('__pfOrigExecCommand' in window) {
              document.execCommand = window.__pfOrigExecCommand;
              delete window.__pfOrigExecCommand;
            }
          })()`,
        );
      }

      // Click Retry Same Seed inside <dialog> -> closes modal, restarts Wave 1 LIVE with the exact same seed
      await clickButtonByPrefix(cdp, 'Retry Same Seed', 'dialog.pf-match-dialog');
      await waitForOverlaySettled(cdp, 'dialog.pf-match-dialog', false);
      await waitForSimReady(cdp, 2);
      await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
      const restartedHud = await readHud(cdp);
      await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
      check(
        !restartedHud.dialogOpen &&
          !restartedHud.readyCardVisible &&
          restartedHud.matchState === 'live' &&
          restartedHud.waveBadge.includes('WAVE 1/5'),
        `Expected Retry Same Seed to close Defeat dialog and restart Wave 1 LIVE without Ready Gate (open=${restartedHud.dialogOpen}, readyCard=${restartedHud.readyCardVisible}, matchState="${restartedHud.matchState}", wave="${restartedHud.waveBadge}")`,
      );
      check(
        originalSeed.length > 0 && restartedHud.devSeed === originalSeed,
        `Expected Retry Same Seed to preserve seed "${originalSeed}", got "${restartedHud.devSeed}"`,
      );

      // Verify New Seed action in Player Menu enters READY gate at tick 0 with a fresh seed
      await setMenuPopover(cdp, true);
      await clickButtonByPrefix(cdp, 'New Seed', '#pf-player-menu');
      await waitForOverlaySettled(cdp, '#pf-player-menu', false);
      await waitForSimReady(cdp, 0);
      await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
      const newSeedHud = await readHud(cdp);
      await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
      check(
        newSeedHud.matchState === 'ready' &&
          newSeedHud.state === 'READY' &&
          newSeedHud.readyCardVisible &&
          newSeedHud.tick === 0,
        `Expected Menu New Seed to enter READY gate at tick 0 (matchState="${newSeedHud.matchState}", state="${newSeedHud.state}", card=${newSeedHud.readyCardVisible}, tick=${newSeedHud.tick})`,
      );
      check(
        newSeedHud.devSeed.length > 0 && newSeedHud.devSeed !== originalSeed,
        `Expected Menu New Seed to generate a fresh seed differing from "${originalSeed}", got "${newSeedHud.devSeed}"`,
      );

      // Re-pin seed 1337 in Ready-Up before fixed-coordinate Laser placement affordability check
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
      const rePinnedSeedHud = await pollUntil(
        async () => {
          const h = await readHud(cdp);
          return h.devSeed === '1337' && h.tick === 0 ? h : null;
        },
        {
          timeoutMs: 5000,
          intervalMs: 40,
          throwOnTimeout: false,
          description: 're-pin seed 1337 in Ready-Up',
        },
      );
      check(
        rePinnedSeedHud !== null,
        `Expected Ready-Up seed blur to re-pin live sim seed to 1337, got "${(await readHud(cdp)).devSeed}"`,
      );

      // Verify live ARIA affordability transition when spending credits below blueprint costs (650 cr -> 5x 120 cr Lasers = 50 cr left)
      await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
      await mouseMove(cdp, 16, 16);
      await clickButtonByPrefix(cdp, '7: Laser');
      await focusStageCanvas(cdp);
      await waitFrames(cdp, 2);
      await pressKey(cdp, 'ArrowRight', 'ArrowRight', 39);
      for (let k = 0; k < 4; k++) {
        await pressKey(cdp, 'ArrowRight', 'ArrowRight', 39);
        await pressKey(cdp, 'Enter', 'Enter', 13);
      }
      await pressKey(cdp, 'ArrowDown', 'ArrowDown', 40);
      await pressKey(cdp, 'Enter', 'Enter', 13);
      await pressKey(cdp, 'ArrowDown', 'ArrowDown', 40);
      await pressKey(cdp, 'Enter', 'Enter', 13);
      await stepTicks(cdp, 3);
      await ensurePaused(cdp);
      await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
      const lowCreditHud = await readHud(cdp);
      check(
        lowCreditHud.unaffordableButtonCount >= 1 && lowCreditHud.buildButtonAriaOk,
        `Expected unaffordable build buttons to expose aria-describedby="pf-unaffordable-hint" when credits=${lowCreditHud.credits}, got unaffordable=${lowCreditHud.unaffordableButtonCount} ariaOk=${lowCreditHud.buildButtonAriaOk}`,
      );
      await clickButtonByPrefix(cdp, '1: Wall');

      // Verify JSHeapUsedSize does not regress unboundedly across full match restart cycles
      const heapAfterRestart = await readJsHeapUsedBytes(cdp);
      const heapDeltaMb = (heapAfterRestart - heapBeforeDefeat) / (1024 * 1024);
      const heapTotalMb = heapAfterRestart / (1024 * 1024);
      check(
        heapAfterRestart > 0 && heapDeltaMb <= 40 && heapTotalMb <= 220,
        `Expected bounded JSHeapUsedSize across restarts (before=${(heapBeforeDefeat / (1024 * 1024)).toFixed(1)}MB, after=${heapTotalMb.toFixed(1)}MB, delta=${heapDeltaMb.toFixed(1)}MB)`,
      );
    }
  }

  // 6. Dynamic viewport resize without reload -> verify click-to-wall still aligns
  if (testResize) {
    const newW = 1280;
    const newH = 720;
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: newW,
      height: newH,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('resize'));`);
    await waitFrames(cdp, 8);

    const resizedFrame = await readHudSafeFrame(cdp, newW, newH);
    const resizedPng = await capturePng(cdp);
    const rTile = resizedFrame.tileCssPx;
    const resizeTarget = findOpenTerrainPoint(resizedPng, newW, newH, [
      { x: Math.round(resizedFrame.coreX + 5.5 * rTile), y: resizedFrame.coreY },
      { x: Math.round(resizedFrame.coreX - 5.5 * rTile), y: resizedFrame.coreY },
      { x: Math.round(resizedFrame.coreX + 4.5 * rTile), y: Math.round(resizedFrame.coreY + 3.5 * rTile) },
      { x: Math.round(resizedFrame.coreX - 4.5 * rTile), y: Math.round(resizedFrame.coreY - 3.5 * rTile) },
    ]);
    assert(resizeTarget !== null, 'Could not find open dark terrain point after dynamic resize');

    await mouseClick(cdp, resizeTarget.x, resizeTarget.y, 'left');
    await mouseMove(cdp, 16, 16);
    await stepTicks(cdp, 2);
    const afterResizePng = await capturePng(cdp);
    const resizePlaced = countPixelsNearCss(
      afterResizePng,
      resizeTarget.x,
      resizeTarget.y,
      newW,
      newH,
      4,
      isWallBlue,
    );
    check(
      resizePlaced.matches >= 4,
      `After dynamic resize to ${newW}x${newH} [dpr=${dpr}], wall pixel missing at (${resizeTarget.x}, ${resizeTarget.y}) (matched ${resizePlaced.matches} wall-blue px)`,
    );
  }

  return {
    name,
    backend: initialHud.backend,
    corePx: coreCenter.matches,
    unitPx,
    breakerPx,
    runnerPx,
    placedPx: placedHere.matches,
    failures,
  };
}
