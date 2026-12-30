/**
 * PLAYER_MODEL_CHOICE_ENABLED: the model picker. A self-contained module: the page reaches it through three small
 * hooks (a menu entry, the footer line, the "answered by the backup model" note). It only exists for a signed-up player with
 * a points account; guests never see it. Prices and names come from the one table in packages/contracts/player-models.ts.
 */
import {
  PLAYER_MODELS,
  billedModel,
  type ModelChoiceInfo,
  type PlayerModelId,
} from '../../../../../packages/contracts/player-models.ts';
import { groupTurnPoints } from '../../../../../packages/contracts/web-groups.ts';
import type { ByokState } from '../../../../../packages/contracts/byok.ts';
import { byokCopy } from '../account/byok-sentences.ts';
import { openByokSheet, type ByokApi } from '../account/byok-sheet.ts';
import { h } from '../cocreation/h.ts';

export const modelCopy = {
  /** The sheet's title when opened, with the pink brain after it. */
  title: '当前大脑',
  brain: '脑子',
  /** The entry of the chat's ⋯ menu. */
  menuLabel: '切换回复模型',
  menuSub: (info: ModelChoiceInfo, group?: GroupPrice) => {
    const { label } = PLAYER_MODELS[info.selected];
    if (!info.metered) return label;
    const points = pointsOf(shownPrices(info, group), info.selected);
    return `${label} · ${group ? modelCopy.perTurn(points) : modelCopy.perMessage(points)}`;
  },
  perMessage: (points: number) => `约 ${points} 点/条`,
  /** A group's price is for the whole turn, however many members answer. */
  perTurn: (points: number) => `约 ${points} 点/轮`,
  /** a row of the sheet: the price without the "约". */
  price: (points: number) => `${points} 点/条`,
  voice: (points: number) => `语音 +${points}`,
  current: '当前',
  groupPick: '群聊推荐',
  balance: (points: number, messages: number) => `剩余 ${points} 点 · 约可聊 ${messages} 条`,
  balanceTurns: (points: number, turns: number) => `剩余 ${points} 点 · 约可聊 ${turns} 轮`,
  confirm: (label: string, points: number, voicePoints: number) =>
    `之后用 ${label} · ${points} 点/条（语音 +${voicePoints}）。`,
  confirmTurn: (label: string, points: number, voicePoints: number) =>
    `之后用 ${label} · ${modelCopy.perTurn(points)}（语音 +${voicePoints}）。`,
  /** Invited players are not charged: no prices. */
  confirmFree: (label: string) => `之后用 ${label}。`,
  confirmButton: '换',
  cancelButton: '取消',
  close: '关闭',
  /** "{chosen} 繁忙，由 {actual} 回复 · 按 {billed} 计费"; an invited player is not billed, so no billing clause. */
  backup: (chosen: PlayerModelId, actual: PlayerModelId, metered: boolean, billed?: PlayerModelId) =>
    `${PLAYER_MODELS[chosen].label} 繁忙，由 ${PLAYER_MODELS[actual].label} 回复${
      // The server names the billed model at the operation's own price version; the constant rule is only the fallback.
      metered ? ` · 按 ${PLAYER_MODELS[billed ?? billedModel(chosen, actual)].label} 计费` : ''
    }`,
  withdrawn: '之前选的模型暂时不提供了，已改用 DeepSeek',
  switched: (label: string) => `已换成 ${label}`,
  failed: '没能切换，稍后再试试',
};

/** A round chip behind each model's row: its initials on a soft gradient (the design's Models board). */
const MODEL_MARKS: Record<PlayerModelId, string> = {
  deepseek: 'DS',
  gemini: 'GE',
  xai: 'GK',
};

const pointsOf = (info: ModelChoiceInfo, id: PlayerModelId) =>
  info.models.find((entry) => entry.id === id)?.points ?? 0;

/** The model a group's screens recommend. A label only: the group keeps using the model the player chose. */
const GROUP_PICK: PlayerModelId = 'gemini';

