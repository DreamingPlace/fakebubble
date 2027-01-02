import { ensure } from '../../../packages/domain/errors.ts';
import type { WebAccountAdmin } from './web-account-admin.ts';
import type { WebInviteRequest, WebInviteResult } from '../invites/web-invite-routes.ts';
import type { WebCharacterAdmin } from '../characters/web-character-admin.ts';
import type { WebCocreation } from '../cocreation/web-cocreation.ts';
import { WebCocreationRelations } from '../cocreation/web-cocreation-relations.ts';
import { WebCocreationWorldbg } from '../cocreation/web-cocreation-worldbg.ts';
import type { WebChatReviewAdmin } from '../review/web-chat-review-admin.ts';
import type { WebSystemAdmin } from './web-system-admin.ts';
import type { WebCastAdmin } from './web-cast-admin.ts';
import type { WebOwnerOps } from './web-owner-ops.ts';
import type { WebBroadcast } from '../broadcast/web-broadcast.ts';

export async function routeWebAccountAdmin(
  admin: WebAccountAdmin,
  req: WebInviteRequest,
  characters?: WebCharacterAdmin,
  cocreation?: WebCocreation,
  chatReview?: WebChatReviewAdmin | null,
  system?: WebSystemAdmin | null,
  cast?: WebCastAdmin | null,
  ownerOps?: WebOwnerOps | null,
  broadcast?: WebBroadcast | null,
): Promise<WebInviteResult | null> {
  const base = '/api/web/local/admin',
    path = req.path;
  if (!path.startsWith(base + '/')) return null;
  ensure(req.method === 'POST', 'NOT_FOUND');
  const body = (keys: string[]) => {
    ensure(
      req.body &&
        typeof req.body === 'object' &&
        !Array.isArray(req.body) &&
        Object.keys(req.body).sort().join(',') === [...keys].sort().join(','),
      'INVALID_REQUEST',
    );
    return req.body as Record<string, unknown>;
  };
  /** A key the body may carry or leave out (the exact-keys check then expects it only when it is there). */
  const optional = (key: string) => (req.body && Object.hasOwn(req.body, key) ? [key] : []);
  const auth = () => {
    admin.authorize(req.adminCookie, req.csrf, req.origin);
  };
  const peer = () => {
    ensure(req.trustedIpHash, 'WEB_TRUSTED_IP_REQUIRED');
    return req.trustedIpHash;
  };
  const login = (result: { cookie: string }) => {
    const { cookie, ...session } = result;
    return { status: 200, body: session, issuedAdminCookie: cookie };
  };
  // Treat chat review as an unknown path when disabled so the routes are not exposed without the feature.
  if (chatReview && path.startsWith(`${base}/conversations/`)) {
    auth();
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/conversations/`.length);
    if (action === 'list')
      return { status: 200, body: chatReview.list(actor, body(['characterId', 'scope', 'page']) as never) };
    if (action === 'detail')
      return {
        status: 200,
        body: chatReview.detail(actor, body(['characterId', 'code', 'archived', 'page']) as never),
      };
    if (action === 'export')
      return { status: 200, body: chatReview.export(actor, body(['characterId', 'code', 'archived']) as never) };
    ensure(false, 'NOT_FOUND');
  }
  // Broadcast handlers authorize the caller before reading the body. Send, update and cancel wake the executor
  // so it can schedule or cancel delivery without waiting for another request.
  if (path.startsWith(`${base}/broadcast/`)) {
    auth();
    ensure(broadcast, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/broadcast/`.length);
    if (action === 'options') return { status: 200, body: broadcast.options(actor) };
    if (action === 'list') return { status: 200, body: broadcast.list(actor) };
    if (action === 'detail') return { status: 200, body: broadcast.detail(actor, req.body) };
    if (action === 'estimate') return { status: 200, body: broadcast.estimate(actor, req.body) };
    if (action === 'speak') return { status: 200, body: await broadcast.speak(actor, req.body) };
    if (action === 'upload') return { status: 200, body: broadcast.upload(actor, req.body) };
    if (action === 'image-upload') return { status: 200, body: await broadcast.uploadImage(actor, req.body) };
    if (action === 'take-audio') return { status: 200, body: broadcast.takeAudio(actor, req.body) };
    if (action === 'send') return { status: 200, queuesWork: true, body: broadcast.create(actor, req.body) };
    if (action === 'update') return { status: 200, queuesWork: true, body: broadcast.update(actor, req.body) };
    if (action === 'cancel') return { status: 200, queuesWork: true, body: broadcast.cancel(actor, req.body) };
    ensure(false, 'NOT_FOUND');
  }
  // Leave permission checks to the handlers: changing home-page order and managing accounts require different grants.
  if (ownerOps && path.startsWith(`${base}/owner/`)) {
    auth();
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/owner/`.length);
    const raw = req.body ?? {};
    if (action === 'arc-read') return { status: 200, body: ownerOps.arcOrder(actor) };
    if (action === 'arc-save') return { status: 200, body: ownerOps.saveArcOrder(actor, raw) };
    if (action === 'previews-delete') return { status: 200, body: ownerOps.deletePreviews(actor, raw) };
    if (action === 'rehearsal-delete') return { status: 200, body: ownerOps.deleteRehearsals(actor, raw) };
    if (action === 'conversations-delete') return { status: 200, body: ownerOps.deleteConversations(actor, raw) };
    if (action === 'closed-read') return { status: 200, body: ownerOps.closedAccounts(actor) };
    if (action === 'closed-policy') return { status: 200, body: ownerOps.saveClosedPolicy(actor, raw) };
    if (action === 'closed-delete') return { status: 200, body: ownerOps.deleteClosedAccount(actor, raw) };
    ensure(false, 'NOT_FOUND');
  }
  // Pass the unread body to system handlers so each permission check precedes input validation.
  if (
    path.startsWith(`${base}/overview/`) ||
    path.startsWith(`${base}/system/`) ||
    path.startsWith(`${base}/points/`) ||
    path.startsWith(`${base}/stats/`)
  ) {
    auth();
    ensure(system, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(base.length + 1);
    if (action === 'overview/read') {
      body([]);
      return { status: 200, body: await system.overview(actor) };
    }
    if (action === 'system/status') {
      body([]);
      return { status: 200, body: await system.status(actor) };
    }
    if (action === 'system/stage-latency') return { status: 200, body: system.stageLatency(actor, req.body) };
    if (action === 'system/renew-prices') return { status: 200, body: system.renewPrices(actor, req.body) };
    // Writer settings affect live replies, so both handlers check ownership before reading the body.
    if (action === 'system/writer-read') return { status: 200, body: system.writerRead(actor, req.body) };
    if (action === 'system/writer-save') return { status: 200, body: system.writerSave(actor, req.body) };
    // 自然度新版 (实验): any administrator reads it, only the owner saves (checked before the body is read).
    if (action === 'system/natural-writer-read')
      return { status: 200, body: system.naturalWriterRead(actor, req.body) };
    if (action === 'system/natural-writer-save')
      return { status: 200, body: system.naturalWriterSave(actor, req.body) };
    if (action === 'system/voice-model-read') return { status: 200, body: system.voiceModelRead(actor, req.body) };
    if (action === 'system/voice-model-save') return { status: 200, body: system.voiceModelSave(actor, req.body) };
    if (action === 'system/group-settings-read')
      return { status: 200, body: system.groupSettingsRead(actor, req.body) };
    if (action === 'system/group-settings-save')
      return { status: 200, body: system.groupSettingsSave(actor, req.body) };
    if (action === 'system/budget-topup') return { status: 200, body: await system.budgetTopUp(actor, req.body) };
    // Only the owner can run a full integrity check or release held purges for another sweep.
    if (action === 'system/integrity-check') return { status: 200, body: system.integrityCheck(actor, req.body) };
    if (action === 'system/retention-retry') return { status: 200, body: await system.retentionRetry(actor, req.body) };
    // System readers can inspect unconfirmed calls; only the owner can settle one against the provider bill.
    if (action === 'system/unknown-calls') return { status: 200, body: system.unknownCalls(actor, req.body ?? {}) };
    if (action === 'system/reply-ends') return { status: 200, body: system.replyEnds(actor, req.body ?? {}) };
    if (action === 'system/failed-replies') return { status: 200, body: system.failedReplies(actor, req.body ?? {}) };
    if (action === 'system/unknown-resolve') return { status: 200, body: await system.unknownResolve(actor, req.body) };
    if (action === 'points/preview')
      return { status: 200, body: system.pointsPreview(actor, req.body, req.trustedIpHash) };
    if (action === 'points/grant') return { status: 200, body: system.pointsGrant(actor, req.body, req.trustedIpHash) };
    // Co-creation award values use the points-grant permission rather than access to the submissions.
    if (action === 'points/cocreation') return { status: 200, body: system.cocreationPoints(actor, req.body) };
    if (action === 'points/cocreation-save') return { status: 200, body: system.saveCocreationPoints(actor, req.body) };
    if (action === 'points/reset-preview') return { status: 200, body: system.resetPreview(actor, req.body) };
    if (action === 'points/reset') return { status: 200, body: system.resetPoints(actor, req.body) };
    // Statistics and their exports use the same permission checks before input validation.
    if (action === 'stats/players') return { status: 200, body: system.playerStats(actor, req.body) };
    if (action === 'stats/players-export') return { status: 200, body: system.exportPlayerStats(actor, req.body) };
    if (action === 'stats/costs') return { status: 200, body: system.costs(actor, req.body) };
    if (action === 'stats/chart') return { status: 200, body: system.chart(actor, req.body) };
    if (action === 'stats/spend-by-type') return { status: 200, body: system.spendByType(actor, req.body) };
    // 消耗表's 1 / 12 / 24 / 48 hours. Read-only.
    if (action === 'stats/spend-recent') return { status: 200, body: system.spendRecent(actor, req.body) };
    if (action === 'stats/costs-export') return { status: 200, body: system.exportCosts(actor, req.body) };
    ensure(false, 'NOT_FOUND');
  }
  // Cast handlers apply their own grants before inspecting the body.
  if (path.startsWith(`${base}/cast/`)) {
    auth();
    ensure(cast, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/cast/`.length);
    if (action === 'draft') return { status: 200, body: cast.draft(actor, req.body) };
    if (action === 'versions') return { status: 200, body: cast.versions(actor, req.body) };
    if (action === 'version') return { status: 200, body: cast.version(actor, req.body) };
    if (action === 'validate') return { status: 200, body: cast.validate(actor, req.body) };
    if (action === 'compile-preview') return { status: 200, body: cast.compilePreview(actor, req.body) };
    if (action === 'save') return { status: 200, body: cast.save(actor, req.body) };
    if (action === 'publish') return { status: 200, body: cast.publish(actor, req.body) };
    if (action === 'rollback') return { status: 200, body: cast.rollback(actor, req.body) };
    if (action === 'import-legacy') return { status: 200, body: cast.importLegacy(actor, req.body) };
    // Only import writes so an administrator can inspect the file and preview its effect first.
    if (action === 'export') return { status: 200, body: cast.exportFile(actor, req.body) };
    if (action === 'import-preview') return { status: 200, body: cast.importPreview(actor, req.body) };
    if (action === 'import-file') return { status: 200, body: cast.importFile(actor, req.body) };
    // Preview the three-way merge before import so the caller can supply a resolution for each conflict.
    if (action === 'merge-preview') return { status: 200, body: cast.mergePreview(actor, req.body) };
    if (action === 'history') return { status: 200, body: cast.history(actor, req.body) };
    if (action === 'restore') return { status: 200, body: cast.restore(actor, req.body) };
    // Reading the shipped dictionary and changing its per-entry switches require separate cast grants.
    if (action === 'memes-list') return { status: 200, body: cast.memesList(actor, req.body) };
    if (action === 'memes-set') return { status: 200, body: cast.memesSet(actor, req.body) };
    // The review queue is readable without granting permission to edit the shared library.
    if (action === 'memes-queue') return { status: 200, body: cast.memesQueue(actor, req.body) };
    if (action === 'memes-add') return { status: 200, body: cast.memesAdd(actor, req.body) };
    if (action === 'memes-edit') return { status: 200, body: cast.memesEdit(actor, req.body) };
    if (action === 'memes-restore-original') return { status: 200, body: cast.memesRestoreOriginal(actor, req.body) };
    if (action === 'memes-delete') return { status: 200, body: cast.memesDelete(actor, req.body) };
    if (action === 'memes-restore') return { status: 200, body: cast.memesRestore(actor, req.body) };
    if (action === 'memes-import-preview') return { status: 200, body: cast.memesImportPreview(actor, req.body) };
    if (action === 'memes-import') return { status: 200, body: cast.memesImport(actor, req.body) };
    if (action === 'memes-approve') return { status: 200, body: cast.memesApprove(actor, req.body) };
    if (action === 'memes-dismiss') return { status: 200, body: cast.memesDismiss(actor, req.body) };
    ensure(false, 'NOT_FOUND');
  }
  if (path.startsWith(`${base}/cocreation/`)) {
    auth();
    ensure(cocreation, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/cocreation/`.length);
    if (action === 'counts') {
      body([]);
      return { status: 200, body: cocreation.counts(actor) };
    }
    if (action === 'list')
      return {
        status: 200,
        body: cocreation.list(actor, body(['characterId', 'status', 'starred', 'query', 'before']) as never),
      };
    if (action === 'detail') return { status: 200, body: cocreation.detail(actor, body(['id']).id) };
    // 已处理 as single items, newest handled first. Read-only.
    if (action === 'handled') return { status: 200, body: cocreation.handled(actor, body(['before']) as never) };
    if (action === 'set-status') {
      const value = body(['ids', 'status']);
      return { status: 200, body: cocreation.setStatus(actor, value.ids, value.status) };
    }
    if (action === 'star') {
      const value = body(['id', 'starred']);
      return { status: 200, body: cocreation.star(actor, value.id, value.starred) };
    }
    if (action === 'note') {
      const value = body(['id', 'note']);
      return { status: 200, body: cocreation.note(actor, value.id, value.note) };
    }
    if (action === 'adopt') {
      const value = body(['id', 'ordinal']);
      return { status: 200, body: cocreation.markAdopted(actor, value.id, value.ordinal) };
    }
    // Mark one answer or relation-note reason, so processing it does not mark the entire submission.
    if (action === 'mark-item') {
      const value = body(['id', 'item', 'how']);
      return { status: 200, body: cocreation.markItem(actor, value.id, value.item, value.how) };
    }
    if (action === 'unadopt') {
      const value = body(['id', 'ordinal']);
      return { status: 200, body: cocreation.unadopt(actor, value.id, value.ordinal) };
    }
    // Check the cast revision when adding the story so a co-creation note cannot overwrite a concurrent edit.
    if (action === 'cast-story') {
      const value = body(['id', 'ordinal']);
      return { status: 200, body: cocreation.addToCastStory(actor, value.id, value.ordinal) };
    }
    // World background suggestions require their own handler; do not route them through the answer handlers.
    if (action.startsWith('worldbg/')) {
      ensure(cocreation instanceof WebCocreationWorldbg, 'NOT_FOUND');
      const wb = cocreation as WebCocreationWorldbg;
      if (action === 'worldbg/list')
        return { status: 200, body: wb.worldbgList(actor, body(['status', 'starred', 'query', 'before']) as never) };
      if (action === 'worldbg/detail') return { status: 200, body: wb.worldbgDetail(actor, body(['id']).id) };
      if (action === 'worldbg/set-status') {
        const value = body(['ids', 'status']);
        return { status: 200, body: wb.worldbgSetStatus(actor, value.ids, value.status) };
      }
      if (action === 'worldbg/star') {
        const value = body(['id', 'starred']);
        return { status: 200, body: wb.worldbgStar(actor, value.id, value.starred) };
      }
      if (action === 'worldbg/note') {
        const value = body(['id', 'note']);
        return { status: 200, body: wb.worldbgNote(actor, value.id, value.note) };
      }
      if (action === 'worldbg/mark') {
        const value = body(['id', 'how']);
        return { status: 200, body: wb.worldbgMark(actor, value.id, value.how) };
      }
      if (action === 'worldbg/adopt') return { status: 200, body: wb.worldbgAdopt(actor, body(['id']).id) };
      if (action === 'worldbg/unadopt') return { status: 200, body: wb.worldbgUnadopt(actor, body(['id']).id) };
      if (action === 'worldbg/add-draft')
        return { status: 200, body: wb.worldbgAddToDraft(actor, body(['id', 'base', 'text']) as never) };
      ensure(false, 'NOT_FOUND');
    }
    // Relation actions require the service that owns relation notes and answer adoption.
    if (action.startsWith('relation/') || action === 'adopt-answers')
      ensure(cocreation instanceof WebCocreationRelations, 'NOT_FOUND');
    const relations = cocreation as WebCocreationRelations;
    // Apply each answer to its own destination at the server's current draft revision.
    if (action === 'adopt-answers')
      return { status: 200, body: relations.adoptAnswers(actor, body(['items']) as never) };
    if (action === 'relation/detail') return { status: 200, body: relations.relationDetail(actor, body(['id']).id) };
    if (action === 'relation/stats') {
      body([]);
      return { status: 200, body: relations.relationStats(actor) };
    }
    if (action === 'relation/order') {
      body([]);
      return { status: 200, body: relations.consoleOrder(actor) };
    }
    if (action === 'relation/exclude') {
      const value = body(['id', 'excluded']);
      return { status: 200, body: relations.setExcluded(actor, value.id, value.excluded) };
    }
    if (action === 'relation/reject') return { status: 200, body: relations.rejectRelation(actor, body(['id']).id) };
    if (action === 'relation/adopt')
      return {
        status: 200,
        body: relations.adoptRelation(actor, body(['id', 'requestId', 'text', 'groupName']) as never),
      };
    // Adopt the reason separately so it can become a pair note without adopting the whole submission.
    if (action === 'relation/adopt-reason')
      return { status: 200, body: relations.adoptReason(actor, body(['id', 'requestId', 'text']) as never) };
    if (action === 'relation/tidy')
      return { status: 200, body: await relations.tidy(actor, body(['id', 'requestId']) as never) };
    // Theme wording pools and AI 整理入卡 use the same co-creation service as relation notes.
    if (action.startsWith('wordings/') || action.startsWith('card/'))
      ensure(cocreation instanceof WebCocreationRelations, 'NOT_FOUND');
    if (action === 'card/tidy')
      return {
        status: 200,
        body: await relations.cardTidy(actor, body(['characterId', 'notes', 'requestId']) as never),
      };
    if (action === 'card/desk/list') {
      body([]);
      return { status: 200, body: relations.cardDesks(actor) };
    }
    if (action === 'card/desk/save')
      return { status: 200, body: relations.cardDeskSave(actor, body(['id', 'revision', 'items']) as never) };
    if (action === 'card/desk/write')
      return {
        status: 200,
        body: relations.cardDeskWrite(
          actor,
          body(['id', 'revision', 'items', 'expectedRevision', 'acceptSimilar']) as never,
        ),
      };
    if (action === 'card/desk/drop')
      return { status: 200, body: relations.cardDeskDrop(actor, body(['id', 'revision']) as never) };
    if (action === 'wordings/list') {
      body([]);
      return { status: 200, body: relations.wordingList(actor) };
    }
    if (action === 'wordings/add')
      return {
        status: 200,
        body: relations.wordingAdd(actor, body(['characterId', 'themeId', 'text', 'enabled', 'requestId']) as never),
      };
    if (action === 'wordings/edit')
      return { status: 200, body: relations.wordingEdit(actor, body(['id', 'text']) as never) };
    if (action === 'wordings/toggle')
      return { status: 200, body: relations.wordingToggle(actor, body(['id', 'enabled']) as never) };
    if (action === 'wordings/set-enabled')
      return { status: 200, body: relations.wordingSetEnabled(actor, body(['ids', 'enabled']) as never) };
    if (action === 'wordings/delete')
      return { status: 200, body: relations.wordingDelete(actor, body(['id']) as never) };
    if (action === 'wordings/clear')
      return { status: 200, body: relations.wordingClear(actor, body(['characterId', 'ids']) as never) };
    if (action === 'wordings/import-preview')
      return { status: 200, body: relations.wordingImportPreview(actor, body(['characterId', 'text']) as never) };
    if (action === 'wordings/import')
      return {
        status: 200,
        body: relations.wordingImport(actor, body(['characterId', 'text', 'enabled', 'requestId']) as never),
      };
    if (action === 'wordings/estimate')
      return { status: 200, body: relations.wordingEstimate(actor, body(['characterIds']) as never) };
    if (action === 'wordings/generate')
      return {
        status: 200,
        body: await relations.wordingGenerate(actor, body(['characterId', 'requestId', 'acknowledgeMicros']) as never),
      };
    ensure(false, 'NOT_FOUND');
  }
  // Keep the synthetic model comparison under preview permissions, not under live chat review.
  if (path.startsWith(`${base}/review-compare/`)) {
    auth();
    ensure(characters, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/review-compare/`.length);
    if (action === 'estimate') {
      body([]);
      return { status: 200, body: characters.compareEstimate(actor) };
    }
    if (action === 'list') {
      body([]);
      return { status: 200, body: characters.compareList(actor) };
    }
    if (action === 'start')
      return {
        status: 200,
        queuesWork: true,
        body: characters.compareStart(actor, body(['requestId', 'confirmPaidCalls'])),
      };
    if (action === 'mark')
      return { status: 200, body: characters.compareMark(actor, body(['runId', 'ordinal', 'side', 'mark'])) };
    if (action === 'detail') return { status: 200, body: characters.compareDetail(actor, body(['runId']).runId) };
    if (action === 'export') return { status: 200, body: characters.compareExport(actor, body(['runId']).runId) };
    ensure(false, 'NOT_FOUND');
  }
  // Check session, CSRF and Origin before dispatching rehearsal reads or runs.
  if (path.startsWith(`${base}/rehearsal/`)) {
    auth();
    ensure(characters, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/rehearsal/`.length);
    if (action === 'library') {
      body([]);
      return { status: 200, body: characters.rehearsalLibrary(actor) };
    }
    if (action === 'script-save')
      return { status: 200, body: characters.rehearsalScriptSave(actor, body(['requestId', 'id', 'name', 'turns'])) };
    if (action === 'script-delete')
      return { status: 200, body: characters.rehearsalScriptDelete(actor, body(['requestId', 'id'])) };
    if (action === 'phrases-save')
      return {
        status: 200,
        body: characters.rehearsalPhrasesSave(actor, body(['requestId', 'customerService', 'advice'])),
      };
    const characterId = (value: unknown) => {
      ensure(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value), 'INVALID_REQUEST');
      return value;
    };
    if (action === 'items')
      return { status: 200, body: characters.rehearsalItems(actor, characterId(body(['characterId']).characterId)) };
    if (action === 'list')
      return { status: 200, body: characters.rehearsalList(actor, characterId(body(['characterId']).characterId)) };
    if (action === 'detail') {
      const value = body(['characterId', 'runId']);
      return { status: 200, body: characters.rehearsalDetail(actor, characterId(value.characterId), value.runId) };
    }
    if (action === 'estimate') {
      const { characterId: id, ...rest } = body([
        'characterId',
        // a saved draft, or (with none) the live published version
        ...(optional('liveVersion').length ? ['liveVersion'] : ['draftRevision', 'profileHash']),
        'source',
        'models',
        'withCast',
        ...(optional('style').length ? ['style'] : []),
        ...(optional('naturalWriter').length ? ['naturalWriter'] : []),
      ]);
      return { status: 200, body: characters.rehearsalEstimate(actor, characterId(id), rest) };
    }
    if (action === 'start') {
      const { characterId: id, ...rest } = body([
        'characterId',
        'requestId',
        ...(optional('liveVersion').length ? ['liveVersion'] : ['draftRevision', 'profileHash']),
        'source',
        'models',
        'withCast',
        ...(optional('style').length ? ['style'] : []),
        ...(optional('naturalWriter').length ? ['naturalWriter'] : []),
        'acknowledgeMicros',
      ]);
      return { status: 200, queuesWork: true, body: characters.rehearsalStart(actor, characterId(id), rest) };
    }
    ensure(false, 'NOT_FOUND');
  }
  if (path.startsWith(`${base}/eval-sets/`)) {
    auth();
    ensure(characters, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/eval-sets/`.length);
    if (action === 'list') {
      body([]);
      return { status: 200, body: characters.evalSetList(actor) };
    }
    if (action === 'save')
      return { status: 200, body: characters.evalSetSave(actor, body(['id', 'expectedVersion', 'name', 'items'])) };
    if (action === 'delete') {
      const value = body(['id', 'expectedVersion']);
      return { status: 200, body: characters.evalSetDelete(actor, value.id, value.expectedVersion) };
    }
    ensure(false, 'NOT_FOUND');
  }
  // Authenticate profile-import requests here; the handler checks its grant before reading the body.
  if (path.startsWith(`${base}/profile-import/`)) {
    auth();
    ensure(characters, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    const action = path.slice(`${base}/profile-import/`.length);
    if (action === 'preview') return { status: 200, body: characters.profileImportPreview(actor, req.body) };
    if (action === 'apply') return { status: 200, body: characters.profileImportApply(actor, req.body) };
    ensure(false, 'NOT_FOUND');
  }
  if (path.startsWith(`${base}/characters/`)) {
    auth();
    ensure(characters, 'NOT_FOUND');
    const actor = { cookie: req.adminCookie, csrf: req.csrf, origin: req.origin };
    if (path === `${base}/characters/list`) {
      body([]);
      return { status: 200, body: characters.list(actor) };
    }
    if (path === `${base}/characters/home-order`) return { status: 200, body: characters.homeOrder(actor) };
    if (path === `${base}/characters/order`) return { status: 200, body: characters.saveOrder(actor, req.body) };
    const match = path.match(
      new RegExp(
        `^${base}/characters/([A-Za-z0-9_-]{1,128})/(offline|online|detail|save|discard|preview|publish|review-start|review-status|run-start|run-list|run-detail|preview-detail|previews-status|material-list|material-prepare|voice-model-save|material-upload|material-generate|material-audio|material-approve|take-(?:list|audio|estimate|estimate-direction|upload|generate|generate-all|rewrite|select|rename|delete|approve|bundle)|avatar-upload|avatar-read|speech-estimate|preview-listen|rehearsal-speak|speech-clips|speech-audio|delete-preview|delete-start|delete-status|history|history-version|draft-history|restore|code-save|checklist-dismiss)$`,
      ),
    );
    ensure(match, 'NOT_FOUND');
    const id = match[1]!;
    if (match[2] === 'offline' || match[2] === 'online')
      return { status: 200, body: characters.setAvailability(actor, id, match[2], body(['requestId', 'liveVersion'])) };
    if (match[2] === 'delete-preview') {
      body([]);
      return { status: 200, body: characters.deletionPreview(actor, id) };
    }
    if (match[2] === 'delete-start')
      return {
        status: 202,
        queuesWork: true,
        body: characters.deletionStart(actor, id, body(['requestId', 'previewHash', 'acknowledgeDeleteAllChats'])),
      };
    if (match[2] === 'delete-status') {
      body([]);
      return { status: 200, body: characters.deletionStatus(actor, id) };
    }
    if (match[2] === 'code-save') return { status: 200, body: characters.profileCodeSave(actor, id, req.body) };
    if (match[2] === 'checklist-dismiss')
      return { status: 200, body: characters.profileChecklistDismiss(actor, id, req.body) };
    if (match[2] === 'detail') {
      body([]);
      return { status: 200, body: characters.detail(actor, id) };
    }
    if (match[2] === 'save')
      return { status: 200, body: characters.save(actor, id, body(['expectedRevision', 'profile'])) };
    if (match[2] === 'material-list') {
      body([]);
      return { status: 200, body: characters.materialList(actor, id) };
    }
    if (match[2] === 'voice-model-save')
      return { status: 200, body: characters.voiceModelSave(actor, id, body(['voiceModel'])) };
    if (match[2] === 'material-prepare') {
      const prepared = characters.materialPrepare(
        actor,
        id,
        body(['requestId', 'draftRevision', 'profileHash', ...optional('referenceId'), ...optional('model')]),
      );
      // Clips of an earlier 素材版本 with the same text and voice come along (best effort, no provider call).
      await characters.materialCarry(actor, id, prepared.materialId);
      return { status: 200, body: prepared };
    }
    if (match[2] === 'avatar-upload')
      return { status: 200, body: await characters.avatarUpload(actor, id, body(['base64'])) };
    if (match[2] === 'avatar-read')
      return { status: 200, body: await characters.avatarRead(actor, id, body(['avatarId'])) };
    if (match[2] === 'material-upload')
      return {
        status: 200,
        body: await characters.materialUpload(actor, id, body(['materialId', 'kind', 'base64', ...optional('lineId')])),
      };
    if (match[2] === 'material-generate')
      return {
        status: 200,
        body: await characters.materialGenerate(
          actor,
          id,
          body(['requestId', 'materialId', 'kind', 'acknowledgeMicros', ...optional('lineId')]),
        ),
      };
    if (match[2] === 'speech-estimate')
      return {
        status: 200,
        body: characters.speechEstimate(
          actor,
          id,
          body([
            'kind',
            ...(req.body && Object.hasOwn(req.body, 'previewId')
              ? ['previewId']
              : req.body && Object.hasOwn(req.body, 'runId')
                ? ['runId', ...optional('model'), ...optional('turn')]
                : ['materialId', 'slot', ...optional('lineId')]),
          ]),
        ),
      };
    if (match[2] === 'preview-listen')
      return {
        status: 200,
        body: await characters.previewListen(actor, id, body(['requestId', 'previewId', 'acknowledgeMicros'])),
      };
    if (match[2] === 'rehearsal-speak')
      return {
        status: 200,
        body: await characters.rehearsalSpeak(
          actor,
          id,
          body(['requestId', 'runId', 'model', 'turn', 'acknowledgeMicros']),
        ),
      };
    if (match[2] === 'speech-clips')
      return {
        status: 200,
        body: characters.speechClips(
          actor,
          id,
          body(req.body && Object.hasOwn(req.body, 'runId') ? ['runId'] : ['previewId']),
        ),
      };
    if (match[2] === 'speech-audio') return { status: 200, body: characters.speechAudio(actor, id, body(['callId'])) };
    if (match[2] === 'material-audio')
      return {
        status: 200,
        body: await characters.materialAudio(actor, id, body(['materialId', 'kind', ...optional('lineId')])),
      };
    if (match[2] === 'material-approve')
      return {
        status: 200,
        body: await characters.materialApprove(
          actor,
          id,
          body([
            'materialId',
            'acknowledgeRights',
            'note',
            // Listening is acknowledged for a footer only when the free-tier setting requires one.
            ...optional('acknowledgeFooterListening'),
            // Multi-line welcomes require per-line acknowledgement rather than the single welcome checkbox.
            ...optional('acknowledgeWelcomeListening'),
            ...optional('acknowledgeLines'),
          ]),
        ),
      };
    if (match[2]!.startsWith('take-')) {
      const action = match[2]!.slice('take-'.length);
      // The body is validated key by key inside the business object; here it only has to be a JSON object.
      return {
        status: 200,
        body: await characters.takeCall(
          actor,
          id,
          action,
          action === 'list' || action === 'bundle' ? body([]) : (req.body ?? {}),
        ),
      };
    }
    if (match[2] === 'history') {
      body([]);
      return { status: 200, body: characters.history(actor, id) };
    }
    if (match[2] === 'draft-history') {
      body([]);
      return { status: 200, body: characters.draftHistory(actor, id) };
    }
    if (match[2] === 'history-version')
      return { status: 200, body: characters.historyVersion(actor, id, body(['version']).version) };
    if (match[2] === 'restore')
      return { status: 200, body: characters.restore(actor, id, body(['requestId', 'version', 'liveVersion'])) };
    if (match[2] === 'publish')
      return {
        status: 200,
        body: characters.publish(
          actor,
          id,
          body([
            'requestId',
            'draftRevision',
            'profileHash',
            'acknowledgeReview',
            // A colour-only change names no 预演 (the business object decides whether the draft really is one).
            ...(req.body && Object.hasOwn(req.body, 'previewId') ? ['previewId'] : []),
            ...(req.body && Object.hasOwn(req.body, 'materialId') ? ['materialId'] : []),
          ]),
        ),
      };
    if (match[2] === 'review-start')
      return {
        status: 202,
        queuesWork: true,
        body: characters.startPreview(
          actor,
          id,
          body([
            'requestId',
            'draftRevision',
            'profileHash',
            'message',
            ...(req.body && Object.hasOwn(req.body, 'simulatedTime') ? ['simulatedTime'] : []),
            ...(req.body && Object.hasOwn(req.body, 'castSource') ? ['castSource'] : []),
            ...optional('model'),
          ]),
        ),
      };
    if (match[2] === 'run-start')
      return {
        status: 202,
        queuesWork: true,
        body: characters.startRun(
          actor,
          id,
          body([
            'requestId',
            'draftRevision',
            'profileHash',
            ...(req.body && Object.hasOwn(req.body, 'label') ? ['label'] : []),
            ...(req.body && Object.hasOwn(req.body, 'simulatedTime') ? ['simulatedTime'] : []),
            ...(req.body && Object.hasOwn(req.body, 'castSource') ? ['castSource'] : []),
            ...(req.body && Object.hasOwn(req.body, 'evalSetId') ? ['evalSetId'] : ['inputs']),
          ]),
        ),
      };
    if (match[2] === 'run-list') {
      body([]);
      return { status: 200, body: characters.runList(actor, id) };
    }
    if (match[2] === 'run-detail') return { status: 200, body: characters.runDetail(actor, id, body(['runId']).runId) };
    if (match[2] === 'preview-detail')
      return { status: 200, body: characters.previewDetail(actor, id, body(['previewId']).previewId) };
    if (match[2] === 'previews-status')
      return { status: 200, body: characters.previewsStatus(actor, id, body(['runId']).runId ?? null) };
    if (match[2] === 'review-status')
      return { status: 200, body: characters.previewStatus(actor, id, body(['previewId']).previewId) };
    const value = body(['expectedRevision']);
    return {
      status: 200,
      body:
        match[2] === 'discard'
          ? characters.discard(actor, id, value.expectedRevision)
          : characters.preview(actor, id, value.expectedRevision),
    };
  }
  if (path === `${base}/login`) {
    const value = body(['token']);
    ensure(req.origin, 'ADMIN_UNAUTHORIZED');
    admin.guard('grant-login', peer());
    return login(admin.login(value.token, req.origin));
  }
  if (path === `${base}/email/login`) {
    const value = body(['email', 'password']);
    return login(await admin.emailLogin(value.email, value.password, req.origin, peer()));
  }
  if (path === `${base}/email/bind/start`) {
    auth();
    const value = body(['email']);
    return { status: 200, body: await admin.startBinding(req.adminCookie, req.csrf, req.origin, value.email) };
  }
  if (path === `${base}/email/bind/finish`) {
    auth();
    const value = body(['challengeId', 'code', 'password']);
    return login(
      await admin.finishBinding(req.adminCookie, req.csrf, req.origin, value.challengeId, value.code, value.password),
    );
  }
  if (path === `${base}/email/reset/start`) {
    const value = body(['email']);
    return { status: 200, body: await admin.startReset(value.email, req.origin, peer()) };
  }
  if (path === `${base}/email/reset/finish`) {
    const value = body(['challengeId', 'code', 'password']);
    return {
      status: 200,
      body: await admin.finishReset(req.origin, peer(), value.challengeId, value.code, value.password),
    };
  }
  if (path === `${base}/metrics/stage-latency`) {
    auth();
    const value = body(['days']);
    return { status: 200, body: admin.stageLatency(req.adminCookie, req.csrf, req.origin, value.days) };
  }
  if (path === `${base}/models/read`) {
    auth();
    body([]);
    return { status: 200, body: admin.modelSettings(req.adminCookie, req.csrf, req.origin) };
  }
  if (path === `${base}/models/save`) {
    auth();
    ensure(req.body && typeof req.body === 'object' && !Array.isArray(req.body), 'INVALID_REQUEST');
    return { status: 200, body: admin.saveModelSettings(req.adminCookie, req.csrf, req.origin, req.body) };
  }
  if (path === `${base}/models/review-read`) {
    auth();
    body([]);
    return { status: 200, body: admin.reviewModelView(req.adminCookie, req.csrf, req.origin) };
  }
  if (path === `${base}/models/review-save`) {
    auth();
    ensure(req.body && typeof req.body === 'object' && !Array.isArray(req.body), 'INVALID_REQUEST');
    return { status: 200, body: admin.saveReviewModel(req.adminCookie, req.csrf, req.origin, req.body) };
  }
  if (path === `${base}/members/list`) {
    auth();
    body([]);
    return { status: 200, body: admin.list(req.adminCookie, req.csrf, req.origin) };
  }
  if (path === `${base}/members/issue`) {
    auth();
    const value = body(['requestId', 'label', 'memberId', 'permissions']);
    return {
      status: 200,
      body: admin.issueMember(req.adminCookie, req.csrf, req.origin, {
        requestId: value.requestId,
        label: value.label,
        memberId: value.memberId,
        permissions: value.permissions,
      }),
    };
  }
  if (path === `${base}/members/permissions`) {
    auth();
    const value = body([
      'memberId',
      'permissions',
      ...(req.body && Object.hasOwn(req.body, 'expectedPermissions') ? ['expectedPermissions'] : []),
    ]);
    ensure(typeof value.memberId === 'string', 'INVALID_REQUEST');
    return {
      status: 200,
      body: admin.setPermissions(
        req.adminCookie,
        req.csrf,
        req.origin,
        value.memberId,
        value.permissions,
        value.expectedPermissions,
      ),
    };
  }
  if (path === `${base}/members/revoke-credential`) {
    auth();
    const value = body(['grantId']);
    ensure(typeof value.grantId === 'string', 'INVALID_REQUEST');
    return { status: 200, body: admin.revokeGrant(req.adminCookie, req.csrf, req.origin, value.grantId) };
  }
  return null;
}
