import { GROUP_MEMBERS_MAX, GROUP_MEMBERS_MIN } from '../../../../../packages/contracts/web-groups.ts';
import { h } from '../cocreation/h.ts';
import { groupCopy } from './copy.ts';
import { avatar, type Face, type Member } from './faces.ts';
import { openGroupPage } from './group-page.ts';
import { freeSeat, icon, plus, table, type Oval } from './seats.ts';

const PHONE: Oval = { rx: 148, ry: 106, seat: 54, tilt: 36 };
const COMPUTER: Oval = { rx: 172, ry: 98, seat: 52, tilt: 36 };

/**
 * The table and everyone who can sit at it. Without `held` it makes a group (two or more, then 开始群聊); with `held` those stay
 * and only new ones are added. `submit` resolves to whether the page is done; the picks stay when it is not.
 */
export function openPicker(options: {
  mount: HTMLElement;
  behind: HTMLElement;
  faces: readonly Face[];
  held?: readonly Member[];
  returnTo?: (() => HTMLElement) | undefined;
  submit: (characterIds: string[]) => Promise<boolean>;
  /** The page has closed because `submit` was done. */
  done?: () => void;
}) {
  const { faces, held } = options;
  const kept = held ?? [];
  const picks: Face[] = [];
  let busy = false;
  let seated = '';

  const word = held ? groupCopy.add : groupCopy.create;
  const idle = h('strong', { class: 'group-pick-word', text: word });
  const go = h('button', {
    class: 'group-pick-go',
    attrs: { type: 'button' },
    text: held ? groupCopy.add : groupCopy.start,
  });
  const ready = () => (held ? picks.length > 0 : picks.length >= GROUP_MEMBERS_MIN);
  const seats = table(window.innerWidth > 600 ? COMPUTER : PHONE, (index) => {
    const face = index < kept.length ? kept[index]! : picks[index - kept.length];
    if (face) {
      const node = avatar(face, face.characterId === seated ? 'is-new' : '');
      return index < kept.length ? { node } : { node, tag: 'button', label: groupCopy.takeOut(face.name) };
    }
    if (index !== kept.length + picks.length) return null;
    // The next free place: a full plus while someone is still needed, a light one in the dashed circle after that.
    const next = h('span', { class: `group-seat-next${ready() ? ' is-quiet' : ''}` });
    if (ready()) next.append(freeSeat());
    next.append(plus());
    return { node: next };
  });
  seats.root.append(idle, go);

  const choices = faces.map((face) => {
    const picture = h('span', { class: 'group-choice-face' }, avatar(face));
    const check = h('span', { class: 'group-choice-check', attrs: { 'aria-hidden': 'true' } });
    check.append(icon('m5 12.5 4.5 4.5L19 7.5', '', 3));
    picture.append(check);
    const button = h(
      'button',
      { class: 'group-choice', attrs: { type: 'button', 'aria-pressed': 'false' } },
      picture,
      h('span', { class: 'group-choice-name', text: face.name }),
    );
    button.addEventListener('click', () => toggle(face));
    return { face, button };
  });
  const grid = h('div', { class: 'group-choices' }, ...choices.map((choice) => choice.button));

  const render = () => {
    const full = kept.length + picks.length >= GROUP_MEMBERS_MAX;
    for (const { face, button } of choices) {
      const stays = kept.some((member) => member.characterId === face.characterId);
      const picked = stays || picks.includes(face);
      button.setAttribute('aria-pressed', String(picked));
      button.disabled = busy || stays || (full && !picked);
    }
    seats.render();
    for (const seat of seats.root.querySelectorAll<HTMLButtonElement>('.group-seat-take')) seat.disabled = busy;
    seats.root.classList.toggle('is-ready', ready());
    idle.hidden = ready();
    go.hidden = !ready();
    go.disabled = busy;
    go.setAttribute('aria-busy', String(busy));
  };
  const toggle = (face: Face) => {
    if (busy) return;
    const at = picks.indexOf(face);
    if (at >= 0) picks.splice(at, 1);
    else if (kept.length + picks.length < GROUP_MEMBERS_MAX) picks.push(face);
    seated = at >= 0 ? '' : face.characterId;
    render();
    seated = '';
  };
  seats.root.addEventListener('click', (event) => {
    const place = (event.target as Element).closest?.('.group-seat');
    const index = place ? seats.seats.indexOf(place as HTMLElement) - kept.length : -1;
    const face = picks[index];
    if (!face || !(event.target as Element).closest('.group-seat-take')) return;
    toggle(face);
    choices.find((choice) => choice.face === face)?.button.focus({ preventScroll: true });
  });
  go.addEventListener('click', async () => {
    if (busy || !ready()) return;
    busy = true;
    render();
    const done = await options.submit(picks.map((face) => face.characterId));
    busy = false;
    if (done) {
      sheet.close();
      options.done?.();
    } else render();
  });
  render();
  const sheet = openGroupPage({
    mount: options.mount,
    behind: options.behind,
    label: word,
    className: 'group-pick',
    returnTo: options.returnTo,
    body: [seats.root, grid],
  });
  return sheet;
}
