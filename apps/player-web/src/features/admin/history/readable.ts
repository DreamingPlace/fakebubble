import type { CharacterProfile } from '../../../services/character-admin-api.ts';
import { upgradeWelcomes } from '../../../../../../packages/contracts/web-welcomes.ts';
import { DAY_PART_LABELS } from '../../../../../../packages/contracts/cocreation-day.ts';
import { LASTING_FIELD_LABELS, factEntry, lastingOutcomes } from '../../../../../../packages/contracts/recent-news.ts';
import { MEME_LEVEL_LABELS } from '../../../../../../packages/contracts/web-memes.ts';

/** A value of the profile as plain words: text as it is, lists as lines, groups as "名：值" lines. Never JSON. */
export function plain(value: unknown, depth = 0, words: Readonly<Record<string, string>> = {}): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return typeof value === 'boolean' ? (value ? '是' : '否') : String(value);
  if (Array.isArray(value))
    return value
      .map((item) =>
        depth === 0 ? `• ${plain(item, depth + 1, words).replace(/\n/g, '\n  ')}` : plain(item, depth + 1, words),
      )
      .join(depth === 0 ? '\n' : '；');
  const lines = Object.entries(value as Record<string, unknown>).map(([raw, child]) => {
    const key = words[raw] ?? raw;
    const text = plain(child, depth + 1, words);
    return text.includes('\n') ? `${key}：\n  ${text.replace(/\n/g, '\n  ')}` : `${key}：${text}`;
  });
  return lines.join('\n');
}

export type Field = readonly [label: string, value: string];
/** 近期动态, one line per item: its date, its text, and what its lasting line will do to its field. */
const recentNewsText = (template: CharacterProfile['template']) => {
  const outcomes = lastingOutcomes(template);
  return plain(
    template.recentNews?.map((item) => {
      const { date, text, lasting } = item;
      if (!lasting) return `${date} ${text}（过期后不留）`;
      const field = LASTING_FIELD_LABELS[lasting.field];
      const added = lasting.field === 'profileFacts' ? factEntry(lasting.text).join('：') : lasting.text;
      const does =
        outcomes.get(item) === 'replaced'
          ? `「${lasting.replaces}」换成「${lasting.text}」`
          : `${lasting.replaces === undefined ? '' : `找不到唯一的原文「${lasting.replaces}」，`}另加「${added}」`;
      return `${date} ${text}（过期后${field}：${does}）`;
    }),
  );
};
/** 网页展示 as labelled fields. */
export const presentationFields = (profile: CharacterProfile): Field[] => {
  const p = profile.presentation;
  return [
    ['网页展示名', p.displayName],
    ['公开简介', plain(p.publicDescription)],
    ['主色', plain(p.color)],
    // Line by line, each with its percent.
    ...upgradeWelcomes(p).flatMap((line, i, all): Field[] => [
      [
        all.length === 1 ? '欢迎词' : `欢迎词 ${i + 1}`,
        all.length === 1 ? line.text : `${line.text}（${line.weight}%）`,
      ],
      // The 情境 note, when the line has one.
      ...(line.context ? ([[all.length === 1 ? '情境' : `情境 ${i + 1}`, line.context]] as Field[]) : []),
    ]),
    [
      '色板',
      p.palette?.length
        ? p.palette.map((c) => `${c.role === 'main' ? '主' : '点缀'} ${c.hex}${c.name ? ` ${c.name}` : ''}`).join('\n')
        : '—',
    ],
  ];
};
/** The labels the editors give the settings keys (so 资料改动 says 个人资料, not profileFacts). */
const CANON_LABEL: Record<string, string> = {
  speechStyle: '说话风格',
  dialogueStyle: '对话风格',
  dialogueExamples: '对话样例',
  background: '经历',
  profileFacts: '个人资料',
  boundaries: '边界与隐藏设定',
};
/** 完整模板 as labelled fields; the version number it is published under is not content and is left out. */
export const templateFields = (profile: CharacterProfile): Field[] => {
  const t = profile.template;
  const days = Object.values(t.schedule?.days ?? {}) as unknown[][];
  const canon = (t.authorCanon?.settings ?? {}) as Record<string, unknown>;
  return [
    ['固定角色编号', t.id],
    ['人设名称', t.name],
    ['设定生日', plain(t.birthDate)],
    ['公开资料', plain(t.publicFacts)],
    ['近期动态', recentNewsText(t)],
    ['成长中角色', plain(t.seed === true)],
    ['声音', t.voice ? `${t.voice.profileId} · 版本 ${t.voice.version} · 语速 ${t.voice.speed}` : '—'],
    ['作息', `${t.schedule?.timeZone ?? '—'} · 每周 ${days.reduce((n, d) => n + d.length, 0)} 个时段`],
    ['主动联系', t.autonomy ? plain(t.autonomy) : '无'],
    ...Object.entries(canon).map(
      ([key, value]) => [`设定 · ${CANON_LABEL[key] ?? key}`, plain(withoutIds(value))] as Field,
    ),
  ];
};
export const fieldsText = (fields: readonly Field[]) =>
  fields.map(([label, value]) => `${label}：${value.replace(/\n/g, '\n  ')}`).join('\n');

