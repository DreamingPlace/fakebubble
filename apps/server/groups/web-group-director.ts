import { createHash } from 'node:crypto';

/**
 * Who answers a group turn, and in what order: rules only, no model call. Everything it reads is handed to it and the only chance in
 * it comes from the turn's seed, so the same input gives the same list.
 */
export interface DirectorMember {
  characterId: string;
  /** Its place among the members the turn @mentions (0 = first), or null. */
  mentioned: number | null;
  /** The turn quotes one of its lines. */
  quoted: boolean;
  /** The turn's text calls it by name. */
  named: boolean;
  /** The turn's text touches a story, meme or group of the cast that it is part of, or its own 公开资料. */
  onTopic: boolean;
  /** It spoke last in the group, before this turn. */
  spokeLast: boolean;
  /** None of the group's recent lines is its own. */
  quiet: boolean;
}

export interface DirectorInput {
  seed: string;
  /** The owner's numbers: the most speakers, and how likely 1, 2, ... of them are, in percent. */
  maxSpeakers: number;
  speakerWeights: readonly number[];
  /** The members who can answer, in the group's order. */
  members: readonly DirectorMember[];
  /** Whose line the first speaker follows, or null. */
  previous: string | null;
  /**
   * The turn is a short question right after `previous`'s reply, with no mention, quote or name, and not about another member's
   * 公开资料: it asks whoever spoke last.
   */
  followUp: boolean;
  /** How `from` feels about `to`, 0 to 5 stars; undefined = not set, which is not 0. */
  rating: (from: string, to: string) => number | undefined;
}

export const DIRECTOR_SCORE = {
  /** A mention outweighs everything below it, and each later place costs a step, so the mentions keep their order. */
  mentioned: 1_000,
  mentionStep: 100,
  quoted: 500,
  named: 30,
  onTopic: 20,
  /** Per star away from the middle: 5 stars add 15, 0 stars take 15, a rating that is not set does neither. */
  starStep: 6,
  middleStars: 2.5,
  spokeLast: -25,
  /** Instead of `spokeLast` when the turn is a follow-up to that member. */
  followUp: 25,
  quiet: 8,
  /** The most a member gets by chance. */
  chance: 10,
} as const;

/** The longest text, in code points, that still counts as a short question. */
const SHORT_QUESTION_MAX = 20;
const QUESTION = /[?？]$|谁|哪|啥|什么|怎么|为什么|吗/u;
/** Whether the player's text is a short question: it ends with a question mark or holds a question word. */
export function isShortQuestion(text: string) {
  const said = text.trim();
  return [...said].length <= SHORT_QUESTION_MAX && QUESTION.test(said);
}

/** A number in [0, 1) that the seed and the label decide. */
const unit = (seed: string, label: string) =>
  createHash('sha256').update(`${seed}\0${label}`).digest().readUIntBE(0, 6) / 2 ** 48;

/** The number of speakers, drawn by the owner's weights and never more than the members who can answer. */
export function speakerCount(input: Pick<DirectorInput, 'seed' | 'maxSpeakers' | 'speakerWeights'>, available: number) {
  let at = unit(input.seed, 'count') * 100;
  let count = 1;
  for (; count < input.maxSpeakers && at >= input.speakerWeights[count - 1]!; count++)
    at -= input.speakerWeights[count - 1]!;
  return Math.min(count, available);
}

function score(input: DirectorInput, member: DirectorMember, previous: string | null) {
  const stars =
    previous === null || previous === member.characterId ? undefined : input.rating(member.characterId, previous);
  const s = DIRECTOR_SCORE;
  return (
    (member.mentioned === null ? 0 : s.mentioned - s.mentionStep * member.mentioned) +
    (member.quoted ? s.quoted : 0) +
    (member.named ? s.named : 0) +
    (member.onTopic ? s.onTopic : 0) +
    (stars === undefined ? 0 : (stars - s.middleStars) * s.starStep) +
    (member.spokeLast ? (input.followUp ? s.followUp : s.spokeLast) : 0) +
    (member.quiet ? s.quiet : 0) +
    unit(input.seed, `member:${member.characterId}`) * s.chance
  );
}

/** The speakers in order. Each next one is scored toward the one picked before it. */
export function directSpeakers(input: DirectorInput): string[] {
  const count = speakerCount(input, input.members.length);
  const rest = [...input.members];
  const order: string[] = [];
  let previous = input.previous;
  while (order.length < count) {
    const scores = rest.map((member) => score(input, member, previous));
    const [next] = rest.splice(scores.indexOf(Math.max(...scores)), 1);
    order.push((previous = next!.characterId));
  }
  return order;
}
