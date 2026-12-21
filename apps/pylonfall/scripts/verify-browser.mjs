#!/usr/bin/env node
/**
 * Objective real-browser visual & interaction verification for Pylon Fall.
 *
 * Connects to headless Chrome/Edge over standard Chrome DevTools Protocol (CDP)
 * using only Node built-ins (no extra npm dependencies) and verifies pixel-truth
 * invariants across 6 live WebGPU scenarios (DPR 1.0/1.5/2.0, 1440p + 128x128 &
 * 192x192 maps, 4P multi-tab Co-op/Spectator/Paused Blueprints/Host Reset, and
 * 844x390 @3x landscape mobile touch controls):
 *   1. Zero console errors, uncaught page exceptions, >=400 network responses, or Chrome Audits issues
 *   2. Core visibly centered at viewport center & Spawn Portal beacons rendered on startup across DPRs
 *   3. Wave 1 Calm 5:00 timer + directional forecast HUD, 8-button hotbar, Mute/Shake/Dev toggles & Web Audio peak probe
 *   4. All 3 enemy archetypes visibly rendered on canvas (catches ParticleContainer upload bugs)
 *   5. Left-click places a wall, right-click erases it at the EXACT clicked CSS coordinate, and invalid/power previews match
 *   6. Relay Pylon BFS power-link HUD/pixels, wheel-zoom cursor anchoring, WASD pan & resize
 *   7. Rewind scrubber visually removes placed walls and Branch Here bumps branchId
 *   8. Live turret fire/kills + emerald FX, Core breach -> 7-metric Defeat scorecard, modal Tab focus-trap, Retry Same Seed / New Seed & JSHeapUsedSize stability
 *
 * Usage:
 *   npm run test:browser
 *   node scripts/verify-browser.mjs --url http://localhost:4173/
 */

import process from 'node:process';
import {
  CdpSession,
  createCdpMonitorCollector,
  startHeadlessChrome,
  startViteServer,
} from './browser/cdpHarness.mjs';
import { runCoopMultiTabScenario } from './browser/scenarios/coopMultiTabScenario.mjs';
import { runDesktopScenario } from './browser/scenarios/desktopScenario.mjs';
import { runLarge1440pScenario } from './browser/scenarios/large1440pScenario.mjs';
import { runMobileLandscapeScenario } from './browser/scenarios/mobileLandscapeScenario.mjs';

const DESKTOP_SCENARIOS = [
  {
    name: 'DPR 1.0 (1280x720)',
    width: 1280,
    height: 720,
    dpr: 1,
    testZoomPanRewind: false,
    testResize: false,
  },
  {
    name: 'HiDPI DPR 1.5 (1280x720 + zoom/pan/rewind)',
    width: 1280,
    height: 720,
    dpr: 1.5,
    testZoomPanRewind: true,
    testResize: false,
  },
  {
    name: 'HiDPI DPR 2.0 (1024x640 -> resize 1280x720)',
    width: 1024,
    height: 640,
    dpr: 2,
    testZoomPanRewind: false,
    testResize: true,
  },
];

const PINNED_VERIFY_SEED = '1337';

function withPinnedSeed(rawUrl, seed = PINNED_VERIFY_SEED) {
  const parsed = new URL(rawUrl);
  if (!parsed.searchParams.has('seed')) {
    parsed.searchParams.set('seed', seed);
  }
  return parsed.toString();
}

function parseCliUrl(argv) {
  let externalUrl = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) {
      externalUrl = argv[i + 1];
      i++;
    }
  }
  return externalUrl;
}

function reportScenarioFailures(failures) {
  for (const f of failures) {
    console.error(`   - ${f}`);
  }
  return failures.length;
}

async function main() {
  const externalUrl = parseCliUrl(process.argv.slice(2));
  const server = externalUrl ? null : await startViteServer();
  const url = withPinnedSeed(externalUrl ?? server.url);
  let chrome = null;
  let cdp = null;

  const { consoleErrors, pageExceptions, failedResponses, auditIssues, attachCdpMonitors } =
    createCdpMonitorCollector();

  try {
    chrome = await startHeadlessChrome();
    cdp = new CdpSession(chrome.wsUrl);
    await cdp.connect();
    await attachCdpMonitors(cdp);

    let totalFailures = 0;
    for (const sc of DESKTOP_SCENARIOS) {
      const result = await runDesktopScenario(cdp, url, sc);
      const status = result.failures.length === 0 ? 'PASS' : 'FAIL';
      console.log(
        `[${status}] ${result.name} | backend=${result.backend} | corePx=${result.corePx} | swarm=${result.unitPx} brk=${result.breakerPx} run=${result.runnerPx} | placedWallPx=${result.placedPx}`,
      );
      totalFailures += reportScenarioFailures(result.failures);
    }

    const large1440pResult = await runLarge1440pScenario(cdp, url);
    const large1440pStatus = large1440pResult.failures.length === 0 ? 'PASS' : 'FAIL';
    console.log(
      `[${large1440pStatus}] ${large1440pResult.name} | backend=${large1440pResult.backend} | core128Px=${large1440pResult.placedPx} | core192Px=${large1440pResult.corePx}`,
    );
    totalFailures += reportScenarioFailures(large1440pResult.failures);

    const coopResult = await runCoopMultiTabScenario(cdp, chrome, url, attachCdpMonitors);
    const coopStatus = coopResult.failures.length === 0 ? 'PASS' : 'FAIL';
    console.log(`[${coopStatus}] ${coopResult.name}`);
    totalFailures += reportScenarioFailures(coopResult.failures);

    const mobileResult = await runMobileLandscapeScenario(cdp, url);
    const mobileStatus = mobileResult.failures.length === 0 ? 'PASS' : 'FAIL';
    console.log(
      `[${mobileStatus}] ${mobileResult.name} | backend=${mobileResult.backend} | corePx=${mobileResult.corePx}`,
    );
    totalFailures += reportScenarioFailures(mobileResult.failures);

    if (consoleErrors.length > 0) {
      console.error(`[FAIL] Console errors (${consoleErrors.length}):`, consoleErrors);
      totalFailures += consoleErrors.length;
    }
    if (pageExceptions.length > 0) {
      console.error(`[FAIL] Uncaught exceptions (${pageExceptions.length}):`, pageExceptions);
      totalFailures += pageExceptions.length;
    }
    if (failedResponses.length > 0) {
      console.error(`[FAIL] Failed HTTP responses (${failedResponses.length}):`, failedResponses);
      totalFailures += failedResponses.length;
    }
    if (auditIssues.length > 0) {
      console.error(`[FAIL] Chrome Audits issues (${auditIssues.length}):`, auditIssues);
      totalFailures += auditIssues.length;
    }

    if (totalFailures > 0) {
      console.error(`\nBrowser verification FAILED with ${totalFailures} issue(s).`);
      process.exitCode = 1;
    } else {
      console.log(
        '\nBrowser verification PASSED (0 console errors, 0 failed requests, 0 Audits issues, audio/shake/modal Tab trap/JSHeapUsedSize verified across DPR 1.0/1.5/2.0).',
      );
    }
  } finally {
    cdp?.close();
    await chrome?.stop();
    server?.stop();
  }
}

await main();
