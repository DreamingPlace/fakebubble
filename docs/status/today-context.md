# Today's context: birthdays and festivals

A character did not know it was her own birthday, and teammates could not answer "whose birthday is today". The v8 writer (新, 新+档案, 新+档案+梗, with or without 自然度新版) and its guard now read what is true today by the character's own calendar.

## What is frozen

`todayContext` is a field of the frozen request (`TextGenerationRequest.todayContext`, `packages/contracts/index.ts`), built by `apps/server/generation/today-context.ts` from the character's local date (`characterTimeZone`, the template's `schedule.timeZone`) at the request's `now`. Its parts are all optional, and the field is absent when it would be empty:

- `selfBirthday: { offsetDays }`: her own birthday was yesterday (-1), is today (0) or is tomorrow (1). Feb 29 counts as Feb 28 in a year with no Feb 29.
- `teammateBirthdays: [{ name, offsetDays }]`: the same for every other published character. The birth date comes from the published catalog template (`web_character_versions`, read by `writerTeammates` in `writer-roster.ts` in the same pass as the roster); the name is the roster card's name, so the writer can match it to the teammate list. Only the month and day are compared; no year, age or birth date is written into the request. A missing or impossible birth date is skipped, never an error.
- `calendarEvents: [{ name, offsetDays }]`: festivals today (0) or tomorrow (1). The four fixed-date ones (元旦 01-01, 情人节 02-14, 圣诞 12-25, 跨年 12-31) are a rule; the moving ones (腊八, 除夕, 春节, 元宵, 清明, 端午, 七夕, 中秋, 重阳, 冬至) are the checked-in table `festival-dates.ts` for 2026-2030, generated once offline (its header says how). Outside those years a moving festival is not reported until the table is extended.

It is frozen with the request (`freezeWebV7Request`) for a v8 request only; a v7 request gains no key. A rehearsal (预演) run freezes it once, from the character's calendar at the start of the run (`RehearsalFrozen.todayContext`), and gives it to every 新 column and every turn; a 旧 column gets none.

## What the model reads

- The writer's user JSON carries `todayContext` right after `localWeekday`.
- The system message ends with `WRITER_TODAY_NOTE` (after `WRITER_BATCH_NOTE` when both apply), only when the request carries `todayContext`. Its sha256 is pinned in `tests/web/unit/generation/web-today-context.test.ts`. `prompts/v8/*` is not touched.
- The guard (old and natural) gets `todayContext` in its input JSON because both messages are built from the same context; a correct mention is therefore not an invention. `natural-guard.md`, the guard reasons, the guard tool and `WRITER_NATURAL_GUARD_SHA256` are unchanged.

## What did not move

On a day with nothing to report the request carries no `todayContext`, and the v7 request, its digest, `writerDraftMessages` (every provider), both guard messages and every rehearsal column's request are byte-identical to what main built (golden tests: `web-today-context`, `web-natural-writer.integration`). Every pin, expected-migrations (56 inline + 56 R2, last 131) and the tables are unchanged; there is no migration and no new table.

The fixtures' clock (`FREEZE_NOW`, 2027-01-15 in Singapore) is the day of 腊八, so v8 requests frozen there carry `{"calendarEvents":[{"name":"腊八","offsetDays":0}]}`; the pre-existing goldens of those requests are compared without that key (`withoutFreezeDay`).
