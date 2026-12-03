import {
  CAST_KIND_LABEL,
  CAST_KIND_ORDER,
  type CastChange,
  type CastChoice,
  type CastConflict,
  type CastKindName,
  CAST_ALIAS_ATTITUDE_LABEL,
  CAST_ALIAS_KIND_LABEL,
  CAST_KNOWLEDGE_LABEL,
  type CastAlias,
  type CastCharacter,
  type CastDirection,
  type CastDoc,
  type CastGroup,
  type CastGroupStory,
  type CastMeme,
  type CastOverride,
  type CastPairNote,
  type CastPerson,
  type CastStory,
  type CastText,
} from '../../../packages/contracts/web-cast.ts';

/**
 * The cast file import as a three-way merge (Part 24b-8). Pure: three normalized documents in, one document and a list of conflicts
 * out; no store, no clock, no randomness.
 *
 *   base  = the draft revision the file was exported from (history keeps it),
 *   draft = the draft now,
 *   file  = the file's document (every `new:` / `new-` key already rewritten, entries without an id already given a fresh one).
 *
 * Everything is compared by the stable id the server assigned (a rating or a direction by its pair, a story override by its
 * character, a 关系注解 by its unordered pair). For each item, base → draft and base → file are compared:
 *   one side changed        → that side wins.            both changed identically → fine.
 *   both changed differently → a CONFLICT at the smallest unit that holds a value: one field, one rating, one address list. A text
 *                              field conflicts whole - there is no line-level merge.
 *   added in the file        → added (an entry the draft already says the same is the same entry: importing a file twice adds nothing).
 *   added in the draft       → kept.
 *   deleted in the file      → deleted when the draft left it alone; a conflict when the draft changed it.
 *   deleted in the draft     → stays deleted when the file left it alone; a conflict when the file changed it.
 *   a set (who is in a group, a story, a meme) is merged member by member and can never conflict.
 *   order = the draft's, then what the file added, in the file's order.
 * A character or a person the merge removes while the merged draft still refers to it (a rating or a story only the draft has) is
 * a conflict of its own: keep it (草稿) or remove it with everything that refers to it (文件).
 */
export interface CastMergeResult {
  doc: CastDoc;
  conflicts: CastConflict[];
  /** Conflicts without a resolution (they were taken from the 草稿 in `doc`, so it can still be checked). */
  unresolved: string[];
}
// ---- the shape of the document, once, for the merge and the difference ------------------------------------------------------
const MISSING = Symbol('missing');
const stable = (value: unknown): string =>
  value === MISSING
    ? '\u0000missing'
    : JSON.stringify(value, (_key, item) =>
        item !== null && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
          : item,
      );
const noIds = (value: unknown): string => JSON.stringify(value, (key, item) => (key === 'id' ? undefined : item));
const clone = <T>(value: T): T => structuredClone(value);

interface Scalar<T> {
  id: string;
  label: string;
  get(item: T): unknown;
  set(item: T, value: unknown): void;
  /** What is compared (default: the value). */
  cmp?(value: unknown): unknown;
  /** How the value reads. */
  show?(value: unknown): string;
}
interface SetField<T> {
  id: string;
  label: string;
  get(item: T): string[];
  set(item: T, value: string[]): void;
}
interface Sub<T, U> {
  id: string;
  label: string;
  get(item: T): U[];
  set(item: T, value: U[]): void;
  coll: Coll<U>;
}
interface Coll<T> {
  id: string;
  /** What one item is called inside its parent: 别名, 经历, 称呼 ... */
  label: string;
  key(item: T): string;
  /** The item's name, for a place (「别名「阿B」」) and a summary. */
  name(item: T, names: Names): string;
  /** The item in one line. */
  summary(item: T, names: Names): string;
  scalars: Scalar<T>[];
  sets: SetField<T>[];
  subs: Sub<T, any>[];
}
type Names = (id: string) => string;

const text = (value: unknown) => (value === MISSING ? '（没有）' : value === '' ? '（空）' : String(value));
const cut = (value: string, max = 40) => (value.length > max ? `${value.slice(0, max)}…` : value);

