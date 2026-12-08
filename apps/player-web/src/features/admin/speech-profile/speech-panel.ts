import {
  CORE_FIELDS,
  CORE_FIELD_LABELS,
  CORE_FIELD_MAX,
  EXAMPLES_PER_SITUATION_MAX,
  EXAMPLE_PLAYER_MAX,
  EXAMPLE_REPLY_MAX,
  SPEECH_SITUATIONS,
  SPEECH_PROFILE_ERROR_TEXT,
  UNCATEGORIZED,
  cardEditable,
  readBank,
  readCoreCard,
  readDailyLife,
  settingsOf,
  writeCoreCard,
  writeDailyPart,
  type CoreField,
  type Example,
} from '../../../../../../packages/contracts/speech-profile.ts';
import {
  MEME_LEVELS,
  MEME_LEVEL_LABELS,
  MEME_OVERRIDES_MAX,
  readMemeUse,
  writeMemeUse,
  type MemeLevel,
} from '../../../../../../packages/contracts/web-memes.ts';
import { segmented } from '../ui/segmented.ts';
import {
  DAILY_LIFE_KEY,
  DAILY_LIFE_LABEL,
  DAY_PARTS,
  DAY_PART_LABELS,
  DAY_PART_MAX,
  type DayPart,
} from '../../../../../../packages/contracts/cocreation-day.ts';
import type { CharacterAdminClient, CharacterDetail } from '../../../services/character-admin-api.ts';
import { h } from '../../cocreation/h.ts';
import { panelKeeper, plainEl } from '../ui/edit-keeper.ts';
import { hoverValue } from '../ui/hover-value.ts';
import { statusBadge } from '../ui/status-badge.ts';
import { fitBox, growBox } from '../ui/grow-box.ts';
import { disclosureButton } from '../ui/disclosure.ts';
import {
  OTHERS_UNREADABLE_TEXT,
  independence,
  independenceSentences,
  profileErrorText,
  type OthersReader,
} from './profile-draft.ts';

/**
 * Part 37b: 说话档案, a section of 角色工作台 — and, since the admin audit (decision D1), the ONE place for how a character speaks: the
 * former 说话方式 tab edited the same settings (speechStyle, dialogueStyle, dialogueExamples) and is gone from a saved character's bar.
 * Top to bottom: 网络梗's 默认档位 on one row (单条设置 in a fold) → 核心卡 → 说话样本, one fold per situation with x/6 (「已满」 in
 * grey), each sample edited in place, 移到 and 删除 in its 「⋯」 → 一天的安排 in a fold.
 * Nothing here saves by itself: every change is an unsaved edit of the page, saved with the workbench's one sticky 保存草稿 (which calls
 * `apply`), and 发布 stays the only way live. A 删除 or a 移到 says so with 撤销 in the message.
 */
export type SpeechPanelDeps = {
  snapshot: CharacterDetail;
  characters: Pick<CharacterAdminClient, 'list' | 'detail' | 'save'>;
  others: OthersReader;
  nameOf: (characterId: string) => string;
  canEdit: () => boolean;
  /** Something in the panel changed: the page has unsaved edits. */
  changed?: () => void;
  run: (work: () => Promise<void>) => Promise<void>;
  toast: (text: string, tone?: 'ok' | 'info' | 'warn' | 'danger', action?: { label: string; run: () => void }) => void;
  errorText: (error: unknown) => string | null;
  disposed: () => boolean;
  /** The draft moved: the editor reads the role again. */
  reload: () => Promise<void>;
  /** Part 37c-1: does the dictionary hold exactly this term? */
  memeLookup?: (term: string) => Promise<boolean>;
};

/** The settings keys this panel owns: what `apply` copies onto the template the rest of the page produced. */
const OWNED_KEYS = [
  'speechStyle',
  'humorStyle',
  'neverSay',
  'dialogueStyle',
  'dialogueExamples',
  DAILY_LIFE_KEY,
  'memeLevel',
  'memeOverrides',
] as const;

