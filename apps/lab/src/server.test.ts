import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startLabNodeServer } from '../server/index.ts';

describe('apps/lab NodeRoomServer static containment & lifecycle', () => {
  it('serves /api/health with security headers, blocks sibling-prefix path traversal, returns 404 for missing assets, and rejects EADDRINUSE', async () => {
    const tempParent = mkdtempSync(join(tmpdir(), 'ironstep-lab-srv-'));
    const distDir = join(tempParent, 'dist');
    const siblingDir = join(tempParent, 'dist-secrets');
    mkdirSync(distDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<!doctype html><title>Lab</title>', 'utf8');
    writeFileSync(join(siblingDir, 'leak.txt'), 'TOP_SECRET', 'utf8');

    const srv = await startLabNodeServer({ port: 0, distDir });
    try {
      const health = await fetch(`${srv.origin}/api/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get('x-content-type-options')).toBe('nosniff');
      expect(health.headers.get('x-robots-tag')).toContain('noindex');

      const rootRes = await fetch(`${srv.origin}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('x-content-type-options')).toBe('nosniff');

      // Sibling prefix traversal must be rejected (never serve ../dist-secrets/leak.txt)
      const traversalRes = await fetch(`${srv.origin}/..%2fdist-secrets%2fleak.txt`);
      expect(traversalRes.status).toBe(404);
      expect(await traversalRes.text()).not.toContain('TOP_SECRET');

      // Missing static asset with extension returns 404 (not 200 index.html)
      const missingAsset = await fetch(`${srv.origin}/assets/missing.js`);
      expect(missingAsset.status).toBe(404);

      // POST to static path rejected with 405
      const badMethod = await fetch(`${srv.origin}/`, { method: 'POST' });
      expect(badMethod.status).toBe(405);

      // Duplicate port listen rejects cleanly instead of crashing unhandled
      await expect(
        startLabNodeServer({ port: srv.port, distDir }),
      ).rejects.toThrow();
    } finally {
      await srv.close();
      rmSync(tempParent, { recursive: true, force: true });
    }
  });
});
