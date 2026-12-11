import m1 from '../../apps/server/migrations/001_core.sql';
import m2 from '../../apps/server/migrations/002_dialogue_memory.sql';
import m3 from '../../apps/server/migrations/003_proactive_topics.sql';
import m4 from '../../apps/server/migrations/004_player_api.sql';
import m5 from '../../apps/server/migrations/005_admin.sql';
import m6 from '../../apps/server/migrations/006_memory_corrections.sql';
import m7 from '../../apps/server/migrations/007_groups.sql';
import m8 from '../../apps/server/migrations/008_memory_sources.sql';
import m9 from '../../apps/server/migrations/009_clarifications.sql';
import m10 from '../../apps/server/migrations/010_moments.sql';
import m11 from '../../apps/server/migrations/011_autonomy.sql';
import m12 from '../../apps/server/migrations/012_voice_delivery.sql';
import m13 from '../../apps/server/migrations/013_admin_voice_previews.sql';
import m14 from '../../apps/server/migrations/014_external_sources.sql';
import m15 from '../../apps/server/migrations/015_paced_delivery.sql';
import m16 from '../../apps/server/migrations/016_chat_interactions.sql';
import m17 from '../../apps/server/migrations/017_playtest_reset.sql';
import m18 from '../../apps/server/migrations/018_audition_expressions.sql';
import m19 from '../../apps/server/migrations/019_player_profiles.sql';
import m20 from '../../apps/server/migrations/020_relationship_events.sql';
import m21 from '../../apps/server/migrations/021_scenes.sql';
import m22 from '../../apps/server/migrations/022_autonomous_moments.sql';
import m23 from '../../apps/server/migrations/023_playtest_social.sql';
import m24 from '../../apps/server/migrations/024_moment_audience_groups.sql';
import m100 from '../../apps/server/web-migrations/100_web_instance.sql';
import m101 from '../../apps/server/web-migrations/101_stage_queue.sql';
import m102 from '../../apps/server/web-migrations/102_admission_order.sql';
import m103 from '../../apps/server/web-migrations/103_identity.sql';
import m104 from '../../apps/server/web-migrations/104_dispatch_ledger.sql';
import m105 from '../../apps/server/web-migrations/105_synthetic_voice_queue.sql';
import m106 from '../../apps/server/web-migrations/106_input_snapshot.sql';
import m107 from '../../apps/server/web-migrations/107_synthetic_private_audio.sql';
import m108 from '../../apps/server/web-migrations/108_vertical_candidate.sql';
import m109 from '../../apps/server/web-migrations/109_local_transport.sql';
import m110 from '../../apps/server/web-migrations/110_data_lifecycle.sql';
import m111 from '../../apps/server/web-migrations/111_invite_core.sql';
import m112 from '../../apps/server/web-migrations/112_invite_identity.sql';
import m113 from '../../apps/server/web-migrations/113_provider_offline.sql';
import m114 from '../../apps/server/web-migrations/114_stage_metrics.sql';
import m115 from '../../apps/server/web-migrations/115_memory_importance.sql';
import m116 from '../../apps/server/web-migrations/116_memory_embeddings.sql';
import m117 from '../../apps/server/web-migrations/117_cocreation.sql';
import m118 from '../../apps/server/web-migrations/118_player_logins.sql';
import m119 from '../../apps/server/web-migrations/119_preview_workbench.sql';
import m120 from '../../apps/server/web-migrations/120_memory_metadata_metrics.sql';
import m121 from '../../apps/server/web-migrations/121_signup_bonus.sql';
import m122 from '../../apps/server/web-migrations/122_chat_review.sql';
import m123 from '../../apps/server/web-migrations/123_model_choice.sql';
import m124 from '../../apps/server/web-migrations/124_model_settings.sql';
import m125 from '../../apps/server/web-migrations/125_invite_tiers.sql';
import m126 from '../../apps/server/web-migrations/126_legacy_invites_retired.sql';
import m127 from '../../apps/server/web-migrations/127_invite_codes_viewable.sql';
import m128 from '../../apps/server/web-migrations/128_stats.sql';
import m129 from '../../apps/server/web-migrations/129_cast.sql';
import m130 from '../../apps/server/web-migrations/130_stats_extras.sql';
import m131 from '../../apps/server/web-migrations/131_cocreation_points.sql';
import retention from './retention.sql';
import { createHash } from 'node:crypto';
import { ensure } from '../../packages/domain/errors.ts';

function replaceOnce(source: string, from: string, to: string) {
  ensure(source.split(from).length === 2, 'WEB_CLOUD_MIGRATION_SOURCE_CHANGED');
  return source.replace(from, to);
}

// workerd's SQLite lacks ALTER COLUMN ... DROP NOT NULL. For EMPTY initialization only,
// create these columns nullable from the start; final table/index/FK metadata is compared to Node.
const cloud100 = replaceOnce(
  replaceOnce(m100, 'input_message_id TEXT NOT NULL UNIQUE', 'input_message_id TEXT UNIQUE'),
  'ip_window_id TEXT NOT NULL REFERENCES',
  'ip_window_id TEXT REFERENCES',
);
const cloud108 = replaceOnce(m108, 'ALTER TABLE web_operations ALTER COLUMN ip_window_id DROP NOT NULL;', '');
const cloud110 = replaceOnce(m110, 'ALTER TABLE web_operations ALTER COLUMN input_message_id DROP NOT NULL;', '');

