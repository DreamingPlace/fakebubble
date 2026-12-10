import { createServer } from 'node:http';
import { loadPlaywright } from './console-fixture-24b6.ts';
import { cspWatch } from './csp-watch.ts';

/**
 * Part 62c: the CSP listener (scripts/csp-watch.ts) itself, in WebKit and Chromium, on small pages served with the site's CSP
 * (style-src 'self'; no inline style allowed):
 *   - a page with ONLY <select>s and no script: must PASS in WebKit (its refusals are WebKit's own), and in Chromium (it has none);
 *   - a page with a real <style> element: must FAIL (WebKit and Chromium) and name the element;
 *   - a page whose script writes a style ATTRIBUTE with setAttribute: must FAIL in both;
 *   - a page whose script styles an element through the CSSOM (allowed): must PASS.
 * usage: node scripts/check-web-csp-watch-62-browser.ts
 */
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'self'; img-src 'self' data:";
const pages: Record<string, string> = {
  '/selects':
    '<!doctype html><title>s</title><select><option>a</option><option>b</option></select><select><option>c</option></select>',
  '/style-element': '<!doctype html><title>e</title><style>p{color:red}</style><p>hi</p>',
  '/style-attribute':
    '<!doctype html><title>a</title><select><option>a</option></select><div id="d">x</div><script>document.getElementById("d").setAttribute("style","width:9px")</script>',
  '/cssom':
    '<!doctype html><title>c</title><select><option>a</option></select><div id="d">x</div><script>document.getElementById("d").style.setProperty("--x","1");document.getElementById("d").style.width="9px"</script>',
};
const server = createServer((request, response) => {
  const body = pages[(request.url ?? '').split('?')[0]!];
  response.setHeader('content-security-policy', CSP);
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.statusCode = body ? 200 : 404;
  response.end(body ?? 'no');
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const pw = loadPlaywright();
const problems: string[] = [];
const expectations: [string, 'pass' | 'fail'][] = [
  ['/selects', 'pass'],
  ['/cssom', 'pass'],
  ['/style-element', 'fail'],
  ['/style-attribute', 'fail'],
];
try {
  for (const engine of ['webkit', 'chromium'] as const) {
    const browser = await pw[engine].launch();
    for (const [route, want] of expectations) {
      const errors: string[] = [];
      const watch = cspWatch(errors);
      const page = await (await browser.newContext()).newPage();
      watch.watchPage(page, `${engine}${route}`);
      await page.goto(`${origin}${route}`);
      await new Promise((r) => setTimeout(r, 900));
      await watch.settled();
      const got = errors.length ? 'fail' : 'pass';
      console.log(`${engine} ${route}: ${got} (wanted ${want})${errors.length ? ` ${errors[0]!.slice(0, 220)}` : ''}`);
      if (got !== want)
        problems.push(
          `${engine} ${route}: the listener says ${got}, wanted ${want}: ${errors.join(' ; ').slice(0, 300)}`,
        );
      if (want === 'fail' && route === '/style-element' && !errors.some((e) => /<style>|style|p\{color/i.test(e)))
        problems.push(`${engine} ${route}: the failure does not say what was found`);
    }
    await browser.close();
  }
} finally {
  server.close();
}
if (problems.length) {
  console.error(`csp-watch-62 FAILED (${problems.length}):`);
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}
console.log('csp-watch-62: ok');
process.exit(0);