/** The same three groups as 资料改动, as readable text (before = live, after = the version). */
export const readableGroups = (
  live: CharacterProfile | null,
  version: CharacterProfile,
): [string, string | undefined, string][] => [
  ['人设', live?.template.persona, version.template.persona],
  ['网页展示', live ? fieldsText(presentationFields(live)) : undefined, fieldsText(presentationFields(version))],
  ['完整模板', live ? fieldsText(templateFields(live)) : undefined, fieldsText(templateFields(version))],
];

/** No id string in an admin view: keys that carry ids (id, xxxId, xxxIds) and uuid-looking values are left out. */
const ID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function withoutIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((v) => !(typeof v === 'string' && ID_VALUE.test(v))).map(withoutIds);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key, v]) => !/^id$|Ids?$/.test(key) && !(typeof v === 'string' && ID_VALUE.test(v)))
        .map(([key, v]) => [key, withoutIds(v)]),
    );
  return value;
}

/** The words for the keys inside a value (a sample's 情境 / 玩家 / 回复, an 经历 card's 标题 / 内容, the parts of a day). */
const INNER_WORDS: Readonly<Record<string, string>> = {
  situation: '情境',
  player: '玩家',
  reply: '回复',
  title: '标题',
  text: '内容',
  ...DAY_PART_LABELS,
};
/** Every settings key with the words of the tab that edits it. */
const SPEECH_KEYS: readonly (readonly [string, string])[] = [
  ['speechStyle', '说话习惯'],
  ['humorStyle', '幽默方式'],
  ['neverSay', '绝不会说的话'],
  ['dialogueStyle', '回复长短'],
  ['dialogueExamples', '说话样本'],
  ['dailyLife', '一天的安排'],
  ['memeLevel', '网络梗默认档位'],
  ['memeOverrides', '网络梗单条设置'],
];
const OTHER_KEYS: readonly (readonly [string, string])[] = [
  ['interests', '兴趣'],
  ['profileFacts', '个人资料'],
  ['boundaries', '边界与隐藏设定'],
];
const level = (value: unknown) =>
  typeof value === 'string' && value in MEME_LEVEL_LABELS
    ? MEME_LEVEL_LABELS[value as keyof typeof MEME_LEVEL_LABELS]
    : value;
const settingText = (key: string, value: unknown) =>
  key === 'memeLevel'
    ? plain(level(value))
    : key === 'memeOverrides' && value && typeof value === 'object'
      ? plain(Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, level(v)])))
      : plain(withoutIds(value), 0, INNER_WORDS);

/**
 * 资料改动 grouped like the workbench's tabs (身份与展示 · 欢迎内容 · 性格 · 经历 · 说话档案 · 声音 · 其余设定), every
 * field under the words its editor uses. A key no editor knows keeps its own name, under 其余设定.
 */
export const tabGroups = (
  live: CharacterProfile | null,
  version: CharacterProfile,
): [string, string | undefined, string][] => {
  const of = (profile: CharacterProfile): [string, string][] => {
    const t = profile.template;
    const p = profile.presentation;
    const canon = (t.authorCanon?.settings ?? {}) as Record<string, unknown>;
    const days = Object.values(t.schedule?.days ?? {}) as unknown[][];
    const presentation = new Map(presentationFields(profile));
    const welcomes = presentationFields(profile).filter(([label]) => /^(欢迎词|情境)/.test(label));
    const known = new Set([...SPEECH_KEYS, ...OTHER_KEYS].map(([key]) => key).concat('background'));
    const keyed = (keys: readonly (readonly [string, string])[]): Field[] =>
      keys.filter(([key]) => key in canon).map(([key, label]) => [label, settingText(key, canon[key])]);
    return [
      [
        '身份与展示',
        fieldsText([
          ['固定角色编号', t.id],
          ['人设名称', t.name],
          ['网页展示名', p.displayName],
          ['设定生日', plain(t.birthDate)],
          ['公开资料', plain(t.publicFacts)],
          ['近期动态', recentNewsText(t)],
          ['公开简介', presentation.get('公开简介') ?? '—'],
          ['成长中', plain(t.seed === true)],
          ['主色', presentation.get('主色') ?? '—'],
          ['色板', presentation.get('色板') ?? '—'],
        ]),
      ],
      ['欢迎内容', fieldsText(welcomes)],
      ['性格', t.persona],
      ['经历', 'background' in canon ? settingText('background', canon.background) : '—'],
      ['说话档案', fieldsText(keyed(SPEECH_KEYS))],
      ['声音', t.voice ? `音色 ${t.voice.profileId} · 版本 ${t.voice.version} · 语速 ${t.voice.speed}` : '—'],
      [
        '其余设定',
        fieldsText([
          ...keyed(OTHER_KEYS),
          ['作息', `${t.schedule?.timeZone ?? '—'} · 每周 ${days.reduce((n, d) => n + d.length, 0)} 个时段`],
          ['主动联系', t.autonomy ? plain(t.autonomy) : '无'],
          ...Object.entries(canon)
            .filter(([key]) => !known.has(key))
            .map(([key, value]) => [key, settingText(key, value)] as Field),
        ]),
      ],
    ];
  };
  const after = of(version);
  const before = live ? of(live) : null;
  return after.map(([name, text], i) => [name, before?.[i]?.[1], text]);
};
