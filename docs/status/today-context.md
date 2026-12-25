# Today's context: birthdays and calendar days

A character did not know it was her own birthday, and teammates could not answer "whose birthday is today". The v8 writer (新, 新+档案, 新+档案+梗, with or without 自然度新版) and its guard now read what is true today by the character's own calendar.

## What is frozen

`todayContext` is a field of the frozen request (`TextGenerationRequest.todayContext`, `packages/contracts/index.ts`), built by `apps/server/generation/today-context.ts` from the character's local date (`characterTimeZone`, the template's `schedule.timeZone`) at the request's `now`. Its parts are all optional, and the field is absent when it would be empty:

- `selfBirthday: { offsetDays }`: her own birthday was yesterday (-1), is today (0) or is tomorrow (1). Feb 29 counts as Feb 28 in a year with no Feb 29.
- `teammateBirthdays: [{ name, offsetDays }]`: the same for every other published character. The birth date comes from the published catalog template (`web_character_versions`, read by `writerTeammates` in `writer-roster.ts` in the same pass as the roster); the name is the roster card's name, so the writer can match it to the teammate list. Only the month and day are compared; no year or age is written into the request (a teammate's roster card is her name, aliases, one-liner, the same month and day as `birthday`, "MM-DD", and her 公开资料: see `writerTeammates`). A missing or impossible birth date is skipped, never an error.
- `calendarEvents: [{ name, tier, offsetDays }]`: the calendar days of today (0) and tomorrow (1). The days are data, `apps/server/generation/calendar-days.json`: per day a name (Chinese, with the region label the owner gave, e.g. 感恩节（美国）), a tier and its date in each of the years 2026-2030, all precomputed. The shipped list is the owner's: 58 days, 32 `major` and 26 `fun`; their other columns (connected characters, why it fits) are not part of the file, because a request has no per-character calendar. A `major` day is reported for today and for tomorrow; a `fun` day only for today. Outside 2026-2030 nothing is reported until the file is extended. Where the dates come from is in the header of `calendar-days.ts`.

It is frozen with the request (`freezeWebV7Request`) for a v8 request only; a v7 request gains no key. A rehearsal (预演) run freezes it once, from the character's calendar at the start of the run (`RehearsalFrozen.todayContext`), and gives it to every 新 column and every turn; a 旧 column gets none.

## What the model reads

- The writer's user JSON carries `todayContext` right after `localWeekday` (a 自然度新版 draft: see the next point).
- The system message ends with `WRITER_TODAY_NOTE` (after `WRITER_BATCH_NOTE` when both apply), only when the request carries `todayContext`. A 自然度新版 draft keeps its system message the same on every day: there the words go in the user JSON as `todayNote`, right after `batchNote`, and `todayContext` comes after `recentAims` and before `characterTimeZone` (`naturalDraftMessages` in `writer-v8.ts`). It says that a fun day is optional colour: mention one only if the conversation naturally fits, never as an opener. Its sha256 is pinned in `tests/web/unit/generation/web-today-context.test.ts`. `prompts/v8/*` is not touched.
- The guard (old and natural) gets `todayContext` in its input JSON because both messages are built from the same context; a correct mention is therefore not an invention. `natural-guard.md`, the guard reasons, the guard tool and `WRITER_NATURAL_GUARD_SHA256` are unchanged.

## What did not move

On a day with nothing to report the request carries no `todayContext`, and the v7 request, its digest, `writerDraftMessages` (every provider), both guard messages and every rehearsal column's request are byte-identical to what main built (golden tests: `web-today-context`, `web-natural-writer.integration`). Every pin, expected-migrations (56 inline + 56 R2, last 131) and the tables are unchanged; there is no migration and no new table.

The shared fixtures' clock (`FREEZE_NOW`, 2027-01-15 in Singapore) is not a calendar day in the list, so their existing goldens are compared unchanged.

## Adding a day

Add an entry to `calendar-days.json` and nothing else (a `fun` day needs only `"tier": "fun"`). `parseCalendarDays` runs when `today-context.ts` loads and refuses a file with a bad name or tier, a date that is not a real date or is in the wrong year, a missing or extra year, or a name listed twice; `web-today-context` runs it on the shipped file and on each kind of mistake.
