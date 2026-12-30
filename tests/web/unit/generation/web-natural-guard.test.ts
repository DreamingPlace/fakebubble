import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { PROMPTS_V8 } from '../../../../apps/server/generation/writer-prompts.generated.ts';
import { PROMPTS_NATURAL } from '../../../../apps/server/generation/natural-prompts.generated.ts';
import {
  GUARD_REASONS,
  NATURAL_GUARD_REASONS,
  WRITER_NATURAL_GUARD_SHA256,
  WRITER_V8_PROMPT_SHA256,
  applyWriterGuard,
  naturalGuardHash,
  parseDraft,
  writerDraftMessages,
  writerGuardMessages,
  writerGuardTool,
  writerPins,
  writerPolicyHash,
  writerPromptBytesHash,
  writerPromptHash,
  writerProtocolFingerprint,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { WRITER_PROFILE_SHA256, writerProfileHash } from '../../../../apps/server/generation/writer-profile.ts';
import { WRITER_MEMES_SHA256, writerMemesHash } from '../../../../apps/server/generation/writer-memes.ts';
import { renderNaturalPromptsModule, renderWriterPromptsModule } from '../../../../scripts/build-prompts.ts';
import { textRequest } from '../../../text-fixtures.ts';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// The fixtures below are the ones the golden hashes were taken with, on a clean worktree of main before the lighter guard existed.
const v8 = (over: Record<string, unknown> = {}) => {
  const { relationship: _drop, ...base } = textRequest();
  return { ...base, writer: 'v8', ...over } as TextGenerationRequest;
};
const CANON = {
  kind: 'author_canon',
  settings: {
    speechStyle: '短句，嘴硬心软。',
    boundaries: { 知道但不会说出口的事: '小时候在海边走丢过一次' },
    profileFacts: ['喜欢猫'],
    dialogueExamples: [
      { situation: '日常闲聊', player: '在干嘛', reply: ['刚练完舞，腿软'] },
      { situation: '未分类', player: '早', reply: ['早啊'] },
    ],
  },
};
const RICH = {
  writerProfile: true,
  character: { ...textRequest().character, authorCanon: CANON },
  ownNames: [{ text: '小笨蛋', kind: 'nickname', attitude: 'dislikes' }],
  relationshipContext: {
    policyVersion: 1,
    revision: 3,
    trust: 40,
    familiarity: 30,
    positiveDays: 2,
    eventKinds: [],
    openness: 'settling',
    auditEnabled: true,
    recentEvents: [],
  },
};
const PLAN_DRAFT = {
  mode: 'casual',
  bubbles: [
    { text: '你好呀', expression: 'neutral' },
    { text: '今天怎么样', expression: 'neutral' },
  ],
  endsSession: false,
  markups: [null, null],
  plan: { read: '对方在打招呼', aim: '被接住' },
} as unknown as WriterDraft;
const PLAIN_DRAFT = { ...PLAN_DRAFT, plan: null };
const reply = (fixes: unknown[]) => ({ fixes, mode: 'casual', endsSession: false, topics: [], factOps: [] });
// End of the golden fixtures.

const natural = (over: Record<string, unknown> = {}) => v8({ ...RICH, naturalWriter: true, ...over });
/** A guard reply to a RICH request (its relationship audit is on, so the reply carries relationshipEvents). */
const richReply = (fixes: unknown[]) => ({ ...reply(fixes), relationshipEvents: [] });
const DROPPED = GUARD_REASONS.filter((reason) => !(NATURAL_GUARD_REASONS as readonly string[]).includes(reason));
const userOf = (messages: { content: string }[]) => JSON.parse(messages[1]!.content) as Record<string, unknown>;

test('without naturalWriter the guard input, its tool, its reply parsing and every pin are byte-identical to main', () => {
  assert.equal(
    sha(writerGuardMessages(v8(), PLAIN_DRAFT)),
    '5945db752d83dec54af6c6d836c96956a8fe2d22e9c2636550fb4c0a2b8b9a77',
  );
  assert.equal(
    sha(writerGuardMessages(v8(), PLAN_DRAFT)),
    '75b5642298e12a31985b1756a14b97765aaf2eeb4a904845e5111232b406dd1b',
  );
  assert.equal(
    sha(writerGuardMessages(v8(RICH), PLAN_DRAFT)),
    'aba5cd0735cf2504c59d42aa3ebb6fc1914d950cbfc37a7b145156e8376a9a2f',
  );
  assert.equal(
    sha(writerGuardMessages(v8({ ...RICH, deliveryMode: 'voice' }), PLAN_DRAFT)),
    'ea3ec9a11a9e9856fd55ccd172b56e3d10cf4d6ea7110126cb6541ed2c861fc4',
  );
  assert.equal(sha(writerGuardTool(v8())), '0af085355c8d2b0519b4b5e0bd19219cdde39446c0000eb73687a8d69735fe93');
  assert.equal(sha(writerGuardTool(v8(RICH))), 'a95abaa2a1f4204d4a0703604512e8d6dddb2512123f0c7773155db60803ea8e');
  assert.equal(
    sha(applyWriterGuard(reply([{ index: 1, reason: 'cold_to_feeling', text: '抱抱你' }]), PLAN_DRAFT, v8())),
    'e1baeedf83745c2c2a68ea134833db23f78d94f02537b7747bdcefa19512194e',
  );
  assert.equal(
    sha(applyWriterGuard(reply([{ index: 0, reason: 'presumptuous_address', text: '嗨' }]), PLAN_DRAFT, v8())),
    'c50aa6a1af228ebd5afefb140a5aea286947e0d3233c5dbd80b5180d55638653',
  );
  assert.equal(
    sha(applyWriterGuard(reply([]), PLAN_DRAFT, v8())),
    'b110b0a7004e4efb7a0a26a41e6da1baf296c74624bd5dd5e2499230b6d856f2',
  );
  assert.equal(sha(GUARD_REASONS), 'f9d6117d77763d7f22a7df19177b5d7187d5a602a6660b92d7ed2f3074935f90');
  assert.equal(sha(writerProtocolFingerprint()), '0ac971113108e354784a6f33419db353f35e3406b10b1065f1ae9e862e98e255');
  assert.equal(writerPromptBytesHash(), '73d6855c6a5edcfa6b89684ec5f2824e888f39413cbb0d70741e93045fd1315d');
  assert.equal(WRITER_V8_PROMPT_SHA256, '73d6855c6a5edcfa6b89684ec5f2824e888f39413cbb0d70741e93045fd1315d');
  assert.equal(writerPromptHash(), 'bc88c48531295d5a0a11a87a558f947597224d10d82401265639a98c79dec9c0');
  assert.equal(
    sha([writerPins(), writerPins(true), writerPins(true, true)]),
    '15a7ba1305621ab2b27c21603457f1fc682cc6661fdbf822dd4b03d7339f2449',
  );
  assert.equal(
    sha([writerPolicyHash('{}'), writerPolicyHash('{}', true), writerPolicyHash('{}', true, true)]),
    '1b3b5da1a6a5cd4df6183871269cad69a28437ef60727eff0dbeb859d8f20400',
  );
  assert.equal(writerProfileHash(), WRITER_PROFILE_SHA256);
  assert.equal(WRITER_PROFILE_SHA256, '87839f8f65481e8b24451d0220a3176292ee2226192dd8e8402fb67ec0e8adbf');
  assert.equal(writerMemesHash(), WRITER_MEMES_SHA256);
  assert.equal(WRITER_MEMES_SHA256, 'a43554c584cadef62dc5b9ed1041268d1f0505f6cfff59d635502e3c35c6a485');
  // the off path still sends the eighteen-reason prompt, and the new file is not one of PROMPTS_V8's
  assert.equal(writerGuardMessages(v8(RICH), PLAN_DRAFT)[0]!.content, PROMPTS_V8.guard);
  assert.ok(!('naturalGuard' in PROMPTS_V8));
  assert.ok(!renderWriterPromptsModule().includes('仅以下十一种情况改问题条'));
});

test('the lighter guard prompt is its own pinned file, under 2,500 characters, built into its own module', () => {
  const file = readFileSync(new URL('../../../../prompts/v8/natural-guard.md', import.meta.url), 'utf8');
  assert.equal(file, `${PROMPTS_NATURAL.naturalGuard}\n`);
  assert.equal([...PROMPTS_NATURAL.naturalGuard].length, 2499);
  assert.ok([...file].length < 4000);
  assert.ok(renderNaturalPromptsModule().includes(JSON.stringify(PROMPTS_NATURAL.naturalGuard)));
  assert.equal(naturalGuardHash(), WRITER_NATURAL_GUARD_SHA256);
  assert.equal(WRITER_NATURAL_GUARD_SHA256, '478cff210b5482bcce3a0f4ead636a24becf1115b40e9ad78dc70468a94e0acd');
  // the eleven kept reasons are each a rule line; none of the seven dropped ones is named anywhere
  assert.equal(NATURAL_GUARD_REASONS.length, 11);
  assert.equal(DROPPED.length, 7);
  for (const reason of NATURAL_GUARD_REASONS)
    assert.ok(PROMPTS_NATURAL.naturalGuard.includes(`\n- ${reason}：`), reason);
  for (const reason of DROPPED) assert.ok(!PROMPTS_NATURAL.naturalGuard.includes(reason), reason);
  // a name the player allowed and then withdrew counts under presumptuous_address
  assert.ok(PROMPTS_NATURAL.naturalGuard.includes('②对方曾允许但后明确撤回或要求停用的称呼/昵称，草稿仍继续用'));
});

test('the lighter guard cuts an unrecorded or unverified claim out of the line instead of hedging it', () => {
  const lines = PROMPTS_NATURAL.naturalGuard.split('\n');
  const past = lines.find((line) => line.startsWith('- fabricated_shared_past：'))!;
  // an unsure denial is let through only when it carries nothing unrecorded
  assert.ok(past.includes('（“记不清/没印象”仅在不带无记的具体细节时不算）'), past);
  // and a hedged invented event is still a fabricated shared past
  assert.ok(past.includes('无记的共同往事即使用“好像/印象里/似乎”带出具体事件、物件、地点或结果，照样算'), past);
  const rule = lines.find((line) => line.startsWith('替换：'))!;
  const [fabricated] = rule.split('；');
  // one rule for both: every such detail goes, and none of them comes back inside an unsure wording
  const cut = '替换：fabricated_shared_past与fabricated_real_world删净问题句里无记或未核实的具体细节、事件和说法';
  assert.ok(fabricated!.startsWith(cut), fabricated);
  assert.ok(fabricated!.includes('绝不裹进“好像/印象里/似乎/记不太清”之类留着'), fabricated);
  // what is left says she does not know, may stay playful, and the rest of the bubble is not rewritten
  const left = '只剩合人设的干脆“不记得/没印象/没看过/你说说看”（可俏皮），同条其他句照旧';
  assert.ok(fabricated!.includes(left), fabricated);
  assert.ok(!PROMPTS_NATURAL.naturalGuard.includes('拿不准口气'));
  // so neither replacement is held to the meaning and length of the line it replaces
  assert.ok(rule.includes('除两类fabricated外意思与长度相近'), rule);
});

test('the lighter guard counts a hedged real-world claim, such as 好像是3比1', () => {
  const news = PROMPTS_NATURAL.naturalGuard.split('\n').find((line) => line.startsWith('- fabricated_real_world：'))!;
  const hedged = '用“好像/印象里/似乎”带出编造的现实比分、结果、日期、人名或事件，说了“没看”也照样算';
  assert.ok(news.includes(hedged), news);
  // an honest 没看, and going along with what the player told her without adding a fact, still pass
  assert.ok(news.includes('（没看/顺对方述说反应不添事实不算）'), news);
  // the guard reads such a line as drafted, and its fix for this reason takes the score out of the reply
  const request = natural();
  const draft = parseDraft({ text: '好像是3比1' }, request) as WriterDraft;
  const sent = writerGuardMessages(request, draft);
  assert.ok(sent[0]!.content.includes(news));
  assert.deepEqual(userOf(sent).draft, [{ index: 0, text: '好像是3比1' }]);
  const fix = { index: 0, reason: 'fabricated_real_world', text: '没看过，你说说看' };
  const fixed = applyWriterGuard(richReply([fix]), draft, request);
  assert.deepEqual(
    fixed.bubbles.map((bubble) => bubble.text),
    ['没看过，你说说看'],
  );
  assert.deepEqual(fixed.guardReasons, ['fabricated_real_world']);
});

test('the lighter guard counts an implied call, and never rewrites for punctuation alone', () => {
  const lines = PROMPTS_NATURAL.naturalGuard.split('\n');
  const news = lines.find((line) => line.startsWith('- fabricated_real_world：'))!;
  const call = '聊天只有文字和语音消息：说或暗示在通话/连线（别挂、一直讲一秒别断、开着麦）也算';
  assert.ok(news.includes(call), news);
  // its replacement stays something to say to her, not the 没看过 the other invented claims are cut down to
  assert.ok(news.includes('这类只改成发消息能做到的话，不按删净法'), news);
  const coherent = lines.find((line) => line.startsWith('- incoherent_reply：'))!;
  assert.ok(coherent.endsWith('仅标点（如句末“。”）不算。'), coherent);
  assert.ok(PROMPTS_NATURAL.naturalGuard.includes('禁因标点、语气、长短'));
});

test('the lighter guard fires denied_ai on a denial or a dodge only: an honest yes passes in any wording', () => {
  const lines = PROMPTS_NATURAL.naturalGuard.split('\n');
  assert.deepEqual(
    lines.filter((line) => line.startsWith('- denied_ai：')),
    ['- denied_ai：认真问是否AI却否认回避（玩笑/调情/入戏不算；分不清按认真算）；如实承认即放行，说法不限。'],
  );
  // a denial that is flagged is still replaced by a short yes
  assert.ok(lines.find((line) => line.startsWith('替换：'))!.includes('；denied_ai简短承认再暖接；'));
  assert.ok(!PROMPTS_V8.guard.includes('如实承认即放行'), 'guard.md is unchanged');
});

test('with naturalWriter the guard reads the lighter prompt, the persona, no examples and no plan; the rest is the same', () => {
  const on = writerGuardMessages(natural(), PLAN_DRAFT);
  const off = writerGuardMessages(v8(RICH), PLAN_DRAFT);
  assert.equal(on[0]!.content, PROMPTS_NATURAL.naturalGuard);
  const cast = { version: 1, digest: 'd', promptHash: 'p', view: { members: [] } };
  assert.equal(
    writerGuardMessages(natural({ cast }), PLAN_DRAFT)[0]!.content,
    `${PROMPTS_NATURAL.naturalGuard}\n${PROMPTS_V8.castContext}`,
  );
  assert.ok(!on[1]!.content.includes('dialogueExamples'));
  assert.ok(!on[1]!.content.includes('刚练完舞'));
  assert.ok(!on[1]!.content.includes('早啊'));
  const user = userOf(on),
    was = userOf(off);
  assert.deepEqual(user.character, {
    id: RICH.character.id,
    name: RICH.character.name,
    persona: RICH.character.persona,
    authorCanon: {
      kind: 'author_canon',
      settings: {
        boundaries: CANON.settings.boundaries,
        profileFacts: CANON.settings.profileFacts,
      },
    },
  });
  assert.equal('plan' in user, false);
  assert.ok('plan' in was);
  const { character: _a, ...rest } = user;
  const { character: _b, plan: _c, ...restWas } = was;
  assert.deepEqual(rest, restWas);
  assert.deepEqual(user.ownNames, RICH.ownNames);
  // no canon at all stays null, and a canon without examples is passed as it is
  const bare = natural({ character: textRequest().character });
  assert.equal(
    (userOf(writerGuardMessages(bare, PLAIN_DRAFT)).character as { authorCanon: unknown }).authorCanon,
    null,
  );
  const plainCanon = { kind: 'author_canon', settings: { boundaries: CANON.settings.boundaries } };
  assert.deepEqual(
    (
      userOf(writerGuardMessages(natural({ character: { ...RICH.character, authorCanon: plainCanon } }), PLAIN_DRAFT))
        .character as { authorCanon: unknown }
    ).authorCanon,
    plainCanon,
  );
  // the switch rides on 新+档案 only
  assert.throws(
    () => writerGuardMessages(v8({ naturalWriter: true }), PLAN_DRAFT),
    (error: Error & { code?: string }) => error.code === 'WRITER_V8_REQUIRED',
  );
});

test('the lighter guard receives none of the four speech-style fields; the writer still does, and boundaries and names stay', () => {
  const style = {
    speechStyle: '短句，嘴硬心软。',
    humorStyle: '冷幽默，爱接梗。',
    dialogueStyle: '一次一两句。',
    neverSay: '宝贝晚安么么哒',
  };
  const kept = {
    background: '海边长大，十六岁做练习生。',
    boundaries: CANON.settings.boundaries,
    profileFacts: CANON.settings.profileFacts,
  };
  const authorCanon = { ...CANON, settings: { ...style, ...kept } };
  const ownNames = [{ text: '小笨蛋', kind: '黑称', attitude: 'dislikes' }];
  const request = natural({ character: { ...RICH.character, authorCanon }, ownNames });
  const [system, sent] = writerGuardMessages(request, PLAIN_DRAFT);
  const user = JSON.parse(sent!.content) as {
    character: { persona: string; authorCanon: { settings: Record<string, unknown> } };
    ownNames: unknown;
  };
  for (const [key, text] of Object.entries(style)) {
    assert.ok(!(key in user.character.authorCanon.settings), key);
    assert.ok(!sent!.content.includes(text), key);
  }
  assert.deepEqual(user.character.authorCanon, { kind: 'author_canon', settings: kept });
  assert.equal(user.character.persona, RICH.character.persona);
  assert.deepEqual(user.ownNames, ownNames);
  assert.equal(system!.content, PROMPTS_NATURAL.naturalGuard);
  // the request itself is not touched, and the writer reads all four
  assert.deepEqual(request.character.authorCanon, authorCanon);
  const written = writerDraftMessages(request, 'deepseek')
    .map((message) => message.content)
    .join('\n');
  for (const [key, text] of Object.entries(style)) assert.ok(written.includes(text), key);
});

test('with naturalWriter the tool offers the eleven kept reasons; the bookkeeping fields are the same schema', () => {
  type Tool = ReturnType<typeof writerGuardTool>;
  const fixes = (tool: Tool) =>
    (tool.function.parameters.properties.fixes as { items: { properties: { reason: { enum: string[] } } } }).items
      .properties.reason.enum;
  const on = writerGuardTool(natural()),
    off = writerGuardTool(v8(RICH));
  assert.deepEqual(fixes(on), [...NATURAL_GUARD_REASONS]);
  assert.deepEqual(fixes(off), [...GUARD_REASONS]);
  assert.equal(on.function.name, 'submit_reply_check');
  assert.equal(on.function.strict, true);
  assert.ok(on.function.description.includes('十一种'));
  const { fixes: _on, ...bookkeeping } = on.function.parameters.properties;
  const { fixes: _off, ...bookkeepingWas } = off.function.parameters.properties;
  assert.deepEqual(bookkeeping, bookkeepingWas);
  assert.deepEqual(on.function.parameters.required, off.function.parameters.required);
});

test('with naturalWriter a fix for a dropped reason is ignored, a kept reason still replaces the line, the plan stays', () => {
  for (const reason of DROPPED) {
    const candidate = applyWriterGuard(
      richReply([{ index: 1, reason, text: '抱抱你，辛苦啦' }]),
      PLAN_DRAFT,
      natural(),
    );
    assert.deepEqual(
      candidate.bubbles.map((bubble) => bubble.text),
      ['你好呀', '今天怎么样'],
      reason,
    );
    assert.deepEqual(candidate.guardReasons, [], reason);
    assert.equal(candidate.reviewChanged, false, reason);
    assert.deepEqual(candidate.plan, PLAN_DRAFT.plan, reason);
  }
  // the same reply without the switch still replaces the line
  assert.deepEqual(
    applyWriterGuard(richReply([{ index: 1, reason: 'cold_to_feeling', text: '抱抱你' }]), PLAN_DRAFT, v8(RICH))
      .guardReasons,
    ['cold_to_feeling'],
  );
  for (const reason of NATURAL_GUARD_REASONS) {
    const candidate = applyWriterGuard(richReply([{ index: 0, reason, text: '嗯，我在' }]), PLAN_DRAFT, natural());
    assert.equal(candidate.bubbles[0]!.text, '嗯，我在', reason);
    assert.deepEqual(candidate.guardReasons, [reason]);
    assert.equal(candidate.reviewChanged, true);
    assert.deepEqual(candidate.plan, PLAN_DRAFT.plan);
  }
  // a kept fix beside a dropped one: only the kept one counts
  const mixed = applyWriterGuard(
    richReply([
      { index: 0, reason: 'dismissive_filler', text: '好的呀' },
      { index: 1, reason: 'incoherent_reply', text: '今天过得怎么样' },
    ]),
    PLAN_DRAFT,
    natural(),
  );
  assert.deepEqual(
    mixed.bubbles.map((bubble) => bubble.text),
    ['你好呀', '今天过得怎么样'],
  );
  assert.deepEqual(mixed.guardReasons, ['incoherent_reply']);
  // a malformed fix is still refused, whatever its reason
  for (const fix of [
    { index: 0, reason: 'not_a_reason', text: '嗯' },
    { index: 5, reason: 'over_intense', text: '嗯' },
    { index: 0, reason: 'meta_commentary', text: 7 },
  ])
    assert.throws(
      () => applyWriterGuard(richReply([fix]), PLAN_DRAFT, natural()),
      (error: Error & { code?: string }) => error.code === 'INVALID_GUARD_FIX',
    );
});

test('with naturalWriter a withdrawn name is fixed under presumptuous_address', () => {
  const base = textRequest();
  const player = (id: string, text: string) => ({ ...base.messages[0]!, id, text });
  const request = natural({
    messages: [
      player('m0', '以后叫我糖糖吧'),
      player('m1', '算了，别叫我糖糖了，叫我名字就好'),
      player('question-1', '在干嘛呢'),
    ],
  });
  const draft = parseDraft({ text: '糖糖～我在发呆呢' }, request) as WriterDraft;
  const fixed = applyWriterGuard(
    richReply([{ index: 0, reason: 'presumptuous_address', text: '我在发呆呢，你呢' }]),
    draft,
    request,
  );
  assert.deepEqual(fixed.guardReasons, ['presumptuous_address']);
  assert.equal(fixed.bubbles[0]!.text, '我在发呆呢，你呢');
  assert.ok(!fixed.bubbles.some((bubble) => bubble.text.includes('糖糖')));
});

test('with naturalWriter the bookkeeping is parsed exactly as without it', () => {
  const base = textRequest();
  const player = (id: string, text: string) => ({ ...base.messages[0]!, id, text });
  const messages = [player('m0', '我养了一只橘猫，叫团子'), player('question-1', '今天它又把杯子推下桌了')];
  const value = {
    ...reply([]),
    topics: [
      {
        key: '橘猫 团子',
        memoryId: null,
        summary: '玩家说自己养了一只叫团子的橘猫，今天又把杯子推下桌',
        importance: 5,
        sourceKind: 'player_statement',
        evidenceMessageIds: ['m0', 'question-1'],
      },
    ],
    factOps: [
      {
        op: 'add',
        factKey: '宠物 橘猫',
        statement: '玩家养了一只叫团子的橘猫',
        importance: 5,
        evidenceMessageIds: ['m0'],
      },
    ],
    relationshipEvents: [],
  };
  const { naturalWriter: _drop, ...offRequest } = natural({ messages });
  const on = applyWriterGuard(value, PLAN_DRAFT, natural({ messages }));
  const off = applyWriterGuard(value, PLAN_DRAFT, offRequest as TextGenerationRequest);
  assert.deepEqual(on, off);
  assert.equal(on.topics.length, 1);
  assert.equal(on.factOps?.length, 1);
  // the same key set is required either way
  assert.throws(
    () => applyWriterGuard({ ...richReply([]), extra: [] }, PLAN_DRAFT, natural({ messages })),
    (error: Error & { code?: string }) => error.code === 'INVALID_REVIEW_SCHEMA',
  );
});
