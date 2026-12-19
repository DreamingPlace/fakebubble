import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { freezeInputSnapshot } from '../../../../apps/server/generation/web-input-snapshot.ts';
import { freezeWebV7Request, readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import { characterId } from '../../fixtures/invite-tiers.ts';
import { longChat } from '../../fixtures/long-chat.ts';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

interface ScenarioOptions {
  untrustedRelationshipRows: number;
  untrustedSceneDialogueRows: number;
  untrustedSceneControlRows?: number;
}

const SAMPLE_SCENE = {
  location: '天台',
  activity: '吹风',
  mood: '轻松',
  summary: '傍晚在天台聊天',
};

function runScenario(t: test.TestContext, options: ScenarioOptions) {
  const chat = longChat(t, { jobs: 2, broadcast: false });
  const { f, store, a, history, expected } = chat;
  const conversationId = store.get<{ conversation_id: string }>(
    'SELECT conversation_id FROM web_publications WHERE principal_id=? LIMIT 1',
    a.principalId,
  )!.conversation_id;
  const scope = [a.worldId, conversationId, characterId] as const;
  const trustedJobId = expected[0]!.id;
  const at = f.clock();

  // Seed a live scene state so sceneContext is non-null whenever scene is not dropped.
  store.run(
    'INSERT INTO scene_states(world_id,conversation_id,character_id,revision,scene_json,updated_at,expires_at,control_input_seq) VALUES (?,?,?,1,?,?,?,0)',
    ...scope,
    JSON.stringify(SAMPLE_SCENE),
    at,
    at + 3_600_000,
  );

  // Helper to create an unpublished job + message pair for untrusted event rows (with FKs enabled).
  let untrustedSeq = 0;
  const addUnpublishedJob = (tag: string) => {
    const jobId = `unpub-job-${tag}-${++untrustedSeq}`;
    const msgId = `unpub-msg-${tag}-${untrustedSeq}`;
    store.run(
      `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery)
      VALUES (?,?,?,'player',?,'未发布输入',?,'text')`,
      msgId,
      a.worldId,
      conversationId,
      a.playerId,
      at,
    );
    store.run(
      `INSERT INTO jobs(id,world_id,conversation_id,character_id,kind,epoch,status,created_at,lease_until,covered_ids_json,requested_delivery)
      VALUES (?,?,?,?,'reply',1,'failed',?,?,?,'voice')`,
      jobId,
      ...scope,
      at,
      at,
      JSON.stringify([msgId]),
    );
    return { jobId, msgId };
  };

  // Always insert one trusted relationship_events row and one trusted scene_events row.
  store.run(
    `INSERT INTO relationship_events(id,world_id,conversation_id,character_id,job_id,event_key,anchor_id,input_fingerprint,
      candidate_json,response_id,trust_delta,familiarity_delta,local_day,policy_version,review_version,recorded_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    'rel-trusted',
    ...scope,
    trustedJobId,
    'key-trusted',
    history[0]!,
    'fp-trusted',
    '{}',
    history[1]!,
    1,
    1,
    '2026-12-19',
    1,
    'independent_relationship_audit_v1',
    at,
  );

  let revision = 1;
  store.run(
    'INSERT INTO scene_events VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    'scene-trusted',
    ...scope,
    revision++,
    JSON.stringify(SAMPLE_SCENE),
    at,
    'dialogue',
    '[]',
    null,
    trustedJobId,
  );

  for (let i = 0; i < options.untrustedRelationshipRows; i++) {
    const { jobId, msgId } = addUnpublishedJob(`rel-${i}`);
    store.run(
      `INSERT INTO relationship_events(id,world_id,conversation_id,character_id,job_id,event_key,anchor_id,input_fingerprint,
        candidate_json,response_id,trust_delta,familiarity_delta,local_day,policy_version,review_version,recorded_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      `rel-untrusted-${i}`,
      ...scope,
      jobId,
      `key-untrusted-${i}`,
      msgId,
      `fp-untrusted-${i}`,
      '{}',
      msgId,
      1,
      0,
      '2026-12-19',
      1,
      'independent_relationship_audit_v1',
      at,
    );
  }

  for (let i = 0; i < options.untrustedSceneDialogueRows; i++) {
    const { jobId } = addUnpublishedJob(`scene-dlg-${i}`);
    store.run(
      'INSERT INTO scene_events VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      `scene-untrusted-dlg-${i}`,
      ...scope,
      revision++,
      JSON.stringify(SAMPLE_SCENE),
      at,
      'dialogue',
      '[]',
      null,
      jobId,
    );
  }

  for (let i = 0; i < (options.untrustedSceneControlRows ?? 0); i++) {
    const { jobId } = addUnpublishedJob(`scene-ctrl-${i}`);
    store.run(
      'INSERT INTO scene_events VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      `scene-untrusted-ctrl-${i}`,
      ...scope,
      revision++,
      JSON.stringify(SAMPLE_SCENE),
      at,
      'player_control',
      '[]',
      null,
      jobId,
    );
  }

  const current = chat.batch('current');
  freezeInputSnapshot(store, current.operationId, f.clock());

  const logged: string[] = [];
  const restore = t.mock.method(console, 'log', (line: unknown) => void logged.push(String(line)));
  const digest = freezeWebV7Request(store, current.operationId, f.clock());
  restore.mock.restore();

  const { request, row } = readWebV7Request(store, current.operationId);
  assert.equal(digest, row.request_digest);
  assert.equal(row.request_digest, sha(row.request_json));

  const droppedEvents = logged
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is Record<string, unknown> => entry?.event === 'web_context_dropped');

  return {
    digest,
    request,
    droppedEvents,
    rawDroppedLines: logged.filter((line) => line.includes('web_context_dropped')),
    sensitiveTokens: [a.worldId, conversationId, characterId, a.playerId, a.principalId, 'unpub-job', '天台'],
  };
}

