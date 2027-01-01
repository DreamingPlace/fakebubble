import { WebRetentionFixture } from './cloudflare-retention-worker.ts';
import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import type { PrivateBucket } from '../../../apps/server/cloudflare/media-objects.ts';
import { WebAccountAdmin } from '../../../apps/server/admin/web-account-admin.ts';
import {
  characterProfileHash,
  installWebCharacterCatalog,
  publishedWebCharacters,
} from '../../../apps/server/characters/web-character-catalog.ts';
import { installWebCharacterDeletion } from '../../../apps/server/characters/web-character-deletion-schema.ts';
import { WebCharacterDeletion } from '../../../apps/server/characters/web-character-deletion.ts';
import {
  installWebGroupEvents,
  installWebGroupRenames,
  installWebGroups,
} from '../../../apps/server/groups/web-groups-schema.ts';
import { installWebGroupReplies } from '../../../apps/server/groups/web-group-replies-schema.ts';
import { installWebAdminSchema } from '../../../apps/server/admin/web-admin-schema.ts';
import { playerBilling } from '../../../apps/server/admission/web-billing.ts';
import { lockedCharacterIds } from '../../../apps/server/admission/web-guest-lock.ts';
import { accountLedgerColumns } from '../../../apps/server/characters/web-character-deletion-audit.ts';
import {
  installWebAvailability,
  setWebCharacterAvailability,
} from '../../../apps/server/characters/web-character-availability.ts';
import { routes } from './worker-fixture.ts';

const ledgers = Object.keys(accountLedgerColumns);

