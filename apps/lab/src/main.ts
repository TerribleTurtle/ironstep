import { mountLabApp } from './labViewController.ts';

const app = mountLabApp(document, window);

import.meta.hot?.dispose(() => {
  app.dispose();
});
