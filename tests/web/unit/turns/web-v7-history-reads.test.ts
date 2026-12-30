import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { WebChatReset } from '../../../../apps/server/admission/web-chat-reset.ts';
import { freezeInputSnapshot } from '../../../../apps/server/generation/web-input-snapshot.ts';
import { frozenOpening } from '../../../../apps/server/generation/opening-line.ts';
import { freezeWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import {
  installNaturalWriterSetting,
  writeNaturalWriter,
} from '../../../../apps/server/generation/web-natural-writer.ts';
import { installWriterSetting, writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { writerDraftMessages, writerGuardMessages } from '../../../../apps/server/generation/writer-v8.ts';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import type { WebStore } from '../../../../apps/server/platform/store.ts';
import { characterId } from '../../fixtures/invite-tiers.ts';
import { longChat } from '../../fixtures/long-chat.ts';

/**
 * The history of a reply is read with a fixed number of queries however long the chat is, and the frozen request keeps its exact
 * bytes: `goldens` are the sha256 of the stored request JSON, `PINS` the protocol and prompt digests stored with it.
 */
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const TURNS = [1, 95, 200] as const;
type Writer = 'v7' | 'v8' | 'natural';

/** Every question the store answers while `work` runs (reads, statements and existence checks alike). */
function countQueries(store: WebStore, work: () => void) {
  const { all, get, run, has } = store;
  let queries = 0;
  store.all = ((...args: Parameters<typeof all>) => (queries++, all.apply(store, args))) as typeof all;
  store.get = ((...args: Parameters<typeof get>) => (queries++, get.apply(store, args))) as typeof get;
  store.run = ((...args: Parameters<typeof run>) => (queries++, run.apply(store, args))) as typeof run;
  store.has = ((...args: Parameters<typeof has>) => (queries++, has.apply(store, args))) as typeof has;
  try {
    work();
  } finally {
    Object.assign(store, { all, get, run, has });
  }
  return queries;
}

/**
 * `turns` published turns (the last one two bubbles), optionally a broadcast message, optionally a reset after them followed by
 * three more turns; the reply frozen is a two-bubble turn. `natural`: 新+档案 with 自然度新版 on. With these two writers, some earlier replies carry a plan (the aims the
 * request reads back), some a candidate without one, some no candidate row.
 */
function freezeChat(
  t: test.TestContext,
  { turns, broadcast, writer, reset }: { turns: number; broadcast: boolean; writer: Writer; reset: boolean },
) {
  const chat = longChat(t, { jobs: turns, broadcast });
  const { f, store, a } = chat;
  if (writer !== 'v7') {
    installWriterSetting(store);
    writeWriter(store, f.clock(), 'owner', writer === 'natural' ? 'v8p' : 'v8');
    if (writer === 'natural') {
      installNaturalWriterSetting(store);
      writeNaturalWriter(store, f.clock(), 'owner', true);
    }
    store.run('PRAGMA foreign_keys=OFF');
    store
      .all<{ operation_id: string }>('SELECT operation_id FROM web_publications ORDER BY rowid')
      .forEach(({ operation_id }, at) => {
        if (at % 3 === 2) return;
        const plan = at % 3 === 0 ? { plan: { aims: [`aim-${at}`] } } : {};
        store.run(
          'INSERT INTO web_provider_candidates VALUES (?,?,?,?,?,?,?,?)',
          operation_id,
          'r',
          JSON.stringify(plan),
          'c',
          'v',
          'd',
          'd',
          f.clock(),
        );
      });
  }
  if (reset) {
    const done = new WebChatReset({ store, clock: chat.clock, nextId: chat.nextId, admission: f.admission }).reset(
      { principalId: a.principalId, characterId, requestId: 'restart' },
      () => assert.fail(),
    );
    f.finish(done.operationId, 'failed');
    for (const name of ['after-1', 'after-2', 'after-3']) chat.publish(a, name);
  }
  const current = chat.batch('current');
  freezeInputSnapshot(store, current.operationId, f.clock());
  const queries = countQueries(store, () => freezeWebV7Request(store, current.operationId, f.clock()));
  const row = store.get<{
    request_json: string;
    request_digest: string;
    protocol_digest: string;
    prompt_digest: string;
  }>(
    'SELECT request_json,request_digest,protocol_digest,prompt_digest FROM web_v7_requests WHERE operation_id=?',
    current.operationId,
  )!;
  assert.equal(row.request_digest, sha(row.request_json));
  // What the opening line of this chat costs to read, to tell it from the reads of the history.
  const openingReads = countQueries(store, () => frozenOpening(store, characterId, 1, a.worldId));
  return {
    queries,
    openingReads,
    request: JSON.parse(row.request_json) as TextGenerationRequest,
    golden: sha(row.request_json),
    protocol: row.protocol_digest,
    prompt: row.prompt_digest,
  };
}

/** Statements the frozen request takes (every read, and the one insert of the request), by chat length. */
const cases: {
  name: string;
  writer: Writer;
  broadcast: boolean;
  reset: boolean;
  goldens: Record<(typeof TURNS)[number], string>;
  queries: Record<(typeof TURNS)[number], number>;
}[] = [
  {
    name: 'the v7 writer',
    writer: 'v7',
    broadcast: false,
    reset: false,
    goldens: {
      1: '44e44423130c87924a82a04867a4a61d7716f579ce5b1662df9b88cbd5e2d63f',
      95: '2247deada1cd6fd9ead0a2bf586bc2e9748270e46f4c3f8cc71e531a3d69751f',
      200: '3f231502175f3c61785607c0aafef10fbc7578250b91a89ad6313ed1b40a6157',
    },
    queries: { 1: 61, 95: 59, 200: 59 },
  },
  {
    name: 'the v7 writer with a broadcast',
    writer: 'v7',
    broadcast: true,
    reset: false,
    goldens: {
      1: '9ff4c09df890d5b626ea24a6d98bae693d035562e751f105f25d360acb869b1e',
      95: '6e70193d4c7b2e5e42d9d71d5b453b80c6ed0a106c1a81b6cd1d10e2a71e5207',
      200: 'bd7644cb1a711ef6bc094c3b6f2f4c30d81f7adf6862a75f2a268bf38172a2fb',
    },
    queries: { 1: 62, 95: 60, 200: 60 },
  },
  {
    name: 'the v7 writer with a broadcast, after a reset',
    writer: 'v7',
    broadcast: true,
    reset: true,
    goldens: {
      1: 'd934e6da5cf4967f837bc32d069d1546c4c6f379af7a03efb6691f3768aaba11',
      95: '73b17c5ffc75302bdfc8587bd64b5cd14fec5f982d8b84ee7c090b47d3aa5ee9',
      200: 'fd63bd968df5fa7799ae15e2eec102d7dfb2eeafbf1221988a0038755546104f',
    },
    queries: { 1: 55, 95: 55, 200: 55 },
  },
  {
    name: 'the v8 writer with a broadcast',
    writer: 'v8',
    broadcast: true,
    reset: false,
    goldens: {
      1: '00177db9d952121789864c7cf5a84909bb187515d4606162f8af8300f43971ba',
      95: '111c843573caf345d79d9e730b8f682fc97cd8aadf0a209c2eb85c3844193030',
      200: 'e721198a094a371e8f297f4faa27e788f61a2be1326522946fc6a3c8708de2c5',
    },
    queries: { 1: 68, 95: 66, 200: 66 },
  },
  {
    name: 'the v8 writer with a broadcast, after a reset',
    writer: 'v8',
    broadcast: true,
    reset: true,
    goldens: {
      1: '7dcc9c261f393f494b1e01f2bf947f5cb768e3fd13134421d09240bb24a2c49c',
      95: 'fe69bf7b121510a43de401a90cbc30efaa372aa90df895b0c8af22016cc799f6',
      200: '9253927bbb9231474bbf57d09125f18e7a8e5f5c9cb5e69d5dd15bd8691ca245',
    },
    queries: { 1: 61, 95: 61, 200: 61 },
  },
  {
    name: 'the natural writer with a broadcast',
    writer: 'natural',
    broadcast: true,
    reset: false,
    goldens: {
      1: '851f7eab29c706cb0859307901f91091d54a84df5f3f23fe1dcbf277399bcd63',
      95: 'e024788ba78f3f6614887dae85ed1beafd78cf9641cfc2fcd19d90e80b7041ba',
      200: 'db42a3cfa0a1d7e1151bc69e8747be2d7fb8c1b74451aa9278396973217eee05',
    },
    queries: { 1: 70, 95: 68, 200: 68 },
  },
];

/** The protocol and prompt digests stored with the frozen request, by writer. */
const PINS = {
  v7: [
    'b753fb4057ca9e8a63884d5db6d29c7055c957202ede44759f13635619f1dae8',
    'c5f8018e564754d8f1fd968388fd1b6c164d231e94dc5add9df67460292ab7fa',
  ],
  v8: [
    '0ac971113108e354784a6f33419db353f35e3406b10b1065f1ae9e862e98e255',
    'bc88c48531295d5a0a11a87a558f947597224d10d82401265639a98c79dec9c0',
  ],
  natural: [
    '0ac971113108e354784a6f33419db353f35e3406b10b1065f1ae9e862e98e255',
    '6b3b1031fb62bf9c80ce46e620c833fa70b459e1d905ea9f2a18ced8aa4ee9ff',
  ],
};

for (const { name, writer, broadcast, reset, goldens, queries } of cases)
  test(`the reply history of ${name} is the same bytes and a fixed number of queries`, (t) => {
    const seen = {} as typeof queries;
    let openingReads = 0;
    for (const turns of TURNS) {
      const frozen = freezeChat(t, { turns, broadcast, writer, reset });
      assert.equal(frozen.golden, goldens[turns], `the frozen request of ${turns} turns`);
      assert.deepEqual([frozen.protocol, frozen.prompt], PINS[writer]);
      seen[turns] = frozen.queries;
      if (turns === 1) openingReads = frozen.openingReads;
    }
    assert.deepEqual(seen, queries);
    assert.equal(seen[200], seen[95], 'a longer chat reads no more');
    // The opening line is read only while the whole chat fits the history window, and never after a reset.
    assert.equal(seen[1], seen[95] + (reset ? 0 : openingReads), 'the one-turn chat differs by the opening line only');
  });

test('what the model is sent for a natural private reply is the same bytes', (t) => {
  // The seeded purposes are placeholders, which the writer refuses.
  const { recentAims: _seeded, ...request } = freezeChat(t, {
    turns: 95,
    broadcast: true,
    writer: 'natural',
    reset: false,
  }).request;
  const draft = {
    plan: null,
    bubbles: [{ text: '好呀', expression: 'neutral' as const }],
    markups: [null],
    mode: 'casual' as const,
    endsSession: false,
  };
  assert.deepEqual(
    [writerDraftMessages(request), writerGuardMessages(request, draft as never)].map((sent) =>
      sha(JSON.stringify(sent)),
    ),
    [
      '6a35ba1595393dab7d6b0f862803b4177e62821a9421c88f403d46c62df27a14',
      '9b6ba5f6febfc1ff2daf09ea21b7de6b97e74fd8f1325ffbbc341f9fc207a2b2',
    ],
  );
});
