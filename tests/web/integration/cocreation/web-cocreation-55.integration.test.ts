import assert from 'node:assert/strict';
import test from 'node:test';
import { installWebAdminActions } from '../../../../apps/server/admin/web-admin-actions.ts';
import { routeWebAccountAdmin } from '../../../../apps/server/admin/web-account-admin-routes.ts';
import { readDraft, saveDraft } from '../../../../apps/server/cast/cast-store.ts';
import { WebCharacterAdmin } from '../../../../apps/server/characters/web-character-admin.ts';
import {
  characterProfileHash,
  installWebCharacterCatalog,
} from '../../../../apps/server/characters/web-character-catalog.ts';
import { WebCardTidy } from '../../../../apps/server/cocreation/web-card-tidy.ts';
import { CARD_TIDY_PROMPT } from '../../../../apps/server/cocreation/web-card-tidy-prompt.ts';
import { CARD_DESK_SCHEMA, installCardDesk } from '../../../../apps/server/cocreation/web-card-desk-schema.ts';
import { installCardTidy } from '../../../../apps/server/cocreation/web-card-tidy-schema.ts';
import { WebCocreationRelations } from '../../../../apps/server/cocreation/web-cocreation-relations.ts';
import { DetailedError, DomainError } from '../../../../packages/domain/errors.ts';
import { defaultSchedule } from '../../../../packages/domain/defaults.ts';
import { localTime } from '../../../../packages/domain/schedule.ts';
import { cocreationTheme } from '../../../../packages/contracts/cocreation-wordings.ts';
import { DAY, T0, origin, tiersFixture } from '../../fixtures/invite-tiers.ts';
import { sampleCastRaw } from '../../fixtures/cast-sample.ts';
import { compileCastViewDetailed } from '../../../../apps/server/cast/cast-compile.ts';
import { cocreationRemains, purgeCocreation } from '../../../../apps/server/cocreation/web-cocreation-purge.ts';
import { CAST_LIMITS } from '../../../../packages/contracts/web-cast.ts';
import { installCocreationMarks } from '../../../../apps/server/cocreation/web-cocreation-marks-schema.ts';
import { installCocreationRelations } from '../../../../apps/server/cocreation/web-cocreation-relations-schema.ts';
import { installCocreationWordings } from '../../../../apps/server/cocreation/web-cocreation-wordings-schema.ts';

const CAST_PAIR_NOTE_MAX = CAST_LIMITS.pairNote;

const midnight = Math.floor(T0 / DAY) * DAY;
const IDS = ['wei-guagua', 'jojo', 'chen-jimi'] as const;
const code = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    if (error instanceof Error) return error.message;
    throw error;
  }
  return 'ok';
};

/** three live characters with real profiles, the cast draft with the same three, the character admin wired into co-creation. */
function setup(t: test.TestContext) {
  const f = tiersFixture(t, { stats: true, extras: true, cocreation: true });
  f.setNow(midnight + 3_600_000);
  // The seed catalog insists on exactly the three approved characters (with their voice bindings).
  f.store.run("DELETE FROM character_templates WHERE id='fixture-character'");
  for (const id of IDS) {
    f.store.run(
      'INSERT INTO character_templates VALUES (?,1,?)',
      id,
      JSON.stringify({
        id,
        name: `角色${id}`,
        version: 1,
        fictional: true,
        persona: '合成角色，非真实材料',
        schedule: defaultSchedule(),
      }),
    );
    f.store.run(
      "INSERT INTO web_provider_voice_bindings VALUES (?,'voice-v1',1,?,'ref','model','user_selected',1,'{}')",
      id,
      id,
    );
  }
  installWebCharacterCatalog(f.store as never);
  // The fixture's players are admitted to its own character: put that template back (it is not in the catalog).
  f.store.run("INSERT INTO character_templates(id,version,config_json) VALUES ('fixture-character',1,'{}')");
  const live = { now: () => f.clock() };
  const characters = new WebCharacterAdmin(f.store as never, live, f.accounts);
  const tokens = new Map<string, string>();
  const identity = {
    authorizeWrite(token: string, csrf: string, from: string) {
      if (csrf !== 'csrf-ok' || from !== origin) throw new DomainError('CSRF_INVALID');
      const principalId = tokens.get(token);
      if (!principalId) throw new DomainError('SESSION_EXPIRED');
      return { principalId, world_id: 'w', player_id: 'p', kind: 'guest' as const };
    },
  };
  let n = 0;
  installCocreationMarks(f.store);
  installCocreationRelations(f.store);
  installCocreationWordings(f.store);
  const co = new WebCocreationRelations(
    f.store,
    live,
    identity as never,
    f.accounts,
    Buffer.alloc(32, 7),
    () => `sub-${++n}`,
  );
  co.enableCharacterDrafts(characters);
  installWebAdminActions(f.store);
  // The cast draft holds the same three characters (a relation note can only name characters the draft has).
  const raw = sampleCastRaw();
  saveDraft(f.store as never, f.clock(), 1, {
    ...raw,
    characters: raw.characters.slice(1, 4).map((entry, index) => ({ ...entry, characterId: IDS[index]! })),
    people: [],
    ratings: {},
    directions: [],
    groups: [],
    stories: [],
    memes: [],
  });
  const adopter = f.member(
    ['cocreation.manage', 'cocreation.read', 'cast.edit', 'cast.read', 'characters.read:*', 'characters.edit:*'],
    'Adopter',
  );
  let players = 0;
  const player = () => {
    const who = f.player(`p${++players}`, { signedUp: true });
    tokens.set(who.token, who.principalId);
    return who;
  };
  let requests = 0;
  const card = (who: { token: string }, characterId: string, answers: unknown) =>
    co.submit(who.token, 'csrf-ok', origin, { characterId, requestId: `r${++requests}`, answers });
  const story = (who: { token: string }, members: string[], text: string) =>
    co.submitRelation(who.token, 'csrf-ok', origin, {
      requestId: `r${++requests}`,
      characterIds: members,
      ratings: [
        { from: members[0], to: members[1], stars: 4 },
        { from: members[1], to: members[0], stars: 2 },
      ],
      reason: '一个爱闹一个嫌吵',
      text,
    });
  /** A new live version, as publishing or restoring writes it. */
  const newLive = (id: string, profile: { template: object; presentation: object }, version: number) => {
    (profile.template as { version: number }).version = version;
    const stored = JSON.stringify(profile);
    f.store.run(
      'INSERT INTO character_template_versions VALUES (?,?,?,?)',
      id,
      version,
      JSON.stringify(profile.template),
      f.clock(),
    );
    f.store.run(
      'UPDATE character_templates SET version=?,config_json=? WHERE id=?',
      version,
      JSON.stringify(profile.template),
      id,
    );
    f.store.run(
      'INSERT INTO web_character_versions VALUES (?,?,?,?,?)',
      id,
      version,
      stored,
      characterProfileHash(profile as never),
      f.clock(),
    );
    f.store.run('UPDATE web_character_catalog SET version=? WHERE character_id=?', version, id);
  };
  /** What 发布 does to the stored rows (a new live version from the draft, the draft consumed), without the 预演 proof it stands on. */
  const publish = (id: string) => {
    const detail = characters.detail(f.owner, id);
    const profile = structuredClone(detail.draft!.profile);
    const version = detail.published!.version + 1;
    newLive(id, profile, version);
    f.store.run('DELETE FROM web_character_drafts WHERE character_id=?', id);
  };
  const points = (who: { principalId: string }) => f.balance(who.principalId);
  const ids = (submitted: { submissionId: string }) => submitted.submissionId;
  return { f, co, characters, player, card, story, publish, newLive, adopter, points, ids, raw };
}
type Setup = ReturnType<typeof setup>;
type Item = { id: string; ordinal: number; destination?: unknown };
type Result = { id: string; ordinal: number; ok: boolean; duplicate?: boolean; code?: string; fields?: string[] };
const adopt = (s: Setup, items: Item[]) => s.co.adoptAnswers(s.adopter, { items }).results as Result[];
const profileText = (s: Setup, id: string) => {
  const detail = s.characters.detail(s.f.owner, id);
  const versions = (
    s.f.store.all('SELECT profile_json FROM web_character_versions WHERE character_id=?', id) as {
      profile_json: string;
    }[]
  )
    .map((row) => row.profile_json)
    .join('\n');
  return `${JSON.stringify(detail.draft?.profile ?? {})}\n${versions}`;
};

/** 20 answers: eight character answers of different cards (themes, 一天, dialogue) spread over three characters, and twelve more. */
function twenty(s: Setup) {
  const items: { item: Item; text: string; author: { principalId: string } }[] = [];
  const theme = cocreationTheme('theme-catchphrase')!;
  let k = 0;
  const push = (
    who: { token: string; principalId: string },
    characterId: string,
    answer: Record<string, unknown>,
    text: string,
  ) => {
    const sent = s.card(who, characterId, [answer]);
    items.push({ item: { id: s.ids(sent), ordinal: 0 }, text, author: who });
  };
  for (const id of IDS) {
    const kinds = [
      (n: number) => ({ cardId: 'theme-catchphrase', text: `口头禅${id}${n}`, wording: theme.fallback }),
      (n: number) => ({ cardId: 'theme-know', text: `性格${id}${n}`, wording: '你眼中的他是什么样的人？' }),
      (n: number) => ({ cardId: 'day-morning', text: `早起${id}${n}` }),
      (n: number) => ({ cardId: 'topics', text: `话题${id}${n}` }),
      (n: number) => ({ cardId: 'quirk', text: `怪癖${id}${n}` }),
      (n: number) => ({ cardId: 'dialogue', player: `玩家说${id}${n}`, replies: [`回答${id}${n}`] }),
    ];
    for (const make of kinds) {
      k += 1;
      const answer = make(k) as Record<string, unknown>;
      const text = (answer.text ?? answer.replies?.[0 as never]) as string;
      push(s.player(), id, answer, String(text));
    }
  }
  // 18 character answers so far; two relation notes make 20.
  items.push({
    item: { id: s.ids(s.story(s.player(), ['wei-guagua', 'jojo'], '她们是邻居')), ordinal: 0 },
    text: '她们是邻居',
    author: s.player(),
  });
  items.push({
    item: { id: s.ids(s.story(s.player(), ['jojo', 'chen-jimi'], '他们是旧识')), ordinal: 0 },
    text: '他们是旧识',
    author: s.player(),
  });
  return items;
}

