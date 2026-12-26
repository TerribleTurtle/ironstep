import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAB_ROOT = path.resolve(__dirname, '..');
const DIST_INDEX = path.join(LAB_ROOT, 'dist', 'index.html');
const SERVER_ENTRY = path.join(LAB_ROOT, 'server', 'index.ts');

const runWebRtcChecks = process.argv.includes('--webrtc');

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
    const pageErrors = [];
    cdp.on('Runtime.exceptionThrown', (evt) => {
      pageErrors.push(evt.exceptionDetails?.text ?? 'exception');
    });
    await pollUntil(
      () => evalJson(cdp, 'Boolean(window.__IRONSTEP_LAB__)'),
      { timeoutMs: 8000, description: `window.__IRONSTEP_LAB__ on ${url}` },
    );
    return { cdp, targetId: created.id, pageErrors };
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
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('close', onClose);
      resolve();
    }, 3000);
    timer.unref();
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once('close', onClose);
  });
  child.kill();
  await exited;
}

async function runSandboxSmoke(debugPort, origin) {
  const tab = await openTab(debugPort, `${origin}/?mode=sandbox&sync=rollback&rtt=80&jitter=20`);
  try {
    // 1. Live ticks advance in rollback sandbox
    const snap1 = await pollUntil(
      async () => {
        const s = await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        return s.phase === 'connected' && s.tick >= 12 ? s : null;
      },
      { timeoutMs: 6000, description: 'sandbox connected ticks >= 12' },
    );
    if (snap1.syncMode !== 'rollback') {
      throw new Error(`Expected rollback syncMode, got ${snap1.syncMode}`);
    }

    // 2. Interactive slider + Budget Advisor spike (verifies BOTH step_budget_exceeded & snapshot_oversized in rollback mode!)
    await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.setImpairment(140, 30, 5)');
    await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.triggerBudgetSpike()');
    const afterBudget = await pollUntil(
      async () => {
        const s = await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        const hasStep = s.budgetWarnings.some((w) => w.code === 'step_budget_exceeded');
        const hasSnap = s.budgetWarnings.some((w) => w.code === 'snapshot_oversized');
        return hasStep && hasSnap ? s : null;
      },
      { timeoutMs: 5000, description: 'Dev Budget Advisor step_budget_exceeded and snapshot_oversized warnings' },
    );

    // 3. 1-click Inject Desync -> in-page replayBugBundle() pinpoint verdict
    const verdict = await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.injectDesync()');
    if (!verdict || !verdict.hasDrift || verdict.driftedSubsystem !== 'players') {
      throw new Error(`Unexpected replayBugBundle verdict: ${JSON.stringify(verdict)}`);
    }

    // 4. Toggle to 20 Hz Lockstep mode cleanly (proves both 30 Hz Rollback and 20 Hz Lockstep remain interactively testable)
    await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.setTickHz(20)');
    await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.setSyncMode("lockstep")');
    const lockstepSnap = await pollUntil(
      async () => {
        const s = await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        return s.phase === 'connected' && s.syncMode === 'lockstep' && s.tickHz === 20 && s.tick >= 8 ? s : null;
      },
      { timeoutMs: 6000, description: '20 Hz lockstep mode ticks >= 8' },
    );

    if (tab.pageErrors.length > 0) {
      throw new Error(`Uncaught browser page errors: ${tab.pageErrors.join('; ')}`);
    }

    console.log(
      `[lab-smoke] PASS sandbox tick=${snap1.tick} (${snap1.tickHz}Hz) budgetWarns=${afterBudget.budgetWarnings.length} desyncVerdict=${verdict.verdict}/${verdict.driftedSubsystem} lockstepTick=${lockstepSnap.tick} (${lockstepSnap.tickHz}Hz)`,
    );
  } finally {
    await closeTab(debugPort, tab);
  }
}

