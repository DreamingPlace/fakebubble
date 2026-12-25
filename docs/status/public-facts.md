# 公开资料: what teammates know about a character

Up to 5 short lines per character, each at most 30 characters: plain facts any teammate may know, such as 养了一只叫拿铁的猫 or
周末爱打羽毛球. Not catchphrases, not ways of speaking, nothing from 知道但不会说出口的事: the writer of the lines is responsible
for that, and nothing is copied into them from any other field.

## Stored

`template.publicFacts` of the character document (`packages/contracts/public-facts.ts`; lengths are counted as `maxlength` counts
them). The key is absent when there are no lines, so such a template serializes and hashes as before; there is no table and no
migration. It is edited in 角色工作台 → 身份与展示, under 设定生日, with the ordinary draft save (the character's edit
permission), and reaches players' chats when the draft is published, as every template change does. It is not in the player
catalog or on a share page.

## What the models read

Only a v8 request whose roster has a teammate with lines differs from before:

- the teammate's roster card carries them as `publicFacts`, after `birthday` (`writer-roster.ts`), and `WRITER_PUBLIC_FACTS_NOTE`
  follows the roster. A 自然度新版 draft (every group draft is one) keeps them for a teammate the cast view holds too, on a card
  of only the name and `publicFacts`;
- the guard's input carries `teammateFacts: [{ name, publicFacts }]` and `GUARD_PUBLIC_FACTS_NOTE` ends its system message. A
  speaker who claims a teammate's fact as her own, or denies one, is rewritten under `fabricated_real_world`.

A character's own lines are never in her own prompts: what she should know about herself belongs in her own settings.

## Pins

The two notes are pinned by their sha256 in `tests/web/unit/generation/web-public-facts.test.ts`:

- `WRITER_PUBLIC_FACTS_NOTE`: `95f525cad3d56473e183c2099db2f2192977fa98b3629103c8c8d8bdbd75a7f6`
- `GUARD_PUBLIC_FACTS_NOTE`: `658f0e97f81c530511ead47f511031803b38140473fa7a66ce386e76bb0e7b5b`

No other pin moves: the v8, natural guard, natural layout, group, profile and meme pins and `protocolDigest` are unchanged.
