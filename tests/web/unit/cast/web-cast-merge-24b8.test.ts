import assert from 'node:assert/strict';
import test from 'node:test';
import type { CastChoice, CastDoc } from '../../../../packages/contracts/web-cast.ts';
import { changeLine, diffCast, mergeCast, summarizeChanges } from '../../../../apps/server/cast/cast-import-merge.ts';
import { idsInFile } from '../../../../apps/server/cast/cast-file.ts';
import { canonicalCastJson, validateCastDoc } from '../../../../apps/server/cast/cast-validation.ts';
import { normalize } from '../../fixtures/cast-sample.ts';

/**
 * Part 24b-8: the three-way merge of a cast file, rule by rule and kind by kind. `base` is the draft the file was exported from;
 * `draft` and `file` start as copies of it and are changed in each test. An entry the file "added" carries an id of its own the way
 * prepareCastFile gives one to an entry without any (`f1`, `f2`, ...).
 */
const T = (id: string, text: string) => ({ id, text });
function mini(): CastDoc {
  const raw = {
    schema: 2,
    world: { background: '一座小城。' },
    characters: ['a', 'b', 'c'].map((key, index) => ({
      characterId: `role-${key}`,
      identity: {
        oneLiner: `${key}的一句话`,
        names: [T(`n-${key}`, `角色${key}`)],
        aliases: [{ id: `al-${key}`, text: `${key}${key}`, kind: 'other', attitude: 'ok' }],
        selfConcept: `${key}的自我认知`,
        prototype: null,
      },
      profile: `${key}的简介`,
      personality: `${key}的性格`,
      speech: { catchphrases: [T(`cp-${key}`, '好的')], samples: [], avoid: [] },
      experiences: [{ id: `ex-${key}`, title: '那年', text: `${key}的经历${index}` }],
      performance: '',
      hidden: [],
      unmapped: '',
    })),
    people: [{ id: 'p-mom', kind: 'person', names: [T('pn-mom', '妈妈')], oneLiner: '开店的' }],
    ratings: { 'role-a': { 'role-b': 4, 'role-c': 3, 'p-mom': 2 }, 'role-b': { 'role-a': 2.5 } },
    directions: [
      { id: 'd-ab', from: 'role-a', to: 'role-b', addresses: [T('ad-1', '小b'), T('ad-2', '老b')], treatment: '互怼' },
      { id: 'd-ba', from: 'role-b', to: 'role-a', addresses: [T('ad-3', '小a')], treatment: '嘴硬' },
    ],
    groups: [
      {
        id: 'g-club',
        name: '社团',
        members: ['role-a', 'role-b'],
        background: '周四聚会',
        stories: [
          {
            id: 'gs-1',
            title: '创刊',
            summary: '熬夜印刊',
            details: '',
            period: { start: '2025-09', end: '' },
            boundary: '',
          },
        ],
      },
    ],
    stories: [
      {
        id: 's-rain',
        title: '雨夜',
        summary: '雨夜的事',
        details: '细节',
        period: { start: '2026-04', end: '' },
        participants: ['role-a', 'role-b'],
        boundary: '点到为止',
        overrides: [{ id: 'ov-c', characterId: 'role-c', level: 'heard' }],
      },
      {
        id: 's-trip',
        title: '旅行',
        summary: '去了海边',
        details: '',
        period: { start: '', end: '' },
        participants: ['role-a'],
        boundary: '',
        overrides: [],
      },
    ],
    memes: [
      { id: 'm-1', key: '行吧', parties: ['role-a', 'role-b'], meaning: '无奈', trigger: '被说服', prohibited: '' },
    ],
    pairNotes: [{ id: 'pn-ab', a: 'role-a', b: 'role-b', text: '互相嫌弃' }],
  };
  return normalize(raw, idsInFile(raw));
}
const clone = <T>(value: T): T => structuredClone(value);
const ch = (doc: CastDoc, id: string) => doc.characters.find((c) => c.characterId === id)!;
const merge = (base: CastDoc, draft: CastDoc, file: CastDoc, resolutions: Record<string, CastChoice> = {}) =>
  mergeCast(base, draft, file, resolutions);