test('55: adopt 20 answers one after another, with a publish in between: no conflict, drafts hold all, points once each', (t) => {
  const s = setup(t);
  const list = twenty(s);
  assert.equal(list.length, 20);
  // The authors of the relation notes were minted by the test, not the notes: read the real author from the balance below.
  const before = new Map<string, number>();
  const owner = (n: number) =>
    s.f.store.get<{ principal_id: string }>(
      'SELECT principal_id FROM web_cocreation_submissions WHERE id=?',
      list[n]!.item.id,
    )!.principal_id;
  const balanceOf = (n: number) => s.f.balance(owner(n)) as number;
  list.forEach((_, n) => before.set(list[n]!.item.id, balanceOf(n)));
  const failures: string[] = [];
  list.forEach((entry, n) => {
    const [result] = adopt(s, [entry.item]);
    if (!result!.ok) failures.push(`${n}:${result!.code}`);
    // A publish of the character's draft in the middle of the run (the drafts of the others stay).
    if (n === 6 || n === 12) for (const id of IDS) if (s.characters.detail(s.f.owner, id).draft) s.publish(id);
  });
  assert.deepEqual(failures, []);
  // Every character answer is in a draft or in a published version; the relation notes are in the cast draft.
  for (const { item, text } of list.slice(0, 18)) {
    const submission = s.f.store.get<{ character_id: string }>(
      'SELECT character_id FROM web_cocreation_submissions WHERE id=?',
      item.id,
    )!;
    assert.ok(
      profileText(s, submission.character_id).includes(text),
      `${text} is in ${submission.character_id}'s draft or versions`,
    );
  }
  const cast = JSON.stringify(readDraft(s.f.store as never).doc.groups);
  assert.ok(cast.includes('她们是邻居') && cast.includes('他们是旧识'));
  // Each author got +20 once (the default adoption reward), and a second adoption pays nothing.
  list.forEach((entry, n) =>
    assert.equal(s.f.balance(owner(n)), before.get(entry.item.id)! + 20, `answer ${n} paid once`),
  );
  const again = adopt(
    s,
    list.map((entry) => entry.item),
  );
  assert.ok(again.every((r) => r.ok && r.duplicate === true));
  list.forEach((entry, n) => assert.equal(s.f.balance(owner(n)), before.get(entry.item.id)! + 20));
  // handling is per ITEM. Every character note left 新; the two relation notes adopted their story,
  // but each also carries a player's reason, an item nobody handled yet, so they stay in 新 until it is.
  assert.deepEqual(
    s.f.store
      .all<{ id: string; reason: string | null }>(
        "SELECT s.id,r.reason FROM web_cocreation_submissions s LEFT JOIN web_cocreation_relations r ON r.submission_id=s.id WHERE s.status='new'",
      )
      .map((row) => row.reason !== null && row.reason !== ''),
    [true, true],
  );
});

test('55: adopt 20 in one bulk action (three characters and relations) after a publish: each goes to its own destination, no conflict', (t) => {
  const s = setup(t);
  const warm = twenty(s);
  // Start from characters that already have a draft and then a newer published version (a draft consumed by a publish in between).
  adopt(s, [warm[0]!.item, warm[6]!.item, warm[12]!.item]);
  for (const id of IDS) s.publish(id);
  const rest = warm.filter((entry) => !['0', '6', '12'].includes(String(warm.indexOf(entry))));
  const results = adopt(
    s,
    rest.map((entry) => entry.item),
  );
  assert.equal(results.length, 17);
  assert.deepEqual(
    results.filter((r) => !r.ok),
    [],
  );
  // Destinations: the catchphrase goes into 说话风格 (the 核心卡), a day part into 一天的安排, a dialogue into 说话样本.
  const jojo = s.characters.detail(s.f.owner, 'jojo').draft!.profile.template as unknown as {
    authorCanon: { settings: Record<string, unknown> };
    persona: string;
  };
  assert.match(String(jojo.authorCanon.settings.speechStyle), /口头禅jojo/);
  assert.match(JSON.stringify(jojo.authorCanon.settings.dailyLife), /早起jojo/);
  assert.match(JSON.stringify(jojo.authorCanon.settings.dialogueExamples), /玩家说jojo/);
  assert.match(jojo.persona, /怪癖jojo/);
  // The relation notes are one story each in the cast draft, never published.
  const groups = readDraft(s.f.store as never).doc.groups;
  assert.equal(groups.length, 2);
  assert.equal(s.f.store.get<{ n: number }>('SELECT count(*) n FROM web_cast_publications')!.n, 0);
});

test('a 「他会怎么回」 note is adopted into 说话样本; a note of the retired 「他的口头禅」 keeps its theme and goes into 说话风格', (t) => {
  const s = setup(t);
  const reply = s.card(s.player(), 'jojo', [
    { cardId: 'theme-reply', player: '你说今天好累', replies: ['那就别动，我来'] },
  ]);
  const old = s.card(s.player(), 'jojo', [
    { cardId: 'theme-catchphrase', text: '又来了', wording: 'JOJO常挂在嘴边的话' },
  ]);
  assert.deepEqual(
    s.f.store
      .all(
        'SELECT card_id,target_field,kind FROM web_cocreation_answers WHERE submission_id IN (?,?) ORDER BY card_id',
        reply.submissionId,
        old.submissionId,
      )
      .map((row) => ({ ...(row as object) })),
    [
      { card_id: 'theme-catchphrase', target_field: 'speechStyle', kind: 'text' },
      { card_id: 'theme-reply', target_field: 'dialogueExamples', kind: 'dialogue' },
    ],
  );
  assert.equal(cocreationTheme('theme-catchphrase')!.label, '他的口头禅');
  const before = s.characters.detail(s.f.owner, 'jojo').published!.profile.template.authorCanon?.settings ?? {};
  const results = adopt(s, [
    { id: reply.submissionId, ordinal: 0 },
    { id: old.submissionId, ordinal: 0 },
  ]);
  assert.ok(results.every((r) => r.ok));
  const { settings } = s.characters.detail(s.f.owner, 'jojo').draft!.profile.template.authorCanon!;
  const samples = (settings as { dialogueExamples: unknown[] }).dialogueExamples;
  assert.deepEqual(samples, [
    ...((before as { dialogueExamples?: unknown[] }).dialogueExamples ?? []),
    { situation: '日常闲聊', player: '你说今天好累', reply: ['那就别动，我来'] },
  ]);
  assert.match(String((settings as { speechStyle: unknown }).speechStyle), /又来了/);
});

test('a 「他的近况」 note is adopted into 近期动态 under the day of the character, a second one joins it, and one over 50 characters is refused', (t) => {
  const s = setup(t);
  const note = (text: string) =>
    s.card(s.player(), 'jojo', [{ cardId: 'theme-recent', text, wording: '他最近在忙什么' }]).submissionId;
  const first = note('刚学会做红烧肉');
  assert.equal(adopt(s, [{ id: first, ordinal: 0 }])[0]!.ok, true);
  const stored = () => s.characters.detail(s.f.owner, 'jojo').draft!.profile.template;
  const day = localTime(s.f.clock(), stored().schedule.timeZone).date;
  assert.deepEqual(stored().recentNews, [{ date: day, text: '刚学会做红烧肉' }]);
  s.f.setNow(s.f.clock() + DAY);
  assert.equal(adopt(s, [{ id: note('在准备考试'), ordinal: 0 }])[0]!.ok, true);
  const next = localTime(s.f.clock(), stored().schedule.timeZone).date;
  assert.notEqual(next, day);
  assert.deepEqual(stored().recentNews, [
    { date: day, text: '刚学会做红烧肉' },
    { date: next, text: '在准备考试' },
  ]);
  assert.equal(adopt(s, [{ id: note('长'.repeat(51)), ordinal: 0 }])[0]!.code, 'ADOPT_NEWS_INVALID');
  const persona = note('其实在练舞');
  assert.equal(adopt(s, [{ id: persona, ordinal: 0, destination: { field: 'persona' } }])[0]!.ok, true);
  assert.match(stored().persona, /其实在练舞/, 'the administrator can still pick another field');
  assert.equal(stored().recentNews!.length, 2);
  // once the stored items are over, the next adoption keeps only what still counts
  s.f.setNow(s.f.clock() + 9 * DAY);
  assert.equal(adopt(s, [{ id: note('刚搬了新家'), ordinal: 0 }])[0]!.ok, true);
  assert.deepEqual(
    stored().recentNews!.map((item) => item.text),
    ['刚搬了新家'],
  );
});

test('采纳 refuses copies even with confirmation and pays only after a close answer is confirmed', (t) => {
  const s = setup(t);
  const live = s.characters.detail(s.f.owner, 'chen-jimi').published!.profile;
  s.characters.save(s.f.owner, 'chen-jimi', {
    expectedRevision: null,
    profile: {
      ...live,
      template: {
        ...live.template,
        version: live.template.version + 1,
        authorCanon: { kind: 'author_canon', settings: { neverSay: '哎呀妈呀你可真行啊老铁' } },
      },
    },
  } as never);
  const who = s.player();
  const copy = s.card(who, 'jojo', [{ cardId: 'free', text: '哎呀妈呀，你可真行啊，老铁！' }]).submissionId;
  const close = s.card(s.player(), 'jojo', [{ cardId: 'free', text: '哎呀妈呀你可真行，我服了老铁' }]).submissionId;
  const before = s.points(who);
  const item = { id: copy, ordinal: 0, acceptSimilar: true };
  const near = { id: close, ordinal: 0, destination: { field: 'neverSay' } };
  assert.deepEqual(
    adopt(s, [item, near]).map((r) => r.code),
    ['ADOPT_TOO_SIMILAR', 'ADOPT_SIMILAR'],
  );
  assert.equal(s.points(who), before);
  assert.equal(s.characters.detail(s.f.owner, 'jojo').draft, null);
  const confirmed = { ...near, acceptSimilar: true };
  assert.equal(adopt(s, [confirmed])[0]!.ok, true);
  assert.equal(adopt(s, [confirmed])[0]!.duplicate, true);
  assert.equal(adopt(s, [item])[0]!.code, 'ADOPT_TOO_SIMILAR');
});

