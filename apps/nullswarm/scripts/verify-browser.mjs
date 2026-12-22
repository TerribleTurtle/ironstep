#!/usr/bin/env node
/**
 * Real-Chrome CDP pixel-truth & multiplayer verification gate for Null Swarm.
 *
 * Reuses root `scripts/browser/{cdpHarness,pngPixels}.mjs` (0 extra npm deps) to verify:
 *   1. Desktop DPR 1.0 (1280x720) and DPR 2.0 (1024x640 -> 1280x720 resize):
 *      - Stage Picker boot overlay (4 stages, stage switching, Deploy Run)
 *      - Full-bleed Survivor HUD (edge-to-edge top XP bar, centered clock, top-left weapon/mod icon tray,
 *        top-right kills/level + single Pause/Gear menu, zero desktop bottom bar)
 *      - Runner visibly centered, off-screen enemies entering via ParticleContainer, live 30 Hz ticks
 *      - Hold-mouse-to-move steering press/drag/release
 *      - Pause/Gear menu: Shake, Hold-Mouse toggle, Theme Pack swap, Web Audio digital peak probe,
 *        M hotkey + localStorage persistence
 *      - Shift Cyber Dash, R Smart System Rollback (charge decrement 2 -> 1), native Crate Reveal dialog
 *      - Cyber Scorecard modal Tab focus containment, .nswm export + headless import verification,
 *        Retry Same Seed / New Seed & JSHeapUsedSize stability
 *      - Zero console errors, uncaught page exceptions, >=400 HTTP responses, or Chrome Audits issues
 *   2. Multi-tab 2P Co-op Lockstep (Host + Guest):
 *      - 2P RoomDO connection via Pause/Gear Co-op panel, 1 B input-delta movement sync,
 *        non-blocking 1/2/3 Co-op Draft strip (0 combat freeze), Smart System Rollback across tabs,
 *        and disconnect Safe-Spot
 *   3. Mobile Landscape (844x390 @3x) + Portrait (390x844 @3x):
 *      - DPR-2 backing buffer clamp (1688x780 / 780x1688), coarse/no-hover & short-landscape CSS, hidden .ns-kbd,
 *        no portrait nudge (first-class portrait play), floating leash-follow stick + Dash/Reboot touch controls,
 *        16px coarse inputs, 3-column landscape draft layout, solo visibilitychange auto-pause, and 100dvh Scorecard modal
 *
 * Usage:
 *   npm run test:browser -w apps/nullswarm
 *   node apps/nullswarm/scripts/verify-browser.mjs --url http://localhost:5173/
 */

import process from 'node:process';
import {
  BAD_INTERNET_LATENCY_PROFILE_MS,
  CdpSession,
  clearBadInternetConditions,
  createCdpMonitorCollector,
  installWebSocketJitterHook,
  openExtraTab,
  pollUntil,
  readWebSocketJitterStats,
  setBadInternetConditions,
  sleep,
  startHeadlessChrome,
  startViteServer,
} from './browser/cdpHarness.mjs';
import {
  capturePng,
  clickButtonByPrefix,
  clickSelectorTrusted,
  dispatchTouch,
  evalJs,
  holdKey,
  mouseMove,
  pressKey,
  readHud,
  readJsHeapUsedBytes,
  readMinVisibleFont,
  waitForOverlaySettled,
  waitForReady,
  waitFrames,
} from './browser/pageHelpers.mjs';
import {
  countPixelsInBoxCss,
  countPixelsNearCss,
  isEnemyNeon,
  isRunnerCyan,
} from './browser/pixels.mjs';

const PINNED_VERIFY_SEED = '1337';

function withPinnedSeed(rawUrl, seed = PINNED_VERIFY_SEED) {
  const parsed = new URL(rawUrl);
  if (!parsed.searchParams.has('seed')) {
    parsed.searchParams.set('seed', seed);
  }
  return parsed.toString();
}

function parseCliUrl(argv) {
  let externalUrl = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) {
      externalUrl = argv[i + 1];
      i++;
    }
  }
  return externalUrl;
}

async function deployFromStagePicker(cdp, stageId = 1) {
  await waitForOverlaySettled(cdp, 'dialog.ns-stage-picker-dialog', true);
  await clickSelectorTrusted(cdp, `dialog.ns-stage-picker-dialog button[data-stage-id="${stageId}"]`);
  await waitFrames(cdp, 2);
  await clickSelectorTrusted(cdp, 'dialog.ns-stage-picker-dialog button.ns-btn-deploy');
  await waitForOverlaySettled(cdp, 'dialog.ns-stage-picker-dialog', false);
}

