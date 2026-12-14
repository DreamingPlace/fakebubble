import { createHash } from 'node:crypto';
import { WebBusinessFixture } from './cloudflare-business-worker.ts';
import { WebCloudRetention } from '../../../apps/server/cloudflare/web-retention.ts';
import { WebProviderOffline } from '../../../apps/server/generation/web-provider-offline.ts';
import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import type { PrivateBucket, MediaObjectReference } from '../../../apps/server/cloudflare/media-objects.ts';
import { DomainError } from '../../../packages/domain/errors.ts';
import { requireWebContent } from '../../../apps/server/admission/web-retention.ts';
import { syntheticTone } from '../../../apps/server/platform/web-local-fake.ts';
import { reviewCodeFor } from '../../../apps/server/review/web-chat-review.ts';
import { reviewState } from './review-state.ts';
import { installReplyEnds } from '../../../apps/server/budget/web-reply-ends-schema.ts';

/** Test-only fault injection around actual R2 operations. Never a production entrypoint. */
// Part 17g: these tests retry a failing purge on purpose, back to back; the backoff has its own test (web-retention-world-17g).
const NO_BACKOFF = { load: async () => ({ failures: {}, lastSuccessAt: null }), save: async () => {} };
export class WebRetentionFixture extends WebBusinessFixture {
  private cleaner: WebCloudRetention;
  private readonly rawBucket: PrivateBucket;
  private readonly control: { mode: string; waiting: boolean; release?: () => void };
  private replay: (() => unknown) | undefined;
  constructor(ctx: { storage: DurableSQLStorage }, env: { MEDIA: PrivateBucket; FIXTURE?: { chatReview?: boolean } }) {
    const control: WebRetentionFixture['control'] = { mode: '', waiting: false };
    const hold = async () => {
      control.waiting = true;
      await new Promise<void>((resolve) => {
        control.release = resolve;
      });
      control.waiting = false;
    };
    super(ctx, {
      ...(env.FIXTURE ? { FIXTURE: env.FIXTURE } : {}),
      MEDIA: {
        get: (key) => env.MEDIA.get(key),
        put: async (key, bytes, options) => {
          if (!bytes.length && control.mode === 'erase-fail') throw new DomainError('OFFLINE_ERASE_FAILED');
          const mode = control.mode;
          if (bytes.length && mode === 'put-before') {
            control.mode = '';
            await hold();
          }
          const result = await env.MEDIA.put(key, bytes, options);
          if (bytes.length && mode === 'put-after') {
            control.mode = '';
            await hold();
          }
          return result;
        },
      },
    });
    this.control = control;
    this.rawBucket = env.MEDIA;
    this.cleaner = new WebCloudRetention(this.store, this.clock, 0, undefined, NO_BACKOFF);
    installReplyEnds(this.store);
  }
  protected createRunner(audioMs = 250) {
    return super.createRunner(audioMs, async (provider) => {
      if (provider === 'speech' && this.control.mode === 'unknown') throw new DomainError('OFFLINE_UNKNOWN');
      if (provider === 'text' && this.control.mode === 'text-late') {
        this.control.mode = '';
        this.control.waiting = true;
        await new Promise<void>((resolve) => {
          this.control.release = resolve;
        });
        this.control.waiting = false;
      }
    });
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/retention/')) return super.fetch(request);
    try {
      const input =
        request.method === 'POST'
          ? ((await request.json()) as {
              principalId: string;
              mode?: string;
              lastSeenAgoMs?: number;
              agoMs?: number;
              graceMs?: number;
            })
          : { principalId: '' };
      const principal = this.store.get<{ world_id: string }>(
        'SELECT world_id FROM web_principals WHERE id=?',
        input.principalId,
      );
      let value: unknown;
      if (path === '/retention/expire') {
        this.store.run(
          "UPDATE web_guest_retention SET started_at=?,expires_at=? WHERE principal_id=? AND state='active'",
          this.clock.now() - (input.agoMs ?? 1) - 1,
          this.clock.now() - (input.agoMs ?? 1),
          input.principalId,
        );
        value = { expired: true };
      } else if (path === '/retention/grace') {
        // Part 17: the cleaner of a deployment with GUEST_GRACE_ENABLED (graceMs > 0) or without it (0).
        this.cleaner = new WebCloudRetention(this.store, this.clock, input.graceMs ?? 0, undefined, NO_BACKOFF);
        value = { graceMs: input.graceMs ?? 0 };
      } else if (path === '/retention/sweep')
        value = { ...(await this.cleaner.sweep()), error: this.cleaner.lastError };
      else if (path === '/retention/mode') {
        this.control.mode = input.mode!;
        value = { configured: true };
      } else if (path === '/retention/waiting') value = this.control.waiting;
      else if (path === '/retention/release') {
        this.control.release?.();
        value = { released: true };
      } else if (path === '/retention/seed-fact') {
        // One active player fact in the principal's private conversation (the scope retention and deletion purge).
        const scope = this.store.get<{ world_id: string; conversation_id: string; character_id: string }>(
          'SELECT world_id,conversation_id,character_id FROM web_operations WHERE principal_id=? LIMIT 1',
          input.principalId,
        )!;
        this.store.run(
          `INSERT INTO memory_facts VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)`,
          scope.world_id,
          scope.conversation_id,
          scope.character_id,
          `fact-${input.principalId}`,
          '宠物',
          '玩家养了一只猫',
          8,
          '[]',
          this.clock.now(),
          this.clock.now(),
        );
        value = { seeded: true };
      } else if (path === '/retention/seed-embedding') {
        // A topic with a ready vector, plus one embedding call that never left (hold 5) and one that is in flight
        // (hold 3): purging must remove the rows, return the first hold and keep the second.
        const scope = this.store.get<{ world_id: string; conversation_id: string; character_id: string }>(
          'SELECT world_id,conversation_id,character_id FROM web_operations WHERE principal_id=? LIMIT 1',
          input.principalId,
        )!;
        const now = this.clock.now();
        this.store.run(
          "INSERT INTO memory_topics VALUES (?,?,?,'猫','long',2,?,?,5)",
          scope.world_id,
          scope.conversation_id,
          scope.character_id,
          now,
          now,
        );
        this.store.run(
          "INSERT INTO memory_embeddings VALUES (?,?,?,'猫','@cf/baai/bge-m3',1024,?,?,1,'ready',?)",
          scope.world_id,
          scope.conversation_id,
          scope.character_id,
          new Uint8Array(4096),
          'a'.repeat(64),
          now,
        );
        this.store.run(
          "INSERT OR IGNORE INTO web_provider_spending(provider,currency,limit_micros) VALUES ('cloudflare','USD',1000000)",
        );
        for (const [id, state, held] of [
          [`index-${input.principalId}`, 'not_sent', 5],
          [`flight-${input.principalId}`, 'sent', 3],
        ] as const) {
          this.store.run(
            `INSERT INTO web_embed_attempts(id,kind,world_id,conversation_id,character_id,model,texts,max_units,
            price_micros_per_million,held_micros,state,sent_at,lease_expires_at,created_at)
            VALUES (?,'index',?,?,?,'@cf/baai/bge-m3',1,10,11800,?,?,?,?,?)`,
            id,
            scope.world_id,
            scope.conversation_id,
            scope.character_id,
            held,
            state,
            state === 'sent' ? now : null,
            now + 1000,
            now,
          );
          this.store.run(
            "UPDATE web_provider_spending SET held_micros=held_micros+? WHERE provider='cloudflare'",
            held,
          );
        }
        value = { seeded: true };
      } else if (path === '/retention/embed-held') {
        value = {
          held:
            this.store.get<{ held_micros: number }>(
              "SELECT held_micros FROM web_provider_spending WHERE provider='cloudflare'",
            )?.held_micros ?? 0,
        };
      } else if (path === '/retention/seed-cocreation') {
        // Co-creation ideas (schema 117) of this principal: one for the character it chatted with, one for another.
        const now = this.clock.now();
        const character = this.store.get<{ character_id: string }>(
          'SELECT character_id FROM web_operations WHERE principal_id=? LIMIT 1',
          input.principalId,
        )!.character_id;
        for (const [target, suffix] of [
          [character, 'own'],
          ['other-character', 'other'],
        ] as const) {
          const id = `co-${suffix}-${input.principalId}`;
          this.store.run(
            `INSERT INTO web_cocreation_submissions(id,character_id,principal_id,request_id,request_hash,created_at)
            VALUES (?,?,?,?,?,?)`,
            id,
            target,
            input.principalId,
            `request-${suffix}`,
            'b'.repeat(64),
            now,
          );
          this.store.run(
            `INSERT INTO web_cocreation_answers(submission_id,ordinal,card_id,target_field,kind,text_json)
            VALUES (?,0,'catchphrase','speechStyle','text','"口头禅"')`,
            id,
          );
        }
        value = { seeded: true };
      } else if (path === '/retention/cocreation-state') {
        // Every submission id (optionally only one principal's) and the answer count of what remains.
        const only = typeof input.principalId === 'string' ? input.principalId : null;
        value = {
          submissions: this.store
            .all<{ id: string }>(
              'SELECT id FROM web_cocreation_submissions WHERE (? IS NULL OR principal_id=?) ORDER BY id',
              only,
              only,
            )
            .map((row) => row.id),
          answers: this.store.get<{ n: number }>('SELECT count(*) n FROM web_cocreation_answers')!.n,
        };
      } else if (path === '/retention/entitle') {
        // Part 22x: an unlimited entitlement on a principal (what a redeemed code gives a signed-up player). Replaces redeeming a
        // legacy invite in tests that need a long-lived, kept player.
        const now = this.clock.now();
        this.store.run(
          "INSERT INTO web_entitlements(id,principal_id,source,kind,starts_at,expires_at,created_at) VALUES (?,?,'admin','unlimited',?,NULL,?)",
          `fixture:${input.principalId}`,
          input.principalId,
          now - 1,
          now,
        );
        value = { entitled: true };
      } else if (path === '/retention/seed-logins') {
        // An email login (schema 118) of this principal, a signup challenge, a reset challenge for its address and the
        // nickname 名片 revision the signup wrote.
        const now = this.clock.now();
        const owner = this.store.get<{ world_id: string }>(
          'SELECT world_id FROM web_principals WHERE id=?',
          input.principalId,
        )!;
        const email = `seed-${input.principalId}@example.com`;
        this.store.run(
          // Fix-up 11f: seeded logins were last seen 181 days ago, so the purge tests that expire a guest still purge it
          // (a guest with a login is otherwise kept at trial end; that rule has its own tests).
          'INSERT INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at) VALUES (?,?,?,?,?,?)',
          input.principalId,
          email,
          'scrypt-16384-8-5$' + 'a'.repeat(32) + '$' + 'b'.repeat(64),
          now,
          now,
          now - (input.lastSeenAgoMs ?? 181 * 24 * 60 * 60_000),
        );
        for (const [suffix, purpose, principal] of [
          ['signup', 'signup', input.principalId],
          ['reset', 'reset', null],
        ] as const)
          this.store.run(
            `INSERT INTO web_email_challenges(id,purpose,email_norm,principal_id,code_digest,ip_hash,created_at,expires_at)
            VALUES (?,?,?,?,?,?,?,?)`,
            `challenge-${suffix}-${input.principalId}`,
            purpose,
            email,
            principal,
            'c'.repeat(64),
            'd'.repeat(64),
            now,
            now + 600_000,
          );
        this.store.run(
          'INSERT INTO player_profile_versions(world_id,revision,profile_json,updated_at) VALUES (?,1,?,?)',
          owner.world_id,
          JSON.stringify({
            name: '昵称',
            age: null,
            city: '',
            occupation: '',
            familyBackground: '',
            sharedCharacterIds: [],
          }),
          now,
        );
        value = { seeded: true };
      } else if (path === '/retention/review-seed') {
        // Part 19: a second 名片 revision with this nickname, plus the player's review code and banner mark.
        const seed = input as { name?: string };
        const revision =
          // Revisions from 100 up, so seed-logins (which writes revision 1) can run before or after this.
          Math.max(
            99,
            this.store.get<{ r: number | null }>(
              'SELECT max(revision) r FROM player_profile_versions WHERE world_id=?',
              principal!.world_id,
            )?.r ?? 0,
          ) + 1;
        this.store.run(
          'INSERT INTO player_profile_versions(world_id,revision,profile_json,updated_at) VALUES (?,?,?,?)',
          principal!.world_id,
          revision,
          JSON.stringify({
            name: seed.name ?? '阿泡',
            age: null,
            city: '',
            occupation: '',
            familyBackground: '',
            sharedCharacterIds: [],
          }),
          this.clock.now(),
        );
        value = { code: reviewCodeFor(this.store, input.principalId, this.clock.now()) };
        this.store.run('INSERT INTO web_review_notice VALUES (?,?)', input.principalId, this.clock.now());
      } else if (path === '/retention/begin-only') {
        // Only the transaction that starts the purge (T1): the process "dies" before the world is cleared.
        this.cleaner.markExpired(input.principalId);
        value = { begun: true };
      } else if (path === '/retention/restart') {
        // A restarted object: a new cleaner over the same storage.
        this.cleaner = new WebCloudRetention(this.store, this.clock, 0, undefined, NO_BACKOFF);
        value = { restarted: true };
      } else if (path === '/retention/review-state') value = reviewState(this.store);
      else if (path === '/retention/last-seen') {
        // Fix-up 11f: age (or refresh) an existing login's last_seen_at.
        this.store.run(
          'UPDATE web_player_logins SET last_seen_at=? WHERE principal_id=?',
          this.clock.now() - (input.lastSeenAgoMs ?? 0),
          input.principalId,
        );
        value = { set: true };
      } else if (path === '/retention/read') {
        // The 'read' flavour of the content gate (history, events, audio); '/content' is the 'live' one.
        value = requireWebContent(this.store, this.clock, input.principalId, principal!.world_id, 'read');
      } else if (path === '/retention/login-state') {
        const owner = this.store.get<{ world_id: string }>(
          'SELECT world_id FROM web_principals WHERE id=?',
          input.principalId,
        )!;
        const email = `seed-${input.principalId}@example.com`;
        value = {
          logins: this.store.get<{ n: number }>(
            'SELECT count(*) n FROM web_player_logins WHERE principal_id=?',
            input.principalId,
          )!.n,
          challenges: this.store.get<{ n: number }>(
            'SELECT count(*) n FROM web_email_challenges WHERE principal_id=? OR email_norm=?',
            input.principalId,
            email,
          )!.n,
          cards: this.store.get<{ n: number }>(
            'SELECT count(*) n FROM player_profile_versions WHERE world_id=?',
            owner.world_id,
          )!.n,
        };
      } else if (path === '/retention/unsafe-delete') {
        this.store.run(
          'DELETE FROM web_provider_outputs WHERE operation_id IN (SELECT id FROM web_operations WHERE principal_id=?)',
          input.principalId,
        );
        value = { deleted: true };
      } else if (path === '/retention/unknown-table') {
        this.store.run('CREATE TABLE IF NOT EXISTS cf_fixture_unknown(world_id TEXT,body TEXT)');
        if (input.mode === 'clear')
          this.store.run('DELETE FROM cf_fixture_unknown WHERE world_id=?', principal!.world_id);
        else
          this.store.run("INSERT INTO cf_fixture_unknown VALUES (?,'unexpected private content')", principal!.world_id);
        value = { changed: true };
      } else if (path === '/retention/capture-replay') {
        const row = this.store.get<any>(
          `SELECT a.*,o.spoken_text,o.audio_ref_json FROM web_provider_attempts a
          JOIN web_provider_outputs o USING(operation_id,phase,ordinal) WHERE a.principal_id=? AND a.phase='speech' LIMIT 1`,
          input.principalId,
        )!;
        const key = { operationId: row.operation_id, phase: 'speech' as const, ordinal: row.ordinal };
        const scope = {
          principalId: row.principal_id,
          playerId: row.player_id,
          worldId: row.world_id,
          conversationId: row.conversation_id,
          characterId: row.character_id,
          inputMessageId: row.input_message_id,
        };
        const result = {
          outcome: 'succeeded' as const,
          receipt: JSON.parse(row.receipt_json),
          usageUnits: row.usage_units,
          output: syntheticTone(),
          spokenText: row.spoken_text,
          audioReference: JSON.parse(row.audio_ref_json),
        };
        this.replay = () => {
          const ledger = new WebProviderOffline(this.store, this.clock);
          const same = ledger.confirm(key, scope, result);
          let conflict: string | null = null;
          try {
            ledger.confirm(key, scope, { ...result, spokenText: result.spokenText + 'changed' });
          } catch (error) {
            conflict = error instanceof DomainError ? error.code : String(error);
          }
          return { same, conflict };
        };
        value = { captured: true };
      } else if (path === '/retention/replay') value = this.replay!();
      else if (path === '/retention/state') {
        const objects = [];
        for (const row of this.store.all<{ reference_json: string; erased_at: number | null }>(
          'SELECT * FROM cf_web_audio_objects WHERE principal_id=? ORDER BY operation_id,ordinal',
          input.principalId,
        )) {
          const ref = JSON.parse(row.reference_json) as MediaObjectReference;
          const key = `private/v1/${ref.kind}/${createHash('sha256')
            .update(JSON.stringify([ref.instanceId, ref.ownerId, ref.mediaId]))
            .digest('hex')}`;
          const object = await this.rawBucket.get(key);
          const bytes = object ? new Uint8Array(await object.arrayBuffer()) : null;
          objects.push({
            erased: row.erased_at !== null,
            size: bytes?.length ?? null,
            type: object?.httpMetadata.contentType ?? null,
          });
        }
        value = {
          retention: this.store.get(
            'SELECT state,db_cleared_at FROM web_guest_retention WHERE principal_id=?',
            input.principalId,
          ),
          messages: this.store.get<{ n: number }>(
            'SELECT count(*) n FROM messages WHERE world_id=?',
            principal!.world_id,
          )!.n,
          facts: this.store.get<{ n: number }>(
            'SELECT count(*) n FROM memory_facts WHERE world_id=?',
            principal!.world_id,
          )!.n,
          embeddings: this.store.get<{ n: number }>(
            'SELECT count(*) n FROM memory_embeddings WHERE world_id=?',
            principal!.world_id,
          )!.n,
          embedAttempts: this.store.get<{ n: number }>(
            'SELECT count(*) n FROM web_embed_attempts WHERE world_id=?',
            principal!.world_id,
          )!.n,

          outputs: this.store.get<{ n: number }>(
            `SELECT count(*) n FROM web_provider_outputs WHERE operation_id IN
            (SELECT id FROM web_operations WHERE principal_id=?)`,
            input.principalId,
          )!.n,
          attempts: this.store.all(
            'SELECT phase,state,outcome,charged_micros FROM web_provider_attempts WHERE principal_id=? ORDER BY phase,ordinal',
            input.principalId,
          ),
          operations: this.store.all(
            'SELECT status,quota_state FROM web_operations WHERE principal_id=?',
            input.principalId,
          ),
          // How each of the player's replies ended (code and stage only); empty before the end record is installed.
          ends: this.store.get("SELECT 1 FROM sqlite_master WHERE name='web_reply_ends'")
            ? this.store.all(
                `SELECT outcome,code,stage FROM web_reply_ends WHERE outcome IS NOT NULL AND operation_id IN
                (SELECT id FROM web_operations WHERE principal_id=?)`,
                input.principalId,
              )
            : [],
          objects,
          due: this.cleaner.nextDue(),
        };
      } else return new Response(null, { status: 404 });
      return Response.json(value);
    } catch (error) {
      return Response.json({ error: error instanceof DomainError ? error.code : String(error) }, { status: 409 });
    }
  }
}
export class WebRetentionReviewFixture extends WebRetentionFixture {}
export { default } from './cloudflare-business-worker.ts';
