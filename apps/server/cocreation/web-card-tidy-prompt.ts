import { createHash } from 'node:crypto';
import { PROMPTS_TIDY } from '../generation/tidy-prompts.generated.ts';

/**
 * The ONE system prompt of AI 整理入卡 and its pin. The business object sends exactly this text and the generation Worker accepts it
 * (text AND hash) on its plain-completion route. Changing prompts/v7/tidy-card-task.md changes the hash on purpose, in
 * tests/web/unit/cocreation/web-card-tidy.test.ts. Documented in docs/status/card-tidy.md.
 */
export const CARD_TIDY_PROMPT = PROMPTS_TIDY.tidyCardTask;
/** sha256 of prompts/v7/tidy-card-task.md (the file, with its newline). */
export const CARD_TIDY_PROMPT_SHA256 = '6100714dd15a7cf42a90d13c045598487858342d4b6a1cd8b428538ce78d8c3c';
export const cardTidyHash = (prompt: string = CARD_TIDY_PROMPT) =>
  createHash('sha256').update(`${prompt}\n`).digest('hex');

/** Longest user message (UTF-16 units): a whole profile and the ticked notes. A longer one is refused, never cut. */
export const CARD_TIDY_USER_MAX = 50_000;
/** The output bound of one call. */
export const CARD_TIDY_OUTPUT_TOKENS = 4000;
