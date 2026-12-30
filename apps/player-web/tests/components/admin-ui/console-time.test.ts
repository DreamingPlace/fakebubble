import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bucketAt,
  dateText,
  dateTimeSecondsText,
  dateTimeText,
  dateTimeZoneText,
  timeText,
  typedTime,
  zoneText,
} from '../../../src/features/admin/system-format.ts';
import { exportButton } from '../../../src/features/admin/export/export-dialog.ts';
import { restoreBar } from '../../../src/features/admin/ui/edit-keeper.ts';
import { flush, installFakeDom, type FakeElement } from '../fake-dom.ts';

const at = (iso: string) => Date.parse(iso);

test('a winter time is PST (-08:00) and a summer time PDT (-07:00), in every form', () => {
  const winter = at('2026-12-25T05:30:09Z');
  assert.equal(winter, at('2026-12-24T21:30:09-08:00'));
  assert.equal(dateText(winter), '2026-12-24');
  assert.equal(timeText(winter), '21:30');
  assert.equal(dateTimeText(winter), '2026-12-24 21:30');
  assert.equal(dateTimeSecondsText(winter), '2026-12-24 21:30:09');
  assert.equal(zoneText(winter), '时间：洛杉矶（PST）');

  const summer = at('2027-07-01T05:30:09Z');
  assert.equal(summer, at('2027-06-30T22:30:09-07:00'));
  assert.equal(dateText(summer), '2027-06-30');
  assert.equal(timeText(summer), '22:30');
  assert.equal(dateTimeText(summer), '2027-06-30 22:30');
  assert.equal(dateTimeSecondsText(summer), '2027-06-30 22:30:09');
  assert.equal(zoneText(summer), '时间：洛杉矶（PDT）');

  assert.equal(dateTimeText(at('2026-12-25T08:00:00Z')), '2026-12-25 00:00', 'midnight is 00:00, never 24:00');
  assert.equal(dateTimeText(null), '—');
});

test('2027-03-14: 01:59 PST is followed by 03:00 PDT', () => {
  const before = at('2027-03-14T09:59:00Z');
  const after = at('2027-03-14T10:00:00Z');
  assert.equal(dateTimeText(before), '2027-03-14 01:59');
  assert.equal(zoneText(before), '时间：洛杉矶（PST）');
  assert.equal(dateTimeText(after), '2027-03-14 03:00');
  assert.equal(zoneText(after), '时间：洛杉矶（PDT）');
});

test('2027-11-07: 01:59 PDT is followed by 01:00 PST', () => {
  const before = at('2027-11-07T08:59:00Z');
  const after = at('2027-11-07T09:00:00Z');
  assert.equal(dateTimeText(before), '2027-11-07 01:59');
  assert.equal(zoneText(before), '时间：洛杉矶（PDT）');
  assert.equal(dateTimeText(after), '2027-11-07 01:00');
  assert.equal(zoneText(after), '时间：洛杉矶（PST）');
});

test('an hour or 5-minute chart bucket is the UTC instant it starts at; a day is no instant', () => {
  assert.equal(bucketAt('2026-11-20T09'), at('2026-11-20T09:00:00Z'));
  assert.equal(bucketAt('2026-11-20T09:35'), at('2026-11-20T09:35:00Z'));
  assert.equal(timeText(bucketAt('2026-11-20T09:35')!), '01:35');
  assert.equal(bucketAt('2026-11-20'), null);
});

test('a typed Los Angeles time is one UTC instant: PST in winter, PDT in summer', () => {
  assert.deepEqual(typedTime('2026-12-24', '21:30'), { at: at('2026-12-25T05:30:00Z') });
  assert.deepEqual(typedTime('2027-07-01', '10:00'), { at: at('2027-07-01T17:00:00Z') });
  assert.deepEqual(typedTime('2026-12-25', '00:00'), { at: at('2026-12-25T08:00:00Z') });
  assert.deepEqual(typedTime('2027-07-01', '10:00', 'PST'), { at: at('2027-07-01T17:00:00Z') }, 'nothing to choose');
  assert.equal(dateTimeZoneText(at('2026-12-25T05:30:00Z')), '2026-12-24 21:30 PST');
  assert.equal(dateTimeZoneText(at('2027-07-01T17:00:00Z')), '2027-07-01 10:00 PDT');
});

