/**
 * The festivals whose date moves from year to year, 2026-2030, as local calendar dates in China (the character's own date is looked
 * up here; see today-context.ts). Generated once offline and checked in as data, so there is no runtime dependency:
 * - the lunar festivals (腊八, 除夕, 春节, 元宵, 端午, 七夕, 中秋, 重阳) come from the Python packages `lunardate` 0.3.1 and
 *   `zhdate`, which agree on every date checked; Node's built-in ICU Chinese calendar disagrees on 春节 of 2027 and 2030, so it
 *   was not used;
 * - 清明 and 冬至 come from the sun's apparent longitude (15 and 270 degrees) in Beijing time, and agree with the common
 *   solar-term formula for these years.
 * The fixed-date festivals (元旦, 情人节, 圣诞, 跨年) are not here: they need no table. Outside 2026-2030 a moving festival is
 * simply not reported until this table is extended.
 */
export const MOVING_FESTIVALS: readonly (readonly [date: string, name: string])[] = [
  ['2026-01-26', '腊八'],
  ['2026-02-16', '除夕'],
  ['2026-02-17', '春节'],
  ['2026-03-03', '元宵'],
  ['2026-04-05', '清明'],
  ['2026-06-19', '端午'],
  ['2026-08-19', '七夕'],
  ['2026-09-25', '中秋'],
  ['2026-10-18', '重阳'],
  ['2026-12-22', '冬至'],
  ['2027-01-15', '腊八'],
  ['2027-02-05', '除夕'],
  ['2027-02-06', '春节'],
  ['2027-02-20', '元宵'],
  ['2027-04-05', '清明'],
  ['2027-06-09', '端午'],
  ['2027-08-08', '七夕'],
  ['2027-09-15', '中秋'],
  ['2027-10-08', '重阳'],
  ['2027-12-22', '冬至'],
  ['2028-01-04', '腊八'],
  ['2028-01-25', '除夕'],
  ['2028-01-26', '春节'],
  ['2028-02-09', '元宵'],
  ['2028-04-04', '清明'],
  ['2028-05-28', '端午'],
  ['2028-08-26', '七夕'],
  ['2028-10-03', '中秋'],
  ['2028-10-26', '重阳'],
  ['2028-12-21', '冬至'],
  ['2029-01-22', '腊八'],
  ['2029-02-12', '除夕'],
  ['2029-02-13', '春节'],
  ['2029-02-27', '元宵'],
  ['2029-04-04', '清明'],
  ['2029-06-16', '端午'],
  ['2029-08-16', '七夕'],
  ['2029-09-22', '中秋'],
  ['2029-10-16', '重阳'],
  ['2029-12-21', '冬至'],
  ['2030-01-11', '腊八'],
  ['2030-02-02', '除夕'],
  ['2030-02-03', '春节'],
  ['2030-02-17', '元宵'],
  ['2030-04-05', '清明'],
  ['2030-06-05', '端午'],
  ['2030-08-05', '七夕'],
  ['2030-09-12', '中秋'],
  ['2030-10-05', '重阳'],
  ['2030-12-22', '冬至'],
];