/** The three documents: base, then a draft and a file that start as its copies. */
function three() {
  const base = mini();
  return { base, draft: clone(base), file: clone(base) };
}
const place = (result: ReturnType<typeof mergeCast>) => result.conflicts.map((c) => `${c.who}·${c.place}`);

test('nothing changed anywhere: the draft, byte for byte, and no conflict', () => {
  const { base, draft, file } = three();
  const result = merge(base, draft, file);
  assert.equal(canonicalCastJson(result.doc), canonicalCastJson(draft));
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.unresolved, []);
});

test('the inputs are never changed (the merge is pure)', () => {
  const { base, draft, file } = three();
  ch(draft, 'role-a').identity.oneLiner = '草稿改的';
  ch(file, 'role-a').identity.oneLiner = '文件改的';
  file.stories.push({ ...clone(file.stories[0]!), id: 'f1', title: '新故事' });
  const before = [base, draft, file].map(canonicalCastJson);
  merge(base, draft, file, {});
  assert.deepEqual([base, draft, file].map(canonicalCastJson), before);
});

test('changed on one side only: that side wins (a field of a character, the world, a story, a group, a person, a meme)', () => {
  const { base, draft, file } = three();
  // the file changes these ...
  ch(file, 'role-a').profile = '文件里的简介';
  file.world.background = '文件里的世界';
  file.stories[0]!.summary = '文件里的概要';
  file.groups[0]!.background = '文件里的组合背景';
  file.groups[0]!.stories[0]!.summary = '文件里的组合故事';
  file.people[0]!.oneLiner = '文件里的人物';
  file.memes[0]!.meaning = '文件里的含义';
  // ... and the draft these
  ch(draft, 'role-b').personality = '草稿里的性格';
  draft.stories[1]!.details = '草稿里的细节';
  draft.memes[0]!.trigger = '草稿里的触发';
  const { doc, conflicts } = merge(base, draft, file);
  assert.deepEqual(conflicts, []);
  assert.equal(ch(doc, 'role-a').profile, '文件里的简介');
  assert.equal(doc.world.background, '文件里的世界');
  assert.equal(doc.stories[0]!.summary, '文件里的概要');
  assert.equal(doc.groups[0]!.background, '文件里的组合背景');
  assert.equal(doc.groups[0]!.stories[0]!.summary, '文件里的组合故事');
  assert.equal(doc.people[0]!.oneLiner, '文件里的人物');
  assert.equal(doc.memes[0]!.meaning, '文件里的含义');
  assert.equal(ch(doc, 'role-b').personality, '草稿里的性格');
  assert.equal(doc.stories[1]!.details, '草稿里的细节');
  assert.equal(doc.memes[0]!.trigger, '草稿里的触发');
});

test('changed identically on both sides: fine, no conflict', () => {
  const { base, draft, file } = three();
  for (const doc of [draft, file]) {
    ch(doc, 'role-a').identity.oneLiner = '一样的新句子';
    doc.world.background = '一样的新世界';
    doc.ratings['role-a']!['role-b'] = 5;
  }
  const { doc, conflicts } = merge(base, draft, file);
  assert.deepEqual(conflicts, []);
  assert.equal(ch(doc, 'role-a').identity.oneLiner, '一样的新句子');
  assert.equal(doc.world.background, '一样的新世界');
  assert.equal(doc.ratings['role-a']!['role-b'], 5);
});

test('different fields of the same entry never conflict; the same field conflicts whole, named by character and field', () => {
  const { base, draft, file } = three();
  ch(draft, 'role-a').profile = '草稿简介';
  ch(file, 'role-a').personality = '文件性格';
  ch(draft, 'role-b').identity.oneLiner = '草稿一句话';
  ch(file, 'role-b').identity.oneLiner = '文件一句话';
  const result = merge(base, draft, file);
  assert.deepEqual(place(result), ['角色b·一句话']);
  const [conflict] = result.conflicts;
  assert.deepEqual([conflict!.base, conflict!.draft, conflict!.file], ['b的一句话', '草稿一句话', '文件一句话']);
  assert.equal(conflict!.kind, 'characters');
  assert.ok(!/role-b|role-/.test(`${conflict!.who}${conflict!.place}`), 'never an id');
  assert.equal(ch(result.doc, 'role-a').profile, '草稿简介');
  assert.equal(ch(result.doc, 'role-a').personality, '文件性格');
  // unresolved: the 草稿 value stands in, and the key is listed
  assert.equal(ch(result.doc, 'role-b').identity.oneLiner, '草稿一句话');
  assert.deepEqual(result.unresolved, [conflict!.key]);
});

