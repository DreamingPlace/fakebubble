/**
 * Whether a key belongs to an input method that is composing a word. WebKit ends the composition before the keydown of the key that
 * confirms the word, so that keydown says `isComposing: false` and only its key code, 229, tells it apart.
 */
export const isImeKey = (event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) =>
  event.isComposing || event.keyCode === 229;

/** Enter sends the draft of a chat's composer; Shift+Enter is a new line. */
export const isSendKey = (event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'isComposing' | 'keyCode'>) =>
  event.key === 'Enter' && !event.shiftKey && !isImeKey(event);
