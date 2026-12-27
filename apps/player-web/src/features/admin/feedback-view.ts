import type {
  FeedbackAdminClient,
  FeedbackCounts,
  FeedbackFilter,
  FeedbackItem,
  FeedbackRange,
} from '../../services/feedback-admin-api.ts';
import { h } from '../cocreation/h.ts';
import type { MakeExport } from './export/export-dialog.ts';
import { writerField } from './export/export-fields.ts';
import { dateTimeSecondsText } from './system-format.ts';
import { exactCount, hoverValue } from './ui/hover-value.ts';
import { keyValuePanel } from './ui/key-value-panel.ts';
import { listState } from './ui/list-state.ts';
import { openTable, type OpenColumn } from './ui/open-table.ts';
import { pageHead } from './ui/page-head.ts';
import { segmented } from './ui/segmented.ts';
import { statusBadge } from './ui/status-badge.ts';
import { toolbar } from './ui/toolbar.ts';

/**
 * 玩家反馈 (the owner's page): how many 👍 / 👎 each character, each 回复写法 and each model got over a range, and the 👎
 * replies, newest first, in the pseudonymous form of 测试对话 (the anonymous code, nicknames replaced). Her voice plays here; an
 * item can be marked 已听. The range never hides an item that is still 未听: those are all listed and counted, however old. No
 * sentence explains the page: the words are on hover (docs/ADMIN_COPY.md).
 */
export const feedbackCopy = {
  title: '玩家反馈',
  tip: '玩家对角色回复点的赞和踩。踩可以是对语音，也可以是对内容。',
  ranges: [
    { id: '7', label: '7 天' },
    { id: '30', label: '30 天' },
    { id: '90', label: '90 天' },
  ] as const,
  scope: [
    { id: 'all', label: '全部' },
    { id: 'unheard', label: '未听' },
  ] as const,
  up: '赞',
  down: '踩',
  voice: '语音',
  content: '内容',
  byCharacter: '按角色',
  byWriter: '按回复写法',
  byModel: '按模型',
  allCharacters: '全部角色',
  allWriters: '全部回复写法',
  allModels: '全部模型',
  play: '播放',
  playing: '播放中',
  heard: '已听',
  unheard: '标为已听',
  unheardTip: '还没听过的全部算在内，不受时间范围影响。',
  more: '更多',
  empty: '没有符合条件的踩。',
  playerSays: '玩家',
  replySays: '角色',
  read: '读到',
  aim: '目的',
};

