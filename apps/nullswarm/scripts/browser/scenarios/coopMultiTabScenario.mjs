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
  clickButtonByPrefix,
  clickSelectorTrusted,
  evalJs,
  holdKey,
  pressKey,
  readHud,
  setViewport,
  waitForOverlaySettled,
  waitForReady,
  waitFrames,
} from '../pageHelpers.mjs';

export async function runCoopMultiTabScenario(hostCdp, chrome, url, attachCdpMonitors) {
  const width = 1280;
  const height = 720;
  const roomId = `ns-cdp-${Date.now().toString(36).slice(-6)}`;
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  let guestTab = null;
  let reproDumpPath = null;
  let lastJitterStats = null;

  try {
    await setViewport(hostCdp, { width, height, dpr: 1, mobile: false });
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
    await setViewport(guestTab.cdp, { width, height, dpr: 1, mobile: false });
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

    // Opt-in Direct P2P (Low Ping) verification: verify default-off + peer-IP notice + RELAY badge,
    // then enable on both Host & Guest in Waiting Room and confirm live Chromium RTCDataChannel upgrade -> P2P!
    const readP2pUi = async (cdp) =>
      await evalJs(
        cdp,
        `(() => {
          const lobbyToggle = document.getElementById('ns-lobby-p2p-toggle');
          const lobbyNote = document.getElementById('ns-lobby-p2p-note')?.textContent?.trim() ?? '';
          const lobbyPill = document.querySelector('.ns-lobby-p2p-row .ns-p2p-pill');
          const coopToggle = document.getElementById('ns-coop-p2p-toggle');
          const hudBadge = document.querySelector('.ns-net-badge');
          return {
            lobbyChecked: lobbyToggle instanceof HTMLInputElement ? lobbyToggle.checked : null,
            coopChecked: coopToggle instanceof HTMLInputElement ? coopToggle.checked : null,
            lobbyNote,
            lobbyTransport: lobbyPill?.getAttribute('data-transport') ?? '',
            lobbyPillText: lobbyPill?.textContent?.trim() ?? '',
            hudVisible: hudBadge instanceof HTMLElement ? !hudBadge.hidden : false,
            hudTransport: hudBadge?.getAttribute('data-transport') ?? '',
            hudText: hudBadge?.textContent?.trim() ?? '',
          };
        })()`,
      );

    const [hostP2pInit, guestP2pInit] = await Promise.all([
      readP2pUi(hostCdp),
      readP2pUi(guestTab.cdp),
    ]);
    check(
      hostP2pInit.lobbyChecked === false &&
        guestP2pInit.lobbyChecked === false &&
        hostP2pInit.lobbyNote.includes('IP') &&
        hostP2pInit.hudVisible &&
        hostP2pInit.hudTransport === 'relay' &&
        hostP2pInit.hudText === 'RELAY' &&
        guestP2pInit.hudTransport === 'relay',
      `Expected Direct P2P off by default with peer-IP notice & RELAY HUD badge, got host=${JSON.stringify(hostP2pInit)} guest=${JSON.stringify(guestP2pInit)}`,
    );

    await clickSelectorTrusted(hostCdp, '#ns-lobby-p2p-toggle');
    await clickSelectorTrusted(guestTab.cdp, '#ns-lobby-p2p-toggle');
    const p2pConnected = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readP2pUi(hostCdp), readP2pUi(guestTab.cdp)]);
        return h.lobbyChecked === true &&
          g.lobbyChecked === true &&
          h.lobbyTransport === 'p2p' &&
          g.lobbyTransport === 'p2p' &&
          h.hudTransport === 'p2p' &&
          g.hudTransport === 'p2p'
          ? { h, g }
          : null;
      },
      {
        timeoutMs: 12000,
        intervalMs: 80,
        description: '2-tab Chromium WebRTC DataChannel P2P upgrade in Null Swarm Waiting Room',
        throwOnTimeout: false,
      },
    );
    const [hostP2pAfter, guestP2pAfter] = await Promise.all([
      readP2pUi(hostCdp),
      readP2pUi(guestTab.cdp),
    ]);
    check(
      p2pConnected !== null &&
        hostP2pAfter.hudText === 'P2P' &&
        guestP2pAfter.hudText === 'P2P' &&
        hostP2pAfter.coopChecked === true &&
        guestP2pAfter.coopChecked === true,
      `Expected live 2-tab Chromium RTCDataChannel upgrade to P2P on both tabs, got host=${JSON.stringify(hostP2pAfter)} guest=${JSON.stringify(guestP2pAfter)}`,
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
      ['s', 'KeyS', 'w', 'KeyW', 1100],
      ['d', 'KeyD', 'a', 'KeyA', 3000],
      ['a', 'KeyA', 'd', 'KeyD', 3000],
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
    lastJitterStats = nsJitterStats;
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

    // Export & headlessly verify room .nswm replay after P2P combat + Smart System Rollback
    await clickSelectorTrusted(hostCdp, 'button.ns-btn-menu');
    await waitForOverlaySettled(hostCdp, 'dialog.ns-pause-dialog', true);
    await clickButtonByPrefix(hostCdp, 'Scorecard', 'dialog.ns-pause-dialog');
    await waitForOverlaySettled(hostCdp, 'dialog.ns-scorecard-dialog', true);
    await evalJs(
      hostCdp,
      `(() => {
        window.__nsCapturedCoopNswmBlob = null;
        if (!window.__nsOrigCreateObjectURL) {
          window.__nsOrigCreateObjectURL = URL.createObjectURL.bind(URL);
        }
        URL.createObjectURL = (blob) => {
          window.__nsCapturedCoopNswmBlob = blob;
          return window.__nsOrigCreateObjectURL(blob);
        };
      })()`,
    );
    await clickButtonByPrefix(hostCdp, 'Export .nswm', 'dialog.ns-scorecard-dialog');
    const coopExported = await pollUntil(
      async () => {
        const h = await readHud(hostCdp);
        return h.scorecardReplayStatus.includes('Exported room .nswm') ? h : null;
      },
      { timeoutMs: 8000, intervalMs: 60, throwOnTimeout: false },
    );
    check(
      coopExported !== null,
      `Expected P2P co-op Export .nswm to succeed, got "${(await readHud(hostCdp)).scorecardReplayStatus}"`,
    );
    if (coopExported !== null) {
      await evalJs(
        hostCdp,
        `(async () => {
          const blob = window.__nsCapturedCoopNswmBlob;
          const fileInput = document.querySelector('dialog.ns-scorecard-dialog input[type="file"]');
          if (!(blob instanceof Blob) || !(fileInput instanceof HTMLInputElement)) {
            throw new Error('Missing exported co-op .nswm blob or file input');
          }
          const buf = await blob.arrayBuffer();
          const file = new File([buf], 'coop-p2p.nswm', { type: 'application/octet-stream' });
          const dt = new DataTransfer();
          dt.items.add(file);
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        })()`,
      );
      const coopVerified = await pollUntil(
        async () => {
          const h = await readHud(hostCdp);
          return h.scorecardReplayStatus.includes('VERIFIED coop-p2p.nswm') ? h : null;
        },
        { timeoutMs: 8000, intervalMs: 60, throwOnTimeout: false },
      );
      check(
        coopVerified !== null && coopVerified.scorecardReplayTone === 'ok',
        `Expected P2P co-op .nswm replay to verify bit-identically, got "${(await readHud(hostCdp)).scorecardReplayStatus}"`,
      );
    }
    await clickButtonByPrefix(hostCdp, 'Resume', 'dialog.ns-scorecard-dialog');
    await waitForOverlaySettled(hostCdp, 'dialog.ns-scorecard-dialog', false);

    // Live WS fallback verification: Guest disables Direct P2P in Pause Co-op panel -> BOTH tabs fall back to RELAY cleanly
    await clickSelectorTrusted(guestTab.cdp, 'button.ns-btn-menu');
    await waitForOverlaySettled(guestTab.cdp, 'dialog.ns-pause-dialog', true);
    await evalJs(
      guestTab.cdp,
      `(() => {
        const det = document.querySelector('details.ns-coop-panel');
        if (det instanceof HTMLDetailsElement) det.open = true;
      })()`,
    );
    await clickSelectorTrusted(guestTab.cdp, '#ns-coop-p2p-toggle');
    const p2pFallback = await pollUntil(
      async () => {
        const [h, g] = await Promise.all([readP2pUi(hostCdp), readP2pUi(guestTab.cdp)]);
        return g.coopChecked === false &&
          h.hudTransport === 'relay' &&
          g.hudTransport === 'relay'
          ? { h, g }
          : null;
      },
      { timeoutMs: 8000, intervalMs: 80, throwOnTimeout: false },
    );
    check(
      p2pFallback !== null &&
        p2pFallback.h.hudText === 'RELAY' &&
        p2pFallback.g.hudText === 'RELAY',
      `Expected live P2P disable on Guest to fall back both tabs cleanly to RELAY, got ${JSON.stringify(p2pFallback)}`,
    );
    await clickButtonByPrefix(guestTab.cdp, 'Resume', 'dialog.ns-pause-dialog');
    await waitForOverlaySettled(guestTab.cdp, 'dialog.ns-pause-dialog', false);
    await Promise.all([
      evalJs(hostCdp, `window.localStorage.removeItem('nullswarm.net.p2p')`),
      evalJs(guestTab.cdp, `window.localStorage.removeItem('nullswarm.net.p2p')`),
    ]);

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
    if (failures.length > 0) {
      reproDumpPath = await dumpCoopReproBundleOnFailure({
        appName: 'nullswarm',
        scenario: 'coop-multitab-jitter',
        roomId,
        url,
        failures,
        extraContext: { jitterStats: lastJitterStats },
      });
    }
    if (guestTab !== null) {
      await clearBadInternetConditions(guestTab.cdp);
      await evalJs(guestTab.cdp, `window.localStorage.removeItem('nullswarm.net.p2p')`).catch(() => {});
    }
    await evalJs(hostCdp, `window.localStorage.removeItem('nullswarm.net.p2p')`).catch(() => {});
    await guestTab?.close();
  }

  return {
    name: 'Multi-Tab 2P Co-op Rollback+P2P (opt-in RTCDataChannel, .nswm replay, WS fallback, ~150ms jitter & Safe-Spot)',
    failures,
    ...(reproDumpPath !== null ? { reproDumpPath } : {}),
  };
}