function scalar<T, K extends string>(
  id: string,
  label: string,
  path: readonly K[],
  extra: Pick<Scalar<T>, 'show' | 'cmp'> = {},
): Scalar<T> {
  return {
    id,
    label,
    get: (item) => path.reduce((at: any, key) => at?.[key], item as any),
    set: (item, value) => {
      let at: any = item;
      for (const key of path.slice(0, -1)) at = at[key];
      at[path[path.length - 1]!] = value;
    },
    ...extra,
  };
}
const items = <T extends CastText>(id: string, label: string, noun: string): Coll<T> => ({
  id,
  label: noun,
  key: (item) => item.id,
  name: (item) => item.text,
  summary: (item) => item.text,
  scalars: [scalar('text', label, ['text'])],
  sets: [],
  subs: [],
});
const periodFields = <T extends { period: { start: string; end: string } }>(): Scalar<T>[] => [
  scalar('start', '开始', ['period', 'start']),
  scalar('end', '结束', ['period', 'end']),
];
const KIND_ALIAS = (value: unknown) => CAST_ALIAS_KIND_LABEL[value as CastAlias['kind']] ?? String(value);
const ATTITUDE = (value: unknown) => CAST_ALIAS_ATTITUDE_LABEL[value as CastAlias['attitude']] ?? String(value);

const aliasColl: Coll<CastAlias> = {
  id: 'aliases',
  label: '别名',
  key: (a) => a.id,
  name: (a) => a.text,
  summary: (a) => `${a.text}（${KIND_ALIAS(a.kind)} · ${ATTITUDE(a.attitude)}）`,
  scalars: [
    scalar('text', '文字', ['text']),
    scalar('kind', '类型', ['kind'], { show: KIND_ALIAS }),
    scalar('attitude', '态度', ['attitude'], { show: ATTITUDE }),
  ],
  sets: [],
  subs: [],
};
const experienceColl: Coll<CastCharacter['experiences'][number]> = {
  id: 'experiences',
  label: '经历',
  key: (e) => e.id,
  name: (e) => e.title,
  summary: (e) => `${e.title}：${cut(e.text)}`,
  scalars: [scalar('title', '标题', ['title']), scalar('text', '内容', ['text'])],
  sets: [],
  subs: [],
};
const characterColl: Coll<CastCharacter> = {
  id: 'characters',
  label: '角色',
  key: (c) => c.characterId,
  name: (c) => c.identity.names[0]?.text ?? '角色',
  summary: (c) => `${c.identity.names[0]?.text ?? '角色'}${c.identity.oneLiner ? `：${c.identity.oneLiner}` : ''}`,
  scalars: [
    scalar('oneLiner', '一句话', ['identity', 'oneLiner']),
    scalar('selfConcept', '自我认知', ['identity', 'selfConcept']),
    scalar('prototype', '原型', ['identity', 'prototype'], {
      show: (value) => {
        const p = value as CastCharacter['identity']['prototype'] | typeof MISSING;
        return p === MISSING || p === null || p === undefined
          ? '（没有）'
          : `继承：${p.inherited || '（空）'} / 没继承：${p.notInherited || '（空）'}`;
      },
    }),
    scalar('profile', '简介', ['profile']),
    scalar('personality', '性格', ['personality']),
    scalar('performance', '演绎说明', ['performance']),
    scalar('unmapped', '旧资料留存', ['unmapped']),
  ],
  sets: [],
  subs: [
    { ...sub('names', '名字', ['identity', 'names']), coll: items('names', '名字', '名字') },
    { ...sub('aliases', '别名', ['identity', 'aliases']), coll: aliasColl },
    { ...sub('catchphrases', '口头禅', ['speech', 'catchphrases']), coll: items('catchphrases', '口头禅', '口头禅') },
    { ...sub('samples', '说话样例', ['speech', 'samples']), coll: items('samples', '说话样例', '说话样例') },
    { ...sub('avoid', '不会这样说', ['speech', 'avoid']), coll: items('avoid', '不会这样说', '不会这样说') },
    { ...sub('experiences', '经历', ['experiences']), coll: experienceColl },
    { ...sub('hidden', '不公开设定', ['hidden']), coll: items('hidden', '不公开设定', '不公开设定') },
  ],
};
function sub<T, U>(
  id: string,
  label: string,
  path: readonly string[],
): Pick<Sub<T, U>, 'id' | 'label' | 'get' | 'set'> {
  return {
    id,
    label,
    get: (item) => path.reduce((at: any, key) => at[key], item as any) as U[],
    set: (item, value) => {
      let at: any = item;
      for (const key of path.slice(0, -1)) at = at[key];
      at[path[path.length - 1]!] = value;
    },
  };
}
const personColl: Coll<CastPerson> = {
  id: 'people',
  label: '人物',
  key: (p) => p.id,
  name: (p) => p.names[0]?.text ?? '人物',
  summary: (p) => `${p.names[0]?.text ?? '人物'}${p.oneLiner ? `：${p.oneLiner}` : ''}`,
  scalars: [
    scalar('kind', '类型', ['kind'], { show: (v) => (v === 'prototype' ? '原型' : '普通人') }),
    scalar('oneLiner', '一句话', ['oneLiner']),
  ],
  sets: [],
  subs: [{ ...sub('names', '名字', ['names']), coll: items('names', '名字', '名字') }],
};

