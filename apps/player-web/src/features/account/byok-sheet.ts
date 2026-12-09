/**
 * The key screen (我的 Key). A signed-up player enters a provider key, picks one of the models that key lists, sees the key with its
 * last four characters and the model in use, sees 不可用 with a plain reason, or deletes the key at once.
 *
 * The key is typed into one input and sent once; it is never kept in a variable that outlives the save, never written to the
 * page's storage, and never shown again: the server only ever answers with the last four characters. The model list is read from
 * the provider each time it is shown; the page holds it only while the list is open. The only explanatory text on this screen is
 * the one terms line.
 */
import type { ByokKeyView, ByokState } from '../../../../../packages/contracts/byok.ts';
import type { ModelChoiceInfo } from '../../../../../packages/contracts/player-models.ts';
import type { ByokSaved } from '../../services/provider-api.ts';
import type { ByokModelsResult } from '../../../../../packages/contracts/byok.ts';
import { h } from '../cocreation/h.ts';
import { BYOK_REASON_SENTENCES, byokCopy, byokSaveSentence } from './byok-sentences.ts';

type ListedModel = { id: string; name: string };
export interface ByokApi {
  byokSave(provider: string, key: string): Promise<{ result: ByokSaved; byok: ByokState }>;
  byokModels(keyId: string): Promise<{ result: ByokModelsResult; byok: ByokState }>;
  byokRemove(keyId: string): Promise<ByokState>;
  byokSelect(
    keyId: string,
    model: string,
  ): Promise<{
    result: { ok: true } | { ok: false; reason: string };
    byok: ByokState;
    modelChoice?: ModelChoiceInfo;
  }>;
}
export interface ByokSheetOptions {
  byok: ByokState;
  api: ByokApi;
  /** Open on one key's model list (from the model picker's 换其他模型). */
  keyId?: string;
  accent?: string;
  onChanged(byok: ByokState, modelChoice?: ModelChoiceInfo): void;
  say?: (message: string) => void;
  mount?: HTMLElement;
}

/** The chip behind a provider: its mark on a soft round. */
export const byokChip = (mark: string) => h('span', { class: 'mp-chip', text: mark, attrs: { 'aria-hidden': 'true' } });