test('a resolution takes the 草稿 or the 文件 value; the key is stable between runs', () => {
  const { base, draft, file } = three();
  ch(draft, 'role-b').identity.oneLiner = '草稿一句话';
  ch(file, 'role-b').identity.oneLiner = '文件一句话';
  const first = merge(base, draft, file);
  const key = first.conflicts[0]!.key;
  assert.equal(merge(base, draft, file).conflicts[0]!.key, key);
  const fromFile = merge(base, draft, file, { [key]: 'file' });
  assert.equal(ch(fromFile.doc, 'role-b').identity.oneLiner, '文件一句话');
  assert.deepEqual(fromFile.unresolved, []);
  const fromDraft = merge(base, draft, file, { [key]: 'draft' });
  assert.equal(ch(fromDraft.doc, 'role-b').identity.oneLiner, '草稿一句话');
  assert.deepEqual(fromDraft.unresolved, []);
});

test('items inside a character: an alias both sides changed conflicts at that alias field; a new alias on each side is both kept', () => {
  const { base, draft, file } = three();
  ch(draft, 'role-a').identity.aliases[0]!.attitude = 'likes';
  ch(file, 'role-a').identity.aliases[0]!.attitude = 'dislikes';
  ch(draft, 'role-a').identity.aliases.push({ id: 'dr-1', text: '草稿别名', kind: 'other', attitude: 'ok' });
  ch(file, 'role-a').identity.aliases.push({ id: 'fi-1', text: '文件别名', kind: 'neutral', attitude: 'ok' });
  ch(file, 'role-a').experiences[0]!.text = '文件改的经历';
  ch(draft, 'role-a').experiences[0]!.title = '草稿改的标题';
  const result = merge(base, draft, file);
  assert.deepEqual(place(result), ['角色a·别名「aa」· 态度']);
  assert.deepEqual(
    ch(result.doc, 'role-a').identity.aliases.map((a) => a.text),
    ['aa', '草稿别名', '文件别名'],
    "the draft's order, then what the file added",
  );
  assert.equal(ch(result.doc, 'role-a').experiences[0]!.text, '文件改的经历');
  assert.equal(ch(result.doc, 'role-a').experiences[0]!.title, '草稿改的标题');
  const resolved = merge(base, draft, file, { [result.conflicts[0]!.key]: 'file' });
  assert.equal(ch(resolved.doc, 'role-a').identity.aliases[0]!.attitude, 'dislikes');
});

test("added in the file (an entry with no id): added, after the draft's own; added in the draft after the export: kept", () => {
  const { base, draft, file } = three();
  draft.stories.push({ ...clone(base.stories[0]!), id: 'dr-s', title: '草稿新故事' });
  file.stories.push({ ...clone(base.stories[0]!), id: 'f1', title: '文件新故事A' });
  file.stories.push({ ...clone(base.stories[0]!), id: 'f2', title: '文件新故事B' });
  file.groups.push({ id: 'f3', name: '新组合', members: ['role-a'], background: '', stories: [] });
  file.memes.push({ id: 'f4', key: '新梗', parties: [], meaning: '', trigger: '', prohibited: '' });
  file.people.push({ id: 'f5', kind: 'person', names: [T('f5n', '新人物')], oneLiner: '' });
  const { doc, conflicts } = merge(base, draft, file);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(
    doc.stories.map((s) => s.title),
    ['雨夜', '旅行', '草稿新故事', '文件新故事A', '文件新故事B'],
  );
  assert.deepEqual(
    doc.groups.map((g) => g.name),
    ['社团', '新组合'],
  );
  assert.deepEqual(
    doc.memes.map((m) => m.key),
    ['行吧', '新梗'],
  );
  assert.deepEqual(
    doc.people.map((p) => p.names[0]!.text),
    ['妈妈', '新人物'],
  );
});

