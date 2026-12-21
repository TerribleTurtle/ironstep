import { sleep } from '../cdpHarness.mjs';
import {
  capturePng,
  clickButtonByPrefix,
  dispatchTouch,
  ensurePaused,
  evalJs,
  readHud,
  readHudSafeFrame,
  stepTicks,
  waitForSimReady,
  waitFrames,
} from '../pageHelpers.mjs';
import {
  countPixelsNearCss,
  findOpenTerrainPoint,
  isBuildableFloor,
  isCoreCyan,
} from '../pixels.mjs';

export async function runMobileLandscapeScenario(cdp, url) {
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };
  const width = 844;
  const height = 390;
  const dpr = 3;
  let backend = '';
  let corePx = 0;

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
    await waitForSimReady(cdp, 0);
    await waitFrames(cdp, 6);

    const initialHud = await readHud(cdp);
    backend = initialHud.backend;

    // 1. Verify DPR-2 clamp at deviceScaleFactor=3, coarse/no-hover CSS, compact landscape HUD & unclipped Ready card
    const mobileMetrics = await evalJs(
      cdp,
      `(() => {
        const canvas = document.querySelector('.pf-stage canvas');
        const cRect = canvas ? canvas.getBoundingClientRect() : { width: 0, height: 0 };
        const cStyle = canvas ? getComputedStyle(canvas) : null;
        const toolbar = document.querySelector('.pf-hotbar-toolbar');
        const tbStyle = toolbar ? getComputedStyle(toolbar) : null;
        const firstBuildBtn = document.querySelector('.pf-hotbar-toolbar button[data-building-id]');
        const firstBuildRect = firstBuildBtn ? firstBuildBtn.getBoundingClientRect() : null;
        const kbdEl = document.querySelector('.pf-kbd');
        const kbdDisplay = kbdEl ? getComputedStyle(kbdEl).display : '';
        const roleEl = document.querySelector('.pf-blueprint-role');
        const roleText = roleEl ? (roleEl.textContent ?? '').trim() : '';
        const nudge = document.querySelector('.pf-portrait-nudge');
        const nudgeRect = nudge ? nudge.getBoundingClientRect() : null;
        const readyCard = document.querySelector('.pf-ready-card');
        const readyRect = readyCard ? readyCard.getBoundingClientRect() : null;
        const readySeedInput = document.querySelector('.pf-ready-seed-input');
        const coopInput = document.querySelector('.pf-coop-input');
        const coopSelect = document.querySelector('.pf-coop-select');
        const topBar = document.querySelector('.pf-top-bar');
        const topRect = topBar ? topBar.getBoundingClientRect() : null;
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
          toolbarTouchAction: tbStyle?.touchAction ?? '',
          toolbarOverflowX: tbStyle?.overflowX ?? '',
          buildBtnHeight: firstBuildRect ? Math.round(firstBuildRect.height) : 0,
          kbdDisplay,
          roleText,
          nudgeHeight: nudgeRect ? Math.round(nudgeRect.height) : 0,
          readySeedFontPx: readySeedInput ? Number.parseFloat(getComputedStyle(readySeedInput).fontSize) : 0,
          coopInputFontPx: coopInput ? Number.parseFloat(getComputedStyle(coopInput).fontSize) : 0,
          coopSelectFontPx: coopSelect ? Number.parseFloat(getComputedStyle(coopSelect).fontSize) : 0,
          readyRect: readyRect
            ? {
                left: readyRect.left,
                top: readyRect.top,
                right: readyRect.right,
                bottom: readyRect.bottom,
                height: readyRect.height,
              }
            : null,
          topBarHeight: topRect ? Math.round(topRect.height) : 0,
        };
      })()`,
    );

    const safeFrame = await readHudSafeFrame(cdp, width, height, 80);
    check(
      mobileMetrics.dpr === 3 &&
        mobileMetrics.canvasCssW === width &&
        mobileMetrics.canvasCssH === height &&
        mobileMetrics.canvasPixelW === width * 2 &&
        mobileMetrics.canvasPixelH === height * 2,
      `Expected deviceScaleFactor=3 clamped to DPR-2 backing buffer (${width * 2}x${height * 2}), got dpr=${mobileMetrics.dpr} css=${mobileMetrics.canvasCssW}x${mobileMetrics.canvasCssH} px=${mobileMetrics.canvasPixelW}x${mobileMetrics.canvasPixelH}`,
    );
    check(
      mobileMetrics.coarseMatch && mobileMetrics.shortLandscapeMatch,
      `Expected coarse+no-hover & short-landscape media queries to match on 844x390 mobile, got coarse=${mobileMetrics.coarseMatch} shortLandscape=${mobileMetrics.shortLandscapeMatch}`,
    );
    check(
      mobileMetrics.kbdDisplay === 'none',
      `Expected .pf-kbd badges hidden on coarse/no-hover devices, got display="${mobileMetrics.kbdDisplay}"`,
    );
    check(
      mobileMetrics.canvasTouchAction === 'none' && mobileMetrics.canvasUserSelect === 'none',
      `Expected canvas touch-action:none and user-select:none, got touchAction="${mobileMetrics.canvasTouchAction}" userSelect="${mobileMetrics.canvasUserSelect}"`,
    );
    check(
      mobileMetrics.toolbarTouchAction.includes('pan-x') &&
        mobileMetrics.toolbarOverflowX === 'auto' &&
        mobileMetrics.buildBtnHeight >= 44,
      `Expected single-row pan-x Build Deck with >=44px touch targets, got touchAction="${mobileMetrics.toolbarTouchAction}" overflowX="${mobileMetrics.toolbarOverflowX}" btnH=${mobileMetrics.buildBtnHeight}`,
    );
    check(
      mobileMetrics.roleText.length > 0 && initialHud.blueprintSpecName === '1: Wall',
      `Expected compact touch spec cue showing selected building name & role, got name="${initialHud.blueprintSpecName}" role="${mobileMetrics.roleText}"`,
    );
    check(
      safeFrame.safeH >= 180 && mobileMetrics.topBarHeight <= 60,
      `Expected slim landscape HUD with >=180px safe arena height and <=60px top bar, got safeH=${safeFrame.safeH} topBarH=${mobileMetrics.topBarHeight}`,
    );
    check(
      mobileMetrics.readyRect !== null &&
        mobileMetrics.readyRect.top >= 0 &&
        mobileMetrics.readyRect.bottom <= height &&
        mobileMetrics.readyRect.left >= 0 &&
        mobileMetrics.readyRect.right <= width,
      `Expected Ready card unclipped inside 844x390 viewport, got ${JSON.stringify(mobileMetrics.readyRect)}`,
    );
    check(
      mobileMetrics.nudgeHeight === 0,
      `Expected portrait nudge hidden in landscape, got height=${mobileMetrics.nudgeHeight}`,
    );
    check(
      mobileMetrics.readySeedFontPx >= 16 &&
        mobileMetrics.coopInputFontPx >= 16 &&
        mobileMetrics.coopSelectFontPx >= 16,
      `Expected >=16px font-size on coarse inputs/selects to prevent iOS focus zoom, got seed=${mobileMetrics.readySeedFontPx} coopInput=${mobileMetrics.coopInputFontPx} coopSelect=${mobileMetrics.coopSelectFontPx}`,
    );

    // 2. Rotate to portrait (390x844) -> verify dismissible portrait nudge -> dismiss -> rotate back to 844x390
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: height,
      height: width,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('orientationchange'));`);
    await waitFrames(cdp, 6);

    const portraitCheck = await evalJs(
      cdp,
      `(() => {
        const nudge = document.querySelector('.pf-portrait-nudge');
        const r = nudge ? nudge.getBoundingClientRect() : null;
        return {
          visible: r !== null && r.height > 0,
          height: r ? Math.round(r.height) : 0,
          dismissed: nudge?.getAttribute('data-dismissed') ?? '',
        };
      })()`,
    );
    check(
      portraitCheck.visible && portraitCheck.dismissed === 'false',
      `Expected portrait-orientation nudge visible at 390x844, got ${JSON.stringify(portraitCheck)}`,
    );

    await clickButtonByPrefix(cdp, 'Dismiss', '.pf-portrait-nudge');
    await waitFrames(cdp, 3);
    const portraitDismissed = await evalJs(
      cdp,
      `(() => {
        const nudge = document.querySelector('.pf-portrait-nudge');
        const r = nudge ? nudge.getBoundingClientRect() : null;
        return {
          height: r ? Math.round(r.height) : 0,
          dismissed: nudge?.getAttribute('data-dismissed') ?? '',
        };
      })()`,
    );
    check(
      portraitDismissed.height === 0 && portraitDismissed.dismissed === 'true',
      `Expected portrait nudge to stay dismissed after clicking Dismiss, got ${JSON.stringify(portraitDismissed)}`,
    );

    // Rotate back to 844x390 landscape and confirm refit
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('orientationchange'));`);
    await waitFrames(cdp, 8);

    // Start match and capture baseline Core pixels
    await clickButtonByPrefix(cdp, 'Start Wave Timer', '.pf-ready-card');
    await waitForSimReady(cdp, 1);
    await ensurePaused(cdp);
    await waitFrames(cdp, 4);

    const postRotateFrame = await readHudSafeFrame(cdp, width, height, 80);
    const prePinchPng = await capturePng(cdp);
    const prePinchCore = countPixelsNearCss(
      prePinchPng,
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      14,
      isCoreCyan,
    );
    corePx = prePinchCore.matches;
    check(
      prePinchCore.matches >= 12,
      `Expected Core cyan pixels visible after landscape rotation refit at (${postRotateFrame.coreX}, ${postRotateFrame.coreY}), matched ${prePinchCore.matches}`,
    );

    // 3. Touch build deck selection -> compact touch spec cue active (and no sticky desktop hover card)
    const pulseBtnBox = await evalJs(
      cdp,
      `(() => {
        const btn = document.querySelector('.pf-hotbar-toolbar button[data-building-id="5"]');
        if (!btn) return null;
        btn.scrollIntoView({ inline: 'center', block: 'nearest' });
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
      })()`,
    );
    check(pulseBtnBox !== null, 'Expected Pulse turret hotbar button on mobile build deck');
    if (pulseBtnBox !== null) {
      await dispatchTouch(cdp, 'touchStart', [{ id: 1, x: pulseBtnBox.x, y: pulseBtnBox.y }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      await waitFrames(cdp, 4);
      const afterTouchSelect = await evalJs(
        cdp,
        `(() => ({
          specName: document.querySelector('.pf-blueprint-name')?.textContent?.trim() ?? '',
          specRole: document.querySelector('.pf-blueprint-role')?.textContent?.trim() ?? '',
          touchCue: document.querySelector('.pf-blueprint-strip')?.getAttribute('data-touch-cue') ?? '',
          hoverCardVisible: document.querySelector('.pf-hotbar-card')?.getAttribute('data-visible') ?? '',
        }))()`,
      );
      check(
        afterTouchSelect.specName.includes('Pulse') &&
          afterTouchSelect.specRole.length > 0 &&
          afterTouchSelect.touchCue === 'true' &&
          afterTouchSelect.hoverCardVisible === 'false',
        `Expected touch-selected build spec cue without sticky hover card, got ${JSON.stringify(afterTouchSelect)}`,
      );
    }

    // Re-select 1: Wall for pinch & tap tests
    await clickButtonByPrefix(cdp, '1: Wall');
    await waitFrames(cdp, 3);

    // 4. 2-finger pinch-zoom in 'place' mode -> 0 accidental placements (even when finger-1 lands first!)
    const passiveIncomeBetween = (beforeHud, afterHud) =>
      (Math.floor(afterHud.tick / 20) - Math.floor(beforeHud.tick / 20)) * 6;
    const beforePinchHud = await readHud(cdp);
    const f1StartX = postRotateFrame.coreX - 42;
    const f2StartX = postRotateFrame.coreX + 42;
    const pinchY = postRotateFrame.coreY;

    // Finger 1 lands first on an open tile near Core
    await dispatchTouch(cdp, 'touchStart', [{ id: 1, x: f1StartX, y: pinchY }]);
    await sleep(30);
    // Finger 2 lands for pinch
    await dispatchTouch(cdp, 'touchStart', [
      { id: 1, x: f1StartX, y: pinchY },
      { id: 2, x: f2StartX, y: pinchY },
    ]);
    // Spread fingers outward to zoom in ~2x
    for (let step = 1; step <= 4; step++) {
      const spread = step * 18;
      await dispatchTouch(cdp, 'touchMove', [
        { id: 1, x: f1StartX - spread, y: pinchY },
        { id: 2, x: f2StartX + spread, y: pinchY },
      ]);
      await waitFrames(cdp, 2);
    }
    // Lift finger 2, wait briefly, then lift finger 1 (staggered lift must still emit 0 builds)
    await dispatchTouch(cdp, 'touchEnd', [{ id: 1, x: f1StartX - 72, y: pinchY }]);
    await sleep(25);
    await dispatchTouch(cdp, 'touchEnd', []);
    await waitFrames(cdp, 4);

    await stepTicks(cdp, 2);
    const afterPinchHud = await readHud(cdp);
    const postPinchPng = await capturePng(cdp);
    const postPinchCore = countPixelsNearCss(
      postPinchPng,
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      36,
      isCoreCyan,
    );
    const expectedPinchCredits =
      beforePinchHud.credits + passiveIncomeBetween(beforePinchHud, afterPinchHud);
    check(
      afterPinchHud.walls === beforePinchHud.walls &&
        afterPinchHud.credits === expectedPinchCredits &&
        !afterPinchHud.creditsFull.includes('plan'),
      `Expected 2-finger pinch in place mode to commit 0 accidental builds (expected credits=${expectedPinchCredits} across ticks ${beforePinchHud.tick}->${afterPinchHud.tick}), got walls ${beforePinchHud.walls}->${afterPinchHud.walls}, credits ${beforePinchHud.credits}->${afterPinchHud.credits} ("${afterPinchHud.creditsFull}")`,
    );
    check(
      postPinchCore.matches > prePinchCore.matches * 1.35,
      `Expected 2-finger spread pinch to zoom in on Core (prePinchPx=${prePinchCore.matches}, postPinchPx=${postPinchCore.matches})`,
    );

    // 5. Tap-slop test: >10px swipe in place mode commits 0 builds; <10px tap commits 1 Wall
    const wallCandidates = [
      { x: postRotateFrame.coreX + 44, y: postRotateFrame.coreY },
      { x: postRotateFrame.coreX - 44, y: postRotateFrame.coreY },
      { x: postRotateFrame.coreX, y: postRotateFrame.coreY + 38 },
      { x: postRotateFrame.coreX + 44, y: postRotateFrame.coreY + 32 },
    ];
    const openPt = findOpenTerrainPoint(postPinchPng, width, height, wallCandidates, isBuildableFloor);
    check(openPt !== null, 'Expected open buildable terrain tile near zoomed Core on mobile');
    if (openPt !== null) {
      // Swipe 24px (>= 10px slop) -> 0 builds
      await dispatchTouch(cdp, 'touchStart', [{ id: 3, x: openPt.x, y: openPt.y }]);
      await dispatchTouch(cdp, 'touchMove', [{ id: 3, x: openPt.x + 24, y: openPt.y }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      await waitFrames(cdp, 3);
      await stepTicks(cdp, 2);
      const afterSwipeHud = await readHud(cdp);
      check(
        afterSwipeHud.walls === afterPinchHud.walls &&
          !afterSwipeHud.creditsFull.includes('plan'),
        `Expected >=10px touch swipe in place mode to cancel build, got walls=${afterSwipeHud.walls} credits="${afterSwipeHud.creditsFull}"`,
      );

      // Single-finger tap with 3px jitter (< 10px slop) -> commits 1 Wall
      await dispatchTouch(cdp, 'touchStart', [{ id: 4, x: openPt.x, y: openPt.y }]);
      await dispatchTouch(cdp, 'touchMove', [{ id: 4, x: openPt.x + 3, y: openPt.y + 1 }]);
      await dispatchTouch(cdp, 'touchEnd', []);
      await waitFrames(cdp, 3);
      await stepTicks(cdp, 2);
      const afterTapHud = await readHud(cdp);
      const expectedTapCredits =
        afterPinchHud.credits - 8 + passiveIncomeBetween(afterPinchHud, afterTapHud);
      check(
        afterTapHud.walls === afterPinchHud.walls + 1 &&
          afterTapHud.credits === expectedTapCredits,
        `Expected <10px touch tap in place mode to place 1 Wall (-8 cr, expected credits=${expectedTapCredits} across ticks ${afterPinchHud.tick}->${afterTapHud.tick}), got walls ${afterPinchHud.walls}->${afterTapHud.walls}, credits ${afterPinchHud.credits}->${afterTapHud.credits}`,
      );

      // 5b. pointercancel / lostpointercapture tap-recovery check:
      // Interrupting a touch with lostpointercapture + pointercancel must never strand zombie touch IDs.
      const recoveryCandidates = [
        { x: postRotateFrame.coreX - 44, y: postRotateFrame.coreY },
        { x: postRotateFrame.coreX, y: postRotateFrame.coreY - 38 },
        { x: postRotateFrame.coreX + 44, y: postRotateFrame.coreY - 32 },
        { x: postRotateFrame.coreX - 44, y: postRotateFrame.coreY + 32 },
      ].filter((pt) => Math.hypot(pt.x - openPt.x, pt.y - openPt.y) >= 24);
      const recoveryPt = findOpenTerrainPoint(
        await capturePng(cdp),
        width,
        height,
        recoveryCandidates,
        isBuildableFloor,
      );
      check(recoveryPt !== null, 'Expected second open terrain tile for lostpointercapture recovery check');
      if (recoveryPt !== null) {
        // Touch-down, then simulate browser/OS capture eviction via lostpointercapture + pointercancel
        await evalJs(
          cdp,
          `(() => {
            const canvas = document.querySelector('.pf-stage canvas');
            if (!canvas) return;
            canvas.dispatchEvent(new PointerEvent('pointerdown', {
              bubbles: true,
              pointerId: 77,
              pointerType: 'touch',
              button: 0,
              clientX: ${recoveryPt.x},
              clientY: ${recoveryPt.y},
            }));
            canvas.dispatchEvent(new PointerEvent('lostpointercapture', {
              bubbles: true,
              pointerId: 77,
              pointerType: 'touch',
              button: 0,
              clientX: ${recoveryPt.x},
              clientY: ${recoveryPt.y},
            }));
            canvas.dispatchEvent(new PointerEvent('pointerdown', {
              bubbles: true,
              pointerId: 78,
              pointerType: 'touch',
              button: 0,
              clientX: ${recoveryPt.x},
              clientY: ${recoveryPt.y},
            }));
            canvas.dispatchEvent(new PointerEvent('pointercancel', {
              bubbles: true,
              pointerId: 78,
              pointerType: 'touch',
              button: 0,
              clientX: ${recoveryPt.x},
              clientY: ${recoveryPt.y},
            }));
          })()`,
        );
        await waitFrames(cdp, 2);
        await stepTicks(cdp, 1);
        const afterInterruptHud = await readHud(cdp);
        check(
          afterInterruptHud.walls === afterTapHud.walls,
          `Expected lostpointercapture/pointercancel to commit 0 builds, got walls ${afterTapHud.walls}->${afterInterruptHud.walls}`,
        );

        // Fresh single-finger tap must immediately place 1 Wall cleanly (zero zombie lockup)
        await dispatchTouch(cdp, 'touchStart', [{ id: 8, x: recoveryPt.x, y: recoveryPt.y }]);
        await dispatchTouch(cdp, 'touchEnd', []);
        await waitFrames(cdp, 3);
        await stepTicks(cdp, 2);
        const afterRecoveryHud = await readHud(cdp);
        check(
          afterRecoveryHud.walls === afterInterruptHud.walls + 1,
          `Expected tap after lostpointercapture/pointercancel to recover and place 1 Wall, got walls ${afterInterruptHud.walls}->${afterRecoveryHud.walls}`,
        );
      }
    }

    // 6. 1-finger Inspect mode: tap Core to inspect, drag >=10px to pan camera
    await clickButtonByPrefix(cdp, 'Pan / Inspect', '.pf-blueprint-strip');
    await waitFrames(cdp, 3);
    const inspectModeHud = await readHud(cdp);
    check(
      inspectModeHud.blueprintSpecName === 'Inspect Mode',
      `Expected Pan / Inspect button to enter Inspect Mode, got "${inspectModeHud.blueprintSpecName}"`,
    );

    // Tap Core (<10px) -> opens Hover Inspector for Core HQ
    await dispatchTouch(cdp, 'touchStart', [
      { id: 5, x: postRotateFrame.coreX, y: postRotateFrame.coreY },
    ]);
    await dispatchTouch(cdp, 'touchEnd', []);
    await waitFrames(cdp, 4);
    const tappedInspectHud = await readHud(cdp);
    check(
      tappedInspectHud.inspectorVisible && tappedInspectHud.inspectorTitleText === 'Core HQ',
      `Expected 1-finger tap on Core in Inspect Mode to show Core HQ inspector, got vis=${tappedInspectHud.inspectorVisible} title="${tappedInspectHud.inspectorTitleText}"`,
    );

    // 1-finger drag +95px right -> pans Core right out of original center
    const coreBeforePan = countPixelsNearCss(
      await capturePng(cdp),
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      14,
      isCoreCyan,
    );
    await dispatchTouch(cdp, 'touchStart', [
      { id: 6, x: postRotateFrame.coreX, y: postRotateFrame.coreY },
    ]);
    for (let step = 1; step <= 4; step++) {
      await dispatchTouch(cdp, 'touchMove', [
        { id: 6, x: postRotateFrame.coreX + step * 24, y: postRotateFrame.coreY },
      ]);
      await waitFrames(cdp, 2);
    }
    await dispatchTouch(cdp, 'touchEnd', []);
    await waitFrames(cdp, 4);

    const postPanPng = await capturePng(cdp);
    const coreAtOldCenter = countPixelsNearCss(
      postPanPng,
      postRotateFrame.coreX,
      postRotateFrame.coreY,
      width,
      height,
      14,
      isCoreCyan,
    );
    const coreAtShiftedCenter = countPixelsNearCss(
      postPanPng,
      postRotateFrame.coreX + 96,
      postRotateFrame.coreY,
      width,
      height,
      20,
      isCoreCyan,
    );
    check(
      coreBeforePan.matches >= 12 &&
        coreAtOldCenter.matches < coreBeforePan.matches * 0.5 &&
        coreAtShiftedCenter.matches >= 12,
      `Expected 1-finger Inspect drag (+96px) to pan Core cleanly (before=${coreBeforePan.matches}, oldCenter=${coreAtOldCenter.matches}, shifted=${coreAtShiftedCenter.matches})`,
    );

    // 7. Solo visibilitychange auto-pause (hidden -> pauses live solo match cleanly)
    await clickButtonByPrefix(cdp, 'Play');
    await waitFrames(cdp, 6);
    const liveBeforeHide = await readHud(cdp);
    check(
      liveBeforeHide.matchState === 'live' || liveBeforeHide.matchState === 'combat',
      `Expected solo match live before visibilitychange test, got matchState="${liveBeforeHide.matchState}"`,
    );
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
    const pausedAfterHide = await readHud(cdp);
    check(
      pausedAfterHide.matchState === 'paused',
      `Expected solo match to auto-pause on document visibilityState=hidden, got matchState="${pausedAfterHide.matchState}"`,
    );

    // 8. Verify Match Dialog fits unclipped in 844x390 AND genuinely scrolls when 100dvh shrinks below its height
    //    Measure synchronously via showModal() before rAF MatchOverlayDialog.sync(ACTIVE) auto-closes it.
    const measureMatchDialog = async (requireOverflowScroll) =>
      await evalJs(
        cdp,
        `(() => {
          const d = document.querySelector('dialog.pf-match-dialog');
          if (!(d instanceof HTMLDialogElement)) return null;
          const prevTransition = d.style.transition;
          d.style.transition = 'none';
          d.dataset.outcome = 'defeat';
          const title = document.getElementById('pf-match-title');
          if (title) title.textContent = 'DEFEAT';
          const subtitle = d.querySelector('.pf-match-subtitle');
          if (subtitle) {
            subtitle.textContent =
              'Core breached during Wave 1 (Calm). Retry this canyon seed or rewind 20s to fortify the choke.';
          }
          const sampleStats = [
            '01:23 / 05:00',
            '1 / 5 (Calm)',
            '0/100 (-100 dmg)',
            '412',
            '+140/s',
            '9 / 2',
            '1337',
          ];
          const statValues = Array.from(d.querySelectorAll('.pf-match-stat dd'));
          statValues.forEach((dd, idx) => {
            dd.textContent = sampleStats[idx] ?? '1,337';
          });
          try {
            d.returnValue = '';
            if (!d.open) d.showModal();
            const r = d.getBoundingClientRect();
            const s = getComputedStyle(d);
            const overflowsY = d.scrollHeight > d.clientHeight;
            d.scrollTop = 16;
            const scrolledOk = ${requireOverflowScroll ? 'overflowsY && d.scrollTop > 0' : '!overflowsY || d.scrollTop > 0'};
            const scrollHeight = d.scrollHeight;
            const clientHeight = d.clientHeight;
            const scrollTop = d.scrollTop;
            d.scrollTop = 0;
            return {
              open: d.open,
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
              height: r.height,
              overflowY: s.overflowY,
              scrollHeight,
              clientHeight,
              scrollTop,
              scrolledOk,
            };
          } finally {
            if (d.open) {
              d.returnValue = '';
              d.close();
            }
            d.style.transition = prevTransition;
          }
        })()`,
      );

    const dialogBox = await measureMatchDialog(false);
    check(
      dialogBox !== null &&
        dialogBox.open &&
        dialogBox.top >= 0 &&
        dialogBox.bottom <= height + 1 &&
        dialogBox.left >= 0 &&
        dialogBox.right <= width + 1 &&
        dialogBox.overflowY === 'auto' &&
        dialogBox.scrolledOk,
      `Expected Defeat modal dialog unclipped inside 844x390 (100dvh), got box=${JSON.stringify(dialogBox)}`,
    );

    const tightHeight = 240;
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: tightHeight,
      deviceScaleFactor: dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });
    await waitFrames(cdp, 2);
    const tightDialogBox = await measureMatchDialog(true);
    check(
      tightDialogBox !== null &&
        tightDialogBox.open &&
        tightDialogBox.top >= 0 &&
        tightDialogBox.bottom <= tightHeight + 1 &&
        tightDialogBox.overflowY === 'auto' &&
        tightDialogBox.scrolledOk,
      `Expected Defeat modal dialog to clamp and genuinely scroll inside tight 844x${tightHeight} (100dvh), got box=${JSON.stringify(tightDialogBox)}`,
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
    name: 'Landscape Mobile (844x390 @3x DPR-2 clamp, compact HUD, portrait nudge, 0-build pinch, 1-finger pan & 100dvh dialog)',
    backend,
    corePx,
    failures,
  };
}
