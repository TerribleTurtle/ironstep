import {
  BAD_INTERNET_LATENCY_PROFILE_MS,
  clearBadInternetConditions,
  dumpCoopReproBundleOnFailure,
  installWebSocketJitterHook,
  openExtraTab,
  pollUntil,
  readWebSocketJitterStats,
  setBadInternetConditions,
  sleep,
} from '../cdpHarness.mjs';
import {
  assert,
  capturePng,
  clickButtonByPrefix,
  ensurePaused,
  evalJs,
  mouseClick,
  mouseMove,
  pressKey,
  readCoopHud,
  readHud,
  readHudSafeFrame,
  readMinVisibleFont,
  scrubRewindToTick,
  setMenuPopover,
  setTimelinePanel,
  setViewport,
  waitForSimReady,
  waitFrames,
} from '../pageHelpers.mjs';
import { countPixelsNearCss, findOpenTerrainPoint, isOpenTerrain } from '../pixels.mjs';

async function pollCoopCondition(predicate, timeoutMs, description, describeFailure = null) {
  return await pollUntil(predicate, {
    timeoutMs,
    intervalMs: 60,
    description,
    describeFailure,
    throwOnTimeout: true,
  });
}

export async function runCoopMultiTabScenario(hostCdp, chrome, url, attachCdpMonitors) {
  const width = 1280;
  const height = 720;
  const dpr = 1;
  const roomId = `wave52c-${Date.now().toString(36).slice(-6)}`;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  let guestTab = null;
  let specTab = null;
  let reproDumpPath = null;
  let lastJitterStats = null;

  try {
    await setViewport(hostCdp, { width, height, dpr, mobile: false });
    await hostCdp.send('Page.navigate', { url });
    await waitForSimReady(hostCdp, 0);

    // 1. Host configures Callsign ("Atlas"), Team Size (4 Players), Room ID, tests Copy Invite Link, and creates a Waiting Room as Host (Slot #1)
    await setMenuPopover(hostCdp, true);
    await evalJs(
      hostCdp,
      `(() => {
        const nameEl = document.getElementById('pf-coop-name-input');
        const sizeEl = document.getElementById('pf-coop-size-select');
        const roomEl = document.getElementById('pf-coop-room-input');
        if (nameEl) {
          nameEl.value = 'Atlas';
          nameEl.dispatchEvent(new Event('input', { bubbles: true }));
          nameEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (sizeEl) {
          sizeEl.value = '4';
          sizeEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (roomEl) {
          roomEl.value = ${JSON.stringify(roomId)};
          roomEl.dispatchEvent(new Event('input', { bubbles: true }));
          roomEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    await clickButtonByPrefix(hostCdp, 'Copy Invite Link', '#pf-player-menu');
    await waitFrames(hostCdp, 2);
    const copyHud = await readCoopHud(hostCdp);
    check(
      copyHud.copyStatusVisible &&
        copyHud.copyStatusRole === 'status' &&
        copyHud.copyStatusText === 'Invite link copied' &&
        copyHud.lastCopiedUrl.includes(`room=${roomId}`) &&
        !copyHud.lastCopiedUrl.includes('spectator=1'),
      `Expected Copy Invite Link to surface role="status" feedback and ?room=${roomId}, got visible=${copyHud.copyStatusVisible} role="${copyHud.copyStatusRole}" text="${copyHud.copyStatusText}" url="${copyHud.lastCopiedUrl}"`,
    );

    await clickButtonByPrefix(hostCdp, 'Join Co-op', '#pf-player-menu');
    await pollCoopCondition(
      async () => {
        const h = await readCoopHud(hostCdp);
        return h.rosterVisible &&
          h.coopStatusText.includes('#1 host') &&
          h.readyCardVisible &&
          h.readyCardMode === 'coop-lobby'
          ? h
          : null;
      },
      12000,
      'Host Co-op Waiting Room connection',
    );
    await setMenuPopover(hostCdp, false);

    // 2. Guest ("Lyra") joins Slot #2 and Spectator joins via ?room=<id>&spectator=1 into the Waiting Room
    guestTab = await openExtraTab(chrome.debugPort, attachCdpMonitors);
    await installWebSocketJitterHook(guestTab.cdp);
    await setViewport(guestTab.cdp, { width, height, dpr, mobile: false });
    await guestTab.cdp.send('Page.navigate', { url });
    await waitForSimReady(guestTab.cdp, 0);
    await setMenuPopover(guestTab.cdp, true);
    await evalJs(
      guestTab.cdp,
      `(() => {
        const nameEl = document.getElementById('pf-coop-name-input');
        const roomEl = document.getElementById('pf-coop-room-input');
        if (nameEl) {
          nameEl.value = 'Lyra';
          nameEl.dispatchEvent(new Event('input', { bubbles: true }));
          nameEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (roomEl) {
          roomEl.value = ${JSON.stringify(roomId)};
          roomEl.dispatchEvent(new Event('input', { bubbles: true }));
          roomEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    await clickButtonByPrefix(guestTab.cdp, 'Join Co-op', '#pf-player-menu');

    specTab = await openExtraTab(chrome.debugPort, attachCdpMonitors);
    await setViewport(specTab.cdp, { width, height, dpr, mobile: false });
    const sep = url.includes('?') ? '&' : '?';
    await specTab.cdp.send('Page.navigate', {
      url: `${url}${sep}room=${encodeURIComponent(roomId)}&spectator=1`,
    });
    await pollCoopCondition(
      async () => {
        const h = await readHud(specTab.cdp);
        return h.backend !== 'INIT' && h.backend !== '' ? h : null;
      },
      15000,
      'Spectator WebGPU/WebGL2 renderer bootstrap',
    );

    const lobbyTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        const ready =
          h.readyCardVisible &&
          h.readyCardMode === 'coop-lobby' &&
          h.stateText === 'LOBBY' &&
          h.rosterChips.length === 2 &&
          h.rosterText.includes('1 watching') &&
          g.readyCardVisible &&
          g.readyCardMode === 'coop-lobby' &&
          g.rosterChips.length === 2 &&
          s.readyCardVisible &&
          s.readyCardMode === 'coop-lobby' &&
          s.pauseBtnText === 'Spectating';
        return ready ? { h, g, s } : null;
      },
      15000,
      'Host + Guest + Spectator Waiting Room hydration',
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return JSON.stringify({
          h: { card: h.readyCardVisible, mode: h.readyCardMode, chips: h.rosterChips.length, state: h.stateText, err: h.errText },
          g: { card: g.readyCardVisible, mode: g.readyCardMode, chips: g.rosterChips.length, state: g.stateText, err: g.errText },
          s: { card: s.readyCardVisible, mode: s.readyCardMode, chips: s.rosterChips.length, pause: s.pauseBtnText, err: s.errText },
        });
      },
    );
    await setMenuPopover(guestTab.cdp, false);

    check(
      lobbyTabs.h.readyLaunchVisible &&
        !lobbyTabs.g.readyLaunchVisible &&
        lobbyTabs.g.readySquadSizeDisabled &&
        lobbyTabs.g.readyLayoutDisabled &&
        !lobbyTabs.s.readyToggleVisible &&
        lobbyTabs.s.readySquadSizeDisabled,
      `Expected Host-only Launch Now & read-only Guest/Spectator lobby controls, got hLaunch=${lobbyTabs.h.readyLaunchVisible} gLaunch=${lobbyTabs.g.readyLaunchVisible} gSizeDis=${lobbyTabs.g.readySquadSizeDisabled} sToggle=${lobbyTabs.s.readyToggleVisible}`,
    );

    // 2a. Opt-in Direct P2P (Low Ping) default-off, peer-IP notice, spectator/5P auto-Relay clamp,
    //     and live 3-tab Chromium Host+Guest P2P upgrade while Spectator remains on RELAY
    const readP2pUi = async (cdp) =>
      await evalJs(
        cdp,
        `(() => {
          const readyToggle = document.getElementById('pf-ready-p2p-toggle');
          const readyNote = document.getElementById('pf-ready-p2p-note')?.textContent?.trim() ?? '';
          const readyBadge = document.querySelector('.pf-ready-p2p-row .pf-p2p-badge');
          const menuToggle = document.getElementById('pf-coop-p2p-check');
          const rosterBadge = document.querySelector('.pf-roster-transport-badge');
          return {
            readyChecked: readyToggle instanceof HTMLInputElement ? readyToggle.checked : null,
            readyDisabled: readyToggle instanceof HTMLInputElement ? readyToggle.disabled : null,
            readyNote,
            readyTransport: readyBadge?.getAttribute('data-transport') ?? '',
            readyBadgeText: readyBadge?.textContent?.trim() ?? '',
            menuChecked: menuToggle instanceof HTMLInputElement ? menuToggle.checked : null,
            rosterTransport: rosterBadge?.getAttribute('data-transport') ?? '',
            rosterBadgeText: rosterBadge?.textContent?.trim() ?? '',
          };
        })()`,
      );

    const [hP2pInit, gP2pInit, sP2pInit] = await Promise.all([
      readP2pUi(hostCdp),
      readP2pUi(guestTab.cdp),
      readP2pUi(specTab.cdp),
    ]);
    check(
      hP2pInit.readyChecked === false &&
        hP2pInit.readyDisabled === false &&
        hP2pInit.readyNote.includes('IP') &&
        hP2pInit.rosterTransport === 'relay' &&
        hP2pInit.rosterBadgeText === 'RELAY' &&
        gP2pInit.readyChecked === false &&
        sP2pInit.readyDisabled === true &&
        sP2pInit.rosterTransport === 'relay',
      `Expected P2P off by default with peer-IP notice, RELAY badge, and Spectator clamped to Relay, got h=${JSON.stringify(hP2pInit)} g=${JSON.stringify(gP2pInit)} s=${JSON.stringify(sP2pInit)}`,
    );

    // Briefly set Squad Size to 5 -> confirm 5-8P auto-Relay clamp disables P2P toggle, then restore to 4
    await evalJs(
      hostCdp,
      `(() => {
        const sel = document.getElementById('pf-ready-squad-size');
        if (sel instanceof HTMLSelectElement) {
          sel.value = '5';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    const fivePlayerClamp = await pollCoopCondition(
      async () => {
        const [h, g] = await Promise.all([readP2pUi(hostCdp), readP2pUi(guestTab.cdp)]);
        return h.readyDisabled === true && g.readyDisabled === true ? { h, g } : null;
      },
      12000,
      '5P Auto-Relay P2P clamp across Host and Guest',
    );
    check(
      fivePlayerClamp.h.readyNote.includes('5–8P') &&
        fivePlayerClamp.h.rosterTransport === 'relay',
      `Expected 5P squad size to clamp Direct P2P to Auto-Relay, got ${JSON.stringify(fivePlayerClamp.h)}`,
    );
    await evalJs(
      hostCdp,
      `(() => {
        const sel = document.getElementById('pf-ready-squad-size');
        if (sel instanceof HTMLSelectElement) {
          sel.value = '4';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    await pollCoopCondition(
      async () => {
        const [h, g] = await Promise.all([readP2pUi(hostCdp), readP2pUi(guestTab.cdp)]);
        return h.readyDisabled === false && g.readyDisabled === false ? { h, g } : null;
      },
      12000,
      '4P Direct P2P toggle re-enabled on Host and Guest',
    );

    // Enable Direct P2P on Host & Guest -> confirm live Chromium RTCDataChannel upgrade to P2P while Spectator stays RELAY!
    await evalJs(
      hostCdp,
      `(() => {
        const el = document.getElementById('pf-ready-p2p-toggle');
        if (el instanceof HTMLInputElement) el.click();
      })()`,
    );
    await evalJs(
      guestTab.cdp,
      `(() => {
        const el = document.getElementById('pf-ready-p2p-toggle');
        if (el instanceof HTMLInputElement) el.click();
      })()`,
    );
    const p2pUpgraded = await pollUntil(
      async () => {
        const [h, g, s] = await Promise.all([
          readP2pUi(hostCdp),
          readP2pUi(guestTab.cdp),
          readP2pUi(specTab.cdp),
        ]);
        return h.rosterTransport === 'p2p' &&
          g.rosterTransport === 'p2p' &&
          s.rosterTransport === 'relay'
          ? { h, g, s }
          : null;
      },
      {
        timeoutMs: 12000,
        intervalMs: 80,
        description: '3-tab Chromium Host+Guest P2P upgrade with Spectator on RELAY',
        throwOnTimeout: false,
      },
    );
    check(
      p2pUpgraded !== null &&
        p2pUpgraded.h.rosterBadgeText === 'P2P' &&
        p2pUpgraded.g.rosterBadgeText === 'P2P' &&
        p2pUpgraded.s.rosterBadgeText === 'RELAY',
      `Expected Host & Guest to upgrade to P2P while Spectator stays RELAY, got ${JSON.stringify(p2pUpgraded)}`,
    );

    // 2b. Host changes Layout (Open) & Squad Size (3 -> 4) live in Waiting Room -> Guest sees live sync
    await clickButtonByPrefix(hostCdp, 'Open', '.pf-ready-card');
    await pollCoopCondition(
      async () => {
        const [h, g] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
        ]);
        return h.readyOpenLayoutPressed && g.readyOpenLayoutPressed ? { h, g } : null;
      },
      12000,
      'Host & Guest live lobby layout sync (Open)',
    );
    await evalJs(
      hostCdp,
      `(() => {
        const sel = document.getElementById('pf-ready-squad-size');
        if (sel instanceof HTMLSelectElement) {
          sel.value = '3';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    await pollCoopCondition(
      async () => {
        const g = await readCoopHud(guestTab.cdp);
        return g.readyOpenLayoutPressed && g.readySquadSize === '3' && g.readySeatCount === 3
          ? g
          : null;
      },
      12000,
      'Guest live lobby config sync (Open layout + 3P squad size)',
    );
    await evalJs(
      hostCdp,
      `(() => {
        const sel = document.getElementById('pf-ready-squad-size');
        if (sel instanceof HTMLSelectElement) {
          sel.value = '4';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      })()`,
    );
    await pollCoopCondition(
      async () => {
        const g = await readCoopHud(guestTab.cdp);
        return g.readySquadSize === '4' && g.readySeatCount === 4 ? g : null;
      },
      12000,
      'Guest live lobby config sync back to 4P squad size',
    );

    // 2c. Guest clicks Ready -> 60s countdown visible; Host clicks Ready -> snaps to <= 5s; Host clicks Launch Now
    await clickButtonByPrefix(guestTab.cdp, 'Ready', '.pf-ready-card');
    const guestReadyLobby = await pollCoopCondition(
      async () => {
        const [h, g] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
        ]);
        return g.readyTogglePressed === 'true' &&
          h.readyCountdownState === 'countdown' &&
          h.stateText.startsWith('LAUNCH ')
          ? { h, g }
          : null;
      },
      12000,
      'Guest Ready 60s countdown broadcast',
    );
    check(
      guestReadyLobby.h.readyCountdownText.includes('Launching in') &&
        guestReadyLobby.h.readyRosterText.includes('Ready'),
      `Expected 60s countdown text & Ready badge after Guest readies up, got countdown="${guestReadyLobby.h.readyCountdownText}" roster="${guestReadyLobby.h.readyRosterText}"`,
    );

    await clickButtonByPrefix(hostCdp, 'Ready', '.pf-ready-card');
    const allReadyLobby = await pollCoopCondition(
      async () => {
        const [h, g] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
        ]);
        return h.readyCountdownState === 'fast' && g.readyCountdownState === 'fast'
          ? { h, g }
          : null;
      },
      12000,
      'All-ready <=5s countdown snap',
    );
    check(
      allReadyLobby.h.readyCountdownText.includes('All ready') &&
        allReadyLobby.g.readyCountdownText.includes('All ready'),
      `Expected <=5s fast countdown on all-ready, got h="${allReadyLobby.h.readyCountdownText}" g="${allReadyLobby.g.readyCountdownText}"`,
    );

    await clickButtonByPrefix(hostCdp, 'Launch Now', '.pf-ready-card');
    await pollCoopCondition(
      async () => {
        const h = await readCoopHud(hostCdp);
        return !h.readyCardVisible && h.pauseBtnText === 'Pause' ? h : null;
      },
      12000,
      'Host Launch Now transitioning to live match',
    );
    await ensurePaused(hostCdp);
    const syncedTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        const ready =
          !h.readyCardVisible &&
          !g.readyCardVisible &&
          !s.readyCardVisible &&
          h.matchState === 'paused' &&
          h.stateText === 'Paused by Atlas' &&
          h.rosterChips.length === 2 &&
          h.rosterText.includes('1 watching') &&
          g.rosterChips.length === 2 &&
          g.stateText === 'Paused by Atlas' &&
          s.rosterChips.length === 2 &&
          s.pauseBtnText === 'Spectating' &&
          s.stateText === 'Paused by Atlas';
        return ready ? { h, g, s } : null;
      },
      15000,
      'Host + Guest + Spectator pausedBySlot hydration after Launch Now',
    );
    check(
      syncedTabs.h.stateVisible && syncedTabs.h.stateText === 'Paused by Atlas',
      `Expected state pill "Paused by Atlas", got "${syncedTabs.h.stateText}"`,
    );

    check(
      syncedTabs.h.rosterText.includes('(2/4)') &&
        syncedTabs.h.rosterText.includes('Atlas') &&
        syncedTabs.h.rosterText.includes('Host') &&
        syncedTabs.h.rosterText.includes('Lyra') &&
        syncedTabs.h.rosterText.includes('+2 open') &&
        syncedTabs.h.rosterText.includes('1 watching') &&
        syncedTabs.h.rosterChips[0]?.color.startsWith('#') &&
        syncedTabs.h.rosterChips[1]?.color.startsWith('#') &&
        syncedTabs.h.rosterChips[0]?.color !== syncedTabs.h.rosterChips[1]?.color,
      `Expected 4-player roster with distinct slot colors, Atlas/Lyra, +2 open & 1 watching, got "${syncedTabs.h.rosterText}" chips=${JSON.stringify(syncedTabs.h.rosterChips)}`,
    );
    check(
      syncedTabs.s.pauseBtnText === 'Spectating' &&
        syncedTabs.s.pauseBtnDisabled &&
        syncedTabs.s.allBuildDisabled &&
        syncedTabs.s.stateText === 'Paused by Atlas',
      `Expected read-only Spectator HUD ("Spectating" disabled pause, disabled hotbar, "Paused by Atlas"), got pause="${syncedTabs.s.pauseBtnText}" disabled=${syncedTabs.s.pauseBtnDisabled} buildDisabled=${syncedTabs.s.allBuildDisabled} state="${syncedTabs.s.stateText}"`,
    );

    // Check role-aware reset gating on Guest & Spectator + >=12px font legibility on roster
    await setMenuPopover(guestTab.cdp, true);
    await setMenuPopover(specTab.cdp, true);
    const [hostFont, guestMenuHud, specMenuHud] = await Promise.all([
      readMinVisibleFont(hostCdp),
      readCoopHud(guestTab.cdp),
      readCoopHud(specTab.cdp),
    ]);
    check(
      hostFont.minVisibleFontPx >= 11.99,
      `Expected Co-op roster HUD min visible font >= 12px, got ${hostFont.minVisibleFontPx}px (${hostFont.minVisibleFontSample})`,
    );
    check(
      guestMenuHud.menuResetDisabled && specMenuHud.menuResetDisabled,
      `Expected Guest & Spectator Menu Retry/New Seed disabled (no silent kick to Solo), got guest=${guestMenuHud.menuResetDisabled} spec=${specMenuHud.menuResetDisabled}`,
    );
    await setMenuPopover(guestTab.cdp, false);
    await setMenuPopover(specTab.cdp, false);

    // Spectator canvas keyboard hotkeys (1-8 / X / Space) must remain blocked (no build ghost or rejection badge)
    await pressKey(specTab.cdp, '3', 'Digit3', 51);
    await pressKey(specTab.cdp, 'x', 'KeyX', 88);
    const specFrame = await readHudSafeFrame(specTab.cdp, width, height, 80);
    await mouseClick(specTab.cdp, specFrame.coreX, specFrame.coreY, 'left');
    await waitFrames(specTab.cdp, 3);
    const specAfterKeyHud = await readHud(specTab.cdp);
    check(
      specAfterKeyHud.pressedHotbarCount === 0 &&
        !specAfterKeyHud.placementBadgeVisible,
      `Expected Spectator canvas hotkeys to stay read-only without arming tools or pulsing badges (pressed=${specAfterKeyHud.pressedHotbarCount}, badgeVis=${specAfterKeyHud.placementBadgeVisible}, text="${specAfterKeyHud.placementBadgeText}")`,
    );

    // 3. Live paused blueprint sync, soft-reserved credits, Guest hover inspection ("Planned by Atlas"),
    //    teammate hover cursor relay, and 0%-burn right-click cancel-on-undo
    const safeFrame = await readHudSafeFrame(hostCdp, width, height, 80);
    const hostBasePng = await capturePng(hostCdp);
    const tilePx = safeFrame.tileCssPx;
    const bpPt = findOpenTerrainPoint(hostBasePng, width, height, [
      { x: Math.round(safeFrame.coreX + 4 * tilePx), y: safeFrame.coreY },
      { x: Math.round(safeFrame.coreX - 4 * tilePx), y: safeFrame.coreY },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY + 4 * tilePx) },
      { x: safeFrame.coreX, y: Math.round(safeFrame.coreY - 4 * tilePx) },
    ]);
    assert(bpPt !== null, 'Could not locate open tile near Core for Co-op paused blueprint test');

    const guestBeforeBpPng = await capturePng(guestTab.cdp);
    const openBeforeOnGuest = countPixelsNearCss(
      guestBeforeBpPng,
      bpPt.x,
      bpPt.y,
      width,
      height,
      6,
      isOpenTerrain,
    );

    await clickButtonByPrefix(hostCdp, '2: Relay Pylon');
    await mouseClick(hostCdp, bpPt.x, bpPt.y, 'left');
    // Move Host cursor to an opposite tile to exercise ephemeral WS_C2S_CURSOR -> WS_S2C_PEER_CURSOR relay
    await mouseMove(
      hostCdp,
      Math.round(safeFrame.coreX - 5 * tilePx),
      Math.round(safeFrame.coreY - 3 * tilePx),
    );

    const afterBpTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.creditsFull.includes('plan') &&
          g.creditsFull.includes('plan') &&
          s.creditsFull.includes('plan')
          ? { h, g, s }
          : null;
      },
      12000,
      'Paused blueprint soft-reserved credit broadcast across Host, Guest, and Spectator',
    );
    await waitFrames(guestTab.cdp, 4);
    const guestWithBpPng = await capturePng(guestTab.cdp);
    const openDuringBpOnGuest = countPixelsNearCss(
      guestWithBpPng,
      bpPt.x,
      bpPt.y,
      width,
      height,
      6,
      isOpenTerrain,
    );
    check(
      afterBpTabs.g.creditsFull.includes('plan ·') &&
        afterBpTabs.g.creditsFull.includes('left)') &&
        openDuringBpOnGuest.matches < openBeforeOnGuest.matches - 8,
      `Expected Guest to render paused Relay Pylon blueprint silhouette & soft-reserved credits, credits="${afterBpTabs.g.creditsFull}" openPxBefore=${openBeforeOnGuest.matches} openPxDuring=${openDuringBpOnGuest.matches}`,
    );

    // Hover the paused blueprint on Guest -> Hover Inspector identifies "Relay Pylon" & "Planned by Atlas"
    await mouseMove(guestTab.cdp, bpPt.x, bpPt.y);
    await waitFrames(guestTab.cdp, 4);
    const guestInspectBp = await readCoopHud(guestTab.cdp);
    check(
      guestInspectBp.inspectorVisible &&
        guestInspectBp.inspectorTitle === 'Relay Pylon' &&
        guestInspectBp.inspectorBadge === 'PLANNED · PAUSED' &&
        guestInspectBp.inspectorText.includes('Planned by Atlas'),
      `Expected Guest hover inspector on paused blueprint to show "Relay Pylon" / "PLANNED · PAUSED" / "Planned by Atlas", got vis=${guestInspectBp.inspectorVisible} title="${guestInspectBp.inspectorTitle}" badge="${guestInspectBp.inspectorBadge}" text="${guestInspectBp.inspectorText}"`,
    );

    // Host right-clicks the same paused tile -> cancels queued blueprint across all tabs with 0% credit burn
    await mouseClick(hostCdp, bpPt.x, bpPt.y, 'right');
    const afterUndoTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return !h.creditsFull.includes('plan') &&
          !g.creditsFull.includes('plan') &&
          !s.creditsFull.includes('plan') &&
          g.credits === 1250
          ? { h, g, s }
          : null;
      },
      12000,
      '0%-burn paused blueprint cancel-on-undo across all tabs',
    );
    check(
      afterUndoTabs.h.credits === 1250 &&
        afterUndoTabs.g.credits === 1250 &&
        afterUndoTabs.s.credits === 1250,
      `Expected 0%-burn paused cancel-on-undo to keep 4P team credits at 1250, got h=${afterUndoTabs.h.credits} g=${afterUndoTabs.g.credits} s=${afterUndoTabs.s.credits}`,
    );

    // 4. Unpause briefly, propose rewind from Guest -> verify named banner + Cancel Rewind + Majority Approve landing PAUSED on Branch #1
    await clickButtonByPrefix(hostCdp, 'Play');
    await pollCoopCondition(
      async () => {
        const g = await readCoopHud(guestTab.cdp);
        return !g.timelinePillText.includes('0:00') ? g : null;
      },
      12000,
      'Co-op match clock advancing past 0:00s (tick >= 20)',
    );
    await clickButtonByPrefix(hostCdp, 'Pause');
    await pollCoopCondition(
      async () => ((await readCoopHud(guestTab.cdp)).matchState === 'paused' ? true : null),
      12000,
      'Paused state before rewind proposal',
    );

    await setTimelinePanel(guestTab.cdp, true);
    const scrubGuestToZeroAndPropose = async () => {
      await scrubRewindToTick(guestTab.cdp, 0);
      await waitFrames(guestTab.cdp, 2);
      await clickButtonByPrefix(guestTab.cdp, 'Branch Here', '#pf-timeline-panel');
    };

    await scrubGuestToZeroAndPropose();
    const proposalTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.rewindVisible && g.rewindVisible && s.rewindVisible ? { h, g, s } : null;
      },
      12000,
      'Rewind proposal banner across Host, Guest, and Spectator',
    );
    check(
      proposalTabs.h.rewindText.includes('Lyra requested rewind to 0:00') &&
        proposalTabs.h.rewindText.includes('1/2 votes') &&
        proposalTabs.h.rewindText.includes('lands paused') &&
        proposalTabs.h.rewindButtons.some((b) => b.text === 'Approve Rewind') &&
        proposalTabs.h.rewindButtons.some((b) => b.text === 'Decline') &&
        proposalTabs.g.rewindButtons.some((b) => b.text === 'Cancel Rewind') &&
        proposalTabs.s.rewindButtons.length === 0,
      `Expected named rewind banner (Host: Approve/Decline, Guest: Cancel Rewind, Spectator: 0 vote buttons), got text="${proposalTabs.h.rewindText}" hostBtns=${JSON.stringify(proposalTabs.h.rewindButtons)} guestBtns=${JSON.stringify(proposalTabs.g.rewindButtons)} specBtns=${JSON.stringify(proposalTabs.s.rewindButtons)}`,
    );

    // Guest cancels own proposal -> clears banner across all tabs
    await clickButtonByPrefix(guestTab.cdp, 'Cancel Rewind', '.pf-coop-rewind-bar');
    await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return !h.rewindVisible && !g.rewindVisible && !s.rewindVisible ? true : null;
      },
      12000,
      'Cancelled rewind banner clearing across all tabs',
    );

    // Guest re-proposes rewind to 0:00 -> Host clicks Approve Rewind -> lands PAUSED on Branch #1 at 0:00
    await scrubGuestToZeroAndPropose();
    await pollCoopCondition(
      async () => ((await readCoopHud(hostCdp)).rewindVisible ? true : null),
      12000,
      'Re-proposed rewind banner on Host',
    );
    await clickButtonByPrefix(hostCdp, 'Approve Rewind', '.pf-coop-rewind-bar');
    const rewoundTabs = await pollCoopCondition(
      async () => {
        const [h, g, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(guestTab.cdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.timelinePillText.includes('0:00 · Branch #1') &&
          g.timelinePillText.includes('0:00 · Branch #1') &&
          s.timelinePillText.includes('0:00 · Branch #1') &&
          h.matchState === 'paused'
          ? { h, g, s }
          : null;
      },
      12000,
      'Majority rewind commit to 0:00 · Branch #1 (paused)',
    );
    check(
      rewoundTabs.h.matchState === 'paused' &&
        rewoundTabs.g.matchState === 'paused' &&
        !rewoundTabs.h.rewindVisible,
      `Expected rewind commit to land paused on Branch #1 and clear rewind bar, got hState="${rewoundTabs.h.matchState}" gState="${rewoundTabs.g.matchState}"`,
    );
    await setTimelinePanel(guestTab.cdp, false);

    // 4b. Bad-internet (~150 ms + jitter) live co-op check: emulate jittery ~150 ms RTT + bandwidth cap on Guest,
    //     unpause, place a live Wall from Guest, step latency jitter across live 20 Hz ticks & hash heartbeats,
    //     then pause and confirm bit-exact state sync with zero desync/errors.
    await setBadInternetConditions(guestTab.cdp, {
      latencyMs: BAD_INTERNET_LATENCY_PROFILE_MS[0],
      enableWsJitter: true,
    });
    await clickButtonByPrefix(hostCdp, 'Play');
    await clickButtonByPrefix(guestTab.cdp, '1: Wall');
    await mouseClick(guestTab.cdp, bpPt.x, bpPt.y, 'left');

    for (let j = 1; j < BAD_INTERNET_LATENCY_PROFILE_MS.length; j++) {
      await sleep(240);
      await setBadInternetConditions(guestTab.cdp, {
        latencyMs: BAD_INTERNET_LATENCY_PROFILE_MS[j],
        enableWsJitter: true,
      });
    }

    await pollCoopCondition(
      async () => {
        const [h, g] = await Promise.all([readCoopHud(hostCdp), readCoopHud(guestTab.cdp)]);
        return !h.timelinePillText.includes('0:00') && !g.timelinePillText.includes('0:00')
          ? { h, g }
          : null;
      },
      12000,
      'Live co-op ticks advancing past 0:00 under ~150 ms + jitter on Guest',
    );

    await clickButtonByPrefix(hostCdp, 'Pause');
    const pausedAfterJitter = await pollCoopCondition(
      async () => {
        const [h, g] = await Promise.all([readCoopHud(hostCdp), readCoopHud(guestTab.cdp)]);
        return h.matchState === 'paused' &&
          g.matchState === 'paused' &&
          h.timelinePillText === g.timelinePillText &&
          h.credits === g.credits
          ? { h, g }
          : null;
      },
      12000,
      'Host and Guest converging paused with identical clock & credits after ~150 ms + jitter',
    );

    await Promise.all([
      mouseMove(hostCdp, bpPt.x, bpPt.y),
      mouseMove(guestTab.cdp, bpPt.x, bpPt.y),
    ]);
    await waitFrames(hostCdp, 3);
    await waitFrames(guestTab.cdp, 3);
    const [hostInspectJitter, guestInspectJitter, jitterStats] = await Promise.all([
      readCoopHud(hostCdp),
      readCoopHud(guestTab.cdp),
      readWebSocketJitterStats(guestTab.cdp),
    ]);
    lastJitterStats = jitterStats;
    check(
      jitterStats !== null && jitterStats.delayedRx >= 10 && jitterStats.delayedTx >= 1,
      `Expected bad-internet check to delay live room WS frames (~150 ms + jitter), got stats=${JSON.stringify(jitterStats)}`,
    );
    check(
      hostInspectJitter.inspectorVisible &&
        hostInspectJitter.inspectorTitle === 'Wall' &&
        guestInspectJitter.inspectorVisible &&
        guestInspectJitter.inspectorTitle === 'Wall' &&
        !pausedAfterJitter.h.alertVisible &&
        !pausedAfterJitter.g.alertVisible &&
        pausedAfterJitter.h.errText === '' &&
        pausedAfterJitter.g.errText === '' &&
        pausedAfterJitter.h.rosterChips.length === 2 &&
        pausedAfterJitter.h.rosterChips.every((c) => c.connected === 'true'),
      `Expected Guest live Wall placement & lockstep sync under ~150 ms + jitter with 0 desyncs/errors, got hInsp="${hostInspectJitter.inspectorTitle}" gInsp="${guestInspectJitter.inspectorTitle}" hAlert=${pausedAfterJitter.h.alertVisible} gAlert=${pausedAfterJitter.g.alertVisible} hErr="${pausedAfterJitter.h.errText}" gErr="${pausedAfterJitter.g.errText}"`,
    );

    await clearBadInternetConditions(guestTab.cdp);
    await sleep(160);

    // 4c. Export .swmr replay after P2P lockstep + jitter + rewind, test live P2P -> WS fallback on Guest,
    //     and verify exported .swmr header & lossless local import on Guest before closing Guest tab!
    await setMenuPopover(hostCdp, true);
    await evalJs(
      hostCdp,
      `(() => {
        window.__pfCapturedSwmrBlob = null;
        if (!window.__pfOrigCreateObjectURL) {
          window.__pfOrigCreateObjectURL = URL.createObjectURL.bind(URL);
        }
        URL.createObjectURL = (blob) => {
          window.__pfCapturedSwmrBlob = blob;
          return window.__pfOrigCreateObjectURL(blob);
        };
      })()`,
    );
    await clickButtonByPrefix(hostCdp, 'Export Replay', '#pf-player-menu');
    const capturedSwmr = await pollUntil(
      async () =>
        await evalJs(
          hostCdp,
          `(async () => {
            const blob = window.__pfCapturedSwmrBlob;
            if (!(blob instanceof Blob) || blob.size < 64) return null;
            const bytes = new Uint8Array(await blob.arrayBuffer());
            const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
            return { size: bytes.byteLength, magic };
          })()`,
        ),
      { timeoutMs: 8000, intervalMs: 60, throwOnTimeout: false },
    );
    check(
      capturedSwmr !== null && capturedSwmr.magic === 'SWMR' && capturedSwmr.size >= 100,
      `Expected P2P Co-op .swmr replay export to emit valid SWMR binary (>=100 B), got ${JSON.stringify(capturedSwmr)}`,
    );
    await setMenuPopover(hostCdp, false);

    // Live WS fallback: Guest disables Direct P2P in Game Menu -> BOTH Host and Guest fall back to RELAY cleanly
    await setMenuPopover(guestTab.cdp, true);
    await evalJs(
      guestTab.cdp,
      `(() => {
        const el = document.getElementById('pf-coop-p2p-check');
        if (el instanceof HTMLInputElement && el.checked) el.click();
      })()`,
    );
    const pfFallback = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readP2pUi(hostCdp), readP2pUi(guestTab.cdp)]);
        return h.rosterTransport === 'relay' && g.rosterTransport === 'relay' ? { h, g } : null;
      },
      { timeoutMs: 8000, intervalMs: 80, throwOnTimeout: false },
    );
    check(
      pfFallback !== null &&
        pfFallback.h.rosterBadgeText === 'RELAY' &&
        pfFallback.g.rosterBadgeText === 'RELAY',
      `Expected live P2P disable on Guest to fall back both Host & Guest to RELAY, got ${JSON.stringify(pfFallback)}`,
    );
    await setMenuPopover(guestTab.cdp, false);
    await Promise.all([
      evalJs(hostCdp, `window.localStorage.removeItem('pylonfall.net.p2p')`),
      evalJs(guestTab.cdp, `window.localStorage.removeItem('pylonfall.net.p2p')`),
      evalJs(specTab.cdp, `window.localStorage.removeItem('pylonfall.net.p2p')`),
    ]);

    // 5. Guest tab closes -> named Safe-Spot disconnect banner + Offline roster chip -> Host clicks Dismiss -> Host Reset (New Seed) keeps Co-op Room & Spectator intact on Branch #2
    await guestTab.close();
    guestTab = null;

    const safeSpotHost = await pollCoopCondition(
      async () => {
        const h = await readCoopHud(hostCdp);
        return h.alertVisible && h.alertTone === 'warn' ? h : null;
      },
      12000,
      'Named disconnect Safe-Spot banner on Host',
    );
    const lyraChipAfterClose = safeSpotHost.rosterChips.find((c) => c.text.includes('Lyra'));
    check(
      safeSpotHost.alertText.includes('Lyra disconnected at') &&
        safeSpotHost.alertText.includes('Safe-Spot') &&
        safeSpotHost.alertButtons.includes('Dismiss') &&
        lyraChipAfterClose?.connected === 'false' &&
        lyraChipAfterClose?.text.includes('Offline'),
      `Expected named Safe-Spot banner with Dismiss & Offline roster chip for Lyra, got alert="${safeSpotHost.alertText}" btns=${JSON.stringify(safeSpotHost.alertButtons)} chip=${JSON.stringify(lyraChipAfterClose)}`,
    );

    await clickButtonByPrefix(hostCdp, 'Dismiss', '.pf-coop-alert-bar');
    await pollCoopCondition(
      async () => (!(await readCoopHud(hostCdp)).alertVisible ? true : null),
      12000,
      'Safe-Spot banner dismissal on Host',
    );

    // Host clicks New Seed inside Menu -> atomic WS_C2S_HOST_RESET / WS_S2C_ROOM_RESET (Branch #2, 0:00, paused, still in Co-op!)
    await setMenuPopover(hostCdp, true);
    await clickButtonByPrefix(hostCdp, 'New Seed', '#pf-player-menu');
    const resetTabs = await pollCoopCondition(
      async () => {
        const [h, s] = await Promise.all([
          readCoopHud(hostCdp),
          readCoopHud(specTab.cdp),
        ]);
        return h.timelinePillText.includes('0:00 · Branch #2') &&
          s.timelinePillText.includes('0:00 · Branch #2') &&
          h.rosterVisible &&
          s.rosterVisible
          ? { h, s }
          : null;
      },
      12000,
      'Atomic Host Reset to Branch #2 across Host and Spectator',
    );
    check(
      resetTabs.h.matchState === 'paused' &&
        resetTabs.h.errText === '' &&
        resetTabs.s.errText === '' &&
        resetTabs.s.pauseBtnText === 'Spectating',
      `Expected Host Reset to keep Host & Spectator connected in Co-op on Branch #2 paused without errors, got hState="${resetTabs.h.matchState}" hErr="${resetTabs.h.errText}" sErr="${resetTabs.s.errText}" sPause="${resetTabs.s.pauseBtnText}"`,
    );
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  } finally {
    if (failures.length > 0) {
      reproDumpPath = await dumpCoopReproBundleOnFailure({
        appName: 'pylonfall',
        scenario: 'coop-multitab-jitter',
        roomId,
        url,
        failures,
        extraContext: { jitterStats: lastJitterStats },
      });
    }
    if (guestTab !== null) {
      await clearBadInternetConditions(guestTab.cdp);
      await evalJs(guestTab.cdp, `window.localStorage.removeItem('pylonfall.net.p2p')`).catch(() => {});
    }
    await evalJs(hostCdp, `window.localStorage.removeItem('pylonfall.net.p2p')`).catch(() => {});
    if (specTab !== null) {
      await evalJs(specTab.cdp, `window.localStorage.removeItem('pylonfall.net.p2p')`).catch(() => {});
    }
    await guestTab?.close();
    await specTab?.close();
  }

  return {
    name: 'Multi-Tab Co-op Lockstep+P2P (4P/5P Clamp, Spectator, Paused Blueprints, Rewind, .swmr, WS Fallback & Host Reset)',
    failures,
    ...(reproDumpPath !== null ? { reproDumpPath } : {}),
  };
}
