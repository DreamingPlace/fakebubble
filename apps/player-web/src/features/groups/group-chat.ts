/**
 * The chat of one group: the private chat's card, in a page of the group side. The bubbles, the long-press menu and the one voice
 * queue are the session's (`ChatSession`). This file adds who said what, the @mentions, the lines of what happened in the group,
 * and the turn: the members answer one after another, so it follows the turn until nothing of it is left to show.
 */
import type { GroupView } from '../../../../../packages/contracts/web-groups.ts';
import type {
  WebProviderGroupEvent,
  WebProviderGroupHistory,
  WebProviderGroupMessage,
} from '../../../../../packages/contracts/web-provider.ts';
import { ProviderApiError, type ProviderApi } from '../../services/provider-api.ts';
import type { ChatSession, ChatThread, ShownMessage } from '../chat/thread.ts';
import { isSendKey } from '../chat/composer-keys.ts';
import { EMOJI_LABEL, EMOJI_ICON, mountEmojiPicker } from '../chat/emoji-picker.ts';
import { quoteBlock, type QuoteDraft } from '../chat/quote.ts';
import { mountChatMenu, type ChatMenuItem } from '../cocreation/chat-menu.ts';
import { h } from '../cocreation/h.ts';
import type { PlayerPrefs } from '../prefs/player-prefs.ts';
import { deliverBubble, noteSendState, swapTitle, unsentRows } from '../prototype/provider-binding.ts';
import { replyPauseMs } from '../prototype/reply-presentation.ts';
import { groupCopy, groupErrors } from './copy.ts';
import { avatar, type Face, type Member } from './faces.ts';
import { MORE } from './group-card.ts';
import { mentionNodes, mentionsIn, mountMentionPicker } from './mentions.ts';
import { icon } from './seats.ts';

export type GroupChatApi = Pick<
  ProviderApi,
  'groupHistory' | 'groupTurn' | 'sendGroupBubble' | 'operation' | 'waitForOperation'
>;

const SEND = 'm4 12 16-8-5 16-3-7-8-1Zm8 1 8-9';
const AT = 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.6 7.2';

const codeOf = (error: unknown) => (error instanceof ProviderApiError ? error.code : '');

/** The messages and events of a page that are not on screen yet, each event before the first message said after it. */
function unseen(page: WebProviderGroupHistory, ids: ReadonlySet<string>, seqs: ReadonlySet<number>) {
  const events = page.events.filter((event) => !seqs.has(event.seq));
  const items: ({ message: WebProviderGroupMessage; index: number } | { event: WebProviderGroupEvent })[] = [];
  page.messages.forEach((message, index) => {
    if (ids.has(message.messageId)) return;
    while (events.length && events[0]!.createdAt < message.createdAt) items.push({ event: events.shift()! });
    items.push({ message, index });
  });
  for (const event of events) items.push({ event });
  return items;
}