async function runDesktopScenario(
  cdp,
  url,
  { name, width, height, dpr, stageId, expectedStageToken, fullChecks, testResize },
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
  const bootHud = await waitForReady(cdp);

  // Stage Picker must greet the player on boot with 4 pickable stages
  check(
    bootHud.stagePickerOpen && bootHud.stageOptionCount === 4,
    `Expected Stage Picker open with 4 stages on boot [dpr=${dpr}], got open=${bootHud.stagePickerOpen} count=${bootHud.stageOptionCount}`,
  );
  check(
    bootHud.crateDialogExists && bootHud.crateDialogClosedBy === 'any',
    `Expected native Supply Crate Reveal <dialog closedby="any"> present in DOM`,
  );

  // Pick requested stage layout and deploy the live 30 Hz run
  await deployFromStagePicker(cdp, stageId);
  const initialHud = await readHud(cdp);
  check(
    !initialHud.stagePickerOpen &&
      initialHud.matchState === 'live' &&
      initialHud.subMeta.includes(expectedStageToken),
    `Expected live run in "${expectedStageToken}" after Stage Picker deploy, got open=${initialHud.stagePickerOpen} state="${initialHud.matchState}" subMeta="${initialHud.subMeta}"`,
  );

  const fontCheck = await readMinVisibleFont(cdp);
  check(
    initialHud.hasMainLandmark && initialHud.h1Count === 1,
    `Expected <main> landmark and exactly 1 <h1> [dpr=${dpr}], got main=${initialHud.hasMainLandmark} h1=${initialHud.h1Count}`,
  );
  check(
    initialHud.themeColor.toLowerCase() === '#07090f' && initialHud.brandTranslate === 'no',
    `Expected theme-color="#07090f" and brand translate="no", got theme="${initialHud.themeColor}" translate="${initialHud.brandTranslate}"`,
  );
  check(
    initialHud.canvasTabIndex === 0 && initialHud.canvasRole === 'application',
    `Expected focusable canvas (tabIndex=0, role="application"), got tabIndex=${initialHud.canvasTabIndex} role="${initialHud.canvasRole}"`,
  );
  check(
    !initialHud.pauseHasAriaPressed && !initialHud.menuHasAriaPressed,
    'Expected dynamic Pause/Menu buttons NOT to set aria-pressed',
  );
  check(
    fontCheck.minVisibleFontPx >= 11.99,
    `Expected live-DOM min visible font >= 12px [dpr=${dpr}], got ${fontCheck.minVisibleFontPx}px (${fontCheck.minVisibleFontSample})`,
  );

  // Full-bleed Survivor HUD layout verification
  const clockCenterX = initialHud.clockRect
    ? initialHud.clockRect.left + initialHud.clockRect.width * 0.5
    : -1;
  check(
    initialHud.xpRect !== null &&
      initialHud.xpRect.width >= width - 4 &&
      initialHud.xpRect.top <= 4,
    `Expected edge-to-edge top XP bar [dpr=${dpr}], got ${JSON.stringify(initialHud.xpRect)}`,
  );
  check(
    Math.abs(clockCenterX - width * 0.5) <= 44,
    `Expected centered run clock near x=${width * 0.5} [dpr=${dpr}], got x=${clockCenterX}`,
  );
  check(
    initialHud.ownedWeaponCount >= 1 && !initialHud.hasBottomBar,
    `Expected top-left weapon tray (>=1 owned) and zero desktop bottom bar, got owned=${initialHud.ownedWeaponCount} bottomBar=${initialHud.hasBottomBar}`,
  );

  // Verify logical canvas backing store scales cleanly with DPR (capped at 2)
  const expectedDpr = Math.min(2, dpr);
  check(
    Math.abs(initialHud.canvasPixelW - Math.round(width * expectedDpr)) <= 2 &&
      Math.abs(initialHud.canvasPixelH - Math.round(height * expectedDpr)) <= 2,
    `Expected canvas backing buffer ~${Math.round(width * expectedDpr)}x${Math.round(height * expectedDpr)} [dpr=${dpr}], got ${initialHud.canvasPixelW}x${initialHud.canvasPixelH}`,
  );

  // Verify runner armored silhouette visibly rendered at viewport center
  const startPng = await capturePng(cdp);
  const runnerCenter = countPixelsNearCss(
    startPng,
    Math.round(width * 0.5),
    Math.round(height * 0.5),
    width,
    height,
    22,
    isRunnerCyan,
  );
  check(
    runnerCenter.matches >= 12,
    `Expected runner pixels at viewport center (${Math.round(width * 0.5)}, ${Math.round(height * 0.5)}) [dpr=${dpr}], matched ${runnerCenter.matches}`,
  );

  // Wait via cheap DOM HUD ticks until 30 Hz enemies advance into the viewport, then take targeted screenshot(s)
  await pollUntil(
    async () => {
      const h = await readHud(cdp);
      return (
        h.kills >= 1 ||
        (h.clock !== '' && h.clock !== '00:00' && h.clock !== '00:01')
      );
    },
    { timeoutMs: 8000, intervalMs: 100, throwOnTimeout: false },
  );
  let enemyPx = 0;
  await pollUntil(
    async () => {
      const png = await capturePng(cdp);
      enemyPx = countPixelsInBoxCss(
        png,
        24,
        64,
        width - 24,
        height - 24,
        width,
        height,
        isEnemyNeon,
      );
      return enemyPx >= 16;
    },
    { timeoutMs: 8000, intervalMs: 450, throwOnTimeout: false },
  );
  check(
    enemyPx >= 16,
    `Expected >=16 neon enemy pixels rendered via ParticleContainer [dpr=${dpr}], found ${enemyPx}`,
  );

  if (testResize) {
    const newW = 1280;
    const newH = 720;
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: newW,
      height: newH,
      deviceScaleFactor: dpr,
      mobile: false,
    });
    await waitFrames(cdp, 8);
    const resizedHud = await readHud(cdp);
    const resizedPng = await capturePng(cdp);
    const resizedCenter = countPixelsNearCss(
      resizedPng,
      Math.round(newW * 0.5),
      Math.round(newH * 0.5),
      newW,
      newH,
      24,
      isRunnerCyan,
    );
    check(
      Math.abs(resizedHud.canvasPixelW - Math.round(newW * expectedDpr)) <= 2 &&
        Math.abs(resizedHud.canvasPixelH - Math.round(newH * expectedDpr)) <= 2 &&
        resizedCenter.matches >= 12 &&
        resizedHud.xpRect !== null &&
        resizedHud.xpRect.width >= newW - 4,
      `Expected clean DPR-2 resize to ${newW}x${newH} with centered runner & full-bleed XP bar, got px=${resizedHud.canvasPixelW}x${resizedHud.canvasPixelH} centerPx=${resizedCenter.matches} xpW=${resizedHud.xpRect?.width}`,
    );
  }

  if (fullChecks) {
    // 1. Hold-mouse-to-move steering press -> drag -> release on full-bleed stage
    const steerX = Math.round(width * 0.5 + 180);
    const steerY = Math.round(height * 0.5);
    await mouseMove(cdp, steerX, steerY, 0);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: steerX,
      y: steerY,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await sleep(160);
    const steeringActiveHud = await readHud(cdp);
    await mouseMove(cdp, steerX, Math.round(height * 0.5 + 140), 1);
    await sleep(180);
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: steerX,
      y: Math.round(height * 0.5 + 140),
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await waitFrames(cdp, 2);
    const steeringReleasedHud = await readHud(cdp);
    check(
      steeringActiveHud.mouseSteeringActive && !steeringReleasedHud.mouseSteeringActive,
      `Expected hold-mouse-to-move to activate on press and release cleanly, got active=${steeringActiveHud.mouseSteeringActive} afterRelease=${steeringReleasedHud.mouseSteeringActive}`,
    );

    // 2. Open Pause / Gear Menu -> verify auto-pause + Shake + Hold-Mouse toggle + Theme Pack swap + Audio probe
    await clickSelectorTrusted(cdp, 'button.ns-btn-menu');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', true);
    const pausedMenuHud = await readHud(cdp);
    check(
      pausedMenuHud.pauseMenuOpen && pausedMenuHud.matchState === 'paused',
      `Expected Pause/Gear menu to open and pause solo run, got open=${pausedMenuHud.pauseMenuOpen} state="${pausedMenuHud.matchState}"`,
    );
    check(
      !pausedMenuHud.mutePressed &&
        pausedMenuHud.shakePressed &&
        pausedMenuHud.mouseSteerPressed,
      `Expected initial Mute=false, Shake=true, Hold-Mouse=true, got mute=${pausedMenuHud.mutePressed} shake=${pausedMenuHud.shakePressed} mouse=${pausedMenuHud.mouseSteerPressed}`,
    );

    await clickSelectorTrusted(cdp, 'button.ns-btn-shake');
    await waitFrames(cdp, 2);
    const shakeOff = await readHud(cdp);
    check(!shakeOff.shakePressed, 'Expected Shake button aria-pressed="false" after click');
    await clickSelectorTrusted(cdp, 'button.ns-btn-shake');
    await waitFrames(cdp, 2);
    const shakeOn = await readHud(cdp);
    check(shakeOn.shakePressed, 'Expected Shake button aria-pressed="true" after second click');

    // Toggle Hold-Mouse Move off & back on
    await clickSelectorTrusted(cdp, 'button.ns-btn-mouse-steer');
    await waitFrames(cdp, 2);
    check(!(await readHud(cdp)).mouseSteerPressed, 'Expected Hold-Mouse toggle to flip false');
    await clickSelectorTrusted(cdp, 'button.ns-btn-mouse-steer');
    await waitFrames(cdp, 2);
    check((await readHud(cdp)).mouseSteerPressed, 'Expected Hold-Mouse toggle to flip back true');

    // Cycle Theme Pack (Deep Space Vault -> Ember Foundry -> Deep Space Vault)
    await clickSelectorTrusted(cdp, 'button.ns-btn-theme');
    await waitFrames(cdp, 2);
    const emberHud = await readHud(cdp);
    check(
      emberHud.themeText.includes('Ember Foundry'),
      `Expected Theme Pack switcher to swap to Ember Foundry, got "${emberHud.themeText}"`,
    );
    await clickSelectorTrusted(cdp, 'button.ns-btn-theme');
    await waitFrames(cdp, 2);

    // 3. Web Audio digital signal probe (multi-window retry avoids single-window CI audio scheduling races)
    const audioProbe = await evalJs(
      cdp,
      `(async () => {
        const probe = window.__nsAudioProbe;
        if (!probe) return { available: false };
        const stateDeadline = performance.now() + 1000;
        while (probe.getState() !== 'running' && performance.now() < stateDeadline) {
          await new Promise(r => setTimeout(r, 15));
        }
        let triggered = false;
        let peakUnmuted = 0;
        for (let attempt = 0; attempt < 3 && peakUnmuted <= 0.001; attempt++) {
          triggered = probe.triggerProbeCue() || triggered;
          const winDeadline = performance.now() + 180;
          while (performance.now() < winDeadline) {
            peakUnmuted = Math.max(peakUnmuted, probe.samplePeak());
            if (peakUnmuted > 0.001) break;
            await new Promise(r => setTimeout(r, 8));
          }
        }
        return { available: true, state: probe.getState(), triggered, peakUnmuted };
      })()`,
    );
    check(
      audioProbe.available && audioProbe.state === 'running',
      `Expected Web Audio running after user gesture, got ${JSON.stringify(audioProbe)}`,
    );
    check(
      audioProbe.triggered && audioProbe.peakUnmuted > 0.001,
      `Expected unmuted audio peak > 0.001, got ${JSON.stringify(audioProbe)}`,
    );

    await pressKey(cdp, 'm', 'KeyM', 77);
    await waitFrames(cdp, 2);
    const mutedHud = await readHud(cdp);
    const mutedProbe = await evalJs(
      cdp,
      `(async () => {
        const probe = window.__nsAudioProbe;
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
        const stored = window.localStorage.getItem('nullswarm.audio.muted');
        return { blocked, peakMuted, stored };
      })()`,
    );
    check(
      mutedHud.mutePressed && mutedProbe.stored === '1',
      `Expected M hotkey to mute & persist localStorage="1", got pressed=${mutedHud.mutePressed} stored="${mutedProbe.stored}"`,
    );
    check(
      !mutedProbe.blocked && mutedProbe.peakMuted <= 0.0005,
      `Expected muted digital silence (<=0.0005), got ${JSON.stringify(mutedProbe)}`,
    );

    await clickSelectorTrusted(cdp, 'button.ns-btn-mute');
    await waitFrames(cdp, 2);
    const unmutedProbe = await evalJs(
      cdp,
      `(async () => {
        await new Promise(r => setTimeout(r, 35));
        const probe = window.__nsAudioProbe;
        let triggered = false;
        let peakRestored = 0;
        for (let attempt = 0; attempt < 3 && peakRestored <= 0.001 && probe; attempt++) {
          triggered = probe.triggerProbeCue() || triggered;
          const winDeadline = performance.now() + 180;
          while (performance.now() < winDeadline) {
            peakRestored = Math.max(peakRestored, probe.samplePeak());
            if (peakRestored > 0.001) break;
            await new Promise(r => setTimeout(r, 8));
          }
        }
        return { triggered, peakRestored };
      })()`,
    );
    const unmutedHud = await readHud(cdp);
    check(
      !unmutedHud.mutePressed && unmutedProbe.triggered && unmutedProbe.peakRestored > 0.001,
      `Expected unmuting to restore audio peak > 0.001, got pressed=${unmutedHud.mutePressed} probe=${JSON.stringify(unmutedProbe)}`,
    );

    // Close Pause/Gear menu and verify live resume
    await clickButtonByPrefix(cdp, 'Resume', 'dialog.ns-pause-dialog');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', false);
    const resumedHud = await readHud(cdp);
    check(
      !resumedHud.pauseMenuOpen && resumedHud.matchState === 'live',
      `Expected closing Pause/Gear menu to resume solo run, got open=${resumedHud.pauseMenuOpen} state="${resumedHud.matchState}"`,
    );

    // 4. WASD movement, Shift Cyber Dash, R Smart System Rollback (2 -> 1), and 1P solo Level-Up Draft pick + resume
    await holdKey(cdp, 'd', 'KeyD', 350);
    await pressKey(cdp, 'Shift', 'ShiftLeft', 16);
    await sleep(120);
    await pressKey(cdp, 'r', 'KeyR', 82);
    const afterReboot = await pollUntil(
      async () => {
        const h = await readHud(cdp);
        return h.rebootCharges === 1 ? h : null;
      },
      { timeoutMs: 4000, intervalMs: 60, throwOnTimeout: false },
    );
    check(
      afterReboot !== null && afterReboot.rebootCharges === 1,
      `Expected R Smart System Rollback to consume 1 charge (2 -> 1), got charges=${(await readHud(cdp)).rebootCharges}`,
    );

    // Sweep steadily along corridor in 800ms chunks to hit Level 2 solo draft modal without multi-level overshoot
    let soloDraftObserved = false;
    const soloLegs = [
      ['d', 'KeyD', 800],
      ['d', 'KeyD', 800],
      ['d', 'KeyD', 800],
      ['d', 'KeyD', 800],
      ['w', 'KeyW', 700],
      ['d', 'KeyD', 800],
      ['d', 'KeyD', 800],
      ['d', 'KeyD', 800],
      ['s', 'KeyS', 900],
      ['a', 'KeyA', 800],
      ['a', 'KeyA', 800],
      ['a', 'KeyA', 800],
      ['a', 'KeyA', 800],
      ['w', 'KeyW', 700],
      ['a', 'KeyA', 800],
      ['a', 'KeyA', 800],
    ];
    for (const [k, code, dur] of soloLegs) {
      await holdKey(cdp, k, code, dur);
      const h = await readHud(cdp);
      if (h.soloDraftOpen) {
        soloDraftObserved = true;
        break;
      }
    }
    if (soloDraftObserved) {
      await waitForOverlaySettled(cdp, 'dialog.ns-draft-dialog', true);
      const draftOpenHud = await readHud(cdp);
      check(
        draftOpenHud.matchState === 'paused' && !draftOpenHud.coopDraftVisible,
        `Expected 1P solo draft modal to pause without showing Co-op strip, got state="${draftOpenHud.matchState}" coopStrip=${draftOpenHud.coopDraftVisible}`,
      );
      // Drain up to 3 queued drafts cleanly in case a shard cluster granted >1 level on the same tick
      for (let pick = 0; pick < 3; pick++) {
        const cur = await readHud(cdp);
        if (!cur.soloDraftOpen) break;
        await pressKey(cdp, '1', 'Digit1', 49);
        await pollUntil(async () => !(await readHud(cdp)).soloDraftOpen, {
          timeoutMs: 800,
          intervalMs: 30,
          throwOnTimeout: false,
        });
        await waitFrames(cdp, 2);
      }
      await waitForOverlaySettled(cdp, 'dialog.ns-draft-dialog', false);
      const afterSoloDraft = await pollUntil(
        async () => {
          const h = await readHud(cdp);
          return !h.soloDraftOpen && h.matchState === 'live' ? h : null;
        },
        { timeoutMs: 4000, intervalMs: 60, throwOnTimeout: false },
      );
      check(
        afterSoloDraft !== null,
        `Expected pressing 1 in 1P solo draft modal to close modal and resume live, got open=${(await readHud(cdp)).soloDraftOpen} state="${(await readHud(cdp)).matchState}"`,
      );
    }
    check(
      soloDraftObserved,
      `Expected 1P solo corridor roam to reach Level 2 draft modal, got lvl=${(await readHud(cdp)).level} xp=${(await readHud(cdp)).xpValue}/${(await readHud(cdp)).xpMax} kills=${(await readHud(cdp)).kills}`,
    );

    // 5. Open Pause/Gear -> Cyber Scorecard, verify 8 metrics, Tab focus containment, .nswm export + import verify
    await clickSelectorTrusted(cdp, 'button.ns-btn-menu');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', true);
    await clickSelectorTrusted(cdp, 'button.ns-btn-scorecard');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', false);
    await waitForOverlaySettled(cdp, 'dialog.ns-scorecard-dialog', true);
    const scHud = await readHud(cdp);
    check(
      scHud.scorecardOpen &&
        scHud.scorecardStats['Run Seed'] === PINNED_VERIFY_SEED &&
        Object.keys(scHud.scorecardStats).length === 8,
      `Expected open Scorecard with 8 telemetry rows and Run Seed ${PINNED_VERIFY_SEED}, got open=${scHud.scorecardOpen} stats=${JSON.stringify(scHud.scorecardStats)}`,
    );

    // Modal Tab focus containment check (12 Tabs stay strictly inside <dialog>)
    let escapedFocus = false;
    for (let t = 0; t < 12; t++) {
      await pressKey(cdp, 'Tab', 'Tab', 9);
      const h = await readHud(cdp);
      if (h.activeEscapedToPage) {
        escapedFocus = true;
        break;
      }
    }
    check(!escapedFocus, 'Expected native Scorecard <dialog> Tab focus to stay contained');

    // Verify 1-click Copy Run Summary (clipboard path + blocked-clipboard manual fallback)
    await clickButtonByPrefix(cdp, 'Copy Run Summary', 'dialog.ns-scorecard-dialog');
    await waitFrames(cdp, 3);
    const afterCopySummary = await readHud(cdp);
    check(
      afterCopySummary.scorecardCopyStatusVisible &&
        afterCopySummary.scorecardCopyStatusRole === 'status' &&
        afterCopySummary.scorecardCopyStatusText.includes('Run summary copied') &&
        afterCopySummary.scorecardLastCopiedSummary.includes('Null Swarm Run Summary') &&
        afterCopySummary.scorecardLastCopiedSummary.includes(`Run Seed: ${PINNED_VERIFY_SEED}`),
      `Expected Copy Run Summary to copy structured telemetry with role="status", got vis=${afterCopySummary.scorecardCopyStatusVisible} role="${afterCopySummary.scorecardCopyStatusRole}" text="${afterCopySummary.scorecardCopyStatusText}" payloadLen=${afterCopySummary.scorecardLastCopiedSummary.length}`,
    );

    await evalJs(
      cdp,
      `(() => {
        window.__nsOrigClipboard = navigator.clipboard;
        window.__nsOrigExecCommand = document.execCommand;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: () => Promise.reject(new Error('blocked')) },
        });
        document.execCommand = () => false;
      })()`,
    );
    try {
      await clickButtonByPrefix(cdp, 'Copy Run Summary', 'dialog.ns-scorecard-dialog');
      await waitFrames(cdp, 3);
      const fallbackScHud = await readHud(cdp);
      check(
        fallbackScHud.scorecardCopyFallbackVisible &&
          fallbackScHud.scorecardCopyFallbackValue.includes('Null Swarm Run Summary') &&
          fallbackScHud.scorecardCopyStatusText.includes('Clipboard blocked'),
        `Expected blocked clipboard to reveal selectable Run Summary fallback textarea, got visible=${fallbackScHud.scorecardCopyFallbackVisible} status="${fallbackScHud.scorecardCopyStatusText}"`,
      );
    } finally {
      await evalJs(
        cdp,
        `(() => {
          if ('__nsOrigClipboard' in window) {
            Object.defineProperty(navigator, 'clipboard', {
              configurable: true,
              value: window.__nsOrigClipboard,
            });
            delete window.__nsOrigClipboard;
          }
          if ('__nsOrigExecCommand' in window) {
            document.execCommand = window.__nsOrigExecCommand;
            delete window.__nsOrigExecCommand;
          }
        })()`,
      );
    }

    // Intercept exported .nswm Blob bytes during real Export .nswm click, then feed into file input to verify headlessly
    await evalJs(
      cdp,
      `(() => {
        const origCreate = URL.createObjectURL.bind(URL);
        window.__nsLastExportBlob = null;
        URL.createObjectURL = (obj) => {
          if (obj instanceof Blob) window.__nsLastExportBlob = obj;
          return origCreate(obj);
        };
      })()`,
    );
    await clickButtonByPrefix(cdp, 'Export .nswm', 'dialog.ns-scorecard-dialog');
    const exportStatus = await pollUntil(
      async () => {
        const h = await readHud(cdp);
        return h.scorecardReplayStatus.includes('Exported solo .nswm') ? h : null;
      },
      { timeoutMs: 5000, intervalMs: 60, throwOnTimeout: false },
    );
    check(
      exportStatus !== null && exportStatus.scorecardReplayTone === 'ok',
      `Expected Export .nswm to succeed inside Scorecard, got "${(await readHud(cdp)).scorecardReplayStatus}"`,
    );

    if (exportStatus !== null) {
      // Feed exported .nswm blob straight into <input type="file"> via DataTransfer
      await evalJs(
        cdp,
        `(async () => {
          const blob = window.__nsLastExportBlob;
          const input = document.querySelector('dialog.ns-scorecard-dialog input[type="file"]');
          if (!(blob instanceof Blob) || !(input instanceof HTMLInputElement)) {
            throw new Error('Missing exported .nswm blob or file input');
          }
          const buf = await blob.arrayBuffer();
          const file = new File([buf], 'roundtrip.nswm', { type: 'application/octet-stream' });
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`,
      );
      const verifiedStatus = await pollUntil(
        async () => {
          const h = await readHud(cdp);
          return h.scorecardReplayStatus.includes('VERIFIED roundtrip.nswm') ? h : null;
        },
        { timeoutMs: 8000, intervalMs: 80, throwOnTimeout: false },
      );
      check(
        verifiedStatus !== null && verifiedStatus.scorecardReplayTone === 'ok',
        `Expected imported .nswm replay to verify bit-identically (even across Smart System Rollback!), got "${(await readHud(cdp)).scorecardReplayStatus}"`,
      );
    }

    // 6. Retry Same Seed -> keeps seed 1337, restores 2 reboot charges; New Seed -> fresh seed + JSHeapUsedSize stability
    const heapBefore = await readJsHeapUsedBytes(cdp);
    await clickButtonByPrefix(cdp, 'Retry Same Seed', 'dialog.ns-scorecard-dialog');
    await waitForOverlaySettled(cdp, 'dialog.ns-scorecard-dialog', false);
    const afterRetry = await readHud(cdp);
    check(
      !afterRetry.scorecardOpen &&
        afterRetry.rebootCharges === 2 &&
        afterRetry.statusLive.includes(`Seed ${PINNED_VERIFY_SEED}`),
      `Expected Retry Same Seed to keep Seed ${PINNED_VERIFY_SEED} & reset charges to 2, got status="${afterRetry.statusLive}" charges=${afterRetry.rebootCharges}`,
    );

    await clickSelectorTrusted(cdp, 'button.ns-btn-menu');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', true);
    await clickSelectorTrusted(cdp, 'button.ns-btn-scorecard');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', false);
    await waitForOverlaySettled(cdp, 'dialog.ns-scorecard-dialog', true);
    await clickButtonByPrefix(cdp, 'New Seed', 'dialog.ns-scorecard-dialog');
    await waitForOverlaySettled(cdp, 'dialog.ns-scorecard-dialog', false);

    const afterNewSeed = await readHud(cdp);
    const heapAfter = await readJsHeapUsedBytes(cdp);
    check(
      !afterNewSeed.statusLive.includes(`Seed ${PINNED_VERIFY_SEED}`),
      `Expected New Seed to pick a fresh seed != ${PINNED_VERIFY_SEED}, got "${afterNewSeed.statusLive}"`,
    );
    const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);
    check(
      heapBefore === 0 || heapDeltaMb < 45,
      `Expected bounded JSHeapUsedSize across Scorecard restarts (before=${(heapBefore / 1e6).toFixed(1)}MB, after=${(heapAfter / 1e6).toFixed(1)}MB, delta=${heapDeltaMb.toFixed(1)}MB)`,
    );
  }

  return {
    name,
    backend: initialHud.backend,
    runnerPx: runnerCenter.matches,
    enemyPx,
    failures,
  };
}

