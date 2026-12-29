import {
  TidebreakSessionController,
  parseTidebreakBootOptions,
} from './tidebreakSessionController.ts';
import type {
  TidebreakDebugHandle,
  TidebreakDebugSnapshot,
} from './tidebreakSessionController.ts';

export type { TidebreakDebugHandle, TidebreakDebugSnapshot };

declare global {
  interface Window {
    __TIDEBREAK__?: TidebreakDebugHandle;
  }
}

function mountTidebreak(): void {
  const appEl = document.getElementById('app');
  if (appEl === null) return;

  const bootOptions = parseTidebreakBootOptions(window.location.search);
  const controller = new TidebreakSessionController(appEl, bootOptions);
  window.__TIDEBREAK__ = controller.getDebugHandle();
  controller.start();

  if (import.meta.hot !== undefined) {
    import.meta.hot.dispose(() => {
      delete window.__TIDEBREAK__;
      controller.dispose();
    });
  }
}

mountTidebreak();