/** One rating, flattened out of the grid. */
interface RatingRow {
  from: string;
  to: string;
  value: number;
}
const ratingColl: Coll<RatingRow> = {
  id: 'ratings',
  label: '评分',
  key: (r) => `${r.from}|${r.to}`,
  name: (r, names) => `${names(r.from)} → ${names(r.to)}`,
  summary: (r, names) => `${names(r.from)} 给 ${names(r.to)}：${r.value} 星`,
  scalars: [scalar('value', '评分', ['value'], { show: (v) => (v === MISSING ? '（没有）' : `${String(v)} 星`) })],
  sets: [],
  subs: [],
};
const addressText = (value: unknown) =>
  Array.isArray(value) ? (value.length ? value.map((a: CastText) => a.text).join(' / ') : '（没有称呼）') : '（没有）';
const directionColl: Coll<CastDirection> = {
  id: 'directions',
  label: '称呼与相处',
  key: (d) => `${d.from}|${d.to}`,
  name: (d, names) => `${names(d.from)} → ${names(d.to)}`,
  summary: (d, names) =>
    `${names(d.from)} 对 ${names(d.to)}：${d.addresses.length ? d.addresses.map((a) => a.text).join(' / ') : '（没有称呼）'}${d.treatment ? `；${cut(d.treatment, 24)}` : ''}`,
  scalars: [
    // One address list is one unit; the ids of its items do not count as a change.
    scalar('addresses', '称呼', ['addresses'], {
      cmp: (value) => (Array.isArray(value) ? value.map((a: CastText) => a.text) : value),
      show: addressText,
    }),
    scalar('treatment', '相处', ['treatment']),
  ],
  sets: [],
  subs: [],
};
const groupStoryColl: Coll<CastGroupStory> = {
  id: 'stories',
  label: '组合故事',
  key: (s) => s.id,
  name: (s) => s.title,
  summary: (s) => `${s.title}：${cut(s.summary)}`,
  scalars: [
    scalar('title', '标题', ['title']),
    scalar('summary', '概要', ['summary']),
    scalar('details', '细节', ['details']),
    ...periodFields<CastGroupStory>(),
    scalar('boundary', '叙述边界', ['boundary']),
  ],
  sets: [],
  subs: [],
};
const groupColl: Coll<CastGroup> = {
  id: 'groups',
  label: '组合',
  key: (g) => g.id,
  name: (g) => g.name,
  summary: (g, names) => `${g.name}（${g.members.map(names).join('、') || '没有成员'}）`,
  scalars: [scalar('name', '名称', ['name']), scalar('background', '组合背景', ['background'])],
  sets: [{ id: 'members', label: '成员', get: (g) => g.members, set: (g, v) => void (g.members = v) }],
  subs: [{ ...sub('stories', '组合故事', ['stories']), coll: groupStoryColl }],
};
const overrideColl: Coll<CastOverride> = {
  id: 'overrides',
  label: '谁知道',
  key: (o) => o.characterId,
  name: (o, names) => names(o.characterId),
  summary: (o, names) => `${names(o.characterId)}：${CAST_KNOWLEDGE_LABEL[o.level]}`,
  scalars: [
    scalar('level', '知道多少', ['level'], {
      show: (v) => CAST_KNOWLEDGE_LABEL[v as CastOverride['level']] ?? '（没有）',
    }),
  ],
  sets: [],
  subs: [],
};
const storyColl: Coll<CastStory> = {
  id: 'stories',
  label: '故事',
  key: (s) => s.id,
  name: (s) => s.title,
  summary: (s) => `${s.title}：${cut(s.summary)}`,
  scalars: [
    scalar('title', '标题', ['title']),
    scalar('summary', '概要', ['summary']),
    scalar('details', '细节', ['details']),
    ...periodFields<CastStory>(),
    scalar('boundary', '叙述边界', ['boundary']),
  ],
  sets: [{ id: 'participants', label: '当事人', get: (s) => s.participants, set: (s, v) => void (s.participants = v) }],
  subs: [{ ...sub('overrides', '谁知道', ['overrides']), coll: overrideColl }],
};
const memeColl: Coll<CastMeme> = {
  id: 'memes',
  label: '梗',
  key: (m) => m.id,
  name: (m) => m.key,
  summary: (m) => `${m.key}：${cut(m.meaning)}`,
  scalars: [
    scalar('key', '梗', ['key']),
    scalar('meaning', '含义', ['meaning']),
    scalar('trigger', '何时用', ['trigger']),
    scalar('prohibited', '禁忌', ['prohibited']),
  ],
  sets: [{ id: 'parties', label: '相关的人', get: (m) => m.parties, set: (m, v) => void (m.parties = v) }],
  subs: [],
};
const pairKey = (n: CastPairNote) => (n.a < n.b ? `${n.a}|${n.b}` : `${n.b}|${n.a}`);
const pairNoteColl: Coll<CastPairNote> = {
  id: 'pairNotes',
  label: '关系注解',
  key: pairKey,
  name: (n, names) => `${names(n.a)} · ${names(n.b)}`,
  summary: (n, names) => `${names(n.a)} · ${names(n.b)}：${cut(n.text)}`,
  scalars: [scalar('text', '注解', ['text'])],
  sets: [],
  subs: [],
};