test('55: an answer already adopted answers duplicate and pays nothing again; a failure is named per item and the rest go on', (t) => {
  const s = setup(t);
  const ann = s.player();
  const a = s.card(ann, 'jojo', [{ cardId: 'quirk', text: '爱吃辣' }]);
  const first = adopt(s, [{ id: a.submissionId, ordinal: 0 }]);
  assert.deepEqual(first, [
    { id: a.submissionId, ordinal: 0, ok: true, duplicate: false, target: 'character', revision: 1 },
  ]);
  const paid = s.points(ann);
  assert.deepEqual(adopt(s, [{ id: a.submissionId, ordinal: 0 }])[0]!.duplicate, true);
  assert.equal(s.points(ann), paid);
  // A bad destination for one item (a dialogue sample from a text answer) fails alone, with its code.
  const b = s.card(s.player(), 'jojo', [{ cardId: 'quirk', text: '爱睡觉' }]);
  const c = s.card(s.player(), 'jojo', [{ cardId: 'quirk', text: '爱跑步' }]);
  const mixed = adopt(s, [
    { id: b.submissionId, ordinal: 0, destination: { field: 'dialogueExamples' } },
    { id: c.submissionId, ordinal: 0 },
  ]);
  assert.deepEqual(
    mixed.map((r) => [r.ok, r.code ?? null]),
    [
      [false, 'ADOPT_EXAMPLE_INVALID'],
      [true, null],
    ],
  );
  assert.equal(
    s.f.store.get<{ status: string }>('SELECT status FROM web_cocreation_submissions WHERE id=?', b.submissionId)!
      .status,
    'new',
  );
  assert.equal(
    s.f.store.get<{ n: number }>(
      'SELECT count(*) n FROM web_cocreation_answers WHERE submission_id=? AND adopted_at IS NOT NULL',
      b.submissionId,
    )!.n,
    0,
  );
  // A character with no editable version, and a memo, are named too.
  const memo = s.co.submitNote(s.player().token, 'csrf-ok', origin, {
    kind: 'memo',
    requestId: 'm1',
    text: '给制作组',
  });
  assert.equal(adopt(s, [{ id: memo.submissionId, ordinal: 0 }])[0]!.code, 'ADOPT_MEMO');
});

test('55: the 说话风格 card holds 300 characters: a full one refuses the next adoption by name, nothing is written', (t) => {
  const s = setup(t);
  const long = s.card(s.player(), 'jojo', [{ cardId: 'catchphrase', text: '长'.repeat(290) }]);
  const next = s.card(s.player(), 'jojo', [{ cardId: 'catchphrase', text: '又一句口头禅，加起来超过三百字' }]);
  assert.equal(adopt(s, [{ id: long.submissionId, ordinal: 0 }])[0]!.ok, true);
  const refused = adopt(s, [{ id: next.submissionId, ordinal: 0 }])[0]!;
  assert.deepEqual([refused.ok, refused.code], [false, 'PROFILE_CARD_TOO_LONG']);
  assert.equal(s.characters.detail(s.f.owner, 'jojo').draft!.revision, 1);
});

test('a free answer can be adopted into 幽默方式, 绝不会说的话 and 公开资料; a fact that is too long is refused by name', (t) => {
  const s = setup(t);
  const note = (text: string) => s.card(s.player(), 'jojo', [{ cardId: 'free', text }]).submissionId;
  const into = (text: string, field: string) => adopt(s, [{ id: note(text), ordinal: 0, destination: { field } }])[0]!;
  assert.equal(into('先怼再递台阶', 'humorStyle').ok, true);
  assert.equal(into('不说客服腔', 'neverSay').ok, true);
  assert.equal(into('会弹尤克里里', 'publicFacts').ok, true);
  const { template } = s.characters.detail(s.f.owner, 'jojo').draft!.profile;
  const settings = template.authorCanon!.settings as Record<string, unknown>;
  assert.deepEqual([settings.humorStyle, settings.neverSay], ['先怼再递台阶', '不说客服腔']);
  assert.deepEqual(template.publicFacts, ['会弹尤克里里']);
  assert.equal(into('长'.repeat(31), 'publicFacts').code, 'ADOPT_FACT_INVALID');
});

test('55: a save against a draft or a published version that moved on is merged; only the same field asks, by name', (t) => {
  const s = setup(t);
  const id = 'jojo';
  const open = () => s.characters.detail(s.f.owner, id);
  const page = () => {
    const detail = open();
    const profile = structuredClone(detail.draft?.profile ?? detail.published!.profile);
    if (!detail.draft) (profile.template as { version: number }).version = detail.published!.version + 1;
    return { revision: detail.draft?.revision ?? null, profile };
  };
  // The workbench page is read; then an adoption writes into the draft.
  const mine = page();
  adopt(s, [{ id: s.card(s.player(), id, [{ cardId: 'quirk', text: '别处加的怪癖' }]).submissionId, ordinal: 0 }]);
  (mine.profile.presentation as { publicDescription: string }).publicDescription = '页面上改的简介';
  // Before: this was DRAFT_CONFLICT / INVALID_DRAFT_VERSION. Now the two edits are different fields: merged.
  const saved = s.characters.save(s.f.owner, id, { expectedRevision: mine.revision, profile: mine.profile });
  assert.equal(saved.profile.presentation.publicDescription, '页面上改的简介');
  assert.match(saved.profile.template.persona, /别处加的怪癖/);
  // A publish in between: the page was read before it (version 2 expected, the live version is now 2, so the draft needs 3).
  const stale = page();
  s.publish(id);
  (stale.profile.presentation as { publicDescription: string }).publicDescription = '发布之后再改的简介';
  const after = s.characters.save(s.f.owner, id, { expectedRevision: stale.revision, profile: stale.profile });
  assert.equal(after.baseVersion, 2);
  assert.equal(after.profile.template.version, 3);
  assert.equal(after.profile.presentation.publicDescription, '发布之后再改的简介');
  assert.match(after.profile.template.persona, /别处加的怪癖/, 'what the publish carried stays');
  // The SAME field changed on both sides is a real conflict, named.
  const one = page();
  const two = page();
  (one.profile.template as { persona: string }).persona = '甲改的人设';
  (two.profile.template as { persona: string }).persona = '乙改的人设';
  s.characters.save(s.f.owner, id, { expectedRevision: one.revision, profile: one.profile });
  let caught: unknown;
  try {
    s.characters.save(s.f.owner, id, { expectedRevision: two.revision, profile: two.profile });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof DetailedError);
  assert.equal((caught as DetailedError).code, 'DRAFT_FIELD_CONFLICT');
  assert.deepEqual((caught as DetailedError).detail.fields, ['人设 · 性格底色']);
  assert.match(open().draft!.profile.template.persona, /甲改的人设/, 'the stored draft is untouched');
});

test('55: a draft started on an older live version is rebased when a restore or publish moved live; adoption names a real conflict', (t) => {
  const s = setup(t);
  const id = 'jojo';
  adopt(s, [{ id: s.card(s.player(), id, [{ cardId: 'quirk', text: '草稿里的怪癖' }]).submissionId, ordinal: 0 }]);
  const draft = s.characters.detail(s.f.owner, id).draft!;
  // A new live version appears with the draft still in place (what a restore does): it changes the 公开简介.
  const live = structuredClone(s.characters.detail(s.f.owner, id).published!.profile);
  (live.presentation as { publicDescription: string }).publicDescription = '新的正式简介';
  s.newLive(id, live, 2);
  assert.equal(draft.baseVersion, 1);
  const next = adopt(s, [
    { id: s.card(s.player(), id, [{ cardId: 'topics', text: '后来的话题' }]).submissionId, ordinal: 0 },
  ]);
  assert.equal(next[0]!.ok, true);
  const now = s.characters.detail(s.f.owner, id).draft!;
  assert.equal(now.baseVersion, 2);
  assert.equal(now.profile.template.version, 3);
  assert.equal(now.profile.presentation.publicDescription, '新的正式简介');
  assert.match(now.profile.template.persona, /草稿里的怪癖/);
});

test('55: the route takes exactly its keys, needs the session, CSRF and Origin, and a reader cannot adopt', async (t) => {
  const s = setup(t);
  const sent = s.card(s.player(), 'jojo', [{ cardId: 'quirk', text: '路由怪癖' }]);
  const admin = (body: unknown, who: { cookie: string; csrf: string }, from = origin) =>
    routeWebAccountAdmin(
      s.f.accounts,
      {
        method: 'POST',
        path: '/api/web/local/admin/cocreation/adopt-answers',
        body,
        adminCookie: who.cookie,
        csrf: who.csrf,
        origin: from,
      } as never,
      undefined,
      s.co,
    );
  const body = { items: [{ id: sent.submissionId, ordinal: 0 }] };
  await assert.rejects(() => admin({ ...body, requestId: 'x' }, s.adopter as never), /INVALID_REQUEST/);
  await assert.rejects(
    () => admin({ items: [{ id: sent.submissionId, ordinal: 0, extra: 1 }] }, s.adopter as never),
    /INVALID_REQUEST/,
  );
  await assert.rejects(() => admin({ items: [] }, s.adopter as never), /INVALID_REQUEST/);
  await assert.rejects(
    () => admin(body, { ...(s.adopter as object), csrf: 'wrong' } as { cookie: string; csrf: string }),
    /CSRF|ADMIN_/,
  );
  await assert.rejects(() => admin(body, s.adopter as never, 'https://evil.invalid'), /ORIGIN|CSRF|ADMIN_/);
  const reader = s.f.member(['cocreation.read'], 'Reader');
  await assert.rejects(() => admin(body, reader as never), /ADMIN_PERMISSION_REQUIRED/);
  const noCharacter = s.f.member(['cocreation.manage', 'cocreation.read'], 'NoCharacter');
  const refused = (await admin(body, noCharacter as never))!.body as { results: Result[] };
  assert.equal(refused.results[0]!.code, 'ADMIN_PERMISSION_REQUIRED');
  const done = (await admin(body, s.adopter as never))!.body as { results: Result[]; adopted: number };
  assert.equal(done.adopted, 1);
});

// ---- handling is per item; 已处理 by processed time; the reason as the pair's 关系注解 -------------------------------------------
const listOf = (s: Setup, status: 'new' | 'processed' | null) =>
  s.co.list(s.adopter, { characterId: null, status, starred: null, query: null, before: null }).items as {
    id: string;
    status: string;
    itemCount: number;
    handledCount: number;
  }[];

