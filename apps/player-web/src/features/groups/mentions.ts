/**
 * The @ of a group bubble: which members a text names, and the list above the composer while a name is being typed. A mention is
 * the name in the text after an @; the server is told the ids.
 */
import { isImeKey } from '../chat/composer-keys.ts';
import { h } from '../cocreation/h.ts';
import { groupCopy } from './copy.ts';
import { avatar, type Member } from './faces.ts';
import { icon } from './seats.ts';

type Named = Pick<Member, 'characterId' | 'name'>;

/** Each "@name" of a text, in order. Where one name begins another, the longest one is meant. */
export function mentionSpans(text: string, members: readonly Named[]) {
  const names = members.filter((member) => member.name).sort((a, b) => b.name.length - a.name.length);
  const spans: { at: number; end: number; characterId: string }[] = [];
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    const member = names.find((entry) => text.startsWith(entry.name, at + 1));
    if (member) spans.push({ at, end: at + 1 + member.name.length, characterId: member.characterId });
  }
  return spans;
}

export const mentionsIn = (text: string, members: readonly Named[]) => [
  ...new Set(mentionSpans(text, members).map((span) => span.characterId)),
];

/** The text of a bubble with each "@name" set in bold. */
export function mentionNodes(text: string, members: readonly Named[]): Node[] {
  const nodes: Node[] = [];
  let from = 0;
  for (const { at, end } of mentionSpans(text, members)) {
    if (at > from) nodes.push(document.createTextNode(text.slice(from, at)));
    nodes.push(h('b', { class: 'mention', text: text.slice(at, end) }));
    from = end;
  }
  if (from < text.length) nodes.push(document.createTextNode(text.slice(from)));
  return nodes;
}

/**
 * The list of members above the composer. It opens while an @ is being typed (or by the @ button), narrows with the letters after
 * it, and writes the picked name. An offline member is grey and cannot be picked; a name is written once.
 */
export function mountMentionPicker(options: {
  composer: HTMLElement;
  field: HTMLTextAreaElement;
  button: HTMLElement;
  members: () => readonly Member[];
  /** The field's text was changed by the picker. */
  changed: () => void;
  /** The list is about to take the place above the composer. */
  opened: () => void;
}) {
  const { composer, field, button, members } = options;
  let list: HTMLElement | null = null;
  let rows: { member: Member; row: HTMLButtonElement }[] = [];
  let at = -1;
  let marked = 0;

  const close = () => {
    list?.remove();
    list = null;
    rows = [];
    button.setAttribute('aria-expanded', 'false');
  };
  const caret = () => field.selectionStart ?? field.value.length;
  /** The @ being typed before the caret, with the members whose names go on from what follows it. */
  const typing = () => {
    const before = field.value.slice(0, caret());
    const found = before.lastIndexOf('@');
    if (found < 0) return null;
    const query = before.slice(found + 1);
    const fitting = members().filter((member) => member.name && member.name.startsWith(query));
    return fitting.length ? { at: found, fitting } : null;
  };
  const mark = (index: number) => {
    marked = index;
    rows.forEach(({ row }, i) => {
      row.classList.toggle('is-marked', i === index);
      row.setAttribute('aria-selected', String(i === index));
    });
    rows[index]?.row.scrollIntoView({ block: 'nearest' });
  };
  /** The next member that can be picked, `by` rows on. */
  const move = (by: 1 | -1) => {
    for (let step = 1; step <= rows.length; step += 1) {
      const index = (marked + by * step + rows.length * step) % rows.length;
      if (rows[index]!.member.available) return mark(index);
    }
  };
  const pick = (member: Member) => {
    if (!member.available) return;
    const end = caret();
    const rest = field.value.slice(0, at) + field.value.slice(end);
    // Named already: the @ that was just typed goes away and the name stays where it is.
    const written = mentionsIn(rest, members()).includes(member.characterId) ? '' : `@${member.name} `;
    field.value = field.value.slice(0, at) + written + field.value.slice(end);
    field.setSelectionRange?.(at + written.length, at + written.length);
    close();
    field.focus({ preventScroll: true });
    options.changed();
  };
  const show = () => {
    const found = typing();
    if (!found) return close();
    at = found.at;
    if (!list) {
      options.opened();
      list = h('div', { class: 'mention-list', attrs: { role: 'listbox', 'aria-label': groupCopy.mentionList } });
      composer.append(list);
      button.setAttribute('aria-expanded', 'true');
    }
    const named = mentionsIn(field.value.slice(0, at), members());
    rows = found.fitting.map((member) => {
      const row = h(
        'button',
        {
          class: 'mention-row',
          attrs: { type: 'button', role: 'option', 'aria-selected': 'false', tabindex: '-1' },
        },
        avatar(member),
        h('span', { class: 'mention-name', text: member.name }),
      );
      if (named.includes(member.characterId)) row.append(icon('m5 12.5 4.5 4.5L19 7.5', 'mention-done', 2.4));
      row.disabled = !member.available;
      // The field keeps the focus (and the phone its keyboard).
      row.addEventListener('pointerdown', (event) => event.preventDefault());
      row.addEventListener('click', () => pick(member));
      return { member, row };
    });
    list.replaceChildren(...rows.map(({ row }) => row));
    mark(
      Math.max(
        0,
        rows.findIndex(({ member }) => member.available && !named.includes(member.characterId)),
      ),
    );
  };

  button.addEventListener('pointerdown', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    if (list) return close();
    const end = caret();
    if (field.value.slice(0, end).at(-1) !== '@') {
      field.value = `${field.value.slice(0, end)}@${field.value.slice(end)}`;
      field.setSelectionRange?.(end + 1, end + 1);
      options.changed();
    }
    field.focus({ preventScroll: true });
    show();
  });
  field.addEventListener('input', (event) => {
    // While an input method composes, the letters in the field are not the name yet.
    if (!(event as InputEvent).isComposing && (list || field.value.slice(0, caret()).endsWith('@'))) show();
  });
  field.addEventListener('compositionend', () => {
    if (list) show();
  });
  field.addEventListener('blur', close);

  return {
    close,
    /** True when the list took the key. */
    key(event: KeyboardEvent) {
      if (!list || isImeKey(event)) return false;
      if (event.key === 'ArrowDown') move(1);
      else if (event.key === 'ArrowUp') move(-1);
      else if (event.key === 'Enter' || event.key === 'Tab') pick(rows[marked]!.member);
      else if (event.key === 'Escape') close();
      else return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
  };
}
