import {
  MODEL_LIMITS,
  MODEL_TIER_LABELS,
  emptyTiers,
  type ModelAdminView,
  type ModelChangeView,
  type ModelSaveInput,
  type ModelSetting,
  type SettingField,
} from '../../../../../packages/contracts/model-settings.ts';
import type { PlayerModelId } from '../../../../../packages/contracts/player-models.ts';
import {
  GROUP_MEMBERS_MAX,
  type GroupSettings,
  type GroupSettingsView,
  groupSettingsProblem,
} from '../../../../../packages/contracts/web-groups.ts';
import {
  REVIEW_MODELS,
  REVIEW_MODEL_LABELS,
  type ReviewModelId,
  type ReviewModelSaveInput,
  type ReviewModelView,
} from '../../../../../packages/contracts/review-model.ts';
import {
  NATURAL_WRITER_WRITERS,
  WRITER_CHOICES,
  type NaturalWriterView,
  type WriterChoice,
  type WriterSettingView,
} from '../../../../../packages/contracts/web-writer.ts';
import {
  VOICE_MODEL_LABELS,
  type VoiceModelSaveResult,
  type VoiceModelView,
} from '../../../../../packages/contracts/voice-model.ts';
import { h } from '../cocreation/h.ts';
import { segmented } from './ui/segmented.ts';
import { statusBadge } from './ui/status-badge.ts';
import { hoverValue } from './ui/hover-value.ts';
import { errorLine } from './ui/error-line.ts';
import type { ConfirmInPlace } from './ui/inline-confirm.ts';
import { listRead } from './ui/list-read.ts';
import { fillStatus, pageHead } from './ui/page-head.ts';
import { priceText } from './ui/price-format.ts';
import { markDirty, unsavedText } from './ui/unsaved.ts';
import { dateText, dateTimeText } from './system-format.ts';

const FIELD_LABELS: Record<SettingField, string> = {
  enabled: '总开关',
  allowed_guest: '游客',
  allowed_registered: '注册玩家',
  allowed_invited: '受邀玩家',
  points_per_reply: '每条点数',
  voice_points: '语音加点',
};
const isSwitch = (field: SettingField) =>
  field === 'enabled' || field === 'allowed_guest' || field === 'allowed_registered' || field === 'allowed_invited';
const valueText = (field: SettingField, value: number) => (isSwitch(field) ? (value ? '开' : '关') : `${value} 点`);
/** One line of the 最近修改 list: no ids, no emails - the administrator's label, the model, the field, before → after. */
export const changeLine = (change: ModelChangeView, labels: Readonly<Record<PlayerModelId, string>>) =>
  `${dateTimeText(change.at)} · ${change.admin} · ${change.model ? `${labels[change.model]} ` : ''}${FIELD_LABELS[change.field]}：${valueText(change.field, change.from)} → ${valueText(change.field, change.to)}`;

/** Why a 群聊 save is off, by the field that is wrong. */
const GROUP_PROBLEMS: Record<keyof GroupSettings, string> = {
  priceMultiplier: '价格倍数需要是 0.1–10，最多一位小数。',
  maxSpeakers: `最多发言人数需要是 1–${GROUP_MEMBERS_MAX} 的整数。`,
  speakerWeights: '各人数权重需要是整数百分比，合计 100。',
};

type Draft = { models: ModelSetting[]; voicePoints: number };
const copy = (view: Draft): Draft => ({
  models: view.models.map((m) => ({
    model: m.model,
    enabled: m.enabled,
    guest: m.guest,
    registered: m.registered,
    invited: m.invited,
    points: m.points,
  })),
  voicePoints: view.voicePoints,
});

/** What differs between the saved table and the draft, as lines for the confirmation. */
export function describeChanges(saved: Draft, draft: Draft, labels: Readonly<Record<PlayerModelId, string>>): string[] {
  const lines: string[] = [];
  const keys = [
    ['enabled', 'enabled'],
    ['guest', 'allowed_guest'],
    ['registered', 'allowed_registered'],
    ['invited', 'allowed_invited'],
    ['points', 'points_per_reply'],
  ] as const;
  for (const next of draft.models) {
    const before = saved.models.find((m) => m.model === next.model)!;
    for (const [key, field] of keys)
      if (before[key] !== next[key]) {
        const a = Number(before[key]),
          b = Number(next[key]);
        lines.push(`${labels[next.model]} · ${FIELD_LABELS[field]}：${valueText(field, a)} → ${valueText(field, b)}`);
      }
  }
  if (saved.voicePoints !== draft.voicePoints)
    lines.push(
      `语音加点：${valueText('voice_points', saved.voicePoints)} → ${valueText('voice_points', draft.voicePoints)}`,
    );
  return lines;
}

/**
 * 系统 → 模型与价格. One table: rows are models, columns the master switch, the three tiers, points per message and the
 * environment status (未配置 = outside PLAYER_TEXT_MODELS or without its API key; 可用 otherwise), then the voice price, one
 * 保存 with a confirmation that lists the changes, and the 最近修改 list. Any administrator may read; the owner and anyone
 * holding models.manage may save (the server decides; the controls only follow `canManage`).
 */