test('59: a note moves to 已处理 only when EVERY item is handled; 整条标为已处理 moves it at once; 已处理 is by processed time', (t) => {
  const s = setup(t);
  const who = s.player();
  const sent = s.card(who, 'jojo', [
    { cardId: 'topics', text: '话题甲' },
    { cardId: 'quirk', text: '怪癖乙' },
    { cardId: 'catchphrase', text: '口头禅丙' },
  ]);
  const id = s.ids(sent);
  // 采纳 of the first item (through the server's own adoption) leaves the note in 新 with 1/3
  assert.ok(adopt(s, [{ id, ordinal: 0 }])[0]!.ok);
  let row = listOf(s, 'new').find((entry) => entry.id === id)!;
  assert.deepEqual([row.status, row.handledCount, row.itemCount], ['new', 1, 3], 'one of three handled: still new');
  // 不采纳 / 复制 / 标为已处理 each count; the third one moves it
  assert.equal(s.co.markItem(s.adopter, id, 1, 'rejected').status, 'new');
  assert.equal(s.co.detail(s.adopter, id).answers[1]!.handled, 'rejected');
  const last = s.co.markItem(s.adopter, id, 2, 'copied');
  assert.equal(last.status, 'processed', 'the last unhandled item moves it');
  assert.equal(last.handledCount, 3);
  // taking a mark off reopens the count but never moves a processed note back by itself
  assert.equal(s.co.markItem(s.adopter, id, 2, null).handledCount, 2);
  // bad input
  assert.equal(
    code(() => s.co.markItem(s.adopter, id, 12, 'handled')),
    'INVALID_REQUEST',
  );
  assert.equal(
    code(() => s.co.markItem(s.adopter, id, 0, 'adopted' as never)),
    'INVALID_REQUEST',
  );
  assert.equal(
    code(() => s.co.markItem(s.adopter, id, 5, 'handled')),
    'NOT_FOUND',
  );
  assert.equal(
    code(() => s.co.markItem(s.adopter, 'nope', 0, 'handled')),
    'NOT_FOUND',
  );
  // 整条标为已处理: whatever the count, at once
  const big = s.ids(
    s.card(s.player(), 'jojo', [
      { cardId: 'topics', text: '一' },
      { cardId: 'quirk', text: '二' },
      { cardId: 'catchphrase', text: '三' },
    ]),
  );
  s.co.setStatus(s.adopter, [big], 'processed');
  assert.equal(s.co.detail(s.adopter, big).status, 'processed');
  // 已处理 is ordered by when it was processed (newest first), not when it was sent
  const a = s.ids(s.card(s.player(), 'jojo', [{ cardId: 'topics', text: 'A' }]));
  const b = s.ids(s.card(s.player(), 'jojo', [{ cardId: 'topics', text: 'B' }]));
  const c = s.ids(s.card(s.player(), 'jojo', [{ cardId: 'topics', text: 'C' }]));
  for (const x of [c, a, b]) {
    s.f.setNow(s.f.clock() + 60_000);
    s.co.setStatus(s.adopter, [x], 'processed');
  }
  const order = listOf(s, 'processed').map((entry) => entry.id);
  assert.deepEqual(order.slice(0, 3), [b, a, c], 'processed newest first');
  // the cursor follows the same order (30 per page): ask for the page after the first row
  const second = s.co
    .list(s.adopter, {
      characterId: null,
      status: 'processed',
      starred: null,
      query: null,
      before: (s.co.list(s.adopter, {
        characterId: null,
        status: 'processed',
        starred: null,
        query: null,
        before: null,
      }) as never as { items: unknown[] }) && {
        createdAt: s.f.store.get<{ processed_at: number }>(
          'SELECT processed_at FROM web_cocreation_submissions WHERE id=?',
          b,
        )!.processed_at,
        id: b,
      },
    })
    .items.map((entry: { id: string }) => entry.id);
  assert.deepEqual(second.slice(0, 2), [a, c], 'the cursor pages by processed time');
});

test("59: the reason of a two-person note is adopted as the pair's 关系注解, apart from the story, and reaches both characters", (t) => {
  const s = setup(t);
  const sent = s.story(s.player(), ['wei-guagua', 'jojo'], '她们是邻居');
  const id = s.ids(sent);
  const detail = () => s.co.relationDetail(s.adopter, id);
  assert.equal(detail().reasonMark, null);
  const before = readDraft(s.f.store as never);
  // too long / empty: nothing is written
  assert.equal(
    code(() => s.co.adoptReason(s.adopter, { id, requestId: 'x1', text: '字'.repeat(CAST_PAIR_NOTE_MAX + 1) })),
    'COCREATION_PAIR_NOTE_TOO_LONG',
  );
  assert.equal(
    code(() => s.co.adoptReason(s.adopter, { id, requestId: 'x2', text: '   ' })),
    'COCREATION_TEXT_INVALID',
  );
  assert.equal(readDraft(s.f.store as never).revision, before.revision);
  const done = s.co.adoptReason(s.adopter, { id, requestId: 'reason-1', text: '一个爱闹一个嫌吵' });
  assert.equal(done.duplicate, false);
  const after = readDraft(s.f.store as never);
  assert.equal(after.revision, before.revision + 1, "written once at the draft's current revision");
  assert.deepEqual(
    after.doc.pairNotes?.map((n) => [[n.a, n.b].sort().join('|'), n.text]),
    [[['jojo', 'wei-guagua'].join('|'), '一个爱闹一个嫌吵']],
  );
  // the story is untouched: no decision, no group, still new
  assert.equal(detail().decision, null);
  assert.equal(detail().reasonMark, 'adopted');
  assert.equal(after.doc.groups.length, 0);
  assert.equal(s.co.detail(s.adopter, id).status, 'new', 'one of two items handled');
  // adopting it again writes nothing
  const again = s.co.adoptReason(s.adopter, { id, requestId: 'reason-2', text: '一个爱闹一个嫌吵' });
  assert.equal(again.duplicate, true);
  assert.equal(readDraft(s.f.store as never).revision, after.revision);
  // both characters' cast view carries it; nobody else's does
  const view = (characterId: string) => compileCastViewDetailed(readDraft(s.f.store as never).doc, characterId).view;
  const named = (characterId: string) => view(characterId).relations.find((r) => r.note !== undefined)?.note;
  assert.equal(named('wei-guagua'), '一个爱闹一个嫌吵');
  assert.equal(named('jojo'), '一个爱闹一个嫌吵');
  assert.equal(named('chen-jimi'), undefined);
  // the story, on its own, then the note is handled
  s.co.adoptRelation(s.adopter, { id, requestId: 'story-1', text: '她们是邻居', groupName: null });
  assert.equal(s.co.detail(s.adopter, id).status, 'processed', 'story + reason handled');
  assert.equal(readDraft(s.f.store as never).doc.pairNotes?.length, 1, 'adopting the story did not touch the note');
  // a second note about the same pair adds under the first (never overwrites it)
  const second = s.ids(s.story(s.player(), ['jojo', 'wei-guagua'], '后来她们吵翻了'));
  s.co.adoptReason(s.adopter, { id: second, requestId: 'reason-3', text: '吵归吵，没人敢动对方' });
  assert.equal(readDraft(s.f.store as never).doc.pairNotes![0]!.text, '一个爱闹一个嫌吵\n吵归吵，没人敢动对方');
});

test('59: the reason can be marked 不采纳 / 已处理 on its own, and a reader without cast.edit cannot adopt it; marks go with the note', (t) => {
  const s = setup(t);
  const id = s.ids(s.story(s.player(), ['wei-guagua', 'jojo'], '故事'));
  s.co.markItem(s.adopter, id, 'reason', 'rejected');
  assert.equal(s.co.relationDetail(s.adopter, id).reasonMark, 'rejected');
  assert.equal(s.co.detail(s.adopter, id).status, 'new', 'the story is still open');
  const reader = s.f.member(['cocreation.manage', 'cocreation.read', 'cast.read'], 'NoCast');
  const other = s.ids(s.story(s.player(), ['jojo', 'chen-jimi'], '另一个'));
  assert.equal(
    code(() => s.co.adoptReason(reader, { id: other, requestId: 'r-x', text: '注' })),
    'ADMIN_PERMISSION_REQUIRED',
  );
  // a note without a reason has no reason item
  const plain = s.ids(s.card(s.player(), 'jojo', [{ cardId: 'topics', text: '话题' }]));
  assert.equal(
    code(() => s.co.markItem(s.adopter, plain, 'reason', 'handled')),
    'NOT_FOUND',
  );
  // purge: the marks leave with the submission
  assert.equal(s.f.store.all('SELECT 1 FROM web_cocreation_item_marks WHERE submission_id=?', id).length, 1);
  purgeCocreation(s.f.store as never, { characterId: 'jojo' });
  assert.equal(s.f.store.all('SELECT 1 FROM web_cocreation_item_marks').length, 0);
});

// ---- AI 整理入卡 ------------------------------------------------------------------------------------------------------------

/** The same characters and notes, with the paid call built over a fake model and a fake shared budget that record the order. */
function cardTidySetup(t: test.TestContext) {
  const s = setup(t);
  installCardTidy(s.f.store);
  installCardDesk(s.f.store);
  s.f.store.run("INSERT INTO web_provider_spending VALUES ('deepseek','USD',3000000,0,0)");
  s.f.store.run(
    `INSERT INTO web_provider_prices(id,provider,model,phase,currency,unit,upper_micros_per_unit,valid_from,valid_until,version) VALUES ('price-1','deepseek','deepseek-flash','draft','USD','token',3,0,${midnight + 7_200_000},1)`,
  );
  const events: string[] = [];
  const sent: string[] = [];
  let reply: () => string | Promise<string> = () => JSON.stringify({ changes: [], leftOut: [] });
  let calls = 0;
  const tidy = new WebCardTidy(
    s.f.store as never,
    { now: () => s.f.clock() },
    {
      model: 'deepseek-flash',
      async completePlain(input: { system: string; user: string }) {
        events.push('send');
        sent.push(input.user);
        assert.equal(input.system, CARD_TIDY_PROMPT);
        const text = await reply();
        return { text, inputTokens: 200, outputTokens: 50, model: 'deepseek-flash', receipt: { id: 'fake' } };
      },
    } as never,
    { reserve: () => void events.push('reserve'), settle: () => void events.push('settle') } as never,
    () => `card-${++calls}`,
  );
  s.co.enableCardTidy(tidy);
  const post = (
    body: unknown,
    who: { cookie: string; csrf: string } = s.adopter,
    from = origin,
    action: 'tidy' | `desk/${'list' | 'save' | 'write' | 'drop'}` = 'tidy',
  ) =>
    routeWebAccountAdmin(
      s.f.accounts,
      {
        method: 'POST',
        path: `/api/web/local/admin/cocreation/card/${action}`,
        body,
        adminCookie: who.cookie,
        csrf: who.csrf,
        origin: from,
      } as never,
      undefined,
      s.co,
    );
  const money = () => ({
    ...s.f.store.get<{ held_micros: number; spent_micros: number }>(
      "SELECT held_micros,spent_micros FROM web_provider_spending WHERE provider='deepseek'",
    )!,
  });
  const ledger = () =>
    s.f.store
      .all<Record<string, unknown>>(
        'SELECT state,outcome,error_code,shared_settled,charged_micros,result_json FROM web_card_tidy_calls ORDER BY rowid',
      )
      .map((row) => ({ ...row }));
  const answer = (changes: unknown[], leftOut: unknown[] = []) => {
    reply = () => JSON.stringify({ changes, leftOut });
  };
  return { ...s, events, sent, post, money, ledger, answer, setReply: (next: typeof reply) => (reply = next) };
}