/** Given where the prices shown are a group's; absent in a private chat. */
export interface GroupPrice {
  multiplier: number;
}
/**
 * The prices as the chat on the screen charges them. The server rounds a group turn's whole price (text and voice) up once, so the
 * voice shown is what it adds to that total.
 */
function shownPrices(info: ModelChoiceInfo, group?: GroupPrice): ModelChoiceInfo {
  if (!group) return info;
  const models = info.models.map((entry) => {
    const points = groupTurnPoints(entry.points, group.multiplier);
    return {
      ...entry,
      points,
      voicePoints: groupTurnPoints(entry.points + entry.voicePoints, group.multiplier) - points,
    };
  });
  const turn = models.find((entry) => entry.id === info.selected)!;
  const repliesLeft = info.metered ? Math.floor(info.balance / (turn.points + turn.voicePoints)) : info.repliesLeft;
  return { ...info, models, repliesLeft };
}

/** How many more replies of the chosen model the balance pays for; in a group, how many turns. */
export const repliesLeft = (info: ModelChoiceInfo, group?: GroupPrice) => shownPrices(info, group).repliesLeft;

/** The footer line while the picker is on: replaces the old "free replies" count. */
export const modelFooterNote = (info: ModelChoiceInfo, group?: GroupPrice) =>
  modelCopy[group ? 'balanceTurns' : 'balance'](info.balance, repliesLeft(info, group));

/** The entry of the chat's ⋯ menu. */
export function modelMenuItem(info: ModelChoiceInfo, open: () => void, group?: GroupPrice) {
  return {
    label: modelCopy.menuLabel,
    sub: modelCopy.menuSub(info, group),
    ...(group && info.selected === GROUP_PICK ? { subTag: modelCopy.groupPick } : {}),
    onSelect: open,
  };
}

/** The small note under a reply that a backup model wrote. Plain text; no error, no retry. Ordinary replies get none. */
export function backupNote(
  backup: {
    chosen: PlayerModelId;
    actual: PlayerModelId;
    billed?: PlayerModelId;
  },
  metered: boolean,
) {
  return h('span', {
    class: 'backup-note',
    text: modelCopy.backup(backup.chosen, backup.actual, metered, backup.billed),
  });
}

export interface ModelPickerOptions {
  info: ModelChoiceInfo;
  /** Opened from a group's chat: its prices are a group turn's. The choice is the same one as in a private chat. */
  group?: GroupPrice | undefined;
  /** The character whose replies the model writes: kept for callers; the sheet is titled 当前大脑. */
  characterName: string;
  /** The character's accent colour: the picked row is outlined in it. */
  accent?: string;
  api: {
    setModel(model: PlayerModelId): Promise<ModelChoiceInfo>;
  } & Partial<ByokApi>;
  /** The player's own keys, when BYOK is on. The key in use is listed under the normal models. */
  byok?: ByokState;
  /** Called with the new state after a successful switch. */
  onChanged(info: ModelChoiceInfo, byok?: ByokState): void;
  say?: (message: string) => void;
  mount?: HTMLElement;
}

