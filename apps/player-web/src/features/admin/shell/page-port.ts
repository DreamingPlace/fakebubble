import type { AccountAdminApi } from '../../../services/account-admin-api.ts';
import type { CastAdminClient } from '../../../services/cast-admin-api.ts';
import type {
  CocreationAdminClient,
  CocreationRelationsClient,
  CocreationWorldbgClient,
  CocreationWordingsClient,
} from '../../../services/cocreation-admin-api.ts';
import type { ConversationsAdminClient } from '../../../services/conversations-admin-api.ts';
import type { OwnerAdminClient } from '../../../services/owner-admin-api.ts';
import type { PreviewAdminClient } from '../../../services/preview-admin-api.ts';
import type { ProfileImportClient } from '../../../services/profile-import-api.ts';

/** The clients the console is given. An optional one that is missing takes its page, card or button with it. */
export type Port = Pick<
  AccountAdminApi,
  | 'restore'
  | 'emailLogin'
  | 'login'
  | 'logout'
  | 'bindStart'
  | 'bindFinish'
  | 'resetStart'
  | 'resetFinish'
  | 'members'
  | 'issueMember'
  | 'setPermissions'
  | 'revokeCredential'
  | 'characters'
> & {
  /** The page-open that is loading now (its reads are cancelled by a newer one). Optional: a port without it never cancels. */
  setLoadSignal?: (signal: AbortSignal | null) => void;
  /** 预演 beside the editor of 角色工作台 (runs, eval sets, batched status). Without it the page keeps the single-preview panel. */
  previews?: PreviewAdminClient;
  /** 关系与故事. Optional: a page without it has no such page in the nav. */
  cast?: CastAdminClient;
  /** 导入角色资料 in 角色工作台. Optional: a page without it has no such button. */
  profileImport?: ProfileImportClient;
  /** 概览, 系统状态 and 积分发放. Optional: a page without `overview` has none of them in the nav. */
  overview?: AccountAdminApi['overview'];
  systemStatus?: AccountAdminApi['systemStatus'];
  systemMetrics?: AccountAdminApi['systemMetrics'];
  renewPrices?: AccountAdminApi['renewPrices'];
  budgetTopUp?: AccountAdminApi['budgetTopUp'];
  /** 完整性检查 and 重试清除 on 系统状态 (owner only). */
  integrityCheck?: AccountAdminApi['integrityCheck'];
  retryHeldPurges?: AccountAdminApi['retryHeldPurges'];
  /** 未确认的调用 on 系统状态. */
  unknownCalls?: AccountAdminApi['unknownCalls'];
  replyEnds?: AccountAdminApi['replyEnds'];
  failedReplies?: AccountAdminApi['failedReplies'];
  resolveUnknownCall?: AccountAdminApi['resolveUnknownCall'];
  pointsPreview?: AccountAdminApi['pointsPreview'];
  pointsGrant?: AccountAdminApi['pointsGrant'];
  resetPreview?: AccountAdminApi['resetPreview'];
  cocreationPoints?: AccountAdminApi['cocreationPoints'];
  saveCocreationPoints?: AccountAdminApi['saveCocreationPoints'];
  resetPoints?: AccountAdminApi['resetPoints'];
  /** 广播: the owner or broadcast.send. Optional: a page without it has no 广播 in the nav. */
  broadcast?: AccountAdminApi['broadcast'];
  /** 玩家统计 and 消耗表: the owner or stats.read. Optional: a page without them has neither in the nav. */
  playerStats?: AccountAdminApi['playerStats'];
  costs?: AccountAdminApi['costs'];
  /** 导出, the one button of each page. Optional: without it no page has the button. */
  exports?: AccountAdminApi['exports'];
  /** 总览's chart, 消耗表 by user type and 玩家统计's chat users: the owner or stats.read. Optional like the rest. */
  chart?: AccountAdminApi['chart'];
  spendByType?: AccountAdminApi['spendByType'];
  spendRecent?: AccountAdminApi['spendRecent'];
  /** 邀请与额度 (the owner, or an administrator holding invites.manage). Optional: a page without them shows nothing on that page. */
  inviteBatches?: AccountAdminApi['inviteBatches'];
  inviteBatchDetail?: AccountAdminApi['inviteBatchDetail'];
  exportInviteBatch?: AccountAdminApi['exportInviteBatch'];
  createInviteBatch?: AccountAdminApi['createInviteBatch'];
  editInviteBatch?: AccountAdminApi['editInviteBatch'];
  revokeInviteBatch?: AccountAdminApi['revokeInviteBatch'];
  revokeTierCode?: AccountAdminApi['revokeTierCode'];
  revokeEntitlement?: AccountAdminApi['revokeEntitlement'];
  /** 系统 → 模型与价格 (any administrator may read; saving needs the owner role or models.manage). Optional: a page without it has no such page. */
  modelSettings?: AccountAdminApi['modelSettings'];
  reviewModel?: AccountAdminApi['reviewModel'];
  saveReviewModel?: AccountAdminApi['saveReviewModel'];
  /** 回复写法 (owner only; the card is drawn only for the owner). */
  writerSetting?: AccountAdminApi['writerSetting'];
  saveWriterSetting?: AccountAdminApi['saveWriterSetting'];
  /** 自然度新版 (实验): any administrator reads it (read-only unless the owner); only the owner saves. */
  naturalWriter?: AccountAdminApi['naturalWriter'];
  saveNaturalWriter?: AccountAdminApi['saveNaturalWriter'];
  /** 群聊 (any administrator reads it; only the owner saves; no card while GROUP_CHAT is off): the card of 模型与价格. */
  groupSettings?: AccountAdminApi['groupSettings'];
  saveGroupSettings?: AccountAdminApi['saveGroupSettings'];
  /** 语音模型 (any administrator reads it; the owner switches it): the card of 模型与价格. */
  voiceModelSetting?: AccountAdminApi['voiceModelSetting'];
  saveVoiceModelSetting?: AccountAdminApi['saveVoiceModelSetting'];
  saveModelSettings?: AccountAdminApi['saveModelSettings'];
  /** 共创收件箱. Optional: a page without it simply has no inbox tab. */
  cocreation?: Pick<CocreationAdminClient, 'counts' | 'list' | 'detail' | 'setStatus' | 'star' | 'note' | 'adopt'> &
    Partial<Pick<CocreationAdminClient, 'unadopt' | 'addToCastStory' | 'adoptAnswers'>>;
  /** Relation notes and 玩家眼中的关系 (optional; without it the inbox has neither). */
  cocreationRelations?: Pick<CocreationRelationsClient, 'detail' | 'stats' | 'adopt' | 'reject' | 'exclude' | 'tidy'> &
    Partial<Pick<CocreationRelationsClient, 'adoptReason'>>;
  /** Players' suggestions for the world background (a kind of the inbox; without it the inbox has no such kind). */
  cocreationWorldbg?: Pick<
    CocreationWorldbgClient,
    'list' | 'detail' | 'setStatus' | 'star' | 'mark' | 'adopt' | 'unadopt' | 'addDraft'
  >;
  /** 题目, the wording pool of the co-creation themes. */
  cocreationWordings?: Pick<
    CocreationWordingsClient,
    'list' | 'add' | 'edit' | 'toggle' | 'remove' | 'estimate' | 'generate'
  > &
    Partial<Pick<CocreationWordingsClient, 'setEnabled' | 'clear' | 'importPreview' | 'importAll'>>;
  /** 测试对话 (CHAT_REVIEW_ENABLED; the page only appears when the session says the switch is on). */
  conversations?: Pick<ConversationsAdminClient, 'list' | 'detail' | 'export'>;
  /** 玩家反馈 (the owner only). Optional: a page without it has no 玩家反馈 in the nav. */
  feedback?: AccountAdminApi['feedback'];
  /** The owner's operations. Optional: a page without it draws none of them. */
  owner?: Pick<
    OwnerAdminClient,
    | 'arcRead'
    | 'arcSave'
    | 'deletePreviews'
    | 'deleteRehearsals'
    | 'deleteConversations'
    | 'closedRead'
    | 'closedPolicy'
    | 'closedDelete'
  >;
};