test('importing the same file twice adds nothing the second time (an entry the draft already says is the same entry)', () => {
  const { base, draft, file } = three();
  file.stories.push({ ...clone(base.stories[0]!), id: 'f1', title: '文件新故事' });
  file.memes.push({ id: 'f2', key: '新梗', parties: ['role-a'], meaning: '含义', trigger: '', prohibited: '' });
  ch(file, 'role-a').identity.aliases.push({ id: 'f3', text: '新别名', kind: 'other', attitude: 'ok' });
  file.ratings['role-c'] = { 'role-a': 3.5 };
  const once = merge(base, draft, file).doc;
  // The second import reads the same file again: its id-less entries get fresh ids again, the draft is the first result.
  const again = clone(file);
  again.stories.at(-1)!.id = 'g1';
  again.memes.at(-1)!.id = 'g2';
  ch(again, 'role-a').identity.aliases.at(-1)!.id = 'g3';
  const twice = merge(base, once, again);
  assert.deepEqual(twice.conflicts, []);
  assert.equal(canonicalCastJson(twice.doc), canonicalCastJson(once));
});

test('deleted in the file: deleted when the draft left it alone (a story, a group, a meme, a person, an alias)', () => {
  const { base, draft, file } = three();
  file.stories = file.stories.filter((s) => s.id !== 's-trip');
  file.groups = [];
  file.memes = [];
  ch(file, 'role-a').identity.aliases = [];
  const { doc, conflicts } = merge(base, draft, file);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(
    doc.stories.map((s) => s.id),
    ['s-rain'],
  );
  assert.equal(doc.groups.length, 0);
  assert.equal(doc.memes.length, 0);
  assert.equal(ch(doc, 'role-a').identity.aliases.length, 0);
});

test('deleted in the file but changed in the draft: a conflict; 草稿 keeps the draft entry, 文件 deletes it', () => {
  const { base, draft, file } = three();
  draft.stories[1]!.summary = '草稿里改过的旅行';
  file.stories = file.stories.filter((s) => s.id !== 's-trip');
  const result = merge(base, draft, file);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0]!.kind, 'stories');
  assert.equal(result.conflicts[0]!.who, '旅行');
  assert.equal(result.conflicts[0]!.file, '（已删除）');
  assert.ok(result.conflicts[0]!.draft!.includes('草稿里改过的旅行'));
  assert.ok(
    result.doc.stories.some((s) => s.id === 's-trip'),
    'unresolved: the draft is kept',
  );
  const key = result.conflicts[0]!.key;
  assert.ok(merge(base, draft, file, { [key]: 'draft' }).doc.stories.some((s) => s.id === 's-trip'));
  assert.ok(!merge(base, draft, file, { [key]: 'file' }).doc.stories.some((s) => s.id === 's-trip'));
});

test('deleted in the draft: stays deleted when the file left it alone; a conflict when the file changed it', () => {
  const { base, draft, file } = three();
  draft.memes = [];
  draft.stories = draft.stories.filter((s) => s.id !== 's-trip');
  file.stories[1]!.summary = '文件里改过的旅行';
  const result = merge(base, draft, file);
  assert.deepEqual(result.doc.memes, []);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0]!.draft, '（已删除）');
  assert.ok(!result.doc.stories.some((s) => s.id === 's-trip'), 'unresolved: stays deleted');
  const revived = merge(base, draft, file, { [result.conflicts[0]!.key]: 'file' });
  assert.equal(revived.doc.stories.at(-1)!.summary, '文件里改过的旅行');
  assert.deepEqual(
    revived.doc.stories.map((s) => s.id),
    ['s-rain', 's-trip'],
  );
});

test('deleted on both sides: gone; a character or entry changed on neither side is untouched', () => {
  const { base, draft, file } = three();
  draft.memes = [];
  file.memes = [];
  assert.deepEqual(merge(base, draft, file).doc.memes, []);
});

