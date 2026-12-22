import { pollUntil } from './cdpHarness.mjs';
import { decodePng } from './pixels.mjs';

export function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

export function parseFormattedInt(raw) {
  const cleaned = String(raw ?? '0').replace(/[^0-9-]/g, '');
  return Number.parseInt(cleaned, 10) || 0;
}

export function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
}

export async function evalJs(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Eval error';
    throw new Error(desc);
  }
  return res.result?.value;
}

export async function waitFrames(cdp, count = 4) {
  await evalJs(
    cdp,
    `(async () => { for (let i = 0; i < ${count}; i++) await new Promise(r => requestAnimationFrame(r)); })()`,
  );
}

export async function waitForOverlaySettled(cdp, selector, wantOpen, timeoutMs = 4000) {
  await pollUntil(
    async () =>
      await evalJs(
        cdp,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!(el instanceof HTMLElement)) return ${!wantOpen};
          const isTopLayer = el instanceof HTMLDialogElement || el.hasAttribute('popover');
          let isOpen = false;
          if (el instanceof HTMLDialogElement) {
            isOpen = el.open;
          } else if (el.hasAttribute('popover')) {
            try {
              isOpen = el.matches(':popover-open');
            } catch {
              isOpen = el.classList.contains(':popover-open');
            }
          } else if (el.hasAttribute('data-open')) {
            isOpen = el.getAttribute('data-open') === 'true';
          } else {
            isOpen = !el.hidden && getComputedStyle(el).display !== 'none';
          }
          if (isOpen !== ${Boolean(wantOpen)}) return false;
          const anims = typeof el.getAnimations === 'function'
            ? el.getAnimations({ subtree: true })
            : [];
          if (anims.some((a) => a.playState === 'running')) return false;
          const style = getComputedStyle(el);
          if (${Boolean(wantOpen)}) {
            return (
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              Number.parseFloat(style.opacity || '1') >= 0.98
            );
          }
          if (isTopLayer) {
            return style.display === 'none';
          }
          return (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            Number.parseFloat(style.opacity || '0') <= 0.02
          );
        })()`,
      ),
    {
      timeoutMs,
      intervalMs: 25,
      description: `overlay ${selector} wantOpen=${wantOpen}`,
    },
  );
  await waitFrames(cdp, 2);
}

export async function readHudSafeFrame(cdp, width, height, mapTiles = 80) {
  return await evalJs(
    cdp,
    `(() => {
      const worldPx = ${mapTiles} * 16;
      const topBar = document.querySelector('.pf-top-bar');
      const hotbarDock = document.querySelector('.pf-hotbar-dock');
      const topInset = topBar ? Math.max(0, Math.ceil(topBar.getBoundingClientRect().bottom) + 4) : 0;
      const bottomInset = hotbarDock ? Math.max(0, Math.ceil(${height} - hotbarDock.getBoundingClientRect().top) + 4) : 0;
      const safeH = Math.max(1, ${height} - topInset - bottomInset);
      const fitZoom = Math.max(0.16, Math.min(2.2, Math.min(${width} / worldPx, safeH / worldPx) * 0.96));
      const tileCssPx = 16 * fitZoom;
      const mapHalfPx = (worldPx * 0.5) * fitZoom;
      const coreX = Math.round(${width} * 0.5);
      const coreY = Math.round(topInset + safeH * 0.5);
      const hasCorePlateDom = document.querySelector('.pf-core-plate') !== null;
      return { topInset, bottomInset, safeH, fitZoom, tileCssPx, mapHalfPx, coreX, coreY, hasCorePlateDom };
    })()`,
  );
}

const SHARED_HUD_COMMON_JS = `
  const parseFmtInt = (raw) => Number.parseInt(String(raw ?? '0').replace(/[^0-9-]/g, ''), 10) || 0;
  const metrics = {};
  for (const m of document.querySelectorAll('.pf-metric')) {
    const label = m.querySelector('.pf-metric-label')?.textContent?.trim() ?? '';
    const val = m.querySelector('.pf-metric-value')?.textContent?.trim() ?? '';
    metrics[label] = val;
  }
  const statePill = document.querySelector('.pf-state-pill');
  const stateText = statePill?.textContent?.trim() ?? '';
  const stateVisible = statePill instanceof HTMLElement ? !statePill.hidden : false;
  const topBar = document.querySelector('.pf-top-bar');
  const matchState = topBar?.getAttribute('data-match-state') ?? '';
  const creditsFull = metrics['CREDITS'] ?? '';
  const credits = parseFmtInt(creditsFull.split(' ')[0]);
  const menuPopover = document.getElementById('pf-player-menu');
  const buildBtns = Array.from(
    document.querySelectorAll('.pf-hotbar-toolbar button[data-building-id]'),
  );
  const inspectorEl = document.querySelector('.pf-inspector');
  const inspectorVisible = inspectorEl?.getAttribute('data-visible') === 'true';
  const inspectorTitleText =
    document.querySelector('.pf-inspector-title')?.textContent?.trim() ?? '';
  const timelinePillText =
    document.querySelector('button.pf-timeline-pill')?.textContent?.trim() ?? '';
  const errEl = document.querySelector('.pf-error-banner');
  const errorBanner =
    errEl?.getAttribute('data-visible') === 'true' ? (errEl?.textContent?.trim() ?? '') : '';
