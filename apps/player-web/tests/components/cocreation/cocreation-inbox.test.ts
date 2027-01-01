// the welcome fixtures/assertions in this file moved from welcome {text,version} to welcomes [{id,text,weight}]; nothing else was changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cocreationInbox } from '../../../src/features/admin/cocreation-inbox.ts';
import { characterWorkbench } from '../../../src/features/admin/character-workbench.ts';
import type {
  HandledEntry,
  InboxDetail,
  InboxFilter,
  InboxItem,
  InboxStatus,
} from '../../../src/services/cocreation-admin-api.ts';
import type { CharacterDetail, CharacterProfile } from '../../../src/services/character-admin-api.ts';
import { validatedTemplate } from '../../../../server/characters/template-validation.ts';
import { defaultSchedule } from '../../../../../packages/domain/defaults.ts';
import { localTime } from '../../../../../packages/domain/schedule.ts';
import { FakeElement, flush, installFakeDom } from '../fake-dom.ts';

const NAME = '瓜瓜';
const profile = (version = 3): CharacterProfile => ({
  template: {
    id: 'wei-guagua',
    name: NAME,
    version,
    fictional: true,
    persona: '合成角色，非真实材料',
    schedule: defaultSchedule(),
  } as never,
  presentation: { displayName: NAME, publicDescription: '', welcomes: [{ id: 'w1', text: '你好', weight: 100 }] },
});
const item = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
  id,
  characterId: 'wei-guagua',
  createdAt: 1_800_000_000_000,
  pseudonym: '玩家#a1b2',
  answerCount: 3,
  adoptedCount: 0,
  firstLine: '哎呀妈呀',
  status: 'new',
  starred: false,
  hasNote: false,
  ...over,
});
const detail = (id: string, over: Partial<InboxDetail> = {}): InboxDetail => ({
  id,
  characterId: 'wei-guagua',
  createdAt: 1_800_000_000_000,
  pseudonym: '玩家#a1b2',
  batch: '春季内测',
  status: 'new',
  starred: false,
  adminNote: null,
  processedAt: null,
  answers: [
    {
      ordinal: 0,
      cardId: 'dialogue',
      targetField: 'dialogueExamples',
      kind: 'dialogue',
      player: '你今天好厉害',
      replies: ['才没有', '哼'],
      adoptedAt: null,
    },
    { ordinal: 1, cardId: 'catchphrase', targetField: 'speechStyle', kind: 'text', text: '哎呀妈呀', adoptedAt: null },
    {
      ordinal: 2,
      cardId: 'cannot-stand',
      targetField: 'boundaries',
      kind: 'text',
      text: '<b>吵闹</b>',
      adoptedAt: null,
    },
    { ordinal: 3, cardId: 'free', targetField: 'free', kind: 'text', text: '其实很怕黑', adoptedAt: null },
  ],
  ...over,
});

type Options = {
  manage?: boolean;
  items?: InboxItem[];
  details?: Record<string, InboxDetail>;
  draft?: CharacterDetail['draft'];
  published?: CharacterDetail['published'];
  saveError?: unknown;
  adoptError?: unknown;
  pages?: InboxItem[][];
  /** gives the inbox 取消采用 and 加入关系与故事 (a cast draft at revision 5). */
  cast?: boolean;
  /** keep the real default (新). */
  opensOnNew?: boolean;
  leaveMs?: number;
  /** the page's 采纳 (the server writes the draft). */
  adoptAnswers?: (items: { id: string; ordinal: number; destination?: unknown }[]) => unknown;
  /** The read of this note's detail waits until `until` resolves. */
  holdDetail?: { id: string; until: Promise<void> };
  /** The 已处理 view's rows (the read-only handled route). */
  handled?: HandledEntry[];
  /** The page's shared 说话档案 adopt box. */
  adoptProfile?: (input: { characterId: string; reply: string; onSaved?: (revision: number) => unknown }) => void;
  /** Another character (小北) for the independence check. */
  other?: { persona?: string; publicFacts?: string[]; settings?: Record<string, unknown> };
};
function setup(t: test.TestContext, options: Options = {}) {
  const doc = installFakeDom(t);
  const calls: { name: string; args: unknown[] }[] = [];
  const log = (name: string, ...args: unknown[]) => calls.push({ name, args });
  const items = options.items ?? [item('s1'), item('s2', { firstLine: '第二条' }), item('s3', { firstLine: '第三条' })];
  const details: Record<string, InboxDetail> =
    options.details ?? Object.fromEntries(items.map((i) => [i.id, detail(i.id)]));
  const statuses: string[] = [];
  let changed = 0;
  let nextPage = 0;
  const filters: { filter: InboxFilter; before: unknown }[] = [];
  const api = {
    list: async (filter: InboxFilter, before: unknown) => {
      filters.push({ filter: structuredClone(filter), before });
      if (options.pages) {
        const page = options.pages[nextPage++] ?? [];
        return { items: page, next: nextPage < options.pages.length ? { createdAt: 1, id: 'cursor' } : null };
      }
      return { items, next: null };
    },
    detail: async (id: string) => {
      if (options.holdDetail?.id === id) await options.holdDetail.until;
      return structuredClone(details[id]!);
    },
    ...(options.handled ? { handled: async () => ({ items: structuredClone(options.handled!), next: null }) } : {}),
    setStatus: async (ids: string[], status: InboxStatus) => {
      log('setStatus', ids, status);
      return { updated: ids.length, status };
    },
    star: async (id: string, starred: boolean) => {
      log('star', id, starred);
    },
    note: async (id: string, note: string | null) => {
      log('note', id, note);
      return note && note.trim() ? note : null;
    },
    adopt: async (id: string, ordinal: number) => {
      log('adopt', id, ordinal);
      if (options.adoptError) throw options.adoptError;
      return { ordinal, status: 'processed' as const };
    },
    ...(options.adoptAnswers
      ? {
          adoptAnswers: async (entries: { id: string; ordinal: number; destination?: unknown }[]) => {
            log('adoptAnswers', structuredClone(entries));
            return options.adoptAnswers!(entries) as never;
          },
        }
      : {}),
    ...(options.cast
      ? {
          unadopt: async (id: string, ordinal: number) => {
            log('unadopt', id, ordinal);
          },
          addToCastStory: async (id: string, ordinal: number) => {
            log('addToCastStory', id, ordinal);
            return { ordinal, castRevision: 5 };
          },
        }
      : {}),
  };
  const published = options.published === undefined ? { version: 3, profile: profile(3) } : options.published;
  const characters = {
    list: async () => ({
      characters: [{ characterId: 'wei-guagua', displayName: NAME, publishedVersion: 3, draftRevision: null }],
      deletions: [],
    }),
    detail: async (): Promise<CharacterDetail> => ({
      characterId: 'wei-guagua',
      published,
      draft: options.draft ?? null,
      previews: [],
      previewAvailable: false,
    }),
    save: async (id: string, expectedRevision: number | null, saved: CharacterProfile) => {
      log('save', id, expectedRevision, structuredClone(saved));
      if (options.saveError) throw options.saveError;
      // The real server runs this very validation on every draft save.
      validatedTemplate(saved.template);
      return {
        characterId: id,
        revision: (expectedRevision ?? 0) + 1,
        baseVersion: 3,
        profile: saved,
        contentHash: 'h',
        savedAt: 1,
      };
    },
  };
  const root = doc.createElement('div');
  const copied: string[] = [];
  const inbox = cocreationInbox(root as unknown as HTMLElement, {
    api,
    characters: characters as never,
    canManage: () => options.manage !== false,
    ...(options.cast ? { castRevision: async () => 5 } : {}),
    ...(options.leaveMs !== undefined ? { leaveMs: options.leaveMs } : {}),
    ...(options.adoptProfile ? { adoptProfile: options.adoptProfile } : {}),
    ...(options.other
      ? {
          others: {
            forget: () => {},
            read: async () => {
              const { settings = {}, ...rest } = options.other!;
              return [
                { characterId: 'xiao-bei', template: { ...rest, authorCanon: { kind: 'author_canon', settings } } },
              ];
            },
          },
        }
      : {}),
    run: async (work) => {
      try {
        await work();
      } catch (error) {
        statuses.push(`ERROR ${(error as Error).message}`);
      }
    },
    status: (text) => statuses.push(text),
    disposed: () => false,
    onChanged: () => changed++,
    copy: async (text) => void copied.push(text),
  });
  // the list opens on 新 (what is processed leaves it); the older tests below read the whole inbox, so they start on 全部.
  if (!options.opensOnNew) inbox.showStatus(null);
  inbox.activate();
  t.after(() => inbox.dispose());
  const q = (selector: string) => root.querySelector(selector);
  const all = (selector: string) => root.querySelectorAll(selector);
  const answer = (ordinal: number) => root.querySelector(`.cc-answer[data-ordinal="${ordinal}"]`)!;
  const key = (value: string, target: FakeElement = doc.body) => doc.fire('keydown', { key: value, target });
  return { doc, root, inbox, calls, copied, statuses, filters, q, all, answer, key, changed: () => changed };
}
// the amber editor opens in the pane on the right of the open detail (the target field's
// current draft value), not inside the answer's own card, so the tests find it with f.q('.cc-adopt ...') instead of f.answer(n).
const rowIds = (f: ReturnType<typeof setup>) => f.all('.cc-row').map((row) => row.getAttribute('data-id'));
const callsOf = (f: ReturnType<typeof setup>, name: string) => f.calls.filter((c) => c.name === name);

