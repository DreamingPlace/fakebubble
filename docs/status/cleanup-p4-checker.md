# Symbol-aware dead exports

Compared with `5cc45086` on Node 24.22.3, Corepack 0.36.0 and pnpm 11.19.0.
No production files, compiler flags, scheduler, test expectations, manual tools or migration inputs changed.

## Policy and output

One graph, two questions:

- **Existing gate:** is there a direct non-test reader, an internal read outside the declaration, or a named
  forwarding edge? The binding must match, not just the spelling. Side-effect imports initialize modules;
  they do not read every export. The raw result still includes externally bound Worker exports and test seams
  so the original allow-list and its stale-entry checks remain meaningful. Script discovery, ownership/reason
  validation and the report-only CSS analysis remain separate from reachability policy.
- **Report only:** which roots actually need this export path, and which need the declaration? Making every
  unconsumed path fail would already conflict with the six paths below. Neither a cycle nor a re-export is a
  root. An internal call can reach a declaration without crossing its public path. No new allowances or
  production edits. Do not infer deletion safety from either result.

The existing `--json` output adds `usage` (one row per explicit non-test export) and `unresolved` (source sites).
`consumers` are direct reference sites by file, including references in dormant bodies; `forwardedBy` lists
named forwarding files. `origins` records the roots that actually propagate to the path. Compare its summary
`usage` with `declaration` for the underlying binding. A test-only **path** does not imply a test-only
**implementation**. Implicit star names are resolved on demand, not materialized as additional declarations.

Production starts at the four Worker modules under `workers/web-cloudflare/{edge,business,budget,generation}.ts`
(including externally callable value exports) and `apps/player-web/src/app/main.ts`, including the share and
admin lazy loads. The local Node launchers are `scripts/web-v1.ts` and `scripts/web-provider.ts`; other independently reached
tools and directly invocable CLI guards carry a script origin. Test-only script imports are sufficient for
script discovery, not proof of an independent command or a production root. Test module initialization, fixture Worker
exports and .mjs workers carry the test origin. Type edges count for source reachability, not bundle inclusion.
A non-production origin is not a removal recommendation.

