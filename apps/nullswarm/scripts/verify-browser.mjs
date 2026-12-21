#!/usr/bin/env node
/**
 * Real-Chrome CDP pixel-truth & multiplayer verification gate for Null Swarm.
 *
 * Reuses root `scripts/browser/{cdpHarness,pngPixels}.mjs` (0 extra npm deps) to verify:
 *   1. Desktop DPR 1.0 (1280x720), DPR 1.5 (1280x720), and DPR 2.0 (1024x640 -> 1280x720 resize):
 *      - Runner visibly centered, neon ParticleContainer enemy pool uploads rendered, live 30 Hz ticks
 *      - Zero console errors, uncaught page exceptions, >=400 HTTP responses, or Chrome Audits issues
 *      - Accessibility floor (>=12px font, 1 <h1>, <main>, focusable canvas, Pause without aria-pressed)
 *      - Web Audio digital signal peak probe (>0.001 unmuted, <=0.0005 muted, localStorage persisted, M hotkey)
 *      - Shake toggle, Shift Cyber Dash, R Smart System Rollback (charge decrement + EMP)
 *      - Cyber Scorecard modal Tab focus containment, .nswm export + headless import verification,
 *        Retry Same Seed / New Seed & JSHeapUsedSize stability
 *   2. Multi-tab 2P Co-op Lockstep (Host + Guest):
 *      - 2P RoomDO connection, 1 B input-delta movement sync, Smart System Rollback across tabs,
 *        non-blocking 1/2/3 Co-op Draft strip (0 combat freeze), and disconnect Safe-Spot
 *   3. Landscape Mobile (844x390 @3x):
 *      - DPR-2 backing buffer clamp (1688x780), coarse/no-hover & short-landscape CSS, hidden .ns-kbd,
 *        dismissible portrait nudge (390x844), virtual thumbstick + Dash/Reboot touch controls,
 *        solo visibilitychange auto-pause, and unclipped 100dvh Scorecard modal
 *
 * Usage:
 *   npm run test:browser -w apps/nullswarm
 *   node apps/nullswarm/scripts/verify-browser.mjs --url http://localhost:5173/
 */

