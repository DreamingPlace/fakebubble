import assert from 'node:assert/strict';
import test from 'node:test';
import { broadcastView } from '../../../src/features/admin/broadcast-view.ts';
import type {
  BroadcastAdminClient,
  BroadcastDetail,
  BroadcastDraft,
  BroadcastListRow,
} from '../../../src/services/broadcast-admin-api.ts';
import { flush, installFakeDom, type FakeElement } from '../fake-dom.ts';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-12-27T10:00:00Z');

/** 广播 with one character and a list the test gives; what the page sends and asks is recorded. */
async function mount(t: test.TestContext, rows: BroadcastListRow[] = [], detail: Partial<BroadcastDetail> = {}) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const created: BroadcastDraft[] = [];
  const updated: BroadcastDraft[] = [];
  const asked: string[] = [];
  const api = {
    options: async () => ({
      characters: [{ characterId: 'jojo', name: 'JOJO', color: null, voice: false }],
      recipients: 2,
      speechAvailable: false,
      limits: { bubbles: 3, bubbleCharacters: 60, totalCharacters: 150, audioBytes: 1 },
      now: NOW,
    }),
    list: async () => ({ broadcasts: rows, recipients: 2 }),
    detail: async () => ({ ...rows[0]!, editable: true, voices: {}, ...detail }),
    create: async (_id: string, draft: BroadcastDraft) => {
      created.push(draft);
      return rows[0]!;
    },
    update: async (_request: string, _id: string, _revision: number, draft: BroadcastDraft) => {
      updated.push(draft);
      return rows[0]!;
    },
  } as unknown as BroadcastAdminClient;
  const view = broadcastView(root, {
    api,
    run: (work) => work(),
    confirm: async (options) => {
      asked.push(String(options.message));
      return true;
    },
    toast: () => {},
    newRequestId: () => 'request',
    disposed: () => false,
    now: () => NOW,
  });
  await view.load();
  const one = (selector: string) => (root as unknown as FakeElement).querySelector(selector) as FakeElement;
  const type = (selector: string, value: string) => {
    one(selector).value = value;
    one(selector).dispatch('input');
  };
  return {
    one,
    created,
    updated,
    asked,
    button: (text: string) =>
      (root as unknown as FakeElement).querySelectorAll('button').find((b) => b.textContent === text)!,
    /** Everything a scheduled broadcast needs but its time. */
    compose() {
      const box = one('.bc-char input');
      box.checked = true;
      box.dispatch('change');
      type('.bc-bubble', '明天见');
      one('[data-seg="later"]').click();
    },
    typeTime(day: string, time: string) {
      type('#bc-day', day);
      type('#bc-time', time);
    },
    async send() {
      one('#bc-send').click();
      await flush();
    },
    pressed: () => ['PDT', 'PST'].filter((zone) => one(`[data-seg="${zone}"]`).getAttribute('aria-pressed') === 'true'),
  };
}
const scheduled = (sendAt: number): BroadcastListRow => ({
  id: 'b1',
  state: 'scheduled',
  revision: 1,
  sendAt,
  characters: [{ characterId: 'jojo', name: 'JOJO' }],
  recipients: 0,
  delivered: 0,
  percent: 0,
  bubbles: ['明天见'],
});

test('a scheduled 广播: the time is typed in Los Angeles, the question repeats it with its zone, the instant is UTC', async (t) => {
  const f = await mount(t);
  f.compose();
  f.typeTime('2026-12-28', '9:05');
  assert.equal(f.one('.bc-twice').dataset.open, 'false', 'nothing to choose');
  await f.send();
  assert.equal(f.created[0]!.sendAt, at('2026-12-28T17:05:00Z'));
  assert.match(f.asked[0]!, /^将在 2026-12-28 09:05 PST 由 1 个角色/);
  f.compose();
  f.typeTime('2027-07-01', '10:00');
  await f.send();
  assert.equal(f.created[1]!.sendAt, at('2027-07-01T17:00:00Z'));
  assert.match(f.asked[1]!, /^将在 2027-07-01 10:00 PDT 由/);
});

