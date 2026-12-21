import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BAD_INTERNET_LATENCY_PROFILE_MS,
  CdpSession,
  DEFAULT_CDP_TIMEOUT_MS,
  REPO_ROOT,
  clearBadInternetConditions,
  createCdpMonitorCollector,
  findChromeBinary,
  getFreePort,
  installWebSocketJitterHook,
  openExtraTab,
  pollUntil,
  readWebSocketJitterStats,
  resolveViteBinPath,
  setBadInternetConditions,
  sleep,
  startHeadlessChrome as startSharedHeadlessChrome,
  startViteServer as startSharedViteServer,
  waitForHttp,
} from '../../../../scripts/browser/cdpHarness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '../..');
export const NULLSWARM_TEMP_PREFIX = 'nullswarm-cdp-';

export {
  BAD_INTERNET_LATENCY_PROFILE_MS,
  CdpSession,
  DEFAULT_CDP_TIMEOUT_MS,
  REPO_ROOT,
  clearBadInternetConditions,
  createCdpMonitorCollector,
  findChromeBinary,
  getFreePort,
  installWebSocketJitterHook,
  openExtraTab,
  pollUntil,
  readWebSocketJitterStats,
  resolveViteBinPath,
  setBadInternetConditions,
  sleep,
  waitForHttp,
};

export async function startViteServer(options = {}) {
  return await startSharedViteServer({
    appRoot: APP_ROOT,
    ...options,
  });
}

export async function startHeadlessChrome(options = {}) {
  return await startSharedHeadlessChrome({
    tempPrefix: NULLSWARM_TEMP_PREFIX,
    ...options,
  });
}