const ratingRows = (doc: CastDoc): RatingRow[] =>
  Object.entries(doc.ratings).flatMap(([from, row]) => Object.entries(row).map(([to, value]) => ({ from, to, value })));
const ratingsOf = (rows: readonly RatingRow[]): CastDoc['ratings'] => {
  const out: Record<string, Record<string, number>> = {};
  for (const row of rows) (out[row.from] ??= {})[row.to] = row.value;
  return Object.fromEntries(
    Object.entries(out)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([from, row]) => [from, Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)))]),
  );
};

/** id → the name the people reading a conflict know it by. A name from the draft is preferred, then the file, then the base. */
export function castNames(...docs: readonly CastDoc[]): Names {
  const map = new Map<string, string>();
  for (const doc of [...docs].reverse()) {
    for (const person of doc.people) map.set(person.id, person.names[0]?.text ?? '人物');
    for (const character of doc.characters) map.set(character.characterId, character.identity.names[0]?.text ?? '角色');
  }
  return (id) => map.get(id) ?? '（已不在阵容里）';
}

/** The top-level collections of a document, in the order a summary lists them. */
interface Kind<T> {
  kind: CastKindName;
  coll: Coll<T>;
  list(doc: CastDoc): T[];
}
const KINDS: readonly Kind<any>[] = [
  { kind: 'characters', coll: characterColl, list: (d: CastDoc) => d.characters },
  { kind: 'people', coll: personColl, list: (d: CastDoc) => d.people },
  { kind: 'ratings', coll: ratingColl, list: ratingRows },
  { kind: 'directions', coll: directionColl, list: (d: CastDoc) => d.directions },
  { kind: 'groups', coll: groupColl, list: (d: CastDoc) => d.groups },
  { kind: 'stories', coll: storyColl, list: (d: CastDoc) => d.stories },
  { kind: 'memes', coll: memeColl, list: (d: CastDoc) => d.memes },
  { kind: 'pairNotes', coll: pairNoteColl, list: (d: CastDoc) => d.pairNotes ?? [] },
];