Limits: class bodies and closures are conservative, not per-method control-flow analysis. Namespace escapes,
runtime keys and bounded relative template imports require review; an arbitrary import expression (e.g.
the operator's externally supplied module path) has a review site but no invented target. An opaque site
must be reconciled before deletion. Relative tracked .ts/.mjs modules are in scope, not external packages,
generated runtime code or deployment configuration. Forwarding a namespace through an export or a
constant alias keeps the module identity. A static member read selects that member; passing the
namespace whole, spreading it or indexing with a runtime key keeps every possible member for review.

## Measured graph and direct checks

On the same working tree, the original and revised gates found the same 45 raw entries, zero after
allowances, zero stale entries and zero unreachable scripts. CSS output was identical (199 unused,
27 maybe dynamic). No new failing violations. The 3,346 explicit export paths break down as follows:

| Path origin | Count | Interpretation |
| --- | ---: | --- |
| Production | 2,212 | Includes all 13 value exports of the four Worker roots, startAdminMode and startSharePage. |
| Node-local | 64 | Includes the recovery protocol behind the local store. |
| Script | 45 | Non-production tooling is a legitimate consumer. |
| Test-only | 309 | 243 declarations reached from production, 36 from scripts, 3 from Node-local and 27 only from tests. |
| No proven consumer | 716 | 654 declarations reached from production, 32 from scripts, 9 from Node-local, 3 from tests and 18 with no proven root. |

Three sites require review. Two tests (`web-export-57.test.ts:60`, `web-feedback-admin-36.test.ts:54`)
index a migration namespace with computed step names. The operator at `web-cloudflare-operator.ts:313`
loads an externally selected module. No path depends solely on an unresolved edge. Keep uncertainty
in the origins list without overriding known production, local or script consumers. The five exports of
`run-web-tests.ts` have test readers and script-reachable declarations through the package command.
Its test, docs, package entry and implementation match main.

The 18 declarations without a root are not proven safe to delete: nine are already held
(AdoptBox, fallbackRequested, four memory controls, RandomSource, COMPARE_SIDES, legacy migrations).
The other nine form a dependency chain behind the held memory controls: `correctionInput` and
`MemoryCorrectionInput`, `MemoryCorrectionPage`, `MemoryCorrectionReceipt`, `MemoryDetail`,
`MemoryEpisodeDTO`, `MemoryScope`, `MemoryTopicDTO`, `MemoryTopicPage` from `packages/contracts/memory.ts`.
Their only external contract reader is memory-review. The related TopicCandidate declaration is
also reached internally in contracts/index.ts. Retain the chain pending product review.

### Language service cross-check

TypeScript 5.9.3 `findReferences` covered the union of 45 raw findings and 716 report-only
unconsumed paths (750 distinct export locations). The post-allowance failure list is empty on both
main and this branch. Of the 45 raw findings, 11 have no reference outside the declaration, 31 have
only test references, two have unused import bindings (`RandomSource`, `fallbackRequested`) and
`ISSUE_LABEL` leads back to the original constant, not to a reader of the forwarded path.
No missed non-test consumer was found. The 716 advisory paths do **not** assert absence of references:
700 have local reads, five have direct readers without a reachable root, and 11 have neither.

## Candidate paths

All six **paths** have empty consumer, forwarding and origin lists, with an independent internal read.
The underlying declaration is production-reachable in five cases; the recovery parser is Node-local.
These are blockers for a blanket external-use gate, not compiler-proven deletions. Paths below are under
`apps/server/`. The similarly named admission retention module is not the barrel in question.

| Export path | Evidence for the underlying binding, not a consumer of the path |
| --- | --- |
| `admin/web-account-admin.ts:23` — `AdminPermission` | Separate contract import at 21; permission lists and validation at 31, 65–78. Admin UI imports the contract or the player service, not this server re-export. |
| `admin/web-unknown-calls.ts:88` — `UnknownCallRow` | Contract import at 89 types the mapping at 126. `web-system-admin.ts:47` consumes sibling `UnknownCallsView`, not the row. |
| `platform/recovery.ts:8` — `parseRecoveryPoint` | Import at 9 from `recovery-protocol.ts`, call at 32. The Node store imports `loadRecoveryPoint` at 25 and calls it at 376. |
| `cloudflare/web-retention.ts:47` — `AgeBucket` | Diagnostics import at 43; bucket fields at 75, 205 and 397. Business imports the retention implementation at 45. |
| `cloudflare/web-retention.ts:47` — `RetentionPhase` | Diagnostics import at 44; phase state and decisions at 107, 123 and 257. No need for this forwarding path established. |
| `budget/web-provider-budget.ts:20` — `Provider` | Contract import at 14, parameter types at 167 and 214. Worker budget, cloud budget/client/guard and budget fixture import the contract directly. |

Additional review: `apps/server/memory/memory-review.ts:219` exports `correctionInput`; its local call at
262 is inside `correctMemory`, one of four held exports with no external callers found. The original
`packages/contracts/web-cast-text.ts:15` constant is read by `issueLabel` at 145; that does not establish a
consumer for the cast-model forwarding path. The admin and share browser modules are not evidence of a
whole-module read just because the player loads them dynamically.

## Owner review: test-only exports

All 23 allow-listed test seams below have test-only paths **and** declarations. The additional
four such paths are resetRelationDraft, replyPoints, OfflineEmbeddingOptions and offlineVector, listed
below the table. Other test-facing exports have independently reached declarations: keep them until
the owning module and its test boundary are reviewed together. The exact per-path inventory of all 309,
including file, name, direct consumers and underlying reachability, is reproducible with:

```sh
node scripts/check-dead-exports.ts --json | jq '.usage[] | select(.usage == "test-only")'
```

Keep all entries and tests in place. “Remove” means propose a separate owner decision, never drop mixed assertions here.

Source prefixes: P = `apps/player-web/src/`, S = `apps/server/`, K = `packages/contracts/`, W = `workers/audio/`.
Consumers: C = `apps/player-web/tests/components/`, U = `tests/web/unit/`, I = `tests/web/integration/`,
F = `tests/web/fixtures/`. C/U omit `.test.ts`, I omits `.integration.test.ts`. Braces expand within the indicated directory.

| Source / export | Direct consumers | Recommendation and review condition |
| --- | --- | --- |
| P features/cocreation/chat-guide.ts · resetChatGuide | C player-chat/model-picker | Keep for module-state isolation until guide state is instance-scoped. |
| P features/cocreation/cocreation-sheet.ts · resetCocreationDrafts | C cocreation/{cocreation-24c,cocreation-day-47,cocreation-sheet} | Keep until each test has independent draft state. |
| S admission/web-points.ts · grantPoints | I invites/web-invite-tiers-22a | Keep balance setup until an equivalent fixture can establish the same preconditions. |
| S cloudflare/web-alerts.ts · memoryAlertState | U platform/web-alerts, U turns/web-reply-ends-70 | Keep deterministic alert state until the alert storage boundary changes. |
| S generation/embedding-provider.ts · OfflineEmbeddings | U memory/{web-embed-executor,web-embed-index,web-embed-metrics,web-embed-query,web-embedding-provider,web-recall-semantic} | Keep offline provider; review on replacement of the embedding harness. |
| S generation/embedding-provider.ts · fixtureVector | F cloudflare-embed-worker.ts, U memory/{web-embed-index,web-embedding-provider,web-recall-semantic} | Keep deterministic vectors until fixture representation changes. |
| S generation/text-wire.ts · isPreSend | U generation/web-text-wire | Keep classification contract until equivalent wire assertions exercise the public path. |
| S generation/web-provider-materials.ts · verifyVoiceMaterialEvidence | U providers/web-provider-materials | Keep evidence validation coverage; revisit with material validation changes. |
| S platform/web-data-policy-preflight.ts · preflightWebDataPolicy | I retention/web-data-policy-c, U retention/web-data-policy-preflight | Keep standalone preflight coverage; review when the upgrade path retires. The store uses the transactional variant. |
| K web-provider.ts · syntheticProviderBootstrap | U providers/web-provider-contract; C account/{account-sheet,footer-trial-only,provider-invite-controller-22a,public-readiness,verify-50}, cocreation/cocreation-sheet, player-appearance/{first-paint-48,player-ui-25b,provider-catalog-view,skin-25a}, player-chat/{chat-review-player,guest-lock-26a,model-picker,provider-api,provider-binding} | Keep shared bootstrap until the contract fixture changes. |
| P features/admin/cast/cast-model.ts · removeCharacter | C admin-ui/console-24b4, U admin/web-admin-59 | Remove only after owner review of retired removal behavior and equivalent person/pair-note coverage. |
| P features/admin/ui/chart-math.ts · conicGradient | C admin-operations/console-24b1 | Remove retired drawing helper only when the mixed chart assertions have an approved disposition. |
| W leading-onset.ts · SILENCE_MS | U audio/web-leading-onset-30 | Keep timing contract; review if pre-roll or onset policy changes. |
| W leading-onset.ts · onsetMsOf | U audio/web-leading-onset-30, U web-clip-takes-30 | Keep measurement until both audio checks have equivalent coverage. |
| S memes/web-meme-library.ts · suggestMeme | I memes/web-memes-37c1b | Keep queue insertion contract pending the decision on automated suggestion sources. |
| S admission/web-model-settings.ts · probeModelKeys | I providers/web-model-settings, U byok/web-byok-rehearsal-64 | Propose removal only with owner-approved coverage review. Business uses probeModelAvailability at 674. |
| K speech-profile.ts · deleteSample | U characters/web-speech-profile-37b | Keep removal semantics until the sample editing contract is reviewed. |
| K speech-profile.ts · moveSample | U characters/web-speech-profile-37b | Keep ordering semantics until the sample editing contract is reviewed. |
| S cloudflare/web-executor.ts · webProviderNextDue | F cloudflare-{alarm,requeue-43}-worker.ts, I providers/web-rate-limit-fallback | Keep numeric deadline assertions until callers adopt the source-bearing contract. Production reads webProviderNextDueSource. |
| K player-models.ts · repliesLeft | I budget/web-points | Propose removal only after owner review of price-table assertions. Live calculation at web-points.ts:584 is not a call; same-spelled fields are not consumers. |
| S admission/web-lifecycle-audit.ts · LIFECYCLE_AUDIT_LISTS | I web-retention-plan-66b | Keep purge-audit comparison for the lifetime of the retention guard. |
| S admission/web-retention-plan.ts · RETENTION_IDENTITY_COLUMN | I web-retention-plan-66b | Keep schema coverage predicate; review only with an equivalent guard. |
| S admission/web-retention-plan.ts · RETENTION_PLAN | I web-retention-plan-66b | Keep reviewed plan and guard; never remove on reachability alone. |

Additional test-facing paths, **not** requests for new entries:

| Source / export | Direct test consumers | Declaration and recommendation |
| --- | --- | --- |
| P features/cocreation/relation-flow.ts · resetRelationDraft | C cast/relation-flow-39 and resetCocreationDrafts in cocreation-sheet.ts | Only test-reachable via both routes. Keep until the draft isolation seam is replaced. |
| K player-models.ts · replyPoints | I budget/web-points and repliesLeft in player-models.ts | Keep direct price and spending assertions; review together with repliesLeft. |
| P services/account-admin-api.ts · AdminPermission | C admin-access/{account-admin-page,permission-matrix}, admin-ui/admin-shell, admin-preview/account-admin-preview-pick, cocreation/account-admin-cocreation | Contract used by the application. Keep path until component import boundaries are reviewed. |
| P app/admin-mode.ts · canOpenAdminPage | C admin-access/admin-mode | Called by startAdminMode. Keep HTTPS policy coverage until equivalent entry tests exist. |
| P features/admin/ui/grow-box.ts · GROW_MAX_LINES | C admin-ui/fields-24b7b | Used by fitBox. Keep cap assertions; review with textarea sizing policy. |
| W leading-onset.ts · VOICE_START_MS, ONSET_HOLD_MS, findOnset | U audio/web-leading-onset-30 | Used internally by the live onset chain. Keep all three timing seams until onset policy review. |
| S generation/embedding-provider.ts · OfflineEmbeddingOptions | U memory/{web-embed-executor,web-embed-index,web-embed-query} | Also used by OfflineEmbeddings; keep until the offline harness changes. |
| S generation/embedding-provider.ts · offlineVector | U memory/web-embedding-provider | Deterministic fallback of OfflineEmbeddings; keep until the offline harness changes. |

## Allow-list notes

Only the reasons for `COMPARE_SIDES` and `ISSUE_LABEL` changed. The former has no importer found;
the latter is still imported and forwarded by cast-model, not consumed by cast-view. Ownership,
names, paths, manual tools and expiry decisions are unchanged.

Other details for owner review, unchanged: the four held memory-review exports (`correctMemory`,
`listCorrections`, `listMemoryTopics`, `readMemoryDetail`) have no external readers identified;
the live imports of `memoryVersion` and `recallCorrections` do not prove otherwise. The synthetic
bootstrap is not used by every component test. The embed Worker imports `fixtureVector`, not
`OfflineEmbeddings`. No tracked onset report consumer was found beyond the listed tests. The
“in flight” wording for admission items needs an ownership decision, not an automatic expiry.
`PointsReader` and `AdoptBox` have no importer found. `fallbackRequested` and `RandomSource`
still appear in unused imports at web-provider-executor.ts:13 and memory.ts:6 respectively.

## Compiler policy and handoff

Independent `tsc -p <project> --noEmit --noUnusedLocals --pretty false` inventories are byte-identical
to synchronized main. The root count is one below the earlier 118, not a saving from this change.

| Project | TS6133 | TS6192 | TS6196 | Total |
| --- | ---: | ---: | ---: | ---: |
| Player build | 10 | 1 | 1 | 12 |
| Component tests | 19 | 1 | 1 | 21 |
| Root | 105 | 8 | 4 | 117 |

Root totals: 60 under tests, 25 scripts, 25 server, 6 player and 1 Worker. Component tests add nine
to the player inventory. All three include these protected bindings in `apps/player-web/src/features/admin/`:

- `invite-tiers-view.ts:444` editNow and `preview/review-compare-view.ts:81` openOrdinal have writes but no reads found.
- `account-admin-page.ts:941` lastRoles and `members-view.ts:85` preset have no reads found.
- `character-workbench.ts:1161,1693` binds unread results of awaited exact/deleteStart calls. Preserve the
  calls, result bindings, ordering and subsequent state handling. The retry at 1717 is a different call.

Root includes server, Workers, packages, scripts, tests and selected player trees; the component
project inherits root options even though it replaces include. Player build is independent. Resolve
protected items with the owner first. Activate the player flag only at zero diagnostics and the root
flag only at zero in both root and components. Recheck all three without exclusions or suppressions.

## Verification scope and cost

The focused file passed 7 original and 33 new tests. The latter cover binding identity, aliases, types,
namespace access, lazy loads, cyclic dependencies, initialization, test-only script discovery, tool
origins, browser discovery, Worker entrypoints and stale entries. Across the unchanged 413 test paths,
the original 2,816 test/t.test name expressions, 19,003 direct assert.* calls and four skip options
remain; additions are 23 name expressions (33 runtime cases) and 65 direct calls. The only ratchet adjustment is the measured drop
in historical tag lines, 3,762 to 3,757.

Initial comparison before the namespace follow-up (`bf6f2ea6` vs `84a71d70`):
alternating implementations in fresh processes on identical source files, three trials each,
macOS `/usr/bin/time -lp` (median wall seconds, maximum reported RSS in MiB). A temporary loader
selected the checker implementation and, for the unit comparison only, held the original seven
tests constant. Normal verification runs use no loader.

| Invocation | Original | Revised |
| --- | ---: | ---: |
| CLI | 1.50 s / 669.8 MiB | 1.52 s / 799.4 MiB |
| Seven original tests | 2.19 s / 671.3 MiB | 1.54 s / 802.0 MiB |

The initial 27-test focused file took 1.57 s / 816.5 MiB in a separate native run. Binding costs about 130 MiB
more at peak. The real graph is built once per process and reused for raw, filtered and stale queries;
synthetic examples use isolated in-memory projects. CLI plus focused tests are about three seconds
of standalone work, not a measured end-to-end speedup under concurrent scheduling.