test('ratings are keyed by the pair: one side, both identically, both differently, added, deleted', () => {
  const { base, draft, file } = three();
  file.ratings['role-a']!['role-b'] = 5; // only the file changes it
  draft.ratings['role-a']!['role-c'] = 1; // only the draft changes it
  draft.ratings['role-b']!['role-a'] = 0.5; // both change it ...
  file.ratings['role-b']!['role-a'] = 4.5; // ... differently
  draft.ratings['role-b']!['role-c'] = 3; // draft added
  file.ratings['role-c'] = { 'role-b': 2 }; // file added
  delete file.ratings['role-a']!['p-mom']; // file deleted, draft left alone
  const result = merge(base, draft, file);
  assert.equal(result.doc.ratings['role-a']!['role-b'], 5);
  assert.equal(result.doc.ratings['role-a']!['role-c'], 1);
  assert.equal(result.doc.ratings['role-b']!['role-c'], 3);
  assert.equal(result.doc.ratings['role-c']!['role-b'], 2);
  assert.equal(result.doc.ratings['role-a']!['p-mom'], undefined);
  assert.deepEqual(place(result), ['角色b → 角色a·评分']);
  assert.deepEqual(
    [result.conflicts[0]!.base, result.conflicts[0]!.draft, result.conflicts[0]!.file],
    ['2.5 星', '0.5 星', '4.5 星'],
  );
  assert.equal(result.doc.ratings['role-b']!['role-a'], 0.5);
  const key = result.conflicts[0]!.key;
  assert.equal(merge(base, draft, file, { [key]: 'file' }).doc.ratings['role-b']!['role-a'], 4.5);
});

test('a rating deleted in the file but changed in the draft is a conflict; deleted in the draft but changed in the file too', () => {
  const { base, draft, file } = three();
  draft.ratings['role-a']!['role-c'] = 5;
  delete file.ratings['role-a']!['role-c'];
  file.ratings['role-a']!['p-mom'] = 0;
  delete draft.ratings['role-a']!['p-mom'];
  const result = merge(base, draft, file);
  assert.deepEqual(place(result), ['角色a → 角色c·整条'.replace('整条', '整条'), '角色a → 妈妈·整条']);
  assert.equal(result.doc.ratings['role-a']!['role-c'], 5);
  assert.equal(result.doc.ratings['role-a']!['p-mom'], undefined);
  const resolved = merge(base, draft, file, Object.fromEntries(result.conflicts.map((c) => [c.key, 'file' as const])));
  assert.equal(resolved.doc.ratings['role-a']!['role-c'], undefined);
  assert.equal(resolved.doc.ratings['role-a']!['p-mom'], 0, '0 is a rating, not "not set"');
});

test('directions are keyed by the pair: the address list is one unit, the treatment its own field', () => {
  const { base, draft, file } = three();
  draft.directions[0]!.addresses = [T('x1', '小b'), T('x2', '老b'), T('x3', '兄弟')];
  file.directions[0]!.addresses = [T('y1', '小b'), T('y2', '阿b')];
  file.directions[0]!.treatment = '文件里的相处';
  // an id-only difference is no difference
  file.directions[1]!.addresses = [T('other-id', '小a')];
  draft.directions[1]!.treatment = '草稿里的相处';
  const result = merge(base, draft, file);
  assert.deepEqual(place(result), ['角色a → 角色b·称呼']);
  assert.deepEqual([result.conflicts[0]!.draft, result.conflicts[0]!.file], ['小b / 老b / 兄弟', '小b / 阿b']);
  assert.equal(result.doc.directions[0]!.treatment, '文件里的相处');
  assert.equal(result.doc.directions[1]!.treatment, '草稿里的相处');
  assert.deepEqual(
    result.doc.directions[0]!.addresses.map((a) => a.text),
    ['小b', '老b', '兄弟'],
  );
  const filed = merge(base, draft, file, { [result.conflicts[0]!.key]: 'file' });
  assert.deepEqual(
    filed.doc.directions[0]!.addresses.map((a) => a.text),
    ['小b', '阿b'],
  );
});

test('a direction added by the file is added; one the file deleted is deleted; one both sides added differently conflicts', () => {
  const { base, draft, file } = three();
  file.directions.push({ id: 'f1', from: 'role-c', to: 'role-a', addresses: [T('f1a', '甲')], treatment: '' });
  file.directions = file.directions.filter((d) => d.id !== 'd-ba');
  draft.directions.push({ id: 'dr1', from: 'role-b', to: 'role-c', addresses: [], treatment: '草稿' });
  file.directions.push({ id: 'f2', from: 'role-b', to: 'role-c', addresses: [], treatment: '文件' });
  const result = merge(base, draft, file);
  assert.deepEqual(
    result.doc.directions.map((d) => `${d.from}>${d.to}`),
    ['role-a>role-b', 'role-b>role-c', 'role-c>role-a'],
  );
  assert.equal(result.doc.directions[1]!.id, 'dr1', "the draft's own id is kept");
  assert.deepEqual(place(result), ['角色b → 角色c·相处']);
  assert.equal(result.conflicts[0]!.base, null, 'both added it: there is no base value');
});