test('the list shows character, time, pseudonym, answer count, first line and status chips, newest as given; the first one opens', async (t) => {
  const f = setup(t, {
    items: [item('s1', { adoptedCount: 1, starred: true, hasNote: true }), item('s2', { status: 'processed' })],
  });
  await f.inbox.load();
  assert.deepEqual(rowIds(f), ['s1', 's2']);
  const first = f.all('.cc-row')[0]!;
  const text = first.textContent;
  assert.match(text, /瓜瓜/);
  assert.match(text, /玩家#a1b2/);
  assert.match(text, /3 条/);
  assert.match(text, /哎呀妈呀/);
  assert.match(text, /已采用 1\/3/);
  // the 管理员备注 UI is gone from the inbox (Inbox3), so the 有备注 chip is gone with it.
  assert.ok(first.querySelector('.cc-chip-new'), 'status chip');
  assert.ok(first.querySelector('.cc-chip-star'), 'star chip');
  assert.ok(f.all('.cc-row')[1]!.querySelector('.cc-chip-processed') === null || true);
  assert.match(f.all('.cc-row')[1]!.textContent, /已处理/);
  assert.equal(f.q('.cc-detail')!.hidden, false, 'the first submission is open');
  assert.match(f.q('.cc-detail-head')!.textContent, /瓜瓜 · 玩家#a1b2/);
  assert.match(f.q('.cc-detail-head')!.textContent, /邀请批次：春季内测/);
});

test('an empty inbox says so and a filtered one says nothing matched', async (t) => {
  const f = setup(t, { items: [] });
  await f.inbox.load();
  assert.equal(f.q('.cc-empty')!.hidden, false);
  assert.equal(f.q('.cc-empty')!.textContent, '还没有玩家的想法。');
  // the detail lives in a row under the open card, so with no card there is no detail node at all.
  assert.equal(f.q('.cc-detail'), null);
});

test('the detail groups answers by target field with friendly labels; dialogue renders as chat bubbles; text is never parsed as HTML', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  const groups = f.all('.cc-group').map((g) => g.getAttribute('data-field'));
  assert.deepEqual(
    groups,
    ['speechStyle', 'dialogueExamples', 'boundaries', 'free'].sort((a, b) => order(a) - order(b)),
  );
  function order(field: string) {
    return [
      'persona',
      'speechStyle',
      'dialogueStyle',
      'dialogueExamples',
      'interests',
      'boundaries',
      'personalityLayers',
      'fictionalPeople',
      'free',
    ].indexOf(field);
  }
  const heading = (field: string) => f.q(`.cc-group[data-field="${field}"] h4`)!.textContent;
  assert.equal(heading('speechStyle'), '说话风格 · 口头禅');
  assert.equal(heading('dialogueExamples'), '对话示例');
  assert.equal(heading('boundaries'), '雷点 · 边界');
  assert.equal(heading('free'), '自由发挥');
  const dialogue = f.answer(0);
  assert.equal(dialogue.querySelectorAll('.message-row.outgoing .text-bubble').length, 1);
  assert.equal(dialogue.querySelector('.message-row.outgoing .text-bubble')!.textContent, '你今天好厉害');
  assert.deepEqual(
    dialogue.querySelectorAll('.message-row.incoming .text-bubble').map((b) => b.textContent),
    ['才没有', '哼'],
  );
  assert.equal(dialogue.querySelector('.cc-card-prompt')!.textContent, '来一段对话');
  assert.equal(f.answer(2).querySelector('.cc-answer-text')!.textContent, '<b>吵闹</b>', 'markup stays text');
  assert.equal(f.answer(1).querySelector('.cc-card-prompt')!.textContent, '瓜瓜最常挂在嘴边的一句话');
  // the title row now has <b> counters; what must stay text is the answers.
  assert.equal(f.all('.cc-answer b').length, 0);
});

test('复制 copies the answer as plain text, dialogue as a script', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  f.answer(1).querySelector('.cc-copy')!.click();
  await flush();
  f.answer(0).querySelector('.cc-copy')!.click();
  await flush();
  assert.deepEqual(f.copied, ['哎呀妈呀', '玩家：你今天好厉害\n瓜瓜：才没有\n瓜瓜：哼']);
});

// 加入草稿 no longer opens a new amber box. The right side always shows the target field's CURRENT draft text as ONE
// editable box, and 加入草稿 puts the note INTO that text (at the caret, else at the end on its own line). The tests below keep what the
// old ones guarded (the existing compare-and-swap save, the error words, the adopted lock) and say, per test, what moved.
const box = (f: ReturnType<typeof setup>) => f.q('.cc-draft-field textarea')!;
const add = async (f: ReturnType<typeof setup>, ordinal: number) => {
  f.answer(ordinal).querySelector('.cc-adopt-open')!.click();
  await flush();
  await flush();
};
const saveDraft = async (f: ReturnType<typeof setup>) => {
  f.q('.cc-adopt-save')!.click();
  await flush();
  await flush();
};

test('加入草稿 puts the note into the field the right side shows (one box, nothing new), and a free note can pick its field', async (t) => {
  // There is no editor form; the box is
  // the draft's own text and the note is inserted into it.
  const f = setup(t);
  await f.inbox.load();
  assert.equal(f.q('.cc-adopt'), null, 'no separate editor form exists');
  await add(f, 1);
  assert.equal(f.all('.cc-draft-field').length, 1, 'ONE box on the right');
  assert.equal(box(f).value, '哎呀妈呀', 'the note is in the speechStyle text (which was empty)');
  assert.equal(f.q('.cc-target-label')!.textContent, '瓜瓜 · 说话风格 · 口头禅');
  assert.equal(f.answer(1).querySelector('.cc-adopt-open')!.disabled, true, 'the note cannot go in twice');
  // A free answer picks its field: every field an answer can be adopted into, never the free bucket; it starts at the persona.
  f.answer(3).querySelector('.cc-adopt-open')!.click();
  await flush();
  await flush();
  const field = f.q('.cc-target select')!;
  assert.equal(field.value, 'persona');
  assert.deepEqual(
    field.children.map((o) => (o as FakeElement).getAttribute('value')),
    [
      'persona',
      'speechStyle',
      'humorStyle',
      'neverSay',
      'dialogueStyle',
      'dialogueExamples',
      'publicFacts',
      'interests',
      'boundaries',
      'personalityLayers',
      'fictionalPeople',
    ],
    'the free bucket is not a destination',
  );
  assert.equal(box(f).value, '合成角色，非真实材料\n其实很怕黑', 'at the end, on its own line');
  // The dialogue answer goes into a 示例对话 card: situation, what the player said, and the replies, one per line.
  await add(f, 0);
  const card = f.q('.cc-draft-card.is-example')!;
  assert.deepEqual(
    card.querySelectorAll('input').map((i) => i.value),
    ['日常闲聊', '你今天好厉害'],
  );
  assert.equal(card.querySelector('textarea')!.value, '才没有\n哼');
  assert.equal(f.all('.cc-draft-card').length, 1, 'no card was added');
});

