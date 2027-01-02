import { REFUSED, UNKNOWN_OUTCOME } from './error-sentences.ts';
import { characterWorkbench, characterAdminError } from './character-workbench.ts';
import { previewWorkbench } from './preview/preview-workbench.ts';
import { permissionMatrixEditor } from './permission-matrix.ts';
import { membersView } from './members-view.ts';
import { overviewView } from './overview-view.ts';
import { pointsView } from './points-view.ts';
import { broadcastView } from './broadcast-view.ts';
import { memesView } from './memes-view.ts';
import { systemView } from './system-view.ts';
import { costsView } from './costs-view.ts';
import { modelsView } from './models-view.ts';
import { watchFieldWidths } from './ui/field-width.ts';
import { inlineConfirm } from './ui/inline-confirm.ts';
import { pageAccess } from './shell/access.ts';
import { canSeePage } from './shell/admin-nav.ts';
import { addressBar } from './shell/admin-router.ts';
import { connectionLine } from './shell/connection.ts';
import { controlLocks } from './shell/control-locks.ts';
import { pageNavigation } from './shell/navigation.ts';
import { pageLoads } from './shell/page-loads.ts';
import { environmentLabel, pageMarkup } from './shell/page-markup.ts';
import { pagePaint } from './shell/page-paint.ts';
import type { Port } from './shell/page-port.ts';
import { pageShell, type PageViews } from './shell/page-state.ts';
import { pageStatus } from './shell/page-status.ts';
import { rolePicker } from './shell/role-picker.ts';
import { pageSession } from './shell/session.ts';
import { bindEmailTip, signInForms } from './shell/sign-in.ts';
import { workbenchStage } from './shell/workbench-stage.ts';
import { toastHost } from './ui/toast.ts';
import { characterColour } from './ui/character-colour.ts';
import { castView } from './cast/cast-view.ts';
import { profileImportView } from './profile-import/profile-import-view.ts';
import { cocreationInbox } from './cocreation-inbox.ts';
import { exportButton, type MakeExport } from './export/export-dialog.ts';
import { adoptBox } from './speech-profile/adopt-box.ts';
import { othersReader } from './speech-profile/profile-draft.ts';
import { conversationsView } from './conversations-view.ts';
import { feedbackView } from './feedback-view.ts';
import { arcOrderView } from './owner/arc-order-view.ts';
import { browserDownload, inviteTiersView } from './invite-tiers-view.ts';
import { reviewCompareSection } from './preview/review-compare-view.ts';
import {
  ADMIN_PERMISSION_ITEMS,
  ADMIN_PERMISSION_LIMIT,
  canCreateCharacter,
  hasCastPermission,
  hasCharacterPermission,
  type AdminPermission,
} from '../../../../../packages/contracts/web-admin-permissions.ts';
import { InviteLocalApiError } from '../../services/invite-local-api.ts';
import { keepScroll } from './ui/keep-scroll.ts';

