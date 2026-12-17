# Part 67 — dead-code sweep and a stronger dead-code check

This is the original sweep record. The later [owner review](cleanup-p4-checker.md#owner-review-test-only-exports)
removed `conicGradient` and the static `repliesLeft` helper, retaining the surrounding test cases.

Branch `claude/part-67-dead-code-sweep-8yvmyo`. No CSS changed (`main.css` is Part 68's). No migration file, migration list or table was
touched: `expected-migrations` is byte-identical to main (inline 56 + R2 56, last step 131 `a6f581dd…990a`; the operator's
`expected-migrations` output was diffed against main's). No prompt, policy or pinned hash changed. Budget, admission and alarm code,
admin pages under the admin audit and the meme dictionary data were left alone, apart from the admin items this Part named.

## How a deletion was proven

The Part's brief listed six contract files as "zero-reference"; that list was wrong for five of them (relative imports inside
`packages/contracts`). So every deletion here follows one rule, checked with the compiler, not grep:

1. **Delete it and typecheck** (`tsc` on all three projects). If nothing else needed editing, it is dead.
2. **If other code refers to it, the whole chain goes only if every link is unreachable from production.** Reachability was computed
   with the TypeScript checker from the five production entry points, `workers/web-cloudflare/{edge,business,budget,generation}.ts`
   and `apps/player-web/src/app/main.ts`: importing a file runs its top-level statements, and a function, interface or type alias is
   reached only when a reached node names it (aliases and re-exports followed one step at a time). 508 files and 9,845 declarations
   are reached. A candidate is deleted only if it is not reached **and** every reference to it comes from inside the deleted set (an
   import counts as inside only if every use of its binding is inside the set).
3. **Otherwise it stays** and is listed under "Referenced, not removed".
4. **No live code was rewritten to make the compiler happy.** The only edits outside deleted declarations are imports whose every use
   was a deleted declaration (`tsc --noUnusedLocals` against main shows no other new unused name).

The analysis ran as a scratch script (not committed); its verdict for every export of the tree was reviewed by hand for the items
below. After the deletions, `tsc` passes on all three projects with no other change, and `tsc --noUnusedLocals` differs from main
only by the four internals of section 5 (gone).

**Correction to an earlier draft of this branch.** It had deleted `autonomy.ts` (moving `AutonomyPolicy` into `index.ts`),
`playtest-social.ts` (inlining `RelationshipTestValues` into `relationships.ts`), `RandomSource` (editing `memory.ts`), the
`ISSUE_LABEL` re-export (editing `cast-view.ts`) and the beta entries 025–033 of `workers/cloudflare/migrations.ts`. Each of those
edited live code, so each was restored byte-for-byte from main.

## Lines

`.ts` + `.mjs` + `.sql`, whole tree: **292,253 → 290,218 (−2,035)**; the check grew by 234 lines and its test by 45.

| area (`git diff --numstat` against main) | removed | added |
|---|---:|---:|
| `packages/contracts` | 832 | 3 |
| `packages/domain` | 8 | 0 |
| `apps/player-web` (src + component tests) | 136 | 0 |
| `apps/server` | 25 | 2 |
| `tests/web` | 327 | 49 (new check tests) |
| `scripts`: four stale browser checks + their audit helper | 992 | 0 |
| `scripts/check-dead-exports.ts`, `check-web-all.ts` | 63 | 294 |
| `config/dead-exports-allowlist.json` | 20 | 96 |
| docs (`STATUS.md` → stub, two files → archive; this file) | 1,220 | 1,262 (archive) + this file |

## 1. The six contract files

| file | verdict | evidence |
|---|---|---|
| `admin-costs.ts` | **deleted** (161 lines, 24 types) | Zero references: no file imports it. Deleting it needed no other edit; typecheck passes. |
| `beta.ts` | **deleted** (chain) | Referenced by `player-api.ts:4` (`BetaRelease`, `PlayerAccount`). The chain: `BetaRelease` ← `player-api.ts` `PairingDescriptor`, `PairResult`, `BootstrapResult`; `PlayerAccount` ← `BootstrapResult` and `beta.ts` `AdminPlayerAccount`. None of `PairingDescriptor`, `PairResult`, `BootstrapResult`, `AdminPlayerAccount` is referenced by any other file, and none is reached from the five entry points (the only reached symbol of `player-api.ts` is `RecoveryPoint`, which names none of them). The other 5 types of `beta.ts` have no referrer at all. |
| `groups.ts` | **deleted** (chain) | Referenced by `player-api.ts:2` (`GroupSummary`). The chain: `GroupSummary` ← `BootstrapResult` (unreached, no referrer); `GroupMember` ← `GroupSummary`, `SendGroupReceipt`; `GroupRouting` ← `SendGroupReceipt`; `ReplyState` (`player-api.ts`, imported by `groups.ts:2`) ← `GroupMember`, `ConversationSummary` ← `BootstrapResult`. Every link unreached; nothing outside the chain refers to any of them. |
| `character-requests.ts` | **deleted** (chain) | Referenced by `player-api.ts:75` (`CharacterRequestCounts` in `BootstrapResult`, unreached, no referrer). It imports `player-api.ts` `CharacterSummary`, whose only other referrer is `BootstrapResult`. The other 4 types: referred to only from inside this file. |
| `playtest-social.ts` | **kept**, 49 → 4 lines | `RelationshipTestValues` is **live**: `relationships.ts:44` types `RelationshipContext.testOverride` with it, and `RelationshipContext` is reached (`apps/server/conversation/relationships.ts` builds it; the pinned v7 prompt documents the field). The file and that type stay as they were. Its other 7 types (`CreateFriendInput`, `CreateFriendReceipt`, `ReadConversationInput`, `ReadConversationReceipt`, `RelationshipTestInput`, `RelationshipTestReceipt`, `RelationshipTestState`) have no referrer outside the file and are unreached: deleted, with the three imports only they used. |
| `autonomy.ts` | **kept, untouched** | **Live**: `index.ts` imports and re-exports `AutonomyPolicy` and types `CharacterTemplate.autonomy` with it; `packages/domain/autonomy.ts` `validateAutonomy` asserts it, and `apps/server/characters/template-validation.ts` calls `validateAutonomy` in production (reached). Only the unrelated, unreferenced `DailyOpportunity` type in `packages/domain/autonomy.ts` was deleted (no referrer anywhere; typecheck passes without any other edit). |

`packages/contracts/web-v1.ts` is **kept** (261 → 48 lines): `web-provider.ts` imports `WebAudioStatus`, `WebErrorCode`,
`WebOperationStatus` and `WebTheme`, which are reached. `tests/web/fixtures/web-v1.ts` and `tests/web/unit/web-contract.test.ts`
were deleted: that test checks only the fixture's synthetic snapshots against each other, typed by `WebBootstrap`, `WebSyncPage`
and `WebSaveTrialReceipt`, which nothing outside the fixture uses. With them gone, 31 `web-v1.ts` types form an unreached chain
with no other referrer (listed in section 2).

## 2. Deleted symbols and their chains

Each line: symbol (← the deleted declarations that referred to it; "no referrer" = nothing outside its own declaration). Every symbol
here is unreached from the five entry points, and every referrer is itself in this list.

- `apps/player-web/src/services/account-admin-api.ts`: AdminGrant (no referrer).
- `apps/player-web/src/services/character-admin-api.ts`: CharacterSummary (no referrer).
- `apps/server/admin/web-system-status.ts`: SystemStatusView (no referrer).
- `apps/server/cloudflare/admin-assets.ts`: AdminAsset (no referrer).
- `apps/server/platform/store-boundary.ts`: GlobalStore (no referrer).
- `apps/server/platform/store-contract.ts`: ReadDatabase (no referrer); SQLOutputValue (no referrer); SQLRow (← ReadDatabase).
- `packages/contracts/admin-costs.ts`: CostBounds (← CostCallInput, CostCall); CostBudget (no referrer); CostBudgetInput (no referrer); CostCall (← CostCallPage, CostEvent); CostCallInput (no referrer); CostCallPage (no referrer); CostEvent (no referrer); CostFilters (← CostReport, CostCallPage); CostFunction (← CostCallInput, CostCall, CostFilters, CostReportGroup); CostGrouping (← CostReport); CostMicros (← CostPrice, CostBudget, CostCall, CostBudgetInput, CostReconciliationInput, CostTotals); CostObservation (← CostCall); CostOwner (← CostBudget, CostBudgetInput); CostPage (← CostReport, CostCallPage); CostPrice (no referrer); CostQuantityTotal (← CostTotals); CostReconciliationInput (no referrer); CostReport (no referrer); CostReportGroup (← CostReport); CostScope (← CostCallInput, CostCall); CostStage (← CostCallInput, CostCall); CostTotals (← CostReportGroup); CostUnit (no referrer); CostUsage (no referrer).
- `packages/contracts/audio.ts`: VoiceBenchmarkCase (no referrer).
- `packages/contracts/beta.ts`: AccountStatusInput (no referrer); AdminPlayerAccount (no referrer); BetaPairInput (no referrer); BetaRelease (← player-api.ts#PairingDescriptor, player-api.ts#PairResult, player-api.ts#BootstrapResult); PlayerAccount (← AdminPlayerAccount, player-api.ts#BootstrapResult); ReplyGroup (← ReplyGroupPage); ReplyGroupPage (no referrer).
- `packages/contracts/character-requests.ts`: CharacterRequest (← CharacterRequestPage, CharacterRequestReceipt); CharacterRequestAction (no referrer); CharacterRequestCounts (← CharacterRequestPage, player-api.ts#BootstrapResult); CharacterRequestPage (no referrer); CharacterRequestReceipt (no referrer).
- `packages/contracts/cocreation-relations.ts`: RelationRating (no referrer).
- `packages/contracts/generation-rpc.ts`: GenerationBinding (no referrer); GenerationSession (← GenerationBinding).
- `packages/contracts/groups.ts`: CreateGroupInput (no referrer); CreateGroupReceipt (no referrer); GroupMember (← GroupSummary, SendGroupReceipt); GroupRouting (← SendGroupReceipt); GroupSummary (← CreateGroupReceipt, player-api.ts#BootstrapResult); SendGroupInput (no referrer); SendGroupReceipt (no referrer).
- `packages/contracts/index.ts`: AudioRequest (no referrer); AudioResult (no referrer); CharacterSelection (← player-api.ts#WorldSetupInput); MemoryCandidate (no referrer).
- `packages/contracts/media.ts`: VoiceMessageState (← VoiceRetryReceipt); VoiceProfile (← VoiceProfileRecord); VoiceProfileRecord (no referrer); VoiceRetryInput (no referrer); VoiceRetryReceipt (no referrer).
- `packages/contracts/player-api.ts`: BootstrapResult (no referrer); CharacterSummary (← character-requests.ts#CharacterRequest, BootstrapResult); ConversationSummary (← BootstrapResult); HistoryPage (no referrer); PairingDescriptor (no referrer); PairInput (no referrer); PairResult (no referrer); ReplyState (← groups.ts#GroupMember, ConversationSummary); SendMessageInput (no referrer); SyncPage (no referrer); WorldSetupInput (no referrer).
- `packages/contracts/playtest-social.ts`: CreateFriendInput (no referrer); CreateFriendReceipt (no referrer); ReadConversationInput (no referrer); ReadConversationReceipt (no referrer); RelationshipTestInput (no referrer); RelationshipTestReceipt (no referrer); RelationshipTestState (no referrer).
- `packages/contracts/profile.ts`: AssociationSelection (← SavePlayerProfileInput); PlayerProfileReceipt (no referrer); SavePlayerProfileInput (no referrer).
- `packages/contracts/provider-calls.ts`: SynchronousProviderMeter (no referrer); SynchronousProviderReservation (← SynchronousProviderMeter).
- `packages/contracts/relationships.ts`: RelationshipCorrectionInput (no referrer); RelationshipCorrectionReceipt (no referrer); RelationshipJournalItem (← RelationshipJournalPage); RelationshipJournalPage (no referrer).
- `packages/contracts/scenes.ts`: EndSceneInput (no referrer); EndSceneReceipt (no referrer); SceneEvent (← ScenePage); ScenePage (no referrer).
- `packages/contracts/speech-profile.ts`: DailyLife (no referrer).
- `packages/contracts/web-provider.ts`: WebProviderError (no referrer).
- `packages/contracts/web-rehearsal.ts`: RehearsalV8Set (no referrer).
- `packages/contracts/web-v1.ts`: WebAccess (← WebBootstrap, WebSyncEvent); WebAccessKind (← WebAccess); WebApiError (no referrer); WebAudio (← WebMessage, WebSyncEvent); WebBootstrap (no referrer); WebCharacter (← WebBootstrap); WebConversation (← WebBootstrap); WebHistoryPage (← WebTrialArchiveHistory); WebId (← WebAccess, WebCharacter, WebConversation, WebAudio, WebMessage, WebOperation, WebBootstrap, WebSendInput, WebSendAction, WebRegisterInput, WebLoginInput, WebInviteRedeemInput, WebHistoryPage, WebTrialArchive, WebSaveTrialInput, WebSaveTrialReceipt, WebTrialArchiveHistory, WebReadReceipt, WebListenedReceipt, WebMemorySummary, WebMemoryPage, WebMemoryCorrectionInput, WebSyncEvent, WebApiError); WebInviteRedeemInput (no referrer); WebListenedReceipt (no referrer); WebLoginInput (no referrer); WebMemoryCorrectionInput (no referrer); WebMemoryCorrectionReceipt (no referrer); WebMemoryPage (no referrer); WebMemorySummary (← WebMemoryPage, WebMemoryCorrectionReceipt); WebMessage (← WebHistoryPage, WebSyncEvent); WebOperation (← WebSendReceipt, WebSyncEvent); WebReadReceipt (no referrer); WebRegisterInput (no referrer); WebSaveTrialInput (no referrer); WebSaveTrialReceipt (no referrer); WebSendAction (no referrer); WebSendDraft (← WebSendAction); WebSendInput (← WebSendDraft); WebSendReceipt (← WebSendAction); WebSyncEvent (← WebSyncPage); WebSyncPage (no referrer); WebTrialArchive (← WebSaveTrialReceipt, WebTrialArchivePage); WebTrialArchiveHistory (no referrer); WebTrialArchivePage (no referrer).
- `packages/domain/autonomy.ts`: DailyOpportunity (no referrer).

## 3. Referenced, not removed

| symbol | why it stays |
|---|---|
| `packages/contracts/autonomy.ts` (file), `AutonomyPolicy` | live (section 1) |
| `packages/contracts/playtest-social.ts` (file), `RelationshipTestValues` | live (section 1) |
| `index.ts` `RandomSource` | only `apps/server/memory/memory.ts:6` refers to it, by an import it never uses. Removing it means editing that live file. Allow-listed (Part 67). |
| `cast-model.ts` `ISSUE_LABEL` (re-export) | only `cast-view.ts:32` refers to it, by an import it never uses (admin page code). Allow-listed (Part 68). |
| `removeCharacter`, `conicGradient`, `probeModelKeys` | used only by tests that also test other code (section 4); deleting them would mean editing those tests. Allow-listed. |
| `repliesLeft` (`player-models.ts`) | only the shared price-table test calls it. Allow-listed (Part 67). |
| `PointsReader`, `fallbackRequested` | admission code (Part 66b in flight). Allow-listed (66b). |
| `AdoptBox`, `confirmDialog`, `COMPARE_SIDES` | admin page code under the admin audit. Allow-listed (68). |
| re-exports `web-account-admin.ts` `AdminPermission`, `web-unknown-calls.ts` `UnknownCallRow`, `recovery.ts` `parseRecoveryPoint`, `web-retention.ts` `AgeBucket`/`RetentionPhase`, `web-provider-budget.ts` `Provider` | the reachability analysis finds no importer of these re-exports, but they were not in this Part's list and two sit in alarm/budget code: left for a later Part. The dead-export check does not report them (the names are used in their own files). |
| beta migrations `apps/server/migrations/025–033`, the beta branches of `platform/store.ts`, entries 25–33 of `workers/cloudflare/migrations.ts` | see section 7 |

## 4. Allow-listed retired helpers

| helper | result | test deleted with it |
|---|---|---|
| `codesCsv` (`invite-tiers-view.ts`) | deleted | `invite-tiers-view.test.ts` › `22a the CSV holds codes only` (its only assertion is `codesCsv`) |
| `splitPane` (`admin/ui/split-pane.ts`, whole file) | deleted | `admin-ui.test.ts` › `split pane: both panes exist, …` (only `splitPane`) |
| `suggestAdoptDraft` (`cocreation-adopt.ts`) | deleted | `web-cocreation.test.ts` › `adoption suggestions: a dialogue answer reads as a script …` (only `suggestAdoptDraft`) |
| `removeCharacter` (`cast-model.ts`) | **kept** (allow-list, Part 67) | none: `console-24b4` › `removing a character or a person …` also pins `removePerson`; `web-admin-59`'s merge test uses it to show a pair note goes with its character |
| `conicGradient` (`chart-math.ts`) | **kept** (allow-list, Part 67) | none: `console-24b1`'s chart arithmetic test also pins `peakOf` and `linePath` |
| `probeModelKeys` (`web-model-settings.ts`) | **kept** (allow-list, Part 66b) | none: `web-byok-rehearsal-64` › `64 the business side …` pins it with `probeModelAvailability`; admission code |
| `suggestMeme` | kept on purpose; entry now says Part 37c-2 | — |
| `apps/server/memory/memory-review.ts` | kept on purpose; entry now says Part 38 | — |

Each of the three deleted helpers was referenced only by its own test before deletion; after deleting helper + test, typecheck passes
with no other edit.

## 5. Unused internal declarations

`problemBox`, `isEmptyDraft` (`admin/cast/cast-view.ts`), `yesNo` (`admin/system-view.ts`), `isObj` (`contracts/cast-merge.ts`):
deleted. `tsc --noUnusedLocals` names each as never read; nothing else changed except `cast-view.ts`'s `CastFileProblem` import, which
only `problemBox` used. The ~120 other unused locals `--noUnusedLocals` lists on main (mostly admin pages and admission code) are out
of scope and untouched.

## 6. Stale browser scripts

Deleted: `scripts/check-web-admin-24b7c-browser.ts` + `scripts/admin-layout-audit-24b7c.ts` (its only importer),
`scripts/check-web-cast-file-browser.ts`, `scripts/check-web-console-24b2-browser.ts` (992 lines). Their SKIP entries in
`check-web-all.ts` are gone (the map is empty now), and so is the `check:web:admin-24b7c` line in `package.json`. All three were already
skipped by `check:web:all`; the 24b-3/24b-6 console checks cover those pages.

## 7. Beta-only migrations 025–033: NOT deleted

The web instance cannot reach them (`WEB_BETA_MODE_CONFLICT`; the Cloudflare web schema takes `base.slice(0, 24)`). But a live test
needs them: `tests/web/unit/platform/web-store.test.ts` › `web store rejects original, beta, wrong identity and symlink aliases before writing`
builds a real beta database (`new Store(path, { beta: true })`, which runs 025–033) and proves `WebStore` refuses it. So the
migrations and the beta branches of `apps/server/platform/store.ts` stay. The entries 25–33 of `workers/cloudflare/migrations.ts`
also stay: the array is live (reached) and only the run-time `slice(0, 24)`, not the compiler, shows they are unused.

## 8. Docs

`docs/STATUS.md`, `docs/PART_22X_REMOVALS.md` and `docs/DEAD_CODE_INVENTORY.md` are archived verbatim, in that order, in
`docs/archive/status-removals-dead-code-before-part-67.md`. `docs/STATUS.md` stays as a short stub (the current "source preview / known
limitations" block plus pointers): README links it, code comments cite it, and `web-writer-tuning-37a3.test.ts` reads it (the pins that
test checks are in `docs/status/part-58.md`, which it also reads). `docs/status/part-*.md` are unchanged.

## 9. The check (`scripts/check-dead-exports.ts`, run by `pnpm check` and `tests/web/unit/platform/dead-exports.test.ts`)

- **Types and interfaces** are checked like values (`export interface`, `export type`, `export type { … }`). A type-only import and
  `import('./x.ts').T` count as uses.
- **An import whose binding the file never uses is not a use**, so a dead chain shows up in one run (that is how `RandomSource`,
  `ISSUE_LABEL`, `COMPARE_SIDES`, `confirmDialog` and `fallbackRequested` were found).
- **Use in the declaring file counts only outside the declaration itself** (a recursive type or function does not keep itself), and
  a property or method signature with the same name is not a use (this found `repliesLeft`, hidden before by the `repliesLeft` field
  of `ModelChoiceInfo`).
- `.mjs` test workers are part of the import graph.
- **Scripts**: a `scripts/*.ts` must be reached from a `package.json` script, from the browser checks `check-web-all.ts` runs (its SKIP
  map is read from the AST and excluded), from any file outside `scripts/`, or from a reached script (import, or a string naming the
  file, as a spawn does). The four manual tools (`measure-first-screen-48`, `shoot-part-36-board`, `shoot-part-44-names`,
  `shoot-player-pages-31b`) are allow-listed under `scripts`.
- **Every allow-list entry needs a `reason` (10+ characters) and a `part`** (`/^\d+[a-z0-9-]*$/`, e.g. `66b`, `37c-2`); an entry
  without either throws. Stale entries (export or script) fail.
- **CSS, report only**: class selectors in `apps/player-web/src/styles/main.css` whose name appears nowhere else in
  `apps/player-web/src`; a class starting with a prefix the source completes at run time (`` `x-${…}` ``, `'x-' + …`) is listed
  apart as "maybe dynamic". `node scripts/check-dead-exports.ts --css` prints the list; the normal run prints the counts. Never fails.

Tests added (none edited): `67 exported types count …`, `67 every script is reached …`, `67 an allow-list entry without a reason or a
part fails`, `67 the CSS report lists …`.

## Tests deleted (each with the code it solely tested)

1. `tests/web/unit/web-contract.test.ts` (whole file) + `tests/web/fixtures/web-v1.ts`: tested only the synthetic fixture and the
   test-only `WebBootstrap` / `WebSyncPage` / `WebSaveTrialReceipt` types.
2. `apps/player-web/tests/components/admin-operations/invite-tiers-view.test.ts` › `22a the CSV holds codes only`: only `codesCsv`.
3. `apps/player-web/tests/components/admin-ui/admin-ui.test.ts` › `split pane: …`: only `splitPane`.
4. `tests/web/unit/cocreation/web-cocreation.test.ts` › `adoption suggestions: …`: only `suggestAdoptDraft`.

## For Part 68: classes in main.css with no use in apps/player-web/src

177 unused:

```
.ad-compact .ad-file-name .admin-danger-solid .admin-fill .admin-icon .admin-members-wide .admin-nav-collapse
.admin-nav-collapse-text .admin-new-member .admin-pick-meta .admin-split .admin-split-detail .admin-split-divider
.admin-split-list .arc-hint .avatar-name .bl-window .brand-mark .cc-adopt .cc-adopt-help .cc-bubble .cc-bubble-in .cc-bubble-out
.cc-bubble-row .cc-card-open .cc-example .cc-hint .cc-link .cc-note .cc-note-box .cc-pair-face .cc-pair-line .cc-pair-roll
.cc-pair-select .cc-pair-situation .cc-rel-again .cc-rel-chip .cc-rel-chips .cc-rel-menu .cc-rel-plus-wrap .cc-row-head
.cc-save-note .cc-target-list .cc-target-pair .cc-target-value .cn-chip .cn-chip-input .cn-chips .cn-grid .cn-situation
.cost-cards .cost-chart-bar .cost-dated .cost-models .cs-adder .cs-bar .cs-card-open .cs-chip-static .cs-feel .cs-group-card
.cs-item-tools .cs-lived .cs-start-actions .face-line .kv-row .legal-draft .legal-todo .members-layout .members-side
.members-table .mi-buttons .mi-login .mi-quota .mm-use-hit .models-actions .models-recent .models-status .mp-blurb .ov-bar
.ov-body .ov-chart .ov-chart-bar .ov-chart-tools .ov-chip .ov-data .ov-dot .ov-empty .ov-legend .ov-pair .ov-pane .ov-pie
.ov-pie-disc .ov-pie-hole .ov-pie-list .ov-pie-name .ov-pie-row .ov-pie-total .ov-pie-unit .ov-rdot .ov-reload .ov-split-name
.ov-split-row .ov-split-rows .ov-split-value .ov-table .ov-today .ov-yesterday .overview-card .overview-cards .overview-label
.overview-links .overview-sub .overview-warnings .page-kicker .permission-help .points-grid .points-main .profile-diff .pt-reset
.share-actions-row .sp-hint .stat-active .stat-character .stat-character-count .stat-character-name .stat-character-sub
.stat-characters .stat-characters-box .stat-detail .stat-kpis .stat-pair .stat-share .stat-share-fill .stat-share-text
.tiers-actions .tiers-chips .tiers-codes .tiers-col-actions .tiers-col-created .tiers-col-name .tiers-col-num .tiers-col-tier
.tiers-create-inner .tiers-create-wrap .tiers-danger .tiers-dcol-action .tiers-dcol-at .tiers-dcol-code .tiers-dcol-player
.tiers-dcol-serial .tiers-dcol-state .tiers-dcol-until .tiers-detail-actions .tiers-detail-head .tiers-edit .tiers-fresh
.tiers-layout .tiers-list-head .tiers-main .tiers-new .tiers-shown .tiers-shown-actions .tiers-side .tiers-summary .tiers-wrap
.vc-kv .vc-origin .vc-prepare .vc-upload .vc-voice .vc-why .wb-card-head .wb-card-meta .wb-chip .wb-list .wb-rail .wb-rail-item
```

33 maybe built at run time (check before deleting):

```
.acct-login .bc-charhead .cc-chip-archived .cc-chip-new .cc-chip-processed .cc-set-archived .cc-set-new .cc-set-processed
.is-bonus .is-cocreation_adopted .is-cocreation_note .is-daily_refill .is-dark .is-dislikes .is-grant .is-likes .is-plain
.is-player .is-registered .is-reset .mm-chip-invalid .mm-chip-ok .mm-chip-update .seg-m .sys-budget-card .sys-card .sys-flag
.sys-flag-name .sys-flag-value .sys-pair .sys-reload .sys-top .sys-wide
```
