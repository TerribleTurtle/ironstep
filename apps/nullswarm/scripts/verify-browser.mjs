#!/usr/bin/env node
/**
 * Real-Chrome CDP pixel-truth & multiplayer verification gate for Null Swarm.
 *
 * Reuses root `scripts/browser/{cdpHarness,pngPixels,pageHelpers}.mjs` (0 extra npm deps) to verify:
 *   1. Desktop DPR 1.0 (1280x720) and DPR 2.0 (1024x640 -> 1280x720 resize):
 *      - Stage Picker boot overlay (4 stages, stage switching, Deploy Run)
 *      - Full-bleed Survivor HUD (edge-to-edge top XP bar, centered clock, top-left weapon/mod icon tray,
 *        top-right kills/level + single Pause/Gear menu, zero desktop bottom bar)
 *      - Runner visibly centered, off-screen enemies entering via ParticleContainer, live 30 Hz ticks
 *      - Hold-mouse-to-move steering press/drag/release
 *      - Pause/Gear menu: Shake, Hold-Mouse toggle, Theme Pack swap, Web Audio digital peak probe,
 *        M hotkey + localStorage persistence
 *      - Shift Cyber Dash, R Smart System Rollback (charge decrement 2 -> 1), native Crate Reveal dialog
 *      - Cyber Scorecard modal Tab focus containment, .nswm export + headless import verification,
 *        Retry Same Seed / New Seed & JSHeapUsedSize stability
 *      - Zero console errors, uncaught page exceptions, >=400 HTTP responses, or Chrome Audits issues
 *   2. Multi-tab 2P Co-op Lockstep (Host + Guest):
 *      - 2P RoomDO connection via Pause/Gear Co-op panel, 1 B input-delta movement sync,
 *        non-blocking 1/2/3 Co-op Draft strip (0 combat freeze), Smart System Rollback across tabs,
 *        and disconnect Safe-Spot
 *   3. Mobile Landscape (844x390 @3x) + Portrait (390x844 @3x):
 *      - DPR-2 backing buffer clamp (1688x780 / 780x1688), coarse/no-hover & short-landscape CSS, hidden .ns-kbd,
 *        no portrait nudge (first-class portrait play), floating leash-follow stick + Dash/Reboot touch controls,
 *        16px coarse inputs, 3-column landscape draft layout, solo visibilitychange auto-pause, and 100dvh Scorecard modal
 *
 * Usage:
 *   npm run test:browser -w apps/nullswarm
 *   node apps/nullswarm/scripts/verify-browser.mjs --url http://localhost:5173/
 */

import process from 'node:process';
import {
  CdpSession,
  createCdpMonitorCollector,
  startHeadlessChrome,
  startViteServer,
} from './browser/cdpHarness.mjs';
import {
  parseCliUrl,
  reportScenarioFailures,
  withPinnedSeed,
} from './browser/pageHelpers.mjs';
import { runCoopMultiTabScenario } from './browser/scenarios/coopMultiTabScenario.mjs';
import { runDesktopScenario } from './browser/scenarios/desktopScenario.mjs';
import { runMobileScenario } from './browser/scenarios/mobileScenario.mjs';

const DESKTOP_SCENARIOS = [
  {
    name: 'Desktop DPR 1.0 (1280x720 + Stage Picker/HUD/mouse-steer/Pause/audio/shake/rollback/.nswm/heap)',
    width: 1280,
    height: 720,
    dpr: 1,
    stageId: 1,
    expectedStageToken: 'CORRIDOR',
    fullChecks: true,
    testResize: false,
  },
  {
    name: 'Desktop HiDPI DPR 2.0 (1024x640 -> resize 1280x720 + Open Field)',
    width: 1024,
    height: 640,
    dpr: 2,
    stageId: 3,
    expectedStageToken: 'OPEN FIELD',
    fullChecks: false,
    testResize: true,
  },
];

async function main() {
  const externalUrl = parseCliUrl(process.argv.slice(2));
  const server = externalUrl ? null : await startViteServer();
  const url = withPinnedSeed(externalUrl ?? server.url);
  let chrome = null;
  let cdp = null;

  const {
    consoleErrors,
    pageExceptions,
    failedResponses,
    auditIssues,
    attachCdpMonitors,
  } = createCdpMonitorCollector();

  try {
    chrome = await startHeadlessChrome();
    cdp = new CdpSession(chrome.wsUrl);
    await cdp.connect();
    await attachCdpMonitors(cdp);

    let totalFailures = 0;

    for (const sc of DESKTOP_SCENARIOS) {
      const res = await runDesktopScenario(cdp, url, sc);
      const status = res.failures.length === 0 ? 'PASS' : 'FAIL';
      console.log(
        `[${status}] ${res.name} | backend=${res.backend} | runnerPx=${res.runnerPx} | enemyPx=${res.enemyPx}`,
      );
      totalFailures += reportScenarioFailures(res.failures);
    }

    const coopRes = await runCoopMultiTabScenario(cdp, chrome, url, attachCdpMonitors);
    console.log(`[${coopRes.failures.length === 0 ? 'PASS' : 'FAIL'}] ${coopRes.name}`);
    totalFailures += reportScenarioFailures(coopRes.failures);

    const mobileRes = await runMobileScenario(cdp, url);
    console.log(
      `[${mobileRes.failures.length === 0 ? 'PASS' : 'FAIL'}] ${mobileRes.name} | backend=${mobileRes.backend}`,
    );
    totalFailures += reportScenarioFailures(mobileRes.failures);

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
      console.error(`\nNull Swarm browser verification FAILED with ${totalFailures} issue(s).`);
      process.exitCode = 1;
    } else {
      console.log(
        '\nNull Swarm browser verification PASSED (0 console errors, 0 failed requests, 0 Audits issues, Stage Picker, Full-Bleed HUD, Hold-Mouse, Pause/Gear, DPR 1.0/2.0, audio/shake/.nswm/heap, 2P co-op & 844x390 @3x mobile touch verified).',
      );
    }
  } finally {
    cdp?.close();
    await chrome?.stop();
    server?.stop();
  }
}

await main();