export function adminAccountError(error: unknown) {
  const characterError = characterAdminError(error);
  if (characterError) return characterError;
  const code = error instanceof InviteLocalApiError ? error.code : '';
  return (
    (
      {
        MODEL_TIER_EMPTY: '每一类玩家至少要保留一个已开启的模型，本次未保存。',
        MODEL_SETTINGS_CONFLICT: '设置已被另一位管理员修改。请重新打开本页核对最新内容后再保存；本次未覆盖。',
        WEB_INVITE_POINTS_REQUIRED: '需要先开启模型选择/积分，才能建每天补充的批次。',
        MODEL_SETTINGS_UNAVAILABLE: '这个站点的数据库还没有升级到模型与价格，请联系开发。',
        PLAYER_NOT_FOUND: '没有找到这位玩家。请核对完整的邮箱或 8 位玩家编号。',
        POINTS_NOT_ENABLED: '积分功能还没有打开，现在不能发放或重置。',
        BUDGET_UNLIMITED: '这个供应商的预算不限额，不需要充值。',
        BUDGET_UNAVAILABLE:
          '预算服务暂时没有回应，充值结果未确认。请重新打开本页核对剩余额度后再试（同一次点击不会重复充值）。',
        SYSTEM_UNAVAILABLE: '这个环境没有提供这项系统功能。',
        STATS_UNAVAILABLE: '这个站点的数据库还没有升级到统计功能，请联系开发。',
        IDEMPOTENCY_CONFLICT: '这次提交与之前的同一请求内容不一致，请重新打开本页后重试。',
        INVALID_REQUEST: '填写的内容不符合要求（每条点数 1–200，语音加点 0–20，均为整数）。',
        CAST_REVISION_CONFLICT: '草稿已被另一位管理员修改，本次没有保存。你写的内容还在页面上。',
        CAST_INVALID: '有些内容不符合要求，请看页面上的提示。',
        CAST_PUBLISH_BLOCKED: '还有问题挡着发布，请先解决页面上列出的问题。',
        CAST_DRAFT_NOT_EMPTY: '草稿不是空的，不能再从旧资料导入。',
        CAST_UNAVAILABLE: '这个站点的数据库还没有升级到关系与故事，请联系开发。',
        ADMIN_PERMISSIONS_CONFLICT: '权限已被另一页面修改。请重新打开本页核对后再保存；本次未覆盖新权限。',
        ADMIN_LOGIN_INVALID: '邮箱或密码不正确。',
        ADMIN_INVALID_GRANT: '凭据已使用、已过期或已撤销，请联系主管理员。',
        ADMIN_UNAUTHORIZED: '登录已过期，请重新登录。',
        ADMIN_OWNER_REQUIRED: '此操作仅限主管理员。',
        ADMIN_PERMISSION_REQUIRED: '当前没有这项管理权限。账号仍可登录，请联系主管理员调整权限。',
        ADMIN_PASSWORD_INVALID: '新设密码需要 8–18 个字符；以前设置的较长密码仍可登录。',
        ADMIN_EMAIL_INVALID: '请填写有效的邮箱地址。',
        ADMIN_CODE_INVALID: '验证码无效或已过期，请核对最新一封邮件；连续错误后需重新申请。',
        ADMIN_EMAIL_UNAVAILABLE: '邮件服务尚未就绪。你仍可使用一次性凭据登录和管理。',
        ADMIN_EMAIL_UNAVAILABLE_FOR_BINDING: '无法绑定此邮箱，请使用其他邮箱或联系主管理员。',
        ADMIN_EMAIL_ALREADY_BOUND: '此账号已绑定邮箱，请重新打开本页查看。',
        RATE_LIMITED: '操作太频繁，请稍后再试。',
        ACCESS_REQUIRED: '需要先通过 Cloudflare Access 验证身份。',
        ORIGIN_INVALID: '请从管理页面操作，不要直接打开接口地址。',
      } as Record<string, string>
    )[code] ??
    // Only a request whose outcome is truly unknown (no answer, a 5xx) gets the "unconfirmed" text; a named 4xx refusal changed nothing.
    (error instanceof InviteLocalApiError && error.status >= 400 && error.status < 500 && error.status !== 408
      ? REFUSED
      : UNKNOWN_OUTCOME)
  );
}