test('sets (members, participants, parties) merge member by member and never conflict', () => {
  const { base, draft, file } = three();
  draft.groups[0]!.members = ['role-a', 'role-b', 'role-c']; // draft adds c
  file.groups[0]!.members = ['role-b']; // file removes a
  draft.stories[0]!.participants = ['role-a'];
  file.stories[0]!.participants = ['role-a', 'role-b', 'role-c'];
  const { doc, conflicts } = merge(base, draft, file);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(doc.groups[0]!.members, ['role-b', 'role-c']);
  assert.deepEqual(doc.stories[0]!.participants, ['role-a', 'role-c'], 'the draft removed b, the file added c');
});

test('story knowledge: an override is keyed by its character; a different level on each side conflicts', () => {
  const { base, draft, file } = three();
  draft.stories[0]!.overrides[0]!.level = 'unknown';
  file.stories[0]!.overrides[0]!.level = 'lived';
  file.stories[0]!.overrides.push({ id: 'f1', characterId: 'role-b', level: 'unknown' });
  const result = merge(base, draft, file);
  assert.deepEqual(place(result), ['雨夜·谁知道「角色c」· 知道多少']);
  assert.deepEqual(
    [result.conflicts[0]!.base, result.conflicts[0]!.draft, result.conflicts[0]!.file],
    ['听说', '不知道', '亲历'],
  );
  assert.deepEqual(
    result.doc.stories[0]!.overrides.map((o) => `${o.characterId}:${o.level}`),
    ['role-c:unknown', 'role-b:unknown'],
  );
});

test('关系注解 are keyed by the unordered pair', () => {
  const { base, draft, file } = three();
  draft.pairNotes![0]!.text = '草稿注解';
  file.pairNotes = [{ id: 'other', a: 'role-b', b: 'role-a', text: '文件注解' }];
  const result = merge(base, draft, file);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.doc.pairNotes!.length, 1);
  assert.equal(result.doc.pairNotes![0]!.id, 'pn-ab');
});

test("list order is the draft's; a reorder in the file changes nothing", () => {
  const { base, draft, file } = three();
  file.stories.reverse();
  file.characters.reverse();
  const { doc } = merge(base, draft, file);
  assert.deepEqual(
    doc.stories.map((s) => s.id),
    ['s-rain', 's-trip'],
  );
  assert.deepEqual(
    doc.characters.map((c) => c.characterId),
    ['role-a', 'role-b', 'role-c'],
  );
});

test('a character the file leaves out and the draft left alone leaves the cast, with what refers to it', () => {
  const { base, draft, file } = three();
  file.characters = file.characters.filter((c) => c.characterId !== 'role-c');
  delete file.ratings['role-a']!['role-c'];
  file.stories[0]!.overrides = [];
  const { doc, conflicts } = merge(base, draft, file);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(
    doc.characters.map((c) => c.characterId),
    ['role-a', 'role-b'],
  );
  assert.equal(doc.ratings['role-a']!['role-c'], undefined);
  assert.equal(validateCastDoc(doc, 'draft', { exists: () => true, deleted: () => false }).errors.length, 0);
});