export function openModelPicker(options: ModelPickerOptions) {
  const { api, group } = options;
  let info = options.info;
  let byok = options.byok;
  const mountPoint = options.mount ?? document.body;
  const opener = document.activeElement as HTMLElement | null;
  const title = h(
    'strong',
    { class: 'acct-title mp-title', attrs: { id: 'mp-title' } },
    h('span', { text: modelCopy.title }),
    // The pink brain is drawn by the stylesheet (a data-URI background): no markup to parse, and it works under the strict CSP.
    h('span', {
      class: 'mp-brain',
      attrs: { role: 'img', 'aria-label': modelCopy.brain },
    }),
  );
  const closeButton = h('button', {
    class: 'acct-close icon-button',
    attrs: { type: 'button', 'aria-label': modelCopy.close },
    text: '×',
  });
  const balance = h('p', {
    class: 'mp-balance',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });
  const body = h('div', { class: 'acct-body mp-body' });
  const status = h('p', {
    class: 'acct-status',
    attrs: { role: 'status', 'aria-live': 'polite' },
  });
  /** The confirm box under the rows (the rows stay, the picked one lifts). Empty while nothing is picked. */
  const confirmBox = h('div', { class: 'mp-confirm-box' });
  // The sheet is a panel that slides up over a dim that fades in; tapping the dim closes it.
  const sheet = h(
    'div',
    {
      class: 'acct-sheet mp-sheet',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'mp-title',
      },
    },
    h(
      'div',
      { class: 'mp-panel' },
      h('span', { class: 'mp-grip', attrs: { 'aria-hidden': 'true' } }),
      h('header', { class: 'acct-head' }, title, closeButton),
      h('div', { class: 'acct-body' }, balance),
      body,
      confirmBox,
      status,
    ),
  );
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet) close();
  });
  if (options.accent) sheet.style.setProperty('--accent', options.accent);
  let closed = false;
  let busy = false;
  const close = () => {
    if (closed) return;
    closed = true;
    sheet.remove();
    document.removeEventListener?.('keydown', onKey, true);
    opener?.focus?.();
  };
  function onKey(event: Event) {
    if ((event as KeyboardEvent).key === 'Escape') {
      // Escape closes the sheet, not the chat behind it.
      event.stopPropagation?.();
      close();
    }
  }

  const list = (picked?: PlayerModelId) => {
    balance.textContent = info.metered ? modelFooterNote(info, group) : '';
    balance.hidden = !info.metered;
    status.textContent = '';
    confirmBox.replaceChildren();
    body.replaceChildren(
      ...shownPrices(info, group).models.map((entry) => {
        const model = PLAYER_MODELS[entry.id];
        const selected = entry.id === info.selected && !byok?.current;
        const lifted = entry.id === picked;
        const card = h(
          'button',
          {
            class: `mp-card${selected ? ' is-current' : ''}${lifted ? ' is-picked' : ''}`,
            attrs: {
              type: 'button',
              'aria-pressed': String(selected || lifted),
              'data-model': entry.id,
            },
          },
          h('span', {
            class: 'mp-chip',
            text: MODEL_MARKS[entry.id],
            attrs: { 'aria-hidden': 'true' },
          }),
          h(
            'span',
            { class: 'mp-text' },
            h(
              'span',
              { class: 'mp-name' },
              model.label,
              selected ? h('i', { class: 'mp-tag', text: modelCopy.current }) : null,
            ),
            h(
              'span',
              { class: 'mp-speed' },
              model.speed,
              group && entry.id === GROUP_PICK ? h('i', { class: 'mp-group-tag', text: modelCopy.groupPick }) : null,
            ),
          ),
          info.metered
            ? h(
                'span',
                { class: 'mp-prices' },
                h('b', { text: group ? modelCopy.perTurn(entry.points) : modelCopy.price(entry.points) }),
                h('b', { text: modelCopy.voice(entry.voicePoints) }),
              )
            : null,
        );
        card.addEventListener('click', () => {
          if (!selected && !busy) confirm(entry.id);
        });
        return card;
      }),
      ...byokGroups(),
    );
  };

  /**
   * 我的 Key: one group per saved key. The key in use shows its model, "文字 不扣点" (the text is paid by the player's own provider
   * account) and the normal voice price; 换其他模型 opens the key's model list. A key that is 不可用 is grey and cannot be picked.
   */
  const byokGroups = () => {
    if (!byok || !api.byokSelect) return [];
    const state = byok;
    const voice = info.models[0]?.voicePoints ?? null;
    const reopen = (keyId?: string) =>
      openByokSheet({
        byok: state,
        api: api as ByokApi,
        ...(keyId ? { keyId } : {}),
        ...(options.accent ? { accent: options.accent } : {}),
        ...(options.say ? { say: options.say } : {}),
        onChanged: (next, choice) => {
          byok = next;
          if (choice) info = choice;
          options.onChanged(info, next);
          list();
        },
      });
    const groups = state.keys.map((key) => {
      const bad = key.status === 'bad';
      const inUse = state.current?.keyId === key.id ? state.current.model : null;
      const more = h('button', {
        class: 'mp-card byok-more',
        attrs: { type: 'button', 'data-key': key.id },
      });
      more.append(
        h('span', { class: 'mp-name', text: inUse || key.selected ? byokCopy.moreModels : byokCopy.noModel }),
        h('b', { text: '›' }),
      );
      more.addEventListener('click', () => reopen(key.id));
      return h(
        'div',
        { class: `byok-group-card${bad ? ' is-bad' : ''}`, attrs: { 'data-key': key.id } },
        h(
          'div',
          { class: 'byok-group-head' },
          h('span', { text: byokCopy.mine(key.label) }),
          bad ? h('i', { class: 'byok-state is-bad', text: byokCopy.bad }) : null,
          h('span', { class: 'byok-last4', text: `•••• ${key.last4}` }),
        ),
        ...(inUse && !bad
          ? [
              h(
                'div',
                { class: 'mp-card is-current byok-current', attrs: { 'data-model': inUse } },
                h('span', { class: 'mp-name' }, inUse, h('i', { class: 'mp-tag', text: modelCopy.current })),
                h(
                  'span',
                  { class: 'mp-prices' },
                  h('b', { class: 'is-free', text: byokCopy.free }),
                  info.metered && voice !== null
                    ? h('b', {
                        text: group
                          ? byokCopy.voiceTurn(groupTurnPoints(voice, group.multiplier))
                          : byokCopy.voice(voice),
                      })
                    : null,
                ),
              ),
            ]
          : []),
        ...(bad ? [] : [more]),
      );
    });
    const entry = h('button', {
      class: 'acct-link byok-entry',
      attrs: { type: 'button' },
      text: state.keys.length ? byokCopy.menu : `${byokCopy.entry} ›`,
    });
    entry.addEventListener('click', () => reopen());
    return [...groups, entry];
  };

  const confirm = (id: PlayerModelId) => {
    const entry = shownPrices(info, group).models.find((item) => item.id === id)!;
    list(id);
    const sure = h('button', {
      class: 'acct-primary mp-sure',
      attrs: { type: 'button' },
      text: modelCopy.confirmButton,
    });
    const back = h('button', {
      class: 'acct-link mp-back',
      attrs: { type: 'button' },
      text: modelCopy.cancelButton,
    });
    back.addEventListener('click', () => list());
    sure.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      sure.disabled = true;
      try {
        info = await api.setModel(id);
        // Choosing a normal model ends the use of a player's own key (the server clears it the same way).
        if (byok) byok = { ...byok, current: null };
        options.onChanged(info, byok);
        options.say?.(modelCopy.switched(PLAYER_MODELS[id].label));
        close();
      } catch {
        status.textContent = modelCopy.failed;
        sure.disabled = false;
      } finally {
        busy = false;
      }
    });
    confirmBox.replaceChildren(
      h('p', {
        class: 'acct-intro mp-confirm',
        text: info.metered
          ? modelCopy[group ? 'confirmTurn' : 'confirm'](PLAYER_MODELS[id].label, entry.points, entry.voicePoints)
          : modelCopy.confirmFree(PLAYER_MODELS[id].label),
        attrs: { role: 'status' },
      }),
      h('div', { class: 'acct-links' }, back, sure),
    );
    sure.focus?.();
  };

  closeButton.addEventListener('click', close);
  document.addEventListener?.('keydown', onKey, true);
  list();
  mountPoint.append(sheet);
  (body.querySelector('.mp-card.is-current') as HTMLElement | null)?.focus?.();
  return { close, element: sheet };
}