test('AI 整理入卡: the preview names every change and every left-out detail, and nothing is written', async (t) => {
  const s = cardTidySetup(t);
  const ann = s.player();
  const note = s.ids(
    s.card(ann, 'jojo', [
      { cardId: 'day-morning', text: '早上先泡茶' },
      { cardId: 'quirk', text: '其实他是住在五楼' },
    ]),
  );
  const talk = s.ids(s.card(s.player(), 'jojo', [{ cardId: 'dialogue', player: '难过', replies: ['别哭'] }]));
  const live = s.characters.detail(s.f.owner, 'jojo').published!.profile;
  const draft = s.characters.save(s.f.owner, 'jojo', {
    expectedRevision: null,
    profile: { ...live, template: { ...live.template, version: live.template.version + 1, publicFacts: ['住在三楼'] } },
  } as never) as { revision: number };
  s.answer(
    [
      { field: 'publicFacts', part: '', replaces: '住在三楼', text: '住在五楼', notes: [2] },
      { field: 'dailyLife', part: 'morning', replaces: '', text: '先泡茶', notes: [1] },
      { field: 'publicFacts', part: '', replaces: '', text: '字'.repeat(31), notes: [1] },
    ],
    [{ note: 2, detail: '其实', reason: '口气词' }],
  );
  const stored = () =>
    JSON.stringify([
      s.characters.detail(s.f.owner, 'jojo'),
      s.f.store.all('SELECT * FROM web_cocreation_submissions'),
      s.f.store.all('SELECT * FROM web_cocreation_answers'),
      s.points(ann),
      readDraft(s.f.store as never).revision,
    ]);
  const before = stored();
  const notes = [
    { id: note, ordinal: 0 },
    { id: note, ordinal: 1 },
    { id: talk, ordinal: 0 },
  ];
  const { status, body } = (await s.post({ characterId: 'jojo', requestId: 'c1', notes })) as {
    status: number;
    body: any;
  };
  assert.equal(status, 200);
  assert.deepEqual(body, {
    revision: draft.revision,
    notes,
    changes: [
      { field: 'dailyLife', part: 'morning', notes: [1], kind: 'append', replaces: null, text: '先泡茶' },
      { field: 'publicFacts', part: '', notes: [2], kind: 'replace', replaces: '住在三楼', text: '住在五楼' },
    ],
    leftOut: [
      { note: 1, detail: '字'.repeat(31), reason: '公开资料每条只写一行，最多 30 字，请先精简。' },
      { note: 2, detail: '其实', reason: '口气词' },
      { note: 3, detail: '难过\n别哭', reason: '模型没有说明怎么处理这条。' },
    ],
  });
  assert.equal(stored(), before, 'no draft, mark or point moved');
  const message = JSON.parse(s.sent[0]!);
  assert.deepEqual(
    message.notes.map((entry: { text?: string; player?: string }) => entry.text ?? entry.player),
    ['早上先泡茶', '其实他是住在五楼', '难过'],
  );
  assert.deepEqual(
    message.fields.find((place: { field: string }) => place.field === 'publicFacts').lines,
    ['住在三楼'],
    'it reads the draft, not the live version',
  );
  for (const secret of [note, talk, ann.principalId])
    assert.ok(!s.sent[0]!.includes(secret), 'no id reaches the model');
});

test('AI 整理入卡: reserved before the send, settled once, a replay never sends again', async (t) => {
  const s = cardTidySetup(t);
  const ann = s.player();
  const note = { id: s.ids(s.card(ann, 'jojo', [{ cardId: 'quirk', text: '怕黑' }])), ordinal: 0 };
  s.answer([{ field: 'persona', part: '', replaces: '', text: '怕黑。', notes: [1] }]);
  const request = { characterId: 'jojo', requestId: 'c1', notes: [note] };
  const first = (await s.post(request)) as { body: unknown };
  assert.deepEqual(s.events, ['reserve', 'send', 'settle']);
  assert.deepEqual(s.money(), { held_micros: 0, spent_micros: 250 * 3 });
  assert.deepEqual(((await s.post(request)) as { body: unknown }).body, first.body);
  assert.deepEqual(s.events, ['reserve', 'send', 'settle'], 'a replay is the stored answer');
  const other = { ...note, id: s.ids(s.card(s.player(), 'jojo', [{ cardId: 'quirk', text: '怕高' }])) };
  await assert.rejects(s.post({ ...request, notes: [other] }), (error: unknown) => error instanceof DomainError);
  assert.equal(s.events.length, 3, 'the same request id for other notes sends nothing');

  // The text made from a note goes with the note; the money row stays.
  purgeCocreation(s.f.store as never, { principalId: ann.principalId });
  assert.deepEqual(s.ledger(), [
    {
      state: 'known',
      outcome: 'succeeded',
      error_code: null,
      shared_settled: 1,
      charged_micros: 750,
      result_json: null,
    },
  ]);
});

test('AI 整理入卡: an UNKNOWN call keeps its hold and is never sent again; an unreadable answer is billed and shows nothing', async (t) => {
  const s = cardTidySetup(t);
  const note = { id: s.ids(s.card(s.player(), 'jojo', [{ cardId: 'quirk', text: '怕黑' }])), ordinal: 0 };
  const ask = (requestId: string) => s.post({ characterId: 'jojo', requestId, notes: [note] });
  s.setReply(() => Promise.reject(new Error('network')));
  await assert.rejects(ask('u1'), /CARD_TIDY_UNKNOWN/);
  const unknown = s.money();
  assert.ok(unknown.held_micros > 0 && unknown.spent_micros === 0);
  await assert.rejects(ask('u1'), /CARD_TIDY_UNKNOWN/);
  assert.deepEqual(s.events, ['reserve', 'send'], 'never resent, never settled');
  assert.deepEqual(s.money(), unknown, 'never released');

  s.setReply(() => '不是 JSON');
  await assert.rejects(ask('g1'), /CARD_TIDY_INVALID/);
  await assert.rejects(ask('g1'), /CARD_TIDY_INVALID/);
  assert.deepEqual(s.money(), { held_micros: unknown.held_micros, spent_micros: 750 });
  assert.equal(s.events.filter((event) => event === 'send').length, 2);
  assert.deepEqual(
    s.ledger().map((row) => [row.state, row.outcome, row.error_code, row.result_json]),
    [
      ['unknown', null, 'CARD_TIDY_PROVIDER_FAILED', null],
      ['known', 'failed', 'CARD_TIDY_INVALID', null],
    ],
  );
});

test('AI 整理入卡: a review that fails shows nothing, and the bill is still recorded and settled', async (t) => {
  const s = cardTidySetup(t);
  const note = { id: s.ids(s.card(s.player(), 'jojo', [{ cardId: 'quirk', text: '搬家了' }])), ordinal: 0 };
  const { timeZone } = s.characters.detail(s.f.owner, 'jojo').published!.profile.template.schedule;
  const date = localTime(s.f.clock(), timeZone).date;
  s.answer([{ field: 'recentNews', part: '', replaces: '', date, text: '搬家了', lasting: null, notes: [1] }]);
  t.mock.method(s.characters, 'requireOwnLasting', () => {
    throw new TypeError('unreadable draft');
  });
  await assert.rejects(s.post({ characterId: 'jojo', requestId: 'c1', notes: [note] }), /CARD_TIDY_INVALID/);
  assert.deepEqual(s.events, ['reserve', 'send', 'settle']);
  assert.deepEqual(s.money(), { held_micros: 0, spent_micros: 750 });
  assert.partialDeepStrictEqual(s.ledger(), [{ state: 'known', outcome: 'failed', error_code: 'CARD_TIDY_INVALID' }]);
});

test('AI 整理入卡: a proposed 近期动态 is one the draft save takes, and one the save would refuse is left out', async (t) => {
  const s = cardTidySetup(t);
  const note = { id: s.ids(s.card(s.player(), 'jojo', [{ cardId: 'quirk', text: '他搬到五楼了' }])), ordinal: 0 };
  const next = (id: string, more: object) => {
    const { template, presentation } = s.characters.detail(s.f.owner, id).published!.profile;
    return { presentation, template: { ...template, version: template.version + 1, ...more } };
  };
  const save = (id: string, expectedRevision: number | null, profile: unknown) =>
    s.characters.save(s.f.owner, id, { expectedRevision, profile } as never) as { revision: number; profile: any };
  const mine = next('jojo', { publicFacts: ['住在三楼'] });
  const draft = save('jojo', null, mine);
  const theirs = next('chen-jimi', {}) as { template: any };
  const line = '每次出门之前一定要把窗户关三遍';
  const canon = theirs.template.authorCanon ?? { kind: 'author_canon' };
  theirs.template.authorCanon = { ...canon, settings: { ...canon.settings, humorStyle: line } };
  save('chen-jimi', null, theirs);

  const today = localTime(s.f.clock(), mine.template.schedule.timeZone).date;
  const item = (text: string, lasting: object) => ({
    field: 'recentNews',
    part: '',
    replaces: '',
    date: today,
    text,
    lasting,
    notes: [1],
  });
  s.answer([
    item('搬到了五楼', { field: 'publicFacts', text: '住在五楼', replaces: '住在三楼' }),
    item('换了新窗户', { field: 'humorStyle', text: line, replaces: '' }),
  ]);
  const { body } = (await s.post({ characterId: 'jojo', requestId: 'c1', notes: [note] })) as { body: any };
  const moved = {
    date: today,
    text: '搬到了五楼',
    lasting: { field: 'publicFacts', text: '住在五楼', replaces: '住在三楼' },
  };
  assert.deepEqual(body.changes, [
    { field: 'recentNews', part: '', notes: [1], kind: 'append', replaces: null, item: moved },
  ]);
  assert.deepEqual(body.leftOut, [
    { note: 1, detail: `${today} 换了新窗户\n${line}`, reason: '近期动态过期后留下的话和别的角色太像了。' },
  ]);
  const message = JSON.parse(s.sent[0]!);
  assert.deepEqual([message.today, message.notes[0].date], [today, today]);

  const withNews = (...recentNews: object[]) => ({ ...mine, template: { ...mine.template, recentNews } });
  const refused = { date: today, text: '换了新窗户', lasting: { field: 'humor', text: line } };
  assert.equal(
    code(() => save('jojo', draft.revision, withNews(moved, refused))),
    'RECENT_NEWS_TOO_CLOSE',
  );
  assert.deepEqual(save('jojo', draft.revision, withNews(moved)).profile.template.recentNews, [moved]);
});

test('AI 整理入卡: a note purged while the call runs leaves no text behind, and the bill is still settled', async (t) => {
  const s = cardTidySetup(t);
  const ann = s.player();
  const note = { id: s.ids(s.card(ann, 'jojo', [{ cardId: 'quirk', text: '怕黑' }])), ordinal: 0 };
  s.setReply(() => {
    purgeCocreation(s.f.store as never, { principalId: ann.principalId });
    return JSON.stringify({
      changes: [{ field: 'persona', part: '', replaces: '', text: '怕黑。', notes: [1] }],
      leftOut: [],
    });
  });
  await assert.rejects(s.post({ characterId: 'jojo', requestId: 'c1', notes: [note] }), /NOT_FOUND/);
  assert.deepEqual(s.money(), { held_micros: 0, spent_micros: 750 });
  assert.equal(s.ledger()[0]!.result_json, null);
});

