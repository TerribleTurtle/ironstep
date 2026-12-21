import { pollUntil, sleep } from './cdpHarness.mjs';
import { decodePng } from './pixels.mjs';

export function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

export function parseIntLoose(raw) {
  const cleaned = String(raw ?? '0').replace(/[^0-9-]/g, '');
  return Number.parseInt(cleaned, 10) || 0;
}

export async function evalJs(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const desc =
      res.exceptionDetails.exception?.description ??
      res.exceptionDetails.text ??
      'Eval error';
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

export async function readHud(cdp) {
  return await evalJs(
    cdp,
    `(() => {
      const stats = {};
      for (const s of document.querySelectorAll('.ns-stat')) {
        const lbl = s.querySelector('.ns-stat-label')?.textContent?.trim() ?? '';
        const val = s.querySelector('.ns-stat-value')?.textContent?.trim() ?? '';
        if (lbl) stats[lbl] = val;
      }
      const stage = document.querySelector('.ns-stage');
      const canvas = stage?.querySelector('canvas');
      const topbar = document.querySelector('.ns-topbar');
      const rebootBtn = document.querySelector('button.ns-btn-reboot');
      const pauseBtn = document.querySelector('button.ns-btn-pause');
      const muteBtn = document.querySelector('button.ns-btn-mute');
      const shakeBtn = document.querySelector('button.ns-btn-shake');
      const xpBar = document.getElementById('ns-xp-progress');
      const soloDialog = document.querySelector('dialog.ns-draft-dialog');
      const coopStrip = document.querySelector('.ns-draft-strip');
      const scorecard = document.querySelector('dialog.ns-scorecard-dialog');
      const scorecardStats = {};
      if (scorecard) {
        for (const row of scorecard.querySelectorAll('.ns-scorecard-stat')) {
          const dt = row.querySelector('dt')?.textContent?.trim() ?? '';
          const dd = row.querySelector('dd')?.textContent?.trim() ?? '';
          if (dt) scorecardStats[dt] = dd;
        }
      }
      const replayStatusEl = scorecard?.querySelector('.ns-scorecard-replay-status');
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
      return {
        backend: stage?.getAttribute('data-backend') ?? '',
        matchState: topbar?.getAttribute('data-match-state') ?? '',
        clock: stats['TIME'] ?? '',
        surge: stats['SURGE'] ?? '',
        hp: stats['HP'] ?? '',
        kills: Number.parseInt((stats['KILLS'] ?? '0').replace(/[^0-9]/g, ''), 10) || 0,
        level: Number.parseInt((stats['LVL'] ?? '1').replace(/[^0-9]/g, ''), 10) || 1,
        arsenal: stats['MODS'] ?? '',
        xpValue: xpBar instanceof HTMLProgressElement ? xpBar.value : 0,
        xpMax: xpBar instanceof HTMLProgressElement ? xpBar.max : 0,
        rebootText: (rebootBtn?.textContent ?? '').trim(),
        rebootDisabled: rebootBtn instanceof HTMLButtonElement ? rebootBtn.disabled : false,
        pauseText: (pauseBtn?.textContent ?? '').trim(),
        pauseHasAriaPressed: pauseBtn ? pauseBtn.hasAttribute('aria-pressed') : false,
        mutePressed: muteBtn?.getAttribute('aria-pressed') === 'true',
        shakePressed: shakeBtn?.getAttribute('aria-pressed') === 'true',
        roomInfo: document.querySelector('.ns-room-info')?.textContent?.trim() ?? '',
        statusLive: document.querySelector('.ns-status-live')?.textContent?.trim() ?? '',
        safeSpotVisible: safeSpotBtn instanceof HTMLElement ? !safeSpotBtn.hidden : false,
        safeSpotText: (safeSpotBtn?.textContent ?? '').trim(),
        soloDraftOpen: soloDialog instanceof HTMLDialogElement ? soloDialog.open : false,
        coopDraftVisible: coopStrip instanceof HTMLElement ? !coopStrip.hidden : false,
        scorecardOpen: scorecard instanceof HTMLDialogElement ? scorecard.open : false,
        scorecardOutcome: scorecard?.getAttribute('data-outcome') ?? '',
        scorecardTitle: scorecard?.querySelector('.ns-scorecard-title')?.textContent?.trim() ?? '',
        scorecardStats,
        scorecardReplayStatus:
          replayStatusEl instanceof HTMLElement && !replayStatusEl.hidden
            ? (replayStatusEl.textContent ?? '').trim()
            : '',
        scorecardReplayTone: replayStatusEl?.getAttribute('data-tone') ?? '',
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
      const btn = Array.from(root.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').trim().startsWith(${JSON.stringify(prefix)}),
      );
      if (!btn) return false;
      btn.click();
      return true;
    })()`,
  );
  if (!clicked) {
    throw new Error(
      `Button starting with "${prefix}" not found${scopeSelector ? ` in "${scopeSelector}"` : ''}`,
    );
  }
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
    key,
    code,
  });
  await sleep(durationMs);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key,
    code,
  });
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
