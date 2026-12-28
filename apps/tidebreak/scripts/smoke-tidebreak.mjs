import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  CdpSession,
  getFreePort,
  pollUntil,
  startHeadlessChrome,
  waitForHttp,
} from '../../../scripts/browser/cdpHarness.mjs';
import { decodePng } from '../../../scripts/browser/pngPixels.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const DIST_INDEX = path.join(APP_ROOT, 'dist', 'index.html');
const DIST_WASM = path.join(APP_ROOT, 'dist', 'tidebreak_sim.wasm');
const SERVER_ENTRY = path.join(APP_ROOT, 'server', 'index.ts');

async function evalJson(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    throw new Error(
      `Browser eval error: ${res.exceptionDetails.text ?? 'unknown'} (${res.exceptionDetails.exception?.description ?? ''})`,
    );
  }
  return res.result?.value;
}

async function openTab(debugPort, url) {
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
    await cdp.send('Network.enable');
    const pageErrors = [];
    const failedResponses = [];
    cdp.on('Runtime.exceptionThrown', (evt) => {
      pageErrors.push(
        evt.exceptionDetails?.exception?.description ??
          evt.exceptionDetails?.text ??
          'exception',
      );
    });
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
      if (status >= 400 && !respUrl.endsWith('/tidebreak_sim.wasm')) {
        failedResponses.push(`${status} ${respUrl}`);
      }
    });
    await pollUntil(
      () => evalJson(cdp, 'Boolean(window.__TIDEBREAK__)'),
      { timeoutMs: 12_000, description: `window.__TIDEBREAK__ on ${url}` },
    );
    return { cdp, targetId: created.id, pageErrors, failedResponses };
  } catch (err) {
    cdp.close();
    await fetch(`http://127.0.0.1:${debugPort}/json/close/${created.id}`).catch(() => {});
    throw err;
  }
}

async function closeTab(debugPort, tab) {
  tab.cdp.close();
  await fetch(`http://127.0.0.1:${debugPort}/json/close/${tab.targetId}`).catch(() => {});
}

async function stopChildProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.off('close', onClose);
      resolveExit();
    }, 3000);
    timer.unref();
    const onClose = () => {
      clearTimeout(timer);
      resolveExit();
    };
    child.once('close', onClose);
  });
  child.kill();
  await exited;
}

