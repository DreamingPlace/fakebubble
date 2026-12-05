/**
 * Part 63: the plain sentences of the key screen (the player-side pattern of the workbench's error-sentences.ts). A provider's own
 * error text is never shown: only these. One sentence per reason; the key itself is never part of any of them.
 */
import type { ByokReason } from '../../../../../packages/contracts/byok.ts';

export const byokCopy = {
  title: '我的 Key',
  close: '关闭',
  menu: '我的 Key',
  entry: '用自己的 Key',
  provider: '服务商',
  keyLabel: 'API Key',
  keyPlaceholder: '粘贴你的 Key',
  /** The ONE terms line of the key screen. */
  terms: 'Key 只用于你自己的回复，费用由你的服务商结算。',
  save: '验证并保存',
  testing: '正在验证…',
  saved: '已保存',
  add: '添加',
  addAnother: '再添加一个',
  ok: '可用',
  bad: '不可用',
  current: '当前',
  replace: '换一个 Key',
  remove: '删除',
  removeAsk: '删除这个 Key？',
  cancel: '取消',
  search: '搜索模型',
  refresh: '刷新',
  refreshing: '刷新中…',
  done: '完成',
  back: '返回',
  allModels: (n: number) => `全部模型（${n}）`,
  noModel: '未选模型',
  count: (n: number) => `这个 Key 可用 ${n} 个聊天模型`,
  mine: (label: string) => `我的 Key · ${label}`,
  free: '不扣点',
  voice: (points: number) => `语音 +${points}`,
  confirm: (model: string, free: boolean, voice: number | null) =>
    `之后用 ${model}（我的 Key）${free ? ' · 不扣点' : ''}${voice === null ? '' : `（语音 +${voice}）`}。`,
  confirmButton: '换',
  switched: (model: string) => `已换成 ${model}`,
  failed: '没能完成，稍后再试试',
} as const;

/** Why a key is 不可用, in one plain sentence. */
export const BYOK_REASON_SENTENCES: Readonly<Record<ByokReason, string>> = {
  invalid: '这个 Key 无效，可能已被删除或写错。',
  balance: '这个服务商的账户余额不足，请充值后再试。',
  rate: '请求太频繁，稍等一会儿再聊。',
  region: '这个服务商暂不支持你所在的地区。',
  unreachable: '服务商暂时连不上，这条没有计费。',
};

/** The line under the entry box when a save did not go through. Nothing was saved. */
export const BYOK_SAVE_SENTENCES: Readonly<Record<string, string>> = {
  ...BYOK_REASON_SENTENCES,
  invalid: '这个 Key 无效，没有保存。请检查后重试。',
  unusable: '没能验证这个 Key，没有保存。请稍后再试。',
  no_models: '这个 Key 没有可用的聊天模型，没有保存。',
};
export const byokSaveSentence = (reason: string) => BYOK_SAVE_SENTENCES[reason] ?? BYOK_SAVE_SENTENCES.unusable!;