async function runCoopMultiTabScenario(hostCdp, chrome, url, attachCdpMonitors) {
  const width = 1280;
  const height = 720;
  const roomId = `ns-cdp-${Date.now().toString(36).slice(-6)}`;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  let guestTab = null;

  try {
    await hostCdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await hostCdp.send('Page.navigate', { url });
    await waitForReady(hostCdp);

    // Host selects Vertical Shaft (2) on Stage Picker -> Co-op Relay -> verify #ns-coop-stage synced -> Join / Create (Waiting Room)
    await waitForOverlaySettled(hostCdp, 'dialog.ns-stage-picker-dialog', true);
    await clickSelectorTrusted(
      hostCdp,
      'dialog.ns-stage-picker-dialog button[data-stage-id="2"]',
    );
    await waitFrames(hostCdp, 2);
    await clickButtonByPrefix(hostCdp, 'Co-op Relay', 'dialog.ns-stage-picker-dialog');
    await waitForOverlaySettled(hostCdp, 'dialog.ns-stage-picker-dialog', false);
    await waitForOverlaySettled(hostCdp, 'dialog.ns-pause-dialog', true);
    const coopStageInit = await evalJs(
      hostCdp,
      `(() => {
        const det = document.querySelector('details.ns-coop-panel');
        if (det instanceof HTMLDetailsElement) det.open = true;
        const inp = document.getElementById('ns-room-id');
        const sel = document.getElementById('ns-player-count');
        const stageSel = document.getElementById('ns-coop-stage');
        const initValue = stageSel instanceof HTMLSelectElement ? stageSel.value : '';
        const options = stageSel instanceof HTMLSelectElement
          ? Array.from(stageSel.options).map((o) => ({ value: o.value, text: o.textContent ?? '' }))
          : [];
        if (inp instanceof HTMLInputElement) inp.value = ${JSON.stringify(roomId)};
        if (sel instanceof HTMLSelectElement) sel.value = '2';
        return { initValue, options };
      })()`,
    );
    check(
      coopStageInit.initValue === '2' && coopStageInit.options.length === 4,
      `Expected #ns-coop-stage synced to Stage Picker ("2") with 4 options, got ${JSON.stringify(coopStageInit)}`,
    );
    await clickButtonByPrefix(hostCdp, 'Join / Create', '.ns-coop-form');
    await waitForOverlaySettled(hostCdp, 'dialog.ns-pause-dialog', false);

    const hostLobbyReady = await pollUntil(
      async () => {
        const h = await readHud(hostCdp);
        return h.roomInfo.includes(`Room ${roomId}`) &&
          h.roomInfo.includes('P1') &&
          h.stagePickerOpen &&
          h.stagePickerMode === 'coop-lobby' &&
          h.lobbyStripVisible
          ? h
          : null;
      },
      {
        timeoutMs: 12000,
        intervalMs: 80,
        description: 'Host P1 unified Waiting Room join',
        describeFailure: async () => {
          const h = await readHud(hostCdp);
          return `roomInfo="${h.roomInfo}" open=${h.stagePickerOpen} mode="${h.stagePickerMode}" strip=${h.lobbyStripVisible} statusLive="${h.statusLive}"`;
        },
      },
    );
    await waitForOverlaySettled(hostCdp, 'dialog.ns-stage-picker-dialog', true);
    check(
      hostLobbyReady.lobbyLaunchVisible && hostLobbyReady.stageSelectedId === '2',
      `Expected Host Waiting Room with Deploy Now visible & Vertical Shaft ("2") selected, got launch=${hostLobbyReady.lobbyLaunchVisible} stage=${hostLobbyReady.stageSelectedId}`,
    );

    // Guest joins in a second tab via Stage Picker -> Co-op Relay -> enters unified Waiting Room
    guestTab = await openExtraTab(chrome.debugPort, attachCdpMonitors, { width, height });
    await installWebSocketJitterHook(guestTab.cdp);
    await guestTab.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await guestTab.cdp.send('Page.navigate', { url });
    await waitForReady(guestTab.cdp);

    await waitForOverlaySettled(guestTab.cdp, 'dialog.ns-stage-picker-dialog', true);
    await clickButtonByPrefix(guestTab.cdp, 'Co-op Relay', 'dialog.ns-stage-picker-dialog');
    await waitForOverlaySettled(guestTab.cdp, 'dialog.ns-stage-picker-dialog', false);
    await waitForOverlaySettled(guestTab.cdp, 'dialog.ns-pause-dialog', true);
    await evalJs(
      guestTab.cdp,
      `(() => {
        const det = document.querySelector('details.ns-coop-panel');
        if (det instanceof HTMLDetailsElement) det.open = true;
        const inp = document.getElementById('ns-room-id');
        if (inp instanceof HTMLInputElement) inp.value = ${JSON.stringify(roomId)};
      })()`,
    );
    await clickButtonByPrefix(guestTab.cdp, 'Join / Create', '.ns-coop-form');
    await waitForOverlaySettled(guestTab.cdp, 'dialog.ns-pause-dialog', false);

    const synced = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.roomInfo.includes('(2/2)') &&
          g.roomInfo.includes('(2/2)') &&
          g.stagePickerOpen &&
          g.stagePickerMode === 'coop-lobby' &&
          g.lobbyStripVisible &&
          h.lobbySeatCount === 2 &&
          g.lobbySeatCount === 2
          ? { h, g }
          : null;
      },
      { timeoutMs: 12000, intervalMs: 80, description: '2P Host + Guest Waiting Room sync' },
    );
    await waitForOverlaySettled(guestTab.cdp, 'dialog.ns-stage-picker-dialog', true);
    check(
      synced.h.roomInfo.includes('P1 (2/2)') &&
        synced.g.roomInfo.includes('P2 (2/2)') &&
        !synced.g.lobbyLaunchVisible,
      `Expected P1 (2/2) & P2 (2/2) in Waiting Room with Deploy Now hidden for Guest, got host="${synced.h.roomInfo}" guest="${synced.g.roomInfo}" guestLaunch=${synced.g.lobbyLaunchVisible}`,
    );

    // Host switches stage card live to Open Field (3) -> Guest stage card & #ns-coop-stage update live
    await clickSelectorTrusted(
      hostCdp,
      'dialog.ns-stage-picker-dialog button[data-stage-id="3"]',
    );
    const afterLiveStageSwap = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.stageSelectedId === '3' &&
          g.stageSelectedId === '3' &&
          g.roomInfo.includes('Open Field')
          ? { h, g }
          : null;
      },
      { timeoutMs: 6000, intervalMs: 60, description: 'Live Waiting Room stage swap to Open Field' },
    );
    const guestSyncedStageState = await evalJs(
      guestTab.cdp,
      `(() => {
        const stageSel = document.getElementById('ns-coop-stage');
        const card = document.querySelector('dialog.ns-stage-picker-dialog button[data-stage-id="3"]');
        return {
          selectValue: stageSel instanceof HTMLSelectElement ? stageSel.value : '',
          guestCardDisabled: card instanceof HTMLButtonElement ? card.disabled : false,
        };
      })()`,
    );
    check(
      afterLiveStageSwap.h.roomInfo.includes('Open Field') &&
        afterLiveStageSwap.g.roomInfo.includes('Open Field') &&
        guestSyncedStageState.selectValue === '3' &&
        guestSyncedStageState.guestCardDisabled,
      `Expected live Waiting Room swap to Open Field (3) with Guest cards disabled, got hostRoom="${afterLiveStageSwap.h.roomInfo}" guestRoom="${afterLiveStageSwap.g.roomInfo}" guestState=${JSON.stringify(guestSyncedStageState)}`,
    );

    // Guest clicks Ready -> 60s countdown appears; Host clicks Ready -> countdown snaps to <=5s
    await clickSelectorTrusted(
      guestTab.cdp,
      'dialog.ns-stage-picker-dialog button.ns-lobby-ready-btn',
    );
    const afterGuestReady = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.lobbyReadyCount === 1 &&
          g.lobbyReadyCount === 1 &&
          h.lobbyCountdownActive &&
          g.lobbyCountdownActive
          ? { h, g }
          : null;
      },
      { timeoutMs: 6000, intervalMs: 60, description: 'Guest Ready triggers 60s countdown' },
    );
    check(
      afterGuestReady.h.lobbyCountdownSec > 5 &&
        afterGuestReady.h.lobbyCountdownSec <= 60 &&
        afterGuestReady.g.lobbyReadyPressed,
      `Expected Guest Ready to trigger ~60s countdown, got hostSec=${afterGuestReady.h.lobbyCountdownSec} guestPressed=${afterGuestReady.g.lobbyReadyPressed}`,
    );

    await clickSelectorTrusted(
      hostCdp,
      'dialog.ns-stage-picker-dialog button.ns-lobby-ready-btn',
    );
    const afterHostReady = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.lobbyReadyCount === 2 &&
          g.lobbyReadyCount === 2 &&
          h.lobbyCountdownActive &&
          h.lobbyCountdownSec >= 1 &&
          h.lobbyCountdownSec <= 5
          ? { h, g }
          : null;
      },
      { timeoutMs: 6000, intervalMs: 60, description: 'Host Ready snaps countdown to <=5s' },
    );
    check(
      afterHostReady.h.lobbyCountdownSec >= 1 &&
        afterHostReady.h.lobbyCountdownSec <= 5 &&
        afterHostReady.g.lobbyCountdownSec >= 1 &&
        afterHostReady.g.lobbyCountdownSec <= 5,
      `Expected both Ready to snap countdown to <=5s, got hostSec=${afterHostReady.h.lobbyCountdownSec} guestSec=${afterHostReady.g.lobbyCountdownSec}`,
    );

    // Host clicks Deploy Now -> Waiting Room dialog closes on BOTH tabs and 30 Hz combat begins live
    await clickSelectorTrusted(
      hostCdp,
      'dialog.ns-stage-picker-dialog button.ns-lobby-launch-btn',
    );
    await Promise.all([
      waitForOverlaySettled(hostCdp, 'dialog.ns-stage-picker-dialog', false),
      waitForOverlaySettled(guestTab.cdp, 'dialog.ns-stage-picker-dialog', false),
    ]);
    const launched = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.matchState === 'live' &&
          g.matchState === 'live' &&
          h.subMeta.includes('OPEN FIELD') &&
          g.subMeta.includes('OPEN FIELD')
          ? { h, g }
          : null;
      },
      { timeoutMs: 6000, intervalMs: 60, description: '2P live combat launch on Open Field' },
    );
    check(
      !launched.h.stagePickerOpen &&
        !launched.g.stagePickerOpen &&
        launched.h.matchState === 'live' &&
        launched.g.matchState === 'live',
      `Expected Deploy Now to close Waiting Room and launch live on both tabs, got host=${launched.h.matchState} guest=${launched.g.matchState}`,
    );

    // Sweep steadily outward along the corridor into killed enemies to vacuum >= 67 XP -> Lvl 2 Co-op Draft
    await sleep(1600);
    const legs = [
      ['d', 'KeyD', 'a', 'KeyA', 3200],
      ['w', 'KeyW', 's', 'KeyS', 750],
      ['d', 'KeyD', 'a', 'KeyA', 2800],
      ['s', 'KeyS', 'w', 'KeyW', 1100],
      ['a', 'KeyA', 'd', 'KeyD', 3200],
      ['w', 'KeyW', 's', 'KeyS', 750],
      ['a', 'KeyA', 'd', 'KeyD', 2800],
    ];
    let coopDraftObserved = false;
    for (const [hk, hCode, gk, gCode, durMs] of legs) {
      await Promise.all([
        holdKey(hostCdp, hk, hCode, durMs),
        holdKey(guestTab.cdp, gk, gCode, durMs),
      ]);
      const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
      if (h.coopDraftVisible && g.coopDraftVisible) {
        coopDraftObserved = true;
        break;
      }
    }

    const [hAfterRoam, gAfterRoam] = await Promise.all([
      readHud(hostCdp),
      readHud(guestTab.cdp),
    ]);
    check(
      hAfterRoam.clock !== '00:00' &&
        gAfterRoam.clock !== '00:00' &&
        hAfterRoam.kills > 0 &&
        gAfterRoam.kills > 0,
      `Expected synchronized 2P co-op combat kills & clock advance, got host=${hAfterRoam.clock}/${hAfterRoam.kills} guest=${gAfterRoam.clock}/${gAfterRoam.kills}`,
    );
    check(
      coopDraftObserved &&
        hAfterRoam.level >= 2 &&
        gAfterRoam.level >= 2 &&
        !hAfterRoam.soloDraftOpen &&
        !gAfterRoam.soloDraftOpen &&
        hAfterRoam.matchState === 'live',
      `Expected non-blocking 2P Co-op Draft strip on Lvl >= 2 with 0 combat freeze (observed=${coopDraftObserved}, hLvl=${hAfterRoam.level}, gLvl=${gAfterRoam.level}, xp=${hAfterRoam.xpValue}/${hAfterRoam.xpMax}, kills=${hAfterRoam.kills}, hSoloModal=${hAfterRoam.soloDraftOpen}, state="${hAfterRoam.matchState}")`,
    );

    // Pick card [1] on Host & card [2] on Guest while staying LIVE (0 combat freeze).
    // Because 2P Co-op stays live, players may bank >1 draft or level up again during the roam/pick window,
    // so drain any banked drafts via 1/2 and confirm both arsenals advance with zero combat freeze.
    const hostArsenalBeforePick = hAfterRoam.arsenal;
    const guestArsenalBeforePick = gAfterRoam.arsenal;
    await Promise.all([
      evalJs(hostCdp, 'if (document.activeElement instanceof HTMLElement) document.activeElement.blur()'),
      evalJs(guestTab.cdp, 'if (document.activeElement instanceof HTMLElement) document.activeElement.blur()'),
    ]);
    let afterDraftPick = null;
    for (let pickAttempt = 0; pickAttempt < 4; pickAttempt++) {
      const [hCur, gCur] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
      if (hCur.coopDraftVisible) {
        await pressKey(hostCdp, '1', 'Digit1', 49);
      }
      if (gCur.coopDraftVisible) {
        await pressKey(guestTab.cdp, '2', 'Digit2', 50);
      }
      afterDraftPick = await pollUntil(
        async () => {
          const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
          const hostConsumed =
            !h.coopDraftVisible || h.arsenal !== hostArsenalBeforePick;
          const guestConsumed =
            !g.coopDraftVisible || g.arsenal !== guestArsenalBeforePick;
          return hostConsumed &&
            guestConsumed &&
            h.matchState === 'live' &&
            g.matchState === 'live'
            ? { h, g }
            : null;
        },
        { timeoutMs: 4000, intervalMs: 100, throwOnTimeout: false },
      );
      if (afterDraftPick !== null && !afterDraftPick.h.coopDraftVisible && !afterDraftPick.g.coopDraftVisible) {
        break;
      }
    }
    const [hFinalDraft, gFinalDraft] = await Promise.all([
      readHud(hostCdp),
      readHud(guestTab.cdp),
    ]);
    check(
      afterDraftPick !== null,
      `Expected pressing 1/2 in 2P Co-op to consume non-blocking draft strip without pausing (host: draft=${hFinalDraft.coopDraftVisible} lvl=${hFinalDraft.level} state="${hFinalDraft.matchState}" arsenal="${hostArsenalBeforePick}"->"${hFinalDraft.arsenal}", guest: draft=${gFinalDraft.coopDraftVisible} lvl=${gFinalDraft.level} state="${gFinalDraft.matchState}" arsenal="${guestArsenalBeforePick}"->"${gFinalDraft.arsenal}")`,
    );

    // Bad-internet (~150 ms + jitter) live 2P check: emulate jittery ~150 ms RTT + bandwidth cap on Guest,
    // stream live 30 Hz input deltas across latency jitter steps, and trigger Smart System Rollback (R)
    // from Host while Guest is throttled -> BOTH tabs stay synced and decrement reboot charges 2 -> 1!
    await setBadInternetConditions(guestTab.cdp, {
      latencyMs: BAD_INTERNET_LATENCY_PROFILE_MS[0],
      enableWsJitter: true,
    });
    const jitterLegs = [
      ['d', 'KeyD', 's', 'KeyS', 550],
      ['a', 'KeyA', 'w', 'KeyW', 550],
    ];
    for (let j = 0; j < jitterLegs.length; j++) {
      const [hk, hCode, gk, gCode, durMs] = jitterLegs[j];
      await setBadInternetConditions(guestTab.cdp, {
        latencyMs: BAD_INTERNET_LATENCY_PROFILE_MS[(j * 2 + 1) % BAD_INTERNET_LATENCY_PROFILE_MS.length],
        enableWsJitter: true,
      });
      await Promise.all([
        holdKey(hostCdp, hk, hCode, durMs),
        holdKey(guestTab.cdp, gk, gCode, durMs),
      ]);
      await setBadInternetConditions(guestTab.cdp, {
        latencyMs: BAD_INTERNET_LATENCY_PROFILE_MS[(j * 2 + 2) % BAD_INTERNET_LATENCY_PROFILE_MS.length],
        enableWsJitter: true,
      });
    }

    // Trigger Smart System Rollback (R) from Host under ~150 ms + jitter -> BOTH tabs decrement reboot charges 2 -> 1!
    await pressKey(hostCdp, 'r', 'KeyR', 82);
    const afterCoopReboot = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.rebootCharges === 1 && g.rebootCharges === 1 ? { h, g } : null;
      },
      { timeoutMs: 8000, intervalMs: 80, throwOnTimeout: false },
    );
    const nsJitterStats = await readWebSocketJitterStats(guestTab.cdp);
    check(
      nsJitterStats !== null && nsJitterStats.delayedRx >= 10 && nsJitterStats.delayedTx >= 1,
      `Expected Null Swarm bad-internet check to delay live room WS frames (~150 ms + jitter), got stats=${JSON.stringify(nsJitterStats)}`,
    );
    check(
      afterCoopReboot !== null &&
        afterCoopReboot.h.roomInfo.includes('P1 (2/2)') &&
        afterCoopReboot.g.roomInfo.includes('P2 (2/2)') &&
        afterCoopReboot.h.matchState === 'live' &&
        afterCoopReboot.g.matchState === 'live',
      `Expected 2P Smart System Rollback under ~150 ms + jitter to sync reboot charge (2 -> 1) & keep both live, got host=${(await readHud(hostCdp)).rebootCharges} guest=${(await readHud(guestTab.cdp)).rebootCharges}`,
    );

    await clearBadInternetConditions(guestTab.cdp);
    await sleep(160);

    // Close Guest tab -> verify Host surfaces disconnect Safe-Spot in Co-op panel
    await guestTab.close();
    guestTab = null;
    const safeSpot = await pollUntil(
      async () => {
        const h = await readHud(hostCdp);
        return h.safeSpotVisible ? h : null;
      },
      { timeoutMs: 6000, intervalMs: 80, throwOnTimeout: false },
    );
    check(
      safeSpot !== null && safeSpot.safeSpotVisible,
      'Expected Host Co-op panel to surface Safe-Spot rewind button after Guest disconnect',
    );
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    if (guestTab !== null) {
      await clearBadInternetConditions(guestTab.cdp);
    }
    await guestTab?.close();
  }

  return {
    name: 'Multi-Tab 2P Co-op Lockstep (delta sync, 0-freeze draft, ~150ms jitter, Smart System Rollback & Safe-Spot)',
    failures,
  };
}