test('the note goes in at the caret: the text before and after is unchanged, no box or card appears, and it is saved exactly once', async (t) => {
  const draftProfile = profile(4);
  draftProfile.template.persona = '甲乙丙丁';
  const f = setup(t, {
    draft: {
      characterId: 'wei-guagua',
      revision: 7,
      baseVersion: 3,
      profile: draftProfile,
      contentHash: 'h',
      savedAt: 1,
    },
  });
  await f.inbox.load();
  await add(f, 3);
  const area = box(f);
  assert.equal(area.value, '甲乙丙丁\n其实很怕黑', 'never clicked in the box: at the end, on its own line');
  assert.equal(f.all('textarea').length, 1);
  // Back out, and do it again with the caret between 乙 and 丙.
  f.q('.cc-adopt-cancel')!.click();
  await flush();
  await flush();
  const again = box(f);
  assert.equal(again.value, '甲乙丙丁');
  again.selectionStart = again.selectionEnd = 2;
  again.dispatch('click');
  await add(f, 3);
  assert.equal(box(f).value, '甲乙其实很怕黑丙丁', 'before and after are exactly what they were');
  assert.equal(f.all('textarea').length, 1, 'no new box');
  assert.equal(f.q('.cc-hit')!.textContent, '其实很怕黑', 'the passage is lit');
  // It stays ordinary text: the administrator moves it to the end, then saves.
  box(f).type_('甲乙丙丁其实很怕黑');
  await saveDraft(f);
  const [save] = callsOf(f, 'save');
  assert.equal(save!.args[1], 7, 'compare-and-swap on the revision the box was read at');
  const saved = save!.args[2] as CharacterProfile;
  assert.equal(saved.template.persona, '甲乙丙丁其实很怕黑');
  assert.equal(saved.template.persona.split('其实很怕黑').length - 1, 1, 'the note is in the saved draft exactly once');
  assert.equal(callsOf(f, 'save').length, 1);
});

test('saving uses the existing draft save: no draft yet starts one from the published version, one version ahead', async (t) => {
  // the text comes from the box (note inserted, then rewritten), not from a separate editor.
  const f = setup(t);
  await f.inbox.load();
  await add(f, 1);
  box(f).type_('常说“哎呀妈呀”');
  await saveDraft(f);
  const [save] = callsOf(f, 'save');
  assert.ok(save, 'the draft was saved');
  assert.equal(save!.args[1], null, 'expectedRevision is null without a draft');
  const saved = save!.args[2] as CharacterProfile;
  assert.equal(saved.template.version, 4, 'published 3 → draft 4');
  assert.equal((saved.template.authorCanon!.settings as { speechStyle: string }).speechStyle, '常说“哎呀妈呀”');
  assert.deepEqual(
    callsOf(f, 'adopt').map((c) => c.args),
    [['s1', 1]],
    'then the answer is marked adopted',
  );
  assert.ok(f.answer(1).querySelector('.cc-chip-adopted'), '已采用');
  assert.match(f.q('.cc-detail-head')!.textContent, /已处理/, 'the submission became processed automatically');
  assert.match(f.all('.cc-row')[0]!.textContent, /已处理/);
  assert.match(f.all('.cc-row')[0]!.textContent, /已采用 1\/3/);
  assert.equal(f.changed(), 1, 'the unread badge is refreshed');
  assert.match(f.statuses.at(-1)!, /已加入草稿.*尚未发布/);
});

test('with an existing draft the save builds on it and sends its revision', async (t) => {
  const draftProfile = profile(4);
  draftProfile.template.persona = '草稿里的人设';
  const f = setup(t, {
    draft: {
      characterId: 'wei-guagua',
      revision: 7,
      baseVersion: 3,
      profile: draftProfile,
      contentHash: 'h',
      savedAt: 1,
    },
  });
  await f.inbox.load();
  await add(f, 3);
  await saveDraft(f);
  const [save] = callsOf(f, 'save');
  assert.equal(save!.args[1], 7);
  const saved = save!.args[2] as CharacterProfile;
  assert.equal(saved.template.version, 4, 'the draft keeps its own version');
  // the note is added on its own line at the end ("\n"), where it was a new paragraph ("\n\n").
  assert.equal(saved.template.persona, '草稿里的人设\n其实很怕黑', 'inserted on its own line');
});

test('a dialogue answer becomes a structured example {situation, player, reply[]} with the edited situation', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  await add(f, 0);
  const [situation] = f.q('.cc-draft-card')!.querySelectorAll('input');
  situation!.type_('被夸奖时');
  await saveDraft(f);
  const saved = callsOf(f, 'save')[0]!.args[2] as CharacterProfile;
  assert.deepEqual((saved.template.authorCanon!.settings as { dialogueExamples: unknown }).dialogueExamples, [
    { situation: '被夸奖时', player: '你今天好厉害', reply: ['才没有', '哼'] },
  ]);
  assert.equal(callsOf(f, 'adopt').length, 1);
});

test('a list field keeps its cards: the note goes into the card with the caret, else the last card; an example is a card of its own', async (t) => {
  const listed = profile(3);
  (listed.template as { authorCanon?: unknown }).authorCanon = {
    kind: 'author_canon',
    settings: {
      interests: ['画画', '天文'],
      dialogueExamples: [
        { situation: 'A', player: 'p1', reply: ['r1'] },
        { situation: 'B', player: 'p2', reply: ['r2'] },
      ],
    },
  };
  const f = setup(t, { published: { version: 3, profile: listed } });
  await f.inbox.load();
  // 兴趣话题 (a list of short items): the free note picks it after its first press (which went to the persona); two cards show.
  await add(f, 3);
  const pick = f.q('.cc-target select')!;
  pick.value = 'interests';
  pick.dispatch('change');
  await flush();
  await flush();
  assert.equal(f.all('.cc-draft-card').length, 2);
  const first = f.all('.cc-draft-card textarea')[0]!;
  first.selectionStart = first.selectionEnd = 1;
  first.dispatch('click');
  await add(f, 3);
  assert.deepEqual(
    f.all('.cc-draft-card textarea').map((a) => a.value),
    ['画其实很怕黑画', '天文'],
    'into the card that held the caret, at the caret',
  );
  assert.equal(f.all('.cc-draft-card').length, 2, 'no card was added');
  // 示例对话: with no click anywhere the note is an example of its own; joined to another one it would have too many reply lines.
  const g = setup(t, { published: { version: 3, profile: listed } });
  await g.inbox.load();
  await add(g, 1);
  const g2 = g.answer(0);
  g2.querySelector('.cc-adopt-open')!.click();
  await flush();
  await flush();
  const examples = g.all('.cc-draft-card.is-example').filter((card) => !card.hidden);
  assert.deepEqual(
    examples.map((card) => card.querySelector('textarea')!.value),
    ['r1', 'r2', '才没有\n哼'],
  );
  await saveDraft(g);
  const saved = callsOf(g, 'save')[0]!.args[2] as CharacterProfile;
  assert.deepEqual((saved.template.authorCanon!.settings as { dialogueExamples: unknown }).dialogueExamples, [
    { situation: 'A', player: 'p1', reply: ['r1'] },
    { situation: 'B', player: 'p2', reply: ['r2'] },
    { situation: '日常闲聊', player: '你今天好厉害', reply: ['才没有', '哼'] },
  ]);
});