test('a time the clocks skip is refused with the reason, and nothing is sent', async (t) => {
  const f = await mount(t);
  f.compose();
  f.typeTime('2027-03-14', '02:30');
  assert.equal(
    f.one('.bc-why').textContent,
    '2027-03-14 02:30 不存在：这天开始夏令时，02:00 直接跳到 03:00。请换一个时间。',
  );
  assert.equal(f.one('#bc-send').disabled, true);
  assert.equal(f.one('.bc-twice').dataset.open, 'false');
  await f.send();
  assert.deepEqual([f.created.length, f.asked.length], [0, 0]);
  // Sending now needs no time, so the sentence goes with the choice.
  f.one('[data-seg="now"]').click();
  assert.equal(f.one('.bc-why').textContent, '');
});

test('a time that occurs twice asks PDT or PST first; another typed time asks again', async (t) => {
  const f = await mount(t);
  f.compose();
  f.typeTime('2027-11-07', '01:30');
  assert.match(f.one('.bc-why').textContent, /^2027-11-07 01:30 会出现两次/);
  assert.equal(f.one('.bc-twice').dataset.open, 'true');
  assert.deepEqual(f.pressed(), [], 'neither is chosen for the person');
  await f.send();
  assert.deepEqual([f.created.length, f.asked.length], [0, 0]);
  f.one('[data-seg="PDT"]').click();
  assert.equal(f.one('.bc-why').textContent, '');
  f.typeTime('2027-11-07', '01:45');
  assert.deepEqual(f.pressed(), []);
  assert.equal(f.one('#bc-send').disabled, true);
  f.one('[data-seg="PST"]').click();
  assert.equal(f.one('.bc-twice').dataset.open, 'true', 'the choice stays on screen and can be changed');
  await f.send();
  assert.equal(f.created[0]!.sendAt, at('2027-11-07T09:45:00Z'));
  assert.match(f.asked[0]!, /^将在 2027-11-07 01:45 PST 由/);
});

test('修改 fills in the Los Angeles time and the zone it was set in, so saving it unchanged keeps the instant', async (t) => {
  for (const [iso, zone] of [
    ['2027-11-07T08:30:00Z', 'PDT'],
    ['2027-11-07T09:30:00Z', 'PST'],
  ] as const) {
    const f = await mount(t, [scheduled(at(iso))], { bubbles: ['明天见'], characterIds: ['jojo'] });
    f.button('修改').click();
    await flush();
    assert.deepEqual([f.one('#bc-day').value, f.one('#bc-time').value], ['2027-11-07', '01:30']);
    assert.deepEqual(f.pressed(), [zone]);
    await f.send();
    assert.equal(f.updated[0]!.sendAt, at(iso));
    assert.match(f.asked[0]!, new RegExp(`2027-11-07 01:30 ${zone} 发出`));
    // Giving an edit up takes its time, its choice and its sentence with it.
    f.button('修改').click();
    await flush();
    f.typeTime('2027-03-14', '02:30');
    assert.match(f.one('.bc-why').textContent, /不存在/);
    f.button('放弃修改').click();
    assert.deepEqual([f.one('#bc-day').value, f.one('#bc-time').value, f.pressed()], ['', '', []]);
    assert.equal(f.one('.bc-why').textContent, '请先选择角色。');
  }
});

test('the history shows the words of each 广播, one line per bubble, as plain text', async (t) => {
  const f = await mount(t, [{ ...scheduled(NOW), state: 'sent', bubbles: ['大家好', '<b>今晚</b>有个小活动'] }]);
  assert.deepEqual(
    f
      .one('.bc-row[data-state="sent"]')
      .querySelectorAll('.bc-words p')
      .map((p) => p.textContent),
    ['大家好', '<b>今晚</b>有个小活动'],
  );
});
