import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * The player's own key decides the model, the check and the voice rules: nothing about them is configuration any more. This scan
 * fails when one of the removed settings, the configured-model allow-list, or the daily-voice-cap storage comes back anywhere in
 * the code, the deploy examples or the deployment notes (the dated status notes under docs/status describe history and are not
 * scanned).
 */
const REMOVED = [
  'BYOK_CHECK_MODELS',
  'BYOK_VOICE_DAILY_CAP',
  'ANTHROPIC_MODEL_FAST',
  'ANTHROPIC_MODEL_STRONG',
  'ANTHROPIC_MODEL_REVIEW',
  'OPENAI_MODEL_FAST',
  'OPENAI_MODEL_STRONG',
  'OPENAI_MODEL_REVIEW',
  'parseByokModels',
  'parseCheckModels',
  'voiceDailyCap',
  'web_byok_voice_days',
  'decideVoice',
  'BYOK_MODEL_VARS',
];

test('the removed settings, the configured-model list and the voice-cap storage are gone from the repository', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter(
      (path) =>
        path &&
        !path.startsWith('docs/status/') &&
        !path.startsWith('tests/web/unit/web-byok-removed.test.ts') &&
        // the schema upgrade names the old table it drops, on purpose
        path !== 'apps/server/byok/web-byok-schema.ts' &&
        path !== 'tests/web/unit/web-byok-63.test.ts' &&
        /\.(ts|tsx|json|md|example|toml|jsonc|yml|yaml)$/.test(path),
    );
  assert.ok(files.length > 100, 'the scan reads the repository');
  const found: string[] = [];
  for (const path of files) {
    let text = '';
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue; // listed but not on disk (a deleted file)
    }
    for (const word of REMOVED) if (text.includes(word)) found.push(`${word}: ${path}`);
  }
  assert.deepEqual(found, []);
});
