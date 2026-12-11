# Data boundary

The Cloudflare business database has two sources of schema. Its numbered ledger contains base migrations **001–024** and web migrations **100–131**: **56 steps per variant** (inline or R2). Runtime installers then create additional tables, including character catalogs, broadcast and share records. Some installers depend on a feature flag. A release can therefore add tables without changing the migration digest.

**Measured scope:** the offline production-topology fixture has **320 application tables** after setup and a conversation, excluding SQLite and Cloudflare internal tables. This is a count of one initialized business object, not of both Durable Objects or every live configuration. The older 174-entry survey included transient rename targets and stopped at migration 118; it was never a count of the deployed schema.

## Ownership

- **Player-scoped:** reach private rows through the player's world, or through an operation owned by that principal. Pass that context to `UserStore` and constrain the query itself; the wrapper alone does not enforce isolation.
- **Shared:** catalog, administrator permissions, quotas and scheduler state do not belong to an individual player. The budget object's reservation and settlement ledger is separate from the business database. Private media objects in R2 are not SQLite tables.
- **Reply ends:** the runtime step `web_reply_ends_schema` creates `web_reply_ends` (one row per reply that ended failed or cancelled: a fixed code, a stage, the provider name, times, queue and run milliseconds, whether the budget guard refused; keyed by the reply's own id, no player, world or conversation id, no content) and `web_reply_hours` (counts and durations per UTC hour, including the budget breaker and alarm no-progress events; no id of any kind). The retention plan keeps the first as a shell and the second as anonymous operational data, and the character-deletion audit lists `web_reply_ends` as allowed. Details and codes: [`status/part-70.md`](status/part-70.md).
- **Historical:** a table's presence does not prove a live reader or writer. The [earlier per-table survey](archive/DATA_BOUNDARY-before-cleanup-p2.md) records ownership evidence for older schemas; check current readers, writers and purge paths before reusing a table.

To repeat the count, use an offline initialized business object and count schema entries with `type='table'`, excluding names matching the SQLite GLOB patterns `sqlite_*` and `_cf_*`. Count metadata only; do not export rows.