async function runMobileLandscapeScenario(cdp, url) {
  const width = 844;
  const height = 390;
  const dpr = 3;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };
  let backend = '';

  try {
    await cdp.send('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 5,
    });
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });

    await cdp.send('Page.navigate', { url });
    const bootHud = await waitForReady(cdp);
    backend = bootHud.backend;

    // Deploy Vertical Shaft (stage 2) from Stage Picker on mobile landscape so all 3 non-random stages have CDP coverage
    await deployFromStagePicker(cdp, 2);
    const mobileStartHud = await readHud(cdp);
    check(
      !mobileStartHud.stagePickerOpen &&
        mobileStartHud.matchState === 'live' &&
        mobileStartHud.subMeta.includes('SHAFT'),
      `Expected mobile run in "SHAFT" (stage 2) after Stage Picker deploy, got open=${mobileStartHud.stagePickerOpen} state="${mobileStartHud.matchState}" subMeta="${mobileStartHud.subMeta}"`,
    );

    const metrics = await evalJs(
      cdp,
      `(() => {
        const canvas = document.querySelector('.ns-stage canvas');
        const cRect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
        const cStyle = canvas ? getComputedStyle(canvas) : null;
        const kbdEl = document.querySelector('.ns-kbd');
        const topBar = document.querySelector('.ns-topbar');
        const stick = document.querySelector('.ns-touch-stick');
        const dashBtn = document.querySelector('.ns-touch-btn-dash');
        const rebootBtn = document.querySelector('.ns-touch-btn-reboot');
        const nudge = document.querySelector('.ns-portrait-nudge');
        const coarseInput = document.querySelector('.ns-input');
        const coarseSelect = document.querySelector('.ns-select');
        const htmlStyle = getComputedStyle(document.documentElement);
        return {
          dpr: window.devicePixelRatio,
          canvasPixelW: canvas instanceof HTMLCanvasElement ? canvas.width : 0,
          canvasPixelH: canvas instanceof HTMLCanvasElement ? canvas.height : 0,
          canvasCssW: Math.round(cRect.width),
          canvasCssH: Math.round(cRect.height),
          canvasTouchAction: cStyle?.touchAction ?? '',
          canvasUserSelect: cStyle?.userSelect ?? '',
          overscrollBehavior: htmlStyle.overscrollBehavior ?? '',
          coarseMatch: window.matchMedia('(pointer: coarse) and (hover: none)').matches,
          shortLandscapeMatch: window.matchMedia('(max-height: 500px) and (orientation: landscape)').matches,
          kbdDisplay: kbdEl ? getComputedStyle(kbdEl).display : '',
          topBarHeight: topBar ? Math.round(topBar.getBoundingClientRect().height) : 0,
          stickRect: stick ? stick.getBoundingClientRect().toJSON() : null,
          dashRect: dashBtn ? dashBtn.getBoundingClientRect().toJSON() : null,
          rebootRect: rebootBtn ? rebootBtn.getBoundingClientRect().toJSON() : null,
          hasPortraitNudge: nudge !== null,
          inputFontPx: coarseInput ? Number.parseFloat(getComputedStyle(coarseInput).fontSize) : 0,
          selectFontPx: coarseSelect ? Number.parseFloat(getComputedStyle(coarseSelect).fontSize) : 0,
        };
      })()`,
    );

    check(
      metrics.dpr === 3 &&
        metrics.canvasCssW === width &&
        metrics.canvasCssH === height &&
        metrics.canvasPixelW === width * 2 &&
        metrics.canvasPixelH === height * 2,
      `Expected @3x clamped to DPR-2 backing buffer (${width * 2}x${height * 2}), got dpr=${metrics.dpr} css=${metrics.canvasCssW}x${metrics.canvasCssH} px=${metrics.canvasPixelW}x${metrics.canvasPixelH}`,
    );
    check(
      metrics.coarseMatch && metrics.shortLandscapeMatch,
      `Expected coarse+no-hover & short-landscape media queries on 844x390, got coarse=${metrics.coarseMatch} short=${metrics.shortLandscapeMatch}`,
    );
    check(
      metrics.kbdDisplay === 'none',
      `Expected .ns-kbd hidden on coarse/no-hover mobile, got display="${metrics.kbdDisplay}"`,
    );
    check(
      metrics.canvasTouchAction === 'none' &&
        metrics.canvasUserSelect === 'none' &&
        metrics.overscrollBehavior === 'none',
      `Expected canvas touch-action:none, user-select:none & html overscroll-behavior:none, got touch="${metrics.canvasTouchAction}" select="${metrics.canvasUserSelect}" overscroll="${metrics.overscrollBehavior}"`,
    );
    check(
      metrics.inputFontPx >= 16 && metrics.selectFontPx >= 16,
      `Expected >=16px coarse inputs/selects to prevent iOS focus zoom, got input=${metrics.inputFontPx} select=${metrics.selectFontPx}`,
    );
    check(
      metrics.topBarHeight > 0 && metrics.topBarHeight <= 60,
      `Expected slim landscape topbar (<=60px), got ${metrics.topBarHeight}px`,
    );
    check(
      metrics.stickRect !== null &&
        metrics.stickRect.width >= 120 &&
        metrics.dashRect !== null &&
        metrics.dashRect.height >= 44 &&
        metrics.rebootRect !== null &&
        metrics.rebootRect.height >= 44,
      `Expected visible floating touch stick & >=44px Dash/Reboot touch buttons, got stick=${JSON.stringify(metrics.stickRect)} dash=${JSON.stringify(metrics.dashRect)} reboot=${JSON.stringify(metrics.rebootRect)}`,
    );
    check(
      !metrics.hasPortraitNudge,
      'Expected .ns-portrait-nudge dropped in favor of first-class portrait play',
    );

    // Verify 3-column horizontal short-landscape draft modal fit (zero vertical overflow in 844x390)
    const landscapeDraftLayout = await evalJs(
      cdp,
      `(() => {
        const d = document.querySelector('dialog.ns-draft-dialog');
        if (!(d instanceof HTMLDialogElement)) return null;
        const cards = Array.from(d.querySelectorAll('.ns-draft-cards-modal .ns-draft-card'));
        const prevHidden = cards.map((c) => c.hidden);
        const prevText = cards.map((c) => c.textContent ?? '');
        const prevTransition = d.style.transition;
        d.style.transition = 'none';
        cards.forEach((c, idx) => {
          c.hidden = false;
          if (!c.textContent) c.textContent = '[' + (idx + 1) + '] Sample Mod · Lv1 -> Lv2';
        });
        try {
          if (!d.open) d.showModal();
          const dr = d.getBoundingClientRect();
          const rects = cards.map((c) => c.getBoundingClientRect());
          const sameRow =
            rects.length === 3 &&
            Math.abs(rects[0].top - rects[1].top) <= 6 &&
            Math.abs(rects[1].top - rects[2].top) <= 6 &&
            rects[0].left < rects[1].left &&
            rects[1].left < rects[2].left;
          return {
            top: dr.top,
            bottom: dr.bottom,
            left: dr.left,
            right: dr.right,
            sameRow,
            cardCount: rects.length,
          };
        } finally {
          if (d.open) d.close();
          cards.forEach((c, idx) => {
            c.hidden = prevHidden[idx] ?? false;
            if (!prevText[idx]) c.textContent = '';
          });
          d.style.transition = prevTransition;
        }
      })()`,
    );
    check(
      landscapeDraftLayout !== null &&
        landscapeDraftLayout.sameRow &&
        landscapeDraftLayout.top >= 0 &&
        landscapeDraftLayout.bottom <= height + 1 &&
        landscapeDraftLayout.left >= 0 &&
        landscapeDraftLayout.right <= width + 1,
      `Expected 3-column horizontal draft cards unclipped inside 844x390, got ${JSON.stringify(landscapeDraftLayout)}`,
    );

    // Exercise floating leash-follow virtual stick drag + tap on DASH & REBOOT in landscape
    if (metrics.stickRect && metrics.dashRect && metrics.rebootRect) {
      const sx = metrics.stickRect.left + Math.min(48, metrics.stickRect.width * 0.35);
      const sy = metrics.stickRect.top + metrics.stickRect.height * 0.55;
      await dispatchTouch(cdp, 'touchStart', [{ id: 1, x: sx, y: sy }]);
      await waitFrames(cdp, 2);
      const stickAtDown = await evalJs(
        cdp,
        `(() => {
          const pad = document.querySelector('.ns-touch-stick');
          const ring = document.querySelector('.ns-touch-stick-ring');
          const rr = ring ? ring.getBoundingClientRect() : null;
          return {
            active: pad?.getAttribute('data-active') ?? '',
            ringCenterX: rr ? rr.left + rr.width * 0.5 : 0,
            ringCenterY: rr ? rr.top + rr.height * 0.5 : 0,
          };
        })()`,
      );
      await dispatchTouch(cdp, 'touchMove', [{ id: 1, x: sx + 74, y: sy }]);
      await sleep(160);
      const stickAtLeash = await evalJs(
        cdp,
        `(() => {
          const ring = document.querySelector('.ns-touch-stick-ring');
          const rr = ring ? ring.getBoundingClientRect() : null;
          return {
            ringCenterX: rr ? rr.left + rr.width * 0.5 : 0,
          };
        })()`,
      );
      await dispatchTouch(cdp, 'touchEnd', []);
      await waitFrames(cdp, 2);
      const stickAtUp = await evalJs(
        cdp,
        `document.querySelector('.ns-touch-stick')?.getAttribute('data-active') ?? ''`,
      );
      check(
        stickAtDown.active === 'true' &&
          Math.abs(stickAtDown.ringCenterX - sx) <= 22 &&
          stickAtLeash.ringCenterX > stickAtDown.ringCenterX + 12 &&
          stickAtUp === 'false',
        `Expected floating leash-follow stick to anchor on down, follow beyond 36px leash, and reset on up (down=${JSON.stringify(stickAtDown)}, leash=${JSON.stringify(stickAtLeash)}, up="${stickAtUp}")`,
      );

      const dx = metrics.dashRect.left + metrics.dashRect.width * 0.5;
      const dy = metrics.dashRect.top + metrics.dashRect.height * 0.5;
      await dispatchTouch(cdp, 'touchStart', [{ id: 2, x: dx, y: dy }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      await sleep(80);

      const rx = metrics.rebootRect.left + metrics.rebootRect.width * 0.5;
      const ry = metrics.rebootRect.top + metrics.rebootRect.height * 0.5;
      await dispatchTouch(cdp, 'touchStart', [{ id: 3, x: rx, y: ry }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      const afterTouchReboot = await pollUntil(
        async () => {
          const h = await readHud(cdp);
          return h.rebootCharges === 1 ? h : null;
        },
        { timeoutMs: 4000, intervalMs: 80, throwOnTimeout: false },
      );
      check(
        afterTouchReboot !== null,
        `Expected touch REBOOT button to trigger Smart System Rollback (2 -> 1), got charges=${(await readHud(cdp)).rebootCharges}`,
      );
    }

    // Rotate to Portrait (390x844) -> verify first-class portrait playability (zero nudge, zero overflow, floating stick + Dash/Reboot)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: height,
      height: width,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('orientationchange'));`);
    await waitFrames(cdp, 8);
    const portraitMetrics = await evalJs(
      cdp,
      `(() => {
        const canvas = document.querySelector('.ns-stage canvas');
        const cRect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
        const stick = document.querySelector('.ns-touch-stick');
        const dashBtn = document.querySelector('.ns-touch-btn-dash');
        const rebootBtn = document.querySelector('.ns-touch-btn-reboot');
        return {
          canvasCssW: Math.round(cRect.width),
          canvasCssH: Math.round(cRect.height),
          canvasPixelW: canvas instanceof HTMLCanvasElement ? canvas.width : 0,
          canvasPixelH: canvas instanceof HTMLCanvasElement ? canvas.height : 0,
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
          stickRect: stick ? stick.getBoundingClientRect().toJSON() : null,
          dashRect: dashBtn ? dashBtn.getBoundingClientRect().toJSON() : null,
          rebootRect: rebootBtn ? rebootBtn.getBoundingClientRect().toJSON() : null,
        };
      })()`,
    );
    check(
      portraitMetrics.canvasCssW === height &&
        portraitMetrics.canvasCssH === width &&
        portraitMetrics.canvasPixelW === height * 2 &&
        portraitMetrics.canvasPixelH === width * 2 &&
        !portraitMetrics.overflowX,
      `Expected clean 390x844 portrait backing buffer (${height * 2}x${width * 2}) with 0 horizontal overflow, got ${JSON.stringify(portraitMetrics)}`,
    );
    check(
      portraitMetrics.stickRect !== null &&
        portraitMetrics.stickRect.width >= 140 &&
        portraitMetrics.stickRect.bottom <= width + 1 &&
        portraitMetrics.dashRect !== null &&
        portraitMetrics.dashRect.height >= 44 &&
        portraitMetrics.dashRect.right <= height + 1 &&
        portraitMetrics.rebootRect !== null &&
        portraitMetrics.rebootRect.height >= 44 &&
        portraitMetrics.rebootRect.right <= height + 1 &&
        portraitMetrics.stickRect.right <= portraitMetrics.dashRect.left + 2,
      `Expected non-overlapping portrait floating stick + >=44px Dash/Reboot inside 390x844, got ${JSON.stringify(portraitMetrics)}`,
    );
    if (portraitMetrics.stickRect && portraitMetrics.dashRect) {
      const psx = portraitMetrics.stickRect.left + portraitMetrics.stickRect.width * 0.45;
      const psy = portraitMetrics.stickRect.top + portraitMetrics.stickRect.height * 0.55;
      await dispatchTouch(cdp, 'touchStart', [{ id: 11, x: psx, y: psy }]);
      await dispatchTouch(cdp, 'touchMove', [{ id: 11, x: psx, y: psy - 48 }]);
      await sleep(120);
      const portraitActive = await evalJs(
        cdp,
        `document.querySelector('.ns-touch-stick')?.getAttribute('data-active') ?? ''`,
      );
      await dispatchTouch(cdp, 'touchEnd', []);
      check(
        portraitActive === 'true',
        `Expected portrait floating stick drag to activate cleanly at 390x844, got data-active="${portraitActive}"`,
      );
    }

    // Rotate back to 844x390 landscape for visibilitychange & scorecard checks
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('orientationchange'));`);
    await waitFrames(cdp, 8);

    // Verify solo visibilitychange auto-pause opens Pause Menu & Resume unpauses cleanly
    await evalJs(
      cdp,
      `(() => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => 'hidden',
        });
        document.dispatchEvent(new Event('visibilitychange'));
        delete document.visibilityState;
      })()`,
    );
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', true);
    const hiddenHud = await readHud(cdp);
    check(
      hiddenHud.matchState === 'paused' && hiddenHud.pauseMenuOpen,
      `Expected solo mobile run to auto-pause & open Pause Menu on visibilityState=hidden, got state="${hiddenHud.matchState}" pauseMenuOpen=${hiddenHud.pauseMenuOpen}`,
    );

    // Resume from visibilitychange auto-pause -> verify live, then open Pause -> Scorecard (100dvh)
    await clickButtonByPrefix(cdp, 'Resume', 'dialog.ns-pause-dialog');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', false);
    const resumedMobileHud = await readHud(cdp);
    check(
      !resumedMobileHud.pauseMenuOpen && resumedMobileHud.matchState === 'live',
      `Expected clicking Resume after visibilitychange to restore live run, got open=${resumedMobileHud.pauseMenuOpen} state="${resumedMobileHud.matchState}"`,
    );

    await clickSelectorTrusted(cdp, 'button.ns-btn-menu');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', true);
    await clickButtonByPrefix(cdp, 'Scorecard', 'dialog.ns-pause-dialog');
    await waitForOverlaySettled(cdp, 'dialog.ns-pause-dialog', false);
    await waitForOverlaySettled(cdp, 'dialog.ns-scorecard-dialog', true);
    const dialogBox = await evalJs(
      cdp,
      `(() => {
        const d = document.querySelector('dialog.ns-scorecard-dialog');
        if (!(d instanceof HTMLDialogElement) || !d.open) return null;
        const r = d.getBoundingClientRect();
        const s = getComputedStyle(d);
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, overflowY: s.overflowY };
      })()`,
    );
    check(
      dialogBox !== null &&
        dialogBox.top >= 0 &&
        dialogBox.bottom <= height + 1 &&
        dialogBox.left >= 0 &&
        dialogBox.right <= width + 1 &&
        dialogBox.overflowY === 'auto',
      `Expected Scorecard <dialog> unclipped and scrollable in 844x390 (100dvh), got ${JSON.stringify(dialogBox)}`,
    );
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    try {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    } catch {
      // Ignore cleanup errors if CDP closed
    }
  }

  return {
    name: 'Mobile Landscape (844x390) + Portrait (390x844 @3x DPR-2 clamp, floating stick, 3-col draft & 100dvh scorecard)',
    backend,
    failures,
  };
}

