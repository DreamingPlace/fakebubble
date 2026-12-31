import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { textPromptHash } from '../../../../apps/server/generation/accepted-text-prompt.ts';
import { PROMPTS_V8 } from '../../../../apps/server/generation/writer-prompts.generated.ts';
import {
  WRITER_ADDENDA,
  WRITER_V8_PROMPT_SHA256,
  parseDraft,
  writerDraftMessages,
  writerGuardMessages,
  writerPromptBytesHash,
  writerPromptHash,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { textRequest } from '../../../text-fixtures.ts';

const v8 = (over: Partial<TextGenerationRequest> = {}): TextGenerationRequest => {
  const { relationship: _drop, ...base } = textRequest();
  return { ...base, writer: 'v8', ...over } as TextGenerationRequest;
};
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const V8_DIR = new URL('../../../../prompts/v8/', import.meta.url);

test('37a-3 pins: every v8 file and the whole set are pinned, and the new pin is written in docs/status/part-58.md', () => {
  // Pin the v8 hashes separately from the live v7 hashes.
  const pinned: Record<string, string> = {
    'cast-context.md': '533488c6a6e27c0fba1ecc01317e24f05d7f9ff6f856cbc8d3d45b2fd0daa42f',
    'guard.md': 'cbfc5b4045709751d74759bc560200d720c4c708e1cee759a35022c67021c7cc',
    'natural-addendum-deepseek.md': 'b10780a372830f64160d40a44cc886b5a9217015d3543e577a51d10e47924607',
    'natural-addendum-gemini.md': 'a6f34224045a3a334ac0e1d1442c5825174776c4946d6db232374c0f2e94d43e',
    'natural-addendum-grok.md': '2c5cb7e473b2e78637293fa2fcf8b178d3113e3567b2f82f340dc6675efdf44b',
    'natural-card-head.md': 'dae5520819bfa1906e0bf9789fc0dcdd23d3280aca331ed61e9cdc5004d40083',
    'natural-cast-layout.md': '41c87e64d6097e9da0ca986987825326dd8cb6eddcb814fe50727b2edd544d18',
    'natural-examples-head.md': 'a532129c37ae602537cc8373c2a0f1932ff8d49bea45298eb3f4fb8e6b6a47f5',
    'natural-guard.md': 'acf90b0d0baa2f30255f920a5b7fd7c3b41c95df8d90665b529dc894d204bdaa',
    'natural-layout.md': 'fcd9db95f04cd0efe15fca6f1caee4c0d4adba4ee04f7ecaf6dffbbde3a872f3',
    'natural-writer.md': 'd435aa962ba5d7c178ac7019c5d1c6cd21f2b062fc68aed6797798e7a061c87f',
    'writer-addendum-deepseek.md': '4fa7b9f3497637f3c8ef30d48f69c2af551afa5a5a4a5e302fbf0ab4b105f359',
    'writer-addendum-gemini.md': 'd430a20548be34d725518d1e36bd166be1bd9669d3e0bd44db6bf45e50c601ea',
    'writer-addendum-grok.md': 'af2561424f21aafc8568f4d1b6d5800ca0d1c5fcc03b4dc77306627040bdb70f',
    'writer-directions.md': '1457f247f8cbb1d4bb60ffed958fd059d62b52cad20034a68b807bc86f3a6e00',
    'writer.md': 'dd7aaf7413a80b6aa1d4e903a29a34efd487f0585c5a5f26253628ab291dea6d',
  };
  assert.deepEqual(readdirSync(V8_DIR).sort(), Object.keys(pinned).sort(), 'a new v8 file must be pinned here');
  for (const [file, hash] of Object.entries(pinned)) assert.equal(sha(readFileSync(new URL(file, V8_DIR))), hash, file);
  assert.equal(WRITER_V8_PROMPT_SHA256, '73d6855c6a5edcfa6b89684ec5f2824e888f39413cbb0d70741e93045fd1315d');
  assert.equal(writerPromptBytesHash(), WRITER_V8_PROMPT_SHA256);
  assert.equal(writerPromptHash(), 'bc88c48531295d5a0a11a87a558f947597224d10d82401265639a98c79dec9c0');
  // Pin changes are documented in docs/status/.
  const status =
    readFileSync(new URL('../../../../docs/STATUS.md', import.meta.url), 'utf8') +
    readFileSync(new URL('../../../../docs/status/part-58.md', import.meta.url), 'utf8');
  assert.ok(status.includes(WRITER_V8_PROMPT_SHA256), 'STATUS.md documents the pin');
  assert.ok(status.includes(writerPromptHash()), 'STATUS.md documents the request prompt hash');
  // v7 does not move.
  assert.equal(textPromptHash(), 'c5f8018e564754d8f1fd968388fd1b6c164d231e94dc5add9df67460292ab7fa');
});

test('37a-3 sizes: the rules and each addendum stay small', () => {
  assert.ok([...PROMPTS_V8.writer].length <= 4000);
  for (const text of Object.values(WRITER_ADDENDA)) assert.ok([...text].length <= 200);
});

test('37a-3 writer.md says the new things in plain words, and its hard lines are unchanged', () => {
  const text = PROMPTS_V8.writer;
  for (const phrase of [
    '常带点你自己的东西来聊',
    // 「情绪写在字里」 was replaced by the proportion rule.
    '情绪的强弱要和真正发生的事相称',
    '起个话题',
    '问句偶尔才用，多数回复不以问句收尾',
    '现编',
    '说忘了',
  ])
    assert.ok(text.includes(phrase), phrase);
  // The added section sits before the hard lines and adds no prohibition list to them.
  const [soft, hard] = text.split('只有这几条不能碰');
  assert.ok(soft!.includes('你自己的生活'));
  assert.equal(hard!.split('\n').filter((line) => line.startsWith('- ')).length, 5);
});

test('37a-3 addendum: chosen by the model that writes the draft; none without one; the guard never has one', () => {
  const request = v8();
  const system = (provider?: 'deepseek' | 'gemini' | 'xai') => writerDraftMessages(request, provider)[0]!.content;
  assert.ok(!Object.values(WRITER_ADDENDA).some((text) => system().includes(text)));
  for (const [provider, text] of Object.entries(WRITER_ADDENDA)) {
    const mine = system(provider as keyof typeof WRITER_ADDENDA);
    assert.ok(mine.includes(text), provider);
    for (const other of Object.values(WRITER_ADDENDA).filter((o) => o !== text)) assert.ok(!mine.includes(other));
    // after the shared rules, before the cast and the roster
    assert.ok(mine.indexOf(PROMPTS_V8.writer) < mine.indexOf(text));
    // the user message does not depend on the model
    assert.equal(
      writerDraftMessages(request, provider as keyof typeof WRITER_ADDENDA)[1]!.content,
      writerDraftMessages(request)[1]!.content,
    );
  }
  // 'openai' is now a valid (BYOK) provider, so the unknown one here is 'mistral'. Claude and GPT take the
  // same v8 prompt with NO addendum line (the v8 pin does not move).
  assert.throws(() => writerDraftMessages(request, 'mistral' as never), { code: 'WRITER_V8_REQUIRED' });
  for (const byok of ['openai', 'anthropic'] as const)
    assert.ok(
      !Object.values(WRITER_ADDENDA).some((text) => writerDraftMessages(request, byok)[0]!.content.includes(text)),
      byok,
    );
  const draft = parseDraft({ text: '嗯' }, request) as WriterDraft;
  for (const text of Object.values(WRITER_ADDENDA))
    assert.ok(!writerGuardMessages(request, draft)[0]!.content.includes(text));
});

test('37a-3 addendum content follows the owner feedback, per model', () => {
  const { xai, gemini, deepseek } = WRITER_ADDENDA;
  assert.match(xai, /除非对方问了一个开放的问题，回复结尾不要带问句/);
  assert.match(xai, /至少有一句是你自己的/);
  assert.match(gemini, /多说说你自己的生活和近况/);
  assert.match(gemini, /最多一个问句/);
  assert.match(gemini, /不要放在第一句话之后/);
  assert.match(deepseek, /生动/);
  assert.match(deepseek, /用词和节奏/);
});