test('AI 整理入卡: who may ask, and which notes it takes; a refusal reserves and sends nothing', async (t) => {
  const s = cardTidySetup(t);
  const quirk = (characterId: string) => ({
    id: s.ids(s.card(s.player(), characterId, [{ cardId: 'quirk', text: '怕黑' }])),
    ordinal: 0,
  });
  const note = quirk('jojo');
  const pair = { id: s.ids(s.story(s.player(), ['wei-guagua', 'jojo'], '她们是邻居')), ordinal: 0 };
  const ask = (notes: unknown, more: object = {}) => ({ characterId: 'jojo', requestId: 'c1', notes, ...more });
  const reader = s.f.member(['cocreation.read', 'characters.read:*'], 'Reader');
  const noCard = s.f.member(['cocreation.manage', 'cocreation.read', 'characters.edit:chen-jimi'], 'Other');
  for (const who of [reader, noCard]) await assert.rejects(s.post(ask([note]), who), /ADMIN_PERMISSION_REQUIRED/);
  await assert.rejects(s.post(ask([note]), { ...s.adopter, csrf: 'wrong' }));
  await assert.rejects(s.post(ask([note]), s.adopter, 'https://evil.invalid'));
  for (const [body, code] of [
    [ask([quirk('chen-jimi')]), 'CARD_TIDY_NOTE_INVALID'],
    [ask([pair]), 'CARD_TIDY_NOTE_INVALID'],
    [ask([]), 'INVALID_REQUEST'],
    [ask([note, note]), 'INVALID_REQUEST'],
    [ask(Array.from({ length: 21 }, () => note)), 'INVALID_REQUEST'],
    [ask([{ ...note, text: 'x' }]), 'INVALID_REQUEST'],
    [ask([{ ...note, ordinal: 9 }]), 'NOT_FOUND'],
    [ask([{ id: 'nobody', ordinal: 0 }]), 'NOT_FOUND'],
  ] as const)
    await assert.rejects(s.post(body), new RegExp(code));
  assert.deepEqual(s.events, []);
  assert.deepEqual(s.money(), { held_micros: 0, spent_micros: 0 });
  assert.deepEqual(s.ledger(), []);

  // Without a price in force nothing is reserved either.
  s.f.setNow(midnight + 3 * 3_600_000);
  await assert.rejects(s.post(ask([note])), /WEB_PROVIDER_PRICE_REQUIRED/);
  assert.deepEqual(s.events, []);
});

test('AI 整理入卡: a ledger table with other contents stops the start', (t) => {
  const s = setup(t);
  s.f.store.run('CREATE TABLE web_card_tidy_calls(id TEXT PRIMARY KEY) STRICT');
  assert.equal(
    code(() => installCardTidy(s.f.store)),
    'WEB_CARD_TIDY_SCHEMA_MISMATCH',
  );
});

// ---- 整理台 ---------------------------------------------------------------------------------------------------------------

type Desk = {
  id: string;
  characterId: string;
  revision: number;
  notes: { n: number; id: string; ordinal: number }[];
  changes: {
    id: number;
    kind: string;
    notes: number[];
    text?: string;
    edit: unknown;
    checked: boolean;
    takenBack: boolean;
  }[];
  leftOut: { note: number; detail: string; reason: string }[];
};
const ticked = { edit: null, checked: true, takenBack: false };
const back = { edit: null, checked: false, takenBack: true };
const detailOf = (error: unknown) => (error instanceof DetailedError ? error.detail : undefined);

/** A draft whose 公开资料 the model may contradict, and the desk's routes. Every run goes through the real action. */
function deskSetup(t: test.TestContext) {
  const s = cardTidySetup(t);
  const live = s.characters.detail(s.f.owner, 'jojo').published!.profile;
  const save = (publicFacts: string[], expectedRevision: number | null) =>
    (
      s.characters.save(s.f.owner, 'jojo', {
        expectedRevision,
        profile: { ...live, template: { ...live.template, version: live.template.version + 1, publicFacts } },
      } as never) as { revision: number }
    ).revision;
  const revision = save(['住在三楼'], null);
  let runs = 0;
  const run = async (notes: { id: string; ordinal: number }[], changes: unknown[], leftOut: unknown[] = []) => {
    s.answer(changes, leftOut);
    await s.post({ characterId: 'jojo', requestId: `run-${++runs}`, notes });
  };
  const act = async (action: 'list' | 'save' | 'write' | 'drop', body: unknown, who = s.adopter) =>
    ((await s.post(body, who, origin, `desk/${action}`)) as { body: any }).body;
  const desks = async (who = s.adopter): Promise<Desk[]> => (await act('list', {}, who)).desks;
  const open = async () => {
    const [desk, ...more] = await desks();
    assert.ok(desk && more.length === 0, 'one open desk');
    return desk;
  };
  const note = (who = s.player(), text = '怕黑') => ({
    who,
    id: s.ids(s.card(who, 'jojo', [{ cardId: 'quirk', text }])),
    ordinal: 0,
  });
  const ref = ({ id, ordinal }: { id: string; ordinal: number }) => ({ id, ordinal });
  const adopted = (...notes: { id: string }[]) =>
    notes.map(
      ({ id }) =>
        s.f.store.get<{ adopted_at: number | null }>(
          'SELECT adopted_at FROM web_cocreation_answers WHERE submission_id=? AND ordinal=0',
          id,
        )!.adopted_at !== null,
    );
  const paid = (...notes: { who: { principalId: string } }[]) =>
    notes.map(
      ({ who }) =>
        s.f.store.get<{ n: number }>(
          "SELECT count(*) n FROM web_points_events WHERE principal_id=? AND source='cocreation_adopted'",
          who.principalId,
        )!.n,
    );
  const draft = () => s.characters.detail(s.f.owner, 'jojo').draft!;
  /** Everything an action may change: the desk, the draft, the answers, the submissions and the points. */
  const all = () =>
    JSON.stringify(
      [
        ...['web_card_desks', 'web_card_desk_notes', 'web_card_desk_items', 'web_character_revisions'],
        ...['web_character_drafts', 'web_cocreation_answers', 'web_cocreation_submissions', 'web_points_events'],
        ...['web_points_balance', 'web_admin_audit'],
      ].map((table) => s.f.store.all(`SELECT * FROM ${table}`)),
    );
  const refused = async (work: () => Promise<unknown>, code: string) => {
    const before = all();
    let caught: unknown;
    await assert.rejects(work, (error: unknown) => {
      caught = error;
      return error instanceof DomainError && error.code === code;
    });
    assert.equal(all(), before, `${code} changes nothing`);
    return detailOf(caught);
  };
  return { ...s, save, revision, run, act, desks, open, note, ref, adopted, paid, draft, refused };
}
const replaceFloor = (notes: number[], text = '住在五楼') => ({
  field: 'publicFacts',
  part: '',
  replaces: '住在三楼',
  text,
  notes,
});
const addPersona = (notes: number[], text: string) => ({ field: 'persona', part: '', replaces: '', text, notes });

test('整理台: one per character; a second run adds to it, a replay does not, and each admin reads the characters they edit', async (t) => {
  const s = deskSetup(t);
  const [a, b, c] = [s.note(), s.note(), s.note()];
  await s.run([s.ref(a), s.ref(b)], [replaceFloor([1])], [{ note: 2, detail: '口头禅', reason: '口气词' }]);
  const first = await s.open();
  assert.deepEqual(
    [first.characterId, first.revision, first.notes, first.leftOut],
    [
      'jojo',
      1,
      [
        { n: 1, id: a.id, ordinal: 0 },
        { n: 2, id: b.id, ordinal: 0 },
      ],
      [{ note: 2, detail: '口头禅', reason: '口气词' }],
    ],
  );
  assert.deepEqual(first.changes, [
    {
      id: 1,
      field: 'publicFacts',
      part: '',
      kind: 'replace',
      replaces: '住在三楼',
      text: '住在五楼',
      notes: [1],
      edit: null,
      checked: false,
      takenBack: false,
    },
  ] as never);
  assert.deepEqual([...s.adopted(a, b), ...s.paid(a, b)], [false, false, 0, 0], 'a run marks and pays nobody');

  // b again (it keeps its number) and c, a new note.
  await s.run([s.ref(c), s.ref(b)], [addPersona([1, 2], '怕黑。')]);
  const second = await s.open();
  assert.deepEqual([second.id, second.revision, second.notes.length], [first.id, 2, 3]);
  assert.deepEqual(
    second.changes.map((change) => [change.id, change.kind, change.notes]),
    [
      [1, 'replace', [1]],
      [3, 'append', [3, 2]],
    ],
  );
  assert.deepEqual(second.leftOut, first.leftOut);

  await s.post({ characterId: 'jojo', requestId: 'run-2', notes: [s.ref(c), s.ref(b)] });
  assert.deepEqual(await s.open(), second, 'a replayed request id adds nothing');

  const other = s.f.member(['cocreation.manage', 'cocreation.read', 'characters.edit:chen-jimi'], 'Other');
  const reader = s.f.member(['cocreation.read', 'characters.edit:*', 'characters.read:*'], 'Reader');
  assert.deepEqual(await s.desks(other as never), []);
  await s.refused(() => s.desks(reader as never), 'ADMIN_PERMISSION_REQUIRED');
  const at = { id: second.id, revision: 2 };
  const everything = { ...at, items: [{ id: 1, ...ticked }], expectedRevision: s.revision, acceptSimilar: false };
  for (const who of [other, reader] as never[]) {
    await s.refused(() => s.act('save', { ...at, items: [] }, who), 'ADMIN_PERMISSION_REQUIRED');
    await s.refused(() => s.act('write', everything, who), 'ADMIN_PERMISSION_REQUIRED');
    await s.refused(() => s.act('drop', at, who), 'ADMIN_PERMISSION_REQUIRED');
  }
});