async function runSoloAndAudioSmoke(debugPort, origin, expectWasm) {
  const tab = await openTab(debugPort, `${origin}/?engine=wasm&units=50000&seed=1337`);
  try {
    const s0 = await pollUntil(
      async () => {
        const s = await evalJson(tab.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s.tick >= 8 && s.totalUnits >= 40_000 && s.renderedFrame ? s : null;
      },
      {
        timeoutMs: 15_000,
        description: 'solo 50k ticks & PixiJS frame',
        describeFailure: async () => {
          const snap = await evalJson(tab.cdp, 'window.__TIDEBREAK__.getSnapshot()').catch(() => null);
          return `snap=${JSON.stringify(snap)} pageErrors=${JSON.stringify(tab.pageErrors)} net=${JSON.stringify(tab.failedResponses)}`;
        },
      },
    );
    if (expectWasm && s0.runtimeEngine !== 'wasm') {
      throw new Error(`Expected wasm runtimeEngine in solo check, got ${String(s0.runtimeEngine)}`);
    }

    // Real user click gesture to unlock Web Audio + verify digital signal peak (unmuted -> muted -> unmuted)
    await tab.cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: 420,
      y: 360,
      button: 'left',
      clickCount: 1,
    });
    await tab.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: 420,
      y: 360,
      button: 'left',
      clickCount: 1,
    });

    await evalJson(tab.cdp, 'window.__TIDEBREAK__.setMuted(false); window.__TIDEBREAK__.unlockAudio();');
    const unmutedPeak = await pollUntil(
      async () => {
        await evalJson(tab.cdp, 'window.__TIDEBREAK__.playCue("hive_destroyed")');
        const p = await evalJson(tab.cdp, 'window.__TIDEBREAK__.getAudioPeak()');
        return p > 0.001 ? p : null;
      },
      { timeoutMs: 4000, intervalMs: 80, description: 'unmuted audio digital peak > 0.001' },
    );
    await evalJson(tab.cdp, 'window.__TIDEBREAK__.setMuted(true)');
    const blockedWhileMuted = await evalJson(
      tab.cdp,
      'window.__TIDEBREAK__.playCue("hive_destroyed")',
    );
    if (blockedWhileMuted !== false) {
      throw new Error(`Expected playCue() to return false while muted, got ${String(blockedWhileMuted)}`);
    }
    const mutedPeak = await pollUntil(
      async () => {
        const p = await evalJson(tab.cdp, 'window.__TIDEBREAK__.getAudioPeak()');
        return p < 0.0005 ? p : null;
      },
      { timeoutMs: 3000, intervalMs: 80, description: 'muted audio digital silence (< 0.0005)' },
    );
    await evalJson(tab.cdp, 'window.__TIDEBREAK__.setMuted(false)');
    const restoredPeak = await pollUntil(
      async () => {
        await evalJson(tab.cdp, 'window.__TIDEBREAK__.playCue("core_breach")');
        const p = await evalJson(tab.cdp, 'window.__TIDEBREAK__.getAudioPeak()');
        return p > 0.001 ? p : null;
      },
      { timeoutMs: 3000, intervalMs: 80, description: 'unmuted audio digital peak restored (> 0.001)' },
    );

    // Paint walls & move beacon via handle and confirm sim + HUD reflect changes
    const prevWalls = s0.wallCount;
    await evalJson(tab.cdp, 'window.__TIDEBREAK__.sendAction("wall", 230, 230, 3)');
    await evalJson(tab.cdp, 'window.__TIDEBREAK__.sendAction("beacon", 295, 225)');
    const afterCmd = await pollUntil(
      async () => {
        const s = await evalJson(tab.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s.wallCount > prevWalls && s.beaconX === 295 && s.beaconY === 225 ? s : null;
      },
      { timeoutMs: 6000, description: 'solo wall paint and beacon command applied' },
    );

    const hudText = await evalJson(tab.cdp, 'document.querySelector(".tb-drawer")?.textContent ?? ""');
    if (!hudText.includes('Step ms') || !hudText.includes('Digest Root')) {
      throw new Error(`Breaking-Point HUD missing expected metrics: ${hudText.slice(0, 120)}`);
    }

    // Verify 50k ParticleContainer units actually upload & render bright cyan/rose pixels on the arena
    const shot = await tab.cdp.send('Page.captureScreenshot', { format: 'png' });
    const png = decodePng(Buffer.from(shot.data, 'base64'));
    let cyanUnitPx = 0;
    let roseUnitPx = 0;
    const x0 = Math.floor(png.width * 0.15);
    const x1 = Math.floor(png.width * 0.72);
    const y0 = Math.floor(png.height * 0.12);
    const y1 = Math.floor(png.height * 0.92);
    for (let y = y0; y < y1; y += 2) {
      for (let x = x0; x < x1; x += 2) {
        const idx = (y * png.width + x) * 4;
        const r = png.rgba[idx];
        const g = png.rgba[idx + 1];
        const b = png.rgba[idx + 2];
        if (b >= 140 && g >= 120 && r < 110) cyanUnitPx += 1;
        else if (r >= 150 && b >= 70 && g < 130) roseUnitPx += 1;
      }
    }
    if (cyanUnitPx < 250 || roseUnitPx < 250) {
      throw new Error(
        `Rendered arena missing swarm unit pixels (cyan=${cyanUnitPx}, rose=${roseUnitPx}; expected >=250 each)`,
      );
    }

    if (tab.pageErrors.length > 0 || tab.failedResponses.length > 0) {
      throw new Error(
        `Solo smoke errors: page=${tab.pageErrors.join('; ')} net=${tab.failedResponses.join('; ')}`,
      );
    }

    console.log(
      `[tidebreak-smoke] PASS solo engine=${afterCmd.runtimeEngine} units=${afterCmd.totalUnits} walls=${prevWalls}->${afterCmd.wallCount} audioPeak=${unmutedPeak.toFixed(3)}/muted=${mutedPeak.toFixed(5)}/restored=${restoredPeak.toFixed(3)}`,
    );
  } finally {
    await closeTab(debugPort, tab);
  }
}

