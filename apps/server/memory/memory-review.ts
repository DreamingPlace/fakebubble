import type { CharacterScope } from '../../../packages/contracts/index.ts';
import type { MemoryCorrection } from '../../../packages/contracts/memory.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { topicKey } from '../../../packages/domain/dialogue.ts';
import type { UserStore as Store } from '../platform/store-boundary.ts';

const where = 'world_id=? AND conversation_id=? AND character_id=?';
const params = (scope: CharacterScope) => [scope.worldId, scope.conversationId, scope.characterId] as const;
interface Catalog {
  seq: number;
  id: string;
  topic_key: string;
}
interface CorrectionRow {
  seq: number;
  id: string;
  topic_key: string;
  revision: number;
  request_hash: string;
  summary: string;
  reason: string;
  evidence_ids_json: string;
  recorded_at: number;
}
function correctionDTO(row: CorrectionRow, memory: Catalog): MemoryCorrection {
  return {
    id: row.id,
    memoryId: memory.id,
    topicKey: row.topic_key,
    revision: row.revision,
    summary: row.summary,
    reason: row.reason,
    evidenceMessageIds: JSON.parse(row.evidence_ids_json),
    recordedAt: row.recorded_at,
    source: 'player_correction',
  };
}
function latestRow(store: Store, scope: CharacterScope, key: string) {
  return store.get<CorrectionRow>(
    scope,
    `SELECT * FROM memory_corrections WHERE ${where} AND topic_key=? ORDER BY revision DESC LIMIT 1`,
    ...params(scope),
    key,
  );
}
export function memoryVersion(store: Store, scope: CharacterScope): number {
  return (
    store.get<{ version: number }>(
      scope,
      `SELECT version FROM memory_context_versions WHERE ${where}`,
      ...params(scope),
    )?.version ?? 0
  );
}

/** Separate from proactive selection: corrections do not boost mention counts or revive a proactive topic. */
export function recallCorrections(
  store: Store,
  scope: CharacterScope,
  query: string,
  preferredKeys: string[] = [],
  /** A correction whose source cannot be trusted, or whose topic is gone, is left out and reported by code; it never fails the recall. */
  skipping?: { skipTopics: ReadonlySet<string>; onSkip: (code: string) => void },
): MemoryCorrection[] {
  const words = [
    ...new Set(
      [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(topicKey(query).slice(0, 4000))]
        .filter((item) => item.isWordLike && item.segment.length > 1)
        .map((item) => item.segment),
    ),
  ].slice(0, 16);
  const score = words.length
    ? words.map(() => '(CASE WHEN instr(c.topic_key,?)>0 OR instr(c.summary,?)>0 THEN 1 ELSE 0 END)').join('+')
    : '0';
  const latest = store.all<CorrectionRow>(
    scope,
    `SELECT c.*,(${score}) relevance FROM memory_corrections c WHERE ${where} AND NOT EXISTS
    (SELECT 1 FROM memory_corrections n WHERE n.world_id=c.world_id AND n.conversation_id=c.conversation_id AND n.character_id=c.character_id
      AND n.topic_key=c.topic_key AND n.revision>c.revision) ORDER BY relevance DESC,c.seq DESC LIMIT 12`,
    ...words.flatMap((word) => [word, word]),
    ...params(scope),
  );
  const preferred = [...new Set(preferredKeys)].slice(0, 12).flatMap((key) => {
    const row = latestRow(store, scope, key);
    return row ? [row] : [];
  });
  const chosen = [...preferred, ...latest.filter((row) => !preferred.some((first) => first.id === row.id))].slice(
    0,
    12,
  );
  return chosen.flatMap((row) => {
    if (skipping?.skipTopics.has(row.topic_key)) return [];
    const memory = store.get<Catalog>(
      scope,
      `SELECT * FROM memory_catalog WHERE ${where} AND topic_key=?`,
      ...params(scope),
      row.topic_key,
    );
    if (!memory && skipping) {
      skipping.onSkip('MEMORY_INTEGRITY_ERROR');
      return [];
    }
    ensure(memory, 'MEMORY_INTEGRITY_ERROR');
    return [correctionDTO(row, memory)];
  });
}