`;

export async function readHud(cdp) {
  return await evalJs(
    cdp,
    `(() => {
      ${SHARED_HUD_COMMON_JS}
      const backend = document.querySelector('.pf-backend-pill')?.textContent?.trim() ?? '';
      const matchRow = document.querySelector('.pf-match-row');
      const primaryRailVisibleTexts = matchRow
        ? Array.from(matchRow.querySelectorAll('span, button'))
            .filter((el) => {
              if (el.closest('#pf-player-menu')) return false;
              if (el instanceof HTMLElement && el.hidden) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            .map((el) => (el.textContent ?? '').trim())
        : [];
      let menuOpen = false;
      if (menuPopover) {
        try {
          menuOpen = menuPopover.matches(':popover-open');
        } catch {
          menuOpen = menuPopover.classList.contains(':popover-open');
        }
      }
      const menuSeed = document.querySelector('.pf-menu-seed')?.textContent?.trim() ?? '';
      const menuButtons = menuPopover
        ? Array.from(menuPopover.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim())
        : [];
      const deckGroups = Array.from(document.querySelectorAll('.pf-hotbar-group-label')).map(
        (el) => (el.textContent ?? '').trim(),
      );
      const blueprintSpecName =
        document.querySelector('.pf-blueprint-name')?.textContent?.trim() ?? '';
      const blueprintSpecText =
        document.querySelector('.pf-blueprint-specs')?.textContent?.trim() ?? '';
      const h1Count = document.querySelectorAll('h1').length;
      const waveBadge = document.querySelector('.pf-wave-badge')?.textContent?.trim() ?? '';
      const waveTimer = document.querySelector('.pf-wave-timer')?.textContent?.trim() ?? '';
      const waveForecast = document.querySelector('.pf-wave-countdown')?.textContent?.trim() ?? '';
      const readyCardEl = document.querySelector('.pf-ready-card');
      const readyCardVisible = readyCardEl?.getAttribute('data-visible') === 'true';
      const readySeedVal = document.getElementById('pf-ready-seed-input')?.value ?? '';
      const timelinePanelEl = document.getElementById('pf-timeline-panel');
      const timelineOpen = timelinePanelEl?.getAttribute('data-open') === 'true';
      const timelineBookmarkCount = document.querySelectorAll('.pf-timeline-pin-chip[data-kind="bookmark"]').length;
      const hotbarCardEl = document.querySelector('.pf-hotbar-card');
      const hotbarCardVisible = hotbarCardEl?.getAttribute('data-visible') === 'true';
      const hotbarCardTitle = document.querySelector('.pf-hotbar-card-title')?.textContent?.trim() ?? '';
      const hotbarCardCategory = hotbarCardEl?.getAttribute('data-category') ?? '';
      const controlsTrigger = document.querySelector('button.pf-controls-trigger');
      const controlsAriaControls = controlsTrigger?.getAttribute('aria-controls') ?? '';
      const controlsAriaExpanded = controlsTrigger?.getAttribute('aria-expanded') ?? '';
      const legendEl = document.getElementById('pf-legend-drawer');
      const legendOpen = legendEl?.getAttribute('data-open') === 'true';
      const legendPausePill = document.querySelector('.pf-legend-pause-pill');
      const legendPausePillVisible =
        legendPausePill instanceof HTMLElement ? !legendPausePill.hidden : false;
      const toBox = (el) => {
        if (!(el instanceof HTMLElement)) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const topBarRect = toBox(topBar);
      const readyCardRect = readyCardVisible ? toBox(readyCardEl) : null;
      const legendRect = legendOpen ? toBox(legendEl) : null;
      const inspectorRect = inspectorVisible ? toBox(inspectorEl) : null;
      const pressedHotbarBtns = Array.from(
        document.querySelectorAll('.pf-hotbar-toolbar button[aria-pressed="true"]'),
      );
      const pressedHotbarCount = pressedHotbarBtns.length;
      const pressedHotbarLabel =
        pressedHotbarBtns[0]?.textContent?.trim() ?? '';
      const placementBadgeEl = document.querySelector('.pf-placement-badge');
      const placementBadgeVisible = placementBadgeEl?.getAttribute('data-visible') === 'true';
      const placementBadgeTone = placementBadgeEl?.getAttribute('data-tone') ?? '';
      const placementBadgeText = placementBadgeEl?.textContent?.trim() ?? '';
      const devDrawer = document.getElementById('pf-dev-drawer');
      const devDrawerOpen = devDrawer?.getAttribute('data-open') === 'true';
      const devDrawerHeight = devDrawer ? Math.round(devDrawer.getBoundingClientRect().height) : 0;
      const hotbarCount = buildBtns.length;
      const dialog = document.querySelector('dialog.pf-match-dialog');
      const dialogOpen = dialog instanceof HTMLDialogElement ? dialog.open : false;
      const dialogOutcome = dialog?.getAttribute('data-outcome') ?? '';
      const dialogTitle = document.getElementById('pf-match-title')?.textContent?.trim() ?? '';
      const dialogStats = {};
      if (dialog) {
        for (const stat of dialog.querySelectorAll('.pf-match-stat')) {
          const dt = stat.querySelector('dt')?.textContent?.trim() ?? '';
          const dd = stat.querySelector('dd')?.textContent?.trim() ?? '';
          if (dt) dialogStats[dt] = dd;
        }
      }
      const dialogButtons = dialog
        ? Array.from(dialog.querySelectorAll('.pf-match-actions button')).map(
            (b) => (b.textContent ?? '').trim(),
          )
        : [];
      const dialogCopyBtn = dialog?.querySelector('.pf-match-copy-btn');
      const dialogCopyStatus = dialog?.querySelector('.pf-match-copy-status');
      const dialogCopyFallback = dialog?.querySelector('.pf-match-copy-fallback');
      const dialogCopyStatusVisible =
        dialogCopyStatus?.getAttribute('data-visible') === 'true';
      const dialogCopyStatusRole = dialogCopyStatus?.getAttribute('role') ?? '';
      const dialogCopyStatusText = (dialogCopyStatus?.textContent ?? '').trim();
      const dialogLastCopiedSummary =
        dialogCopyBtn?.getAttribute('data-last-copied-summary') ?? '';
      const dialogCopyFallbackVisible =
        dialogCopyFallback instanceof HTMLTextAreaElement ? !dialogCopyFallback.hidden : false;
      const dialogCopyFallbackValue =
        dialogCopyFallback instanceof HTMLTextAreaElement ? dialogCopyFallback.value : '';
      const activeEl = document.activeElement;
      const activeInDialog =
        dialog instanceof HTMLDialogElement && activeEl !== null ? dialog.contains(activeEl) : false;
      const activeEscapedToPage =
        activeEl !== null &&
        activeEl !== document.body &&
        activeEl !== document.documentElement &&
        !activeInDialog;
      const activeText = activeEl instanceof HTMLElement ? (activeEl.textContent ?? '').trim() : '';
      const activeIsLegendToggle =
        activeEl instanceof HTMLElement && activeEl.classList.contains('pf-legend-toggle');
      const muteBtn = document.querySelector('button.pf-btn-mute');
      const shakeBtn = document.querySelector('button.pf-btn-shake');
      const mutePressed = muteBtn?.getAttribute('aria-pressed') === 'true';
      const shakePressed = shakeBtn?.getAttribute('aria-pressed') === 'true';
      const timelineText = document.querySelector('.pf-timeline-title .pf-metric-value')?.textContent ?? '';
      const seedMatch = /Seed\\s+(\\d+)/.exec(timelineText);
      const devSeed = seedMatch ? seedMatch[1] : '';
      const hasMainLandmark = document.querySelectorAll('main').length === 1;
      const pauseBtn = Array.from(document.querySelectorAll('button')).find(b => {
        const txt = (b.textContent ?? '').trim();
        return txt.startsWith('Pause') || txt.startsWith('Play (') || txt.startsWith('Start (');
      });
      const pauseHasAriaPressed = pauseBtn ? pauseBtn.hasAttribute('aria-pressed') : false;
      const themeColor =
        document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? '';
      const brandTranslate =
        document.querySelector('h1.pf-brand')?.getAttribute('translate') ?? '';
      const stageCanvas = document.querySelector('.pf-stage canvas');
      const canvasTabIndex = stageCanvas instanceof HTMLCanvasElement ? stageCanvas.tabIndex : -1;
      const canvasRole = stageCanvas?.getAttribute('role') ?? '';
      const tileLiveEl = document.getElementById('pf-tile-live');
      const tileLiveText = tileLiveEl?.textContent?.trim() ?? '';
      const tileLiveAttr = tileLiveEl?.getAttribute('aria-live') ?? '';
      const unaffordableHintExists = document.getElementById('pf-unaffordable-hint') !== null;
      let buildButtonAriaOk = buildBtns.length > 0;
      let unaffordableButtonCount = 0;
      for (const b of buildBtns) {
        const aff = b.getAttribute('data-affordable');
        const desc = b.getAttribute('aria-describedby') ?? '';
        if (aff === 'false') {
          unaffordableButtonCount++;
          if (desc !== 'pf-unaffordable-hint') {
            buildButtonAriaOk = false;
          }
        } else if (desc === 'pf-unaffordable-hint') {
          buildButtonAriaOk = false;
        }
      }
      return {
        backend,
        state: stateText,
        statePillVisible: stateVisible,
        matchState,
        primaryRailVisibleTexts,
        menuOpen,
        menuSeed,
        menuButtons,
        deckGroups,
        blueprintSpecName,
        blueprintSpecText,
        h1Count,
        tick: parseFmtInt(metrics['TICK']),
        branch: metrics['BRANCH'] ?? '',
        units: metrics['UNITS'] ?? '',
        coreText: metrics['CORE'] ?? '',
        creditsFull,
        credits,
        grid: metrics['GRID'] ?? '',
        walls: parseFmtInt((metrics['WALLS'] ?? '0').split(' ')[0]),
        kills: parseFmtInt((metrics['KILLS'] ?? '0').split(' ')[0]),
        errorBanner,
        waveBadge,
        waveTimer,
        waveForecast,
        readyCardVisible,
        readyCardRect,
        readySeedVal,
        topBarRect,
        timelinePillText,
        timelineOpen,
        timelineBookmarkCount,
        hotbarCardVisible,
        hotbarCardTitle,
        hotbarCardCategory,
        controlsAriaControls,
        controlsAriaExpanded,
        legendOpen,
        legendPausePillVisible,
        legendRect,
        inspectorVisible,
        inspectorRect,
        inspectorTitleText,
        pressedHotbarCount,
        pressedHotbarLabel,
        placementBadgeVisible,
        placementBadgeTone,
        placementBadgeText,
        devDrawerOpen,
        devDrawerHeight,
        hotbarCount,
        dialogOpen,
        dialogOutcome,
        dialogTitle,
        dialogStats,
        dialogButtons,
        dialogCopyStatusVisible,
        dialogCopyStatusRole,
        dialogCopyStatusText,
        dialogLastCopiedSummary,
        dialogCopyFallbackVisible,
        dialogCopyFallbackValue,
        activeInDialog,
        activeEscapedToPage,
        activeText,
        activeIsLegendToggle,
        mutePressed,
        shakePressed,
        devSeed,
        hasMainLandmark,
        pauseHasAriaPressed,
        themeColor,
        brandTranslate,
        canvasTabIndex,
        canvasRole,
        tileLiveText,
        tileLiveAttr,
        unaffordableHintExists,
        buildButtonAriaOk,
        unaffordableButtonCount,
      };
    })()`,
  );
}

export async function readCoopHud(cdp) {
  return await evalJs(
    cdp,
    `(() => {
      ${SHARED_HUD_COMMON_JS}
      const pauseBtn = Array.from(document.querySelectorAll('.pf-top-actions button')).find((b) => {
        const txt = (b.textContent ?? '').trim();
        return (
          txt === 'Spectating' ||
          txt === 'Lobby' ||
          txt.startsWith('Pause') ||
          txt.startsWith('Play (') ||
          txt.startsWith('Start (')
        );
      });
      const eraseBtn = Array.from(document.querySelectorAll('.pf-hotbar-toolbar button')).find((b) =>
        (b.textContent ?? '').includes('Erase'),
      );
      const allBuildDisabled =
        buildBtns.length > 0 &&
        buildBtns.every((b) => b.disabled) &&
        (eraseBtn ? eraseBtn.disabled : true);

      const rosterEl = document.querySelector('.pf-coop-roster');
      const rosterVisible = rosterEl instanceof HTMLElement ? !rosterEl.hidden : false;
      const rosterText = rosterVisible ? (rosterEl?.textContent?.trim() ?? '') : '';
      const rosterChips = rosterVisible
        ? Array.from(rosterEl.querySelectorAll('.pf-roster-player-chip')).map((chip) => ({
            slot: chip.getAttribute('data-slot') ?? '',
            connected: chip.getAttribute('data-connected') ?? '',
            color: chip instanceof HTMLElement ? chip.style.getPropertyValue('--slot-color').trim() : '',
            text: (chip.textContent ?? '').trim(),
          }))
        : [];

      const rewindBar = document.querySelector('.pf-coop-rewind-bar');
      const rewindVisible = rewindBar instanceof HTMLElement ? !rewindBar.hidden : false;
      const rewindText = rewindVisible
        ? (rewindBar.querySelector('.pf-coop-alert-text')?.textContent?.trim() ?? '')
        : '';
      const rewindButtons = rewindVisible
        ? Array.from(rewindBar.querySelectorAll('button'))
            .filter((b) => !b.hidden)
            .map((b) => ({ text: (b.textContent ?? '').trim(), disabled: b.disabled }))
        : [];

      const alertBar = document.querySelector('.pf-coop-alert-bar');
      const alertVisible = alertBar instanceof HTMLElement ? !alertBar.hidden : false;
      const alertTone = alertBar?.getAttribute('data-tone') ?? '';
      const alertText = alertVisible
        ? (alertBar.querySelector('.pf-coop-alert-text')?.textContent?.trim() ?? '')
        : '';
      const alertButtons = alertVisible
        ? Array.from(alertBar.querySelectorAll('button'))
            .filter((b) => !b.hidden)
            .map((b) => (b.textContent ?? '').trim())
        : [];

      const coopStatusText = document.querySelector('.pf-coop-status')?.textContent?.trim() ?? '';
      const copyStatusEl = document.querySelector('.pf-copy-status');
      const copyStatusVisible = copyStatusEl?.getAttribute('data-visible') === 'true';
      const copyStatusText = copyStatusEl?.textContent?.trim() ?? '';
      const copyStatusRole = copyStatusEl?.getAttribute('role') ?? '';
      const lastCopiedUrl =
        document.getElementById('pf-coop-copy-invite-btn')?.getAttribute('data-last-copied-url') ?? '';

      const retryBtn = menuPopover
        ? Array.from(menuPopover.querySelectorAll('button')).find((b) =>
            (b.textContent ?? '').trim().startsWith('Retry Seed'),
          )
        : null;
      const newSeedBtn = menuPopover
        ? Array.from(menuPopover.querySelectorAll('button')).find((b) =>
            (b.textContent ?? '').trim().startsWith('New Seed'),
          )
        : null;
      const menuResetDisabled = Boolean(retryBtn?.disabled && newSeedBtn?.disabled);

      const inspectorBadge =
        document.querySelector('.pf-inspector-status')?.textContent?.trim() ?? '';
      const inspectorText = inspectorVisible ? (inspectorEl?.textContent?.trim() ?? '') : '';

      const readyCardEl = document.querySelector('.pf-ready-card');
      const readyCardVisible = readyCardEl?.getAttribute('data-visible') === 'true';
      const readyCardMode = readyCardEl?.getAttribute('data-mode') ?? '';
      const readyCardTitle =
        readyCardEl?.querySelector('.pf-ready-title')?.textContent?.trim() ?? '';
      const readySquadSizeEl = document.getElementById('pf-ready-squad-size');
      const readySquadSize =
        readySquadSizeEl instanceof HTMLSelectElement ? readySquadSizeEl.value : '';
      const readySquadSizeDisabled =
        readySquadSizeEl instanceof HTMLSelectElement ? readySquadSizeEl.disabled : false;
      const readyCountdownEl = readyCardEl?.querySelector('.pf-ready-countdown');
      const readyCountdownText =
        readyCountdownEl instanceof HTMLElement && !readyCountdownEl.hidden
          ? (readyCountdownEl.textContent ?? '').trim()
          : '';
      const readyCountdownState = readyCountdownEl?.getAttribute('data-state') ?? '';
      const readyRosterEl = readyCardEl?.querySelector('.pf-ready-roster');
      const readyRosterText =
        readyRosterEl instanceof HTMLElement && !readyRosterEl.hidden
          ? (readyRosterEl.textContent ?? '').trim()
          : '';
      const readySeatCount = readyRosterEl
        ? readyRosterEl.querySelectorAll('.pf-ready-seat').length
        : 0;
      const readyToggleBtn = readyCardEl?.querySelector('.pf-ready-toggle-btn');
      const readyToggleVisible =
        readyToggleBtn instanceof HTMLButtonElement ? !readyToggleBtn.hidden : false;
      const readyToggleText = readyToggleVisible
        ? (readyToggleBtn.textContent ?? '').trim()
        : '';
      const readyTogglePressed = readyToggleBtn?.getAttribute('aria-pressed') ?? '';
      const readyLaunchBtn = readyCardEl?.querySelector('.pf-ready-launch-btn');
      const readyLaunchVisible =
        readyLaunchBtn instanceof HTMLButtonElement ? !readyLaunchBtn.hidden : false;
      const readyOpenBtn = readyCardEl?.querySelector('button[data-layout-id="1"]');
      const readyOpenLayoutPressed = readyOpenBtn?.getAttribute('aria-pressed') === 'true';
      const readyLayoutDisabled =
        readyOpenBtn instanceof HTMLButtonElement ? readyOpenBtn.disabled : false;

      return {
        stateText,
        stateVisible,
        matchState,
        creditsFull,
        credits,
        pauseBtnText: pauseBtn ? (pauseBtn.textContent ?? '').trim() : '',
        pauseBtnDisabled: pauseBtn ? pauseBtn.disabled : false,
        allBuildDisabled,
        rosterVisible,
        rosterText,
        rosterChips,
        rewindVisible,
        rewindText,
        rewindButtons,
        alertVisible,
        alertTone,
        alertText,
        alertButtons,
        coopStatusText,
        copyStatusVisible,
        copyStatusText,
        copyStatusRole,
        lastCopiedUrl,
        menuResetDisabled,
        inspectorVisible,
        inspectorTitle: inspectorTitleText,
        inspectorBadge,
        inspectorText,
        timelinePillText,
        errText: errorBanner,
        readyCardVisible,
        readyCardMode,
        readyCardTitle,
        readySquadSize,
        readySquadSizeDisabled,
        readyCountdownText,
        readyCountdownState,
        readyRosterText,
        readySeatCount,
        readyToggleVisible,
        readyToggleText,
        readyTogglePressed,
        readyLaunchVisible,
        readyOpenLayoutPressed,
        readyLayoutDisabled,
      };
    })()`,
  );
}

export async function readMinVisibleFont(cdp) {
  return await evalJs(
    cdp,
    `(() => {
      let minVisibleFontPx = Infinity;
      let minVisibleFontSample = '';
      for (const el of document.querySelectorAll('body *')) {
        if (!(el instanceof HTMLElement)) continue;
        const style = getComputedStyle(el);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.opacity === '0'
        ) {
          continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        let hasDirectText = false;
        for (const node of el.childNodes) {
          if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0) {
            hasDirectText = true;
            break;
          }
        }
        if (!hasDirectText) continue;
        const fs = Number.parseFloat(style.fontSize);
        if (Number.isFinite(fs) && fs < minVisibleFontPx) {
          minVisibleFontPx = fs;
          minVisibleFontSample = el.tagName + '.' + el.className + ':' + fs + 'px';
        }
      }
      return { minVisibleFontPx, minVisibleFontSample };
    })()`,
  );
}

export async function setMenuPopover(cdp, wantOpen) {
  const hud = await readHud(cdp);
  if (hud.menuOpen !== wantOpen) {
    await clickSelectorTrusted(cdp, 'button.pf-menu-toggle');
  }
  await waitForOverlaySettled(cdp, '#pf-player-menu', wantOpen);
}

export async function setDevDrawer(cdp, wantOpen) {
  const hud = await readHud(cdp);
  if (hud.devDrawerOpen !== wantOpen) {
    await setMenuPopover(cdp, true);
    await clickSelectorTrusted(cdp, 'button.pf-dev-toggle');
    await waitForOverlaySettled(cdp, '#pf-dev-drawer', wantOpen);
    if (wantOpen) {
      await waitForOverlaySettled(cdp, '#pf-player-menu', false);
    } else {
      await setMenuPopover(cdp, false);
    }
  }
}

export async function setTimelinePanel(cdp, wantOpen) {
  const hud = await readHud(cdp);
  if (hud.timelineOpen !== wantOpen) {
    await clickSelectorTrusted(cdp, 'button.pf-timeline-pill');
  }
  await waitForOverlaySettled(cdp, '#pf-timeline-panel', wantOpen);
}

export async function waitForSimReady(cdp, minTick = 4) {
  const readyHud = await pollUntil(
    async () => {
      const hud = await readHud(cdp);
      const devReady = !hud.devDrawerOpen || hud.tick >= minTick;
      return hud.backend !== 'INIT' &&
        hud.backend !== '' &&
        hud.credits > 0 &&
        hud.grid !== '' &&
        hud.grid !== '—' &&
        devReady
        ? hud
        : null;
    },
    { timeoutMs: 10000, intervalMs: 80, description: 'simulation ticks to start' },
  );
  await waitFrames(cdp, 4);
  return readyHud;
}

export async function waitForDevTick(cdp, minTick) {
  return await pollUntil(
    async () => {
      const hud = await readHud(cdp);
      return hud.tick >= minTick ? hud : null;
    },
    { timeoutMs: 10000, intervalMs: 60, description: `Dev HUD tick >= ${minTick}` },
  );
}

export async function capturePng(cdp) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  return decodePng(Buffer.from(data, 'base64'));
}

export async function readJsHeapUsedBytes(cdp) {
  try {
    await cdp.send('HeapProfiler.collectGarbage');
  } catch {
    // HeapProfiler may be unavailable; continue with Performance.getMetrics
  }
  const { metrics } = await cdp.send('Performance.getMetrics');
  const entry = (metrics ?? []).find((m) => m.name === 'JSHeapUsedSize');
  return typeof entry?.value === 'number' ? entry.value : 0;
}

export async function mouseMove(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: 'none',
    buttons: 0,
  });
}

export async function mouseClick(cdp, x, y, button = 'left') {
  const buttons = button === 'right' ? 2 : 1;
  await mouseMove(cdp, x, y);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button,
    buttons,
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button,
    buttons: 0,
    clickCount: 1,
  });
}

export async function mouseWheelZoom(cdp, x, y, deltaY) {
  await mouseMove(cdp, x, y);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX: 0,
    deltaY,
  });
  await waitFrames(cdp, 4);
}

export async function pressKey(cdp, key, code, windowsVirtualKeyCode) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key,
    code,
    windowsVirtualKeyCode,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
    windowsVirtualKeyCode,
  });
}

export async function holdKey(cdp, key, code, durationMs) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    code,
    key,
  });
  try {
    await evalJs(
      cdp,
      `(async () => {
        const deadline = performance.now() + ${Number(durationMs)};
        let frames = 0;
        while (frames < 2 || performance.now() < deadline) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          frames++;
        }
      })()`,
    );
  } finally {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      code,
      key,
    });
  }
}

export async function dispatchTouch(cdp, type, points) {
  await cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: points.map((p) => ({
      x: Math.round(p.x),
      y: Math.round(p.y),
      id: p.id,
      radiusX: 10,
      radiusY: 10,
      force: 1,
    })),
  });
}

export async function clickSelectorTrusted(cdp, selector) {
  const rect = await evalJs(
    cdp,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5 };
    })()`,
  );
  if (!rect) {
    throw new Error(`Element "${selector}" not found for trusted click`);
  }
  await mouseClick(cdp, rect.x, rect.y, 'left');
}

