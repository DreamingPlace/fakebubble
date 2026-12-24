import type { GroupView } from '../../../../../packages/contracts/web-groups.ts';
import { mountChatMenu, type ChatMenuItem } from '../cocreation/chat-menu.ts';
import { h } from '../cocreation/h.ts';
import { groupCopy } from './copy.ts';
import { avatar, paintGroup, type Face, type Member } from './faces.ts';
import { icon, plus, table, freeSeat } from './seats.ts';

export const MORE = 'M5.5 12h.01M12 12h.01M18.5 12h.01';
/** Sizes follow the number of letters and of faces, so a card is full with two members and with eight. */
const nameSize = (name: string) => {
  const letters = [...name].length;
  return letters <= 5 ? 'l' : letters <= 8 ? 'm' : 's';
};
const crowd = (members: number) => (members < 3 ? '2' : members < 5 ? '4' : members < 7 ? '6' : '8');

/** Where one to four small faces sit in the round button, from its centre, in parts of its width. */
const MOSAIC = [
  [[0, 0]],
  [
    [-0.2, -0.2],
    [0.2, 0.2],
  ],
  [
    [0, -0.23],
    [-0.23, 0.18],
    [0.23, 0.18],
  ],
  [
    [-0.21, -0.21],
    [0.21, -0.21],
    [-0.21, 0.21],
    [0.21, 0.21],
  ],
];

/** One place in the row of cards: the card itself, its button in the row under it, and the colours of the page behind it. */
export interface DeckCard {
  /** The group's id, or null for the new-group card. */
  readonly groupId: string | null;
  readonly card: HTMLElement;
  readonly dot: HTMLButtonElement;
  readonly auras: readonly HTMLElement[];
  readonly open: HTMLButtonElement;
  more?: HTMLButtonElement;
  update(group: GroupView, members: readonly Member[]): void;
}

const cardShell = (kind: string, inside: readonly Node[]) =>
  h(
    'article',
    { class: `group-card ${kind}` },
    h(
      'div',
      { class: 'group-face' },
      h('span', { class: 'group-brand', attrs: { 'aria-hidden': 'true' }, text: 'burbur' }),
      ...inside,
    ),
    h('span', { class: 'group-sheen', attrs: { 'aria-hidden': 'true' } }),
  );
const dotButton = () => h('button', { class: 'avatar-choice group-dot', attrs: { type: 'button' } });
/** Day and night, faded over each other by the theme like the private side's. */
const auraPair = (kind: string) => [0, 1].map(() => h('div', { class: `aura group-aura ${kind}` }));

export function groupCard(groupId: string, on: { open(): void; menu(): ChatMenuItem[] }): DeckCard {
  const cluster = h('span', { class: 'group-cluster' });
  const name = h('strong', { class: 'group-name' });
  const names = h('span', { class: 'group-names' });
  // `data-deck-tap`: a swipe may start on it.
  const open = h(
    'button',
    { class: 'group-open', attrs: { type: 'button', 'data-deck-tap': '' } },
    cluster,
    h('span', { class: 'group-words' }, name, names),
  );
  const more = h('button', {
    class: 'group-more icon-button',
    attrs: { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
  });
  more.append(icon(MORE, '', 3.4));
  const card = cardShell('is-group', [open, more]);
  card.dataset.group = groupId;
  const dot = dotButton();
  const auras = auraPair('is-group');
  open.addEventListener('click', on.open);
  mountChatMenu(more, card, on.menu);
  let drawn = '';
  return {
    groupId,
    card,
    dot,
    auras,
    open,
    more,
    update(group, members) {
      // The list is read again often; drawing the same faces again would only make their pictures flicker.
      const now = JSON.stringify([group.name, members]);
      if (now === drawn) return;
      drawn = now;
      name.textContent = group.name;
      name.dataset.size = nameSize(group.name);
      names.textContent = members
        .map((member) => member.name)
        .filter(Boolean)
        .join(groupCopy.separator);
      cluster.dataset.crowd = crowd(members.length);
      cluster.replaceChildren(...members.map((member) => avatar(member)));
      open.setAttribute('aria-label', groupCopy.open(group.name));
      more.setAttribute('aria-label', groupCopy.more(group.name));
      dot.setAttribute('aria-label', group.name);
      const shown = members.slice(0, 4);
      const mosaic = h('span', { class: `group-mosaic${shown.length < 3 ? ' is-pair' : ''}` });
      shown.forEach((member, index) => {
        const [x, y] = MOSAIC[shown.length - 1]![index]!;
        const node = avatar(member);
        node.style.setProperty('--mx', String(x));
        node.style.setProperty('--my', String(y));
        mosaic.append(node);
      });
      dot.replaceChildren(mosaic);
      for (const element of [card, ...auras]) paintGroup(element, members);
    },
  };
}

/** The table of eight with 新建群聊 in its exact centre. A pointer on it makes a few characters look in. */
export function newGroupCard(faces: readonly Face[], onOpen: () => void): DeckCard {
  const guests = faces.slice(1, 5);
  const seats = table({ rx: 96, ry: 150, seat: 58, tilt: 50 }, (index) => {
    if (index === 0) return { node: h('span', { class: 'group-seat-next' }, plus()) };
    const guest = guests[index - 1];
    const node = h('span', { class: 'group-seat-guest' }, freeSeat());
    if (guest) node.append(avatar(guest));
    return { node };
  });
  const open = h(
    'button',
    { class: 'group-open', attrs: { type: 'button', 'aria-label': groupCopy.create, 'data-deck-tap': '' } },
    seats.root,
    h('strong', { class: 'group-new-word', text: groupCopy.create }),
    h(
      'span',
      { class: 'group-new-side', attrs: { 'aria-hidden': 'true' } },
      h('i', {}, plus()),
      h('span', { text: groupCopy.create }),
    ),
  );
  open.addEventListener('click', onOpen);
  const dot = dotButton();
  dot.setAttribute('aria-label', groupCopy.create);
  dot.append(h('span', { class: 'group-mosaic is-new' }, plus()));
  return {
    groupId: null,
    card: cardShell('is-new', [open]),
    dot,
    auras: auraPair('is-new'),
    open,
    update() {},
  };
}