test('2027-03-14: 02:00 to 02:59 does not exist and is refused, whatever zone is named; the minutes around it are sent', () => {
  assert.deepEqual(typedTime('2027-03-14', '01:59'), { at: at('2027-03-14T09:59:00Z') });
  for (const time of ['02:00', '02:30', '02:59'])
    for (const meant of [null, 'PDT', 'PST'] as const)
      assert.deepEqual(typedTime('2027-03-14', time, meant), {
        problem: `2027-03-14 ${time} 不存在：这天开始夏令时，02:00 直接跳到 03:00。请换一个时间。`,
        repeated: false,
      });
  assert.deepEqual(typedTime('2027-03-14', '03:00'), { at: at('2027-03-14T10:00:00Z') });
});

test('2027-11-07: 01:00 to 01:59 occurs twice and is asked about; PDT is the first, PST the second', () => {
  assert.deepEqual(typedTime('2027-11-07', '00:59'), { at: at('2027-11-07T07:59:00Z') });
  for (const time of ['01:00', '01:30', '01:59'])
    assert.deepEqual(typedTime('2027-11-07', time), {
      problem: `2027-11-07 ${time} 会出现两次：这天结束夏令时。请选 PDT（第一次）还是 PST（第二次）。`,
      repeated: true,
    });
  assert.deepEqual(typedTime('2027-11-07', '01:30', 'PDT'), { at: at('2027-11-07T08:30:00Z') });
  assert.deepEqual(typedTime('2027-11-07', '01:30', 'PST'), { at: at('2027-11-07T09:30:00Z') });
  assert.deepEqual(typedTime('2027-11-07', '02:00'), { at: at('2027-11-07T10:00:00Z') });
});

test('every time of 2027 read back from its instant is the time that was typed; only the two changes stand out', () => {
  const odd: string[] = [];
  for (let wall = at('2027-01-01T00:00:00Z'); wall < at('2028-01-01T00:00:00Z'); wall += 30 * 60_000) {
    const [day, time] = [
      new Date(wall).toISOString().slice(0, 10),
      new Date(wall).toISOString().slice(11, 16),
    ] as const;
    const typed = typedTime(day, time);
    if ('at' in typed) assert.equal(dateTimeText(typed.at), `${day} ${time}`);
    else odd.push(`${day} ${time} ${typed.repeated ? 'twice' : 'never'}`);
  }
  assert.deepEqual(odd, [
    '2027-03-14 02:00 never',
    '2027-03-14 02:30 never',
    '2027-11-07 01:00 twice',
    '2027-11-07 01:30 twice',
  ]);
});

test('the kept-edits line writes its time in Los Angeles time', (t) => {
  const doc = installFakeDom(t);
  const make = (tag: string, text?: string) => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node as unknown as HTMLElement;
  };
  const bar = restoreBar({ at: at('2026-12-25T05:30:09Z'), changes: 3 }, { restore() {}, discard() {} }, make);
  assert.equal(
    (bar as unknown as { children: { textContent: string }[] }).children[0]!.textContent,
    '这个浏览器里留着 2026-12-24 21:30 没保存的修改（3 处）',
  );
});

test('导出: 开始 / 结束 are Los Angeles days (the calendar’s today too), sent as typed, and the row names no zone', async (t) => {
  const doc = installFakeDom(t);
  const page = doc.createElement('div');
  const parent = doc.createElement('div');
  page.append(parent);
  const sent: Record<string, unknown>[] = [];
  const button = exportButton({
    parent: parent as unknown as HTMLElement,
    api: {
      file: async (input: { filters: Record<string, unknown> }) => {
        sent.push(input.filters);
        return { filename: 'f.csv', mime: 'text/csv', encoding: 'utf8', content: '', rows: 0, part: 1, parts: 1 };
      },
    } as never,
    choices: () => [{ id: 'calls', label: '调用记录', kind: 'calls', range: 'dates' }],
    run: (task) => task(),
    status: () => {},
    save: () => {},
    now: () => at('2026-12-25T05:30:05Z'), // the evening of the 24th in Los Angeles
  }) as unknown as FakeElement;
  parent.append(button);
  button.click();
  const [from, to] = page.querySelectorAll('.admin-date-input') as [FakeElement, FakeElement];
  for (const input of [from, to]) {
    input.click();
    const today = page.querySelector('.is-today')!;
    assert.equal(today.getAttribute('data-day'), '2026-12-24');
    today.click();
  }
  const range = page.querySelector('.ex-range')!;
  assert.doesNotMatch(range.textContent, /UTC|北京/, 'the console header names the zone');
  page.querySelector('.ex-actions .admin-primary')!.click();
  await flush();
  assert.deepEqual(sent, [{ from: '2026-12-24', to: '2026-12-24' }]);
});