// ---- the merge ---------------------------------------------------------------------------------------------------------------
interface Ctx {
  names: Names;
  resolutions: Readonly<Record<string, CastChoice | undefined>>;
  conflicts: CastConflict[];
  unresolved: Set<string>;
}
interface Scope {
  kind: CastKindName;
  who: string;
  /** The place so far, inside the top-level item. */
  trail: string;
  /** The key prefix. */
  at: string;
}

function chooseScalar<T>(
  ctx: Ctx,
  scope: Scope,
  sc: Scalar<T>,
  base: T | undefined,
  draft: T,
  file: T,
): CastChoice | null {
  const cmp = sc.cmp ?? ((value: unknown) => value);
  const dv = sc.get(draft),
    fv = sc.get(file);
  if (stable(cmp(dv)) === stable(cmp(fv))) return null;
  const bv = base === undefined ? MISSING : sc.get(base);
  if (base !== undefined) {
    if (stable(cmp(bv)) === stable(cmp(dv))) return 'file';
    if (stable(cmp(bv)) === stable(cmp(fv))) return 'draft';
  }
  const key = `${scope.at}/${sc.id}`;
  const show = (value: unknown) => (value === MISSING ? null : sc.show ? sc.show(value) : text(value));
  ctx.conflicts.push({
    key,
    kind: scope.kind,
    who: scope.who,
    place: `${scope.trail}${sc.label}`,
    base: show(bv),
    draft: show(dv),
    file: show(fv),
  });
  const choice = ctx.resolutions[key];
  if (!choice) ctx.unresolved.add(key);
  return choice ?? 'draft';
}

function mergeSet(base: readonly string[] | undefined, draft: readonly string[], file: readonly string[]): string[] {
  const inBase = new Set(base ?? []),
    inDraft = new Set(draft),
    inFile = new Set(file);
  const keep = (id: string) => {
    const d = inDraft.has(id),
      f = inFile.has(id);
    if (d === f) return d;
    // Exactly one side says "in"; the side that left the base's answer alone loses.
    return inBase.has(id) === d ? f : d;
  };
  return [...new Set([...draft, ...file])].filter(keep);
}

function mergeRecord<T>(ctx: Ctx, coll: Coll<T>, scope: Scope, base: T | undefined, draft: T, file: T): T {
  if (stable(draft) === stable(file)) return draft;
  const out = clone(draft);
  for (const sc of coll.scalars) {
    const pick = chooseScalar(ctx, scope, sc, base, draft, file);
    if (pick === 'file') sc.set(out, clone(sc.get(file)));
  }
  for (const set of coll.sets)
    set.set(out, mergeSet(base === undefined ? undefined : set.get(base), set.get(draft), set.get(file)));
  for (const child of coll.subs) {
    child.set(
      out,
      mergeColl(
        ctx,
        child.coll,
        { ...scope, trail: `${scope.trail}${child.label}` },
        base === undefined ? undefined : child.get(base),
        child.get(draft),
        child.get(file),
        `${scope.at}/`,
      ),
    );
  }
  return out;
}

/** One item that exists in one place only after a change: a record-level conflict. */
function recordConflict<T>(
  ctx: Ctx,
  coll: Coll<T>,
  scope: Scope,
  key: string,
  parts: { base: T; draft: T | null; file: T | null },
  nested: boolean,
): CastChoice {
  const line = (item: T | null) => (item === null ? '（已删除）' : coll.summary(item, ctx.names));
  ctx.conflicts.push({
    key,
    kind: scope.kind,
    who: scope.who,
    place: nested ? scope.trail.replace(/· $/, '') : '整条',
    base: line(parts.base),
    draft: line(parts.draft),
    file: line(parts.file),
  });
  const choice = ctx.resolutions[key];
  if (!choice) ctx.unresolved.add(key);
  return choice ?? 'draft';
}

