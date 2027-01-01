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
- `changes`: `{ field, part, notes, kind, replaces, text }`, or `player` and `reply` instead of `text` for `dialogueExamples`.
  `kind` is `append` (`replaces` is `null`) or `replace`: it contradicts what is there, and `replaces` is the text it takes out.
- `leftOut`: `{ note, detail, reason }`.

## Fields

| `field` | `part` | Limit of the whole field after the change |
|---|---|---|
| `persona` | | 20,000, and 5,000 for one addition |
| `background` (近期动态: the 经历 card 近况) | `近况` | 2,000 |
| `speechStyle`, `humorStyle`, `neverSay`, `dialogueStyle` | | 300 each |
| `dialogueExamples` | the situation | 6 per situation; the player's line and each of one or two replies 120 |
| `boundaries` | one of the template's 边界 labels, or none when the draft keeps them as one text or list | 2,000 |
| `dailyLife` | `morning` … `lateNight`, `whole` | 300 each, 800 for `whole` |
| `publicFacts` | | 5 lines of 30 |

`web-card-tidy-fields.ts` tries every proposal on a copy of the draft with the writers and the validation a draft save uses. One that
does not fit, or whose `replaces` is not in the field exactly once, is never cut or turned into an addition: it moves to `leftOut`
with the reason. A note the model mentions nowhere is listed there too.

The model names the words it contradicts and the server sets `kind` from that. A contradiction the model does not notice arrives as an
`append`: the server cannot tell, so the administrator's reading stays the check. A note that contradicts a fact outside these fields
(birth date, 个人资料, 成长背景 …) goes to `leftOut`.

## The call

- Prompt: `prompts/v7/tidy-card-task.md`, sha256 `6100714dd15a7cf42a90d13c045598487858342d4b6a1cd8b428538ce78d8c3c`, pinned in
  `web-card-tidy-prompt.ts` and `tests/web/unit/cocreation/web-card-tidy.test.ts`. The generation Worker runs it only with that hash.
- Draft text model (DeepSeek), at most 50,000 characters in (`CARD_TIDY_TOO_LARGE`, refused before anything is reserved) and 4,000
  tokens out. The message carries no submission id and nothing about who wrote a note.
- Money: the shared paid-call path (`web-paid-call.ts`), as for 整理. Reserved before the call; an UNKNOWN call keeps its hold and is
  never sent again; an unreadable answer is billed and shows nothing. A replay of a `requestId` returns the stored answer.
- 系统状态 lists an UNKNOWN call as AI 整理入卡 · 文字.

## Stored

`web_card_tidy_calls`, a runtime step (`web-card-tidy-schema.ts`, STOP `WEB_CARD_TIDY_SCHEMA_MISMATCH`), no migration. When any note's
submission is purged, `result_json` is set NULL and the money row stays; a note purged while the call runs leaves no result.
