import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bucketAt,
  dateText,
  dateTimeSecondsText,
  dateTimeText,
  timeText,
  zoneText,
} from '../../../src/features/admin/system-format.ts';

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
