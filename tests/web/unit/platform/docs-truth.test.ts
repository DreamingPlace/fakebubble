import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../../../', import.meta.url);
const phrases = ['source preview', 'not a production deployment', 'only protocol', '公开预览', '源码预览'];

test('README and current top-level docs do not repeat retired claims', () => {
  const files = [
    'README.md',
    ...readdirSync(new URL('docs/', root), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => `docs/${entry.name}`),
  ];
  const violations: string[] = [];
  for (const file of files) {
    const body = readFileSync(new URL(file, root), 'utf8').toLowerCase().replace(/\s+/g, ' ');
    for (const phrase of phrases) if (body.includes(phrase)) violations.push(`${file}: ${phrase}`);
  }
  assert.deepEqual(violations, []);
});