export function createGroupChat(options: {
  api: GroupChatApi;
  session: ChatSession;
  groupId: string;
  group: () => GroupView | undefined;
  members: () => readonly Member[];
  /** Every character of the catalog: who a line of an earlier member is from. */
  known: readonly Face[];
  prefs: Pick<PlayerPrefs, 'memberName'>;
  /** The ⋯ menu's entries. */
  menu: () => ChatMenuItem[];
  addMembers: () => void;
  /** The group as this page holds it is out of date. */
  stale: () => Promise<void>;
  say: (message: string) => void;
}) {
  const { api, session, groupId } = options;

  const back = h('button', {
    class: 'back-button icon-button',
    attrs: { type: 'button', 'aria-label': groupCopy.back },
  });
  back.append(icon('m15 18-6-6 6-6'));
  const title = h('strong', { attrs: { role: 'status', 'aria-live': 'polite' } });
  const more = h('button', {
    class: 'chat-more icon-button',
    attrs: { type: 'button', 'aria-label': '更多', 'aria-haspopup': 'menu', 'aria-expanded': 'false' },
  });
  more.append(icon(MORE, '', 3.4));
  const head = h('div', { class: 'chat-head' }, back, h('div', { class: 'chat-title' }, title), more);
  const opening = h('div', { class: 'group-opening', attrs: { 'aria-hidden': 'true' }, hidden: true });
  const list = h('div', { class: 'sent-messages' });
  const body = h('div', { class: 'chat-body', attrs: { role: 'log' } }, opening, list);
  const at = h('button', {
    class: 'group-at icon-button',
    attrs: { type: 'button', 'aria-label': groupCopy.mention, 'aria-expanded': 'false' },
  });
  at.append(icon(AT));
  const field = h('textarea', {
    attrs: { rows: '1', enterkeyhint: 'send', placeholder: groupCopy.reply, 'aria-label': groupCopy.reply },
  });
  const smile = h('button', {
    class: 'emoji-button icon-button',
    attrs: { type: 'button', 'aria-label': EMOJI_LABEL, 'aria-expanded': 'false' },
  });
  smile.append(icon(EMOJI_ICON));
  const send = h('button', {
    class: 'send-button icon-button',
    attrs: { type: 'button', 'aria-label': groupCopy.send },
  });
  send.append(icon(SEND));
  send.disabled = true;
  const composer = h('div', { class: 'composer' }, at, field, smile, send);
  const add = h('button', { class: 'group-add', attrs: { type: 'button' }, hidden: true });
  add.append(icon('M12 5v14M5 12h14', '', 2.2), groupCopy.add);
  const card = h(
    'article',
    { class: 'card-slot group-chat-card is-active is-chat', attrs: { 'data-group': groupId } },
    h('div', { class: 'card-shell' }, head, body, composer, add),
  );

  const shown = new Set<string>();
  const happened = new Set<number>();
  let open = false;
  let loaded = false;
  let gone = false;
  let speaking = false;
  let following = false;
  /** Bubbles on their way to the server. */
  let sending = 0;
  /** Counts the player's bubbles: what was being shown when one is sent no longer plays by itself. */
  let spoken = 0;
  /** Counts the bubbles the server has stored: a look at the turn that started before one says nothing about it. */
  let stored = 0;
  /** The player's latest bubble: a reply stored before it belongs to what that bubble cut off. */
  let latest = '';

  // ---- who
  const faceOf = (characterId: string): Face =>
    options.members().find((member) => member.characterId === characterId) ??
    options.known.find((face) => face.characterId === characterId) ?? {
      characterId,
      ...(options.prefs.memberName(characterId) ?? { name: '', mark: '' }),
    };
  const nameOf = (characterId: string) => faceOf(characterId).name || groupCopy.nameless;
  /** A bubble, a quote or a picture wears its speaker's colours, by day and by night. */
  const paint = (element: HTMLElement, characterId: string) => {
    const { look } = faceOf(characterId);
    if (!look) return;
    const values = {
      accent: look.day.main,
      'n-accent': look.night.main,
      'n-aura-3': look.night.ring[1],
      'n-aura-2': look.night.ring[2],
      'frame-a': look.day.ring[0],
      'frame-b': look.day.ring[1],
      'frame-c': look.day.ring[2],
      'frame-f1': look.day.fill[0],
      'frame-f2': look.day.fill[1],
    };
    for (const [name, value] of Object.entries(values)) element.style.setProperty(`--${name}`, value);
  };
  const quotedSpeaker = (message: ShownMessage) => (message.quote as WebProviderGroupMessage['quote'])?.characterId;
  const thread: ChatThread = {
    key: groupId,
    card,
    speaker: (characterId) => {
      const face = faceOf(characterId);
      return { name: nameOf(characterId), mark: face.mark, portrait: face.portrait ?? null };
    },
    quotedName: (message) => nameOf(quotedSpeaker(message) ?? ''),
    paint,
    share: false,
    pulse: true,
  };

  // ---- rows
  const bubbleText = (bubble: HTMLElement, text: string) => {
    const quote = bubble.querySelector('.quote-ref');
    bubble.textContent = '';
    if (quote) bubble.append(quote);
    bubble.append(...mentionNodes(text, options.members()));
  };
  const rowOf = (message: ShownMessage) => {
    const row = session.row(thread, message);
    const quoted = quotedSpeaker(message);
    const block = row.querySelector<HTMLElement>('.quote-ref');
    if (block && quoted) paint(block, quoted);
    if (message.author === 'player') {
      bubbleText(row.querySelector<HTMLElement>('.text-bubble')!, message.text);
      return row;
    }
    row.dataset.speaker = message.characterId;
    paint(row, message.characterId);
    // The name sits over the bubble, in the column the bubble is in.
    let stack = row.querySelector<HTMLElement>('.voice-stack, .text-with-note');
    if (!stack) {
      const bubble = row.querySelector<HTMLElement>('.text-bubble')!;
      stack = h('div', { class: 'text-with-note' });
      bubble.before(stack);
      stack.append(bubble);
    }
    stack.prepend(h('span', { class: 'group-speaker', text: nameOf(message.characterId) }));
    return row;
  };
  /** One name and one picture for a run of the same member's bubbles. */
  const append = (row: HTMLElement) => {
    const follow = body.scrollHeight - body.scrollTop - body.clientHeight < 72;
    const above = list.children[list.children.length - 1] as HTMLElement | undefined;
    if (row.dataset.speaker && above?.dataset.speaker === row.dataset.speaker) row.classList.add('is-run');
    list.append(row);
    opening.hidden = true;
    if (follow) body.scrollTop = body.scrollHeight;
  };
  const eventRow = (event: WebProviderGroupEvent) =>
    h(
      'div',
      { class: 'narration-row' },
      h('p', { class: 'narration', text: groupCopy.kicked(nameOf(event.characterId)) }),
    );

  // ---- history
  /**
   * Shows what the history has and the page does not. `live`: what arrives now comes one bubble after another and its clips are
   * queued; the history a page opens with is just there, and never plays by itself.
   */
  const read = async (live: boolean) => {
    // Counted before asking: a bubble sent while the answer is on its way cuts off what it brings.
    const before = spoken;
    const page = await api.groupHistory(groupId);
    const cut = page.messages.findIndex((message) => message.messageId === latest);
    let previous: ShownMessage | undefined;
    for (const item of unseen(page, shown, happened)) {
      if ('event' in item) {
        happened.add(item.event.seq);
        append(eventRow(item.event));
        continue;
      }
      const { characterId } = item.message;
      if (live && characterId && previous && open && !document.hidden) await session.wait(replyPauseMs(previous));
      if (gone) break;
      // The player's bubble on its way is already on the page; its receipt says which message it is.
      if (shown.has(item.message.messageId) || (sending && item.message.author === 'player')) continue;
      shown.add(item.message.messageId);
      const cutOff = live && (item.index < cut || spoken !== before);
      const message: ShownMessage = {
        ...item.message,
        characterId: characterId ?? '',
        ...(cutOff ? { autoplay: false as const } : {}),
      };
      append(rowOf(message));
      if (!characterId) continue;
      previous = message;
      if (live && !cutOff && !sending && open && !document.hidden && message.operationId)
        session.queueReply(message.operationId);
    }
    if (!loaded) {
      loaded = true;
      opening.hidden = list.children.length > 0;
    }
    return page;
  };
  let reading: Promise<unknown> = Promise.resolve();
  /** One read at a time, so two of them never interleave their bubbles. */
  const catchUp = (live: boolean) => {
    const next = reading.then(() => read(live));
    reading = next.catch(() => {});
    return next;
  };

  // ---- the turn
  const setTitle = () => swapTitle(title, speaking ? groupCopy.speaking : (options.group()?.name ?? ''));
  const setSpeaking = (on: boolean) => {
    speaking = on;
    setTitle();
  };
  /** The server took these bubbles and then refused their turn: they were not sent after all, and the page says why. */
  const refused = async (messages: readonly WebProviderGroupMessage[], code: string | null) => {
    const unanswered = messages.filter((message) => message.author === 'player' && !message.operationId);
    session.markUnanswered(card, new Set(unanswered.map((message) => message.messageId)), 'not-sent', '未发送');
    await session.refreshAccess().catch(() => {});
    session.fail(new ProviderApiError(403, code ?? 'ACCESS_UNAVAILABLE'));
  };
  /** `expecting`: a bubble was just sent, so there is something to read even if the turn is already over. */
  const follow = async (expecting: boolean) => {
    if (following || gone) return;
    following = true;
    /** The history may hold something this page has not shown. */
    let unread = expecting;
    /** The member whose turn to speak the history has been read for. */
    let readFor: string | null = null;
    try {
      for (;;) {
        const at = stored;
        const turn = await api.groupTurn(groupId);
        if (gone) return;
        if (turn.state === 'refused') {
          // An old refusal is not told again each time the chat is opened.
          if (!unread) return;
          await refused((await catchUp(false)).messages, turn.errorCode);
          return;
        }
        if (turn.state === 'idle') {
          setSpeaking(false);
          const page = unread ? await catchUp(true) : null;
          unread = false;
          // A bubble sent since this look has a turn of its own.
          if (at === stored && !sending) {
            // Once a turn of the group was answered, a refusal comes as `idle` with its code, and stays there: it is news only while
            // the latest bubble has no turn.
            const last = page?.messages.find((message) => message.messageId === latest);
            if (page && turn.errorCode && last && !last.operationId) await refused(page.messages, turn.errorCode);
            return;
          }
          await session.wait(600);
          continue;
        }
        unread = true;
        if (turn.state === 'collecting') {
          setSpeaking(false);
          await session.wait(600);
          continue;
        }
        setSpeaking(true);
        // Between two members nothing runs yet; the one before has published.
        if (!turn.operationId) {
          if (turn.characterId !== readFor) await catchUp(true);
          readFor = turn.characterId;
          await session.wait(600);
          continue;
        }
        const operation = await api.waitForOperation(await api.operation(turn.operationId), (ms) => session.wait(ms));
        await session.refreshAccess();
        const page = await catchUp(true);
        if (operation.status === 'published') continue;
        const answered = new Set(
          page.messages
            .filter((message) => message.author === 'player' && message.operationId === operation.operationId)
            .map((message) => message.messageId),
        );
        session.markUnanswered(card, answered, 'delivery-unconfirmed', '已发送 · 回复未完成，请勿重复发送');
        session.fail(
          new ProviderApiError(409, operation.status === 'unknown' ? 'REPLY_UNKNOWN' : 'REPLY_NOT_DELIVERED'),
        );
      }
    } catch (error) {
      if (!gone) session.fail(error);
    } finally {
      setSpeaking(false);
      following = false;
    }
  };

  // ---- the composer
  const ready = () => {
    send.disabled = !field.value.trim() || !options.group()?.canChat;
  };
  const emoji = mountEmojiPicker({ composer, field, button: smile, opened: () => mentions.close() });
  const mentions = mountMentionPicker({
    composer,
    field,
    button: at,
    members: options.members,
    changed: ready,
    opened: emoji.close,
  });
  let queue: Promise<void> = Promise.resolve();
  /** One bubble. They go in the order they were typed; the composer is never blocked by a reply. */
  const submit = () => {
    const draft = field.value;
    const text = draft.trim();
    if (!text || !options.group()?.canChat) return;
    mentions.close();
    emoji.close();
    const quote: QuoteDraft | null = session.quote(groupId);
    const named = mentionsIn(
      text,
      options.members().filter((member) => member.available),
    );
    const bubble = h('p', { class: 'text-bubble' });
    bubbleText(bubble, text);
    const quoted = quote ? list.querySelector<HTMLElement>(`[data-message-id="${quote.messageId}"]`) : null;
    const quotedId = quoted?.dataset.speaker ?? '';
    if (quote) {
      const block = quoteBlock({ ...quote }, nameOf(quotedId));
      if (quotedId) paint(block, quotedId);
      bubble.prepend(block);
    }
    const echo = h('div', { class: 'message-row outgoing' }, bubble);
    const input = {
      requestId: crypto.randomUUID(),
      groupId,
      text,
      ...(named.length ? { mentions: named } : {}),
      ...(quote ? { quoteMessageId: quote.messageId } : {}),
    };
    const unsent = unsentRows(list);
    // A new bubble stops what is playing and drops what was waiting.
    spoken += 1;
    session.stopVoice();
    queue = queue.then(async () => {
      sending += 1;
      try {
        await session.refreshAccess();
        append(echo);
        body.scrollTop = body.scrollHeight;
        const receipt = await deliverBubble(() => api.sendGroupBubble(input));
        for (const row of unsent) row.remove();
        echo.dataset.messageId = receipt.messageId;
        shown.add(receipt.messageId);
        latest = receipt.messageId;
        stored += 1;
        session.adopt(thread, echo, {
          messageId: receipt.messageId,
          conversationId: receipt.conversationId,
          characterId: '',
          operationId: null,
          replyOrdinal: null,
          author: 'player',
          origin: 'input',
          text,
          createdAt: Date.now(),
          audio: null,
        });
        if (quote) session.clearQuote(thread);
        // Only the draft that was sent is cleared, never what was typed since.
        if (field.value === draft) field.value = '';
        ready();
        void follow(true);
      } catch (error) {
        const code = codeOf(error);
        const uncertain = code === 'SEND_UNKNOWN';
        if (list.contains(echo))
          noteSendState(
            echo,
            uncertain ? 'delivery-unconfirmed' : 'not-sent',
            uncertain ? '发送结果待确认，请勿重复发送' : '未发送 · 草稿已保留',
          );
        await session.refreshAccess().catch(() => {});
        // Somebody left the group since it was read: the page shows what the group is now.
        if (['GROUP_CHAT_NEEDS_MEMBERS', 'GROUP_MENTION_INVALID', 'NOT_FOUND'].includes(code)) await options.stale();
        if (code === 'GROUP_MENTION_INVALID') options.say(groupErrors.NOT_FOUND!);
        else if (code !== 'GROUP_CHAT_NEEDS_MEMBERS') session.fail(error);
      } finally {
        sending -= 1;
      }
    });
  };
  field.addEventListener('input', ready);
  field.addEventListener('keydown', (event) => {
    if (mentions.key(event) || emoji.key(event)) return;
    if (isSendKey(event)) {
      event.preventDefault();
      submit();
    }
  });
  send.addEventListener('click', () => {
    submit();
    field.focus({ preventScroll: true });
  });
  add.addEventListener('click', options.addMembers);
  mountChatMenu(more, head, options.menu);

  /** The group as it is now: its name, its colours, and whether anyone can be spoken to. */
  const update = () => {
    const group = options.group();
    if (!group) return;
    const members = options.members();
    setTitle();
    body.setAttribute('aria-label', `${group.name}的消息`);
    composer.hidden = !group.canChat;
    add.hidden = group.canChat;
    if (!group.canChat) {
      mentions.close();
      emoji.close();
    }
    ready();
    const looks = members.flatMap((member) => (member.look ? [member.look] : []));
    if (looks.length)
      [1, 2, 3].forEach((number) => {
        const look = looks[(number - 1) % looks.length]!;
        card.style.setProperty(`--aura-${number}`, look.day.cloud[0]);
        card.style.setProperty(`--n-aura-${number}`, look.night.cloud[0]);
      });
    opening.replaceChildren(...members.map((member) => avatar(member)));
  };

  return {
    card,
    back,
    update,
    /** The page shows the card: what was said meanwhile is read, and a turn still running is followed. */
    async opened() {
      open = true;
      card.classList.remove('is-away');
      update();
      body.scrollTop = body.scrollHeight;
      try {
        await catchUp(false);
      } catch (error) {
        session.fail(error);
        return;
      }
      body.scrollTop = body.scrollHeight;
      await follow(false);
    },
    closed() {
      open = false;
      card.classList.add('is-away');
      mentions.close();
      emoji.close();
      session.stopVoice();
    },
    /** Something happened in the group (a member was taken out): its line arrives with the history. */
    async refresh() {
      update();
      await catchUp(false).catch((error) => session.fail(error));
    },
    /** The group was deleted. */
    destroy() {
      gone = true;
      session.stopVoice();
    },
  };
}
export type GroupChat = ReturnType<typeof createGroupChat>;