test('整理台 保存: edits and ticks are kept, used notes are 已采用 and paid once; an unchecked replacement is refused whole', async (t) => {
  const s = deskSetup(t);
  const [a, b, c] = [s.note(), s.note(), s.note()];
  await s.run([s.ref(a), s.ref(b), s.ref(c)], [replaceFloor([1]), addPersona([2], '怕黑。')]);
  const desk = await s.open();
  const at = { id: desk.id, revision: desk.revision };
  const [persona, floor] = [
    desk.changes.find((x) => x.kind === 'append')!.id,
    desk.changes.find((x) => x.kind === 'replace')!.id,
  ];
  const write = { expectedRevision: s.revision, acceptSimilar: false };
  const typed = { id: persona, edit: { text: ' 怕黑，也怕打雷。 ' }, checked: false, takenBack: false };
  for (const items of [[], [typed], [{ id: floor, ...ticked, checked: false }]]) {
    assert.deepEqual(await s.refused(() => s.act('save', { ...at, items }), 'CARD_DESK_UNCHECKED'), { items: [floor] });
    await s.refused(() => s.act('write', { ...at, items, ...write }), 'CARD_DESK_UNCHECKED');
  }
  const saved: Desk = await s.act('save', { ...at, items: [typed, { id: floor, ...ticked }] });
  assert.deepEqual(await s.open(), saved);
  assert.equal(saved.revision, 2);
  assert.deepEqual(
    saved.changes.map((x) => [x.id, x.edit, x.checked, x.takenBack]),
    [
      [persona, { text: '怕黑，也怕打雷。' }, false, false],
      [floor, null, true, false],
    ],
  );
  assert.deepEqual([...s.adopted(a, b, c), ...s.paid(a, b, c)], [true, true, false, 1, 1, 0], 'c is used by nothing');
  assert.equal(s.draft().revision, s.revision, '保存 leaves the draft alone');

  // A screen that has not seen the save cannot act; the stored ticks count for the next one.
  await s.refused(() => s.act('save', { ...at, items: [] }), 'CARD_DESK_CONFLICT');
  await s.refused(() => s.act('drop', at), 'CARD_DESK_CONFLICT');
  await s.act('save', { id: desk.id, revision: 2, items: [] });
  assert.deepEqual(s.paid(a, b), [1, 1]);

  // Taken back later: its note is no longer used, so the mark goes; used again, it is marked again and not paid again.
  await s.act('save', { id: desk.id, revision: 3, items: [{ id: floor, ...back }] });
  assert.deepEqual([...s.adopted(a, b), ...s.paid(a, b)], [false, true, 1, 1]);
  await s.act('save', { id: desk.id, revision: 4, items: [{ id: floor, ...ticked }] });
  assert.deepEqual([...s.adopted(a, b), ...s.paid(a, b)], [true, true, 1, 1]);

  const now = { id: desk.id, revision: 5 };
  for (const [items, code] of [
    [[{ id: persona, edit: { text: '  ' }, checked: false, takenBack: false }], 'CARD_DESK_TEXT_INVALID'],
    [
      [{ id: persona, edit: { text: '字'.repeat(20_001) }, checked: false, takenBack: false }],
      'CARD_DESK_TEXT_INVALID',
    ],
    [[{ id: persona, edit: { player: '在吗', reply: ['在'] }, checked: false, takenBack: false }], 'INVALID_REQUEST'],
    [[{ id: 99, ...ticked }], 'INVALID_REQUEST'],
    [[{ id: desk.changes.length + 1, ...ticked }], 'INVALID_REQUEST'],
    [
      [
        { id: floor, ...ticked },
        { id: floor, ...back },
      ],
      'INVALID_REQUEST',
    ],
    [[{ id: floor, checked: true }], 'INVALID_REQUEST'],
    ['x', 'INVALID_REQUEST'],
  ] as const)
    await s.refused(() => s.act('save', { ...now, items }), code);
});

test('整理台 写进角色草稿: every kept change in one revision, the desk closed, notes 已采用 and paid once', async (t) => {
  const s = deskSetup(t);
  const [a, b, c] = [s.note(), s.note(), s.note()];
  await s.run(
    [s.ref(a), s.ref(b), s.ref(c)],
    [
      replaceFloor([1]),
      { field: 'dialogueExamples', part: '安慰', replaces: '', player: '难过', reply: ['别哭'], notes: [2] },
      { field: 'dailyLife', part: 'morning', replaces: '', text: '先泡茶', notes: [2] },
      addPersona([3], '怕黑。'),
    ],
  );
  const desk = await s.open();
  const id = (field: string) =>
    (desk.changes as unknown as { id: number; field: string }[]).find((x) => x.field === field)!.id;
  // Saved first, then a second run, then written: three chances to pay.
  await s.act('save', { id: desk.id, revision: 1, items: [{ id: id('publicFacts'), ...ticked }] });
  const d = s.note();
  await s.run([s.ref(d), s.ref(a)], [{ field: 'neverSay', part: '', replaces: '', text: '随便', notes: [1, 2] }]);
  const persona = s.draft().profile.template.persona;
  const written = await s.act('write', {
    id: desk.id,
    revision: 3,
    items: [
      {
        id: id('dialogueExamples'),
        edit: { player: '好难过', reply: ['过来', '抱抱'] },
        checked: false,
        takenBack: false,
      },
      { id: id('persona'), ...back },
    ],
    expectedRevision: s.revision,
    acceptSimilar: false,
  });
  assert.deepEqual(written, { characterId: 'jojo', revision: s.revision + 1 });
  const { revision, profile } = s.draft();
  const settings = profile.template.authorCanon!.settings;
  assert.equal(revision, s.revision + 1, 'one new revision');
  assert.deepEqual(
    [
      profile.template.publicFacts,
      settings.dialogueExamples,
      settings.dailyLife,
      settings.neverSay,
      profile.template.persona,
    ],
    [
      ['住在五楼'],
      [{ situation: '安慰', player: '好难过', reply: ['过来', '抱抱'] }],
      { morning: '先泡茶' },
      '随便',
      persona,
    ],
  );
  assert.deepEqual(await s.desks(), [], 'the desk is closed');
  for (const table of CARD_DESK_SCHEMA.names.filter((name) => /^web_card_desk(s|_notes|_items)$/.test(name)))
    assert.deepEqual(s.f.store.all(`SELECT * FROM ${table}`), [], `${table} keeps no text`);
  // c was paid at the 保存 and taken back at the write: the mark goes, the point stays.
  assert.deepEqual([...s.adopted(a, b, c, d), ...s.paid(a, b, c, d)], [true, true, false, true, 1, 1, 1, 1]);
  await s.refused(() => s.act('drop', { id: desk.id, revision: 4 }), 'NOT_FOUND');
  // A later desk with the same note pays nothing more.
  await s.run([s.ref(a)], [addPersona([1], '爱喝茶。')]);
  const next = await s.open();
  assert.notEqual(next.id, desk.id);
  await s.act('save', { id: next.id, revision: 1, items: [] });
  await s.act('drop', { id: next.id, revision: 2 });
  assert.deepEqual(
    [...s.adopted(a), ...s.paid(a)],
    [true, 1],
    'adopted by the earlier desk: this one takes nothing back',
  );
});

test('整理台 写进角色草稿: a draft that moved, a field over its limit or a copied line writes, pays and closes nothing', async (t) => {
  const s = deskSetup(t);
  const a = s.note();
  await s.run([s.ref(a)], [replaceFloor([1]), { field: 'neverSay', part: '', replaces: '', text: '随便', notes: [1] }]);
  const desk = await s.open();
  const id = (kind: string) => desk.changes.find((change) => change.kind === kind)!.id;
  const typed = (text: string) => ({ id: id('append'), edit: { text }, checked: false, takenBack: false });
  const write = (items: unknown[], more: object = {}) =>
    s.act('write', {
      id: desk.id,
      revision: 1,
      items: [{ id: id('replace'), ...ticked }, ...items],
      expectedRevision: s.draft().revision,
      acceptSimilar: false,
      ...more,
    });
  await s.refused(() => write([typed('随便')], { expectedRevision: null }), 'DRAFT_CONFLICT');
  await s.refused(() => write([], { expectedRevision: 0 }), 'INVALID_DRAFT_REVISION');
  await s.refused(() => write([], { acceptSimilar: 1 }), 'INVALID_REQUEST');
  await s.refused(
    () =>
      s.act('write', {
        id: desk.id,
        revision: 1,
        items: [id('replace'), id('append')].map((n) => ({ id: n, ...back })),
        expectedRevision: s.revision,
        acceptSimilar: false,
      }),
    'CARD_DESK_EMPTY',
  );

  // Somebody else saved the draft: nothing is rebased, even though another field changed.
  const moved = s.save(['住在三楼', '爱喝茶'], s.revision);
  await s.refused(() => write([], { expectedRevision: s.revision }), 'DRAFT_CONFLICT');
  assert.equal(s.draft().revision, moved);

  assert.deepEqual(await s.refused(() => write([typed('字'.repeat(301))]), 'CARD_DESK_FIELD_INVALID'), {
    items: [{ id: id('append'), reason: '这一栏最多 300 字，请先精简现有内容。' }],
  });
  s.save(['住在二楼'], moved);
  assert.deepEqual(await s.refused(() => write([]), 'CARD_DESK_FIELD_INVALID'), {
    items: [{ id: id('replace'), reason: '要替换的原文在现有内容里找不到，或不止一处。' }],
  });
  s.save(['住在三楼'], s.draft().revision);

  // Another character already says it: refused when it is the same line, and only with a yes when it is close.
  const live = s.characters.detail(s.f.owner, 'chen-jimi').published!.profile;
  s.characters.save(s.f.owner, 'chen-jimi', {
    expectedRevision: null,
    profile: {
      ...live,
      template: {
        ...live.template,
        version: live.template.version + 1,
        authorCanon: { kind: 'author_canon', settings: { neverSay: '哎呀妈呀你可真行啊老铁' } },
      },
    },
  } as never);
  for (const acceptSimilar of [false, true])
    await s.refused(() => write([typed('哎呀妈呀，你可真行啊，老铁！')], { acceptSimilar }), 'CARD_DESK_TOO_SIMILAR');
  const close = [typed('哎呀妈呀你可真行，我服了老铁')];
  await s.refused(() => write(close), 'CARD_DESK_SIMILAR');
  assert.deepEqual([...s.adopted(a), ...s.paid(a)], [false, 0]);
  await write(close, { acceptSimilar: true });
  assert.equal(s.draft().profile.template.authorCanon!.settings.neverSay, '哎呀妈呀你可真行，我服了老铁');
  assert.deepEqual([...s.adopted(a), ...s.paid(a)], [true, 1]);
});