export async function clickButtonByPrefix(cdp, prefix, scopeSelector = '') {
  const clicked = await evalJs(
    cdp,
    `(() => {
      const root = ${JSON.stringify(scopeSelector)}
        ? document.querySelector(${JSON.stringify(scopeSelector)})
        : document;
      if (!root) return false;
      const btn = Array.from(root.querySelectorAll('button')).find(
        b => (b.textContent ?? '').trim().startsWith(${JSON.stringify(prefix)})
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
  if (!clicked) {
    throw new Error(
      `HUD button starting with "${prefix}" not found${scopeSelector ? ` in "${scopeSelector}"` : ''}`,
    );
  }
}

export async function ensurePaused(cdp) {
  const hud = await readHud(cdp);
  if (
    hud.matchState === 'live' ||
    hud.matchState === 'combat' ||
    hud.state === 'LIVE' ||
    hud.state === 'COMBAT'
  ) {
    await clickButtonByPrefix(cdp, 'Pause');
    await waitFrames(cdp, 3);
  }
}

export async function stepTicks(cdp, count = 2) {
  const wasOpen = (await readHud(cdp)).devDrawerOpen;
  if (!wasOpen) {
    await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
  }
  try {
    const before = (await readHud(cdp)).tick;
    for (let i = 0; i < count; i++) {
      await clickButtonByPrefix(cdp, 'Step +1', '#pf-dev-drawer');
      const target = before + i + 1;
      await pollUntil(async () => (await readHud(cdp)).tick >= target, {
        timeoutMs: 5000,
        intervalMs: 25,
        description: `stepTicks target tick >= ${target}`,
        throwOnTimeout: true,
      });
    }
  } finally {
    if (!wasOpen && (await readHud(cdp)).devDrawerOpen) {
      await clickButtonByPrefix(cdp, 'Dev Tools', '#pf-player-menu');
    }
  }
  await waitFrames(cdp, 3);
}

export async function focusStageCanvas(cdp) {
  await evalJs(
    cdp,
    `(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const c = document.querySelector('.pf-stage canvas');
      if (c instanceof HTMLCanvasElement) c.focus();
    })()`,
  );
}

export async function scrubRewindToTick(cdp, tick) {
  await evalJs(
    cdp,
    `(() => {
      const el = document.getElementById('pf-rewind-scrubber');
      if (el) {
        el.value = ${JSON.stringify(String(tick))};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    })()`,
  );
}
