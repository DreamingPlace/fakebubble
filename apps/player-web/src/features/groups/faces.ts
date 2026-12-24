import type { GroupMemberView } from '../../../../../packages/contracts/web-groups.ts';
import { characterFrame } from '../brand/avatar-frame.ts';
import { mountPortrait } from '../brand/portrait.ts';
import { h } from '../cocreation/h.ts';
import type { PlayerPrefs } from '../prefs/player-prefs.ts';
import type { Person } from '../prototype/provider-catalog-view.ts';

type Three = readonly [string, string, string];
interface Look {
  ring: Three;
  fill: readonly [string, string];
  /** The clouds a group's card is painted with. */
  cloud: Three;
  main: string;
}
/** How one character looks in a group: its initial or picture in a ring of its colours, by day and by night. */
export interface Face {
  characterId: string;
  /** Empty for an offline character this device has never seen: the server's group answer carries no names. */
  name: string;
  mark: string;
  portrait?: string;
  look?: { day: Look; night: Look };
}
export interface Member extends Face {
  available: boolean;
}

const three = (colours: readonly string[]): Three => [colours[0]!, colours[1]!, colours[2]!];

export function faceOf(person: Person & { characterId: string }): Face {
  const { aura, night } = person.card;
  const day = person.skin?.day;
  const nightMain = person.skin?.night.main ?? night[3];
  return {
    characterId: person.characterId,
    name: person.name,
    mark: person.mark,
    ...(person.portrait ? { portrait: person.portrait } : {}),
    look: {
      day: {
        ring: day ? [day.accents[0], day.accents[1], day.glow] : characterFrame(aura).ring,
        fill: characterFrame(aura).fill,
        cloud: three(aura),
        main: day?.main ?? aura[3],
      },
      night: {
        ring: [nightMain, night[2], night[1]],
        fill: [nightMain, `color-mix(in srgb, ${nightMain} 70%, #000)`],
        cloud: three(night),
        main: nightMain,
      },
    },
  };
}

/** Every character of the catalog. */
export const facesOf = (people: readonly Person[]): Face[] =>
  people.flatMap((person) => (person.characterId ? [faceOf(person as Person & { characterId: string })] : []));

/** The members of a group as faces. An offline one is no longer in the catalog, so its name is the one this device remembers. */
export function membersOf(members: readonly GroupMemberView[], faces: readonly Face[], prefs: PlayerPrefs): Member[] {
  return members.map(({ characterId, available }) => {
    const face = faces.find((entry) => entry.characterId === characterId);
    const known = face ?? { characterId, ...(prefs.memberName(characterId) ?? { name: '', mark: '' }) };
    return { ...known, available };
  });
}

const paint = (element: HTMLElement, mode: 'd' | 'n', values: Record<string, string>) => {
  for (const [name, value] of Object.entries(values)) element.style.setProperty(`--g${mode}-${name}`, value);
};

/** One avatar; its size is the `--z` it inherits. Decorative: the name is always written or labelled next to it. */
export function avatar(face: Face & { available?: boolean }, className = ''): HTMLElement {
  const node = h('span', {
    class: `group-avatar${face.available === false ? ' is-offline' : ''}${className ? ` ${className}` : ''}`,
    attrs: { 'aria-hidden': 'true' },
    text: face.mark,
  });
  if (face.look)
    for (const [mode, look] of [
      ['d', face.look.day],
      ['n', face.look.night],
    ] as const)
      paint(node, mode, { r1: look.ring[0], r2: look.ring[1], r3: look.ring[2], f1: look.fill[0], f2: look.fill[1] });
  mountPortrait(node, face.portrait);
  return node;
}

/** The colours of a group's card and of the page behind it, from its first three members (repeated when it has fewer). */
export function paintGroup(element: HTMLElement, members: readonly Face[]) {
  const looks = members.flatMap((member) => (member.look ? [member.look] : []));
  element.classList.toggle('is-plain', looks.length === 0);
  if (!looks.length) return;
  for (const [mode, key] of [
    ['d', 'day'],
    ['n', 'night'],
  ] as const) {
    const [a, b, c] = [0, 1, 2].map((i) => looks[i % looks.length]![key]) as [Look, Look, Look];
    paint(element, mode, {
      k1: a.cloud[0],
      k2: b.cloud[0],
      k3: c.cloud[0],
      e2: b.cloud[2],
      e3: c.cloud[2],
      main: a.main,
    });
  }
}
