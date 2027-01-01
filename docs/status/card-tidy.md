# AI 整理入卡: co-creation notes sorted into one character's profile

One budgeted model call reads one character's profile and the co-creation notes an administrator ticked, and answers with a proposed
change per field and a list of what it left out or shortened, each with a reason. It returns a preview only: the draft, the notes'
marks and the players' points are untouched. The server action exists; there is no button, preview panel or save yet.

## The action

`POST …/admin/cocreation/card/tidy` with `{ characterId, notes: [{ id, ordinal }], requestId }` (`web-cocreation-relations.ts`,
`cardTidy`). It needs 共创收件箱 处理 (`cocreation.manage`) and the edit permission of that character, with the admin routes' CSRF and Origin
checks. 1 to 20 notes, each one answer of a submission about that character; a 留言条 and a relation note are refused
(`CARD_TIDY_NOTE_INVALID`).

The answer:

- `revision`: the draft revision it was made for, `null` when the character has no draft and the live profile was read.
- `notes`: the notes in the order they were sent. Elsewhere in the answer a note is its number in this list, from 1.
- `changes`: `{ field, part, notes, kind, replaces, text }`, or `player` and `reply` instead of `text` for `dialogueExamples`, or
  `item` for `recentNews`: the item exactly as the draft stores it, `{ date, text, lasting? }` ([近期动态](recent-news.md)).
  `kind` is `append` (`replaces` is `null`) or `replace`: it contradicts what is there, and `replaces` is the text it takes out.
- `leftOut`: `{ note, detail, reason }`.

## Fields

| `field` | `part` | Limit of the whole field after the change |
|---|---|---|
| `persona` | | 20,000, and 5,000 for one addition |
| `recentNews` (近期动态) | | 8 items of 50 characters; a lasting line keeps the limit of its own field |
| `speechStyle`, `humorStyle`, `neverSay`, `dialogueStyle` | | 300 each |
| `dialogueExamples` | the situation | 6 per situation; the player's line and each of one or two replies 120 |
| `boundaries` | one of the template's 边界 labels, or none when the draft keeps them as one text or list | 2,000 |
| `dailyLife` | `morning` … `lateNight`, `whole` | 300 each, 800 for `whole` |
| `publicFacts` | | 5 lines of 30 |

`web-card-tidy-fields.ts` tries every proposal on a copy of the draft with the writers and the validation a draft save uses. One that
does not fit, or whose `replaces` is not in the field exactly once, is never cut or turned into an addition: it moves to `leftOut`
with the reason. A note the model mentions nowhere is listed there too.

A proposed 近期动态 has a date, its text and the line that stays once it is over, with the field it goes to and the exact words it
replaces, or nothing. The model is told the character's own today and the day each note was written. An item goes to `leftOut` when
its day is more than 8 days past, when the words its lasting line replaces are not in that field exactly once (in `publicFacts`, as a
whole line), when that line would not fit, or when the draft save would refuse it as too close to another character's. So does any
change that takes away the words an item already in the list will replace. An item already there is corrected by its number, as a
`replace`.

The model names the words it contradicts and the server sets `kind` from that. A contradiction the model does not notice arrives as an
`append`: the server cannot tell, so the administrator's reading stays the check. A note that contradicts a fact outside these fields
(birth date, 个人资料, the 经历 cards, 近况 included …) goes to `leftOut`.

## The call

- Prompt: `prompts/v7/tidy-card-task.md`, sha256 `e0043563860ffd3a7e68391a3d90a0589055cc85acf33e374c397de06c4eee07`, pinned in
  `web-card-tidy-prompt.ts` and `tests/web/unit/cocreation/web-card-tidy.test.ts`. The generation Worker runs it only with that hash.
- Draft text model (DeepSeek), at most 50,000 characters in (`CARD_TIDY_TOO_LARGE`, refused before anything is reserved) and 4,000
  tokens out. The message carries no submission id and nothing about who wrote a note.
- Money: the shared paid-call path (`web-paid-call.ts`), as for 整理. Reserved before the call; an UNKNOWN call keeps its hold and is
  never sent again; an unreadable answer is billed and shows nothing. A replay of a `requestId` returns the stored answer.
- 系统状态 lists an UNKNOWN call as AI 整理入卡 · 文字.

## Stored

`web_card_tidy_calls`, a runtime step (`web-card-tidy-schema.ts`, STOP `WEB_CARD_TIDY_SCHEMA_MISMATCH`), no migration. When any note's
submission is purged, `result_json` is set NULL and the money row stays; a note purged while the call runs leaves no result.