export function openByokSheet(options: ByokSheetOptions) {
  const { api } = options;
  let state = options.byok;
  let view: { kind: 'list' } | { kind: 'add' } | { kind: 'models'; keyId: string; fresh: ListedModel[] | null } =
    options.keyId ? { kind: 'models', keyId: options.keyId, fresh: null } : { kind: 'list' };
  let removing: string | null = null;
  /** The entry form survives a re-render: the provider picked and the line a refused key left (never the key). */
  let addProvider: string | null = null;
  let addError = '';
  let busy = false;
  let closed = false;
  /** Where the model list was opened from: the picker closes the sheet after a choice, the key list comes back to itself. */
  const fromPicker = !!options.keyId;
  const opener = document.activeElement as HTMLElement | null;

  const titleText = h('span');
  const closeButton = h('button', {
    class: 'acct-close icon-button',
    attrs: { type: 'button', 'aria-label': byokCopy.close },
    text: '×',
  });
  const body = h('div', { class: 'acct-body mp-body byok-body' });
  const sheet = h(
    'div',
    {
      class: 'acct-sheet mp-sheet byok-sheet',
      attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'byok-title' },
    },
    h(
      'div',
      { class: 'mp-panel' },
      h('span', { class: 'mp-grip', attrs: { 'aria-hidden': 'true' } }),
      h(
        'header',
        { class: 'acct-head' },
        h('strong', { class: 'acct-title mp-title', attrs: { id: 'byok-title' } }, titleText),
        closeButton,
      ),
      body,
    ),
  );
  if (options.accent) sheet.style.setProperty('--accent', options.accent);
  const close = () => {
    if (closed) return;
    closed = true;
    sheet.remove();
    document.removeEventListener?.('keydown', onKey, true);
    opener?.focus?.();
  };
  function onKey(event: Event) {
    if ((event as KeyboardEvent).key !== 'Escape') return;
    event.stopPropagation?.();
    close();
  }
  sheet.addEventListener('click', (event) => {
    if (event.target === sheet) close();
  });
  closeButton.addEventListener('click', close);
  document.addEventListener?.('keydown', onKey, true);

  const apply = (next: ByokState, modelChoice?: ModelChoiceInfo) => {
    state = next;
    options.onChanged(next, modelChoice);
  };
  const button = (text: string, cls: string, onClick: () => void) => {
    const node = h('button', { class: cls, attrs: { type: 'button' }, text });
    node.addEventListener('click', onClick);
    return node;
  };
  const note = () => h('p', { class: 'byok-terms', text: byokCopy.terms });
  const keyOf = (id: string) => state.keys.find((k) => k.id === id);
  const goList = () => {
    view = { kind: 'list' };
    render();
  };
  const openModels = (keyId: string, fresh: ListedModel[] | null = null) => {
    view = { kind: 'models', keyId, fresh };
    render();
  };
  const openAdd = (provider: string | null) => {
    addError = '';
    addProvider = provider;
    view = { kind: 'add' };
    render();
  };

  /** The state pill of a key: 可用, 不可用, or 模型不可用 (the key is fine, the chosen model refused the request). */
  const pill = (key: ByokKeyView) =>
    key.status === 'bad'
      ? h('i', { class: 'byok-state is-bad', text: byokCopy.bad })
      : key.selectedRefused
        ? h('i', { class: 'byok-state is-bad', text: byokCopy.modelBad })
        : h('i', { class: 'byok-state is-ok', text: byokCopy.ok });

  /** A saved key: chip, name, state, last four; the model in use with 换模型; or the plain reason with 重新检测 / 删除. */
  const keyBlock = (key: ByokKeyView) => {
    const head = h(
      'div',
      { class: 'byok-key' },
      byokChip(key.mark),
      h('span', { class: 'mp-name', text: key.label }),
      pill(key),
    );
    const last4 = h('p', { class: 'byok-last4', text: `•••• ${key.last4}` });
    const removeLink = button(byokCopy.remove, 'acct-link byok-remove', () => {
      removing = key.id;
      render();
    });
    if (removing === key.id) {
      return h(
        'div',
        { class: 'byok-card' },
        head,
        h('strong', { class: 'byok-ask', text: byokCopy.removeAsk }),
        h(
          'div',
          { class: 'acct-links' },
          button(byokCopy.cancel, 'acct-link', () => {
            removing = null;
            render();
          }),
          button(
            byokCopy.remove,
            'acct-primary byok-danger',
            () =>
              void run(async () => {
                apply(await api.byokRemove(key.id));
                removing = null;
                view = { kind: 'list' };
              }),
          ),
        ),
      );
    }
    if (key.status === 'bad') {
      return h(
        'div',
        { class: 'byok-card is-bad' },
        head,
        last4,
        h('p', {
          class: 'byok-reason',
          text: key.reason ? BYOK_REASON_SENTENCES[key.reason] : BYOK_REASON_SENTENCES.unreachable,
          attrs: { role: 'alert' },
        }),
        h(
          'div',
          { class: 'byok-actions' },
          button(
            byokCopy.recheck,
            'acct-link',
            () =>
              void run(async () => {
                apply((await api.byokModels(key.id)).byok);
              }),
          ),
          removeLink,
        ),
      );
    }
    const refused = key.selectedRefused && key.selected;
    const model = h(
      'button',
      {
        class: `byok-model-row${refused ? ' is-bad' : ''}`,
        attrs: { type: 'button', 'data-key': key.id },
      },
      h('span', { class: 'byok-model-id', text: key.selected ?? byokCopy.noModel }),
      h('b', { text: `${byokCopy.changeModel} ›` }),
    );
    model.addEventListener('click', () => openModels(key.id));
    return h(
      'div',
      { class: `byok-card${refused ? ' is-bad' : ''}` },
      head,
      last4,
      model,
      refused ? h('p', { class: 'byok-reason', text: BYOK_REASON_SENTENCES.model, attrs: { role: 'alert' } }) : null,
      h('div', { class: 'byok-actions' }, removeLink),
    );
  };

  const providerRow = (p: ByokState['providers'][number]) =>
    h(
      'button',
      { class: 'mp-card byok-provider', attrs: { type: 'button', 'data-provider': p.id } },
      byokChip(p.mark),
      h('span', { class: 'mp-text' }, h('span', { class: 'mp-name', text: p.label })),
      h('b', { class: 'byok-add', text: byokCopy.add }),
    );
  const listView = () => {
    titleText.textContent = byokCopy.title;
    if (!state.keys.length) return openAdd(addProvider);
    const rows = state.providers.map((p) => {
      const row = providerRow(p);
      row.addEventListener('click', () => openAdd(p.id));
      return row;
    });
    body.replaceChildren(
      h('p', { class: 'byok-group', text: byokCopy.saved }),
      ...state.keys.map(keyBlock),
      h('p', { class: 'byok-group', text: byokCopy.addAnother }),
      ...rows,
      note(),
    );
  };

  /** The entry form: the provider chips and one key box. A key that tests well is saved and its models are listed at once. */
  const addView = () => {
    titleText.textContent = byokCopy.title;
    let picked = addProvider ?? state.providers[0]?.id ?? '';
    const chips = h('div', { class: 'byok-chips', attrs: { role: 'radiogroup', 'aria-label': byokCopy.provider } });
    const input = h('input', {
      class: 'acct-input byok-input',
      attrs: {
        type: 'password',
        autocomplete: 'off',
        autocapitalize: 'off',
        spellcheck: 'false',
        placeholder: byokCopy.keyPlaceholder,
        'aria-label': byokCopy.keyLabel,
        'data-byok-key': '1',
      },
    });
    const status = h('p', { class: 'byok-error', text: addError, attrs: { role: 'alert' } });
    const go = h('button', { class: 'acct-primary', attrs: { type: 'button' }, text: byokCopy.save });
    const paint = () =>
      chips.replaceChildren(
        ...state.providers.map((p) => {
          const chip = h(
            'button',
            {
              class: `byok-chip${p.id === picked ? ' is-picked' : ''}`,
              attrs: { type: 'button', role: 'radio', 'aria-checked': String(p.id === picked), 'data-provider': p.id },
            },
            byokChip(p.mark),
            h('span', { text: p.label }),
          );
          chip.addEventListener('click', () => {
            picked = p.id;
            addProvider = p.id;
            paint();
          });
          return chip;
        }),
      );
    paint();
    go.addEventListener('click', async () => {
      const value = input.value.trim();
      if (busy || !value || !picked) return;
      busy = true;
      go.disabled = true;
      input.disabled = true;
      go.textContent = byokCopy.testing;
      sheet.setAttribute('aria-busy', 'true');
      addError = '';
      status.textContent = '';
      let next: ListedModel[] | null = null;
      let keyId = '';
      try {
        const answer = await api.byokSave(picked, value);
        // The box is emptied before anything else happens: the key is no longer needed.
        input.value = '';
        if (answer.result.ok) {
          apply(answer.byok);
          addProvider = null;
          keyId = answer.result.keyId;
          next = answer.result.models;
        } else addError = `✕ ${byokSaveSentence(answer.result.reason)}`;
      } catch {
        input.value = '';
        addError = `✕ ${byokCopy.failed}`;
      } finally {
        busy = false;
        sheet.removeAttribute('aria-busy');
      }
      // An answer replayed from an earlier request carries no list: the list is then read from the provider.
      if (next) openModels(keyId, next.length ? next : null);
      else render();
    });
    body.replaceChildren(
      h('div', { class: 'byok-form' }, h('p', { class: 'byok-group', text: byokCopy.provider }), chips),
      h('p', { class: 'byok-group', text: byokCopy.keyLabel }),
      input,
      status,
      note(),
      h('div', { class: 'byok-foot' }, state.keys.length ? button(byokCopy.back, 'acct-link', goList) : null, go),
    );
  };

  /**
   * Every chat model the key lists, with a search box and 刷新. The list comes from the provider (the answer of the save, or a
   * fresh read when opened later) and is held only while this view is open. A tap picks that model for the next reply.
   */
  const modelsView = (keyId: string, fresh: ListedModel[] | null) => {
    const key = keyOf(keyId);
    if (!key) return goList();
    titleText.textContent = fromPicker || !fresh ? byokCopy.changeTitle : byokCopy.pickTitle;
    let models: ListedModel[] | null = fresh;
    let failure = '';
    const current = () => keyOf(keyId)?.selected ?? null;
    const search = h('input', {
      class: 'acct-input byok-search',
      attrs: { type: 'search', placeholder: byokCopy.search, 'aria-label': byokCopy.search, autocomplete: 'off' },
    });
    const refresh = button(byokCopy.refresh, 'acct-link byok-refresh', () => void load());
    const count = h('p', { class: 'byok-count' });
    const rows = h('div', { class: 'byok-list', attrs: { role: 'radiogroup' } });
    const paint = () => {
      refresh.textContent = byokCopy.refresh;
      if (models === null) {
        count.textContent = failure || byokCopy.loading;
        count.classList.toggle('is-error', !!failure);
        rows.replaceChildren();
        return;
      }
      count.textContent = byokCopy.count(models.length);
      count.classList.remove('is-error');
      const q = search.value.trim().toLowerCase();
      const shown = models.filter((m) => !q || m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q));
      rows.replaceChildren(
        ...(shown.length
          ? shown.map((m) => {
              const picked = m.id === current();
              const row = h(
                'button',
                {
                  class: `byok-row${picked ? ' is-picked' : ''}`,
                  attrs: { type: 'button', role: 'radio', 'aria-checked': String(picked), 'data-model': m.id },
                },
                h(
                  'span',
                  { class: 'byok-row-text' },
                  m.name !== m.id ? h('span', { class: 'byok-row-name', text: m.name }) : null,
                  h('span', { class: 'byok-row-id', text: m.id }),
                ),
                h('i', { class: 'byok-radio', attrs: { 'aria-hidden': 'true' } }),
              );
              row.addEventListener('click', () => {
                if (!picked) void choose(m.id);
              });
              return row;
            })
          : [h('p', { class: 'byok-count', text: byokCopy.noMatch })]),
      );
    };
    async function load() {
      if (busy) return;
      busy = true;
      refresh.textContent = byokCopy.refreshing;
      try {
        const answer = await api.byokModels(keyId);
        apply(answer.byok);
        if (answer.result.ok) {
          models = answer.result.models;
          failure = '';
        } else {
          models = null;
          failure = `✕ ${BYOK_REASON_SENTENCES[answer.result.reason as keyof typeof BYOK_REASON_SENTENCES] ?? byokCopy.failed}`;
        }
      } catch {
        models = null;
        failure = `✕ ${byokCopy.failed}`;
      } finally {
        busy = false;
      }
      if (!closed) paint();
    }
    async function choose(model: string) {
      if (busy) return;
      busy = true;
      try {
        const answer = await api.byokSelect(keyId, model);
        apply(answer.byok, answer.modelChoice);
        if (answer.result.ok) {
          options.say?.(byokCopy.switched(model));
          if (fromPicker) return close();
        } else {
          failure = `✕ ${BYOK_REASON_SENTENCES[answer.result.reason as keyof typeof BYOK_REASON_SENTENCES] ?? byokCopy.failed}`;
          models = null;
        }
      } catch {
        options.say?.(byokCopy.failed);
      } finally {
        busy = false;
      }
      if (!closed) paint();
    }
    search.addEventListener('input', paint);
    const saved = h('p', { class: 'byok-saved', text: `✓ ${byokCopy.saved} •••• ${key.last4}` });
    body.replaceChildren(
      ...(fresh && !fromPicker ? [saved] : []),
      h('div', { class: 'byok-bar' }, search, refresh),
      count,
      rows,
      h('div', { class: 'byok-foot' }, fromPicker ? null : button(byokCopy.done, 'acct-primary', goList)),
    );
    paint();
    if (models === null) void load();
  };

  /** One action at a time; a failure shows one plain line and changes nothing. */
  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    try {
      await action();
    } catch {
      options.say?.(byokCopy.failed);
    } finally {
      busy = false;
    }
    if (!closed) render();
  }
  function render() {
    if (closed) return;
    if (view.kind === 'models') modelsView(view.keyId, view.fresh);
    else if (view.kind === 'add') addView();
    else listView();
  }
  render();
  (options.mount ?? document.body).append(sheet);
  return { close, element: sheet };
}
