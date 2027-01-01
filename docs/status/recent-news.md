# 近期动态: what happened to a character lately

Up to 8 items per character, each a date (YYYY-MM-DD) and 1 or 2 sentences of at most 60 characters together.

## Stored

`template.recentNews` of the character document (`packages/contracts/recent-news.ts`; lengths are counted as `maxlength` counts
them), a list of `{ date, text }`. The key is absent when there are no items, so such a template serializes and hashes as before;
there is no table and no migration. It is edited in 角色工作台 → 身份与展示, under [公开资料](public-facts.md), with the ordinary
draft save (the character's edit permission), and reaches players' chats when the draft is published, as every template change does.

A 共创 note of the theme 「他的近况」 is adopted into it by default, as one more item dated the day of adoption (`withRecentNews` in
`packages/contracts/cocreation-adopt.ts`, see [part-55](part-55.md)). A full list or a note over 60 characters is refused by name;
nothing stored is dropped to make room.

## What the models read

A request never carries the stored list. When it is built (`recentNewsAt` in `today-context.ts`), the items dated today or one of
the 6 days before, by the character's own calendar (`schedule.timeZone`), go into `TextGenerationRequest.recentNews` in the
editor's order. An item 7 days old is no longer sent but stays stored; one dated in the future waits for its day.

Only the natural path (自然度新版) has the field: a private reply with the switch on, every group reply, and a 预演 with it on. The
draft's system message then ends, after the 核心卡, with `WRITER_RECENT_NEWS_NOTE` and one line per item (`- 2027-01-15 …`). With
no recent item, or on another path, the request and its prompts are what they were without the field.

They are the character's own only: a teammate's roster card has no such key. The second check (guard) does not read them.

## Pins

`WRITER_RECENT_NEWS_NOTE` is pinned by its sha256 in `tests/web/unit/generation/web-recent-news.test.ts`:
`68a897dc3f83be2c81ac7cd1bb210628a4379055fc77d30f73f5ef7bbd706bff`. No other pin moves.
