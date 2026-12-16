import { installRuntimeSteps, type RuntimeStep } from '../platform/runtime-steps.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import { installReviewModelSchema } from '../admission/web-review-model.ts';
import { metricsEnabled } from '../admission/web-stage-metrics.ts';
import { installWebAdminSchema } from '../admin/web-admin-schema.ts';
import { installWebAdminActions } from '../admin/web-admin-actions.ts';
import { installWebOwnerOps } from '../admin/web-owner-ops-schema.ts';
import { installWebUnknownCalls } from '../admin/web-unknown-calls.ts';
import { installWebBroadcast } from '../broadcast/web-broadcast-schema.ts';
import { installCost66, sharedSettled } from '../budget/web-cost66-schema.ts';
import { installCost66b } from '../budget/web-cost66b-schema.ts';
import { installReplyEnds } from '../budget/web-reply-ends-schema.ts';
import { budgetAttempt } from '../budget/web-provider-budget-contract.ts';
import { installWebByok } from '../byok/web-byok-schema.ts';
import { installCastDocs } from '../cast/cast-doc-store.ts';
import { installCastHistory } from '../cast/cast-history-schema.ts';
import { castTablesExist } from '../cast/cast-store.ts';
import { installWebAvailability } from '../characters/web-character-availability.ts';
import { installWebAvatars } from '../characters/web-avatar.ts';
import { installChatReset } from '../admission/web-chat-reset-schema.ts';
import { installWebAdminSpeech } from '../characters/web-admin-speech-schema.ts';
import { installWebCharacterCatalog } from '../characters/web-character-catalog.ts';
import { installWebCharacterDeletion } from '../characters/web-character-deletion-schema.ts';
import { installWebCharacterMaterials } from '../characters/web-character-material-schema.ts';
import { installWebCharacterPreviews } from '../characters/web-character-preview-schema.ts';
import { installWebClipTakes } from '../characters/web-clip-takes-schema.ts';
import { installWebConversationDeletion } from '../characters/web-conversation-deletion.ts';
import { installProfileImport } from '../characters/web-profile-schema.ts';
import { installRehearsalErase } from '../characters/web-rehearsal-erase.ts';
import { installRehearsal } from '../characters/web-rehearsal-schema.ts';
import { installReviewCompare } from '../characters/web-review-compare-schema.ts';
import { installCocreationMarks } from '../cocreation/web-cocreation-marks-schema.ts';
import { installCocreationRelations } from '../cocreation/web-cocreation-relations-schema.ts';
import { installCocreationWordings } from '../cocreation/web-cocreation-wordings-schema.ts';
import { installCocreationWorldbg } from '../cocreation/web-cocreation-worldbg-schema.ts';
import { installMemeLibrary } from '../memes/web-meme-library.ts';
import { installMemeStore } from '../memes/web-meme-store.ts';
import { installWebShare } from '../share/web-share-schema.ts';
import { installWebFeedback } from '../turns/web-feedback-schema.ts';
import { installWebTurns } from '../turns/web-turn-schema.ts';
import { installWriterSetting } from './web-writer-setting.ts';
import { installVoiceModelSetting } from './web-voice-model-setting.ts';
import { installMissingPrices } from './web-provider-configuration.ts';

/** What the steps need to know that the database does not say. */
export interface WebRuntimeStepContext {
  /** The time of this start (the review-model step and the price rows stamp it). */
  readonly now: number;
  /** Players' own API keys are switched on for this deployment (the BYOK tables are only made then). */
  readonly byok: boolean;
  /** The preview, rehearsal, compare and admin-speech services are built in this start (the provider calls are on). */
  readonly previews: boolean;
}
type WebStep = RuntimeStep<WebRuntimeStore, WebRuntimeStepContext>;
const plain = (engine: (store: WebRuntimeStore) => unknown): WebStep => ({
  engine,
  run: (store) => void engine(store),
});
/** A step of the services that exist only when the provider calls are on: a start without them leaves their tables out, as it always has. */
const withPreviews = (engine: (store: WebRuntimeStore) => unknown): WebStep => ({
  ...plain(engine),
  when: (_store, { previews }) => previews,
});

