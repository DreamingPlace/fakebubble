# 近期动态: what happened to a character lately

Up to 8 items per character, each a date (YYYY-MM-DD), 1 or 2 sentences of at most 50 characters together, and the **lasting line**
that stays once the item is over (or nothing).

## Stored

`template.recentNews` of the character document (`packages/contracts/recent-news.ts`), a list of `{ date, text, lasting? }` with
`lasting: { field, text, replaces? }`. `field` is one of the four 核心卡 fields or `publicFacts`; `replaces` is the exact old words of
that field. The key is absent when there are no items, so such a template serializes and hashes as before; there is no table and no
migration. It is edited in 角色工作台 → 身份与展示, under [公开资料](public-facts.md), with the ordinary draft save (the character's
edit permission), and reaches players' chats when the draft is published, as every template change does.

A 共创 note of the theme 「他的近况」 is adopted into it by default, as one more item dated the day of adoption and without a lasting
line (`withRecentNews` in `packages/contracts/cocreation-adopt.ts`, see [part-55](part-55.md)). A full list or a note over 50
characters is refused by name; an item that still counts is never dropped to make room.

## When an item is over

An item counts on its day and the 8 days after it, by the character's own calendar (`schedule.timeZone`): dated 28 November, it is
sent up to 6 December and not from the 7th. One dated in the future waits for its day. From day 9 its lasting line stands in its
field: in place of the old words when they are in the field exactly once, otherwise added (a new line of a 核心卡 field, a new entry
of 公开资料). Items end in the order of their dates.

`settledNews` is the one place that does this, and everything that reads a card at a moment goes through it: every request
(`settledAt` and `requestCharacter` in `apps/server/generation/recent-news.ts`, on every writing path), the 公开资料 of a teammate,
the card 共创 writes wordings from, the editor, and the next save of the draft, which stores the result. The published document
itself does not change: a character needs no new publish for an item to end.

## What is refused

Saving simulates every item's end. A line that would take its field over the limit (核心卡 300 characters, 公开资料 5 × 30) is
`RECENT_NEWS_FIELD_FULL`. A 核心卡 line that `checkIndependence` blocks (the same, or almost, as a line of another character) is
`RECENT_NEWS_TOO_CLOSE`; one that is only close is not refused. 公开资料 are no part of that check. The profile import checks the
limits only.

## Publishing

A 预演 proves a publish only while its card is the card as it reads at the publish: once an item ends, a 预演 from before is no proof
and a new one of the same draft is needed. 资料改动 shows each item with what its lasting line will do, so it is approved there.

## What the models read

A request never carries the stored list or a lasting line that is still to come. The items that count go into
`TextGenerationRequest.recentNews` in the editor's order, date and text only. Only the natural path (自然度新版) has the field: a
private reply with the switch on, every group reply, and a 预演 with it on. The draft's system message then ends, after the 核心卡,
with `WRITER_RECENT_NEWS_NOTE` and one line per item (`- 2027-01-15 …`). The second check (guard) gets the same items as
`selfRecentNews` and `GUARD_RECENT_NEWS_NOTE`, so a true mention is not taken for an invention. With no item that counts and none
that is over with a lasting line, or with none at all, the request and its prompts are what they were without the field.

The items are the character's own only: a teammate's roster card has no such key.

## Pins

Each text is pinned by its sha256 in `tests/web/unit/generation/web-recent-news.test.ts`. No other pin moves.

- `WRITER_RECENT_NEWS_NOTE`: `68a897dc3f83be2c81ac7cd1bb210628a4379055fc77d30f73f5ef7bbd706bff`
- `GUARD_RECENT_NEWS_NOTE`: `3939f8f39106ccca01ffcceeb7abe89d510a568d298c14f84c1c8818eee73ae3`