/**
 * Frozen request digests captured on origin/main before adding the web_context_dropped log event, proving the request and
 * its digest stay byte-identical across clean, relationship-dropped, scene-dropped, and both-dropped paths.
 */
const GOLDENS = {
  clean: '1428116abf3ad3e7f48a4f8846f2e223231e5c97144fc38b0c4ee69da85bee4e',
  relationship: '09564ae002641b41c5511e146e6650548e365e87a732a4da97ed3aa8035e437c',
  scene: 'db64fa60d4630b498c02d04772e5fc0d801018c74110fdc504c870fcabad3d04',
  both: '55da3a4f9134d5708293aea0bb1b7f555c02044f8235e6fc9ac062bb48c3e348',
} as const;

test('clean trusted relationship and scene rows emit no web_context_dropped event and keep both contexts', (t) => {
  const result = runScenario(t, {
    untrustedRelationshipRows: 0,
    untrustedSceneDialogueRows: 0,
    untrustedSceneControlRows: 1,
  });
  assert.ok(result.request.relationshipContext, 'relationshipContext is preserved');
  assert.ok(result.request.sceneContext, 'sceneContext is preserved');
  assert.equal(result.digest, GOLDENS.clean);
  assert.deepEqual(result.droppedEvents, []);
});

test('untrusted relationship_events rows emit one web_context_dropped event with count and allowed fields only', (t) => {
  const result = runScenario(t, {
    untrustedRelationshipRows: 2,
    untrustedSceneDialogueRows: 0,
  });
  assert.equal(result.request.relationshipContext, undefined, 'relationshipContext is dropped');
  assert.ok(result.request.sceneContext, 'sceneContext is preserved');
  assert.equal(result.digest, GOLDENS.relationship);
  assert.deepEqual(result.droppedEvents, [{ event: 'web_context_dropped', kind: 'relationship', count: 2 }]);
  assert.deepEqual(Object.keys(result.droppedEvents[0]!).sort(), ['count', 'event', 'kind']);
  for (const token of result.sensitiveTokens) {
    assert.equal(
      result.rawDroppedLines.some((line) => line.includes(token)),
      false,
      `log must not contain ${token}`,
    );
  }
});

test('untrusted scene_events dialogue rows emit one web_context_dropped event with count and allowed fields only', (t) => {
  const result = runScenario(t, {
    untrustedRelationshipRows: 0,
    untrustedSceneDialogueRows: 3,
    untrustedSceneControlRows: 1,
  });
  assert.ok(result.request.relationshipContext, 'relationshipContext is preserved');
  assert.equal(result.request.sceneContext, undefined, 'sceneContext is dropped');
  assert.equal(result.digest, GOLDENS.scene);
  assert.deepEqual(result.droppedEvents, [{ event: 'web_context_dropped', kind: 'scene', count: 3 }]);
  assert.deepEqual(Object.keys(result.droppedEvents[0]!).sort(), ['count', 'event', 'kind']);
  for (const token of result.sensitiveTokens) {
    assert.equal(
      result.rawDroppedLines.some((line) => line.includes(token)),
      false,
      `log must not contain ${token}`,
    );
  }
});

test('both untrusted relationship and scene blocks emit one web_context_dropped event per dropped block', (t) => {
  const result = runScenario(t, {
    untrustedRelationshipRows: 2,
    untrustedSceneDialogueRows: 1,
  });
  assert.equal(result.request.relationshipContext, undefined, 'relationshipContext is dropped');
  assert.equal(result.request.sceneContext, undefined, 'sceneContext is dropped');
  assert.equal(result.digest, GOLDENS.both);
  assert.deepEqual(result.droppedEvents, [
    { event: 'web_context_dropped', kind: 'relationship', count: 2 },
    { event: 'web_context_dropped', kind: 'scene', count: 1 },
  ]);
  for (const entry of result.droppedEvents) {
    assert.deepEqual(Object.keys(entry).sort(), ['count', 'event', 'kind']);
  }
  for (const token of result.sensitiveTokens) {
    assert.equal(
      result.rawDroppedLines.some((line) => line.includes(token)),
      false,
      `log must not contain ${token}`,
    );
  }
});