function mergeColl<T>(
  ctx: Ctx,
  coll: Coll<T>,
  scope: Scope,
  base: readonly T[] | undefined,
  draft: readonly T[],
  file: readonly T[],
  prefix: string,
): T[] {
  const baseMap = new Map((base ?? []).map((item) => [coll.key(item), item]));
  const fileMap = new Map(file.map((item) => [coll.key(item), item]));
  const draftKeys = new Set(draft.map(coll.key));
  // A file entry no draft entry has the key of, saying exactly what a draft-only entry (added after the export) says, is that
  // entry: an id-less file imported twice must not add it twice.
  const draftOnly = draft.filter((d) => !fileMap.has(coll.key(d)) && !baseMap.has(coll.key(d))).map((d) => noIds(d));
  // A top-level item names its own scope (who it is); one inside an item keeps its parent's and adds its own place.
  const nested = scope.who !== '';
  const inside = (item: T, k: string): Scope =>
    nested
      ? {
          ...scope,
          trail: `${scope.trail}「${cut(coll.name(item, ctx.names), 14)}」· `,
          at: `${prefix}${coll.id}:${k}`,
        }
      : { kind: scope.kind, who: coll.name(item, ctx.names), trail: '', at: `${prefix}${coll.id}:${k}` };
  const out: T[] = [];
  for (const d of draft) {
    const k = coll.key(d),
      b = baseMap.get(k),
      f = fileMap.get(k);
    if (f) {
      out.push(mergeRecord(ctx, coll, inside(d, k), b, d, f));
    } else if (!b) {
      out.push(d);
    } else if (stable(d) === stable(b)) {
      // the file deleted it and the draft left it alone: deleted
    } else {
      const at = inside(d, k);
      if (recordConflict(ctx, coll, at, at.at, { base: b, draft: d, file: null }, nested) === 'draft') out.push(d);
    }
  }
  for (const f of file) {
    const k = coll.key(f);
    if (draftKeys.has(k)) continue;
    const b = baseMap.get(k);
    if (b) {
      if (stable(f) === stable(b)) continue; // the draft deleted it and the file left it alone: stays deleted
      const at = inside(f, k);
      if (recordConflict(ctx, coll, at, at.at, { base: b, draft: null, file: f }, nested) === 'file') out.push(f);
    } else if (!draftOnly.includes(noIds(f))) out.push(f);
  }
  return out;
}

/** Does anything in the document refer to this character or person? */
function refersTo(doc: CastDoc, id: string): boolean {
  return (
    Object.entries(doc.ratings).some(([from, row]) => from === id || id in row) ||
    doc.directions.some((d) => d.from === id || d.to === id) ||
    (doc.pairNotes ?? []).some((n) => n.a === id || n.b === id) ||
    doc.groups.some((g) => g.members.includes(id)) ||
    doc.stories.some((s) => s.participants.includes(id) || s.overrides.some((o) => o.characterId === id)) ||
    doc.memes.some((m) => m.parties.includes(id)) ||
    doc.characters.some((c) => c.identity.prototype?.personId === id)
  );
}
/** The document without anything that refers to these ids. */
function withoutRefs(doc: CastDoc, ids: ReadonlySet<string>): CastDoc {
  const out = clone(doc);
  out.ratings = ratingsOf(ratingRows(out).filter((r) => !ids.has(r.from) && !ids.has(r.to)));
  out.directions = out.directions.filter((d) => !ids.has(d.from) && !ids.has(d.to));
  if (out.pairNotes) {
    out.pairNotes = out.pairNotes.filter((n) => !ids.has(n.a) && !ids.has(n.b));
    if (!out.pairNotes.length) delete out.pairNotes;
  }
  for (const g of out.groups) g.members = g.members.filter((m) => !ids.has(m));
  for (const s of out.stories) {
    s.participants = s.participants.filter((p) => !ids.has(p));
    s.overrides = s.overrides.filter((o) => !ids.has(o.characterId));
  }
  for (const m of out.memes) m.parties = m.parties.filter((p) => !ids.has(p));
  for (const c of out.characters)
    if (c.identity.prototype && ids.has(c.identity.prototype.personId)) c.identity.prototype = null;
  return out;
}

