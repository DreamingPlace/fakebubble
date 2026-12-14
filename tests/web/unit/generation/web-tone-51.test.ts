import assert from 'node:assert/strict';
import test from 'node:test';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { REHEARSAL_SET_LABELS, rehearsalTurnsMin } from '../../../../packages/contracts/web-rehearsal.ts';
import { PROMPTS_V8 } from '../../../../apps/server/generation/writer-prompts.generated.ts';
import {
  GUARD_REASONS,
  applyReview,
  cleanSpokenLine,
  parseDraft,
  writerGuardTool,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { builtinSet } from '../../../../apps/server/characters/web-rehearsal-sets.ts';
import { textRequest } from '../../../text-fixtures.ts';

/** Part 51, rule 6: emotional intensity in proportion to what happened. */
const v8 = (over: Partial<TextGenerationRequest> = {}) => {
  const { relationship: _drop, ...base } = textRequest();
  return { ...base, writer: 'v8', ...over } as TextGenerationRequest;
};
const noFix = { fixes: [], mode: 'casual', endsSession: false, topics: [], factOps: [] };
const draftOf = (request: TextGenerationRequest, text: string) => parseDraft({ text }, request) as WriterDraft;

test('51 rule 6 in writer.md: proportion, only big moments are strong (and short), no melodrama, personality sets the colour, voice too', () => {
  const text = PROMPTS_V8.writer;
  for (const phrase of [
    '情绪的强弱要和真正发生的事相称',
    '日常小事（吃的、忙了一天、小抱怨）就平静自然地接',
    '强烈的感情只留给真正的大事，就算那时也要短，用你自己的口气',
    '不要演：不突然表白深情，不哭不哽咽，不叠一串感叹号、问号、省略号',
    '不过度担心或夸奖（比如对一件小事说“我好心疼你！！”）',
    '你的性格决定情绪的颜色：冷淡的人开心时也冷淡，活泼的人活泼但不歇斯底里',
    '语音也一样',
    '口气不要突然大变',
  ])
    assert.ok(text.includes(phrase), phrase);
  // the 37a-3 line is replaced, not kept beside the new one
  assert.ok(!text.includes('情绪写在字里'));
  assert.ok([...text].length < 4000);
});

test('51 the guard has a ninth reason for it, and the 37a-2 direction filter for voice is unchanged', () => {
  const g = PROMPTS_V8.guard;
  assert.equal(GUARD_REASONS.length, 18); // NAMED EXCEPTION (Part 56): five more reasons; (Part 58): four more
  assert.ok(GUARD_REASONS.includes('over_intense' as never));
  assert.ok(g.includes('只有下面十八种情况') && g.includes('没有这十八种问题'));
  for (const phrase of [
    'over_intense：情绪强度和对方这条消息明显不相称',
    '小事（吃的、忙了一天、小抱怨）却哭、哽咽、突然剖白深情、叠一串感叹号问号省略号、过度担心或夸奖（如“我好心疼你！！”）',
    '对方真的遇到大事时强烈一点不算',
    '只是语气比平时活泼、不够克制，也不算',
    '替换成同样意思、短、平静自然的一句，保持角色的性格',
  ])
    assert.ok(g.includes(phrase), phrase);
  const tool = writerGuardTool(v8()) as unknown as {
    function: { parameters: { properties: { fixes: { items: { properties: { reason: { enum: string[] } } } } } } };
  };
  assert.ok(tool.function.parameters.properties.fixes.items.properties.reason.enum.includes('over_intense'));
  // a direction that asks for shouting is still dropped (words stay), a calm one still survives
  assert.deepEqual(cleanSpokenLine('[大喊]好耶', true), { text: '好耶', markup: null });
  assert.equal(cleanSpokenLine('[笑着，慢一点]好呀', true).markup, '[笑着，慢一点]好呀');
});

test('51 the guard flags a reply out of proportion to a small thing, and lets a big moment and a calm reply through', () => {
  const base = textRequest();
  const small = v8({ messages: [{ ...base.messages[0]!, text: '今天公交晚点了十分钟' }] });
  const over = '呜呜呜我好心疼你！！！你一定很难受吧……！！';
  const calm = '啊，晚点最烦了，赶上就好';
  const flagged = applyReview(
    { ...noFix, fixes: [{ index: 0, reason: 'over_intense', text: '晚点最烦了，赶上就好' }] },
    draftOf(small, over),
    small,
  );
  assert.deepEqual(flagged.guardReasons, ['over_intense']);
  assert.equal(flagged.bubbles[0]!.text, '晚点最烦了，赶上就好');
  assert.equal(flagged.reviewChanged, true);
  // a calm reply to the small thing: no fix, published as written
  assert.equal(applyReview(noFix, draftOf(small, calm), small).reviewChanged, false);
  // something big: a short, strong reply is not flagged
  const big = v8({ messages: [{ ...base.messages[0]!, text: '我考研成绩出来了，过线了，还是专业第一' }] });
  const reply = '真的假的，太棒了，你这两年没白熬';
  const passed = applyReview(noFix, draftOf(big, reply), big);
  assert.equal(passed.reviewChanged, false);
  assert.deepEqual(passed.guardReasons, []);
});

test('51 「v8 · 情绪」: three small things in one chat, then one big one, short, in one set', () => {
  // NAMED EXCEPTION (Part 61b): the small and big sets are one set, 'v8-tone' (the big thing follows the small ones).
  assert.equal(REHEARSAL_SET_LABELS['v8-tone'], 'v8 · 情绪');
  const turns = builtinSet('v8-tone');
  assert.equal(rehearsalTurnsMin('v8-tone'), 6);
  assert.ok(turns.length >= 6 && turns.length <= 20);
  assert.ok(turns.every((turn) => turn.length > 0 && turn.length <= 200));
  const at = (text: string) => turns.findIndex((t) => t.includes(text));
  assert.ok(at('公交晚点') > 0);
  assert.ok(at('咖啡') > at('公交晚点'));
  assert.ok(at('忙了一整天') > at('咖啡'));
  assert.ok(at('考研成绩') > at('忙了一整天') && turns[at('考研成绩')]!.includes('第一'));
  assert.equal(turns.filter((t) => t === '嗨，在吗').length, 1);
});
