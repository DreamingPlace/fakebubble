/**
 * Part 63: the key screen (我的 Key). A signed-up player enters a provider key, sees it saved with its last four characters,
 * sees 不可用 with a plain reason, lists every model the key can use and picks one, or deletes the key at once.
 *
 * The key is typed into one input and sent once; it is never kept in a variable that outlives the save, never written to the
 * page's storage, and never shown again: the server only ever answers with the last four characters. The only explanatory text on
 * this screen is the one terms line.
 */
import type { ByokKeyView, ByokState } from '../../../../../packages/contracts/byok.ts';
import type { ModelChoiceInfo } from '../../../../../packages/contracts/player-models.ts';
import type { ByokSaved } from '../../services/provider-api.ts';
import { h } from '../cocreation/h.ts';
import { BYOK_REASON_SENTENCES, byokCopy, byokSaveSentence } from './byok-sentences.ts';

export interface ByokApi {
  byokSave(provider: string, key: string): Promise<{ result: ByokSaved; byok: ByokState }>;
  byokRecheck(keyId: string): Promise<{ result: ByokSaved; byok: ByokState }>;
  byokRemove(keyId: string): Promise<ByokState>;
  byokSelect(keyId: string, model: string): Promise<{ byok: ByokState; modelChoice?: ModelChoiceInfo }>;
}
export interface ByokSheetOptions {
  byok: ByokState;
  api: ByokApi;
  /** Open on one key's model list (from the model picker's 全部模型). */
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
  let view: { kind: 'list' } | { kind: 'add'; provider: string | null } | { kind: 'models'; keyId: string } =
    options.keyId ? { kind: 'models', keyId: options.keyId } : { kind: 'list' };
  let removing: string | null = null;
  /** The entry form survives a re-render: the provider picked and the line a refused key left (never the key). */
  let addProvider: string | null = null;
  let addError = '';
  let busy = false;
  let closed = false;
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
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'byok-title',
      },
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
  const note = h('p', { class: 'byok-terms', text: byokCopy.terms });
  const keyOf = (id: string) => state.keys.find((k) => k.id === id);

  /** A saved key: its chip, name, state and last four; the models below it (the chosen one first). */
  const keyBlock = (key: ByokKeyView) => {
    const current = state.current?.keyId === key.id ? state.current.model : null;
    const head = h(
      'div',
      { class: 'byok-key' },
      byokChip(key.mark),
      h('span', { class: 'mp-name', text: key.label }),
      h('i', {
        class: `byok-state ${key.status === 'ok' ? 'is-ok' : 'is-bad'}`,
        text: key.status === 'ok' ? byokCopy.ok : byokCopy.bad,
      }),
      h('span', { class: 'byok-last4', text: `•••• ${key.last4}` }),
    );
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
    const card = h('div', { class: `byok-card${key.status === 'bad' ? ' is-bad' : ''}` }, head);
    if (key.status === 'bad') {
      card.append(
        h('p', {
          class: 'byok-reason',
          text: key.reason ? BYOK_REASON_SENTENCES[key.reason] : BYOK_REASON_SENTENCES.unreachable,
          attrs: { role: 'alert' },
        }),
        h(
          'div',
          { class: 'acct-links' },
          button(byokCopy.replace, 'acct-link', () => {
            addError = '';
            addProvider = key.provider;
            view = { kind: 'add', provider: key.provider };
            render();
          }),
          button(byokCopy.remove, 'acct-link byok-remove', () => {
            removing = key.id;
            render();
          }),
        ),
      );
      return card;
    }
    const first = [current ?? key.selected, ...key.models]
      .filter((m, i, all): m is string => !!m && all.indexOf(m) === i)
      .slice(0, 3);
    card.append(
      h(
        'div',
        { class: 'byok-models' },
        ...first.map((model) =>
          button(
            model,
            `byok-model${model === current ? ' is-current' : ''}`,
            () =>
              void run(async () => {
                const answer = await api.byokSelect(key.id, model);
                apply(answer.byok, answer.modelChoice);
                options.say?.(byokCopy.switched(model));
              }),
          ),
        ),
      ),
      h(
        'div',
        { class: 'acct-links' },
        button(byokCopy.allModels(key.models.length), 'acct-link', () => {
          view = { kind: 'models', keyId: key.id };
          render();
        }),
        button(byokCopy.remove, 'acct-link byok-remove', () => {
          removing = key.id;
          render();
        }),
      ),
    );
    return card;
  };

  const listView = () => {
    titleText.textContent = byokCopy.title;
    body.replaceChildren(
      ...(state.keys.length
        ? [h('p', { class: 'byok-group', text: byokCopy.saved }), ...state.keys.map(keyBlock)]
        : []),
      ...(state.keys.length
        ? [h('p', { class: 'byok-group', text: byokCopy.addAnother }), ...state.providers.map((p) => providerRow(p))]
        : []),
      ...(state.keys.length ? [] : [addView(null, true)]),
      note,
    );
  };
  const providerRow = (p: ByokState['providers'][number]) => {
    const row = h(
      'button',
      {
        class: 'mp-card byok-provider',
        attrs: { type: 'button', 'data-provider': p.id },
      },
      byokChip(p.mark),
      h('span', { class: 'mp-text' }, h('span', { class: 'mp-name', text: p.label })),
      h('b', { class: 'byok-add', text: byokCopy.add }),
    );
    row.addEventListener('click', () => {
      addError = '';
      addProvider = p.id;
      view = { kind: 'add', provider: p.id };
      render();
    });
    return row;
  };

  /** The entry form: the provider chips and one key box. `inline` is the first-time screen (no back link). */
  const addView = (provider: string | null, inline = false) => {
    let picked = addProvider ?? provider ?? state.providers[0]?.id ?? '';
    const chips = h('div', {
      class: 'byok-chips',
      attrs: { role: 'radiogroup', 'aria-label': byokCopy.provider },
    });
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
    const status = h('p', {
      class: 'byok-error',
      text: addError,
      attrs: { role: 'alert' },
    });
    const go = h('button', {
      class: 'acct-primary',
      attrs: { type: 'button' },
      text: byokCopy.save,
    });
    const paint = () =>
      chips.replaceChildren(
        ...state.providers.map((p) => {
          const chip = h(
            'button',
            {
              class: `byok-chip${p.id === picked ? ' is-picked' : ''}`,
              attrs: {
                type: 'button',
                role: 'radio',
                'aria-checked': String(p.id === picked),
                'data-provider': p.id,
              },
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
      try {
        const answer = await api.byokSave(picked, value);
        // The box is emptied before anything else happens: the key is no longer needed.
        input.value = '';
        if (answer.result.ok) {
          apply(answer.byok);
          addProvider = null;
          view = { kind: 'models', keyId: answer.result.keyId };
        } else {
          addError = `✕ ${byokSaveSentence(answer.result.reason)}`;
        }
      } catch {
        input.value = '';
        addError = `✕ ${byokCopy.failed}`;
      } finally {
        busy = false;
        sheet.removeAttribute('aria-busy');
      }
      render();
    });
    const form = h(
      'div',
      { class: 'byok-form' },
      h('p', { class: 'byok-group', text: byokCopy.provider }),
      chips,
      input,
      status,
      go,
    );
    if (!inline) {
      titleText.textContent = byokCopy.title;
      body.replaceChildren(form, note);
    }
    return form;
  };

  /** Every model the key lists, with a search box and 刷新. A tap picks that model for the next reply. */
  const modelsView = (keyId: string) => {
    const key = keyOf(keyId);
    if (!key) {
      view = { kind: 'list' };
      return listView();
    }
    titleText.textContent = byokCopy.mine(key.label);
    const search = h('input', {
      class: 'acct-input byok-search',
      attrs: {
        type: 'search',
        placeholder: byokCopy.search,
        'aria-label': byokCopy.search,
        autocomplete: 'off',
      },
    });
    const refresh = h('button', {
      class: 'acct-link byok-refresh',
      attrs: { type: 'button' },
      text: byokCopy.refresh,
    });
    const count = h('p', {
      class: 'byok-count',
      text: byokCopy.count(key.models.length),
    });
    const rows = h('div', { class: 'byok-list' });
    const current = state.current?.keyId === key.id ? state.current.model : null;
    const paint = () => {
      const q = search.value.trim().toLowerCase();
      rows.replaceChildren(
        ...key.models
          .filter((m) => !q || m.toLowerCase().includes(q))
          .map((model) =>
            button(
              model,
              `byok-model is-row${model === current ? ' is-current' : ''}`,
              () =>
                void run(async () => {
                  const answer = await api.byokSelect(key.id, model);
                  apply(answer.byok, answer.modelChoice);
                  options.say?.(byokCopy.switched(model));
                  close();
                }),
            ),
          ),
      );
    };
    search.addEventListener('input', paint);
    refresh.addEventListener(
      'click',
      () =>
        void run(async () => {
          refresh.textContent = byokCopy.refreshing;
          const answer = await api.byokRecheck(key.id);
          apply(answer.byok);
        }),
    );
    paint();
    body.replaceChildren(
      h('div', { class: 'byok-bar' }, search, refresh),
      count,
      rows,
      h(
        'div',
        { class: 'acct-links' },
        button(options.keyId ? byokCopy.done : byokCopy.back, 'acct-primary', () =>
          options.keyId ? close() : ((view = { kind: 'list' }), render()),
        ),
      ),
    );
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
    if (view.kind === 'models') modelsView(view.keyId);
    else if (view.kind === 'add') addView(view.provider);
    else listView();
  }
  render();
  (options.mount ?? document.body).append(sheet);
  return { close, element: sheet };
}
