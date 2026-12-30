/**
 * The group side of the home page: the 私聊 / 群聊 pill, the groups as a deck of cards like the private one, and the pages that make
 * a group and change its members. It is mounted only for a player whose account answer has `features.groupChat`. A guest has no list
 * to ask for and sees the empty card; it opens the login. A list that does not arrive leaves the page exactly as it is.
 */
import { GROUPS_PER_PLAYER, GROUP_NAME_MAX, type GroupView } from '../../../../../packages/contracts/web-groups.ts';
import { ProviderApiError, type ProviderApi } from '../../services/provider-api.ts';
import { h } from '../cocreation/h.ts';
import { playerPrefs } from '../prefs/player-prefs.ts';
import type { ChatSession } from '../chat/thread.ts';
import { askConfirm, askText } from '../prototype/ask-dialog.ts';
import { deckGestures } from '../prototype/deck-gestures.ts';
import { stackCardWidth, widthChanged } from '../prototype/mobile-layout.ts';
import type { GroupPrice } from '../prototype/model-picker.ts';
import { orbitStyle, ringOffset } from '../prototype/orbit.ts';
import type { Person } from '../prototype/provider-catalog-view.ts';
import { groupCopy, groupErrors } from './copy.ts';
import { facesOf, membersOf, type Member } from './faces.ts';
import { groupCard, newGroupCard, type DeckCard } from './group-card.ts';
import { createGroupChat, type GroupChat, type GroupChatApi } from './group-chat.ts';
import { closeGroupPages, openGroupPage } from './group-page.ts';
import { openMembers } from './members.ts';
import { openPicker } from './picker.ts';
import { sideSwitch } from './side-switch.ts';

export interface GroupsLive {
  api: GroupChatApi &
    Pick<
      ProviderApi,
      'groups' | 'createGroup' | 'renameGroup' | 'addGroupMember' | 'removeGroupMember' | 'deleteGroup'
    >;
  /** False for a guest. */
  registered: boolean;
  /** Opens the login sheet. */
  login(): void;
  /** Says what went wrong when the group screens have no words of their own for it. */
  fail(error: unknown): void;
  /** What a group turn costs, while the group side is on the screen; undefined when it is not. */
  priced(group: GroupPrice | undefined): void;
  /** The bubbles, the menu and the voice queue a group's chat shares with the private one. */
  chat: ChatSession;
}

const codeOf = (error: unknown) => (error instanceof ProviderApiError ? error.code : '');
/** The row under the cards is laid out like the private one, whose oval has room for this many. */
const ROW = 15;
const DOT_OPACITY = [1, 1, 0.9, 0.7];
const LEAVE_MS = 260;