test('整理台: a 近期动态 is kept whole, edited as an item, and written as the draft stores it; the note is paid once', async (t) => {
  const s = deskSetup(t);
  const [a, b] = [s.note(), s.note()];
  const date = localTime(s.f.clock(), s.draft().profile.template.schedule.timeZone).date;
  const news = (text: string, notes: number[], lasting: object | null) => ({
    ...{ field: 'recentNews', part: '', replaces: '' },
    ...{ date, text, lasting, notes },
  });
  await s.run(
    [s.ref(a), s.ref(b)],
    [
      news('搬到了五楼', [1], { field: 'publicFacts', text: '住在五楼', replaces: '住在三楼' }),
      news('在准备比赛', [2], null),
    ],
  );
  const desk = await s.open();
  const moved = { date, text: '搬到了五楼', lasting: { field: 'publicFacts', text: '住在五楼', replaces: '住在三楼' } };
  assert.partialDeepStrictEqual(desk.changes, [
    { id: 1, field: 'recentNews', kind: 'append', replaces: null, notes: [1], item: moved, edit: null },
    { id: 2, field: 'recentNews', kind: 'append', replaces: null, notes: [2], item: { date, text: '在准备比赛' } },
  ] as never);

  const at = { id: desk.id, revision: 1 };
  const typed = (item: unknown) => [{ id: 1, edit: { item }, checked: false, takenBack: false }];
  const long = '近期动态每条只写一行，最多 50 字。';
  for (const [item, reason] of [
    [{ ...moved, text: '字'.repeat(51) }, long],
    [{ ...moved, text: '一\n二' }, long],
    [{ ...moved, date: '2027-02-30' }, '近期动态的日期不对。'],
    [{ ...moved, lasting: { ...moved.lasting, text: '字'.repeat(301) } }, '近期动态过期后留下的话放不进它的栏目。'],
  ] as const)
    assert.deepEqual(await s.refused(() => s.act('save', { ...at, items: typed(item) }), 'CARD_DESK_FIELD_INVALID'), {
      items: [{ id: 1, reason }],
    });
  for (const [items, code] of [
    [typed({ ...moved, text: ' ' }), 'CARD_DESK_TEXT_INVALID'],
    [typed({ ...moved, lasting: { ...moved.lasting, text: '' } }), 'CARD_DESK_TEXT_INVALID'],
    [typed({ ...moved, lasting: { ...moved.lasting, field: 'background' } }), 'INVALID_REQUEST'],
    [typed({ ...moved, lasting: null }), 'INVALID_REQUEST'],
    [typed({ ...moved, more: 1 }), 'INVALID_REQUEST'],
    [typed(null), 'INVALID_REQUEST'],
    [[{ id: 1, edit: { text: '搬家了' }, checked: false, takenBack: false }], 'INVALID_REQUEST'],
  ] as const)
    await s.refused(() => s.act('save', { ...at, items }), code);

  const next = { ...moved, text: '字'.repeat(50), lasting: { ...moved.lasting, text: '住在六楼' } };
  const saved: Desk = await s.act('save', { ...at, items: typed({ ...next, text: ` ${next.text} ` }) });
  assert.deepEqual(saved.changes[0]!.edit, { item: next });
  assert.deepEqual([...s.adopted(a, b), ...s.paid(a, b)], [true, true, 1, 1]);

  const write = (more: object = {}) =>
    s.act('write', {
      ...{ id: desk.id, revision: 2, items: [], expectedRevision: s.draft().revision, acceptSimilar: false },
      ...more,
    });
  // The words its lasting line replaces went from the draft since: the item is named, and the other one is not written alone.
  s.save(['住在二楼'], s.revision);
  assert.deepEqual(await s.refused(() => write(), 'CARD_DESK_FIELD_INVALID'), {
    items: [{ id: 1, reason: '要替换的原文在现有内容里找不到，或不止一处。' }],
  });
  s.save(['住在三楼'], s.draft().revision);
  await write();
  const { template } = s.draft().profile;
  assert.deepEqual(template.recentNews, [next, { date, text: '在准备比赛' }]);
  assert.deepEqual(template.publicFacts, ['住在三楼'], 'the lasting line waits for the item to be over');
  assert.deepEqual([...s.adopted(a, b), ...s.paid(a, b)], [true, true, 1, 1]);
});

test('整理台: a corrected 近期动态 needs 已核对; one past its 8 days, or too close to another character, is not written', async (t) => {
  const s = deskSetup(t);
  const a = s.note();
  const { timeZone } = s.draft().profile.template.schedule;
  const day = (ago: number) => localTime(s.f.clock() - ago * DAY, timeZone).date;
  const old = { date: day(1), text: '搬到四楼' };
  const withTemplate = (id: string, more: object) => {
    const detail = s.characters.detail(s.f.owner, id);
    const { template, presentation } = (detail.draft ?? detail.published!).profile;
    const version = detail.published!.version + 1;
    s.characters.save(s.f.owner, id, {
      expectedRevision: detail.draft?.revision ?? null,
      profile: { presentation, template: { ...template, version, ...more } },
    } as never);
  };
  withTemplate('jojo', { recentNews: [old] });
  const line = '每次出门之前一定要把窗户关三遍';
  const news = (text: string, more: object) => ({
    ...{ field: 'recentNews', part: '', replaces: '', date: day(0), text, lasting: null, notes: [1] },
    ...more,
  });
  await s.run(
    [s.ref(a)],
    [
      news('搬到五楼', { date: day(1), replaces: '1' }),
      news('得了奖', { date: day(8) }),
      news('换了新窗户', { lasting: { field: 'humorStyle', text: line, replaces: '' } }),
    ],
  );
  const desk = await s.open();
  const [fixed, , window] = desk.changes;
  assert.partialDeepStrictEqual(fixed, { kind: 'replace', replaces: old, item: { date: day(1), text: '搬到五楼' } });
  const write = (items: unknown[]) =>
    s.act('write', {
      ...{ id: desk.id, revision: 1, items, expectedRevision: s.draft().revision, acceptSimilar: true },
    });
  assert.deepEqual(await s.refused(() => write([]), 'CARD_DESK_UNCHECKED'), { items: [1] });

  // Another character took the line, and a day went by, after the run.
  const { authorCanon } = s.characters.detail(s.f.owner, 'chen-jimi').published!.profile.template;
  withTemplate('chen-jimi', {
    authorCanon: { kind: 'author_canon', settings: { ...authorCanon?.settings, humorStyle: line } },
  });
  s.f.setNow(s.f.clock() + DAY);
  assert.deepEqual(await s.refused(() => write([{ id: 1, ...ticked }]), 'CARD_DESK_FIELD_INVALID'), {
    items: [
      { id: 2, reason: '这一天已经过去超过 8 天，不算近期动态了。' },
      { id: window!.id, reason: '近期动态过期后留下的话和别的角色太像了。' },
    ],
  });
  assert.deepEqual([...s.adopted(a), ...s.paid(a)], [false, 0]);
  await write([
    { id: 1, ...ticked },
    { id: 2, ...back },
    { id: 3, ...back },
  ]);
  assert.deepEqual(s.draft().profile.template.recentNews, [{ date: day(2), text: '搬到五楼' }]);
  assert.deepEqual([...s.adopted(a), ...s.paid(a)], [true, 1]);
});

test('整理台 放弃: only the marks it set go back, points stay, and the same note is never paid twice', async (t) => {
  const s = deskSetup(t);
  const [a, b, c] = [s.note(), s.note(), s.note()];
  // b was adopted into the draft by hand before, c is un-adopted and adopted again by hand after the desk marked it.
  adopt(s, [{ ...s.ref(b), destination: { field: 'persona' } }]);
  const draft = s.draft().revision;
  await s.run([s.ref(a), s.ref(b), s.ref(c)], [addPersona([1, 2, 3], '怕黑。')]);
  const desk = await s.open();
  await s.act('save', { id: desk.id, revision: 1, items: [] });
  s.co.unadopt(s.adopter, c.id, 0);
  s.f.setNow(s.f.clock() + 1);
  s.co.markAdopted(s.adopter, c.id, 0);
  const points = [a, b, c].map((note) => s.points(note.who));
  assert.deepEqual(s.paid(a, b, c), [1, 1, 1]);

  assert.deepEqual(await s.act('drop', { id: desk.id, revision: 2 }), { characterId: 'jojo' });
  assert.deepEqual(await s.desks(), []);
  assert.deepEqual(s.adopted(a, b, c), [false, true, true]);
  assert.deepEqual(
    [a, b, c].map((note) => s.points(note.who)),
    points,
    'nothing paid is taken back',
  );
  assert.equal(s.draft().revision, draft, 'the draft is untouched');

  await s.run([s.ref(a)], [addPersona([1], '怕黑。')]);
  const again = await s.open();
  await s.act('save', { id: again.id, revision: 1, items: [] });
  assert.deepEqual([...s.adopted(a), ...s.paid(a)], [true, 1]);

  // A desk nobody saved marks nothing and takes nothing back.
  const d = s.note();
  await s.act('drop', { id: again.id, revision: 2 });
  await s.run([s.ref(d)], [addPersona([1], '怕黑。')]);
  await s.act('drop', { id: (await s.open()).id, revision: 1 });
  assert.deepEqual([...s.adopted(a, d), ...s.paid(a, d)], [false, false, 1, 0]);
});

test('整理台: a purged submission takes its proposals, left-out details and edits; a deleted character takes the whole desk', async (t) => {
  const s = deskSetup(t);
  const [a, b] = [s.note(), s.note()];
  await s.run(
    [s.ref(a), s.ref(b)],
    [addPersona([1], '只有甲。'), addPersona([2], '只有乙。'), addPersona([1, 2], '甲和乙。')],
    [1, 2].map((note) => ({ note, detail: `细节${note}`, reason: '口气词' })),
  );
  const desk = await s.open();
  await s.act('save', {
    id: desk.id,
    revision: 1,
    items: [{ id: 1, edit: { text: '甲的改写。' }, checked: false, takenBack: false }],
  });
  purgeCocreation(s.f.store as never, { principalId: a.who.principalId });
  const left = await s.open();
  assert.deepEqual(
    [left.revision, left.notes, left.changes.map((change) => change.text), left.leftOut],
    [3, [{ n: 2, id: b.id, ordinal: 0 }], ['只有乙。'], [{ note: 2, detail: '细节2', reason: '口气词' }]],
  );
  assert.doesNotMatch(JSON.stringify(s.f.store.all('SELECT * FROM web_card_desk_items')), /甲/);
  // A purge of someone with no note here changes nothing; the last note gone closes the desk.
  purgeCocreation(s.f.store as never, { principalId: s.note().who.principalId });
  assert.deepEqual(await s.open(), left);
  purgeCocreation(s.f.store as never, { principalId: b.who.principalId });
  assert.deepEqual(await s.desks(), []);

  const c = s.note();
  await s.run([s.ref(c)], [addPersona([1], '怕黑。')]);
  purgeCocreation(s.f.store as never, { characterId: 'chen-jimi' });
  assert.equal((await s.open()).changes.length, 1);
  assert.equal(cocreationRemains(s.f.store as never, { characterId: 'jojo' }), true);
  purgeCocreation(s.f.store as never, { characterId: 'jojo' });
  assert.deepEqual(await s.desks(), []);
  assert.equal(cocreationRemains(s.f.store as never, { characterId: 'jojo' }), false);
});

test('整理台: a table with other contents stops the start', (t) => {
  const s = setup(t);
  s.f.store.run('CREATE TABLE web_card_desk_notes(id TEXT PRIMARY KEY) STRICT');
  assert.equal(
    code(() => installCardDesk(s.f.store)),
    'WEB_CARD_DESK_SCHEMA_MISMATCH',
  );
});