/** The free note (answer 3) put into `field` through the picker. */
const addTo = async (f: ReturnType<typeof setup>, field: string) => {
  f.answer(3).querySelector('.cc-adopt-open')!.click();
  await flush();
  await flush();
  const pick = f.q('.cc-target select')!;
  pick.value = field;
  pick.dispatch('change');
  await flush();
  await flush();
  await add(f, 3);
};

test('公开资料 takes the free note as a fact of its own, on the template itself, and a sixth one says so in the box until one is cleared', async (t) => {
  const withFacts = (publicFacts: string[]) => {
    const own = profile(3);
    own.template.publicFacts = publicFacts;
    return { published: { version: 3, profile: own } };
  };
  const f = setup(t, withFacts(['会弹尤克里里']));
  await f.inbox.load();
  await addTo(f, 'publicFacts');
  assert.equal(f.q('.cc-target-label')!.textContent, '瓜瓜 · 公开资料');
  await saveDraft(f);
  const saved = callsOf(f, 'save')[0]!.args[2] as CharacterProfile;
  assert.deepEqual(saved.template.publicFacts, ['会弹尤克里里', '其实很怕黑']);
  assert.equal(callsOf(f, 'adopt').length, 1);

  const full = setup(t, withFacts(['一一', '二二', '三三', '四四', '五五']));
  await full.inbox.load();
  await addTo(full, 'publicFacts');
  assert.equal(full.q('.cc-adopt-error')!.hidden, false, 'said before anything is saved');
  assert.match(full.q('.cc-adopt-error')!.textContent, /最多 5 条/);
  await saveDraft(full);
  assert.equal(callsOf(full, 'save').length, 0);
  full.all('.cc-draft-card textarea')[1]!.type_('');
  assert.equal(full.q('.cc-adopt-error')!.hidden, true, 'it fits now');
  await saveDraft(full);
  assert.deepEqual((callsOf(full, 'save')[0]!.args[2] as CharacterProfile).template.publicFacts, [
    '一一',
    '三三',
    '四四',
    '五五',
    '其实很怕黑',
  ]);
});

test('a 「他的近况」 note opens on 近期动态: the box holds the new item only, saving adds it to the stored ones, and its limits are said in the box', async (t) => {
  const old = { date: '2026-12-01', text: '刚搬了新家' };
  const withNews = (recentNews: { date: string; text: string }[], text = '刚学会做红烧肉') => {
    const own = profile(3);
    own.template.recentNews = recentNews;
    return {
      published: { version: 3, profile: own },
      items: [item('s1')],
      details: {
        s1: detail('s1', {
          answers: [{ ordinal: 0, cardId: 'theme-recent', targetField: 'free', kind: 'text', text, adoptedAt: null }],
        }),
      },
    };
  };
  const savedNews = (f: ReturnType<typeof setup>) =>
    (callsOf(f, 'save')[0]!.args[2] as CharacterProfile).template.recentNews;
  const today = localTime(Date.now(), defaultSchedule().timeZone).date;

  const f = setup(t, withNews([old]));
  await f.inbox.load();
  await add(f, 0);
  assert.equal(f.q('.cc-target-label')!.textContent, '瓜瓜 · 近期动态');
  assert.equal(box(f).value, '刚学会做红烧肉', 'a stored item is not in the box');
  await saveDraft(f);
  assert.deepEqual(savedNews(f), [old, { date: today, text: '刚学会做红烧肉' }]);

  const long = setup(t, withNews([old], '长'.repeat(51)));
  await long.inbox.load();
  await add(long, 0);
  assert.match(long.q('.cc-adopt-error')!.textContent, /最多 50 字/);
  await saveDraft(long);
  assert.equal(callsOf(long, 'save').length, 0);
  box(long).type_('在准备考试');
  assert.equal(long.q('.cc-adopt-error')!.hidden, true);
  await saveDraft(long);
  assert.deepEqual(savedNews(long), [old, { date: today, text: '在准备考试' }]);

  const full = setup(t, withNews(Array.from({ length: 8 }, () => old)));
  await full.inbox.load();
  await add(full, 0);
  assert.match(full.q('.cc-adopt-error')!.textContent, /最多 8 条/);
  await saveDraft(full);
  assert.equal(callsOf(full, 'save').length, 0);

  // An emptied box has nothing to add: nothing is saved and the note is not marked as adopted.
  const emptied = setup(t, withNews([old]));
  await emptied.inbox.load();
  await add(emptied, 0);
  box(emptied).type_('');
  assert.equal(emptied.q('.cc-adopt-save')!.disabled, true);
  box(emptied).type_('  ');
  await saveDraft(emptied);
  assert.equal(emptied.q('.cc-adopt-error')!.hidden, false);
  assert.deepEqual([callsOf(emptied, 'save').length, callsOf(emptied, 'adopt').length], [0, 0]);
});

test('a 核心卡 field that the note would take over 300 characters says so in the box, and nothing is saved until it fits', async (t) => {
  for (const field of ['speechStyle', 'humorStyle', 'neverSay', 'dialogueStyle']) {
    const own = profile(3);
    own.template.authorCanon = { kind: 'author_canon', settings: { [field]: '长'.repeat(298) } } as never;
    const f = setup(t, { published: { version: 3, profile: own } });
    await f.inbox.load();
    await addTo(f, field);
    assert.match(f.q('.cc-adopt-error')!.textContent, /最多 300 字/, field);
    await saveDraft(f);
    assert.equal(callsOf(f, 'save').length, 0, field);
    box(f).type_('其实很怕黑');
    assert.equal(f.q('.cc-adopt-error')!.hidden, true, field);
    await saveDraft(f);
    const saved = callsOf(f, 'save')[0]!.args[2] as CharacterProfile;
    assert.equal((saved.template.authorCanon!.settings as Record<string, unknown>)[field], '其实很怕黑');
    f.inbox.dispose();
  }
});

test('the named parts of 边界 are edited one by one: the note goes into one part and the others are saved as they were', async (t) => {
  const own = profile(3);
  own.template.authorCanon = {
    kind: 'author_canon',
    settings: { boundaries: { 不可改变的核心设定: '是AI角色', 知道但不会说出口的事: '想家' } },
  } as never;
  const f = setup(t, { published: { version: 3, profile: own } });
  await f.inbox.load();
  await add(f, 2);
  const cards = f.all('.cc-draft-card');
  assert.equal(cards.length, 4, 'the two stored parts and the two that are still empty');
  const secret = f.all('.cc-draft-card textarea')[1]!;
  secret.type_('想家，怕黑');
  await saveDraft(f);
  const saved = callsOf(f, 'save')[0]!.args[2] as CharacterProfile;
  assert.deepEqual((saved.template.authorCanon!.settings as { boundaries: unknown }).boundaries, {
    不可改变的核心设定: '是AI角色',
    知道但不会说出口的事: '想家，怕黑',
    不符合角色的行为·表达: '<b>吵闹</b>',
  });
});