export async function mountGroupSide(options: {
  page: HTMLElement;
  people: readonly Person[];
  live: GroupsLive;
  say: (message: string) => void;
  /** The private side is being left. */
  onLeave: () => void;
}) {
  const { page, live, say } = options;
  const { api } = live;
  let groups: GroupView[] = [];
  /** Nobody but a registered player pays for a turn, and theirs comes with the list. */
  let price: GroupPrice = { multiplier: 1 };
  const read = async () => {
    const list = await api.groups();
    groups = list.groups;
    price = { multiplier: list.priceMultiplier };
  };
  if (live.registered)
    try {
      await read();
    } catch {
      return;
    }
  // The page can have been built again while the answer was on its way.
  if (!page.isConnected || page.querySelector('.side-switch')) return;

  const prefs = playerPrefs();
  const known = facesOf(options.people);
  /** Who can be picked: the characters that can be chatted with. */
  const faces = facesOf(options.people.filter((person) => person.transcript !== undefined));
  const main = page.querySelector<HTMLElement>('.main-area')!;
  const privateDeck = main.querySelector<HTMLElement>('.carousel')!;
  const deck = h('div', { class: 'card-deck' });
  const carousel = h('div', { class: 'carousel', attrs: { 'aria-label': groupCopy.deck, tabindex: '0' } }, deck);
  const nav = h('nav', { class: 'avatar-nav', attrs: { 'aria-label': groupCopy.nav } });
  const side = h(
    'section',
    { class: 'group-side', attrs: { id: 'group-side', role: 'tabpanel', 'aria-label': groupCopy.group } },
    carousel,
    nav,
  );
  const backdrop = h('div', { class: 'group-backdrop' });
  const day = h('div', { class: 'aura-set aura-day' });
  const night = h('div', { class: 'aura-set aura-night' });
  backdrop.append(day, night);
  /** The chats that have been opened. A card is kept when its page is closed: reopening shows it with what came since. */
  const chats = new Map<string, GroupChat>();
  const membersIn = (group: GroupView): Member[] => membersOf(group.members, known, prefs);

  // ---- the deck
  const cards = new Map<string | null, DeckCard>();
  let ring: DeckCard[] = [];
  let active = 0;
  const current = () => ring[active]!;
  const offsetOf = (index: number) =>
    // Two cards are a left one and a right one; a ring needs three.
    ring.length < 3 ? index - active : ringOffset(index, active, ring.length);

  const paintAura = (position = active) => {
    const n = ring.length;
    const wrapped = ((position % n) + n) % n;
    const lower = Math.floor(wrapped);
    ring.forEach(({ auras }, index) => {
      const near = index === lower ? 1 - (wrapped - lower) : index === (lower + 1) % n ? wrapped - lower : 0;
      for (const layer of auras) layer.style.opacity = String(n === 1 ? 1 : near);
    });
  };
  const layout = () => {
    const width = stackCardWidth(window.innerWidth);
    const row = Math.min(window.innerWidth * 0.44, 218);
    ring.forEach(({ card, dot, open, more }, index) => {
      const offset = offsetOf(index);
      const orbit = orbitStyle(offset, ROW);
      const depth = Math.abs(offset);
      const front = offset === 0;
      card.dataset.side = front ? 'c' : offset < 0 ? 'l' : 'r';
      card.classList.toggle('is-active', front);
      card.style.setProperty('--fan', String(Math.sign(offset) * Math.min(depth, 3) * 3.5));
      card.style.setProperty('--orbit-x', `${orbit.x * width}px`);
      card.style.setProperty('--orbit-y', `${orbit.y}px`);
      card.style.setProperty('--orbit-scale', String(orbit.scale));
      card.style.zIndex = String(orbit.z);
      card.setAttribute('aria-hidden', String(!front));
      open.tabIndex = front ? 0 : -1;
      if (more) more.tabIndex = front ? 0 : -1;
      dot.style.setProperty('--avatar-x', `${orbit.avatarX * row}px`);
      dot.style.setProperty('--avatar-y', `${orbit.avatarY}px`);
      dot.style.setProperty('--avatar-scale', String(orbit.avatarScale));
      dot.style.setProperty('--avatar-opacity', String(DOT_OPACITY[Math.min(depth, 3)]));
      dot.style.zIndex = String(orbit.z);
      dot.tabIndex = front ? 0 : -1;
      dot.classList.toggle('selected', front);
      dot.setAttribute('aria-current', String(front));
    });
    nav.classList.toggle('is-single', ring.length < 2);
    paintAura();
  };
  const turnTo = (index: number) => {
    active = ((index % ring.length) + ring.length) % ring.length;
    layout();
  };
  const cardFor = (key: string | null) => {
    const made =
      key === null
        ? newGroupCard(faces, () => tap(null))
        : groupCard(key, { open: () => tap(key), menu: () => menuOf(key) });
    made.card.addEventListener(
      'click',
      (event) => {
        const at = ring.indexOf(made);
        if (!gestures.dragged && at === active) return;
        // The click that ends a swipe is not a tap, and a tap on a card behind the front one brings it to the front.
        event.preventDefault();
        event.stopPropagation();
        if (!gestures.dragged && at >= 0) turnTo(at);
      },
      true,
    );
    made.dot.addEventListener('click', () => turnTo(ring.indexOf(made)));
    return made;
  };
  /** Shows `groups`; the card in front stays in front unless another is named. */
  const render = (front?: string | null) => {
    const keep = front === undefined ? ring[active]?.groupId : front;
    const keys: (string | null)[] = groups.map((group) => group.groupId);
    if (groups.length < GROUPS_PER_PLAYER) keys.push(null);
    for (const [key, made] of cards) {
      if (keys.includes(key)) continue;
      cards.delete(key);
      made.card.inert = true;
      made.card.classList.add('is-leaving');
      for (const part of [made.dot, ...made.auras]) part.remove();
      setTimeout(() => made.card.remove(), LEAVE_MS);
    }
    ring = keys.map((key) => {
      const known = cards.get(key);
      const made = known ?? cardFor(key);
      if (!known) {
        cards.set(key, made);
        deck.append(made.card);
        day.append(made.auras[0]!);
        night.append(made.auras[1]!);
      }
      return made;
    });
    nav.append(...ring.map((made) => made.dot));
    const names: Record<string, { name: string; mark: string }> = {};
    for (const group of groups) {
      const members = membersIn(group);
      cards.get(group.groupId)!.update(group, members);
      for (const { characterId, name, mark } of members) if (name) names[characterId] = { name, mark };
    }
    prefs.setMembers(names);
    for (const [key, chat] of chats) {
      if (groups.some((group) => group.groupId === key)) chat.update();
      else {
        // Deleted elsewhere: its chat closes with it.
        chats.delete(key);
        chat.destroy();
        if (chat.card.isConnected) closeGroupPages();
      }
    }
    const at = keep === undefined ? -1 : ring.findIndex((made) => made.groupId === keep);
    active = at >= 0 ? at : Math.min(active, ring.length - 1);
    layout();
  };

  // ---- the changes
  const put = (group: GroupView) => {
    groups = groups.some((entry) => entry.groupId === group.groupId)
      ? groups.map((entry) => (entry.groupId === group.groupId ? group : entry))
      : [...groups, group];
  };
  /** Runs one change. False = it did not happen; the page says why and shows what the server has. */
  const change = async (work: () => Promise<void>) => {
    try {
      await work();
      return true;
    } catch (error) {
      const code = codeOf(error);
      if (code === 'PLAYER_LOGIN_REQUIRED') live.login();
      else if (Object.hasOwn(groupErrors, code)) say(groupErrors[code]!);
      else live.fail(error);
      if (code) await refresh();
      return false;
    }
  };
  const showPrices = () => live.priced(live.registered && page.dataset.side === 'group' ? price : undefined);
  /** Another tab, the console or an administrator can have changed the list. */
  const refresh = async () => {
    if (!live.registered) return;
    try {
      await read();
    } catch (error) {
      if (codeOf(error) === 'NOT_FOUND') unmount();
      return;
    }
    showPrices();
    if (page.isConnected) render();
  };

  /** The card in front takes the focus back: the one a page was opened from can be behind it by then, or gone. */
  const returnTo = () => current().open;

  const create = () => {
    // One id for one set of picks: a second try after an uncertain answer cannot make a second group.
    let request = { id: '', picks: '' };
    let made = '';
    openPicker({
      mount: page,
      behind: side,
      faces,
      returnTo,
      submit: (characterIds) => {
        const picks = characterIds.join();
        if (request.picks !== picks) request = { id: crypto.randomUUID(), picks };
        return change(async () => {
          const group = await api.createGroup({ requestId: request.id, characterIds });
          put(group);
          render(group.groupId);
          made = group.groupId;
        });
      },
      done: () => openChat(made),
    });
  };
  const rename = async (group: GroupView) => {
    const name = await askText({
      title: groupCopy.rename,
      confirm: groupCopy.save,
      value: group.name,
      max: GROUP_NAME_MAX,
    });
    if (name === null) return;
    await change(async () => {
      put(await api.renameGroup(group.groupId, name));
      render();
    });
  };
  const remove = async (group: GroupView) => {
    if (!(await askConfirm({ title: groupCopy.removeTitle(group.name), confirm: groupCopy.removeConfirm }))) return;
    await change(async () => {
      await api.deleteGroup(group.groupId);
      groups = groups.filter((entry) => entry.groupId !== group.groupId);
      render();
      returnTo().focus({ preventScroll: true });
    });
  };
  /** 成员, over the deck or over the group's chat (`over`). */
  const showMembers = (groupId: string, over?: { behind: HTMLElement; returnTo: () => HTMLElement }) => {
    const group = () => groups.find((entry) => entry.groupId === groupId);
    const members = () => {
      const now = group();
      return now ? membersIn(now) : [];
    };
    const sheet = openMembers({
      mount: page,
      behind: over?.behind ?? side,
      returnTo: over?.returnTo ?? returnTo,
      members,
      kick: async (member) => {
        await change(async () => {
          put(await api.removeGroupMember(groupId, member.characterId));
          render();
          // The line that says so is the history's; the row does not wait for it.
          void chats.get(groupId)?.refresh();
        });
        if (!group()) sheet.close();
      },
      add: (behind) => addMembers(groupId, behind, () => sheet.render()),
    });
  };
  const addMembers = (groupId: string, behind: HTMLElement, changed?: () => void) => {
    const group = () => groups.find((entry) => entry.groupId === groupId);
    const now = group();
    if (!now) return;
    openPicker({
      mount: page,
      behind,
      faces,
      held: membersIn(now),
      submit: async (characterIds) => {
        const done = await change(async () => {
          for (const characterId of characterIds) {
            put(await api.addGroupMember(groupId, characterId));
            render();
          }
        });
        changed?.();
        if (!group()) closeGroupPages();
        return done;
      },
    });
  };
  /** The entries a group's ⋯ menu shares between its card and its chat. `focus` puts the focus back on the button pressed. */
  const entries = (key: string, focus: () => void, members: () => void) => {
    const group = groups.find((entry) => entry.groupId === key);
    if (!group) return [];
    // The menu is gone once an entry is chosen; its button takes the focus, and a dialog gives it back there.
    const from = (run: () => unknown) => () => {
      focus();
      run();
    };
    return [
      { label: groupCopy.members, onSelect: from(members) },
      { label: groupCopy.rename, onSelect: from(() => rename(group)) },
      { label: groupCopy.remove, danger: true, onSelect: from(() => remove(group)) },
    ];
  };
  const menuOf = (key: string) =>
    entries(
      key,
      () => cards.get(key)?.more?.focus({ preventScroll: true }),
      () => showMembers(key),
    );
  const chatOf = (key: string) => {
    const kept = chats.get(key);
    if (kept) return kept;
    const chat: GroupChat = createGroupChat({
      api,
      session: live.chat,
      groupId: key,
      group: () => groups.find((entry) => entry.groupId === key),
      members: () => {
        const now = groups.find((entry) => entry.groupId === key);
        return now ? membersIn(now) : [];
      },
      known,
      prefs,
      say,
      stale: refresh,
      addMembers: () => addMembers(key, chat.card.closest<HTMLElement>('.group-page')!),
      menu: () => {
        const more = () => chat.card.querySelector<HTMLElement>('.chat-more')!;
        const [members, ...rest] = entries(
          key,
          () => more().focus({ preventScroll: true }),
          () => showMembers(key, { behind: chat.card.closest<HTMLElement>('.group-page')!, returnTo: more }),
        );
        if (!members) return [];
        const group = groups.find((entry) => entry.groupId === key)!;
        const accent = membersIn(group)[0]?.look?.day.main ?? '';
        // The model is the player's own choice, the same as in a private chat.
        return [members, ...live.chat.modelMenu(group.name, accent, price), ...rest];
      },
    });
    chats.set(key, chat);
    return chat;
  };
  /** The group's chat, in a page over the deck (on a computer the header and the pill stay in reach). */
  const openChat = (key: string) => {
    const group = groups.find((entry) => entry.groupId === key);
    if (!group) return;
    const chat = chatOf(key);
    openGroupPage({
      mount: page,
      behind: side,
      label: group.name,
      className: 'group-chat',
      body: [chat.card],
      back: chat.back,
      returnTo,
      closed: () => chat.closed(),
    });
    void chat.opened();
  };
  const tap = (key: string | null) => {
    if (key !== null) openChat(key);
    else if (!live.registered) live.login();
    else create();
  };

  // ---- gestures and keys, as on the private side
  const gestures = deckGestures(carousel, deck, {
    locked: () => ring.length < 2,
    drag: (part) => paintAura(active + part),
    step: (by) => turnTo(active + by),
    rest: (turned) => {
      if (!turned) paintAura();
      relayout();
    },
  });
  const arrows = (event: KeyboardEvent) => {
    const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!by) return false;
    event.preventDefault();
    turnTo(active + by);
    return true;
  };
  carousel.addEventListener('keydown', (event) => {
    if (event.target !== carousel || arrows(event) || event.key !== 'Enter') return;
    event.preventDefault();
    current().open.click();
  });
  nav.addEventListener('keydown', (event) => {
    if (arrows(event)) current().dot.focus();
  });
  let laidOutWidth = window.innerWidth;
  const relayout = () => {
    if (gestures.dragging || !widthChanged(laidOutWidth, window.innerWidth)) return;
    laidOutWidth = window.innerWidth;
    layout();
  };
  window.addEventListener('resize', relayout);

  // ---- the two sides
  privateDeck.id = 'private-side';
  const pill = sideSwitch({ private: privateDeck.id, group: side.id }, (to) => {
    page.dataset.side = to;
    showPrices();
    if (to === 'private') {
      closeGroupPages();
      return;
    }
    options.onLeave();
    void refresh();
  });
  const row = h('div', { class: 'side-row' }, pill.root);
  const unmount = () => {
    closeGroupPages();
    for (const chat of chats.values()) chat.destroy();
    window.removeEventListener('resize', relayout);
    delete page.dataset.side;
    showPrices();
    for (const part of [row, side, backdrop]) part.remove();
  };
  render();
  turnTo(0);
  page.dataset.side = pill.side;
  showPrices();
  page.querySelector('.aura-stack')!.append(backdrop);
  main.append(side);
  main.before(row);
  // The pill's row opens (on a phone the cards make room for it) in the frame after it is on the page.
  requestAnimationFrame(() => row.classList.add('is-in'));
}