export function feedbackView(
  root: HTMLElement,
  deps: {
    api: Pick<FeedbackAdminClient, 'counts' | 'list' | 'heard' | 'audio'>;
    run: (work: () => Promise<void>) => Promise<void>;
    status: (text: string) => void;
    disposed: () => boolean;
    makeExport?: MakeExport;
  },
) {
  let range: FeedbackRange = 30;
  let characterId = '',
    writer = '',
    model = '',
    unheardOnly = false;
  let counts: FeedbackCounts | null = null;
  let items: FeedbackItem[] = [];
  let loadId = 0;
  let audio: HTMLAudioElement | null = null;
  let audioUrl: string | null = null;
  let playingItem = 0;

  const filter = (): FeedbackFilter => ({
    range,
    ...(characterId ? { characterId } : {}),
    ...(writer ? { writer } : {}),
    ...(model ? { model } : {}),
    ...(unheardOnly ? { unheardOnly: true } : {}),
  });
  const rangeBar = segmented(
    '范围',
    feedbackCopy.ranges.map((r) => ({ id: r.id, label: r.label })),
    String(range),
    (id) => {
      range = Number(id) as FeedbackRange;
      void deps.run(load);
    },
    'm',
  );
  const scopeBar = segmented(
    '听过没有',
    feedbackCopy.scope.map((r) => ({ id: r.id, label: r.label })),
    'all',
    (id) => {
      unheardOnly = id === 'unheard';
      void deps.run(() => loadList(false));
    },
  );
  const filters = toolbar({
    filters: [
      { kind: 'select', id: 'character', label: '角色', options: [['', feedbackCopy.allCharacters]] },
      { kind: 'select', id: 'writer', label: '回复写法', options: [['', feedbackCopy.allWriters]] },
      { kind: 'select', id: 'model', label: '模型', options: [['', feedbackCopy.allModels]] },
    ],
    onChange: (values) => {
      const next = [values.character ?? '', values.writer ?? '', values.model ?? ''] as const;
      // a pick fires both `input` and `change`: one read is enough
      if (next[0] === characterId && next[1] === writer && next[2] === model) return;
      [characterId, writer, model] = next;
      void deps.run(load);
    },
  });
  const exportButton = deps.makeExport?.(() => [
    {
      id: 'feedback',
      label: '玩家反馈',
      kind: 'feedback',
      range: 'days',
      filters: () => ({
        ...(characterId ? { characterId } : {}),
        ...(model ? { model } : {}),
        ...(unheardOnly ? { unheardOnly: true } : {}),
      }),
      fields: [writerField],
      tip: '每条踩一行：玩家的话、回复文字、踩的是语音还是内容。',
    },
  ]);
  const head = pageHead(feedbackCopy.title, rangeBar.root, exportButton);
  hoverValue(head.children[0] as HTMLElement, feedbackCopy.tip);
  const state = listState({ retry: () => void deps.run(load), rows: 4 });

  const tile = (label: string, n: number) =>
    h(
      'div',
      { class: 'ov-tile' },
      h('span', { class: 'ov-tile-label', text: label }),
      h('span', { class: 'ov-big', text: exactCount(n) }),
    );
  const tiles = h('section', { class: 'ov-tiles', attrs: { 'aria-label': '数字' } });
  type Part = { key: string; name: string; up: number; down: number };
  const breakdown = (title: string) => {
    const columns: OpenColumn<Part>[] = [
      { key: 'name', label: title.replace('按', ''), cell: (r) => r.name },
      { key: 'up', label: feedbackCopy.up, width: '56px', align: 'end', mono: true, cell: (r) => exactCount(r.up) },
      {
        key: 'down',
        label: feedbackCopy.down,
        width: '56px',
        align: 'end',
        mono: true,
        cell: (r) => exactCount(r.down),
      },
    ];
    const table = openTable<Part>({
      label: title,
      className: 'ov-by',
      columns,
      rowKey: (r) => r.key,
      emptyText: feedbackCopy.empty,
    });
    const root = h(
      'section',
      { class: 'ov-card', attrs: { 'aria-label': title } },
      h('h3', { text: title }),
      table.root,
    );
    return {
      root,
      setRows: (rows: Part[]) => {
        table.setRows(rows);
        // a breakdown with no rows is left out: a header with nothing under it says nothing
        root.hidden = rows.length === 0;
      },
    };
  };
  const byCharacter = breakdown(feedbackCopy.byCharacter);
  const byWriter = breakdown(feedbackCopy.byWriter);
  const byModel = breakdown(feedbackCopy.byModel);
  const breakdowns = h('div', { class: 'sys-top' }, byCharacter.root, byWriter.root, byModel.root);

  const fill = (nth: number, all: string, options: readonly (readonly [string, string])[], value: string) => {
    const select = filters.root.querySelectorAll('select')[nth]!;
    select.replaceChildren(
      h('option', { text: all, attrs: { value: '' } }),
      ...options.map(([v, l]) => h('option', { text: l, attrs: { value: v } })),
    );
    select.value = options.some(([v]) => v === value) ? value : '';
    return select.value;
  };
  // the count sits on the switch that lists them; its own node, so the button keeps its hover tip
  const unheardLabel = h('span', { text: feedbackCopy.scope[1].label });
  const unheardOption = scopeBar.buttons.get('unheard')!;
  unheardOption.replaceChildren(unheardLabel);
  hoverValue(unheardOption, feedbackCopy.unheardTip);
  const drawUnheard = (n: number) => {
    unheardLabel.textContent = `${feedbackCopy.scope[1].label} ${exactCount(n)}`;
  };
  const drawCounts = (view: FeedbackCounts) => {
    const t = view.total;
    tiles.replaceChildren(
      tile(feedbackCopy.up, t.up),
      tile(feedbackCopy.down, t.down),
      tile(`${feedbackCopy.down} · ${feedbackCopy.voice}`, t.downVoice),
      tile(`${feedbackCopy.down} · ${feedbackCopy.content}`, t.downContent),
    );
    byCharacter.setRows(view.byCharacter.map((r) => ({ key: r.characterId, name: r.label, up: r.up, down: r.down })));
    byWriter.setRows(view.byWriter.map((r) => ({ key: r.writer, name: r.label, up: r.up, down: r.down })));
    byModel.setRows(view.byModel.map((r) => ({ key: r.model, name: r.model, up: r.up, down: r.down })));
    breakdowns.hidden = !view.byCharacter.length;
    drawUnheard(view.unheard);
  };

  const stopAudio = () => {
    audio?.pause();
    audio = null;
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    audioUrl = null;
    playingItem = 0;
  };
  const heardButton = (item: FeedbackItem) => {
    const heard = h('button', {
      class: 'admin-secondary ad-compact',
      text: item.heard ? feedbackCopy.heard : feedbackCopy.unheard,
      attrs: { type: 'button', 'aria-pressed': String(item.heard), 'data-heard': '' },
    });
    heard.addEventListener(
      'click',
      () =>
        void deps.run(async () => {
          const next = !item.heard;
          await deps.api.heard(item.itemId, next);
          item.heard = next;
          heard.textContent = next ? feedbackCopy.heard : feedbackCopy.unheard;
          heard.setAttribute('aria-pressed', String(next));
          if (counts) drawUnheard((counts.unheard += next ? -1 : 1));
        }),
    );
    return heard;
  };
  const playButton = (item: FeedbackItem) => {
    const play = h('button', {
      class: 'admin-secondary ad-compact',
      text: feedbackCopy.play,
      attrs: { type: 'button', 'data-play': '' },
    });
    play.addEventListener(
      'click',
      () =>
        void deps.run(async () => {
          if (playingItem === item.itemId) {
            stopAudio();
            play.textContent = feedbackCopy.play;
            return;
          }
          stopAudio();
          for (const other of table.root.querySelectorAll<HTMLElement>('[data-play]'))
            other.textContent = feedbackCopy.play;
          const clip = await deps.api.audio(item.itemId);
          audioUrl = URL.createObjectURL(
            new Blob([Uint8Array.from(atob(clip.base64), (c) => c.charCodeAt(0))], { type: clip.contentType }),
          );
          audio = new Audio(audioUrl);
          playingItem = item.itemId;
          play.textContent = feedbackCopy.playing;
          audio.addEventListener('ended', () => {
            stopAudio();
            play.textContent = feedbackCopy.play;
          });
          await audio.play();
        }),
    );
    return play;
  };
  // A row is one line high (docs/ADMIN_LAYOUT.md §18): the reply is cut there and whole in the detail that opens below.
  const excerpt = (text: string) => {
    const line = text.replace(/\s+/g, ' ');
    return line.length > 18 ? `${line.slice(0, 18)}…` : line;
  };
  const table = openTable<FeedbackItem>({
    label: feedbackCopy.down,
    rowKey: (item) => String(item.itemId),
    emptyText: feedbackCopy.empty,
    columns: [
      { key: 'time', label: '时间', width: '152px', mono: true, cell: (item) => dateTimeSecondsText(item.at) },
      { key: 'label', label: '对话', width: 'minmax(0, 1fr)', cell: (item) => item.label },
      {
        key: 'target',
        label: '踩的是',
        width: '64px',
        cell: (item) => statusBadge(item.target === 'voice' ? feedbackCopy.voice : feedbackCopy.content),
      },
      { key: 'reply', label: '回复', width: 'minmax(0, 2.4fr)', cell: (item) => excerpt(item.replyText) },
      { key: 'voice', label: '语音', width: '72px', cell: (item) => (item.hasVoice ? playButton(item) : '—') },
      { key: 'heard', label: '已听', width: '100px', align: 'end', cell: (item) => heardButton(item) },
    ],
    detail: (item) =>
      h(
        'div',
        { class: 'ot-detail' },
        keyValuePanel([
          ...item.playerLines.map((line) => [feedbackCopy.playerSays, line] as const),
          [feedbackCopy.replySays, item.replyText],
          ...(item.plan
            ? ([
                [feedbackCopy.read, item.plan.read],
                [feedbackCopy.aim, item.plan.aim],
              ] as const)
            : []),
          ['回复写法', item.writerLabel],
          ['模型', item.model],
        ]),
      ),
  });
  const more = h('button', {
    class: 'admin-secondary',
    text: feedbackCopy.more,
    attrs: { type: 'button' },
    hidden: true,
  });
  more.addEventListener('click', () => void deps.run(() => loadList(true)));
  const content = h(
    'div',
    { class: 'ad-list-content', hidden: true },
    tiles,
    breakdowns,
    h(
      'section',
      { class: 'ov-card ad-tip-bounds', attrs: { 'aria-label': feedbackCopy.down } },
      h('div', { class: 'ovx-bar' }, h('h3', { text: feedbackCopy.down }), scopeBar.root),
      table.root,
      more,
    ),
  );
  root.append(head, filters.root, state.node, content);

  async function loadList(append: boolean) {
    const mine = ++loadId;
    const page = await deps.api.list({
      ...filter(),
      ...(append && items.length ? { before: items[items.length - 1]!.itemId } : {}),
    });
    if (mine !== loadId || deps.disposed()) return;
    items = append ? [...items, ...page.items] : page.items;
    table.setRows(items);
    more.hidden = !page.hasMore;
  }
  async function load() {
    stopAudio();
    state.loading();
    content.dataset.stale = 'true';
    try {
      counts = await deps.api.counts(filter());
      if (deps.disposed()) return;
      // the selects offer what the data has, keeping the choice
      characterId = fill(
        0,
        feedbackCopy.allCharacters,
        counts.byCharacter.map((r) => [r.characterId, r.label] as const),
        characterId,
      );
      writer = fill(
        1,
        feedbackCopy.allWriters,
        counts.byWriter.map((r) => [r.writer, r.label] as const),
        writer,
      );
      model = fill(
        2,
        feedbackCopy.allModels,
        counts.byModel.map((r) => [r.model, r.model] as const),
        model,
      );
      drawCounts(counts);
      await loadList(false);
    } catch (caught) {
      // the page says so with 重试; the console still handles a lost sign-in or connection
      state.failed(caught);
      throw caught;
    }
    state.done(1, '');
    content.hidden = false;
    delete content.dataset.stale;
  }
  return { load, clear: () => stopAudio(), root };
}