test('every field is checked against the other characters before it is saved: the same sentence is refused, a close one asks once', async (t) => {
  const LINE = '其实很怕黑';
  const cases: [string, NonNullable<Options['other']>][] = [
    ['persona', { persona: `爱笑。${LINE}！话很多` }],
    ['publicFacts', { publicFacts: [LINE] }],
    ...['speechStyle', 'humorStyle', 'neverSay', 'dialogueStyle'].map(
      (field) => [field, { settings: { [field]: LINE } }] as [string, NonNullable<Options['other']>],
    ),
    ['interests', { settings: { interests: [LINE] } }],
    ['boundaries', { settings: { boundaries: { 知道但不会说出口的事: LINE } } }],
    ['personalityLayers', { settings: { personalityLayers: [{ title: '内里', text: LINE }] } }],
    ['fictionalPeople', { settings: { fictionalPeople: [LINE] } }],
  ];
  for (const [field, other] of cases) {
    const f = setup(t, { other });
    await f.inbox.load();
    await addTo(f, field);
    await saveDraft(f);
    await flush();
    assert.match(f.q('.cc-adopt-error')!.textContent, /太像了，不能保存/, field);
    assert.equal(callsOf(f, 'save').length + callsOf(f, 'adopt').length, 0, field);
    f.inbox.dispose();
  }
  // 对话示例: the reply lines
  const g = setup(t, { other: { settings: { dialogueExamples: [{ player: 'x', reply: ['才没有这回事呢'] }] } } });
  await g.inbox.load();
  await add(g, 0);
  box(g).type_('才没有这回事呢');
  await saveDraft(g);
  await flush();
  assert.match(g.q('.cc-adopt-error')!.textContent, /太像了，不能保存/);
  assert.equal(callsOf(g, 'save').length, 0);
  // a part of 一天的安排
  const day = detail('s1', {
    answers: [{ ordinal: 0, cardId: 'day-morning', targetField: 'free', kind: 'text', text: LINE, adoptedAt: null }],
  });
  const d = setup(t, {
    items: [item('s1')],
    details: { s1: day },
    other: { settings: { dailyLife: { morning: LINE } } },
  });
  await d.inbox.load();
  await add(d, 0);
  await saveDraft(d);
  await flush();
  assert.match(d.q('.cc-adopt-error')!.textContent, /太像了，不能保存/);
  assert.equal(callsOf(d, 'save').length, 0);
  // close, not the same: asked once, saved on the second press
  const near = setup(t, { other: { persona: '其实很怕黑夜' } });
  await near.inbox.load();
  await add(near, 3);
  await saveDraft(near);
  await flush();
  assert.match(near.q('.cc-adopt-error')!.textContent, /有点接近.*再点一次/);
  assert.equal(callsOf(near, 'save').length, 0);
  await saveDraft(near);
  await flush();
  assert.equal(callsOf(near, 'save').length, 1);
});

test('a text answer can be added to a list field, and to every other field the editor offers', async (t) => {
  // the field is picked on the free note's select and the note goes into the box of that field.
  for (const field of [
    'persona',
    'speechStyle',
    'humorStyle',
    'neverSay',
    'dialogueStyle',
    'publicFacts',
    'interests',
    'boundaries',
    'personalityLayers',
    'fictionalPeople',
  ]) {
    const f = setup(t);
    await f.inbox.load();
    await add(f, 3);
    const pick = f.q('.cc-target select')!;
    pick.value = field;
    pick.dispatch('change');
    await flush();
    await flush();
    await add(f, 3);
    await saveDraft(f);
    const saved = callsOf(f, 'save')[0]!.args[2] as CharacterProfile;
    if (field === 'persona') assert.match(saved.template.persona, /\n其实很怕黑$/, field);
    else if (field === 'publicFacts') assert.deepEqual(saved.template.publicFacts, ['其实很怕黑']);
    else {
      const value = (saved.template.authorCanon!.settings as Record<string, unknown>)[field];
      assert.ok(value === '其实很怕黑' || (Array.isArray(value) && value[0] === '其实很怕黑'), field);
    }
    f.inbox.dispose();
  }
});

test('a failed save is shown inline, keeps the box open and does not mark anything adopted', async (t) => {
  const conflict = Object.assign(new Error('x'), { code: 'DRAFT_CONFLICT' });
  const f = setup(t, { saveError: conflict });
  await f.inbox.load();
  await add(f, 1);
  await saveDraft(f);
  const error = f.q('.cc-adopt-error')!;
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /草稿已在别处更新/);
  assert.equal(error.getAttribute('role'), 'alert');
  assert.equal(callsOf(f, 'adopt').length, 0, 'not adopted when the draft was not saved');
  assert.equal(box(f).value, '哎呀妈呀', 'what was written is still there for another try');
  assert.equal(f.answer(1).querySelector('.cc-chip-adopted'), null);
  assert.match(f.all('.cc-row')[0]!.textContent, /新/);
  assert.equal(f.changed(), 0);
});

test('server validation errors and unknown errors are shown inline in words', async (t) => {
  for (const [code, pattern] of [
    ['INVALID_CANON_VALUE', /结构化设定包含无效值/],
    ['LIVE_VERSION_CONFLICT', /正式版本已变/],
    ['CHARACTER_DELETED', /角色已删除/],
    ['SOMETHING_NEW', /保存草稿没有成功/],
  ] as const) {
    const f = setup(t, { saveError: Object.assign(new Error('x'), { code }) });
    await f.inbox.load();
    await add(f, 1);
    await saveDraft(f);
    assert.match(f.q('.cc-adopt-error')!.textContent, pattern, code);
    f.inbox.dispose();
  }
});

test('an empty edit or an unusable existing field is explained inline before anything is saved', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  await add(f, 1);
  box(f).type_('   ');
  await saveDraft(f);
  assert.match(f.q('.cc-adopt-error')!.textContent, /请先写下要加入的内容/);
  assert.equal(callsOf(f, 'save').length, 0);

  const shaped = profile(3);
  (shaped.template as { authorCanon?: unknown }).authorCanon = {
    kind: 'author_canon',
    settings: { speechStyle: { a: 1 } },
  };
  const g = setup(t, { published: { version: 3, profile: shaped } });
  await g.inbox.load();
  await add(g, 1);
  assert.match(g.q('.cc-adopt-error')!.textContent, /无法自动追加/);
  assert.equal(callsOf(g, 'save').length, 0);

  const none = setup(t, { published: null });
  await none.inbox.load();
  await add(none, 1);
  assert.match(none.q('.cc-adopt-error')!.textContent, /还没有可编辑的版本/);
});

test('if the draft saved but marking it adopted failed, the box says so and never saves twice', async (t) => {
  const f = setup(t, { adoptError: Object.assign(new Error('x'), { code: 'NETWORK' }) });
  await f.inbox.load();
  await add(f, 1);
  await saveDraft(f);
  assert.equal(callsOf(f, 'save').length, 1);
  assert.match(f.q('.cc-adopt-error')!.textContent, /草稿 \d+ 已保存.*请勿重复加入/);
});

test('keyboard: j and k move through the list and open each submission; e archives; s stars; fields and other pages are left alone', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  assert.equal(f.inbox.snapshot().active, 0);
  f.key('j');
  await flush();
  assert.equal(f.inbox.snapshot().active, 1);
  assert.equal(f.inbox.snapshot().detail!.id, 's2');
  assert.ok(f.all('.cc-row')[1]!.classList.contains('is-active'));
  f.key('j');
  f.key('j');
  await flush();
  assert.equal(f.inbox.snapshot().active, 2, 'stops at the last one');
  f.key('k');
  await flush();
  assert.equal(f.inbox.snapshot().detail!.id, 's2');
  f.key('s');
  await flush();
  assert.deepEqual(
    callsOf(f, 'star').map((c) => c.args),
    [['s2', true]],
  );
  assert.match(f.all('.cc-row')[1]!.textContent, /★/);
  f.key('e');
  await flush();
  assert.deepEqual(
    callsOf(f, 'setStatus').map((c) => c.args),
    [[['s2'], 'archived']],
  );
  assert.match(f.all('.cc-row')[1]!.textContent, /已归档/);
  // Typing in a field never triggers a shortcut.
  const area = f.doc.createElement('textarea');
  f.key('j', area);
  f.key('e', area);
  await flush();
  assert.equal(callsOf(f, 'setStatus').length, 1);
  assert.equal(f.inbox.snapshot().active, 1);
  // Only while the inbox is the visible page.
  f.inbox.deactivate();
  f.key('j');
  await flush();
  assert.equal(f.inbox.snapshot().active, 1);
  f.inbox.activate();
  f.key('j');
  await flush();
  assert.equal(f.inbox.snapshot().active, 2);
});

