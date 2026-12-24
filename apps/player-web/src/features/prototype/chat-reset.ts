/**
 * 重新开始: one entry at the bottom of a chat's ⋯ menu and one confirm step. Nothing on the page explains it: the entry says the
 * clock time it opens again while the wait lasts, the confirm names the character. What the chat tells afterwards (the story beat)
 * comes from the server, which also writes it into the history.
 */
import type { ChatMenuItem } from '../cocreation/chat-menu.ts';

export const resetCopy = {
  menuLabel: '重新开始',
  confirmTitle: (name: string) => `和${name}重新开始？`,
  confirm: '重新开始',
  failed: '没能重新开始，稍后再试试',
};

/** "23:40": the local clock time the entry opens again. */
export const resetClock = (availableAt: number) => {
  const date = new Date(availableAt);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
};

/** The entry of the ⋯ menu: active, or disabled with the clock time while the wait lasts. */
export function resetMenuItem(availableAt: number | null, now: number, onSelect: () => void): ChatMenuItem {
  const waiting = availableAt !== null && availableAt > now;
  return {
    label: resetCopy.menuLabel,
    danger: true,
    disabled: waiting,
    ...(waiting ? { trail: resetClock(availableAt) } : {}),
    onSelect,
  };
}