export function mergeCast(
  base: CastDoc,
  draft: CastDoc,
  file: CastDoc,
  resolutions: Readonly<Record<string, CastChoice | undefined>> = {},
): CastMergeResult {
  const names = castNames(draft, file, base);
  const ctx: Ctx = { names, resolutions, conflicts: [], unresolved: new Set() };
  const doc = clone(draft);

  const world: Scope = { kind: 'world', who: '世界背景', trail: '', at: 'world' };
  const background = scalar<CastDoc, string>('background', '背景', ['world', 'background']);
  if (chooseScalar(ctx, world, background, base, draft, file) === 'file') doc.world.background = file.world.background;

  for (const { kind, coll, list } of KINDS) {
    const merged = mergeColl(
      ctx,
      coll,
      { kind, who: '', trail: '', at: kind },
      list(base),
      list(draft),
      list(file),
      '',
    );
    if (kind === 'ratings') doc.ratings = ratingsOf(merged as RatingRow[]);
    else if (kind === 'pairNotes') {
      if (merged.length) doc.pairNotes = merged as CastPairNote[];
      else delete doc.pairNotes;
    } else (doc as any)[kind] = merged;
  }

  // A character or a person the merge took out of the cast while what is left still refers to it.
  let result = doc;
  const stripped = new Set<string>();
  const gone = [
    ...draft.characters
      .filter((c) => !doc.characters.some((m) => m.characterId === c.characterId))
      .map((c) => ({ id: c.characterId, kind: 'characters' as const })),
    ...draft.people
      .filter((p) => !doc.people.some((m) => m.id === p.id))
      .map((p) => ({ id: p.id, kind: 'people' as const })),
  ];
  for (const { id, kind } of gone) {
    if (!refersTo(result, id)) continue;
    const key = `remove:${id}`;
    const name = names(id);
    ctx.conflicts.push({
      key,
      kind,
      who: name,
      place: kind === 'characters' ? '移出阵容' : '删除',
      base: '（在阵容里）',
      draft: '（保留：草稿里新加的内容还在用它）',
      file: kind === 'characters' ? '（移出阵容，连同用到它的内容）' : '（删除，连同用到它的内容）',
    });
    const choice = resolutions[key];
    if (!choice) ctx.unresolved.add(key);
    if (choice === 'file') stripped.add(id);
    else if (kind === 'characters') reinsert(result.characters, draft.characters, (c) => c.characterId, id);
    else reinsert(result.people, draft.people, (p) => p.id, id);
  }
  if (stripped.size) result = withoutRefs(result, stripped);
  return { doc: result, conflicts: ctx.conflicts, unresolved: [...ctx.unresolved] };
}

/** Puts a draft entry the merge removed back where the draft had it (after its nearest surviving neighbour). */
function reinsert<T>(target: T[], draft: readonly T[], key: (item: T) => string, id: string) {
  const at = draft.findIndex((item) => key(item) === id);
  let before = -1;
  for (let i = at - 1; i >= 0 && before < 0; i--) before = target.findIndex((item) => key(item) === key(draft[i]!));
  target.splice(before + 1, 0, draft[at]!);
}

// ---- the readable difference ---------------------------------------------------------------------------------------------------
const LONG = 160;
const brief = (value: string | null) => (value !== null && value.length > LONG ? `${value.slice(0, LONG)}…` : value);