/** Administrator-only surface. No player registration, external identity providers or browser secret storage. */
export function startAccountAdminPage(root: HTMLElement, port: Port): () => void {
  root.innerHTML = pageMarkup();
  const shell = pageShell(root, port);
  const { state, q, value, cleanups, listen } = shell;
  // Every single-line field gets its width class (docs/ADMIN_LAYOUT.md); layout only.
  const stopFieldWidths = watchFieldWidths(root);
  bindEmailTip(root);
  // No click moves the page: every scroller of the console keeps its position through a repaint (ui/keep-scroll.ts).
  const scroll = keepScroll(root);
  const { status, statusLine, accessNotice, report, toastTo } = pageStatus(shell, adminAccountError);
  const rights = pageAccess(shell);
  const { access, canEditCharacter, canPreview, canCocreation } = rights;
  // The parts below call each other only once the console is open, so each is handed the others as functions.
  const { lockedBy, lockedWithin, run, submit } = controlLocks(shell, {
    render: () => render(),
    handleError: (error) => session.handleError(error),
  });
  const address = addressBar(window);
  const roleNames = new Map<string, string>();
  let workbench: ReturnType<typeof characterWorkbench> | null = null;
  let previewBench: PageViews['previewBench'] = null;
  let inbox: ReturnType<typeof cocreationInbox> | null = null;
  /** Grouped permissions with 共生项 and presets; the inbox group only when this page has an inbox. */
  const permissionControls = (
    host: HTMLElement,
    initial: readonly AdminPermission[],
    onChange?: (dirty: number) => void,
    adding?: boolean,
  ) =>
    permissionMatrixEditor(host, initial, {
      cocreation: !!port.cocreation,
      conversations: !!port.conversations && state.session?.features?.chatReview === true,
      ...(onChange ? { onChange } : {}),
      ...(adding ? { adding } : {}),
    });
  const { refreshCounts, loader, startLoad, runLatest, cancelLoad, openLoad } = pageLoads(shell, rights, {
    views: () => views,
    stage: () => stage,
    render: () => render(),
    report,
    handleError: (error) => session.handleError(error),
    paintConnection: (link, reason) => connection.paintConnection(link, reason),
  });
  const { clearSecrets, showSecret } = signInForms(shell, {
    status,
    submit,
    active: (result) => session.active(result),
    navigate: (next) => navigate(next),
    clearInviteSecrets: () => tiers.clearSecrets(),
  });
  const { closeMenu, whenLeaveOk, navigate, follow } = pageNavigation(shell, rights, {
    address,
    views: () => views,
    status,
    scroll,
    clearSecrets,
    render: () => render(),
    openLoad,
  });
  const workbenchHost = {
    api: port.characters,
    member: () => state.session?.member ?? null,
    run,
    status: (text: string) => {
      if (!state.disposed) status.textContent = text;
    },
    // 说话档案's 删除 / 移到 say so with 撤销 (the console's toasts, made further down)
    toast: (text: string, tone?: 'ok' | 'info' | 'warn' | 'danger', action?: { label: string; run: () => void }) => {
      if (!state.disposed) toasts.show(text, tone ?? 'info', action);
    },
    disposed: () => state.disposed,
  };
  const stage = workbenchStage(shell, rights, { views: () => views, openLoad });
  const { importHost, arcHost, newRole, importRoles, arcButton, rolesHost, editorHost, previewHost } = stage;
  const { editorRead, openRole } = stage;
  const rosterColourOf = new Map<string, string>();
  let lastRoles: Parameters<typeof picker.show>[0] = [];
  const picker = rolePicker(rolesHost, {
    emptyText: '当前没有可查看的角色。',
    compact: {
      colour: (id) => {
        const colour = characterColour(id);
        rosterColourOf.set(id, colour);
        return colour;
      },
    },
    badges: () => state.unread,
    // This admin's own order of one sidebar group; a refusal puts the rail back and says so.
    onReorder: async (group, ids) => {
      try {
        await port.characters!.saveOrder(group, ids);
      } catch (error) {
        toasts.show(characterAdminError(error) ?? '排序没有保存。', 'warn');
        throw error;
      }
    },
    openInbox: (characterId) => {
      if (state.disposed) return;
      whenLeaveOk(() => {
        if (!navigate('cocreation', characterId)) return;
        openLoad();
      });
    },
    onPick: (characterId) => {
      if (state.disposed) return;
      const go = () => {
        if (!navigate('characters', characterId)) return;
        // Still the picked role when its turn comes (a later pick, or leaving the page, replaces this one).
        runLatest(async () => {
          if (state.page === 'characters' && state.routeId === characterId) await openRole(characterId);
        });
      };
      if (state.page === 'characters' && state.routeId === characterId) go();
      else whenLeaveOk(go);
    },
  });
  workbench = characterWorkbench(editorHost, {
    ...workbenchHost,
    badges: () => state.unread,
    directory: 'none',
    headerHost: q('#wb-head'),
    colourOf: (characterId) => rosterColourOf.get(characterId),
    previewMount: previewHost,
    // The 梗 档位 of 说话档案 adds a single-entry setting only for a term the dictionary holds (exact).
    ...(port.cast
      ? {
          memeLookup: async (term: string) =>
            (await port.cast!.memesList({ query: term, year: null, tag: null, state: 'all', page: 1 })).entries.some(
              (entry) => entry.term === term,
            ),
        }
      : {}),
    modalParent: () => q('main'),
    canPreview: (characterId) => !!previewBench && canPreview(characterId),
    onSeed: (characterId, seed) => picker.setSeed(characterId, seed),
    onDirty: () => previewBench?.refresh(),
    onSaved: (saved) => previewBench?.syncDraft(saved),
    onDirectory: (roles) => {
      for (const role of roles) roleNames.set(role.characterId, role.displayName);
      picker.show(roles);
    },
    onView: (id) => {
      if (state.quiet || state.page !== 'characters') return;
      state.routeId = id;
      address.push({ page: 'characters', id });
    },
  });
  const profileImporter = port.profileImport
    ? profileImportView(importHost, {
        api: port.profileImport,
        run,
        toast: (text, tone) => toasts.show(text, tone ?? 'info'),
        disposed: () => state.disposed,
        // The roster and the open role are read again: new roles, new draft revisions, the code and the checklist.
        onImported: async () => {
          const load = loader();
          if (load) await load();
        },
      })
    : null;
  const arcOrder = port.owner
    ? arcOrderView(arcHost, {
        api: port.owner,
        run,
        toast: (text, tone) => toasts.show(text, tone ?? 'info'),
        disposed: () => state.disposed,
      })
    : null;
  listen(arcButton, 'click', () => {
    if (state.disposed || !arcOrder) return;
    if (arcOrder.isOpen()) arcOrder.close();
    else arcOrder.open();
  });
  listen(importRoles, 'click', () => {
    if (state.disposed) return;
    whenLeaveOk(() => profileImporter?.open());
  });
  listen(newRole, 'click', () => {
    if (state.disposed) return;
    whenLeaveOk(() => {
      previewBench?.clear();
      previewHost.hidden = true;
      picker.select(null);
      state.routeId = null;
      workbench!.openNew();
      editorRead.settle(1, '');
    });
  });
  // The one 说话档案 adopt box (⭐ in 多轮预演 and 测试对话, 加入说话档案 in 共创收件箱).
  const profileOthers = othersReader(port.characters);
  const profileBox = adoptBox({
    characters: port.characters,
    others: profileOthers,
    parent: () => q('main'),
    canEdit: canEditCharacter,
    nameOf: (characterId) => roleNames.get(characterId) ?? '这个角色',
    run,
    toast: (text, tone) => toasts.show(text, tone ?? 'info'),
    errorText: characterAdminError,
    disposed: () => state.disposed,
  });
  // Every page's 导出 button is made here (one dialog, one place for the words); a page adds its own choices and filters.
  const makeExport: MakeExport = (choices) =>
    exportButton({
      parent: q('main'),
      api: port.exports,
      choices,
      run: (task) => run(task),
      status: (text) => toasts.show(text, 'ok'),
    });
  previewBench = port.previews
    ? previewWorkbench(previewHost, {
        adopt: (input) => void profileBox.open(input),
        makeExport,
        api: port.previews,
        characters: port.characters,
        member: () => state.session?.member ?? null,
        run,
        status: (text: string) => {
          if (!state.disposed) status.textContent = text;
        },
        disposed: () => state.disposed,
        toast: (text, tone, action) => toasts.show(text, tone ?? 'info', action),
        modalParent: () => q('main'),
        changed: () => void workbench?.syncPreviews().catch(() => {}),
        draftUnsaved: () => workbench?.isDirty() === true,
        saveDraft: () => workbench?.saveDraft(),
        ...(port.owner ? { owner: port.owner, confirm: (options, hostNode) => inlineConfirm(hostNode, options) } : {}),
      })
    : null;
  inbox = port.cocreation
    ? cocreationInbox(q('#admin-cocreation'), {
        api: port.cocreation,
        leaveMs: 220,
        characters: port.characters,
        canManage: () => canCocreation('cocreation.manage'),
        isOwner: () => state.session?.member.role === 'owner',
        makeExport,
        canEditCharacter,
        adoptProfile: (input) => void profileBox.open(input),
        others: profileOthers,
        ...(port.cocreationWordings ? { wordings: port.cocreationWordings } : {}),
        ...(port.cocreationWorldbg ? { worldbg: port.cocreationWorldbg } : {}),
        ...(port.cocreationRelations
          ? {
              relations: port.cocreationRelations,
              canEditCast: () =>
                state.session?.member.role === 'owner' ||
                (!!state.session && hasCastPermission(state.session.member.permissions, 'cast.edit')),
            }
          : {}),
        ...(port.cast
          ? {
              castRevision: () => port.cast!.draft().then((draft) => draft.revision),
              canEditCast: () =>
                state.session?.member.role === 'owner' ||
                (!!state.session && hasCastPermission(state.session.member.permissions, 'cast.edit')),
            }
          : {}),
        ...(port.cocreationPoints
          ? { adoptPoints: () => port.cocreationPoints!().then((points) => points.adoptPoints) }
          : {}),
        run,
        status: (text) => {
          if (!state.disposed) status.textContent = text;
        },
        disposed: () => state.disposed,
        onChanged: () => void refreshCounts(),
      })
    : null;
  const castPage = castView(q('#admin-cast'), {
    api: port.cast ?? null,
    characters: port.characters,
    canCreateCharacter: () => {
      const member = state.session?.member;
      return !!member && (member.role === 'owner' || canCreateCharacter(member.permissions));
    },
    can: (permission) =>
      state.session?.member.role === 'owner' ||
      (!!state.session && hasCastPermission(state.session.member.permissions, permission)),
    run,
    runLatest,
    status: (text) => {
      if (!state.disposed) status.textContent = text;
    },
    confirm: (options, host) => inlineConfirm(host, options),
    toast: (text, tone) => toasts.show(text, tone ?? 'info'),
    disposed: () => state.disposed,
    download: browserDownload,
  });
  const toasts = toastHost(q('main'));
  toastTo((text, tone) => void toasts.show(text, tone));
  const unavailable = () => Promise.reject(new Error('ADMIN_SYSTEM_UNAVAILABLE'));
  const overview = overviewView(q('#admin-overview'), {
    load: () => (port.overview ? port.overview() : unavailable()),
    makeExport,
    run,
    runLatest,
    disposed: () => state.disposed,
    chart: port.chart
      ? { load: (metric, range) => port.chart!(metric, range), available: () => canSeePage('costs', access()) }
      : undefined,
    stats: port.playerStats
      ? {
          load: (range) => port.playerStats!(range),
          available: () => canSeePage('costs', access()),
        }
      : undefined,
  });
  const system = systemView(q('#admin-system'), {
    load: () => (port.systemStatus ? port.systemStatus() : unavailable()),
    loadMetrics: (days) => (port.systemMetrics ? port.systemMetrics(days) : unavailable()),
    renewPrices: (requestId) => (port.renewPrices ? port.renewPrices(requestId) : unavailable()),
    topUp: (input) => (port.budgetTopUp ? port.budgetTopUp(input) : unavailable()),
    ...(port.integrityCheck ? { integrityCheck: (requestId: string) => port.integrityCheck!(requestId) } : {}),
    ...(port.retryHeldPurges ? { retryHeldPurges: () => port.retryHeldPurges!() } : {}),
    unknownCalls:
      port.unknownCalls && port.resolveUnknownCall
        ? { load: () => port.unknownCalls!(), resolve: (input) => port.resolveUnknownCall!(input) }
        : undefined,
    ...(port.replyEnds ? { replyEnds: () => port.replyEnds!() } : {}),
    ...(port.failedReplies ? { failedReplies: () => port.failedReplies!() } : {}),
    isOwner: () => state.session?.member.role === 'owner',
    makeExport,
    run,
    runLatest,
    confirm: (options, host) => inlineConfirm(host, options),
    toast: (text) => toasts.show(text, 'ok'),
    newRequestId: () => globalThis.crypto.randomUUID(),
    disposed: () => state.disposed,
  });
  const costs = costsView(q('#admin-costs'), {
    load: (range) => (port.costs ? port.costs(range) : unavailable()),
    spend: port.spendByType ? (range) => port.spendByType!(range) : undefined,
    spendRecent: port.spendRecent ? (range) => port.spendRecent!(range) : undefined,
    makeExport,
    run,
    disposed: () => state.disposed,
  });
  const points = pointsView(q('#admin-points'), {
    preview: (to, amount) => (port.pointsPreview ? port.pointsPreview(to, amount) : unavailable()),
    grant: (input) => (port.pointsGrant ? port.pointsGrant(input) : unavailable()),
    errorText: adminAccountError,
    resetPreview: () => (port.resetPreview ? port.resetPreview() : unavailable()),
    reset: (requestId) => (port.resetPoints ? port.resetPoints(requestId) : unavailable()),
    ...(port.cocreationPoints && port.saveCocreationPoints
      ? { cocreation: { read: () => port.cocreationPoints!(), save: (input) => port.saveCocreationPoints!(input) } }
      : {}),
    isOwner: () => state.session?.member.role === 'owner',
    run,
    runLatest,
    confirm: (options, host) => inlineConfirm(host, options),
    toast: (text) => toasts.show(text, 'ok'),
    newRequestId: () => globalThis.crypto.randomUUID(),
    disposed: () => state.disposed,
  });
  const memes = memesView(q('#admin-memes'), {
    api:
      port.cast ?? (new Proxy({}, { get: () => () => Promise.reject(new Error('ADMIN_MEMES_UNAVAILABLE')) }) as never),
    makeExport,
    canEdit: () =>
      state.session?.member.role === 'owner' ||
      (!!state.session && hasCastPermission(state.session.member.permissions, 'cast.edit')),
    newRequestId: () => globalThis.crypto.randomUUID(),
    disposed: () => state.disposed,
    runLatest,
    toast: (text) => toasts.show(text, 'ok'),
    // The permanent delete of his own entries asks in place.
    confirm: (options, host) => inlineConfirm(host, options),
  });
  const broadcast = broadcastView(q('#admin-broadcast'), {
    api:
      port.broadcast ??
      (new Proxy({}, { get: () => () => Promise.reject(new Error('ADMIN_BROADCAST_UNAVAILABLE')) }) as never),
    makeExport,
    run,
    runLatest,
    confirm: (options, host) => inlineConfirm(host, options),
    toast: (text) => toasts.show(text, 'ok'),
    newRequestId: () => globalThis.crypto.randomUUID(),
    disposed: () => state.disposed,
  });
  const tiers = inviteTiersView(q('#admin-invites'), {
    port,
    isOwner: () => state.session?.member.role === 'owner',
    makeExport,
    run,
    runLatest,
    confirm: (options, host) => inlineConfirm(host, options),
    toast: (text) => toasts.show(text, 'ok'),
    newRequestId: () => globalThis.crypto.randomUUID(),
    disposed: () => state.disposed,
  });
  // 审核对比 compares review models, not a character, so it is a section of 模型与价格.
  const compare = port.previews?.reviewCompare
    ? reviewCompareSection({
        api: port.previews.reviewCompare,
        canStart: () =>
          state.session?.member.role === 'owner' ||
          (!!state.session && hasCharacterPermission(state.session.member.permissions, 'preview', '*')),
        run,
        toast: (text, tone) => toasts.show(text, tone ?? 'info'),
        disposed: () => state.disposed,
        modalParent: () => q('main'),
        download: browserDownload,
      })
    : null;
  const models = modelsView(q('#admin-models'), {
    ...(compare ? { compare: compare.node } : {}),
    load: () => (port.modelSettings ? port.modelSettings() : Promise.reject(new Error('ADMIN_MODELS_UNAVAILABLE'))),
    save: (input) =>
      port.saveModelSettings ? port.saveModelSettings(input) : Promise.reject(new Error('ADMIN_MODELS_UNAVAILABLE')),
    ...(port.reviewModel && port.saveReviewModel
      ? { review: { load: () => port.reviewModel!(), save: (input) => port.saveReviewModel!(input) } }
      : {}),
    ...(port.writerSetting && port.saveWriterSetting
      ? { writer: { load: () => port.writerSetting!(), save: (input) => port.saveWriterSetting!(input) } }
      : {}),
    ...(port.naturalWriter && port.saveNaturalWriter
      ? { natural: { load: () => port.naturalWriter!(), save: (input) => port.saveNaturalWriter!(input) } }
      : {}),
    ...(port.voiceModelSetting && port.saveVoiceModelSetting
      ? { voice: { load: () => port.voiceModelSetting!(), save: (input) => port.saveVoiceModelSetting!(input) } }
      : {}),
    ...(port.groupSettings && port.saveGroupSettings
      ? { group: { load: () => port.groupSettings!(), save: (input) => port.saveGroupSettings!(input) } }
      : {}),
    isOwner: () => state.session?.member.role === 'owner',
    run,
    runLatest,
    confirm: (options, host) => inlineConfirm(host, options),
    toast: (text) => toasts.show(text, 'ok'),
    newRequestId: () => globalThis.crypto.randomUUID(),
    disposed: () => state.disposed,
  });
  const reviews = conversationsView(q('#admin-conversations'), {
    api: port.conversations ?? {
      list: () => Promise.reject(new Error('ADMIN_CONVERSATIONS_UNAVAILABLE')),
      detail: () => Promise.reject(new Error('ADMIN_CONVERSATIONS_UNAVAILABLE')),
      export: () => Promise.reject(new Error('ADMIN_CONVERSATIONS_UNAVAILABLE')),
    },
    run,
    runLatest,
    makeExport,
    status: (text) => {
      if (!state.disposed) status.textContent = text;
    },
    disposed: () => state.disposed,
    adoptLine: (input) => void profileBox.open(input),
    ...(port.owner
      ? {
          owner: port.owner,
          isOwner: () => state.session?.member.role === 'owner',
          confirm: (options, host) => inlineConfirm(host, options),
          toast: (text, tone) => toasts.show(text, tone ?? 'info'),
        }
      : {}),
  });
  const feedbackPage = feedbackView(q('#admin-feedback'), {
    api: port.feedback ?? {
      counts: () => Promise.reject(new Error('ADMIN_FEEDBACK_UNAVAILABLE')),
      list: () => Promise.reject(new Error('ADMIN_FEEDBACK_UNAVAILABLE')),
      heard: () => Promise.reject(new Error('ADMIN_FEEDBACK_UNAVAILABLE')),
      audio: () => Promise.reject(new Error('ADMIN_FEEDBACK_UNAVAILABLE')),
    },
    run,
    makeExport,
    status: (text) => {
      if (!state.disposed) status.textContent = text;
    },
    disposed: () => state.disposed,
  });
  const members = membersView({
    head: q('#admin-members-head'),
    presetHost: q('#admin-new-permissions'),
    gridHost: q('#admin-new-grid'),
    nameInput: q<HTMLInputElement>('#admin-member-label'),
    issueButton: q<HTMLButtonElement>('#admin-member-issue button[type="submit"]'),
    reasonHost: q('#admin-issue-reason'),
    table: q('#admin-members-table'),
    list: q('#admin-members-list'),
    newButton: q('#admin-member-new'),
    form: q('#admin-member-issue'),
    shown: (item) =>
      (!!port.cocreation || !item.startsWith('cocreation.')) &&
      (state.session?.features?.chatReview === true || !item.startsWith('conversations.')),
    permissionControls,
    run,
    runLatest,
    busy: () => lockedBy(q<HTMLButtonElement>('#admin-member-issue button[type="submit"]')),
    api: port,
    showSecret,
    status: (text) => {
      if (!state.disposed) status.textContent = text;
    },
    disposed: () => state.disposed,
    permissionLimit: ADMIN_PERMISSION_LIMIT,
    totalPermissions: ADMIN_PERMISSION_ITEMS.length,
  });
  const views: PageViews = {
    workbench,
    previewBench,
    picker,
    inbox,
    castPage,
    memes,
    members,
    tiers,
    overview,
    points,
    broadcast,
    system,
    costs,
    reviews,
    feedbackPage,
    models,
  };
  const clearManagement = () => {
    editorRead.clear();
    tiers.clear();
    members.clear();
    workbench?.clear();
    previewBench?.clear();
    castPage?.clear();
    picker.clear();
    overview.clear();
    system.clear();
    costs.clear();
    points.clear();
    broadcast.clear();
    memes.clear();
    reviews.clear();
    models.clear();
    inbox?.clear();
    state.unread = {};
  };
  const render = pagePaint(shell, rights, {
    views: () => views,
    stage: () => stage,
    accessNotice,
    lockedBy,
    lockedWithin,
    closeMenu,
  });
  const session = pageSession(shell, rights, {
    address,
    views: () => views,
    status,
    accessNotice,
    report,
    run,
    render,
    whenLeaveOk,
    navigate,
    loader,
    openLoad,
    cancelLoad,
    clearSecrets,
    clearManagement,
  });
  follow();
  submit('#admin-member-issue', async () => {
    if (state.session?.member.role !== 'owner') return;
    await members.issue(value('admin-member-label').trim());
  });
  session.watch();
  const connection = connectionLine(shell, { statusLine, refresh: session.refresh, startLoad, openLoad });
  q<HTMLElement>('#admin-env').textContent = environmentLabel(window.location?.hostname);
  render();
  session.restore();
  return () => {
    state.loadControl?.abort();
    state.disposed = true;
    clearSecrets();
    state.session = null;
    workbench?.dispose();
    previewBench?.dispose();
    compare?.dispose();
    profileImporter?.dispose();
    castPage.dispose();
    toasts.dispose();
    inbox?.dispose();
    for (const cleanup of cleanups) cleanup();
    stopFieldWidths();
    scroll.stop();
    root.replaceChildren();
  };
}
