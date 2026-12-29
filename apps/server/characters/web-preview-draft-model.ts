import { parseRehearsalColumn } from '../../../packages/contracts/web-rehearsal.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { defineStep, applyStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The draft model a 单次预演 was queued with, frozen with it. NO numbered migration: one small table, installed by an idempotent,
 * digest-checked runtime step (a mismatch stops the start with WEB_PREVIEW_DRAFT_MODEL_SCHEMA_MISMATCH).
 *
 * The value is a 多轮预演 column key (`gemini`, `anthropic@<model>-v7`), so the picker, the availability check and the draft route
 * are the ones the 多轮预演 already uses. A 预演 on the default model (DeepSeek) has NO row: it is exactly what it always was.
 * A switch of the site after the 预演 was queued never reaches it, and a retry of an interrupted 预演 drafts with the same model.
 * Admin-only synthetic data: a preview id and a model key, nothing of a player.
 */
const statements = [
  `CREATE TABLE web_preview_draft_models(preview_id TEXT PRIMARY KEY REFERENCES admin_previews(id),
    model_key TEXT NOT NULL CHECK(length(model_key) BETWEEN 1 AND 160),created_at INTEGER NOT NULL) STRICT`,
  `CREATE TRIGGER web_preview_draft_models_frozen BEFORE UPDATE ON web_preview_draft_models
    BEGIN SELECT RAISE(ABORT,'WEB_PREVIEW_DRAFT_MODEL_FROZEN'); END`,
];
export const PREVIEW_DRAFT_MODEL_SCHEMA = defineStep({
  marker: 'web_preview_draft_model_schema',
  markerDdl:
    'CREATE TABLE web_preview_draft_model_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
  stop: 'WEB_PREVIEW_DRAFT_MODEL_SCHEMA_MISMATCH',
  statements,
});
export function installPreviewDraftModels(store: BusinessStore) {
  applyStep(store, PREVIEW_DRAFT_MODEL_SCHEMA);
}
const installed = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_preview_draft_models'");

/**
 * The key names a model only: a 单次预演 is written in the live 回复写法, whatever its model. So it is the plain column of a model; a key
 * that names a style (a 新 writer, a profile or meme column) or an unknown key is not a choice a 单次预演 has.
 */
export function previewDraftColumn(key: unknown) {
  const column = parseRehearsalColumn(key);
  ensure(column && column.writer === 'v7' && !column.profile && !column.memes, 'INVALID_PREVIEW_MODEL');
  return column;
}
/** The model a 预演 was queued with, or null for the default (DeepSeek, as it always was). */
export function previewDraftModel(store: Pick<BusinessStore, 'get'>, previewId: string): string | null {
  if (!installed(store)) return null;
  return (
    store.get<{ model_key: string }>('SELECT model_key FROM web_preview_draft_models WHERE preview_id=?', previewId)
      ?.model_key ?? null
  );
}
/** Inside the transaction that queues the 预演. */
export function freezePreviewDraftModel(
  store: Pick<BusinessStore, 'get' | 'run'>,
  previewId: string,
  modelKey: string,
  now: number,
) {
  ensure(installed(store), 'PREVIEW_MODEL_UNAVAILABLE');
  store.run(
    'INSERT INTO web_preview_draft_models(preview_id,model_key,created_at) VALUES (?,?,?)',
    previewId,
    modelKey,
    now,
  );
}