export function modelsView(
  root: HTMLElement,
  deps: {
    load: () => Promise<ModelAdminView>;
    save: (input: ModelSaveInput) => Promise<unknown>;
    /** The review model (审核模型) switch. Absent = the page has no such section (an older server). */
    review?: { load: () => Promise<ReviewModelView>; save: (input: ReviewModelSaveInput) => Promise<unknown> };
    /** 回复写法 (owner only). Absent, or not the owner = the page draws no such card. */
    writer?: {
      load: () => Promise<WriterSettingView>;
      save: (input: { requestId: string; writer: WriterChoice }) => Promise<unknown>;
    };
    /** 自然度新版 (实验). Any administrator reads it (read-only unless the owner); absent = the page draws no such card. */
    natural?: {
      load: () => Promise<NaturalWriterView>;
      save: (input: { requestId: string; enabled: boolean }) => Promise<unknown>;
    };
    /**
     * 语音模型 (the Fish model every voice that is not set otherwise speaks with). Any administrator may read it; only the owner may
     * switch it. Absent = the page draws no such card.
     */
    voice?: {
      load: () => Promise<VoiceModelView>;
      save: (input: { requestId: string; voiceModel: 's3-pro' | 'drama-3' }) => Promise<VoiceModelSaveResult>;
    };
    /**
     * 群聊: the price multiplier, the most speakers and the weight of each count. Any administrator reads it; only the owner saves.
     * Read and drawn only while the models answer says group chat is on. Absent = the page draws no such card.
     */
    group?: {
      load: () => Promise<GroupSettingsView>;
      save: (input: GroupSettings & { requestId: string }) => Promise<unknown>;
    };
    isOwner?: () => boolean;
    /** 审核对比 (it compares review models, so it is here, not in 预演), a fold under 审核模型. Absent = no such section. */
    compare?: HTMLElement;
    run: (work: () => Promise<void>) => Promise<void>;
    /** Reads a page again as a page-open: a lost connection then names the page. */
    runLatest?: (work: () => Promise<void>) => void;
    /** 保存 opens the list of changes in place (no dialog); 确认保存 is its confirm button. */
    confirm: ConfirmInPlace;
    toast: (text: string) => void;
    newRequestId: () => string;
    disposed: () => boolean;
  },
) {
  let view: ModelAdminView | null = null;
  let draft: Draft | null = null;
  // A save whose outcome was never seen is retried under the same request id, so it can never apply twice.
  let pending: { id: string; signature: string } | null = null;
  const labels = (): Record<PlayerModelId, string> =>
    Object.fromEntries((view?.models ?? []).map((m) => [m.model, m.label])) as Record<PlayerModelId, string>;

  const banner = h('p', { class: 'admin-hint models-banner', attrs: { role: 'status' } });
  const headStatus = h('span', { class: 'head-status' });
  const confirmHost = h('div', { class: 'models-confirm' });
  const problem = h('p', { class: 'admin-hint models-problem', attrs: { role: 'alert' }, hidden: true });
  const body = h('tbody');
  const foot = h('tfoot');
  const table = h(
    'table',
    { class: 'admin-table models-table', attrs: { 'aria-label': '模型与价格' } },
    h('caption', { text: '模型与价格' }),
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        ...['模型', '总开关', '游客', '注册玩家', '受邀玩家', '每条点数', '状态', '最近修改'].map((label) =>
          h('th', { text: label, attrs: { scope: 'col' } }),
        ),
      ),
    ),
    body,
    foot,
  );
  const voiceInput = h('input', {
    attrs: {
      id: 'models-voice',
      type: 'number',
      inputmode: 'numeric',
      min: String(MODEL_LIMITS.voiceMin),
      max: String(MODEL_LIMITS.voiceMax),
      step: '1',
    },
  });
  const saveButton = h('button', {
    class: 'admin-primary',
    text: '保存',
    attrs: { type: 'button', id: 'models-save' },
  });
  const readonly = h('p', {
    class: 'admin-hint',
    attrs: { 'data-reason': 'true' },
    text: '只读：需要“模型与价格”管理权限',
    hidden: true,
  });

  // ---- 审核模型 -----------------------------------------------------------------------------------
  let reviewView: ReviewModelView | null = null;
  let reviewPending: { id: string; to: ReviewModelId } | null = null;
  const reviewHost = h('section', {
    class: 'models-card models-review',
    attrs: { 'aria-label': '审核模型' },
    hidden: true,
  });
  const reviewConfirm = h('div', { class: 'models-confirm' });
  const reviewNote = h('p', { class: 'admin-hint models-review-note', attrs: { 'data-reason': 'true' } });
  const reviewRecent = h('ul', { class: 'models-review-recent', attrs: { 'aria-label': '审核模型最近修改' } });
  let reviewSwitch: ReturnType<typeof segmented<ReviewModelId>> | null = null;
  function paintReview() {
    const r = reviewView;
    reviewHost.hidden = !r;
    if (!r) return;
    reviewSwitch = segmented<ReviewModelId>(
      '审核模型',
      REVIEW_MODELS.map((id) => ({ id, label: REVIEW_MODEL_LABELS[id] })),
      r.current,
      (to) => void chooseReview(to),
      'm',
    );
    // The page re-enables controls after every request; the lock is what keeps these off for a reader.
    for (const button of reviewSwitch.buttons.values()) {
      button.disabled = !r.canManage;
      button.dataset.locked = String(!r.canManage);
    }
    // 「只影响此后发送的消息」 is the heading's hover tip (the switch's confirm says it too); only the reason a reader cannot switch stays.
    reviewNote.hidden = r.canManage;
    reviewNote.textContent = r.canManage ? '' : '只读：需要“模型与价格”管理权限才能切换。';
    reviewRecent.replaceChildren(
      ...r.recent.map((c) =>
        h('li', {
          text: `${dateTimeText(c.at)} · ${c.admin} · 审核模型：${REVIEW_MODEL_LABELS[c.from]} → ${REVIEW_MODEL_LABELS[c.to]}`,
        }),
      ),
    );
    if (r.recent.length === 0)
      reviewRecent.append(h('li', { class: 'admin-hint', text: '尚无修改', attrs: { 'data-empty': 'true' } }));
    reviewHost.replaceChildren(
      h(
        'div',
        { class: 'models-review-head' },
        r.canManage
          ? hoverValue(h('h3', { text: '审核模型' }), '只影响此后发送的消息。')
          : h('h3', { text: '审核模型' }),
        h('span', { class: 'models-pill is-on', text: `当前：${REVIEW_MODEL_LABELS[r.current]}` }),
        reviewSwitch.root,
      ),
      reviewNote,
      reviewConfirm,
      h('h4', { text: '最近修改' }),
      reviewRecent,
    );
  }
  const reviewRead = listRead({
    content: [],
    retry: () => void loadReview().catch(() => {}),
    disposed: deps.disposed,
    rows: 1,
  });
  async function loadReview() {
    const { review } = deps;
    if (!review) return;
    if (reviewView) reviewHost.append(reviewRead.node);
    else reviewHost.replaceChildren(h('h3', { text: '审核模型' }), reviewRead.node);
    reviewHost.hidden = false;
    await reviewRead.read(review.load, (next) => {
      reviewView = next;
      // One revision for the whole page: the switch and the table quote the same one.
      if (view) view.revision = next.revision;
      paintReview();
    });
  }
  async function chooseReview(to: ReviewModelId) {
    const r = reviewView;
    if (!r || !r.canManage || !deps.review || to === r.current) return;
    await deps.run(async () => {
      const ok = await deps.confirm(
        {
          title: '确认切换审核模型',
          message: `审核模型将从 ${REVIEW_MODEL_LABELS[r.current]} 切换为 ${REVIEW_MODEL_LABELS[to]}，只影响此后发送的消息。`,
          confirmLabel: `确认切换为 ${REVIEW_MODEL_LABELS[to]}`,
        },
        reviewConfirm,
      );
      if (!ok || deps.disposed()) {
        reviewSwitch?.set(r.current);
        return;
      }
      // A switch whose outcome was never seen is retried under the same request id, so it can never apply twice.
      if (!reviewPending || reviewPending.to !== to) reviewPending = { id: deps.newRequestId(), to };
      await deps.review!.save({ requestId: reviewPending.id, expectedRevision: r.revision, reviewModel: to });
      reviewPending = null;
      deps.toast('已切换审核模型');
      // The switch bumped the page's revision; the table's own unsaved edits stay, and quote the new revision.
      await loadReview();
    });
    if (reviewView && reviewSwitch && reviewSwitch.value !== reviewView.current) reviewSwitch.set(reviewView.current);
  }

  // ---- 回复写法 (owner only) --------------------------------------------------------------------------
  const WRITER_LABELS: Record<WriterChoice, string> = { v7: '旧写法', v8: '新写法', v8p: '新+档案', v8m: '新+档案+梗' };
  let writerView: WriterSettingView | null = null;
  /** The code of a failed read of the setting. The owner sees it in the card (never a hidden card); anyone else sees no card. */
  let writerFault: string | null = null;
  let writerPending: { id: string; to: WriterChoice } | null = null;
  const writerHost = h('section', {
    class: 'models-card models-writer',
    attrs: { 'aria-label': '回复写法' },
    hidden: true,
  });
  const writerConfirm = h('div', { class: 'models-confirm' });
  let writerSwitch: ReturnType<typeof segmented<WriterChoice>> | null = null;
  const codeOf = (error: unknown) => {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' && code ? code : 'ADMIN_WRITER_UNAVAILABLE';
  };
  function paintWriter() {
    const w = writerView;
    const owner = deps.isOwner?.() === true;
    // Hidden only for anyone but the owner (or before the setting was asked for): for the owner a failed read is said in the card.
    writerHost.hidden = !owner || (!w && !writerFault);
    if (!owner) return;
    if (!w || !w.available) {
      const code = writerFault ?? (w ? 'WEB_WRITER_SCHEMA_MISMATCH' : null);
      if (!code) return;
      const retry = h('button', { class: 'admin-secondary', text: '重试', attrs: { type: 'button' } });
      retry.addEventListener('click', () => void deps.run(loadWriter));
      writerHost.replaceChildren(
        h(
          'div',
          { class: 'models-writer-head' },
          h('h3', { text: '回复写法' }),
          h('span', { class: 'models-pill', text: '没能读取' }),
          retry,
        ),
        h('p', { class: 'admin-hint models-writer-note', attrs: { role: 'alert' } }, errorLine(code)),
      );
      writerSwitch = null;
      return;
    }
    writerSwitch = segmented<WriterChoice>(
      '回复写法',
      WRITER_CHOICES.map((id) => ({ id, label: WRITER_LABELS[id] })),
      w.writer,
      (to) => void chooseWriter(to),
      'm',
    );
    writerHost.replaceChildren(
      h(
        'div',
        { class: 'models-writer-head' },
        // No explanatory line; the sentence is the heading's hover tip
        hoverValue(h('h3', { text: '回复写法' }), '只影响此后发送的消息。'),
        h('span', { class: 'models-pill is-on', text: `当前：${WRITER_LABELS[w.writer]}` }),
        writerSwitch.root,
      ),
      writerConfirm,
    );
  }
  /** Reads the setting on its own: neither the price table nor the review switch failing can keep the owner from it. */
  async function loadWriter() {
    if (!deps.writer || deps.isOwner?.() !== true) {
      writerView = null;
      writerFault = null;
      paintWriter();
      return;
    }
    try {
      const next = await deps.writer.load();
      if (deps.disposed()) return;
      writerView = next;
      writerFault = null;
    } catch (error) {
      if (deps.disposed()) return;
      writerView = null;
      writerFault = codeOf(error);
    }
    paintWriter();
  }
  async function chooseWriter(to: WriterChoice) {
    const w = writerView;
    if (!w || !deps.writer || !deps.isOwner?.() || to === w.writer) return;
    await deps.run(async () => {
      const ok = await deps.confirm(
        {
          title: '确认切换回复写法',
          message: `回复写法：「${WRITER_LABELS[w.writer]}」切换为「${WRITER_LABELS[to]}」，已在生成的回复不变。`,
          confirmLabel: `确认切换为「${WRITER_LABELS[to]}」`,
        },
        writerConfirm,
      );
      if (!ok || deps.disposed()) {
        writerSwitch?.set(w.writer);
        return;
      }
      // A switch whose outcome was never seen is retried under the same request id, so it can never apply twice.
      if (!writerPending || writerPending.to !== to) writerPending = { id: deps.newRequestId(), to };
      await deps.writer!.save({ requestId: writerPending.id, writer: to });
      writerPending = null;
      deps.toast('已切换回复写法');
      await loadWriter();
      // Whether 自然度新版 is in force depends on the writer.
      await loadNatural();
    });
    if (writerView && writerSwitch && writerSwitch.value !== writerView.writer) writerSwitch.set(writerView.writer);
  }

  // ---- 自然度新版 (实验) ------------------------------------------------------------------------------------------
  // Any administrator sees it; the switch is the owner's. It is in force only on 新+档案 and 新+档案+梗.
  const NATURAL_LABEL = '自然度新版 (实验) · 轻审核 + 新提示词布局';
  const NATURAL_TIP = '切换整条自然路径：更轻的审核，加上新的提示词布局。';
  const NATURAL_RULE = '仅「新+档案」「新+档案+梗」时生效';
  type NaturalSide = 'off' | 'on';
  let naturalView: NaturalWriterView | null = null;
  /** The code of a failed read. The owner sees it in the card; anyone else sees no card. */
  let naturalFault: string | null = null;
  let naturalPending: { id: string; to: boolean } | null = null;
  const naturalHost = h('section', {
    class: 'models-card models-natural',
    attrs: { 'aria-label': NATURAL_LABEL },
    hidden: true,
  });
  const naturalConfirm = h('div', { class: 'models-confirm' });
  let naturalSwitch: ReturnType<typeof segmented<NaturalSide>> | null = null;
  function paintNatural() {
    const n = naturalView;
    const owner = deps.isOwner?.() === true;
    naturalHost.hidden = !n && !(owner && naturalFault);
    if (!n) {
      naturalSwitch = null;
      if (!owner || !naturalFault) return;
      const retry = h('button', { class: 'admin-secondary', text: '重试', attrs: { type: 'button' } });
      retry.addEventListener('click', () => void deps.run(loadNatural));
      naturalHost.replaceChildren(
        h(
          'div',
          { class: 'models-writer-head' },
          h('h3', { text: NATURAL_LABEL }),
          h('span', { class: 'models-pill', text: '没能读取' }),
          retry,
        ),
        h('p', { class: 'admin-hint models-writer-note', attrs: { role: 'alert' } }, errorLine(naturalFault)),
      );
      return;
    }
    const inForce = n.enabled && NATURAL_WRITER_WRITERS.includes(n.writer);
    naturalSwitch = segmented<NaturalSide>(
      NATURAL_LABEL,
      [
        { id: 'off', label: '关闭' },
        { id: 'on', label: '开启' },
      ],
      n.enabled ? 'on' : 'off',
      (to) => void chooseNatural(to === 'on'),
      'm',
    );
    // The page re-enables controls after every request; the lock is what keeps these off for a reader.
    for (const button of naturalSwitch.buttons.values()) {
      button.disabled = !n.canChange;
      button.dataset.locked = String(!n.canChange);
    }
    naturalHost.replaceChildren(
      h(
        'div',
        { class: 'models-writer-head' },
        hoverValue(
          h('h3', { text: NATURAL_LABEL }),
          n.canChange ? `${NATURAL_TIP}只影响此后发送的消息。` : NATURAL_TIP,
        ),
        h('span', {
          class: `models-pill${inForce ? ' is-on' : ''}`,
          text: !n.enabled ? '关闭' : inForce ? '已生效' : '未生效',
        }),
        naturalSwitch.root,
      ),
      h('p', {
        class: 'admin-hint models-writer-note',
        text: n.canChange ? NATURAL_RULE : `只读：只有主管理员可以切换 · ${NATURAL_RULE}`,
        attrs: { 'data-reason': 'true' },
      }),
      naturalConfirm,
    );
  }
  /** Read on its own, like the writer card: neither the price table nor the other switches failing can keep it from the page. */
  async function loadNatural() {
    if (!deps.natural) {
      naturalView = null;
      naturalFault = null;
      paintNatural();
      return;
    }
    try {
      const next = await deps.natural.load();
      if (deps.disposed()) return;
      naturalView = next;
      naturalFault = null;
    } catch (error) {
      if (deps.disposed()) return;
      naturalView = null;
      naturalFault = codeOf(error);
    }
    paintNatural();
  }
  async function chooseNatural(to: boolean) {
    const n = naturalView;
    if (!n || !deps.natural || !n.canChange || to === n.enabled) return;
    await deps.run(async () => {
      const ok = await deps.confirm(
        {
          title: to ? '确认开启自然度新版' : '确认关闭自然度新版',
          message: `自然度新版 (实验)：${n.enabled ? '开启' : '关闭'} → ${to ? '开启' : '关闭'}。只影响此后发送的消息，已在生成的回复不变。`,
          confirmLabel: to ? '确认开启' : '确认关闭',
        },
        naturalConfirm,
      );
      if (!ok || deps.disposed()) {
        naturalSwitch?.set(n.enabled ? 'on' : 'off');
        return;
      }
      // A switch whose outcome was never seen is retried under the same request id, so it can never apply twice.
      if (!naturalPending || naturalPending.to !== to) naturalPending = { id: deps.newRequestId(), to };
      await deps.natural!.save({ requestId: naturalPending.id, enabled: to });
      naturalPending = null;
      deps.toast(to ? '已开启自然度新版' : '已关闭自然度新版');
      await loadNatural();
    });
    if (naturalView && naturalSwitch && naturalSwitch.value !== (naturalView.enabled ? 'on' : 'off'))
      naturalSwitch.set(naturalView.enabled ? 'on' : 'off');
  }

  // ---- 语音模型 (read by every administrator, switched by the owner) ----------------------------------------
  type VoiceId = 's3-pro' | 'drama-3';
  let voiceView: VoiceModelView | null = null;
  let voicePending: { id: string; to: VoiceId } | null = null;
  const voiceHost = h('section', {
    class: 'models-card models-voicemodel',
    attrs: { 'aria-label': '语音模型' },
    hidden: true,
  });
  const voiceConfirm = h('div', { class: 'models-confirm' });
  const voiceNote = h('p', { class: 'admin-hint models-vm-note', attrs: { 'data-reason': 'true' } });
  let voiceSwitch: ReturnType<typeof segmented<VoiceId>> | null = null;
  const voiceOptionText = (option: VoiceModelView['options'][number]) =>
    `${option.label} · ${option.microsPerByte === null ? '价格未生效' : priceText(option.microsPerByte, 'byte')}`;
  function paintVoice() {
    const v = voiceView;
    // An old database (the step has not run) or a refused read draws no card.
    voiceHost.hidden = !v || !v.available;
    if (!v || !v.available) return;
    const owner = deps.isOwner?.() === true;
    voiceSwitch = segmented<VoiceId>(
      '语音模型',
      v.options.map((option) => ({ id: option.id as VoiceId, label: voiceOptionText(option) })),
      v.current as VoiceId,
      (to) => void chooseVoice(to),
      'm',
    );
    // The page re-enables controls after every request; the lock is what keeps these off for a reader and for a model without a price.
    for (const [id, button] of voiceSwitch.buttons) {
      const option = v.options.find((candidate) => candidate.id === id)!;
      const locked = !owner || (option.microsPerByte === null && id !== v.current);
      button.disabled = locked;
      button.dataset.locked = String(locked);
    }
    voiceNote.hidden = owner;
    voiceNote.textContent = owner ? '' : '只读：仅主管理员可切换语音模型。';
    const last =
      v.changedAt === null
        ? null
        : h('p', {
            class: 'admin-hint models-vm-last',
            text: `${dateTimeText(v.changedAt)} · ${v.changedBy ?? ''}`,
            attrs: { 'aria-label': '语音模型最近修改' },
          });
    voiceHost.replaceChildren(
      h(
        'div',
        { class: 'models-vm-head' },
        hoverValue(h('h3', { text: '语音模型' }), '只影响此后的语音；已生成的语音不变。'),
        h('span', {
          class: 'models-pill is-on',
          text: `当前：${VOICE_MODEL_LABELS[v.current as VoiceId] ?? v.current}`,
        }),
        voiceSwitch.root,
      ),
      voiceNote,
      voiceConfirm,
      ...(last ? [last] : []),
    );
  }
  /** Reads the setting on its own: neither the price table nor the review switch failing can keep it from the page. */
  async function loadVoice() {
    if (!deps.voice) return;
    try {
      const next = await deps.voice.load();
      if (deps.disposed()) return;
      voiceView = next;
    } catch {
      if (deps.disposed()) return;
      voiceView = null;
    }
    paintVoice();
  }
  async function chooseVoice(to: VoiceId) {
    const v = voiceView;
    if (!v || !deps.voice || deps.isOwner?.() !== true || to === v.current) return;
    const now = v.options.find((option) => option.id === v.current)!;
    const next = v.options.find((option) => option.id === to)!;
    const prices =
      now.microsPerByte !== null && next.microsPerByte !== null
        ? `：${priceText(now.microsPerByte, 'byte')} → ${priceText(next.microsPerByte, 'byte')}`
        : '';
    await deps.run(async () => {
      const ok = await deps.confirm(
        {
          title: '确认切换语音模型',
          message: `语音模型从「${now.label}」换成「${next.label}」${prices}，只影响此后的语音。`,
          confirmLabel: `确认换成「${next.label}」`,
        },
        voiceConfirm,
      );
      if (!ok || deps.disposed()) {
        voiceSwitch?.set(v.current as VoiceId);
        return;
      }
      // A switch whose outcome was never seen is retried under the same request id, so it can never apply twice.
      if (!voicePending || voicePending.to !== to) voicePending = { id: deps.newRequestId(), to };
      const done = await deps.voice!.save({ requestId: voicePending.id, voiceModel: to });
      voicePending = null;
      deps.toast('已切换语音模型');
      if (deps.disposed()) return;
      voiceView = done;
      paintVoice();
    });
    if (voiceView && voiceSwitch && voiceSwitch.value !== voiceView.current)
      voiceSwitch.set(voiceView.current as VoiceId);
  }

  // ---- 群聊 (read by every administrator, saved by the owner) ----------------------------------------------
  let groupView: GroupSettingsView | null = null;
  /** The code of a failed read. The owner sees it in the card; with group chat off there is nothing to show. */
  let groupFault: string | null = null;
  // Weights are kept for every possible count, so lowering the maximum and raising it again loses nothing typed.
  let groupDraft: { multiplier: number; maxSpeakers: number; weights: number[] } | null = null;
  let groupPending: { id: string; signature: string } | null = null;
  let weightInputs: HTMLInputElement[] = [];
  const groupHost = h('section', {
    class: 'models-card models-group',
    attrs: { 'aria-label': '群聊' },
    hidden: true,
  });
  const groupConfirm = h('div', { class: 'models-confirm' });
  const groupProblem = h('p', { class: 'admin-hint models-problem', attrs: { role: 'alert' }, hidden: true });
  const groupNote = h('p', {
    class: 'admin-hint models-group-note',
    attrs: { 'data-reason': 'true' },
    text: '只读：仅主管理员可修改群聊设置。',
  });
  const groupPill = h('span', { class: 'models-pill is-on' });
  const groupSum = h('span', { class: 'models-group-sum' });
  const groupSave = h('button', {
    class: 'admin-secondary',
    text: '保存群聊设置',
    attrs: { type: 'button', id: 'models-group-save' },
  });
  const groupWeights = h('div', {
    class: 'models-group-weights',
    attrs: { role: 'group', 'aria-label': '各人数权重' },
  });
  const groupNumber = (label: string, min: string, max: string, step: string) =>
    h('input', {
      attrs: { type: 'number', inputmode: step === '1' ? 'numeric' : 'decimal', min, max, step, 'aria-label': label },
    });
  const multiplierInput = groupNumber('价格倍数', '0.1', '10', '0.1');
  const speakersInput = groupNumber('最多发言人数', '1', String(GROUP_MEMBERS_MAX), '1');
  const groupField = (label: string, tip: string, input: HTMLInputElement) =>
    h('label', { class: 'models-group-field' }, hoverValue(h('span', { text: label }), tip), input);
  const typed = (input: HTMLInputElement) => (input.value.trim() === '' ? Number.NaN : Number(input.value));
  const groupSettings = (): GroupSettings => ({
    priceMultiplier: groupDraft!.multiplier,
    maxSpeakers: groupDraft!.maxSpeakers,
    speakerWeights: groupDraft!.weights.slice(0, weightInputs.length),
  });
  function groupChanges(): string[] {
    const v = groupView!,
      next = groupSettings(),
      lines: string[] = [];
    if (v.priceMultiplier !== next.priceMultiplier)
      lines.push(`价格倍数：×${v.priceMultiplier} → ×${next.priceMultiplier}`);
    if (v.maxSpeakers !== next.maxSpeakers) lines.push(`最多发言人数：${v.maxSpeakers} → ${next.maxSpeakers}`);
    const before = v.speakerWeights.join(' / '),
      after = next.speakerWeights.join(' / ');
    if (before !== after) lines.push(`各人数权重：${before} → ${after}`);
    return lines;
  }
  function refreshGroup() {
    const v = groupView!,
      next = groupSettings();
    const problem = groupSettingsProblem(next);
    const dirty = groupChanges().length > 0;
    groupProblem.hidden = !dirty || !problem;
    groupProblem.textContent = problem ? GROUP_PROBLEMS[problem] : '';
    const sum = next.speakerWeights.reduce((total, weight) => total + weight, 0);
    groupSum.textContent = `合计 ${Number.isFinite(sum) ? sum : '—'}%`;
    groupSum.className = sum === 100 ? 'models-group-sum' : 'models-group-sum is-warn';
    markDirty(multiplierInput, next.priceMultiplier !== v.priceMultiplier);
    markDirty(speakersInput, next.maxSpeakers !== v.maxSpeakers);
    weightInputs.forEach((input, at) => markDirty(input, next.speakerWeights[at] !== (v.speakerWeights[at] ?? 0)));
    groupSave.hidden = !v.canChange;
    groupSave.disabled = !v.canChange || !dirty || !!problem;
    // The page re-enables controls after every request; a lock is what keeps 保存 off until something changed.
    groupSave.dataset.locked = String(groupSave.disabled);
  }
  /** One weight field per possible count, up to the maximum in the box (the saved one while the box holds no valid number). */
  function paintWeights() {
    const max = groupDraft!.maxSpeakers;
    const count = Number.isSafeInteger(max) && max >= 1 && max <= GROUP_MEMBERS_MAX ? max : groupView!.maxSpeakers;
    weightInputs = Array.from({ length: count }, (_, at) => {
      const input = groupNumber(`${at + 1} 人权重`, '0', '100', '1');
      input.value = String(groupDraft!.weights[at]);
      input.disabled = !groupView!.canChange;
      input.dataset.locked = String(input.disabled);
      input.addEventListener('input', () => {
        groupDraft!.weights[at] = typed(input);
        refreshGroup();
      });
      return input;
    });
    groupWeights.replaceChildren(
      h(
        'div',
        { class: 'models-group-title' },
        hoverValue(h('span', { text: '各人数权重（%）' }), '一轮由几个角色回复的概率，合计 100%。'),
      ),
      ...weightInputs.map((input, at) =>
        h('label', { class: 'models-group-field' }, h('span', { text: `${at + 1} 人` }), input),
      ),
      groupSum,
    );
  }
  multiplierInput.addEventListener('input', () => {
    groupDraft!.multiplier = typed(multiplierInput);
    refreshGroup();
  });
  speakersInput.addEventListener('input', () => {
    groupDraft!.maxSpeakers = typed(speakersInput);
    paintWeights();
    refreshGroup();
  });
  function paintGroup() {
    const v = groupView;
    const owner = deps.isOwner?.() === true;
    groupHost.hidden = !v && !(owner && groupFault);
    if (!v) {
      if (!owner || !groupFault) return;
      const retry = h('button', { class: 'admin-secondary', text: '重试', attrs: { type: 'button' } });
      retry.addEventListener('click', () => void deps.run(loadGroup));
      groupHost.replaceChildren(
        h(
          'div',
          { class: 'models-writer-head' },
          h('h3', { text: '群聊' }),
          h('span', { class: 'models-pill', text: '没能读取' }),
          retry,
        ),
        h('p', { class: 'admin-hint models-writer-note', attrs: { role: 'alert' } }, errorLine(groupFault)),
      );
      return;
    }
    groupPill.textContent = `当前：×${v.priceMultiplier} · 最多 ${v.maxSpeakers} 人`;
    multiplierInput.value = String(groupDraft!.multiplier);
    speakersInput.value = String(groupDraft!.maxSpeakers);
    for (const input of [multiplierInput, speakersInput]) {
      input.disabled = !v.canChange;
      input.dataset.locked = String(input.disabled);
    }
    groupNote.hidden = v.canChange;
    paintWeights();
    groupHost.replaceChildren(
      h(
        'div',
        { class: 'models-writer-head' },
        v.canChange ? hoverValue(h('h3', { text: '群聊' }), '只影响此后发送的消息。') : h('h3', { text: '群聊' }),
        groupPill,
        groupSave,
      ),
      h(
        'div',
        { class: 'models-group-fields' },
        groupField('价格倍数', '一轮按这一轮的私聊价格乘以倍数收一次；自带密钥的玩家只收语音部分。', multiplierInput),
        groupField('最多发言人数', '一轮最多几个角色回复；不超过群里能聊天的人数。', speakersInput),
        groupWeights,
      ),
      groupNote,
      groupProblem,
      groupConfirm,
    );
    refreshGroup();
  }
  async function loadGroup() {
    if (!deps.group) return;
    // The models answer says whether group chat is on. While it is off there are no settings, so nothing is asked for.
    if (!view?.groupChat) {
      groupView = null;
      groupFault = null;
      groupHost.hidden = true;
      return;
    }
    try {
      const next = await deps.group.load();
      if (deps.disposed()) return;
      groupView = next;
      groupFault = null;
      groupDraft = {
        multiplier: next.priceMultiplier,
        maxSpeakers: next.maxSpeakers,
        weights: Array.from({ length: GROUP_MEMBERS_MAX }, (_, at) => next.speakerWeights[at] ?? 0),
      };
    } catch (error) {
      if (deps.disposed()) return;
      groupView = null;
      groupDraft = null;
      // NOT_FOUND: group chat was switched off between the two reads.
      const code = codeOf(error);
      groupFault = code === 'NOT_FOUND' ? null : code;
    }
    paintGroup();
  }
  groupSave.addEventListener(
    'click',
    () =>
      void deps.run(async () => {
        if (!groupView?.canChange || !groupDraft || !deps.group) return;
        const settings = groupSettings();
        const lines = groupChanges();
        if (!lines.length || groupSettingsProblem(settings)) return;
        const ok = await deps.confirm(
          {
            title: '确认保存群聊设置',
            message: `将保存以下 ${lines.length} 项修改，只影响此后发送的消息：\n${lines.map((line) => `· ${line}`).join('\n')}`,
            confirmLabel: '确认保存',
          },
          groupConfirm,
        );
        if (!ok || deps.disposed()) return;
        // A save whose outcome was never seen is retried under the same request id, so it can never apply twice.
        const signature = JSON.stringify(settings);
        if (!groupPending || groupPending.signature !== signature)
          groupPending = { id: deps.newRequestId(), signature };
        await deps.group.save({ requestId: groupPending.id, ...settings });
        groupPending = null;
        deps.toast('已保存群聊设置');
        await loadGroup();
      }),
  );

  const list = listRead({
    content: [table],
    retry: () => (deps.runLatest ?? deps.run)(load),
    disposed: deps.disposed,
    rows: 6,
  });
  root.replaceChildren(
    pageHead('模型与价格', headStatus, saveButton),
    banner,
    confirmHost,
    readonly,
    problem,
    reviewHost,
    ...(deps.compare ? [deps.compare] : []),
    writerHost,
    naturalHost,
    h('div', { class: 'models-card' }, list.node, table),
    voiceHost,
    groupHost,
  );

  const signature = () => JSON.stringify(draft);
  const changes = () => (view && draft ? describeChanges(view, draft, labels()) : []);
  const invalid = (): string | null => {
    if (!draft) return null;
    for (const m of draft.models)
      if (!Number.isSafeInteger(m.points) || m.points < MODEL_LIMITS.pointsMin || m.points > MODEL_LIMITS.pointsMax)
        return `每条点数需要是 ${MODEL_LIMITS.pointsMin}–${MODEL_LIMITS.pointsMax} 的整数。`;
    if (
      !Number.isSafeInteger(draft.voicePoints) ||
      draft.voicePoints < MODEL_LIMITS.voiceMin ||
      draft.voicePoints > MODEL_LIMITS.voiceMax
    )
      return `语音加点需要是 ${MODEL_LIMITS.voiceMin}–${MODEL_LIMITS.voiceMax} 的整数。`;
    const empty = emptyTiers(draft.models);
    if (empty.length)
      return `${empty.map((tier) => MODEL_TIER_LABELS[tier]).join('、')}至少要保留一个已开启的模型，不能全部关闭。`;
    return null;
  };
  const refreshControls = () => {
    const manage = !!view?.canManage;
    const dirty = changes().length > 0;
    const message = dirty ? invalid() : null;
    problem.hidden = !message;
    problem.textContent = message ?? '';
    saveButton.hidden = !manage;
    saveButton.disabled = !manage || !dirty || !!message;
    // The page re-enables controls after every request; a lock is what keeps 保存 off until something changed.
    saveButton.dataset.locked = String(saveButton.disabled);
    readonly.hidden = !view || manage;
    voiceInput.disabled = !manage;
    const n = changes().length;
    // 保存 says how many changes it will save (and is off until there is one).
    saveButton.textContent = n > 0 ? `保存 ${n} 处改动` : '保存';
    const pill = h('span', {
      class: view?.featureOn ? 'models-pill is-on' : 'models-pill',
      text: `玩家选模型 · ${view?.featureOn ? '开' : '关'}`,
    });
    hoverValue(pill, 'PLAYER_MODEL_CHOICE_ENABLED');
    fillStatus(headStatus, view ? pill : null, n > 0 ? h('span', { class: 'is-warn', text: unsavedText(n) }) : null);
    // A changed value is amber until it is saved.
    if (view && draft) {
      for (const input of body.querySelectorAll<HTMLInputElement>('input[data-model]')) {
        const model = input.dataset.model!;
        const field = input.dataset.field!;
        const now = draft.models.find((m) => m.model === model);
        const before = view.models.find((m) => m.model === model);
        if (!now || !before) continue;
        const key = field as 'enabled' | 'guest' | 'registered' | 'invited' | 'points';
        markDirty(input, now[key] !== before[key]);
      }
      markDirty(voiceInput, draft.voicePoints !== view.voicePoints);
    }
  };

  /** 最近修改 of a row: the day and who; the whole line (before → after) is the hover. */
  function lastChange(change: ModelChangeView | undefined): Node {
    if (!change) return h('span', { class: 'models-at', text: '—' });
    const node = h('span', {
      class: 'models-at',
      text: `${dateText(change.at).slice(5)} · ${change.admin}`,
    });
    return hoverValue(node, changeLine(change, labels()));
  }
  function cell(label: string, ...children: Node[]) {
    return h('td', { attrs: { 'data-label': label } }, ...children);
  }
  function paint() {
    if (!view || !draft) return;
    // Only a warning that changes what the administrator should do: while the switch is off the table has no effect on players.
    // The title row carries the state (玩家选模型 · 开 / 关); the sentence stays for screen readers.
    banner.textContent = view.featureOn ? '' : '玩家选模型未开启';
    banner.hidden = true;
    body.replaceChildren();
    for (const entry of draft.models) {
      const info = view.models.find((m) => m.model === entry.model)!;
      const box = (key: 'enabled' | 'guest' | 'registered' | 'invited', label: string) => {
        const input = h('input', {
          attrs: {
            type: 'checkbox',
            'aria-label': `${info.label} · ${label}`,
            'data-model': entry.model,
            'data-field': key,
          },
        });
        input.checked = entry[key];
        input.disabled = !view!.canManage;
        input.addEventListener('change', () => {
          entry[key] = input.checked;
          refreshControls();
        });
        return cell(label, input);
      };
      const points = h('input', {
        attrs: {
          type: 'number',
          inputmode: 'numeric',
          min: String(MODEL_LIMITS.pointsMin),
          max: String(MODEL_LIMITS.pointsMax),
          step: '1',
          'aria-label': `${info.label} · 每条点数`,
          'data-model': entry.model,
          'data-field': 'points',
        },
      });
      points.value = String(entry.points);
      points.disabled = !view.canManage;
      points.addEventListener('input', () => {
        entry.points = points.value.trim() === '' ? Number.NaN : Number(points.value);
        refreshControls();
      });
      body.append(
        h(
          'tr',
          { attrs: { 'data-model': entry.model } },
          h('th', { text: info.label, attrs: { scope: 'row' } }),
          box('enabled', '总开关'),
          box('guest', '游客'),
          box('registered', '注册玩家'),
          box('invited', '受邀玩家'),
          cell('每条点数', points),
          cell('状态', info.configured ? statusBadge('可用', 'ok') : statusBadge('未配置', 'warn')),
          cell('最近修改', lastChange(view.recent.find((c) => c.model === entry.model))),
        ),
      );
    }
    voiceInput.value = String(draft.voicePoints);
    foot.replaceChildren(
      h(
        'tr',
        { class: 'models-voice' },
        h('th', { text: '语音加点', attrs: { scope: 'row' } }),
        cell(''),
        cell(''),
        cell(''),
        cell(''),
        cell('语音加点', voiceInput, h('span', { class: 'models-unit', text: '每条' })),
        cell(''),
        cell('最近修改', lastChange(view.recent.find((c) => c.field === 'voice_points'))),
      ),
    );
    refreshControls();
  }
  voiceInput.addEventListener('input', () => {
    if (!draft) return;
    draft.voicePoints = voiceInput.value.trim() === '' ? Number.NaN : Number(voiceInput.value);
    refreshControls();
  });

  async function load() {
    // The writer card is read whatever happens to the price table or the review switch: a lost connection is thrown on after.
    let lost: unknown = null;
    try {
      const read = await list.read(deps.load, (next) => {
        view = next;
        draft = copy(next);
        pending = null;
        paint();
      });
      if (read) await loadReview();
    } catch (error) {
      lost = error;
    }
    await loadWriter();
    await loadNatural();
    await loadVoice();
    await loadGroup();
    if (lost) throw lost;
  }
  saveButton.addEventListener(
    'click',
    () =>
      void deps.run(async () => {
        if (!view || !draft || !view.canManage) return;
        const lines = changes();
        if (!lines.length || invalid()) return;
        const ok = await deps.confirm(
          {
            title: '确认保存模型与价格',
            message: `将保存以下 ${lines.length} 项修改，下一条消息起生效：\n${lines.map((line) => `· ${line}`).join('\n')}`,
            confirmLabel: '确认保存',
          },
          confirmHost,
        );
        if (!ok || deps.disposed()) return;
        const sig = signature();
        if (!pending || pending.signature !== sig) pending = { id: deps.newRequestId(), signature: sig };
        await deps.save({
          requestId: pending.id,
          expectedRevision: view.revision,
          models: copy(draft).models,
          voicePoints: draft.voicePoints,
        });
        pending = null;
        deps.toast('已保存');
        await load();
      }),
  );
  return {
    opening: list.opening,
    load,
    clear() {
      list.clear();
      reviewRead.clear();
      reviewView = null;
      reviewPending = null;
      reviewHost.hidden = true;
      writerView = null;
      writerFault = null;
      writerPending = null;
      writerHost.hidden = true;
      naturalView = null;
      naturalFault = null;
      naturalPending = null;
      naturalHost.hidden = true;
      voiceView = null;
      voicePending = null;
      voiceHost.hidden = true;
      groupView = null;
      groupFault = null;
      groupDraft = null;
      groupPending = null;
      groupHost.hidden = true;
      view = null;
      draft = null;
      pending = null;
      body.replaceChildren();
      foot.replaceChildren();
    },
  };
}
