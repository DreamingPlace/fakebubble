# 公开资料: what everyone knows about a character

Up to 5 short lines per character, each at most 30 characters: plain facts the character and every teammate may know, such as
养了一只叫拿铁的猫 or 周末爱打羽毛球. Not catchphrases, not ways of speaking, nothing from 知道但不会说出口的事: the writer of the lines is responsible
for that, and nothing is copied into them from any other field.

## Stored

`template.publicFacts` of the character document (`packages/contracts/public-facts.ts`; lengths are counted as `maxlength` counts
them). The key is absent when there are no lines, so such a template serializes and hashes as before; there is no table and no
migration. It is edited in 角色工作台 → 身份与展示, under 设定生日, with the ordinary draft save (the character's edit
permission), and reaches players' chats when the draft is published, as every template change does. It is not in the player
catalog or on a share page.

## What the models read

Only a v8 request with lines, the speaker's or a teammate's, differs from before. Private and group alike.

The speaker's own lines (`writer-v8.ts`):

- the writer's system message carries `WRITER_OWN_FACTS_NOTE` and the lines (`selfPublicFacts`), after 自己的名字 (`ownNames`);
- the guard's input carries `selfPublicFacts` and `GUARD_OWN_FACTS_NOTE` in its system message. A draft that denies one is
  rewritten under `denied_own_words`, with or without a message that says it, in a group too.

A teammate's lines:

- the teammate's roster card carries them as `publicFacts`, after `birthday` (`writer-roster.ts`), and `WRITER_PUBLIC_FACTS_NOTE`
  follows the roster. A 自然度新版 draft (every group draft is one) keeps them for a teammate the cast view holds too, on a card
  of only the name and `publicFacts`;
- the guard's input carries `teammateFacts: [{ name, publicFacts }]` and `GUARD_PUBLIC_FACTS_NOTE` ends its system message. A
  speaker who claims a teammate's fact as their own, or denies one, is rewritten under `fabricated_real_world`.

The v7 writer (旧) reads none of them.

## Who answers in a group

A member's own lines also put that member on topic when a group turn's speakers are drawn ([group chat](group-chat.md)): with
老家在成都, a turn that says 成都 or 老家. The words are those of 2 or more characters the segmenter finds in a line, without fillers
such as 一只 or 喜欢; the neighbouring single characters it cuts an unknown word into, joined again (球/球 → 球球), where a
one-character word such as 叫, 的 or 在 ends the join (叫/拿/铁/的/猫 → 拿铁), and after a leading one-character verb
such as 考 or 学 the rest counts on its own too (考/雅/思 → 考雅思 and 雅思); and the one-character animals 猫, 狗, 兔, 鸟, 鱼 and 龟
wherever they stand in it. They work with or without a published cast file, and whichever writer is on. A short question
right after a turn's replies goes to the member whose lines it touches, unless one of those who replied has such a line too.

## Pins

The four notes are pinned by their sha256 in `tests/web/unit/generation/web-public-facts.test.ts`:

- `WRITER_OWN_FACTS_NOTE`: `1185f04fed894bcadf5811d0105f7f45a76d5c857971dbaf86cfb610dac0be6f`
- `GUARD_OWN_FACTS_NOTE`: `e1877374fbe63d61797b00d4800165d39e559b1018e435cc6e8f8e7ebd4a081b`
- `WRITER_PUBLIC_FACTS_NOTE`: `95f525cad3d56473e183c2099db2f2192977fa98b3629103c8c8d8bdbd75a7f6`
- `GUARD_PUBLIC_FACTS_NOTE`: `939a2a1c87d37c84b3409329efcfe1a061304a0a0ed27cf0748e18a5133b1f00`

No other pin moves: the v8, natural guard, natural layout, group, profile and meme pins and `protocolDigest` are unchanged.