async function waitForTabOneConnected(tab, label) {
  return pollUntil(
    async () => {
      const s = await evalJson(tab.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
      return s.phase === 'connected' && s.slot === 1 ? s : null;
    },
    { timeoutMs: 6000, description: `${label} Tab 1 connected as slot 1` },
  );
}

async function runTwoTabWebRtcVerification(debugPort, origin) {
  // Case A: Custom TURN via resolveIceServers() + live 2-tab P2P DataChannel establishment under throttled WS
  const t1 = await openTab(
    debugPort,
    `${origin}/?mode=live&room=rtc-turn-a&sync=rollback&p2p=1&iceMode=turn&rtt=120&jitter=25`,
  );
  let t2 = null;
  try {
    await waitForTabOneConnected(t1, 'Case A');
    t2 = await openTab(
      debugPort,
      `${origin}/?mode=live&room=rtc-turn-a&sync=rollback&p2p=1&iceMode=turn&rtt=120&jitter=25`,
    );
    const p2pState = await pollUntil(
      async () => {
        const s1 = await evalJson(t1.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        const s2 = await evalJson(t2.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        return s1.transport === 'P2P' && s2.transport === 'P2P' && s1.tick >= 20 && s2.slot === 2
          ? { s1, s2 }
          : null;
      },
      { timeoutMs: 10_000, description: '2-tab live P2P + resolveIceServers(turn)' },
    );
    const sawTurnUrl =
      p2pState.s1.resolvedIceUrls.some((u) => u.startsWith('turn:')) &&
      p2pState.s2.resolvedIceUrls.some((u) => u.startsWith('turn:'));
    if (!sawTurnUrl) {
      throw new Error(
        `Expected resolveIceServers() TURN URL in both tabs, got s1=${JSON.stringify(p2pState.s1.resolvedIceUrls)} s2=${JSON.stringify(p2pState.s2.resolvedIceUrls)}`,
      );
    }
    if (t1.pageErrors.length > 0 || t2.pageErrors.length > 0) {
      throw new Error(
        `Case A uncaught browser errors: t1=${t1.pageErrors.join('; ')} t2=${t2.pageErrors.join('; ')}`,
      );
    }
    console.log(
      `[lab-webrtc] PASS Case A (resolveIceServers TURN + 2-tab throttled P2P) ticks=${p2pState.s1.tick}/${p2pState.s2.tick} transport=${p2pState.s1.transport}`,
    );
  } finally {
    await closeTab(debugPort, t1);
    if (t2 !== null) await closeTab(debugPort, t2);
  }

  // Case B: Default 8 s NAT timeout fallback (blackholed ICE) keeps authoritative WS relay advancing
  const nat1 = await openTab(
    debugPort,
    `${origin}/?mode=live&room=rtc-nat-b&sync=lockstep&p2p=1&iceMode=blackhole`,
  );
  let nat2 = null;
  try {
    await waitForTabOneConnected(nat1, 'Case B');
    nat2 = await openTab(
      debugPort,
      `${origin}/?mode=live&room=rtc-nat-b&sync=lockstep&p2p=1&iceMode=blackhole`,
    );
    const startMs = Date.now();
    await pollUntil(
      async () => {
        const s1 = await evalJson(nat1.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        const s2 = await evalJson(nat2.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        return Date.now() - startMs >= 8500 && s1.tick >= 80 && s2.tick >= 80
          ? { s1, s2 }
          : null;
      },
      { timeoutMs: 13_000, intervalMs: 250, description: '8 s NAT fallback elapsed with healthy WS ticks' },
    );
    const s1 = await evalJson(nat1.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
    const s2 = await evalJson(nat2.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
    if (s1.transport !== 'RELAY' || s2.transport !== 'RELAY') {
      throw new Error(`Expected RELAY after 8 s NAT timeout, got ${s1.transport}/${s2.transport}`);
    }
    if (nat1.pageErrors.length > 0 || nat2.pageErrors.length > 0) {
      throw new Error(
        `Case B uncaught browser errors: nat1=${nat1.pageErrors.join('; ')} nat2=${nat2.pageErrors.join('; ')}`,
      );
    }
    console.log(
      `[lab-webrtc] PASS Case B (8 s NAT timeout fallback) ticks=${s1.tick}/${s2.tick} transport=${s1.transport}`,
    );
  } finally {
    await closeTab(debugPort, nat1);
    if (nat2 !== null) await closeTab(debugPort, nat2);
  }

  // Case C: Real 2-tab p2pEnableTickGossip mismatch recovery under asymmetric WS delay
  const g1 = await openTab(
    debugPort,
    `${origin}/?mode=live&room=rtc-gossip-c&sync=lockstep&p2p=1&tamperGossip=1&rtt=0`,
  );
  let g2 = null;
  try {
    await waitForTabOneConnected(g1, 'Case C');
    g2 = await openTab(
      debugPort,
      `${origin}/?mode=live&room=rtc-gossip-c&sync=lockstep&p2p=1&rtt=220`,
    );
    const recovered = await pollUntil(
      async () => {
        const s2 = await evalJson(g2.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        return s2.errors.some((e) => e.includes('P2P tick gossip mismatch')) &&
          s2.transport === 'RELAY'
          ? s2
          : null;
      },
      { timeoutMs: 12_000, intervalMs: 150, description: 'Tab 2 detects P2P tick gossip mismatch and falls back to RELAY' },
    );
    await evalJson(g2.cdp, 'window.__IRONSTEP_LAB__.setImpairment(0, 0, 0)');
    const settled = await pollUntil(
      async () => {
        const s1 = await evalJson(g1.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        const s2 = await evalJson(g2.cdp, 'window.__IRONSTEP_LAB__.getSnapshot()');
        return s1.tick > recovered.tick + 15 && s2.tick > recovered.tick + 15
          ? { s1, s2 }
          : null;
      },
      { timeoutMs: 6000, description: 'Both tabs continue advancing canonically after gossip mismatch recovery' },
    );
    if (g1.pageErrors.length > 0 || g2.pageErrors.length > 0) {
      throw new Error(
        `Case C uncaught browser errors: g1=${g1.pageErrors.join('; ')} g2=${g2.pageErrors.join('; ')}`,
      );
    }
    console.log(
      `[lab-webrtc] PASS Case C (2-tab p2pEnableTickGossip mismatch recovery) recoveredAt=${recovered.tick} settled=${settled.s1.tick}/${settled.s2.tick} transport=${settled.s2.transport}`,
    );
  } finally {
    await closeTab(debugPort, g1);
    if (g2 !== null) await closeTab(debugPort, g2);
  }
}

async function main() {
  if (!existsSync(DIST_INDEX)) {
    throw new Error(`Missing built apps/lab/dist/index.html — run "npm run build -w apps/lab" first.`);
  }

  const serverPort = await getFreePort();
  const origin = `http://127.0.0.1:${serverPort}`;
  const serverProc = spawn(process.execPath, [SERVER_ENTRY, '--serve-dist'], {
    cwd: LAB_ROOT,
    env: { ...process.env, PORT: String(serverPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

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
      tempPrefix: 'ironstep-lab-cdp-',
      windowWidth: 1280,
      windowHeight: 800,
    });
    await runSandboxSmoke(chrome.debugPort, origin);
    if (runWebRtcChecks) {
      await runTwoTabWebRtcVerification(chrome.debugPort, origin);
    }
  } finally {
    if (chrome !== null) {
      await chrome.stop().catch(() => {});
    }
    await stopChildProcess(serverProc).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[lab-smoke] FAILED:', err);
  process.exit(1);
});