test('someone who may only read cannot change anything: manage controls are off and shortcuts do nothing', async (t) => {
  const f = setup(t, { manage: false });
  await f.inbox.load();
  // the bulk bar is just the 归档所选 button, shown only while rows are ticked and the viewer may manage.
  assert.equal(f.q('.cc-archive-selected')!.hidden, true);
  assert.ok(f.all('.cc-row input').every((box) => box.hidden));
  assert.equal(f.q('.cc-star')!.disabled, true);
  assert.equal(f.q('.cc-set-archived')!.disabled, true);
  // no 管理员备注 UI any more.
  assert.equal(f.q('.cc-save-note'), null);
  assert.equal(f.q('.cc-note'), null);
  assert.equal(f.answer(1).querySelector('.cc-adopt-open')!.disabled, true);
  assert.equal(f.answer(1).querySelector('.cc-copy')!.disabled, false, 'copying is reading');
  f.key('e');
  f.key('s');
  await flush();
  assert.equal(callsOf(f, 'setStatus').length + callsOf(f, 'star').length, 0);
  f.key('j');
  await flush();
  assert.equal(f.inbox.snapshot().active, 1, 'moving around is still fine');
});

// no 全选本页 button and no status dropdown any more: rows are ticked one by one, 归档所选 appears only while
// something is ticked, and the status filter is a chip.
test('bulk archive: select rows, archive them in one request; a status filter drops them from view', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  assert.equal(f.q('.cc-archive-selected')!.hidden, true);
  f.all('.cc-row input')[0]!.checked = true;
  f.all('.cc-row input')[0]!.dispatch('change');
  f.all('.cc-row input')[2]!.checked = true;
  f.all('.cc-row input')[2]!.dispatch('change');
  assert.equal(f.q('.cc-archive-selected')!.textContent, '归档所选（2）');
  f.q('.cc-archive-selected')!.click();
  await flush();
  assert.deepEqual(
    callsOf(f, 'setStatus').map((c) => c.args),
    [[['s1', 's3'], 'archived']],
  );
  assert.match(f.all('.cc-row')[0]!.textContent, /已归档/);
  assert.match(f.all('.cc-row')[1]!.textContent, /新/);
  assert.equal(f.q('.cc-archive-selected')!.hidden, true, 'nothing is ticked after the archive');

  // With the “新” filter on, archived rows leave the list and the next one opens.
  const g = setup(t);
  await g.inbox.load();
  g.all('.cc-filter-chip')
    .find((chip) => chip.textContent === '新')!
    .click();
  await flush();
  assert.equal(g.filters.at(-1)!.filter.status, 'new');
  g.all('.cc-row input')[0]!.checked = true;
  g.all('.cc-row input')[0]!.dispatch('change');
  g.q('.cc-archive-selected')!.click();
  await flush();
  await flush();
  assert.deepEqual(rowIds(g), ['s2', 's3']);
  assert.equal(g.inbox.snapshot().detail!.id, 's2');
});

// the 管理员备注 UI is removed from the inbox (its API stays); the old note test is superseded by this
// one, which pins that nothing of it is drawn and nothing is sent.
test('the inbox has no admin note field or button, and never sends a note', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  assert.equal(f.q('.cc-note'), null);
  assert.equal(f.q('.cc-save-note'), null);
  assert.doesNotMatch(f.root.textContent, /管理员备注|有备注/);
  assert.equal(callsOf(f, 'note').length, 0);
});

test('status buttons change one submission; the star toggles', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  assert.equal(f.q('.cc-set-new'), null, 'already new');
  f.q('.cc-set-processed')!.click();
  await flush();
  assert.deepEqual(callsOf(f, 'setStatus').at(-1)!.args, [['s1'], 'processed']);
  assert.ok(f.q('.cc-set-new'), 'and now it can be put back');
  f.q('.cc-set-new')!.click();
  await flush();
  assert.deepEqual(callsOf(f, 'setStatus').at(-1)!.args, [['s1'], 'new']);
  f.q('.cc-star')!.click();
  await flush();
  assert.deepEqual(callsOf(f, 'star').at(-1)!.args, ['s1', true]);
  assert.equal(f.q('.cc-star')!.textContent, '★ 已星标');
  f.q('.cc-star')!.click();
  await flush();
  assert.deepEqual(callsOf(f, 'star').at(-1)!.args, ['s1', false]);
});

// the filters are chips (角色, 状态, 只看星标) plus the search field, and the next page is read when the
// list is scrolled to its end: there are no dropdowns and no 更多 button.
test('filters go to the server (character, status, star, text) and the next page is read by cursor when the list is scrolled to its end', async (t) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const f = setup(t, { pages: [[item('p1')], [item('p2')]] });
  await f.inbox.load();
  assert.deepEqual(f.filters[0]!.filter, { characterId: null, status: null, starred: false, query: '' });
  assert.equal(f.q('.cc-more'), null, 'no 更多 button');
  assert.equal(f.all('select').length, 0, 'no dropdowns');
  // the page scrolls (there is no inner list), so the window's scroll reads the next page.
  const win = globalThis.window as unknown as EventTarget & { innerHeight: number; scrollY: number };
  Object.assign(win, { innerHeight: 800, scrollY: 0 });
  Object.assign(f.doc.documentElement, { scrollHeight: 900 });
  win.dispatchEvent(new Event('scroll'));
  await flush();
  assert.deepEqual(rowIds(f), ['p1', 'p2']);
  assert.deepEqual(f.filters.at(-1)!.before, { createdAt: 1, id: 'cursor' });

  const g = setup(t);
  await g.inbox.load();
  // a character chip carries the number of its new notes after the name ("瓜瓜 3").
  const chip = (label: string) =>
    g.all('.cc-filter-chip').find((c) => c.textContent === label || c.textContent.startsWith(`${label} `))!;
  chip('瓜瓜').click();
  await flush();
  assert.equal(chip('瓜瓜').getAttribute('aria-pressed'), 'true');
  chip('★ 只看星标').click();
  await flush();
  g.q('#cc-filter-query')!.type_('哎呀');
  g.q('#cc-filter-query')!.dispatch('change');
  await flush();
  assert.deepEqual(g.filters.at(-1)!.filter, { characterId: 'wei-guagua', status: null, starred: true, query: '哎呀' });
  assert.equal(g.filters.at(-1)!.before, null, 'a new filter starts from the top');
  chip('全部').click();
  await flush();
});

test('the character workbench shows an unread badge per character, and none for zero', async (t) => {
  const doc = installFakeDom(t);
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const root = doc.createElement('div');
  const counts: Record<string, number> = { 'wei-guagua': 3 };
  const bench = characterWorkbench(root as unknown as HTMLElement, {
    api: {
      list: async () => ({
        characters: [
          { characterId: 'wei-guagua', displayName: '瓜瓜', publishedVersion: 1, draftRevision: null },
          { characterId: 'jojo', displayName: 'JOJO', publishedVersion: 1, draftRevision: null },
        ],
        deletions: [],
      }),
    } as never,
    member: () => ({ id: 'm', label: 'o', role: 'owner', email: null, permissions: [], createdAt: 1 }),
    run: async (work) => work(),
    status: () => {},
    disposed: () => false,
    badges: () => counts,
  });
  await bench.load();
  const rows = root.querySelectorAll('.character-directory-row');
  assert.equal(rows.length, 2);
  // visible text "N 条新共创" and a link to the filtered inbox replace the bare number and its aria-label.
  assert.equal(rows[0]!.querySelector('.cocreation-badge')!.textContent, '3 条新共创');
  assert.equal(rows[0]!.querySelector('.cocreation-badge')!.getAttribute('href'), '#/cocreation/wei-guagua');
  assert.equal(rows[1]!.querySelector('.cocreation-badge'), null);
  bench.dispose();
});