/** A new web authority is created empty from these; an existing one gains only the steps it lacks. Never adopts the old beta DO. */
export const webMigrations = [
  { version: 1, sql: m1 },
  { version: 2, sql: m2 },
  { version: 3, sql: m3 },
  { version: 4, sql: m4 },
  { version: 5, sql: m5 },
  { version: 6, sql: m6 },
  { version: 7, sql: m7 },
  { version: 8, sql: m8 },
  { version: 9, sql: m9 },
  { version: 10, sql: m10 },
  { version: 11, sql: m11 },
  { version: 12, sql: m12 },
  { version: 13, sql: m13 },
  { version: 14, sql: m14 },
  { version: 15, sql: m15 },
  { version: 16, sql: m16 },
  { version: 17, sql: m17 },
  { version: 18, sql: m18 },
  { version: 19, sql: m19 },
  { version: 20, sql: m20 },
  { version: 21, sql: m21 },
  { version: 22, sql: m22 },
  { version: 23, sql: m23 },
  { version: 24, sql: m24 },
  ...[
    cloud100,
    m101,
    m102,
    m103,
    m104,
    m105,
    m106,
    m107,
    cloud108,
    m109,
    cloud110,
    m111,
    m112,
    m113,
    m114,
    m115,
    m116,
    m117,
    m118,
    m119,
    m120,
    m121,
    m122,
    m123,
    m124,
    m125,
    m126,
    m127,
    m128,
    m129,
    m130,
    m131,
  ].map((sql, i) => ({
    version: 100 + i,
    sql:
      i === 5
        ? sql +
          `
      DROP TABLE web_external_attempts;
      ALTER TABLE web_external_attempts_next RENAME TO web_external_attempts;
      CREATE INDEX web_external_attempts_state ON web_external_attempts(dispatch_state,operation_id);
    `
        : sql,
  })),
];

// Separate EMPTY R2 authority. Keep Node113 and the inline workerd comparison fixture intact.
// R2 mode never writes audio blobs into SQL (including welcome/footer and known outputs).
let cloud113 = m113;
// Only the new cloud R2 store supports explicitly authorized uncapped production accounting.
cloud113 = replaceOnce(
  cloud113,
  'limit_micros INTEGER NOT NULL CHECK(limit_micros>0 AND limit_micros<=3000000)',
  'limit_micros INTEGER CHECK(limit_micros IS NULL OR (limit_micros>0 AND limit_micros<=3000000))',
);
for (const table of [
  'web_provider_outputs',
  'web_provider_media_assets',
  'web_provider_footer_assets',
  'web_provider_welcome_assets',
]) {
  const start = cloud113.indexOf(`CREATE TABLE ${table} (`);
  const end = cloud113.indexOf(') STRICT;', start) + ') STRICT;'.length;
  ensure(start >= 0 && end > start, 'WEB_CLOUD_MIGRATION_SOURCE_CHANGED');
  const source = cloud113.slice(start, end);
  let result = replaceOnce(
    source,
    'audio_bytes BLOB',
    'audio_ref_json TEXT CHECK(audio_ref_json IS NULL OR json_valid(audio_ref_json)), audio_bytes BLOB',
  );
  if (table === 'web_provider_outputs') {
    result = replaceOnce(
      result,
      'audio_bytes IS NULL AND spoken_text IS NULL',
      'audio_bytes IS NULL AND audio_ref_json IS NULL AND spoken_text IS NULL',
    );
    result = replaceOnce(
      result,
      'audio_bytes IS NOT NULL AND spoken_text IS NOT NULL',
      "audio_bytes IS NULL AND audio_ref_json IS NOT NULL AND json_extract(audio_ref_json,'$.sha256')=sha256 AND spoken_text IS NOT NULL",
    );
  } else {
    result = replaceOnce(result, 'audio_bytes BLOB NOT NULL', 'audio_bytes BLOB');
    result = replaceOnce(
      result,
      'CHECK(length(audio_bytes)=byte_length)',
      "CHECK(audio_bytes IS NULL AND audio_ref_json IS NOT NULL AND json_extract(audio_ref_json,'$.byteLength')=byte_length AND json_extract(audio_ref_json,'$.sha256')=sha256)",
    );
  }
  cloud113 = replaceOnce(cloud113, source, result);
}
cloud113 += `
CREATE TABLE cf_http_rates(key TEXT PRIMARY KEY,until_ms INTEGER NOT NULL,count INTEGER NOT NULL CHECK(count>0)) STRICT;
CREATE INDEX cf_http_rates_expiry ON cf_http_rates(until_ms);
`;
export const webR2Migrations = webMigrations.map((m) => (m.version === 113 ? { ...m, sql: cloud113 + retention } : m));

/** version + sha256 of every step, hashed exactly as the store hashes the SQL it applies and later verifies. */
const digests = (list: readonly { version: number; sql: string }[]) =>
  list.map((m) => ({ version: m.version, sha256: createHash('sha256').update(m.sql).digest('hex') }));
export const expectedWebMigrations = () => ({ inline: digests(webMigrations), r2: digests(webR2Migrations) });
