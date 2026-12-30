/**
 * What a private chat and a group chat have in common. The session (`LiveBinding`) draws the bubbles, runs the long-press menu and
 * holds the one voice queue for both; a chat on the screen says who speaks in it.
 */
import type { WebProviderCharacterId, WebProviderMessage } from '../../../../../packages/contracts/web-provider.ts';
import type { ChatMenuItem } from '../cocreation/chat-menu.ts';
import type { GroupPrice } from '../prototype/model-picker.ts';
import type { QuoteDraft } from './quote.ts';

/** A message as a chat shows it. A group reply can ask not to be played by itself. */
export type ShownMessage = WebProviderMessage & { autoplay?: false };

/** One chat: a character's private chat, or a group. */
export interface ChatThread {
  /** What the composer's quote is kept under. */
  key: string;
  card: HTMLElement;
  /** Who a message of the other side is from. */
  speaker(characterId: WebProviderCharacterId): { name: string; mark: string; portrait: string | null };
  /** Whose words a message's quote holds. */
  quotedName(message: ShownMessage): string;
  /** Gives an element its speaker's colours, where the card does not already wear them (a group). */
  paint?(element: HTMLElement, characterId: WebProviderCharacterId): void;
  /** 分享为卡片 belongs to a private chat. */
  share: boolean;
  /** Blocked autoplay makes the waiting play button pulse, in place of the toast. */
  pulse: boolean;
}

/** What the session does for a chat screen that is not its own. */
export interface ChatSession {
  row(thread: ChatThread, message: ShownMessage): HTMLElement;
  /** The long-press menu of a bubble the page wrote itself, before the history names it. */
  adopt(thread: ChatThread, row: HTMLElement, message: ShownMessage): void;
  quote(key: string): QuoteDraft | null;
  clearQuote(thread: ChatThread): void;
  /** The clips of a freshly published reply play in order, behind whatever is waiting. */
  queueReply(operationId: string): void;
  stopVoice(): void;
  markUnanswered(
    card: HTMLElement,
    ids: Set<string> | null,
    state: 'not-sent' | 'delivery-unconfirmed',
    text: string,
  ): void;
  /** Reads access and balance again; throws when the signed-in identity is no longer this page's. */
  refreshAccess(): Promise<void>;
  /** The 切换回复模型 entry of a group's ⋯ menu, with the prices of a group turn, for a player who can choose one. */
  modelMenu(name: string, accent: string, group: GroupPrice): ChatMenuItem[];
  fail(error: unknown): void;
  wait(ms: number): Promise<void>;
}