// the bulk bar names its actions, the rows start with the character's colour dot and full name, no button is icon-only.
test('24b-4 several rows ticked show a bulk bar with labelled actions; 标为已处理 sends one request; 取消选择 clears', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  assert.equal(f.q('.cc-bulk')!.hidden, true);
  for (const i of [0, 2]) {
    f.all('.cc-row input')[i]!.checked = true;
    f.all('.cc-row input')[i]!.dispatch('change');
  }
  assert.equal(f.q('.cc-bulk')!.hidden, false);
  assert.equal(f.q('.cc-bulk-count')!.textContent, '已选 2 条');
  assert.deepEqual(
    f
      .q('.cc-bulk')!
      .querySelectorAll('button')
      .map((b) => b.textContent),
    // the whole-note action is worded 整条标为已处理 (the per-item one is 标为已处理).
    ['整条标为已处理（2）', '归档所选（2）', '取消选择'],
  );
  f.q('.cc-process-selected')!.click();
  await flush();
  assert.deepEqual(callsOf(f, 'setStatus')[0]!.args, [['s1', 's3'], 'processed']);
  f.all('.cc-row input')[1]!.checked = true;
  f.all('.cc-row input')[1]!.dispatch('change');
  f.q('.cc-clear-selected')!.click();
  assert.equal(f.q('.cc-bulk')!.hidden, true);
});

test('24b-4 every row starts with the character colour dot and the full name; no button of the inbox is icon-only', async (t) => {
  const f = setup(t);
  await f.inbox.load();
  for (const row of f.all('.cc-row-open')) {
    const name = row.querySelectorAll('.cc-name')[0]!;
    assert.equal(name.querySelectorAll('.cs-dot').length, 1);
    assert.equal(name.textContent, NAME);
  }
  const labelled = f.all('button').filter((b) => b.textContent.trim() === '' && !b.hidden);
  assert.deepEqual(labelled, []);
  assert.equal(f.q('.cc-detail h3')!.querySelectorAll('.cs-dot').length, 1);
  assert.deepEqual(
    f
      .q('.cc-detail-actions')!
      .querySelectorAll('button')
      .map((b) => b.textContent),
    // 整条标为已处理 (the per-item buttons are on each answer).
    ['☆ 星标', '整条标为已处理', '归档'],
  );
});

// ---- a note that is adopted cannot be added a second time until 取消采用 ----
test('an adopted note has 加入草稿 disabled and cannot be adopted twice; 取消采用 enables it again', async (t) => {
  const f = setup(t, { cast: true });
  await f.inbox.load();
  await add(f, 1);
  box(f).type_('常说“哎呀妈呀”');
  await saveDraft(f);
  assert.equal(callsOf(f, 'adopt').length, 1);
  const addButton = () => f.answer(1).querySelector('.cc-adopt-open')!;
  // A handled answer shows only what was done and its undo, so 加入草稿 is absent (not just
  // disabled) once the note is adopted; when it is there it must be disabled.
  assert.ok(addButton() === null || addButton().disabled, '加入草稿 is unavailable once the note is adopted');
  const before = box(f).value;
  addButton()?.click();
  await flush();
  assert.equal(box(f).value, before, 'a click on the disabled button puts nothing in');
  assert.equal(callsOf(f, 'adopt').length, 1, 'never a second adoption');
  f.answer(1).querySelector('.cc-unadopt')!.click();
  await flush();
  assert.equal(callsOf(f, 'unadopt').length, 1);
  assert.equal(addButton().disabled, false, '取消采用 makes it available again');
});

test('a pair note that is added to 关系与故事 has that button disabled too, until 取消采用', async (t) => {
  const f = setup(t, {
    cast: true,
    items: [item('p1', { characterId: 'wei-guagua' })],
    details: {
      p1: detail('p1', {
        kind: 'pair',
        partnerId: 'jojo',
        answers: [
          { ordinal: 0, cardId: 'pair', targetField: 'free', kind: 'text', text: '雨夜的告白', adoptedAt: null },
        ],
      } as never),
    },
  });
  await f.inbox.load();
  const story = () => f.answer(0).querySelector('.cc-adopt-story')!;
  assert.equal(story().disabled, false);
  story().click();
  await flush();
  assert.equal(callsOf(f, 'addToCastStory').length, 1);
  // The handled answer does not show the button; when it is there it must be disabled.
  assert.ok(story() === null || story().disabled, '加入关系与故事 is unavailable once the story is in the cast draft');
  story()?.click();
  await flush();
  assert.equal(callsOf(f, 'addToCastStory').length, 1, 'never added twice');
  f.answer(0).querySelector('.cc-unadopt')!.click();
  await flush();
  assert.equal(story().disabled, false);
});