test('a character the merge removes while the draft added something that refers to it is a conflict of its own', () => {
  const { base, draft, file } = three();
  file.characters = file.characters.filter((c) => c.characterId !== 'role-c');
  delete file.ratings['role-a']!['role-c'];
  file.stories[0]!.overrides = [];
  draft.memes.push({ id: 'dr-m', key: '草稿梗', parties: ['role-c'], meaning: '', trigger: '', prohibited: '' });
  const result = merge(base, draft, file);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0]!.who, '角色c');
  assert.equal(result.conflicts[0]!.place, '移出阵容');
  assert.ok(
    result.doc.characters.some((c) => c.characterId === 'role-c'),
    'unresolved: kept',
  );
  assert.deepEqual(
    result.doc.characters.map((c) => c.characterId),
    ['role-a', 'role-b', 'role-c'],
    'back where the draft had it',
  );
  const key = result.conflicts[0]!.key;
  const removed = merge(base, draft, file, { [key]: 'file' });
  assert.ok(!removed.doc.characters.some((c) => c.characterId === 'role-c'));
  assert.deepEqual(removed.doc.memes.find((m) => m.id === 'dr-m')!.parties, [], 'its references go with it');
  assert.deepEqual(removed.unresolved, []);
});

test('a new character in the file (no id in the draft or the base) is added with its entry', () => {
  const { base, draft, file } = three();
  file.characters.push({ ...clone(ch(base, 'role-a')), characterId: 'role-new' });
  ch(file, 'role-new').identity.names = [T('nn', '新来的')];
  file.ratings['role-new'] = { 'role-a': 4 };
  const { doc, conflicts } = merge(base, draft, file);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(
    doc.characters.map((c) => c.identity.names[0]!.text),
    ['角色a', '角色b', '角色c', '新来的'],
  );
  assert.equal(doc.ratings['role-new']!['role-a'], 4);
});

test('the same character added by both (same id, e.g. a new: key that matched a draft character): fields are compared with no base', () => {
  const { base, draft, file } = three();
  for (const doc of [draft, file]) doc.characters.push({ ...clone(ch(base, 'role-a')), characterId: 'role-n' });
  ch(draft, 'role-n').identity.names = [T('nn1', '同名')];
  ch(file, 'role-n').identity.names = [T('nn1', '同名')];
  ch(draft, 'role-n').profile = '草稿的';
  ch(file, 'role-n').profile = '文件的';
  const result = merge(base, draft, file);
  assert.deepEqual(place(result), ['同名·简介']);
  assert.equal(result.conflicts[0]!.base, null);
});

test('the merge summary and the readable difference name things, never ids', () => {
  const { base, draft, file } = three();
  ch(file, 'role-a').profile = '文件简介';
  file.stories.push({ ...clone(base.stories[0]!), id: 'f1', title: '新来的故事' });
  file.groups = [];
  file.ratings['role-a']!['role-b'] = 5;
  const merged = merge(base, draft, file).doc;
  const changes = diffCast(draft, merged);
  const text = JSON.stringify(changes);
  assert.ok(!/(?<![A-Za-z0-9])(role-|s-rain|g-club)/.test(text), 'diff lines name things, never ids');
  const rows = summarizeChanges(changes);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.added, row.changed, row.removed]),
    [
      ['characters', [], ['角色a'], []],
      ['ratings', [], ['角色a → 角色b'], []],
      ['groups', [], [], ['社团']],
      ['stories', ['新来的故事'], [], []],
    ],
  );
  assert.match(changeLine(changes), /^改了 4 处：/);
  assert.equal(changeLine([]), '没有改动');
  assert.deepEqual(diffCast(draft, draft), []);
});

test('diffCast says what changed inside an entry, with before and after', () => {
  const { base, draft } = three();
  const next = clone(draft);
  ch(next, 'role-a').identity.aliases.push({ id: 'z', text: '新别名', kind: 'insult', attitude: 'dislikes' });
  ch(next, 'role-a').identity.aliases[0]!.attitude = 'likes';
  next.stories[0]!.participants = ['role-a', 'role-b', 'role-c'];
  next.directions[0]!.addresses = [T('q', '只剩一个')];
  const changes = diffCast(base, next);
  const fields = Object.fromEntries(
    changes.flatMap((c) => c.fields.map((f) => [`${c.name}|${f.label}`, [f.before, f.after]])),
  );
  assert.deepEqual(fields['角色a|别名「aa」· 态度'], ['可以', '喜欢']);
  assert.deepEqual(fields['角色a|别名「新别名」'], ['（没有）', '新别名（黑称 · 不喜欢）']);
  assert.deepEqual(fields['雨夜|当事人'], ['角色a、角色b', '角色a、角色b、角色c']);
  assert.deepEqual(fields['角色a → 角色b|称呼'], ['小b / 老b', '只剩一个']);
});
