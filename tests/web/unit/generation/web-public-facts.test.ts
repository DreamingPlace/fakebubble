import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { emptyCharacter, editedCharacter } from '../../../../apps/player-web/src/features/admin/character-form.ts';
import { rebaseProfile } from '../../../../apps/server/characters/web-character-rebase.ts';
import { validatedTemplate } from '../../../../apps/server/characters/template-validation.ts';
import { writerTeammates } from '../../../../apps/server/generation/writer-roster.ts';
import {
  GUARD_OWN_FACTS_NOTE,
  GUARD_PUBLIC_FACTS_NOTE,
  WRITER_OWN_FACTS_NOTE,
  WRITER_PUBLIC_FACTS_NOTE,
  writerDraftMessages,
  writerGuardMessages,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import type { CharacterTemplate, TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { validPublicFacts } from '../../../../packages/contracts/public-facts.ts';
import { changedGroups } from '../../../../packages/contracts/web-character-history.ts';
import type { CastRequestContext } from '../../../../packages/contracts/web-cast.ts';
import { compileFullView } from '../../../../apps/server/cast/cast-compile.ts';
import { castDigest } from '../../../../apps/server/cast/cast-store.ts';
import { castPromptHash } from '../../../../apps/server/generation/cast-prompt.ts';
import { textRequest } from '../../../text-fixtures.ts';
import { SAMPLE_NAMES, sampleCast, sampleId } from '../../fixtures/cast-sample.ts';
import { CAST, groupChatFixture, groupReplies } from '../../fixtures/group-chat.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';

const [WEI, JOJO, JIMI] = CAST;
const FACTS = {
  [WEI]: ['会弹尤克里里'],
  [JOJO]: ['养了一只叫拿铁的猫', '周末爱打羽毛球'],
} as Record<string, string[]>;
const DRAFT = {
  bubbles: [{ text: '好呀', expression: 'neutral' }],
  markups: [null],
  plan: null,
  mode: 'casual',
  endsSession: false,
} as unknown as WriterDraft;
/** Both messages of both passes, as one text. */
const everything = (request: TextGenerationRequest) =>
  [...writerDraftMessages(request, 'deepseek'), ...writerGuardMessages(request, DRAFT)]
    .map((message) => message.content)
    .join('\n');

test('limits: 1 to 5 single lines of at most 30, and an empty list is never stored', () => {
  const line = '猫'.repeat(30);
  assert.ok(validPublicFacts([line]));
  assert.ok(validPublicFacts(Array(5).fill(line)));
  const bad = [
    [],
    Array(6).fill('猫'),
    [`${line}猫`],
    [''],
    [' 猫'],
    ['猫 '],
    ['猫\n狗'],
    ['猫\u2028狗'],
    ['猫\u0007'],
    [1],
    '猫',
    null,
  ];
  for (const value of bad) assert.equal(validPublicFacts(value), false, JSON.stringify(value));
  const template = syntheticSelection()[0]!.template;
  assert.deepEqual(validatedTemplate({ ...template, publicFacts: [line] }).publicFacts, [line]);
  assert.equal('publicFacts' in validatedTemplate(template), false);
  for (const value of bad)
    assert.throws(() => validatedTemplate({ ...template, publicFacts: value }), /INVALID_TEMPLATE/);
});

test('the editor: blank rows are dropped, no lines means no key, and a change to them is a change to 身份与展示', () => {
  const base = emptyCharacter();
  const values = {
    id: 'role',
    name: '甲',
    birthDate: '',
    persona: '人设',
    displayName: '甲',
    publicDescription: '',
    welcomes: base.presentation.welcomes!,
    canon: '{}',
    voice: null,
  };
  const none = editedCharacter(base, { ...values, publicFacts: ['', '  '] });
  assert.equal('publicFacts' in none.template, false);
  const two = editedCharacter(base, { ...values, publicFacts: [' 会弹尤克里里 ', '', '周末爱打羽毛球'] });
  assert.deepEqual(two.template.publicFacts, ['会弹尤克里里', '周末爱打羽毛球']);
  assert.deepEqual(
    editedCharacter(two, values).template.publicFacts,
    two.template.publicFacts,
    'no opinion keeps them',
  );
  assert.equal('publicFacts' in editedCharacter(two, { ...values, publicFacts: [] }).template, false);
  assert.deepEqual(changedGroups(none, two), ['身份与展示']);
  // A stale page saving its own lines keeps them over a newer draft that changed something else.
  const theirs = structuredClone(none);
  theirs.template.persona = '别处改过的人设';
  const merged = rebaseProfile(none as never, two as never, theirs as never);
  assert.deepEqual(
    [merged.template.publicFacts, merged.template.persona],
    [two.template.publicFacts, '别处改过的人设'],
  );
});

/** A private reply of WEI and a three-member group turn, on the real request builder with the v8 writer on. */
async function requests(t: TestContext, facts: Record<string, string[]>) {
  const selection = syntheticSelection();
  for (const item of selection) {
    const own = facts[item.characterId];
    if (own) (item.template as unknown as CharacterTemplate).publicFacts = own;
  }
  const f = groupChatFixture(t, 'all', selection);
  const { store, clock, application } = f;
  writeWriter(store, clock.now(), 'owner', 'v8');
  writeGroupSettings(store, clock.now(), 'owner', { priceMultiplier: 2, maxSpeakers: 3, speakerWeights: [0, 0, 100] });
  const player = f.player('a@example.com');
  const groupId = application.groups.create(player, { requestId: 'group', name: '周末小队', characterIds: [...CAST] })
    .group.groupId;
  const pipeline = groupReplies(f);
  const reply = async () => {
    await pipeline.reply();
    application.turns.pass();
  };
  const close = () => {
    f.advance(TURN_QUIET_MS);
    application.turns.pass();
  };
  const ipHash = 'a'.repeat(64);
  application.turns.addBubble(player, { requestId: 'private', characterId: WEI, text: '在吗', ipHash });
  close();
  await reply();
  application.turns.addGroupBubble(player, { requestId: randomUUID(), groupId, text: '大家好', mentions: [], ipHash });
  close();
  for (let speaker = 0; speaker < 3; speaker++) await reply();
  const names = new Map(
    writerTeammates(store, '', clock.now()).map(({ characterId, card }) => [characterId, card.name]),
  );
  return { written: pipeline.written, names };
}

test('lines reach private and group prompts: the speaker’s as their own, a teammate’s under the owner’s name', async (t) => {
  const { written, names } = await requests(t, FACTS);
  assert.equal(written.length, 4, 'one private reply, three group speakers');
  assert.deepEqual(
    written.map((request) => request.conversation?.kind),
    [undefined, 'group', 'group', 'group'],
  );
  for (const request of written) {
    const self = request.scope.characterId;
    const others = CAST.filter((id) => id !== self && FACTS[id]);
    const expected = new Map(others.map((id) => [names.get(id)!, FACTS[id]!]));
    assert.deepEqual(
      new Map(request.roster!.flatMap((card) => (card.publicFacts ? [[card.name, card.publicFacts]] : []))),
      expected,
    );
    const [draftSystem] = writerDraftMessages(request, 'deepseek');
    const [guardSystem, guardUser] = writerGuardMessages(request, DRAFT);
    assert.ok(draftSystem!.content.includes(`\n${WRITER_PUBLIC_FACTS_NOTE}`));
    assert.ok(guardSystem!.content.endsWith(`\n\n${GUARD_PUBLIC_FACTS_NOTE}`));
    assert.deepEqual(
      new Map(JSON.parse(guardUser!.content).teammateFacts.map((item: never) => Object.values(item))),
      expected,
    );
    // The speaker's own lines, in both passes, labelled as their own and never on the roster.
    const own = FACTS[self];
    assert.equal(draftSystem!.content.includes(`\n\n${WRITER_OWN_FACTS_NOTE}\n${JSON.stringify(own)}`), !!own);
    assert.equal(draftSystem!.content.includes(WRITER_OWN_FACTS_NOTE), !!own);
    assert.deepEqual(JSON.parse(guardUser!.content).selfPublicFacts, own);
    assert.equal(guardSystem!.content.includes(`\n\n${GUARD_OWN_FACTS_NOTE}\n\n`), !!own);
  }
  assert.ok(written.some((request) => request.scope.characterId === JIMI && request.roster!.length === 2));
});

test('the speaker’s own lines do not depend on any teammate having some, in every layout', () => {
  const facts = ['养了一只叫拿铁的猫'];
  const { roster: _drop, ...plain } = cast(null, false);
  const { writerProfile: _profile, cast: _cast, ...older } = plain;
  const natural = { ...plain, naturalWriter: true } as TextGenerationRequest;
  const conversation = { kind: 'group' as const, name: '群', members: [{ id: plain.character.id, name: '甲' }] };
  for (const request of [older, plain, natural, { ...natural, conversation }] as TextGenerationRequest[]) {
    const own = { ...request, character: { ...request.character, publicFacts: facts } };
    const [draftSystem] = writerDraftMessages(own, 'deepseek');
    const [guardSystem, guardUser] = writerGuardMessages(own, DRAFT);
    assert.ok(draftSystem!.content.includes(`\n\n${WRITER_OWN_FACTS_NOTE}\n${JSON.stringify(facts)}`));
    assert.ok(guardSystem!.content.endsWith(`\n\n${GUARD_OWN_FACTS_NOTE}`));
    assert.deepEqual(JSON.parse(guardUser!.content).selfPublicFacts, facts);
    assert.ok(!everything(own).includes('teammateFacts'));
  }
});

test('no lines: no key, no note, and the prompts are the ones without the field', async (t) => {
  const { written } = await requests(t, {});
  assert.equal(written.length, 4);
  for (const request of written) {
    assert.ok(!JSON.stringify(request).includes('publicFacts'));
    const text = everything(request);
    for (const word of [
      'publicFacts',
      'selfPublicFacts',
      'teammateFacts',
      WRITER_OWN_FACTS_NOTE,
      GUARD_OWN_FACTS_NOTE,
      WRITER_PUBLIC_FACTS_NOTE,
      GUARD_PUBLIC_FACTS_NOTE,
    ])
      assert.ok(!text.includes(word));
  }
});

/** A 新+档案 request of the sample cast's first character, with the cast view and a roster of the teammates it holds. */
function cast(facts: string[] | null, natural: boolean): TextGenerationRequest {
  const view = compileFullView(sampleCast(), sampleId(0));
  const context: CastRequestContext = {
    version: 1,
    digest: castDigest(JSON.stringify(view)),
    promptHash: castPromptHash(),
    view,
  };
  const { relationship: _drop, ...base } = textRequest();
  const mate = view.others.find((other) => SAMPLE_NAMES.includes(other.name))!;
  return {
    ...base,
    writer: 'v8',
    writerProfile: true,
    ...(natural ? { naturalWriter: true } : {}),
    // The player names the teammate, so the selected view holds them.
    messages: base.messages.map((message) => ({ ...message, text: `${mate.name}在干嘛` })),
    cast: context,
    roster: [
      { name: mate.name, aliases: [], oneLiner: '队友', birthday: '05-17', ...(facts ? { publicFacts: facts } : {}) },
    ],
  } as TextGenerationRequest;
}

test('a teammate the cast already holds keeps only their name and lines on the natural draft’s roster', () => {
  const facts = ['养了一只叫拿铁的猫'];
  const withFacts = cast(facts, true);
  const name = withFacts.roster![0]!.name;
  const system = writerDraftMessages(withFacts, 'deepseek')[0]!.content;
  assert.ok(
    system.includes(
      `队友名单（JSON，只有名片）：${JSON.stringify([{ name, publicFacts: facts }])}\n${WRITER_PUBLIC_FACTS_NOTE}`,
    ),
  );
  assert.ok(!writerDraftMessages(cast(null, true), 'deepseek')[0]!.content.includes('队友名单（JSON'));
  // The other layout prints the whole card, as before.
  assert.ok(
    writerDraftMessages(cast(facts, false), 'deepseek')[0]!.content.includes(
      JSON.stringify([{ name, oneLiner: '队友', birthday: '05-17', publicFacts: facts }]),
    ),
  );
});

test('the request refuses lines over the limits, the speaker’s or a teammate’s', () => {
  for (const facts of [[], Array(6).fill('猫'), ['猫'.repeat(31)]]) {
    assert.throws(() => writerDraftMessages(cast(facts, true), 'deepseek'), { message: 'INVALID_TEXT_REQUEST' });
    const request = cast(null, true);
    const own = { ...request, character: { ...request.character, publicFacts: facts } };
    assert.throws(() => writerDraftMessages(own, 'deepseek'), { message: 'INVALID_TEXT_REQUEST' });
  }
});

test('the four notes are pinned, and the hashes are documented', () => {
  const doc = readFileSync(new URL('../../../../docs/status/public-facts.md', import.meta.url), 'utf8');
  for (const [note, pin] of [
    [WRITER_OWN_FACTS_NOTE, '1185f04fed894bcadf5811d0105f7f45a76d5c857971dbaf86cfb610dac0be6f'],
    [GUARD_OWN_FACTS_NOTE, 'e1877374fbe63d61797b00d4800165d39e559b1018e435cc6e8f8e7ebd4a081b'],
    [WRITER_PUBLIC_FACTS_NOTE, '95f525cad3d56473e183c2099db2f2192977fa98b3629103c8c8d8bdbd75a7f6'],
    [GUARD_PUBLIC_FACTS_NOTE, '939a2a1c87d37c84b3409329efcfe1a061304a0a0ed27cf0748e18a5133b1f00'],
  ] as const) {
    assert.equal(createHash('sha256').update(note).digest('hex'), pin);
    assert.ok(doc.includes(pin));
  }
});