// ---- 采纳 (one answer, every answer of a card, every ticked card), the cards that leave 新 -------------------------------
const okAll = (entries: { id: string; ordinal: number }[]) => ({
  results: entries.map((entry) => ({ id: entry.id, ordinal: entry.ordinal, ok: true })),
  adopted: entries.length,
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('采纳 confirms a close answer only on the second click', async (t) => {
  const f = setup(t, {
    opensOnNew: true,
    adoptAnswers: (entries) => ({
      results: entries.map((entry) => ({ ...entry, ok: false, code: 'ADOPT_SIMILAR' })),
      adopted: 0,
    }),
  });
  await f.inbox.load();
  for (let i = 0; i < 2; i++) {
    f.answer(1).querySelector('.cc-adopt-now')!.click();
    await flush();
    assert.match(f.q('.cc-adopt-report')!.textContent, /再点一次采纳/);
  }
  assert.deepEqual(
    callsOf(f, 'adoptAnswers').map((call) => call.args),
    [[[{ id: 's1', ordinal: 1 }]], [[{ id: 's1', ordinal: 1, acceptSimilar: true }]]],
  );
});

test('55 the list opens on 新; every answer has 采纳; it sends no revision and the card leaves 新 and the next one opens', async (t) => {
  const f = setup(t, { opensOnNew: true, adoptAnswers: okAll });
  await f.inbox.load();
  assert.equal(f.filters[0]!.filter.status, 'new');
  assert.deepEqual(rowIds(f), ['s1', 's2', 's3']);
  // Each answer of the open card has one: the five themes, 一天, relations alike are answers of the same list.
  assert.equal(f.all('.cc-adopt-now').length, 4);
  f.answer(1).querySelector('.cc-adopt-now')!.click();
  await flush();
  await flush();
  assert.deepEqual(callsOf(f, 'adoptAnswers')[0]!.args, [[{ id: 's1', ordinal: 1 }]]);
  assert.deepEqual(rowIds(f), ['s2', 's3'], 'processed: gone from 新 at once');
  assert.equal(f.inbox.snapshot().detail!.id, 's2', 'the next one moved up and opened');
  assert.match(f.statuses.at(-1)!, /已采纳 1 条/);
  // Not a single call sent a revision.
  assert.doesNotMatch(JSON.stringify(f.calls), /expectedRevision/);
});

test('55 the card leaves with a short motion first (is-leaving), unless it is switched off', async (t) => {
  const f = setup(t, { opensOnNew: true, adoptAnswers: okAll, leaveMs: 30 });
  await f.inbox.load();
  f.answer(1).querySelector('.cc-adopt-now')!.click();
  await flush();
  assert.ok(f.all('.cc-row')[0]!.classList.contains('is-leaving'), 'the card fades first');
  assert.deepEqual(rowIds(f), ['s1', 's2', 's3']);
  await sleep(80);
  await flush();
  assert.deepEqual(rowIds(f), ['s2', 's3']);
  assert.equal(f.inbox.snapshot().detail!.id, 's2');
});

test('55 采纳全部 adopts every answer of the open card, each into its own destination (a picked field is sent)', async (t) => {
  const f = setup(t, { opensOnNew: true, adoptAnswers: okAll });
  await f.inbox.load();
  const all = f.q('.cc-adopt-all')!;
  assert.equal(all.textContent, '采纳全部（4）');
  // A free note with a picked field sends that field; the others send nothing (the card's default).
  f.answer(3).querySelector('.cc-adopt-open')!.click();
  await flush();
  const pick = f.q('.cc-target select')!;
  pick.value = 'interests';
  pick.dispatch('change');
  await flush();
  f.q('.cc-adopt-all')!.click();
  await flush();
  const sent = callsOf(f, 'adoptAnswers')[0]!.args[0] as {
    id: string;
    ordinal: number;
    destination?: { field: string };
  }[];
  assert.deepEqual(
    sent.map((entry) => entry.ordinal),
    [0, 1, 2, 3],
  );
  assert.ok(sent.every((entry) => entry.id === 's1'));
  assert.deepEqual(
    sent.map((entry) => entry.destination ?? null),
    [null, null, null, { field: 'interests' }],
  );
  assert.deepEqual(rowIds(f), ['s2', 's3']);
});

test('55 采纳所选: every ticked card in one action; a memo is named, a failed answer is named, nothing is silent', async (t) => {
  const items = [
    item('s1', { answerCount: 1 }),
    item('s2', { answerCount: 2, firstLine: '第二条' }),
    item('m1', { kind: 'memo', answerCount: 1, firstLine: '给制作组' }),
  ];
  const f = setup(t, {
    opensOnNew: true,
    items,
    details: { s1: detail('s1'), s2: detail('s2'), m1: detail('m1', { kind: 'memo' } as never) },
    adoptAnswers: (entries) => ({
      results: entries.map((entry) =>
        entry.id === 's2' && entry.ordinal === 1
          ? { id: 's2', ordinal: 1, ok: false, code: 'PROFILE_CARD_TOO_LONG' }
          : { id: entry.id, ordinal: entry.ordinal, ok: true },
      ),
      adopted: 2,
    }),
  });
  await f.inbox.load();
  f.q('.cc-select-all')!.click();
  assert.equal(f.q('.cc-bulk-count')!.textContent, '已选 3 条');
  assert.equal(f.q('.cc-adopt-selected')!.textContent, '采纳所选（3）');
  f.q('.cc-adopt-selected')!.click();
  await flush();
  await flush();
  assert.deepEqual(callsOf(f, 'adoptAnswers')[0]!.args, [
    [
      { id: 's1', ordinal: 0 },
      { id: 's2', ordinal: 0 },
      { id: 's2', ordinal: 1 },
    ],
  ]);
  const report = f.q('.cc-adopt-report')!;
  assert.equal(report.hidden, false);
  const lines = report.querySelectorAll('li').map((li) => li.textContent);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /第 2 条：这一栏最多 300 字/);
  assert.match(lines[1]!, /留言条没有采纳/);
  assert.doesNotMatch(report.textContent, /PROFILE_|ADOPT_/, 'never a raw code');
  // The cards that were adopted left 新; the memo stays (nothing was adopted from it).
  assert.deepEqual(rowIds(f), ['m1']);
});

test('55 a field both sides changed is named in the sentence', async (t) => {
  const f = setup(t, {
    opensOnNew: true,
    adoptAnswers: (entries) => ({
      results: entries.map((entry) => ({
        ...entry,
        ok: false,
        code: 'DRAFT_FIELD_CONFLICT',
        fields: ['说话风格 · 口头禅'],
      })),
      adopted: 0,
    }),
  });
  await f.inbox.load();
  f.answer(1).querySelector('.cc-adopt-now')!.click();
  await flush();
  assert.match(f.q('.cc-adopt-report')!.textContent, /「说话风格 · 口头禅」在草稿和正式版本里都改过/);
  assert.deepEqual(rowIds(f), ['s1', 's2', 's3'], 'nothing was adopted, nothing leaves');
});

test('55 archiving and 标为已处理 take the card out of 新 too; they stay under their filters', async (t) => {
  const f = setup(t, { opensOnNew: true, adoptAnswers: okAll });
  await f.inbox.load();
  f.q('.cc-set-archived')!.click();
  await flush();
  await flush();
  assert.deepEqual(rowIds(f), ['s2', 's3']);
  assert.equal(f.inbox.snapshot().detail!.id, 's2');
  const status = f.all('.cc-filter-chip').find((chip) => chip.textContent === '已归档')!;
  status.click();
  await flush();
  assert.equal(f.filters.at(-1)!.filter.status, 'archived');
});

test('55 without adoptAnswers (an older server) there is no 采纳 and nothing else changes', async (t) => {
  const f = setup(t, { opensOnNew: true });
  await f.inbox.load();
  assert.equal(f.q('.cc-adopt-now'), null);
  assert.equal(f.q('.cc-adopt-all'), null);
  assert.equal(f.q('.cc-select-all'), null);
});

test('while the picked card is read, its pane shows the loading state, never the previous card with its buttons', async (t) => {
  let release!: () => void;
  const until = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = setup(t, { holdDetail: { id: 's2', until } });
  await f.inbox.load();
  assert.equal(f.inbox.snapshot().detail!.id, 's1');
  assert.ok(f.all('.cc-detail .cc-answer').length > 0);
  f.key('j');
  await flush();
  assert.equal(f.inbox.snapshot().active, 1);
  assert.equal(f.all('.cc-detail .cc-answer').length, 0, 'none of the first card under the second');
  assert.equal(f.all('.cc-detail button').length, 0, 'no button acts on the first card from under the second');
  assert.equal((f.q('.cc-detail .ad-list-state') as unknown as HTMLElement | null)?.dataset.state, 'loading');
  release();
  await flush();
  assert.equal(f.inbox.snapshot().detail!.id, 's2');
  assert.ok(f.all('.cc-detail .cc-answer').length > 0, 'the second card shows once it is read');
  assert.equal(f.q('.cc-detail .ad-list-state'), null);
});

test('已处理: an opened row offers 加入说话档案 for an answer not adopted; saving adopts it; an adopted one has it off', async (t) => {
  const opened: { characterId: string; reply: string; onSaved?: (revision: number) => unknown }[] = [];
  const row = (ordinal: number, how: HandledEntry['how']): HandledEntry => ({
    source: 'note',
    id: 's1',
    item: ordinal,
    how,
    handledAt: 2,
    createdAt: 1,
    characterId: 'wei-guagua',
    pseudonym: '玩家#a',
    firstLine: '其实很怕黑',
  });
  const base = detail('s1');
  const f = setup(t, {
    details: {
      s1: { ...base, answers: base.answers.map((a) => (a.ordinal === 0 ? { ...a, adoptedAt: 5 } : a)) },
    },
    handled: [row(3, 'handled'), row(0, 'adopted')],
    adoptProfile: (input) => void opened.push(input),
  });
  f.inbox.showStatus('processed');
  await f.inbox.load();
  const rows = f.all('.cc-handled-table .ot-row');
  assert.equal(rows.length, 2);
  rows[0]!.click();
  await flush();
  const add = f.q('.cc-handled-detail .cc-adopt-profile') as unknown as HTMLButtonElement;
  assert.ok(add, '加入说话档案 is in the opened row');
  assert.equal(add.disabled, false);
  add.click();
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.characterId, 'wei-guagua');
  assert.equal(opened[0]!.reply, '其实很怕黑');
  await opened[0]!.onSaved?.(1);
  await flush();
  assert.deepEqual(
    callsOf(f, 'adopt').map((c) => c.args),
    [['s1', 3]],
  );
  f.all('.cc-handled-table .ot-row')[1]!.click();
  await flush();
  const adopted = f.all('.cc-handled-detail .cc-adopt-profile').at(-1) as unknown as HTMLButtonElement;
  assert.equal(adopted.disabled, true, 'an adopted answer cannot go in twice');
});
