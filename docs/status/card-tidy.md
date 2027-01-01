# AI 整理入卡: co-creation notes sorted into one character's profile

One budgeted model call reads one character's profile and the co-creation notes an administrator ticked, and answers with a proposed
change per field and a list of what it left out or shortened, each with a reason. The run itself leaves the draft, the notes' marks and
the players' points untouched: its proposals go on the character's 整理台, where an administrator checks, edits, saves, writes or drops
them. The button is in 共创收件箱 → 投稿 while notes are ticked, the 整理台 is the tab beside it
(`apps/player-web/src/features/admin/cocreation-desk.ts`).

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

## 整理台

One open desk per character (`web-card-desk.ts`). A run stores its proposals there in the transaction that records its bill, so a replay
adds nothing; a second run for the same character adds to the open desk, and a note that is already on it keeps its number.

Every action is a `POST …/admin/cocreation/card/desk/…` and needs what `card/tidy` needs. It names the desk's `id` and the `revision` it
was read at; a desk that changed since is refused (`CARD_DESK_CONFLICT`), a closed one is `NOT_FOUND`. Each is one transaction: all of it
or nothing.

| Action | Body | What it does |
|---|---|---|
| `list` | `{}` | the open desks of the characters this administrator may edit: `id`, `characterId`, `revision`, `openedAt`, `notes` (`n`, `id`, `ordinal`), `changes` (as above, with `id`, `edit`, `checked`, `takenBack`) and `leftOut`. A note is named by its `n` |
| `save` (保存) | `id`, `revision`, `items` | stores the edits and marks; every note a kept proposal uses is 已采用 and paid through the adoption of the inbox. Answers the desk |
| `write` (写进角色草稿) | the same, `expectedRevision`, `acceptSimilar` | saves as above, writes every kept proposal into the draft as one revision, closes the desk. Answers `characterId` and the draft's `revision` |
| `drop` (放弃) | `id`, `revision` | takes the marks back as 取消采用 does and closes the desk |

- `items` are the decisions to store, `{ id, edit, checked, takenBack }`; a proposal that is not sent keeps what is stored. `edit` is `null`
  (the model's text), `{ text }`, `{ player, reply }` for a 说话样本, or `{ item }` for a 近期动态: the whole item as the draft stores it. An
  item the draft could not store (over 50 characters, a date that is none, a lasting line over 300) is refused at once, by
  `save` too, as `CARD_DESK_FIELD_INVALID`.
- While any replacement on the desk is neither `checked` (已核对) nor `takenBack`, `save` and `write` are refused (`CARD_DESK_UNCHECKED`,
  `detail.items` lists their ids), whether or not the request named it. Any proposal can be taken back, an addition too.
- A note is paid once, by the rule of every adoption: not again after a second save, a drop, or on a later desk. A note whose proposals are
  all taken back loses the mark this desk set. A mark that another path set stays.
- `expectedRevision` is the draft's revision on the screen, `null` when the character has no draft. A draft at any other revision is refused
  (`DRAFT_CONFLICT`); unlike a save in 角色工作台 it is never rebased.
- `write` tries the proposals with the checks of a run, on the day it runs; one that waits for another is tried after it. Those that do
  not fit are named with the reason (`CARD_DESK_FIELD_INVALID`, `detail.items`: `id`, `reason`), for instance when two runs replaced the
  same words, or when a 近期动态 has since passed its 8 days or lost the words its lasting line replaces.
- `checkIndependence` compares the new lines with every other character, readable by this administrator or not: nearly the same line is
  refused (`CARD_DESK_TOO_SIMILAR`), a close one needs `acceptSimilar: true` (`CARD_DESK_SIMILAR`). Neither says whose line it is. A
  lasting line of a 近期动态 keeps the rule of the draft save instead ([近期动态](recent-news.md)): only nearly the same line is refused.

### The screen

One row per field, contradictions first: what the draft says now, and beside it the whole field as it would read. Only the proposed words
can be rewritten there; any other change turns 保存 and 写进角色草稿 off until it is put back, because an `edit` holds a proposal's own
words and nothing else. The field's draft and the desk are read when the tab opens; what is typed stays in the browser until 保存. Both
buttons wait for every contradiction to be 已核对 or 撤回, and an edit of the field clears its 已核对. `leftOut` is listed with its reasons
and cannot be put back from here: there is no action for it. A run that ends in `CARD_TIDY_UNKNOWN` has no 重试.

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

`web_card_desks`, `web_card_desk_notes` and `web_card_desk_items`, a second runtime step (`web-card-desk-schema.ts`, STOP
`WEB_CARD_DESK_SCHEMA_MISMATCH`). They hold open desks only: closing one deletes its rows. When a submission is purged, its notes go, and
every proposal and left-out detail made from it (alone or with others) with what was typed there; a deleted character takes its whole desk.