/**
 * The business object's runtime steps, in the order they run. This is the order the application's constructors and the start of the
 * object's services ran them in, written down once: nothing else installs a step at start (the step's own tests and the draft write
 * of `cast-store.ts` call an engine directly, and `installWebCharacterCatalog` runs `installWebWelcomeLines` inside its own
 * transaction).
 *
 * WHY THE ORDER MATTERS. Several engines guard their fresh install with a wildcard match on the family prefix (`web_xxx_` and anything
 * after it), which is wider than the names the engine creates itself. On a database that has not run the engine, the guard stops the
 * start (the engine's STOP code) if ANY object of the family exists. Whenever another engine creates names of that family, the guarded
 * engine must run first:
 *
 *   installWebAdminSchema           `web_admin_*`              before installWebAdminActions, installWebAvailability
 *   installWebCharacterCatalog      `web_character_*`          before installWebCharacterMaterials, installWebCharacterDeletion,
 *                                                              installWebAvatars, installWebCharacterPreviews, installWebOwnerOps
 *                                                              (30 objects of five engines match it)
 *   installWebCharacterPreviews     `web_character_preview_*`  before installWebOwnerOps (the two guard triggers it rebuilds)
 *   installRehearsal                `web_rehearsal_*`          before installRehearsalErase
 *
 * Only a fresh database runs these guards: a database that has the engine's marker table skips them, which is why production never saw
 * them. Two engines also need another step's objects to exist: installWebConversationDeletion refuses to start unless
 * installWebCharacterDeletion has run (its guarded triggers are in that form), and installWebOwnerOps rebuilds the preview guard
 * triggers only once installWebCharacterPreviews has made them, so it comes after it. Every foreign key that points at a table of
 * another step points at an earlier step. `web-runtime-steps.test.ts` lists the first group, checks the list against this order and against
 * the source, so a guard that is narrowed to its own exact names loses its entry there.
 */
export const WEB_RUNTIME_STEPS: readonly WebStep[] = [
  { engine: installReviewModelSchema, run: (store, { now }) => void installReviewModelSchema(store, now) },
  // Not a table: the price rows a review needs (so that no review fails with WEB_PROVIDER_PRICE_REQUIRED).
  { engine: installMissingPrices, run: (store, { now }) => void installMissingPrices(store, now) },
  {
    engine: installWebByok,
    run: (store, { now }) => installWebByok(store, now, webConcurrency(store).maxTextRunning),
    // It needs the provider ledger and the stage metrics (schema 114+); with BYOK off nothing is installed.
    when: (store, { byok }) =>
      byok &&
      metricsEnabled(store) &&
      !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_provider_spending'"),
  },
  plain(installWebTurns),
  plain(installWebFeedback),
  plain(installWebAdminSchema),
  plain(installWebAdminActions),
  plain(installWriterSetting),
  plain(installVoiceModelSetting),
  plain(installWebUnknownCalls),
  plain(installMemeStore),
  plain(installMemeLibrary),
  { ...plain(installCastDocs), when: (store) => castTablesExist(store) },
  { ...plain(installCastHistory), when: (store) => castTablesExist(store) },
  plain(installCost66),
  {
    engine: installCost66b,
    // The install queues the known calls the settled marks of the previous step do not cover yet, once.
    run: (store) =>
      void installCost66b(store, (row) => {
        try {
          return sharedSettled(
            store,
            budgetAttempt(store, { operationId: row.operation_id, phase: row.phase as never, ordinal: row.ordinal }).id,
          );
        } catch {
          return false;
        }
      }),
  },
  plain(installReplyEnds),
  plain(installWebCharacterCatalog),
  plain(installWebCharacterMaterials),
  plain(installWebCharacterDeletion),
  plain(installWebConversationDeletion),
  plain(installChatReset),
  plain(installWebAvatars),
  plain(installWebBroadcast),
  plain(installWebShare),
  plain(installWebClipTakes),
  plain(installProfileImport),
  plain(installWebAvailability),
  plain(installCocreationMarks),
  plain(installCocreationRelations),
  plain(installCocreationWordings),
  plain(installCocreationWorldbg),
  withPreviews(installWebCharacterPreviews),
  plain(installWebOwnerOps),
  withPreviews(installRehearsal),
  withPreviews(installRehearsalErase),
  withPreviews(installReviewCompare),
  withPreviews(installWebAdminSpeech),
];

/** Installs every runtime step of the business object, once, in the registry's order. Answers the names of the steps that ran. */
export function installWebRuntimeSteps(store: WebRuntimeStore, context: WebRuntimeStepContext): string[] {
  return installRuntimeSteps(WEB_RUNTIME_STEPS, store, context);
}
