import {
  PINNED_VERIFY_SEED,
  capturePng,
  clickButtonByPrefix,
  clickSelectorTrusted,
  dispatchTouch,
  dispatchVisibilityHidden,
  evalJs,
  holdKey,
  mouseMove,
  parseCliUrl,
  pressKey,
  probeAudioMuted,
  probeAudioSignal,
  readJsHeapUsedBytes,
  readMinVisibleFont,
  reportScenarioFailures,
  setViewport,
  waitForOverlaySettled,
  waitFrames,
  withBlockedClipboard,
  withPinnedSeed,
} from '../../../../scripts/browser/pageHelpers.mjs';
import { pollUntil } from './cdpHarness.mjs';

export {
  PINNED_VERIFY_SEED,
  capturePng,
  clickButtonByPrefix,
  clickSelectorTrusted,
  dispatchTouch,
  dispatchVisibilityHidden,
  evalJs,
  holdKey,
  mouseMove,
  parseCliUrl,
  pressKey,
  probeAudioMuted,
  probeAudioSignal,
  readJsHeapUsedBytes,
  readMinVisibleFont,
  reportScenarioFailures,
  setViewport,
  waitForOverlaySettled,
  waitFrames,
  withBlockedClipboard,
  withPinnedSeed,
};

export async function readHud(cdp) {
  return await evalJs(
    cdp,
    `(() => {
      const stage = document.querySelector('.ns-stage');
      const canvas = stage?.querySelector('canvas');
      const topbar = document.querySelector('.ns-topbar');
      const clockEl = document.querySelector('.ns-clock');
      const subMetaEl = document.querySelector('.ns-sub-meta');
      const killsEl = document.querySelector('.ns-stat-kills .ns-stat-value');
      const levelEl = document.querySelector('.ns-stat-level .ns-stat-value');
      const arsenalGrid = document.querySelector('.ns-arsenal-grid');
      const rebootBtn = document.querySelector('.ns-topbar button.ns-btn-reboot');
      const menuBtn = document.querySelector('button.ns-btn-menu');
      const pauseBtn = document.querySelector('button.ns-btn-pause');
      const muteBtn = document.querySelector('button.ns-btn-mute');
      const shakeBtn = document.querySelector('button.ns-btn-shake');
      const mouseSteerBtn = document.querySelector('button.ns-btn-mouse-steer');
      const themeBtn = document.querySelector('button.ns-btn-theme');
      const xpBar = document.getElementById('ns-xp-progress');
      const stageDialog = document.querySelector('dialog.ns-stage-picker-dialog');
      const lobbyStrip = stageDialog?.querySelector('.ns-lobby-strip');
      const lobbyCopyBtn = lobbyStrip?.querySelector('.ns-lobby-copy-btn');
      const lobbyCopyStatus = lobbyStrip?.querySelector('.ns-lobby-copy-status');
      const lobbyCountdown = lobbyStrip?.querySelector('.ns-lobby-countdown');
      const lobbyReadyBtn = stageDialog?.querySelector('button.ns-lobby-ready-btn');
      const lobbyLaunchBtn = stageDialog?.querySelector('button.ns-lobby-launch-btn');
      const pauseDialog = document.querySelector('dialog.ns-pause-dialog');
      const crateDialog = document.querySelector('dialog.ns-crate-dialog');
      const soloDialog = document.querySelector('dialog.ns-draft-dialog');
      const coopStrip = document.querySelector('.ns-draft-strip');
      const scorecard = document.querySelector('dialog.ns-scorecard-dialog');
      const scorecardReturnLobbyBtn = scorecard?.querySelector('button.ns-scorecard-lobby-btn');
      const scorecardStats = {};
      if (scorecard) {
        for (const row of scorecard.querySelectorAll('.ns-scorecard-stat')) {
          const dt = row.querySelector('dt')?.textContent?.trim() ?? '';
          const dd = row.querySelector('dd')?.textContent?.trim() ?? '';
          if (dt) scorecardStats[dt] = dd;
        }
      }
      const replayStatusEl = scorecard?.querySelector('.ns-scorecard-replay-status');
      const copyBtnEl = scorecard?.querySelector('.ns-btn-copy-summary');
      const copyStatusEl = scorecard?.querySelector('.ns-scorecard-copy-status');
      const copyFallbackEl = scorecard?.querySelector('.ns-scorecard-copy-fallback');
      const scorecardCopyStatusVisible =
        copyStatusEl?.getAttribute('data-visible') === 'true';
      const scorecardCopyStatusRole = copyStatusEl?.getAttribute('role') ?? '';
      const scorecardCopyStatusText = (copyStatusEl?.textContent ?? '').trim();
      const scorecardLastCopiedSummary =
        copyBtnEl?.getAttribute('data-last-copied-summary') ?? '';
      const scorecardCopyFallbackVisible =
        copyFallbackEl instanceof HTMLTextAreaElement ? !copyFallbackEl.hidden : false;
      const scorecardCopyFallbackValue =
        copyFallbackEl instanceof HTMLTextAreaElement ? copyFallbackEl.value : '';
      const activeEl = document.activeElement;
      const activeInScorecard =
        scorecard instanceof HTMLDialogElement && activeEl !== null
          ? scorecard.contains(activeEl)
          : false;
      const activeEscapedToPage =
        activeEl !== null &&
        activeEl !== document.body &&
        activeEl !== document.documentElement &&
        !activeInScorecard;
      const safeSpotBtn = Array.from(document.querySelectorAll('.ns-coop-form button')).find(
        (b) => (b.textContent ?? '').includes('Safe-Spot'),
      );
      const xpRect = xpBar ? xpBar.getBoundingClientRect().toJSON() : null;
      const clockRect = clockEl ? clockEl.getBoundingClientRect().toJSON() : null;
      const rebootChargesRaw = rebootBtn?.getAttribute('data-reboot-charges') ?? '0';
      return {
        backend: stage?.getAttribute('data-backend') ?? '',
        mouseSteeringActive: stage?.getAttribute('data-mouse-steering') === 'true',
        matchState: topbar?.getAttribute('data-match-state') ?? '',
        clock: clockEl?.textContent?.trim() ?? '',
        subMeta: subMetaEl?.textContent?.trim() ?? '',
        kills: Number.parseInt((killsEl?.textContent ?? '0').replace(/[^0-9]/g, ''), 10) || 0,
        level: Number.parseInt((levelEl?.textContent ?? '1').replace(/[^0-9]/g, ''), 10) || 1,
        arsenal: arsenalGrid?.getAttribute('data-arsenal') ?? '',
        ownedWeaponCount: document.querySelectorAll('.ns-arsenal-slot-weapon[data-owned="true"]').length,
        hasBottomBar: document.querySelector('.ns-bottombar') !== null,
        xpValue: xpBar instanceof HTMLProgressElement ? xpBar.value : 0,
        xpMax: xpBar instanceof HTMLProgressElement ? xpBar.max : 0,
        xpRect,
        clockRect,
        rebootCharges: Number.parseInt(rebootChargesRaw, 10) || 0,
        rebootText: (rebootBtn?.textContent ?? '').trim(),
        rebootDisabled: rebootBtn instanceof HTMLButtonElement ? rebootBtn.disabled : false,
        menuHasAriaPressed: menuBtn ? menuBtn.hasAttribute('aria-pressed') : false,
        pauseText: (pauseBtn?.textContent ?? '').trim(),
        pauseHasAriaPressed: pauseBtn ? pauseBtn.hasAttribute('aria-pressed') : false,
        mutePressed: muteBtn?.getAttribute('aria-pressed') === 'true',
        shakePressed: shakeBtn?.getAttribute('aria-pressed') === 'true',
        mouseSteerPressed: mouseSteerBtn?.getAttribute('aria-pressed') === 'true',
        themeText: (themeBtn?.textContent ?? '').trim(),
        roomInfo: document.querySelector('.ns-room-info')?.textContent?.trim() ?? '',
        statusLive: document.querySelector('.ns-status-live')?.textContent?.trim() ?? '',
        safeSpotVisible: safeSpotBtn instanceof HTMLElement ? !safeSpotBtn.hidden : false,
        safeSpotText: (safeSpotBtn?.textContent ?? '').trim(),
        stagePickerOpen: stageDialog instanceof HTMLDialogElement ? stageDialog.open : false,
        stagePickerMode: stageDialog?.getAttribute('data-mode') ?? '',
        stageSelectedId:
          stageDialog
            ?.querySelector('.ns-stage-card[role="radio"][aria-checked="true"]')
            ?.getAttribute('data-stage-id') ?? '',
        stageOptionCount: stageDialog
          ? stageDialog.querySelectorAll('.ns-stage-card[role="radio"]').length
          : 0,
        lobbyStripVisible: lobbyStrip instanceof HTMLElement ? !lobbyStrip.hidden : false,
        lobbyRoomTag: lobbyStrip?.querySelector('.ns-lobby-room-tag')?.textContent?.trim() ?? '',
        lobbyCopyLastUrl: lobbyCopyBtn?.getAttribute('data-last-copied-url') ?? '',
        lobbyCopyStatus:
          lobbyCopyStatus instanceof HTMLElement && !lobbyCopyStatus.hidden
            ? (lobbyCopyStatus.textContent ?? '').trim()
            : '',
        lobbyCountdownText: lobbyCountdown?.textContent?.trim() ?? '',
        lobbyCountdownActive: lobbyCountdown?.getAttribute('data-active') === 'true',
        lobbyCountdownSec:
          Number.parseInt(lobbyCountdown?.getAttribute('data-remaining-sec') ?? '0', 10) || 0,
        lobbySeatCount: lobbyStrip ? lobbyStrip.querySelectorAll('.ns-lobby-seat').length : 0,
        lobbyReadyCount: lobbyStrip
          ? lobbyStrip.querySelectorAll('.ns-lobby-seat-status[data-state="ready"]').length
          : 0,
        lobbyReadyPressed: lobbyReadyBtn?.getAttribute('aria-pressed') === 'true',
        lobbyLaunchVisible:
          lobbyLaunchBtn instanceof HTMLElement ? !lobbyLaunchBtn.hidden : false,
        pauseMenuOpen: pauseDialog instanceof HTMLDialogElement ? pauseDialog.open : false,
        crateDialogExists: crateDialog instanceof HTMLDialogElement,
        crateDialogClosedBy: crateDialog?.getAttribute('closedby') ?? '',
        crateDialogOpen: crateDialog instanceof HTMLDialogElement ? crateDialog.open : false,
        soloDraftOpen: soloDialog instanceof HTMLDialogElement ? soloDialog.open : false,
        coopDraftVisible: coopStrip instanceof HTMLElement ? !coopStrip.hidden : false,
        scorecardOpen: scorecard instanceof HTMLDialogElement ? scorecard.open : false,
        scorecardReturnLobbyVisible:
          scorecardReturnLobbyBtn instanceof HTMLElement ? !scorecardReturnLobbyBtn.hidden : false,
        scorecardOutcome: scorecard?.getAttribute('data-outcome') ?? '',
        scorecardTitle: scorecard?.querySelector('.ns-scorecard-title')?.textContent?.trim() ?? '',
        scorecardStats,
        scorecardReplayStatus:
          replayStatusEl instanceof HTMLElement && !replayStatusEl.hidden
            ? (replayStatusEl.textContent ?? '').trim()
            : '',
        scorecardReplayTone: replayStatusEl?.getAttribute('data-tone') ?? '',
        scorecardCopyStatusVisible,
        scorecardCopyStatusRole,
        scorecardCopyStatusText,
        scorecardLastCopiedSummary,
        scorecardCopyFallbackVisible,
        scorecardCopyFallbackValue,
        activeInScorecard,
        activeEscapedToPage,
        h1Count: document.querySelectorAll('h1').length,
        hasMainLandmark: document.querySelectorAll('main').length === 1,
        themeColor:
          document.querySelector('meta[name="theme-color"]')?.getAttribute('content') ?? '',
        brandTranslate:
          document.querySelector('h1.ns-brand')?.getAttribute('translate') ?? '',
        canvasTabIndex: canvas instanceof HTMLCanvasElement ? canvas.tabIndex : -1,
        canvasRole: canvas?.getAttribute('role') ?? '',
        canvasPixelW: canvas instanceof HTMLCanvasElement ? canvas.width : 0,
        canvasPixelH: canvas instanceof HTMLCanvasElement ? canvas.height : 0,
      };
    })()`,
  );
}

export async function waitForReady(cdp) {
  const ready = await pollUntil(
    async () => {
      const h = await readHud(cdp);
      return h.backend !== '' && h.backend !== 'INIT' && h.canvasPixelW > 0 ? h : null;
    },
    { timeoutMs: 12000, intervalMs: 80, description: 'Null Swarm WebGPU/WebGL2 renderer ready' },
  );
  await waitFrames(cdp, 6);
  return ready;
}

export async function deployFromStagePicker(cdp, stageId = 1) {
  await waitForOverlaySettled(cdp, 'dialog.ns-stage-picker-dialog', true);
  await clickSelectorTrusted(
    cdp,
    `dialog.ns-stage-picker-dialog button[data-stage-id="${stageId}"]`,
  );
  await waitFrames(cdp, 2);
  await clickSelectorTrusted(cdp, 'dialog.ns-stage-picker-dialog button.ns-btn-deploy');
  await waitForOverlaySettled(cdp, 'dialog.ns-stage-picker-dialog', false);
}
