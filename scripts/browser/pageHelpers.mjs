import { CdpSession, pollUntil } from './cdpHarness.mjs';
import { decodePng } from './pngPixels.mjs';

export const PINNED_VERIFY_SEED = '1337';

export function withPinnedSeed(rawUrl, seed = PINNED_VERIFY_SEED) {
  const parsed = new URL(rawUrl);
  if (!parsed.searchParams.has('seed')) {
    parsed.searchParams.set('seed', seed);
  }
  return parsed.toString();
}

export function parseCliUrl(argv) {
  let externalUrl = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) {
      externalUrl = argv[i + 1];
      i++;
    }
  }
  return externalUrl;
}

export function reportScenarioFailures(failures) {
  for (const f of failures) {
    console.error(`   - ${f}`);
  }
  return failures.length;
}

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

export async function openCdpTab(
  debugPort,
  url,
  {
    readyExpression = null,
    readyTimeoutMs = 12_000,
    monitorNetwork = false,
    ignoreFailedResponse = null,
  } = {},
) {
  const res = await fetch(
    `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`,
    { method: 'PUT' },
  );
  if (!res.ok) {
    throw new Error(`Failed to open CDP tab for ${url}: HTTP ${res.status}`);
  }
  const created = await res.json();
  const cdp = new CdpSession(created.webSocketDebuggerUrl);
  try {
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    const pageErrors = [];
    const failedResponses = [];
    cdp.on('Runtime.exceptionThrown', (evt) => {
      pageErrors.push(
        evt.exceptionDetails?.exception?.description ??
          evt.exceptionDetails?.text ??
          'exception',
      );
    });
    if (monitorNetwork) {
      await cdp.send('Network.enable');
      cdp.on('Runtime.consoleAPICalled', (evt) => {
        if (evt.type === 'error') {
          pageErrors.push(
            (evt.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '),
          );
        }
      });
      cdp.on('Network.responseReceived', (evt) => {
        const status = evt.response?.status ?? 0;
        const respUrl = evt.response?.url ?? '';
        if (
          status >= 400 &&
          !(typeof ignoreFailedResponse === 'function' && ignoreFailedResponse(respUrl, status))
        ) {
          failedResponses.push(`${status} ${respUrl}`);
        }
      });
    }
    if (typeof readyExpression === 'string' && readyExpression.length > 0) {
      await pollUntil(
        () => evalJs(cdp, readyExpression),
        { timeoutMs: readyTimeoutMs, description: `${readyExpression} on ${url}` },
      );
    }
    return { cdp, targetId: created.id, pageErrors, failedResponses };
  } catch (err) {
    cdp.close();
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${created.id}`).catch(() => {});
    throw err;
  }
}

export async function closeCdpTab(debugPort, tab) {
  if (!tab) return;
  tab.cdp?.close();
  if (tab.targetId) {
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${tab.targetId}`).catch(() => {});
  }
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

export async function setViewport(
  cdp,
  { width, height, dpr = 1, mobile = false, screenOrientation = undefined },
) {
  const params = {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile,
  };
  if (screenOrientation) {
    params.screenOrientation = screenOrientation;
  }
  await cdp.send('Emulation.setDeviceMetricsOverride', params);
}

export async function mouseMove(cdp, x, y, buttons = 0) {
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
    button: buttons === 1 ? 'left' : buttons === 2 ? 'right' : 'none',
    buttons,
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
    key,
    code,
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
      key,
      code,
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

export async function probeAudioSignal(
  cdp,
  probeGlobalName,
  { waitForRunning = true, preDelayMs = 0 } = {},
) {
  return await evalJs(
    cdp,
    `(async () => {
      if (${Number(preDelayMs)} > 0) {
        await new Promise((r) => setTimeout(r, ${Number(preDelayMs)}));
      }
      const probe = window[${JSON.stringify(probeGlobalName)}];
      if (!probe) return { available: false, state: '', triggered: false, peak: 0 };
      if (${Boolean(waitForRunning)}) {
        const stateDeadline = performance.now() + 1000;
        while (probe.getState() !== 'running' && performance.now() < stateDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      let triggered = false;
      let peak = 0;
      for (let attempt = 0; attempt < 3 && peak <= 0.001; attempt++) {
        triggered = probe.triggerProbeCue() || triggered;
        const winDeadline = performance.now() + 180;
        while (performance.now() < winDeadline) {
          peak = Math.max(peak, probe.samplePeak());
          if (peak > 0.001) break;
          await new Promise((r) => setTimeout(r, 8));
        }
      }
      return {
        available: true,
        state: probe.getState(),
        triggered,
        peak,
      };
    })()`,
  );
}

export async function probeAudioMuted(cdp, probeGlobalName, storageKey) {
  return await evalJs(
    cdp,
    `(async () => {
      const probe = window[${JSON.stringify(probeGlobalName)}];
      const decayDeadline = performance.now() + 900;
      let quietStreak = 0;
      while (probe && quietStreak < 6 && performance.now() < decayDeadline) {
        if (probe.samplePeak() <= 0.0005) {
          quietStreak++;
        } else {
          quietStreak = 0;
        }
        if (quietStreak < 6) {
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      const blocked = probe ? probe.triggerProbeCue() : false;
      let peakMuted = probe ? probe.samplePeak() : -1;
      for (let i = 0; i < 5 && probe; i++) {
        await new Promise((r) => setTimeout(r, 10));
        peakMuted = Math.max(peakMuted, probe.samplePeak());
      }
      const stored = window.localStorage.getItem(${JSON.stringify(storageKey)});
      return { blocked, peakMuted, stored };
    })()`,
  );
}

export async function withBlockedClipboard(cdp, action) {
  await evalJs(
    cdp,
    `(() => {
      window.__ironstepOrigClipboard = navigator.clipboard;
      window.__ironstepOrigExecCommand = document.execCommand;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new Error('blocked')) },
      });
      document.execCommand = () => false;
    })()`,
  );
  try {
    return await action();
  } finally {
    await evalJs(
      cdp,
      `(() => {
        if ('__ironstepOrigClipboard' in window) {
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: window.__ironstepOrigClipboard,
          });
          delete window.__ironstepOrigClipboard;
        }
        if ('__ironstepOrigExecCommand' in window) {
          document.execCommand = window.__ironstepOrigExecCommand;
          delete window.__ironstepOrigExecCommand;
        }
      })()`,
    );
  }
}

export async function dispatchVisibilityHidden(cdp) {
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
}