import process from 'node:process';
import {
  CdpSession,
  createCdpMonitorCollector,
  openExtraTab,
  pollUntil,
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
  pressKey,
  readHud,
  readJsHeapUsedBytes,
  readMinVisibleFont,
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

async function runDesktopScenario(cdp, url, { name, width, height, dpr, fullChecks, testResize }) {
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
  const initialHud = await waitForReady(cdp);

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
    !initialHud.pauseHasAriaPressed,
    'Expected dynamic Pause/Resume button NOT to set aria-pressed',
  );
  check(
    fontCheck.minVisibleFontPx >= 11.99,
    `Expected live-DOM min visible font >= 12px [dpr=${dpr}], got ${fontCheck.minVisibleFontPx}px (${fontCheck.minVisibleFontSample})`,
  );

  // Verify logical canvas backing store scales cleanly with DPR (capped at 2)
  const expectedDpr = Math.min(2, dpr);
  check(
    Math.abs(initialHud.canvasPixelW - Math.round(width * expectedDpr)) <= 2 &&
      Math.abs(initialHud.canvasPixelH - Math.round(height * expectedDpr)) <= 2,
    `Expected canvas backing buffer ~${Math.round(width * expectedDpr)}x${Math.round(height * expectedDpr)} [dpr=${dpr}], got ${initialHud.canvasPixelW}x${initialHud.canvasPixelH}`,
  );

  // Verify runner cyan diamond visibly rendered at viewport center
  const startPng = await capturePng(cdp);
  const runnerCenter = countPixelsNearCss(
    startPng,
    Math.round(width * 0.5),
    Math.round(height * 0.5),
    width,
    height,
    18,
    isRunnerCyan,
  );
  check(
    runnerCenter.matches >= 12,
    `Expected runner cyan pixels at viewport center (${Math.round(width * 0.5)}, ${Math.round(height * 0.5)}) [dpr=${dpr}], matched ${runnerCenter.matches}`,
  );

  // Wait for live 30 Hz enemies to spawn and verify ParticleContainer upload pixel truth
  let enemyPx = 0;
  await pollUntil(
    async () => {
      const png = await capturePng(cdp);
      enemyPx = countPixelsInBoxCss(
        png,
        24,
        64,
        width - 24,
        height - 48,
        width,
        height,
        isEnemyNeon,
      );
      return enemyPx >= 16;
    },
    { timeoutMs: 7000, intervalMs: 250, throwOnTimeout: false },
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
      20,
      isRunnerCyan,
    );
    check(
      Math.abs(resizedHud.canvasPixelW - Math.round(newW * expectedDpr)) <= 2 &&
        Math.abs(resizedHud.canvasPixelH - Math.round(newH * expectedDpr)) <= 2 &&
        resizedCenter.matches >= 12,
      `Expected clean DPR-2 resize to ${newW}x${newH} with centered runner, got px=${resizedHud.canvasPixelW}x${resizedHud.canvasPixelH} centerPx=${resizedCenter.matches}`,
    );
  }

  if (fullChecks) {
    // 1. Shake toggle (real user gesture also unlocks Web Audio)
    check(
      !initialHud.mutePressed && initialHud.shakePressed,
      `Expected initial Mute=false & Shake=true, got mute=${initialHud.mutePressed} shake=${initialHud.shakePressed}`,
    );
    await clickSelectorTrusted(cdp, 'button.ns-btn-shake');
    await waitFrames(cdp, 2);
    const shakeOff = await readHud(cdp);
    check(!shakeOff.shakePressed, 'Expected Shake button aria-pressed="false" after click');
    await clickSelectorTrusted(cdp, 'button.ns-btn-shake');
    await waitFrames(cdp, 2);
    const shakeOn = await readHud(cdp);
    check(shakeOn.shakePressed, 'Expected Shake button aria-pressed="true" after second click');

    // 2. Web Audio digital signal probe (unmuted > 0.001 -> M mute <= 0.0005 -> unmute > 0.001)
    const audioProbe = await evalJs(
      cdp,
      `(async () => {
        const probe = window.__nsAudioProbe;
        if (!probe) return { available: false };
        const triggered = probe.triggerProbeCue();
        await new Promise(r => setTimeout(r, 40));
        let peakUnmuted = 0;
        for (let i = 0; i < 6; i++) {
          peakUnmuted = Math.max(peakUnmuted, probe.samplePeak());
          await new Promise(r => setTimeout(r, 12));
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
        await new Promise(r => setTimeout(r, 110));
        const probe = window.__nsAudioProbe;
        const blocked = probe ? probe.triggerProbeCue() : false;
        const peakMuted = probe ? probe.samplePeak() : -1;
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
        await new Promise(r => setTimeout(r, 45));
        const probe = window.__nsAudioProbe;
        const triggered = probe ? probe.triggerProbeCue() : false;
        await new Promise(r => setTimeout(r, 35));
        let peakRestored = 0;
        for (let i = 0; i < 6; i++) {
          peakRestored = Math.max(peakRestored, probe ? probe.samplePeak() : 0);
          await new Promise(r => setTimeout(r, 12));
        }
        return { triggered, peakRestored };
      })()`,
    );
    const unmutedHud = await readHud(cdp);
    check(
      !unmutedHud.mutePressed && unmutedProbe.triggered && unmutedProbe.peakRestored > 0.001,
      `Expected unmuting to restore audio peak > 0.001, got pressed=${unmutedHud.mutePressed} probe=${JSON.stringify(unmutedProbe)}`,
    );

    // 3. WASD movement, Shift Cyber Dash, and R Smart System Rollback (2 -> 1 charge)
    await holdKey(cdp, 'd', 'KeyD', 350);
    await pressKey(cdp, 'Shift', 'ShiftLeft', 16);
    await sleep(120);
    await pressKey(cdp, 'r', 'KeyR', 82);
    const afterReboot = await pollUntil(
      async () => {
        const h = await readHud(cdp);
        return h.rebootText.includes('(1)') ? h : null;
      },
      { timeoutMs: 4000, intervalMs: 60, throwOnTimeout: false },
    );
    check(
      afterReboot !== null && afterReboot.rebootText.includes('(1)'),
      `Expected R Smart System Rollback to consume 1 charge (2 -> 1), got "${(await readHud(cdp)).rebootText}"`,
    );

    // 4. Open Cyber Scorecard, verify 8 metrics, Tab focus containment, .nswm export + import verify
    await clickSelectorTrusted(cdp, 'button.ns-btn-scorecard');
    await waitFrames(cdp, 4);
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

    // Intercept exported .nswm Blob bytes during real Export .nswm click, then feed into file input to verify headlessly!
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

    // 5. Retry Same Seed -> keeps seed 1337, restores 2 reboot charges; New Seed -> fresh seed + JSHeapUsedSize stability
    const heapBefore = await readJsHeapUsedBytes(cdp);
    await clickButtonByPrefix(cdp, 'Retry Same Seed', 'dialog.ns-scorecard-dialog');
    await waitFrames(cdp, 6);
    const afterRetry = await readHud(cdp);
    check(
      !afterRetry.scorecardOpen &&
        afterRetry.rebootText.includes('(2)') &&
        afterRetry.statusLive.includes(`Seed ${PINNED_VERIFY_SEED}`),
      `Expected Retry Same Seed to keep Seed ${PINNED_VERIFY_SEED} & reset charges to 2, got status="${afterRetry.statusLive}" reboot="${afterRetry.rebootText}"`,
    );

    for (let cycle = 0; cycle < 2; cycle++) {
      await clickSelectorTrusted(cdp, 'button.ns-btn-scorecard');
      await waitFrames(cdp, 3);
      await clickButtonByPrefix(cdp, 'New Seed', 'dialog.ns-scorecard-dialog');
      await waitFrames(cdp, 6);
    }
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

    // Host opens Co-op Relay panel, enters fresh roomId, selects 2P, and joins
    await evalJs(
      hostCdp,
      `(() => {
        const det = document.querySelector('details.ns-coop-panel');
        if (det instanceof HTMLDetailsElement) det.open = true;
        const inp = document.getElementById('ns-room-id');
        const sel = document.getElementById('ns-player-count');
        if (inp instanceof HTMLInputElement) inp.value = ${JSON.stringify(roomId)};
        if (sel instanceof HTMLSelectElement) sel.value = '2';
      })()`,
    );
    await clickButtonByPrefix(hostCdp, 'Join / Create', '.ns-coop-form');

    await pollUntil(
      async () => {
        const h = await readHud(hostCdp);
        return h.roomInfo.includes(`Room ${roomId}`) && h.roomInfo.includes('P1') ? h : null;
      },
      {
        timeoutMs: 8000,
        intervalMs: 80,
        description: 'Host P1 room join',
        describeFailure: async () => {
          const h = await readHud(hostCdp);
          return `roomInfo="${h.roomInfo}" statusLive="${h.statusLive}"`;
        },
      },
    );

    // Guest joins in a second tab
    guestTab = await openExtraTab(chrome.debugPort, attachCdpMonitors, { width, height });
    await guestTab.cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await guestTab.cdp.send('Page.navigate', { url });
    await waitForReady(guestTab.cdp);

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

    const synced = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.roomInfo.includes('(2/2)') && g.roomInfo.includes('(2/2)') ? { h, g } : null;
      },
      { timeoutMs: 10000, intervalMs: 80, description: '2P Host + Guest RoomDO sync' },
    );
    check(
      synced.h.roomInfo.includes('P1 (2/2)') && synced.g.roomInfo.includes('P2 (2/2)'),
      `Expected P1 (2/2) & P2 (2/2), got host="${synced.h.roomInfo}" guest="${synced.g.roomInfo}"`,
    );

    // Ensure unpaused so 30 Hz co-op ticks stream across both tabs
    if (synced.h.matchState === 'paused') {
      await clickSelectorTrusted(hostCdp, 'button.ns-btn-pause');
    }

    // Wait ~1.8s at center so initial Pulse Shard kills drop Data Shards on the 14-tile ring,
    // then roam ~14 tiles outward in opposite loops (1 B input-delta sync) to vacuum >= 54 XP -> Lvl 2 Co-op Draft
    await sleep(1600);
    const legs = [
      ['d', 'KeyD', 'a', 'KeyA', 2100],
      ['s', 'KeyS', 'w', 'KeyW', 2000],
      ['a', 'KeyA', 'd', 'KeyD', 2400],
      ['w', 'KeyW', 's', 'KeyS', 2400],
      ['d', 'KeyD', 'a', 'KeyA', 2200],
      ['s', 'KeyS', 'w', 'KeyW', 2200],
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

    // Pick card [1] on Host & card [2] on Guest while staying LIVE (0 combat freeze)
    await pressKey(hostCdp, '1', 'Digit1', 49);
    await pressKey(guestTab.cdp, '2', 'Digit2', 50);
    const afterDraftPick = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return !h.coopDraftVisible && !g.coopDraftVisible && h.matchState === 'live'
          ? { h, g }
          : null;
      },
      { timeoutMs: 4000, intervalMs: 80, throwOnTimeout: false },
    );
    check(
      afterDraftPick !== null,
      'Expected pressing 1/2 in 2P Co-op to consume non-blocking draft strip without pausing',
    );

    // Trigger Smart System Rollback (R) from Host -> BOTH tabs decrement reboot charges 2 -> 1!
    await pressKey(hostCdp, 'r', 'KeyR', 82);
    const afterCoopReboot = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readHud(hostCdp), readHud(guestTab.cdp)]);
        return h.rebootText.includes('(1)') && g.rebootText.includes('(1)') ? { h, g } : null;
      },
      { timeoutMs: 5000, intervalMs: 80, throwOnTimeout: false },
    );
    check(
      afterCoopReboot !== null,
      `Expected 2P Smart System Rollback to sync reboot charge (2 -> 1) across Host and Guest, got host="${(await readHud(hostCdp)).rebootText}" guest="${(await readHud(guestTab.cdp)).rebootText}"`,
    );

    // Close Guest tab -> verify Host receives disconnect Safe-Spot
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
    await guestTab?.close();
  }

  return {
    name: 'Multi-Tab 2P Co-op Lockstep (delta sync, 0-freeze draft, Smart System Rollback & Safe-Spot)',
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
    const hud = await waitForReady(cdp);
    backend = hud.backend;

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
        return {
          dpr: window.devicePixelRatio,
          canvasPixelW: canvas instanceof HTMLCanvasElement ? canvas.width : 0,
          canvasPixelH: canvas instanceof HTMLCanvasElement ? canvas.height : 0,
          canvasCssW: Math.round(cRect.width),
          canvasCssH: Math.round(cRect.height),
          canvasTouchAction: cStyle?.touchAction ?? '',
          canvasUserSelect: cStyle?.userSelect ?? '',
          coarseMatch: window.matchMedia('(pointer: coarse) and (hover: none)').matches,
          shortLandscapeMatch: window.matchMedia('(max-height: 500px) and (orientation: landscape)').matches,
          kbdDisplay: kbdEl ? getComputedStyle(kbdEl).display : '',
          topBarHeight: topBar ? Math.round(topBar.getBoundingClientRect().height) : 0,
          stickRect: stick ? stick.getBoundingClientRect().toJSON() : null,
          dashRect: dashBtn ? dashBtn.getBoundingClientRect().toJSON() : null,
          rebootRect: rebootBtn ? rebootBtn.getBoundingClientRect().toJSON() : null,
          nudgeHeight: nudge ? Math.round(nudge.getBoundingClientRect().height) : 0,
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
      metrics.canvasTouchAction === 'none' && metrics.canvasUserSelect === 'none',
      `Expected canvas touch-action:none & user-select:none, got touch="${metrics.canvasTouchAction}" select="${metrics.canvasUserSelect}"`,
    );
    check(
      metrics.topBarHeight > 0 && metrics.topBarHeight <= 60,
      `Expected slim landscape topbar (<=60px), got ${metrics.topBarHeight}px`,
    );
    check(
      metrics.stickRect !== null &&
        metrics.stickRect.width >= 96 &&
        metrics.dashRect !== null &&
        metrics.dashRect.height >= 44 &&
        metrics.rebootRect !== null &&
        metrics.rebootRect.height >= 44,
      `Expected visible touch stick & >=44px Dash/Reboot touch buttons, got stick=${JSON.stringify(metrics.stickRect)} dash=${JSON.stringify(metrics.dashRect)} reboot=${JSON.stringify(metrics.rebootRect)}`,
    );
    check(
      metrics.nudgeHeight === 0,
      `Expected portrait nudge hidden in landscape, got height=${metrics.nudgeHeight}`,
    );

    // Rotate to Portrait (390x844) -> verify portrait nudge visible -> dismiss -> rotate back
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: height,
      height: width,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    });
    await waitFrames(cdp, 6);
    const portraitNudge = await evalJs(
      cdp,
      `(() => {
        const el = document.querySelector('.ns-portrait-nudge');
        return { h: el ? Math.round(el.getBoundingClientRect().height) : 0, dismissed: el?.getAttribute('data-dismissed') ?? '' };
      })()`,
    );
    check(
      portraitNudge.h > 0 && portraitNudge.dismissed === 'false',
      `Expected portrait nudge visible at 390x844, got ${JSON.stringify(portraitNudge)}`,
    );
    await clickButtonByPrefix(cdp, 'Dismiss', '.ns-portrait-nudge');
    await waitFrames(cdp, 3);
    const dismissedNudge = await evalJs(
      cdp,
      `(() => {
        const el = document.querySelector('.ns-portrait-nudge');
        return { h: el ? Math.round(el.getBoundingClientRect().height) : 0, dismissed: el?.getAttribute('data-dismissed') ?? '' };
      })()`,
    );
    check(
      dismissedNudge.h === 0 && dismissedNudge.dismissed === 'true',
      `Expected portrait nudge dismissed cleanly, got ${JSON.stringify(dismissedNudge)}`,
    );

    // Rotate back to 844x390 landscape
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });
    await waitFrames(cdp, 6);

    // Exercise real touch drag on virtual thumbstick + tap on DASH & REBOOT buttons
    if (metrics.stickRect && metrics.dashRect && metrics.rebootRect) {
      const sx = metrics.stickRect.left + metrics.stickRect.width * 0.5;
      const sy = metrics.stickRect.top + metrics.stickRect.height * 0.5;
      await dispatchTouch(cdp, 'touchStart', [{ id: 1, x: sx, y: sy }]);
      await dispatchTouch(cdp, 'touchMove', [{ id: 1, x: sx + 32, y: sy }]);
      await sleep(160);
      await dispatchTouch(cdp, 'touchEnd', []);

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
          return h.rebootText.includes('(1)') ? h : null;
        },
        { timeoutMs: 4000, intervalMs: 80, throwOnTimeout: false },
      );
      check(
        afterTouchReboot !== null,
        `Expected touch REBOOT button to trigger Smart System Rollback (2 -> 1), got "${(await readHud(cdp)).rebootText}"`,
      );
    }

    // Verify solo visibilitychange auto-pause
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
    await waitFrames(cdp, 6);
    const hiddenHud = await readHud(cdp);
    check(
      hiddenHud.matchState === 'paused',
      `Expected solo mobile run to auto-pause on visibilityState=hidden, got "${hiddenHud.matchState}"`,
    );

    // Open Scorecard dialog and verify it fits unclipped within 844x390 (100dvh)
    await clickSelectorTrusted(cdp, 'button.ns-btn-scorecard');
    await waitFrames(cdp, 4);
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
    name: 'Landscape Mobile (844x390 @3x DPR-2 clamp, touch stick/Dash/Reboot, portrait nudge & 100dvh scorecard)',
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
        name: 'Desktop DPR 1.0 (1280x720 + audio/shake/rollback/.nswm/heap)',
        width: 1280,
        height: 720,
        dpr: 1,
        fullChecks: true,
        testResize: false,
      },
      {
        name: 'Desktop HiDPI DPR 1.5 (1280x720)',
        width: 1280,
        height: 720,
        dpr: 1.5,
        fullChecks: false,
        testResize: false,
      },
      {
        name: 'Desktop HiDPI DPR 2.0 (1024x640 -> resize 1280x720)',
        width: 1024,
        height: 640,
        dpr: 2,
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
        '\nNull Swarm browser verification PASSED (0 console errors, 0 failed requests, 0 Audits issues, DPR 1.0/1.5/2.0, audio/shake/.nswm/heap, 2P co-op & 844x390 @3x mobile touch verified).',
      );
    }
  } finally {
    cdp?.close();
    await chrome?.stop();
    server?.stop();
  }
}

await main();
