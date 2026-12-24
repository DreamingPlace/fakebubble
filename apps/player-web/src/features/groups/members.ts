import { GROUP_MEMBERS_MAX, GROUP_MEMBERS_MIN } from '../../../../../packages/contracts/web-groups.ts';
import { h } from '../cocreation/h.ts';
import { askConfirm } from '../prototype/ask-dialog.ts';
import { groupCopy } from './copy.ts';
import { avatar, type Member } from './faces.ts';
import { openGroupPage } from './group-page.ts';
import { icon } from './seats.ts';

const LEAVE_MS = 240;

/** 成员: who is in the group, 踢出 for each, 添加成员, and under them the lines of what happened in the group (`events`). */
export function openMembers(options: {
  mount: HTMLElement;
  behind: HTMLElement;
  members: () => readonly Member[];
  events: () => readonly string[];
  kick: (member: Member) => Promise<void>;
  add: (behind: HTMLElement) => void;
  returnTo: () => HTMLElement;
}) {
  const rows = new Map<string, { row: HTMLElement; kick: HTMLButtonElement }>();
  const list = h('ul', { class: 'group-members' });
  const events = h('div', { class: 'group-events', attrs: { role: 'log' } });
  const add = h('button', { class: 'group-add', attrs: { type: 'button' } });
  add.append(icon('M12 5v14M5 12h14', '', 2.2), groupCopy.add);
  const nameOf = (member: Member) => member.name || groupCopy.nameless;
  let busy = false;

  const rowOf = (member: Member) => {
    const kick = h('button', {
      class: 'group-kick',
      attrs: { type: 'button', 'aria-label': groupCopy.kickOne(nameOf(member)) },
      text: groupCopy.kick,
    });
    const row = h(
      'li',
      { class: `group-member${member.available ? '' : ' is-offline'}` },
      avatar(member),
      h('span', { class: 'group-member-name', text: nameOf(member) }),
      kick,
    );
    if (!member.available && member.name) row.setAttribute('aria-label', groupCopy.offlineMember(member.name));
    kick.addEventListener('click', async () => {
      if (busy) return;
      if (!(await askConfirm({ title: groupCopy.kickTitle(nameOf(member)), confirm: groupCopy.kick }))) return;
      busy = true;
      render();
      await options.kick(member);
      busy = false;
      render();
      // The button that was pressed is gone with its row, or disabled at two members.
      const left = rows.has(member.characterId) && !kick.disabled ? kick : add;
      left.focus({ preventScroll: true });
    });
    return { row, kick };
  };
  const render = () => {
    const members = options.members();
    for (const [id, { row }] of rows) {
      if (members.some((member) => member.characterId === id)) continue;
      rows.delete(id);
      row.inert = true;
      row.classList.add('is-leaving');
      setTimeout(() => row.remove(), LEAVE_MS);
    }
    for (const member of members) {
      if (!rows.has(member.characterId)) {
        const entry = rowOf(member);
        rows.set(member.characterId, entry);
        list.append(entry.row);
      }
      rows.get(member.characterId)!.kick.disabled = busy || members.length <= GROUP_MEMBERS_MIN;
    }
    add.disabled = busy || members.length >= GROUP_MEMBERS_MAX;
    const lines = options.events();
    for (const line of lines.slice(events.children.length))
      events.append(h('div', { class: 'narration-row' }, h('p', { class: 'narration', text: line })));
  };
  render();
  const sheet = openGroupPage({
    mount: options.mount,
    behind: options.behind,
    label: groupCopy.members,
    className: 'group-list',
    returnTo: options.returnTo,
    body: [
      h('h2', { class: 'group-page-title', text: groupCopy.members }),
      h('div', { class: 'group-scroll' }, list, events),
      add,
    ],
  });
  add.addEventListener('click', () => options.add(sheet.root));
  return { ...sheet, render };
}