function reportFailures(failures) {
  for (const f of failures) {
    console.error(`   - ${f}`);
  }
  return failures.length;
}

async function main() {
  const externalUrl = parseCliUrl(process.argv.slice(2));
  const server = externalUrl ? null : await startViteServer();
  const url = withPinnedSeed(externalUrl ?? server.url);
  let chrome = null;
  let cdp = null;

  const {
    consoleErrors,
    pageExceptions,
    failedResponses,
    auditIssues,
    attachCdpMonitors,
  } = createCdpMonitorCollector();

  try {
    chrome = await startHeadlessChrome();
    cdp = new CdpSession(chrome.wsUrl);
    await cdp.connect();
    await attachCdpMonitors(cdp);

    let totalFailures = 0;

    const desktopScenarios = [
      {
        name: 'Desktop DPR 1.0 (1280x720 + Stage Picker/HUD/mouse-steer/Pause/audio/shake/rollback/.nswm/heap)',
        width: 1280,
        height: 720,
        dpr: 1,
        stageId: 1,
        expectedStageToken: 'CORRIDOR',
        fullChecks: true,
        testResize: false,
      },
      {
        name: 'Desktop HiDPI DPR 2.0 (1024x640 -> resize 1280x720 + Open Field)',
        width: 1024,
        height: 640,
        dpr: 2,
        stageId: 3,
        expectedStageToken: 'OPEN FIELD',
        fullChecks: false,
        testResize: true,
      },
    ];

    for (const sc of desktopScenarios) {
      const res = await runDesktopScenario(cdp, url, sc);
      const status = res.failures.length === 0 ? 'PASS' : 'FAIL';
      console.log(
        `[${status}] ${res.name} | backend=${res.backend} | runnerPx=${res.runnerPx} | enemyPx=${res.enemyPx}`,
      );
      totalFailures += reportFailures(res.failures);
    }

    const coopRes = await runCoopMultiTabScenario(cdp, chrome, url, attachCdpMonitors);
    console.log(`[${coopRes.failures.length === 0 ? 'PASS' : 'FAIL'}] ${coopRes.name}`);
    totalFailures += reportFailures(coopRes.failures);

    const mobileRes = await runMobileLandscapeScenario(cdp, url);
    console.log(
      `[${mobileRes.failures.length === 0 ? 'PASS' : 'FAIL'}] ${mobileRes.name} | backend=${mobileRes.backend}`,
    );
    totalFailures += reportFailures(mobileRes.failures);

    if (consoleErrors.length > 0) {
      console.error(`[FAIL] Console errors (${consoleErrors.length}):`, consoleErrors);
      totalFailures += consoleErrors.length;
    }
    if (pageExceptions.length > 0) {
      console.error(`[FAIL] Uncaught exceptions (${pageExceptions.length}):`, pageExceptions);
      totalFailures += pageExceptions.length;
    }
    if (failedResponses.length > 0) {
      console.error(`[FAIL] Failed HTTP responses (${failedResponses.length}):`, failedResponses);
      totalFailures += failedResponses.length;
    }
    if (auditIssues.length > 0) {
      console.error(`[FAIL] Chrome Audits issues (${auditIssues.length}):`, auditIssues);
      totalFailures += auditIssues.length;
    }

    if (totalFailures > 0) {
      console.error(`\nNull Swarm browser verification FAILED with ${totalFailures} issue(s).`);
      process.exitCode = 1;
    } else {
      console.log(
        '\nNull Swarm browser verification PASSED (0 console errors, 0 failed requests, 0 Audits issues, Stage Picker, Full-Bleed HUD, Hold-Mouse, Pause/Gear, DPR 1.0/2.0, audio/shake/.nswm/heap, 2P co-op & 844x390 @3x mobile touch verified).',
      );
    }
  } finally {
    cdp?.close();
    await chrome?.stop();
    server?.stop();
  }
}

await main();