async function runMixedTwoTabCoopSmoke(debugPort, origin, expectWasm) {
  const roomId = `smoke-mixed-${Date.now().toString(36).slice(-6)}`;
  const t1 = await openTab(
    debugPort,
    `${origin}/?mode=coop&room=${roomId}&engine=wasm&units=50000&lz4=1&net=lan&seed=4242&name=WasmHost`,
  );
  let t2 = null;
  try {
    // 1. Tab 1 (Rust/WASM when built) + Tab 2 (Pure TS) connect to the same 50,000-unit /node room,
    //    issue wall paints + beacons, and corroborate a 2-peer raw snapshotSha256 consensus snapshot!
    const s1Ready = await pollUntil(
      async () => {
        const s = await evalJson(t1.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s.room?.phase === 'connected' && s.room?.slot === 1 && s.tick >= 6 ? s : null;
      },
      { timeoutMs: 18_000, intervalMs: 120, description: 'Tab 1 connected at 50k units' },
    );
    if (expectWasm && s1Ready.runtimeEngine !== 'wasm') {
      throw new Error(`Expected Tab 1 runtimeEngine="wasm", got ${String(s1Ready.runtimeEngine)}`);
    }

    t2 = await openTab(
      debugPort,
      `${origin}/?mode=coop&room=${roomId}&engine=js&units=50000&lz4=1&net=lan&seed=4242&name=JsGuest`,
    );
    const s2Ready = await pollUntil(
      async () => {
        const s = await evalJson(t2.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s.room?.phase === 'connected' && s.room?.slot === 2 && s.tick >= 10 ? s : null;
      },
      { timeoutMs: 20_000, intervalMs: 150, description: 'Tab 2 Pure-TS joined room' },
    );
    if (s2Ready.runtimeEngine !== 'js') {
      throw new Error(`Expected Tab 2 runtimeEngine="js", got ${String(s2Ready.runtimeEngine)}`);
    }

    await evalJson(t1.cdp, 'window.__TIDEBREAK__.sendAction("wall", 236, 236, 3)');
    await evalJson(t1.cdp, 'window.__TIDEBREAK__.sendAction("beacon", 288, 232)');
    await pollUntil(
      async () => {
        const s1 = await evalJson(t1.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        const s2 = await evalJson(t2.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s1.beaconX === 288 && s2.beaconX === 288 && s1.tick >= 16 && s2.tick >= 16
          ? { s1, s2 }
          : null;
      },
      { timeoutMs: 12_000, intervalMs: 120, description: 'Tab 1 + Tab 2 applied initial commands' },
    );

    const uploaded = await evalJson(t1.cdp, 'window.__TIDEBREAK__.uploadSnapshotNow()');
    if (!uploaded) {
      throw new Error('Tab 1 uploadSnapshotNow() returned false');
    }

    // Wait for 2-peer raw snapshotSha256 consensus (WASM upload corroborated by Pure-TS!) so LZ4 catch-up is live
    await pollUntil(
      async () => {
        const res = await fetch(`${origin}/api/rooms/${roomId}/catchup?snapshotCompression=lz4`);
        if (!res.ok) return false;
        const buf = new Uint8Array(await res.arrayBuffer());
        return buf.byteLength > 200_000;
      },
      { timeoutMs: 15_000, intervalMs: 200, description: '2-peer corroborated LZ4 snapshot in SQLite' },
    );

    // 2. Close Tab 2 and late-join a fresh Pure-TS tab over 4G impairment (10 Mbps · 60 ms RTT)
    await closeTab(debugPort, t2);
    t2 = await openTab(
      debugPort,
      `${origin}/?mode=coop&room=${roomId}&engine=js&units=50000&lz4=1&net=4g&seed=4242&name=JsLate4G`,
    );
    const s2Joined = await pollUntil(
      async () => {
        const s = await evalJson(t2.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s.room?.phase === 'connected' &&
          s.room?.slot >= 2 &&
          s.room?.hydratedSnapshotTick !== null &&
          s.catchup !== null &&
          s.tick > s.room.hydratedSnapshotTick
          ? s
          : null;
      },
      { timeoutMs: 25_000, intervalMs: 150, description: 'Tab 2 Pure-TS LZ4 late-join over 4G' },
    );

    if (s2Joined.runtimeEngine !== 'js') {
      throw new Error(`Expected Tab 2 runtimeEngine="js", got ${String(s2Joined.runtimeEngine)}`);
    }
    if (s2Joined.catchup.compression !== 'lz4') {
      throw new Error(`Expected Tab 2 LZ4 catch-up, got ${String(s2Joined.catchup.compression)}`);
    }
    if (s2Joined.catchup.snapshotWireBytes >= s2Joined.catchup.snapshotRawBytes) {
      throw new Error(
        `Expected LZ4 wire bytes < raw bytes (${s2Joined.catchup.snapshotWireBytes} >= ${s2Joined.catchup.snapshotRawBytes})`,
      );
    }

    // 3. Late-joiner (Pure TS) sends wall paint + beacon, both tabs advance live ticks, then pause on identical tick
    await evalJson(t2.cdp, 'window.__TIDEBREAK__.sendAction("wall", 272, 272, 3)');
    await evalJson(t2.cdp, 'window.__TIDEBREAK__.sendAction("beacon", 224, 280)');
    const targetTick = s2Joined.tick + 18;
    await pollUntil(
      async () => {
        const s1 = await evalJson(t1.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        const s2 = await evalJson(t2.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s1.tick >= targetTick &&
          s2.tick >= targetTick &&
          s1.beaconX === 224 &&
          s2.beaconX === 224
          ? { s1, s2 }
          : null;
      },
      { timeoutMs: 20_000, intervalMs: 150, description: 'both tabs advance >= 18 ticks with Tab 2 commands' },
    );

    await evalJson(t1.cdp, 'window.__TIDEBREAK__.setPaused(true)');
    const settled = await pollUntil(
      async () => {
        const s1 = await evalJson(t1.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        const s2 = await evalJson(t2.cdp, 'window.__TIDEBREAK__.getSnapshot()');
        return s1.paused && s2.paused && s1.tick === s2.tick && s1.digest !== null && s2.digest !== null
          ? { s1, s2 }
          : null;
      },
      { timeoutMs: 12_000, intervalMs: 120, description: 'both tabs paused on identical tick' },
    );

    const { s1, s2 } = settled;
    if (
      s1.digest.root !== s2.digest.root ||
      JSON.stringify(s1.digest.slots) !== JSON.stringify(s2.digest.slots)
    ) {
      throw new Error(
        `Mixed runtime StateDigest mismatch at tick ${s1.tick}: Tab1(${s1.runtimeEngine})=${JSON.stringify(s1.digest)} vs Tab2(${s2.runtimeEngine})=${JSON.stringify(s2.digest)}`,
      );
    }
    if (s1.room.desyncAlert !== null || s2.room.desyncAlert !== null) {
      throw new Error(
        `Unexpected desyncAlert: t1=${JSON.stringify(s1.room.desyncAlert)} t2=${JSON.stringify(s2.room.desyncAlert)}`,
      );
    }
    if (
      t1.pageErrors.length > 0 ||
      t2.pageErrors.length > 0 ||
      t1.failedResponses.length > 0 ||
      t2.failedResponses.length > 0
    ) {
      throw new Error(
        `Co-op smoke errors: t1=${t1.pageErrors.concat(t1.failedResponses).join('; ')} t2=${t2.pageErrors.concat(t2.failedResponses).join('; ')}`,
      );
    }

    const rawMb = (s2Joined.catchup.snapshotRawBytes / (1024 * 1024)).toFixed(2);
    const lz4Mb = (s2Joined.catchup.snapshotWireBytes / (1024 * 1024)).toFixed(2);
    const joinSec = (s2Joined.catchup.transferMs / 1000).toFixed(2);
    console.log(
      `[tidebreak-smoke] PASS 2-tab mixed co-op (${s1.runtimeEngine} + ${s2.runtimeEngine}) units=${s1.totalUnits} tick=${s1.tick} digest=0x${(s1.digest.root >>> 0).toString(16).padStart(8, '0')} catchup=LZ4 ${lz4Mb}/${rawMb}MiB in ${joinSec}s (4G)`,
    );
  } finally {
    await closeTab(debugPort, t1);
    if (t2 !== null) await closeTab(debugPort, t2);
  }
}

async function main() {
  if (!existsSync(DIST_INDEX)) {
    throw new Error(
      'Missing built apps/tidebreak/dist/index.html — run "npm run build:vite -w apps/tidebreak" first.',
    );
  }
  const hasWasm = existsSync(DIST_WASM);
  const requireWasm = process.env['REQUIRE_TIDEBREAK_WASM'] === '1';
  if (requireWasm && !hasWasm) {
    throw new Error(`REQUIRE_TIDEBREAK_WASM=1 set but missing ${DIST_WASM}`);
  }

  const startedAt = Date.now();
  const dataDir = mkdtempSync(path.join(tmpdir(), 'tidebreak-smoke-sqlite-'));
  const serverPort = await getFreePort();
  const origin = `http://127.0.0.1:${serverPort}`;
  const serverProc = spawn(
    process.execPath,
    [SERVER_ENTRY, '--serve-dist', '--data-dir', dataDir],
    {
      cwd: APP_ROOT,
      env: { ...process.env, PORT: String(serverPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stderrTail = '';
  serverProc.stdout?.on('data', () => {});
  serverProc.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-4096);
  });

  let chrome = null;
  try {
    await waitForHttp(`${origin}/api/health`, 12_000, {
      child: serverProc,
      getStderr: () => stderrTail.trim(),
    });
    chrome = await startHeadlessChrome({
      tempPrefix: 'tidebreak-cdp-',
      windowWidth: 1280,
      windowHeight: 800,
    });
    await runSoloAndAudioSmoke(chrome.debugPort, origin, hasWasm);
    await runMixedTwoTabCoopSmoke(chrome.debugPort, origin, hasWasm);
    console.log(
      `[tidebreak-smoke] ALL CHECKS PASSED in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
    );
  } finally {
    if (chrome !== null) await chrome.stop().catch(() => {});
    await stopChildProcess(serverProc).catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[tidebreak-smoke] FAILED:', err);
  process.exit(1);
});
