import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { playerCsp } from '../../../../apps/server/cloudflare/web-assets.ts';
import { serveLocalStatic } from '../../../../apps/server/platform/web-local-static.ts';

test('the local static server sends the player page CSP', async () => {
  const root = mkdtempSync(join(tmpdir(), 'web-local-csp-'));
  const html = '<!doctype html><title>player</title>';
  writeFileSync(join(root, 'index.html'), html);
  writeFileSync(
    join(root, 'player-manifest.json'),
    JSON.stringify({
      version: 1,
      files: { 'index.html': createHash('sha256').update(html).digest('hex') },
    }),
  );
  const server = createServer((req, res) => {
    serveLocalStatic(req, res, root);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const response = await fetch(`http://127.0.0.1:${address.port}/`);
    assert.equal(response.status, 200);
    // The local server has no Turnstile switch, so this is the argument the edge passes for player pages when it is off.
    assert.equal(response.headers.get('content-security-policy'), playerCsp(false));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