function fieldChanges<T>(coll: Coll<T>, names: Names, a: T, b: T, trail: string): CastChange['fields'] {
  const out: CastChange['fields'] = [];
  for (const sc of coll.scalars) {
    const cmp = sc.cmp ?? ((value: unknown) => value);
    const av = sc.get(a),
      bv = sc.get(b);
    if (stable(cmp(av)) === stable(cmp(bv))) continue;
    const show = (value: unknown) => (sc.show ? sc.show(value) : text(value));
    out.push({ label: `${trail}${sc.label}`, before: brief(show(av)), after: brief(show(bv)) });
  }
  for (const set of coll.sets) {
    const before = set.get(a),
      after = set.get(b);
    if ([...before].sort().join() === [...after].sort().join()) continue;
    out.push({
      label: `${trail}${set.label}`,
      before: before.map(names).join('、') || '（没有）',
      after: after.map(names).join('、') || '（没有）',
    });
  }
  for (const child of coll.subs) {
    const from = new Map(child.get(a).map((item: unknown) => [child.coll.key(item), item]));
    const to = new Map(child.get(b).map((item: unknown) => [child.coll.key(item), item]));
    for (const [k, item] of from)
      if (!to.has(k))
        out.push({
          label: `${trail}${child.label}「${cut(child.coll.name(item, names), 14)}」`,
          before: brief(child.coll.summary(item, names)),
          after: '（已删除）',
        });
    for (const [k, item] of to) {
      const before = from.get(k);
      const mark = `${trail}${child.label}「${cut(child.coll.name(item, names), 14)}」`;
      if (!before) out.push({ label: mark, before: '（没有）', after: brief(child.coll.summary(item, names)) });
      else out.push(...fieldChanges(child.coll, names, before, item, `${mark}· `));
    }
    // order alone is a change too (the draft's order is the one that is kept)
    const keysA = [...from.keys()].filter((k) => to.has(k)),
      keysB = [...to.keys()].filter((k) => from.has(k));
    if (keysA.join('\u0001') !== keysB.join('\u0001'))
      out.push({ label: `${trail}${child.label}的顺序`, before: null, after: null });
  }
  return out;
}

/** What changes when document `a` becomes document `b`: added, changed and removed items, in the order of a summary. */
export function diffCast(a: CastDoc, b: CastDoc): CastChange[] {
  const names = castNames(b, a);
  const out: CastChange[] = [];
  if (a.world.background !== b.world.background)
    out.push({
      kind: 'world',
      op: 'changed',
      name: '世界背景',
      summary: '',
      fields: [{ label: '背景', before: brief(text(a.world.background)), after: brief(text(b.world.background)) }],
    });
  for (const { kind, coll, list } of KINDS) {
    const from = new Map(list(a).map((item: unknown) => [coll.key(item), item]));
    const to = new Map(list(b).map((item: unknown) => [coll.key(item), item]));
    for (const [k, item] of from)
      if (!to.has(k))
        out.push({
          kind,
          op: 'removed',
          name: coll.name(item, castNames(a)),
          summary: brief(coll.summary(item, castNames(a)))!,
          fields: [],
        });
    for (const [k, item] of to) {
      const before = from.get(k);
      if (!before)
        out.push({
          kind,
          op: 'added',
          name: coll.name(item, names),
          summary: brief(coll.summary(item, names))!,
          fields: [],
        });
      else if (stable(before) !== stable(item)) {
        const fields = fieldChanges(coll, names, before, item, '');
        if (fields.length) out.push({ kind, op: 'changed', name: coll.name(item, names), summary: '', fields });
      }
    }
  }
  return out;
}

/** Counts per kind and operation, with the names (never an id): the summary of a merge. */
export function summarizeChanges(changes: readonly CastChange[]) {
  const rows = CAST_KIND_ORDER.map((kind) => {
    const of = (op: CastChange['op']) => changes.filter((c) => c.kind === kind && c.op === op).map((c) => c.name);
    return { kind, label: CAST_KIND_LABEL[kind], added: of('added'), changed: of('changed'), removed: of('removed') };
  });
  return rows.filter((row) => row.added.length || row.changed.length || row.removed.length);
}

/** One line for a history row: how many places changed, and of what. */
export function changeLine(changes: readonly CastChange[]): string {
  if (!changes.length) return '没有改动';
  const per = CAST_KIND_ORDER.map((kind) => [kind, changes.filter((c) => c.kind === kind).length] as const).filter(
    ([, n]) => n > 0,
  );
  const head = `改了 ${changes.length} 处`;
  return per.length > 1 || (per[0] && per[0][0] !== 'world')
    ? `${head}：${per
        .slice(0, 3)
        .map(([kind, n]) => `${CAST_KIND_LABEL[kind]} ${n}`)
        .join(' · ')}${per.length > 3 ? ' …' : ''}`
    : head;
}