const count = (text: string) => [...text].length;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

type Sample = { key: number; index: number | null; situation: string; player: string; reply: string[]; raw: Example };

export function speechPanel(parent: HTMLElement, deps: SpeechPanelDeps) {
  const { snapshot } = deps;
  const characterId = snapshot.characterId;
  const base = snapshot.draft?.profile ?? snapshot.published?.profile;
  const root = h('section', { class: 'sp-panel' });
  parent.append(root);
  const inert = { root, refresh: () => {}, dispose: () => {}, changed: () => false, apply: async <T>(t: T) => t };
  if (!base) {
    root.append(h('p', { class: 'sp-empty', text: '这个角色还没有可编辑的版本。' }));
    return inert;
  }
  const template = base.template;
  const settings = settingsOf(template);
  const current = readCoreCard(template);
  const who = deps.nameOf(characterId);
  const locked = () => !deps.canEdit();
  const lockables: { disabled: boolean }[] = [];
  const touched = () => {
    show('');
    warnedKey = '';
    warn.hidden = true;
    deps.changed?.();
  };

  const message = h('p', { class: 'sp-error', attrs: { role: 'alert' }, hidden: true });
  const warn = h('div', { class: 'sp-warn', hidden: true, attrs: { role: 'status' } });
  const show = (text: string) => {
    message.textContent = text;
    message.hidden = text === '';
  };
  let warnedKey = '';

  // ---- 网络梗 (Part 37c-1): the character's own use of the dictionary; one row, the single settings in a fold ----
  const savedUse = readMemeUse(template);
  let useLevel: MemeLevel = savedUse.level;
  const useOverrides: Record<string, MemeLevel> = { ...savedUse.overrides };
  const sorted = (record: Record<string, MemeLevel>) => Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1));
  const levelSwitch = segmented<MemeLevel>(
    '默认档位',
    MEME_LEVELS.map((id) => ({ id, label: MEME_LEVEL_LABELS[id] })),
    useLevel,
    (id) => {
      useLevel = id;
      touched();
    },
    'm',
  );
  for (const button of levelSwitch.root.querySelectorAll('button')) lockables.push(button as HTMLButtonElement);
  hoverValue(
    levelSwitch.root,
    '会用：听得懂，也可能自己用 · 只懂：听得懂，自己不用 · 不碰：听得懂，自己不用，也不跟着玩',
  );
  const useList = h('ul', { class: 'mm-use-list', attrs: { 'aria-label': '单条设置' } });
  const useTerm = h('input', {
    attrs: {
      type: 'text',
      'aria-label': '词库里的原词',
      placeholder: '如 绝绝子',
      maxlength: '40',
      'data-one-line': 'name',
    },
  });
  hoverValue(useTerm, '要和词库里的原词一样');
  const useLevelPick = h('select', { attrs: { 'aria-label': '档位' } });
  for (const id of MEME_LEVELS) useLevelPick.append(h('option', { text: MEME_LEVEL_LABELS[id], attrs: { value: id } }));
  const useAdd = h('button', {
    class: 'admin-secondary',
    text: '添加',
    attrs: { type: 'button', 'data-sp': 'meme-add' },
  });
  lockables.push(useTerm, useLevelPick);
  const useCount = h('span', { class: 'sp-fold-count' });
  const paintUse = () => {
    useCount.textContent = `${Object.keys(useOverrides).length}`;
    useList.replaceChildren(
      ...sorted(useOverrides).map(([term, level]) => {
        const pick = h('select', { attrs: { 'aria-label': `「${term}」的档位` } });
        for (const id of MEME_LEVELS) pick.append(h('option', { text: MEME_LEVEL_LABELS[id], attrs: { value: id } }));
        pick.value = level;
        pick.disabled = locked();
        pick.addEventListener('change', () => {
          useOverrides[term] = pick.value as MemeLevel;
          touched();
        });
        const drop = h('button', {
          class: 'admin-secondary',
          text: '删除',
          attrs: { type: 'button', 'aria-label': `删除「${term}」的单条设置` },
        });
        drop.disabled = locked();
        drop.addEventListener('click', () => {
          delete useOverrides[term];
          paintUse();
          touched();
        });
        return h('li', { class: 'mm-use-item', attrs: { 'data-term': term } }, h('b', { text: term }), pick, drop);
      }),
    );
  };
  useAdd.addEventListener(
    'click',
    () =>
      void deps.run(async () => {
        const term = useTerm.value.trim();
        if (term === '' || locked()) return;
        if (Object.keys(useOverrides).length >= MEME_OVERRIDES_MAX && !(term in useOverrides)) {
          show(`单条设置最多 ${MEME_OVERRIDES_MAX} 条。`);
          return;
        }
        if (!deps.memeLookup || !(await deps.memeLookup(term))) {
          show('词库里没有这个词，请核对后再添加（要和词库里的原词一样）。');
          return;
        }
        useOverrides[term] = useLevelPick.value as MemeLevel;
        useTerm.value = '';
        paintUse();
        touched();
      }),
  );
  const fold = (title: Node, body: Node[], attrs: Record<string, string> = {}, open = false) => {
    const details = h('details', { class: 'sp-fold', attrs }) as HTMLDetailsElement;
    details.open = open;
    const summary = h('summary');
    disclosureButton(summary, title, open);
    details.addEventListener('toggle', () => {
      summary.setAttribute?.('aria-expanded', String(details.open === true));
      // a box made while its fold was shut had no width to fit to: fit it as the fold opens
      if (details.open) for (const box of details.querySelectorAll('textarea.gb')) fitBox(box as HTMLTextAreaElement);
    });
    details.append(summary, h('div', { class: 'sp-fold-body' }, ...body));
    return details;
  };
  const memeSection = h(
    'section',
    { class: 'mm-use', attrs: { 'data-sp': 'memes' } },
    h(
      'div',
      { class: 'mm-use-row' },
      hoverValue(h('h3', { class: 'sp-title', text: '网络梗' }), '词义是共享的；这里只设置这个角色怎么对待它们。'),
      h('span', { class: 'mm-use-label', text: '默认档位' }),
      levelSwitch.root,
    ),
    fold(h('span', {}, h('span', { text: '单条设置 ' }), useCount), [
      useList,
      h('div', { class: 'mm-use-add' }, useTerm, useLevelPick, useAdd),
    ]),
  );

  // ---- 核心卡 ----
  const card = h('div', { class: 'sp-card' });
  const boxes = new Map<CoreField, HTMLTextAreaElement>();
  const counters = new Map<CoreField, HTMLElement>();
  for (const field of CORE_FIELDS) {
    const editable = cardEditable(settings, field);
    const original = current[field];
    const box = growBox(
      h('textarea', {
        class: 'sp-text',
        attrs: { 'aria-label': CORE_FIELD_LABELS[field], 'data-sp': 'card', 'data-field': field },
      }),
      'para',
    );
    box.value = original;
    if (!editable) box.disabled = true;
    else lockables.push(box);
    const counter = h('span', { class: 'sp-count' });
    boxes.set(field, box);
    counters.set(field, counter);
    card.append(
      h(
        'label',
        { class: 'sp-field' },
        h(
          'span',
          { class: 'sp-field-head' },
          h('b', { text: CORE_FIELD_LABELS[field] }),
          original === ''
            ? hoverValue(statusBadge('用现有设定', 'neutral'), '这一栏还没写，现在用角色已有的设定')
            : null,
          counter,
        ),
        box,
      ),
    );
    box.addEventListener('input', () => {
      syncCard();
      touched();
    });
  }
  const changedFields = () => CORE_FIELDS.filter((field) => boxes.get(field)!.value !== current[field]);
  function syncCard() {
    for (const field of CORE_FIELDS) {
      const total = count(boxes.get(field)!.value.trim());
      const counter = counters.get(field)!;
      counter.textContent = `${total} / ${CORE_FIELD_MAX}`;
      counter.classList.toggle('is-over', total > CORE_FIELD_MAX);
    }
  }

  // ---- 说话样本: one fold per situation, each sample edited in place ----
  let serial = 0;
  const bankEntries = readBank(template);
  const original: Sample[] = bankEntries.map((entry) => ({
    key: serial++,
    index: entry.index,
    situation: entry.situation,
    player: entry.example.player ?? '',
    reply: [...(entry.example.reply ?? [])],
    raw: entry.example,
  }));
  let samples: Sample[] = original.map((s) => ({ ...s, reply: [...s.reply] }));
  const openFolds = new Set<string>();
  const groups = h('div', { class: 'sp-groups' });
  const tags = () => [
    ...SPEECH_SITUATIONS,
    ...(samples.some((s) => s.situation === UNCATEGORIZED) ? [UNCATEGORIZED] : []),
  ];
  const sampleRow = (sample: Sample) => {
    const player = growBox(
      h('textarea', { class: 'sp-text', attrs: { 'aria-label': '玩家说', maxlength: String(EXAMPLE_PLAYER_MAX) } }),
      'one',
    );
    player.value = sample.player;
    const reply = growBox(
      h('textarea', {
        class: 'sp-text',
        attrs: { 'aria-label': `${who}回`, 'data-sp': 'reply' },
      }),
      'one',
      { multiline: true },
    );
    hoverValue(reply, '一到两句，每句一行');
    reply.value = sample.reply.join('\n');
    lockables.push(player, reply);
    player.addEventListener('input', () => {
      sample.player = player.value;
      touched();
    });
    reply.addEventListener('input', () => {
      sample.reply = reply.value.split('\n').filter((line, i, all) => line.trim() !== '' || i < all.length - 1);
      touched();
    });
    // 「⋯」: 移到 and 删除, opened under the sample (no menu over the page)
    const more = h('button', {
      class: 'admin-secondary sp-more',
      text: '⋯',
      attrs: { type: 'button', 'aria-label': '更多操作', 'aria-expanded': 'false', 'data-sp': 'more' },
    });
    const move = h('select', { attrs: { 'aria-label': '移到另一个情境', 'data-sp': 'move' } });
    move.append(h('option', { text: '移到…', attrs: { value: '' } }));
    for (const other of SPEECH_SITUATIONS)
      if (other !== sample.situation) move.append(h('option', { text: other, attrs: { value: other } }));
    const remove = h('button', {
      class: 'admin-secondary is-danger',
      text: '删除',
      attrs: { type: 'button', 'data-sp': 'delete' },
    });
    lockables.push(move, remove, more);
    const menu = h('div', { class: 'sp-sample-menu', hidden: true }, move, remove);
    more.addEventListener('click', () => {
      menu.hidden = !menu.hidden;
      more.setAttribute('aria-expanded', String(!menu.hidden));
    });
    move.addEventListener('change', () => {
      const to = move.value;
      if (!to) return;
      const from = sample.situation;
      if (samples.filter((s) => s.situation === to).length >= EXAMPLES_PER_SITUATION_MAX) {
        show(SPEECH_PROFILE_ERROR_TEXT.PROFILE_SITUATION_FULL ?? '');
        move.value = '';
        return;
      }
      sample.situation = to;
      openFolds.add(to);
      paintGroups();
      touched();
      deps.toast(`已移到「${to}」，保存草稿后生效。`, 'info', {
        label: '撤销',
        run: () => {
          sample.situation = from;
          paintGroups();
          touched();
        },
      });
    });
    remove.addEventListener('click', () => {
      const at = samples.indexOf(sample);
      if (at < 0) return;
      const row = remove.closest('.sp-sample') as HTMLElement | null;
      samples.splice(at, 1);
      touched();
      // the row leaves with a short motion (nothing under reduced motion), then the fold repaints
      if (row && !matchMediaReduced()) {
        row.dataset.state = 'leaving';
        setTimeout(paintGroups, 180);
      } else paintGroups();
      deps.toast('已删除一条样本，保存草稿后生效。', 'info', {
        label: '撤销',
        run: () => {
          samples.splice(Math.min(at, samples.length), 0, sample);
          paintGroups();
          touched();
        },
      });
    });
    return h(
      'li',
      { class: 'sp-sample', attrs: { 'data-index': String(sample.index ?? `new-${sample.key}`) } },
      h(
        'div',
        { class: 'sp-sample-lines' },
        h('label', { class: 'sp-line' }, h('span', { class: 'sp-line-label', text: '玩家说' }), player),
        h('label', { class: 'sp-line' }, h('span', { class: 'sp-line-label', text: `${who}回` }), reply),
      ),
      h('div', { class: 'sp-sample-actions' }, more),
      menu,
    );
  };
  function paintGroups() {
    groups.replaceChildren(
      ...tags().map((tag) => {
        const entries = samples.filter((s) => s.situation === tag);
        const full = tag !== UNCATEGORIZED && entries.length >= EXAMPLES_PER_SITUATION_MAX;
        const head = h(
          'span',
          { class: 'sp-group-head' },
          h('b', { text: tag }),
          h('span', {
            class: `sp-count${full ? ' is-full' : ''}`,
            text: tag === UNCATEGORIZED ? `${entries.length} 条` : `${entries.length}/${EXAMPLES_PER_SITUATION_MAX}`,
            attrs: { 'data-count': tag },
          }),
          full ? h('span', { class: 'sp-full', text: '已满' }) : null,
        );
        if (tag === UNCATEGORIZED) hoverValue(head, '以前写的样本，还没有归到八个情境。选一个情境后才会按情境使用。');
        const list = h('ul', { class: 'sp-samples' }, ...entries.map(sampleRow));
        const add = h('button', {
          class: 'admin-secondary sp-add',
          text: '＋ 样本',
          attrs: { type: 'button', 'data-sp': 'add', 'aria-label': `在「${tag}」里加一条样本` },
        });
        add.hidden = full || tag === UNCATEGORIZED;
        add.disabled = locked();
        add.addEventListener('click', () => {
          samples.push({ key: serial++, index: null, situation: tag, player: '', reply: [], raw: {} });
          openFolds.add(tag);
          paintGroups();
          const boxes = groups.querySelectorAll(`[data-situation="${tag}"] .sp-sample textarea`);
          (boxes[boxes.length - 2] as HTMLElement | undefined)?.focus?.();
        });
        const details = fold(head, [list, add], { 'data-situation': tag }, openFolds.has(tag));
        details.className = 'sp-fold sp-group';
        details.addEventListener('toggle', () => {
          if (details.open) openFolds.add(tag);
          else openFolds.delete(tag);
        });
        return details;
      }),
    );
    for (const control of groups.querySelectorAll('textarea, select, button[data-sp="delete"], button[data-sp="more"]'))
      (control as HTMLButtonElement).disabled = locked();
  }
  const matchMediaReduced = () =>
    typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---- 一天的安排 (Part 47): six parts, part of the settings, live only through 发布 ----
  const daily = readDailyLife(template);
  const dayBoxes = new Map<DayPart, HTMLTextAreaElement>();
  const dayCounters = new Map<DayPart, HTMLElement>();
  const dayCard = h('div', { class: 'sp-daily', attrs: { 'data-sp': 'daily' } });
  for (const part of DAY_PARTS) {
    const box = growBox(
      h('textarea', {
        class: 'sp-text',
        attrs: { 'aria-label': DAY_PART_LABELS[part], 'data-sp': 'daily-part', 'data-part': part },
      }),
      'para',
    );
    box.value = daily.parts[part];
    if (!daily.editable) box.disabled = true;
    else lockables.push(box);
    const counter = h('span', { class: 'sp-count' });
    dayBoxes.set(part, box);
    dayCounters.set(part, counter);
    dayCard.append(
      h(
        'label',
        { class: 'sp-field' },
        h('span', { class: 'sp-field-head' }, h('b', { text: DAY_PART_LABELS[part] }), counter),
        box,
      ),
    );
    box.addEventListener('input', () => {
      syncDaily();
      touched();
    });
  }
  const dayChanged = () => DAY_PARTS.filter((part) => dayBoxes.get(part)!.value.trim() !== daily.parts[part].trim());
  function syncDaily() {
    for (const part of DAY_PARTS) {
      const total = count(dayBoxes.get(part)!.value.trim());
      const counter = dayCounters.get(part)!;
      counter.textContent = `${total} / ${DAY_PART_MAX[part]}`;
      counter.classList.toggle('is-over', total > DAY_PART_MAX[part]);
    }
  }

  // ---- what the panel holds, as a template ----
  /** The panel's edits on top of the template it opened with (throws a SpeechProfileError with the field's sentence). */
  function work(): unknown {
    let next: unknown = template;
    for (const field of changedFields())
      next = writeCoreCard(next as object, field, boxes.get(field)!.value.trim(), 'replace');
    for (const part of dayChanged()) next = writeDailyPart(next as object, part, dayBoxes.get(part)!.value, 'replace');
    if (useLevel !== savedUse.level || !same(sorted(useOverrides), sorted(savedUse.overrides)))
      next = writeMemeUse(next as object, { level: useLevel, overrides: { ...useOverrides } });
    if (samplesChanged()) {
      const stored = settingsOf(template).dialogueExamples;
      // Entries of another shape (never shown) keep their place at the front; the readable ones follow in the page's order.
      const unreadable = Array.isArray(stored)
        ? stored.filter((_, i) => !bankEntries.some((entry) => entry.index === i))
        : [];
      const list: unknown[] = [...unreadable];
      for (const sample of samples) {
        // a sample left as it was is written back as it was stored (an old situation such as 「随便聊聊」 stays, nothing is trimmed)
        const was = original.find((o) => o.key === sample.key);
        if (
          was &&
          was.situation === sample.situation &&
          was.player === sample.player &&
          same(was.reply, sample.reply)
        ) {
          list.push(sample.raw);
          continue;
        }
        const player = sample.player.trim();
        const reply = sample.reply.map((line) => line.trim()).filter(Boolean);
        if (sample.index === null && player === '' && reply.length === 0) continue; // an empty new row is not a sample
        if (
          player === '' ||
          count(player) > EXAMPLE_PLAYER_MAX ||
          reply.length < 1 ||
          reply.length > 2 ||
          reply.some((line) => count(line) > EXAMPLE_REPLY_MAX)
        )
          throw new Error('PROFILE_EXAMPLE_INVALID');
        list.push({ ...sample.raw, situation: sample.situation, player, reply });
      }
      const copy = structuredClone(next) as Record<string, unknown>;
      if (!isObject(copy.authorCanon)) copy.authorCanon = { kind: 'author_canon', settings: {} };
      const canon = copy.authorCanon as Record<string, unknown>;
      if (!isObject(canon.settings)) canon.settings = {};
      const target = canon.settings as Record<string, unknown>;
      if (list.length) target.dialogueExamples = list;
      else delete target.dialogueExamples;
      next = copy;
    }
    return next;
  }
  const samplesChanged = () =>
    samples.length !== original.length ||
    samples.some((s, i) => {
      const o = original[i]!;
      return s.key !== o.key || s.situation !== o.situation || s.player !== o.player || !same(s.reply, o.reply);
    });
  const changed = () =>
    changedFields().length > 0 ||
    dayChanged().length > 0 ||
    useLevel !== savedUse.level ||
    !same(sorted(useOverrides), sorted(savedUse.overrides)) ||
    samplesChanged();

  /**
   * The workbench's 保存草稿: copies what this panel changed (its own settings keys, nothing else) onto `formTemplate`, after the
   * independence check against every other character. Null when it may not be saved yet: a field is too long or a sample is half
   * written (its sentence shows here), the line is the same as another character's (blocked), or a close one is seen for the first time
   * (a second 保存草稿 saves it).
   */
  async function apply<T>(formTemplate: T): Promise<T | null> {
    if (!changed()) return formTemplate;
    show('');
    let next: unknown;
    try {
      next = work();
    } catch (caught) {
      const code = (caught as { code?: string; message?: string }).code ?? (caught as Error).message;
      show(profileErrorText(caught) ?? SPEECH_PROFILE_ERROR_TEXT[code] ?? deps.errorText(caught) ?? '请核对说话档案。');
      return null;
    }
    let result;
    try {
      result = await independence(deps.others, characterId, template, next);
    } catch {
      show(OTHERS_UNREADABLE_TEXT);
      return null;
    }
    if (result.level === 'block') {
      warn.hidden = true;
      show(`这句话和别的角色太像了，不能保存。${independenceSentences(result, deps.nameOf).join('；')}`);
      return null;
    }
    const key = JSON.stringify(next);
    if (result.level === 'warn' && warnedKey !== key) {
      warnedKey = key;
      warn.hidden = false;
      warn.replaceChildren(
        h('b', { text: '和别的角色有点接近，再点一次保存草稿才会存：' }),
        ...independenceSentences(result, deps.nameOf).map((sentence) => h('p', { text: sentence })),
      );
      return null;
    }
    warn.hidden = true;
    const out = structuredClone(formTemplate) as Record<string, unknown>;
    if (!isObject(out.authorCanon)) out.authorCanon = { kind: 'author_canon', settings: {} };
    const canon = out.authorCanon as Record<string, unknown>;
    if (!isObject(canon.settings)) canon.settings = {};
    const target = canon.settings as Record<string, unknown>;
    const mine = settingsOf(next);
    for (const keyName of OWNED_KEYS) {
      if (same(mine[keyName], settings[keyName])) continue;
      if (mine[keyName] === undefined) delete target[keyName];
      else target[keyName] = structuredClone(mine[keyName]);
    }
    deps.others.forget();
    return out as T;
  }

  const paintLock = () => {
    for (const control of lockables) control.disabled = locked();
    useAdd.disabled = locked() || !deps.memeLookup;
    paintUse();
    paintGroups();
  };

  root.append(
    memeSection,
    hoverValue(h('h3', { class: 'sp-title', text: '核心卡' }), '没写的栏目，就用角色现有的设定。'),
    card,
    h('h3', { class: 'sp-title', text: '说话样本' }),
    groups,
    fold(h('span', { class: 'sp-title', text: DAILY_LIFE_LABEL }), [dayCard], { 'data-sp': 'daily-fold' }),
    warn,
    message,
  );
  syncCard();
  syncDaily();
  paintLock();
  // Part 59: what is typed in this section is kept in this browser until it is saved (loses nothing on a reload or a failed save).
  const kept = panelKeeper(
    root,
    {
      page: 'characters',
      character: characterId,
      section: 'speech',
      revision: snapshot.draft?.revision ?? `v${snapshot.published?.version ?? 0}`,
    },
    plainEl,
  );
  const offer = kept.bar();
  if (offer) root.prepend(offer);
  return { root, refresh: paintLock, dispose: () => kept.stop(), changed, apply, saved: () => kept.saved() };
}
