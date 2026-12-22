import { pollUntil, sleep } from '../cdpHarness.mjs';
import {
  PINNED_VERIFY_SEED,
  capturePng,
  clickButtonByPrefix,
  clickSelectorTrusted,
  deployFromStagePicker,
  evalJs,
  holdKey,
  mouseMove,
  pressKey,
  probeAudioMuted,
  probeAudioSignal,
  readHud,
  readJsHeapUsedBytes,
  readMinVisibleFont,
  setViewport,
  waitForOverlaySettled,
  waitForReady,
  waitFrames,
  withBlockedClipboard,
} from '../pageHelpers.mjs';
import {
  countPixelsInBoxCss,
  countPixelsNearCss,
  isEnemyNeon,
  isRunnerCyan,
} from '../pixels.mjs';

export async function runDesktopScenario(
  cdp,
  url,
  { name, width, height, dpr, stageId, expectedStageToken, fullChecks, testResize },
) {
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  await setViewport(cdp, { width, height, dpr, mobile: false });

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
    await setViewport(cdp, { width: newW, height: newH, dpr, mobile: false });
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
    const audioProbe = await probeAudioSignal(cdp, '__nsAudioProbe');
    check(
      audioProbe.available && audioProbe.state === 'running',
      `Expected Web Audio running after user gesture, got ${JSON.stringify(audioProbe)}`,
    );
    check(
      audioProbe.triggered && audioProbe.peak > 0.001,
      `Expected unmuted audio peak > 0.001, got ${JSON.stringify(audioProbe)}`,
    );

    await pressKey(cdp, 'm', 'KeyM', 77);
    await waitFrames(cdp, 2);
    const mutedHud = await readHud(cdp);
    const mutedProbe = await probeAudioMuted(cdp, '__nsAudioProbe', 'nullswarm.audio.muted');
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
    const unmutedProbe = await probeAudioSignal(cdp, '__nsAudioProbe', {
      waitForRunning: false,
      preDelayMs: 35,
    });
    const unmutedHud = await readHud(cdp);
    check(
      !unmutedHud.mutePressed && unmutedProbe.triggered && unmutedProbe.peak > 0.001,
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

    await withBlockedClipboard(cdp, async () => {
      await clickButtonByPrefix(cdp, 'Copy Run Summary', 'dialog.ns-scorecard-dialog');
      await waitFrames(cdp, 3);
      const fallbackScHud = await readHud(cdp);
      check(
        fallbackScHud.scorecardCopyFallbackVisible &&
          fallbackScHud.scorecardCopyFallbackValue.includes('Null Swarm Run Summary') &&
          fallbackScHud.scorecardCopyStatusText.includes('Clipboard blocked'),
        `Expected blocked clipboard to reveal selectable Run Summary fallback textarea, got visible=${fallbackScHud.scorecardCopyFallbackVisible} status="${fallbackScHud.scorecardCopyStatusText}"`,
      );
    });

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
