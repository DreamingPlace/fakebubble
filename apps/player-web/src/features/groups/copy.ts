import { GROUP_DEFAULT_NAME } from '../../../../../packages/contracts/web-groups.ts';

/** Every word of the group screens. Nothing here explains: names, actions and what just happened. */
export const groupCopy = {
  sides: '私聊或群聊',
  private: '私聊',
  group: '群聊',
  deck: '群聊卡片，可滑动切换',
  nav: '选择群聊',
  create: GROUP_DEFAULT_NAME,
  start: '开始群聊',
  open: (name: string) => `打开${name}`,
  more: (name: string) => `${name}，更多`,
  members: '成员',
  rename: '重命名',
  save: '保存',
  remove: '删除群聊',
  removeTitle: (name: string) => `删除「${name}」？`,
  removeConfirm: '删除',
  add: '添加成员',
  back: '返回',
  takeOut: (name: string) => `${name}，点一下拿掉`,
  kick: '踢出',
  kickOne: (name: string) => `踢出${name}`,
  kickTitle: (name: string) => `把${name}踢出群聊？`,
  kicked: (name: string) => `你把${name}踢出了群聊`,
  /** An offline member whose name this device does not know. */
  nameless: '离线成员',
  offlineMember: (name: string) => `${name}，离线`,
  separator: '、',
  /** In the header of a group's chat while its members' replies are being made. */
  speaking: '有人正在讲话中',
  reply: '回复…',
  send: '发送消息',
  mention: '@ 群成员',
  mentionList: '提及成员',
};

/** What a refused change says. Anything else is the page's ordinary "network" line. */
export const groupErrors: Record<string, string> = {
  GROUP_NAME_INVALID: '换个名字试试',
  GROUP_LIMIT_REACHED: '群聊已经满了',
  GROUP_MEMBERS_INVALID: '换几个人试试',
  GROUP_MEMBERS_FULL: '这个群已经满了',
  GROUP_MEMBERS_MINIMUM: '群里至少要留两个人',
  GROUP_MEMBER_EXISTS: '已经在群里了',
  NOT_FOUND: '刚刚有变化，再试一次',
};
