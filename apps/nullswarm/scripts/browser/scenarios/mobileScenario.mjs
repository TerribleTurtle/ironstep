import { pollUntil, sleep } from '../cdpHarness.mjs';
import {
  clickButtonByPrefix,
  clickSelectorTrusted,
  deployFromStagePicker,
  dispatchTouch,
  dispatchVisibilityHidden,
  evalJs,
  readHud,
  setViewport,
  waitForOverlaySettled,
  waitForReady,
  waitFrames,
} from '../pageHelpers.mjs';

export async function runMobileScenario(cdp, url) {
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
    await setViewport(cdp, {
      width,
      height,
      dpr,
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
    await setViewport(cdp, {
      width: height,
      height: width,
      dpr,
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
    await setViewport(cdp, {
      width,
      height,
      dpr,
      mobile: true,
      screenOrientation: { type: 'landscapePrimary', angle: 90 },
    });
    await evalJs(cdp, `window.dispatchEvent(new Event('orientationchange'));`);
    await waitFrames(cdp, 8);

    // Verify solo visibilitychange auto-pause opens Pause Menu & Resume unpauses cleanly
    await dispatchVisibilityHidden(cdp);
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
