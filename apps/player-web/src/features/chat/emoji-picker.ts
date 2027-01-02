/**
 * The emoji of a chat's composer, private and group: a button that opens a panel above the composer, and a pick that goes in at the
 * cursor. The characters are the system's own; nothing is loaded. They stop at Emoji 12, which older phones still draw.
 */
import { h } from '../cocreation/h.ts';
import { isImeKey } from './composer-keys.ts';

export const EMOJI_LABEL = '表情';
export const EMOJI_ICON = 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM8.5 14.2a4.3 4.3 0 0 0 7 0M9 9.6v.2M15 9.6v.2';
export const emojiIcon = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${EMOJI_ICON}"/></svg>`;

/** By group: faces, hands, hearts, things. */
export const EMOJI_GROUPS = [
  '😀 😄 😆 😂 🤣 😅 😊 😇 🥰 😍 😘 😋 😜 🤪 😎 🤗 🥳 🤔 🤫 😏 😌 🙄 😮 😳 🥺 😢 😭 😤 😡 🤯 😴 🥱',
  '👍 👎 👌 ✌️ 🤞 🤟 🤙 👋 👏 🙌 🤝 🙏 💪 👀 👉 👈',
  '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💕 💖 💘 💋 💯 💢 💤',
  '🌹 🌸 🍀 🌙 ⭐ ✨ 🔥 🌈 ☀️ ❄️ 🎉 🎁 🎂 🍰 🍓 🍉 🍻 ☕ 🐱 🐶',
].map((group) => group.split(' '));

/**
 * The field keeps the focus (and the phone its keyboard). On `mousedown`, not `pointerdown`: WebKit sends no click for a tap whose
 * `pointerdown` was prevented.
 */
const keepFocus = (event: Event) => event.preventDefault();

export function mountEmojiPicker(options: {
  composer: HTMLElement;
  field: HTMLTextAreaElement;
  button: HTMLElement;
  /** The panel is about to take the place above the composer. */
  opened?: () => void;
}) {
  const { composer, field, button } = options;
  let panel: HTMLElement | null = null;
  const away = (event: Event) => {
    if (!composer.contains(event.target as Node)) close();
  };
  const close = () => {
    if (!panel) return;
    panel.remove();
    panel = null;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', away, true);
  };
  const insert = (emoji: string, pointed: boolean) => {
    const end = field.value.length;
    field.setRangeText(emoji, field.selectionStart ?? end, field.selectionEnd ?? end, 'end');
    // A pick is typing: the draft is kept and the send button follows it.
    field.dispatchEvent(new Event('input', { bubbles: true }));
    // With a mouse the next key belongs to the field. A phone whose keyboard is closed keeps it closed.
    if (pointed && window.matchMedia('(hover: hover) and (pointer: fine)').matches)
      field.focus({ preventScroll: true });
  };
  const open = () => {
    options.opened?.();
    const groups = EMOJI_GROUPS.map((group) =>
      h(
        'div',
        { class: 'emoji-group' },
        ...group.map((emoji) => {
          const pick = h('button', { class: 'emoji-pick', text: emoji, attrs: { type: 'button' } });
          // A click made by a key has no pointer behind it (detail 0): the focus stays on the panel.
          pick.addEventListener('click', (event) => insert(emoji, event.detail > 0));
          return pick;
        }),
      ),
    );
    panel = h('div', { class: 'emoji-panel', attrs: { role: 'group', 'aria-label': EMOJI_LABEL } }, ...groups);
    panel.addEventListener('mousedown', keepFocus);
    panel.addEventListener('keydown', (event) => {
      if (key(event)) button.focus();
    });
    button.after(panel);
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', away, true);
  };
  /** True when the panel took the key: Escape closes it and nothing else. */
  const key = (event: KeyboardEvent) => {
    if (!panel || event.key !== 'Escape' || isImeKey(event)) return false;
    event.preventDefault();
    event.stopPropagation();
    close();
    return true;
  };
  button.addEventListener('mousedown', keepFocus);
  button.addEventListener('keydown', key);
  button.addEventListener('click', () => (panel ? close() : open()));
  return { close, key };
}
