import { installRuntimeSteps, type RuntimeStep } from '../platform/runtime-steps.ts';
import type { SchemaStep } from '../platform/runtime-step-schema.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import { installReviewModelSchema, REVIEW_MODEL_SCHEMA } from '../admission/web-review-model.ts';
import { metricsEnabled } from '../admission/web-stage-metrics.ts';
import { installWebAdminSchema, ADMIN_SCHEMA } from '../admin/web-admin-schema.ts';
import { installWebAdminActions } from '../admin/web-admin-actions.ts';
import { installWebOwnerOps, OWNER_OPS_SCHEMA } from '../admin/web-owner-ops-schema.ts';
import { installWebUnknownCalls, UNKNOWN_CALLS_SCHEMA } from '../admin/web-unknown-calls.ts';
import {
  installWebBroadcast,
  installWebBroadcastImages,
  BROADCAST_IMAGE_SCHEMA,
  BROADCAST_SCHEMA,
} from '../broadcast/web-broadcast-schema.ts';
import { installCost66, sharedSettled, COST66_SCHEMA } from '../budget/web-cost66-schema.ts';
import { installCost66b, COST66B_SCHEMA } from '../budget/web-cost66b-schema.ts';
import { installReplyEnds, REPLY_ENDS_SCHEMA } from '../budget/web-reply-ends-schema.ts';
import { budgetAttempt } from '../budget/web-provider-budget-contract.ts';
import { installWebByok, BYOK_SCHEMA, MODEL_REFUSAL_SCHEMA } from '../byok/web-byok-schema.ts';
import { installCastDocs, CAST_DOCS_SCHEMA } from '../cast/cast-doc-store.ts';
import { installCastHistory, CAST_HISTORY_SCHEMA } from '../cast/cast-history-schema.ts';
import { castTablesExist } from '../cast/cast-store.ts';
import { installWebAvailability, AVAILABILITY_SCHEMA } from '../characters/web-character-availability.ts';
import { installWebAvatars, AVATAR_SCHEMA } from '../characters/web-avatar.ts';
import { installChatReset, CHAT_RESET_SCHEMA } from '../admission/web-chat-reset-schema.ts';
import { installWebAdminSpeech, ADMIN_SPEECH_SCHEMA } from '../characters/web-admin-speech-schema.ts';
import { installWebCharacterCatalog } from '../characters/web-character-catalog.ts';
import { installWebCharacterDeletion } from '../characters/web-character-deletion-schema.ts';
import {
  installWebCharacterMaterials,
  CHARACTER_MATERIAL_SCHEMA,
} from '../characters/web-character-material-schema.ts';
import { installWebCharacterPreviews, CHARACTER_PREVIEW_SCHEMA } from '../characters/web-character-preview-schema.ts';
import { installPreviewDraftModels, PREVIEW_DRAFT_MODEL_SCHEMA } from '../characters/web-preview-draft-model.ts';
import { installWebClipTakes, CLIP_TAKES_SCHEMA } from '../characters/web-clip-takes-schema.ts';
import {
  installWebConversationDeletion,
  CONVERSATION_DELETION_SCHEMA,
} from '../characters/web-conversation-deletion.ts';
import { installProfileImport, PROFILE_IMPORT_SCHEMA } from '../characters/web-profile-schema.ts';
import { installRehearsalErase, REHEARSAL_ERASE_SCHEMA } from '../characters/web-rehearsal-erase.ts';
import { installRehearsal, REHEARSAL_SCHEMA } from '../characters/web-rehearsal-schema.ts';
import { installReviewCompare, REVIEW_COMPARE_SCHEMA } from '../characters/web-review-compare-schema.ts';
import { installCardDesk, CARD_DESK_SCHEMA } from '../cocreation/web-card-desk-schema.ts';
import { installCardTidy, CARD_TIDY_SCHEMA } from '../cocreation/web-card-tidy-schema.ts';
import { installCocreationMarks, COCREATION_MARKS_SCHEMA } from '../cocreation/web-cocreation-marks-schema.ts';
import {
  installCocreationRelations,
  COCREATION_RELATIONS_SCHEMA,
} from '../cocreation/web-cocreation-relations-schema.ts';
import { installCocreationWordings, COCREATION_WORDINGS_SCHEMA } from '../cocreation/web-cocreation-wordings-schema.ts';
import { installCocreationWorldbg, COCREATION_WORLDBG_SCHEMA } from '../cocreation/web-cocreation-worldbg-schema.ts';
import { installMemeLibrary, MEME_LIBRARY_SCHEMA } from '../memes/web-meme-library.ts';
import { installMemeStore, MEME_STORE_SCHEMA } from '../memes/web-meme-store.ts';
import {
  installWebGroupEvents,
  installWebGroupRenames,
  installWebGroups,
  GROUP_EVENTS_SCHEMA,
  GROUP_RENAMES_SCHEMA,
  GROUPS_SCHEMA,
} from '../groups/web-groups-schema.ts';
import { installWebGroupSettings, GROUP_SETTINGS_SCHEMA } from '../groups/web-group-settings.ts';
import { installWebGroupTurns, GROUP_TURNS_SCHEMA } from '../groups/web-group-turns-schema.ts';
import { installWebGroupReplies, GROUP_REPLIES_SCHEMA } from '../groups/web-group-replies-schema.ts';
import { installWebShare, SHARE_SCHEMA } from '../share/web-share-schema.ts';
import { installWebFeedback, FEEDBACK_SCHEMA } from '../turns/web-feedback-schema.ts';
import { installWebTurns, TURN_SCHEMA } from '../turns/web-turn-schema.ts';
import { installNaturalWriterSetting, NATURAL_WRITER_SCHEMA } from './web-natural-writer.ts';
import { installWriterSetting } from './web-writer-setting.ts';
import { installMissingPrices } from './web-provider-configuration.ts';
import { installVoiceModelSetting, VOICE_MODEL_SCHEMA } from './web-voice-model-setting.ts';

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
const plain = (engine: (store: WebRuntimeStore) => unknown, ...schema: SchemaStep[]): WebStep => ({
  engine,
  run: (store) => void engine(store),
  ...(schema.length ? { schema } : {}),
});
/** A step of the services that exist only when the provider calls are on: a start without them leaves their tables out, as it always has. */
const withPreviews = (engine: (store: WebRuntimeStore) => unknown, ...schema: SchemaStep[]): WebStep => ({
  ...plain(engine, ...schema),
  when: (_store, { previews }) => previews,
});

