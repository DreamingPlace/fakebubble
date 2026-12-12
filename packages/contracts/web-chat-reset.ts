/**
 * 重新开始: the story the chat tells when a player resets one character, and the limits of the reset. Pure data and
 * functions: the server renders the beat into the chat history and writes the context line, the page only shows what it is given.
 *
 * The characters are an idol boy group. A reset is told as "someone checked his phone, he had to delete you, you were added
 * back": the chat keeps every earlier message, a narration line marks the cut, and the character answers in the story.
 */

/** One reset per character per player in this time. */
export const WEB_RESET_COOLDOWN_MS = 2 * 3_600_000;

/** The code a reply ends with when a reset ends it (the player's next message starts clean). */
export const WEB_RESET_END_CODE = 'RESET_BY_PLAYER';

/** What the player is taken to have done: the input of the opening line. It never appears in the chat. */
export const WEB_RESET_INPUT_TEXT = '（把你重新加回了好友）';

/** The story beats. `by` is who checked the phone; the text is the narration line with the character's name filled in. */
export const WEB_RESET_BEATS = [
  {
    by: '经纪人',
    text: (name: string) => `这周经纪人查他手机，${name} 只好先把你删了。刚刚又加回来了，但之前的聊天记录都没了。`,
  },
  {
    by: '妈妈',
    text: (name: string) => `这周妈妈查他手机，${name} 只好先把你删了。刚刚又加回来了，但之前的聊天记录都没了。`,
  },
  {
    by: '爸爸',
    text: (name: string) => `这周爸爸查他手机，${name} 只好先把你删了。刚刚又加回来了，但之前的聊天记录都没了。`,
  },
] as const;
export type WebResetBy = (typeof WEB_RESET_BEATS)[number]['by'];

/**
 * The reset as one line of a review transcript, without the character's name or any player text. A transcript archive only holds
 * the speakers player / character / proactive, so an archived marker is written as a player line with this exact text and read back
 * by it.
 */
export const webResetMarkerText = (by: WebResetBy) => `（重新开始 · ${by}）`;
export const webResetMarkerBy = (text: string): WebResetBy | null =>
  WEB_RESET_BEATS.find((beat) => text === webResetMarkerText(beat.by))?.by ?? null;

export const webResetBeatText = (beat: number, name: string) => WEB_RESET_BEATS[beat]?.text(name) ?? '';
export const isWebResetBy = (value: unknown): value is WebResetBy => WEB_RESET_BEATS.some((beat) => beat.by === value);

/**
 * The reset as the writer's context: when it happened and the story, in one line. It is context data, not a rule of the pinned
 * writer prompt: it says what is true now, and how to answer "do you remember" inside the story. The opening line also gets the
 * sentence that it speaks first.
 */
export const webResetContextLine = (by: WebResetBy, when: string, opening: boolean) =>
  `${when}：这周${by}查了你的手机，你只好先把对方的好友删了，刚刚对方又把你加了回来。你们之前的聊天记录都没了，你对对方的记忆也都清空了；但你们是认识的。对方问起“还记得吗”这类事，要按这件事回答（聊天被删了，又加回来了），不要说不认识对方，也不要生硬地否认。${opening ? '这一轮你先开口，说第一句，接着这件事。' : ''}`;