/** Offline operators for destructive/racing tests; never reachable through a deployable entry. */
export class WebCharacterDeletionFixture extends WebRetentionFixture {
  private readonly deletion: WebCharacterDeletion;
  private readonly actor: { memberId: string; sessionId: string };
  constructor(ctx: { storage: DurableSQLStorage }, env: { MEDIA: PrivateBucket }) {
    super(ctx, env);
    installWebAdminSchema(this.store);
    const accounts = new WebAccountAdmin(this.store, this.clock, 'https://fixture.invalid');
    installWebCharacterCatalog(this.store);
    installWebCharacterDeletion(this.store);
    installWebGroups(this.store);
    installWebGroupEvents(this.store);
    installWebGroupRenames(this.store);
    installWebGroupReplies(this.store);
    this.deletion = new WebCharacterDeletion(this.store, this.clock);
    let actor = this.store.get<{ memberId: string; sessionId: string }>(
      'SELECT member_id memberId,session_id sessionId FROM web_admin_session_members LIMIT 1',
    );
    if (!actor) {
      const login = accounts.login(accounts.issueLoginGrant().token, 'https://fixture.invalid');
      actor = accounts.authorize(login.cookie, login.csrf, 'https://fixture.invalid');
    }
    this.actor = actor;
    installWebAvailability(this.store);
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    const next = super.fetch.bind(this);
    if (path === '/stats/counters')
      return Response.json(
        this.store.all(
          "SELECT day,metric,character_id characterId,model,value FROM web_stats_daily WHERE metric<>'stats_started' ORDER BY metric,day,character_id,model",
        ),
      );
    if (path.startsWith('/ledger/'))
      return routes(request, '/ledger/', next, ['detail', 'retryAfterMs'], this.ledgerRoute.bind(this));
    if (path.startsWith('/offline/'))
      return routes(request, '/offline/', next, ['detail'], this.offlineRoute.bind(this));
    return routes(request, '/deletion/', next, ['detail', 'retryAfterMs'], this.deletionRoute.bind(this));
  }
  /** Previews, starts and sweeps a deletion, and reads what it left. */
  private async deletionRoute(path: string, body: Record<string, any>): Promise<unknown> {
    const id = body.characterId ?? 'wei-guagua';
    let value: unknown;
    if (path === '/deletion/preview') value = this.deletion.preview(id);
    else if (path === '/deletion/start') value = this.deletion.start(this.actor, id, body.input);
    else if (path === '/deletion/sweep') {
      await this.deletion.sweep();
      value = this.deletion.status(id);
    } else if (path === '/deletion/status') value = this.deletion.status(id);
    else if (path === '/deletion/unknown') {
      this.store.all('CREATE TABLE IF NOT EXISTS cf_deletion_unknown(world_id TEXT,conversation_id TEXT,body TEXT)');
      if (body.clear) this.store.run('DELETE FROM cf_deletion_unknown');
      else
        this.store.run(
          `INSERT INTO cf_deletion_unknown SELECT world_id,conversation_id,'unexpected private content'
        FROM web_operations WHERE principal_id=? AND character_id=? LIMIT 1`,
          body.principalId,
          id,
        );
      value = { changed: true };
    } else if (path === '/deletion/state')
      value = {
        scopes: this.store.all('SELECT * FROM web_character_deletion_scopes ORDER BY world_id,conversation_id'),
        gates: this.store.all('SELECT * FROM web_character_purge_gate'),
        catalog: this.store.all('SELECT character_id FROM web_character_catalog ORDER BY position'),
        fk: this.store.all('PRAGMA foreign_key_check'),
        external: this.store.all(
          `SELECT dispatch_state,receipt_json,usage_json,receipt_digest,usage_digest FROM web_external_attempts
        WHERE operation_id IN (SELECT id FROM web_operations WHERE principal_id=? AND character_id=?)`,
          body.principalId,
          id,
        ),
      };
    else return new Response(null, { status: 404 });
    return value;
  }
  /** Seeds the account-level ledgers, reads them back, holds a retention gate, changes a schema. */
  private async ledgerRoute(path: string, body: Record<string, any>): Promise<unknown> {
    const now = this.clock.now();
    let value: unknown;
    if (path === '/ledger/seed') {
      const op = this.store.get<{ id: string; world_id: string }>(
        'SELECT id,world_id FROM web_operations WHERE principal_id=? ORDER BY created_at LIMIT 1',
        body.principalId,
      )!;
      const rows: Record<string, () => void> = {
        player_profile_versions: () =>
          this.store.run(
            'INSERT INTO player_profile_versions VALUES (?,1,\'{"nickname":"小明"}\',?)',
            op.world_id,
            now,
          ),
        player_profile_requests: () =>
          this.store.run("INSERT INTO player_profile_requests VALUES (?,'req-24g','hash-24g',1)", op.world_id),
        web_groups: () =>
          this.store.run(
            "INSERT INTO web_groups VALUES ('group-24g',?,?,'周末小队','req-24g',?,?,?)",
            body.principalId,
            op.world_id,
            'a'.repeat(64),
            now,
            now,
          ),
        web_free_operations: () =>
          this.store.run("INSERT INTO web_free_operations VALUES (?,?,'bonus',NULL)", op.id, body.principalId),
        web_points_events: () =>
          this.store.run(
            `INSERT INTO web_points_events(principal_id,operation_id,source,reason,delta,price_version,created_at)
            VALUES (?,?,'spend','reply',-3,1,?)`,
            body.principalId,
            op.id,
            now,
          ),
        web_operation_models: () =>
          this.store.run(
            "INSERT INTO web_operation_models VALUES (?,'deepseek',?,3,1,1,'deepseek','m-draft','deepseek','m-review',1,?)",
            op.id,
            body.voice === 1 ? 1 : 0, // a real operation orders the voice (1); the older seeds keep 0
            now,
          ),
        web_group_replies: () => this.store.run('INSERT INTO web_group_replies VALUES (?,?,20)', op.id, op.id),
        web_provider_backups: () =>
          this.store.run(
            "INSERT INTO web_provider_backups VALUES (?,'draft',0,'gemini','m-backup','HTTP_429',7,?)",
            op.id,
            now,
          ),
      };
      // A signed-up player: the bonus row makes the principal a points account (principal id only; no scoped column).
      this.store.run('INSERT OR IGNORE INTO web_signup_bonus VALUES (?,?)', body.principalId, now);
      // A request row needs its version (foreign key); the others stand alone.
      const wanted: string[] = body.tables ?? ledgers;
      if (wanted.includes('player_profile_requests') && !wanted.includes('player_profile_versions'))
        rows.player_profile_versions!();
      for (const table of ledgers) if (wanted.includes(table)) rows[table]!();
      value = { operationId: op.id, worldId: op.world_id };
    } else if (path === '/ledger/snapshot')
      value = Object.fromEntries(ledgers.map((t) => [t, this.store.all(`SELECT * FROM ${t} ORDER BY rowid`)]));
    else if (path === '/ledger/gate') {
      const world = this.store.get<{ world_id: string }>(
        'SELECT world_id FROM web_principals WHERE id=?',
        body.principalId,
      )!;
      if (body.on)
        this.store.run('INSERT INTO web_retention_purge_gate VALUES (?,?,1)', body.principalId, world.world_id);
      else this.store.run('DELETE FROM web_retention_purge_gate');
      value = { on: !!body.on };
    } else if (path === '/ledger/alter') {
      ledgers.includes(body.table) ||
        (() => {
          throw new Error('not a ledger');
        })();
      this.store.all(`ALTER TABLE ${body.table} ADD COLUMN extra_24g TEXT`);
      value = { altered: body.table };
    } else if (path === '/ledger/billing') {
      // The model-choice feature is a Worker var in production; switch it on for this one read only.
      const flags = this.store as unknown as { publicFreeTier?: boolean; playerModelChoice?: readonly string[] };
      const saved = { free: flags.publicFreeTier, models: flags.playerModelChoice };
      Object.assign(flags, { publicFreeTier: true, playerModelChoice: ['deepseek', 'gemini', 'xai'] });
      try {
        value = playerBilling(this.store as never, now, body.principalId, {});
      } finally {
        Object.assign(flags, { publicFreeTier: saved.free, playerModelChoice: saved.models });
      }
    } else return new Response(null, { status: 404 });
    return value;
  }
  /** 下线 / 重新上线 as the owner, what survives, the guest lock, an in-flight operation. */
  private async offlineRoute(path: string, body: Record<string, any>): Promise<unknown> {
    let value: unknown;
    if (path === '/offline/set')
      value = setWebCharacterAvailability(
        this.store,
        this.clock.now(),
        this.actor,
        body.characterId,
        body.action,
        body.input,
      );
    else if (path === '/offline/state')
      value = {
        catalog: publishedWebCharacters(this.store).map((c) => [c.characterId, c.position, c.version]),
        templates: this.store.all('SELECT id,version FROM character_templates ORDER BY id'),
        versions: this.store.get<{ n: number }>('SELECT count(*) n FROM web_character_versions')!.n,
        bindings: this.store.get<{ n: number }>('SELECT count(*) n FROM web_provider_voice_bindings')!.n,
        audit: this.store.all<{ action: string; target_id: string }>(
          "SELECT action,target_id FROM web_admin_audit WHERE action LIKE 'character-o%' ORDER BY seq",
        ),
        requests: this.store.get<{ n: number }>('SELECT count(*) n FROM web_availability_requests')!.n,
        conversations: this.store.all(
          "SELECT private_character_id id FROM conversations WHERE kind='private' ORDER BY id",
        ),
        messages: this.store.get<{ n: number }>('SELECT count(*) n FROM messages')!.n,
      };
    else if (path === '/offline/lock') {
      Object.assign(this.store, { guestOneCharacter: body.on !== false });
      value = lockedCharacterIds(this.store, body.principalId, this.clock.now());
    } else if (path === '/offline/untrial') {
      // Test operator: the legacy counted-trial lock (trial_character_id, TRIAL_CHARACTER_LOCKED) is a different rule from the
      // guest lock; this stands for a guest that is not on the counted trial, so only the 26a lock is under test.
      this.store.run('UPDATE web_principals SET trial_character_id=NULL WHERE id=?', body.principalId);
      value = { cleared: true };
    } else if (path === '/offline/inflight') {
      // The operation is left exactly as admitted (status 'accepted' or later, never published): it is in flight.
      value = this.store.all(
        'SELECT status FROM web_operations WHERE character_id=? ORDER BY created_at',
        body.characterId,
      );
    } else if (path === '/offline/fill') {
      // Fill every free slot with a throwaway but internally consistent catalog row, so a 重新上线 finds none free.
      const base = publishedWebCharacters(this.store)[0]!;
      const free = Array.from({ length: 15 }, (_, i) => i).filter(
        (i) => !this.store.get('SELECT 1 FROM web_character_catalog WHERE position=?', i),
      );
      for (const position of free) {
        const profile = structuredClone({ template: base.template, presentation: base.presentation });
        profile.template.id = `filler-${position}`;
        this.store.run(
          'INSERT INTO character_templates VALUES (?,?,?)',
          profile.template.id,
          profile.template.version,
          JSON.stringify(profile.template),
        );
        this.store.run(
          'INSERT INTO web_character_versions VALUES (?,?,?,?,NULL)',
          profile.template.id,
          profile.template.version,
          JSON.stringify(profile),
          characterProfileHash(profile),
        );
        this.store.run(
          'INSERT INTO web_character_catalog VALUES (?,?,?)',
          profile.template.id,
          profile.template.version,
          position,
        );
      }
      value = { filled: free.length };
    } else if (path === '/offline/force') {
      // Test operator only: take the catalog row away without the guarded action (an offline character with work in flight).
      this.store.run('DELETE FROM web_character_catalog WHERE character_id=?', body.characterId);
      value = { forced: true };
    } else return new Response(null, { status: 404 });
    return value;
  }
}
export { default } from './cloudflare-business-worker.ts';