/**
 * The business object's runtime steps, in the order they run. This is the order the application's constructors and the start of the
 * object's services ran them in, written down once: nothing else installs a step at start (the step's own tests and the draft write
 * of `cast-store.ts` call an engine directly, and `installWebCharacterCatalog` runs `installWebWelcomeLines` inside its own
 * transaction).
 *
 * WHY THE ORDER MATTERS. A step's fresh-install guard is its own table, index and trigger names, exactly, so no step stops because of
 * another step's objects and the order matters only where a step needs another's objects to exist: installWebConversationDeletion
 * refuses to start unless installWebCharacterDeletion has run (its guarded triggers are in that form), installWebOwnerOps rebuilds the
 * preview guard triggers only once installWebCharacterPreviews has made them, so it comes after it, and installRehearsalErase
 * rebuilds the triggers of installRehearsal. Every foreign key that points at a table of another step points at an earlier step.
 * `web-runtime-steps.test.ts` checks the order against the source.
 */
export const WEB_RUNTIME_STEPS: readonly WebStep[] = [
  {
    engine: installReviewModelSchema,
    run: (store, { now }) => void installReviewModelSchema(store, now),
    schema: [REVIEW_MODEL_SCHEMA],
  },
  // Not a table: the price rows a review and the site voice model need (so that no call fails with WEB_PROVIDER_PRICE_REQUIRED).
  { engine: installMissingPrices, run: (store, { now }) => void installMissingPrices(store, now) },
  {
    engine: installWebByok,
    schema: [BYOK_SCHEMA, MODEL_REFUSAL_SCHEMA],
    run: (store, { now }) => installWebByok(store, now, webConcurrency(store).maxTextRunning),
    // It needs the provider ledger and the stage metrics (schema 114+); with BYOK off nothing is installed.
    when: (store, { byok }) => byok && metricsEnabled(store) && store.has('web_provider_spending', 'table'),
  },
  plain(installWebTurns, TURN_SCHEMA),
  plain(installWebFeedback, FEEDBACK_SCHEMA),
  plain(installWebAdminSchema, ADMIN_SCHEMA),
  plain(installWebAdminActions),
  plain(installWriterSetting),
  plain(installNaturalWriterSetting, NATURAL_WRITER_SCHEMA),
  plain(installVoiceModelSetting, VOICE_MODEL_SCHEMA),
  plain(installWebUnknownCalls, UNKNOWN_CALLS_SCHEMA),
  plain(installMemeStore, MEME_STORE_SCHEMA),
  plain(installMemeLibrary, MEME_LIBRARY_SCHEMA),
  { ...plain(installCastDocs, CAST_DOCS_SCHEMA), when: (store) => castTablesExist(store) },
  { ...plain(installCastHistory, CAST_HISTORY_SCHEMA), when: (store) => castTablesExist(store) },
  plain(installCost66, COST66_SCHEMA),
  {
    engine: installCost66b,
    schema: [COST66B_SCHEMA],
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
  plain(installReplyEnds, REPLY_ENDS_SCHEMA),
  plain(installWebCharacterCatalog),
  plain(installWebCharacterMaterials, CHARACTER_MATERIAL_SCHEMA),
  plain(installWebCharacterDeletion),
  plain(installWebConversationDeletion, CONVERSATION_DELETION_SCHEMA),
  plain(installChatReset, CHAT_RESET_SCHEMA),
  plain(installWebGroups, GROUPS_SCHEMA),
  plain(installWebGroupEvents, GROUP_EVENTS_SCHEMA),
  plain(installWebGroupRenames, GROUP_RENAMES_SCHEMA),
  plain(installWebGroupSettings, GROUP_SETTINGS_SCHEMA),
  plain(installWebGroupTurns, GROUP_TURNS_SCHEMA),
  plain(installWebGroupReplies, GROUP_REPLIES_SCHEMA),
  plain(installWebAvatars, AVATAR_SCHEMA),
  plain(installWebBroadcast, BROADCAST_SCHEMA),
  plain(installWebBroadcastImages, BROADCAST_IMAGE_SCHEMA),
  plain(installWebShare, SHARE_SCHEMA),
  plain(installWebClipTakes, CLIP_TAKES_SCHEMA),
  plain(installProfileImport, PROFILE_IMPORT_SCHEMA),
  plain(installWebAvailability, AVAILABILITY_SCHEMA),
  plain(installCocreationMarks, COCREATION_MARKS_SCHEMA),
  plain(installCocreationRelations, COCREATION_RELATIONS_SCHEMA),
  plain(installCocreationWordings, COCREATION_WORDINGS_SCHEMA),
  plain(installCocreationWorldbg, COCREATION_WORLDBG_SCHEMA),
  plain(installCardTidy, CARD_TIDY_SCHEMA),
  plain(installCardDesk, CARD_DESK_SCHEMA),
  withPreviews(installWebCharacterPreviews, CHARACTER_PREVIEW_SCHEMA),
  withPreviews(installPreviewDraftModels, PREVIEW_DRAFT_MODEL_SCHEMA),
  plain(installWebOwnerOps, OWNER_OPS_SCHEMA),
  withPreviews(installRehearsal, REHEARSAL_SCHEMA),
  withPreviews(installRehearsalErase, REHEARSAL_ERASE_SCHEMA),
  withPreviews(installReviewCompare, REVIEW_COMPARE_SCHEMA),
  withPreviews(installWebAdminSpeech, ADMIN_SPEECH_SCHEMA),
];

/** Installs every runtime step of the business object, once, in the registry's order. Answers the names of the steps that ran. */
export function installWebRuntimeSteps(store: WebRuntimeStore, context: WebRuntimeStepContext): string[] {
  return installRuntimeSteps(WEB_RUNTIME_STEPS, store, context);
}
