import assert from 'node:assert/strict';
import test from 'node:test';
import { startAccountAdminPage } from '../../../src/features/admin/account-admin-page.ts';
import type { AccountAdminSession, AdminPermission } from '../../../src/services/account-admin-api.ts';
import { CharacterAdminClient } from '../../../src/services/character-admin-api.ts';

// The same hand-rolled element/root stubs as account-admin-page.test.ts, trimmed to what the inbox tab needs.
class ElementStub extends EventTarget {
  value = '';
  textContent = '';
  innerHTML = '';
  hidden = false;
  disabled = false;
  checked = false;
  type = '';
  className = '';
  dataset: Record<string, string> = {};
  style = { setProperty() {} };
  children: ElementStub[] = [];
  attributes = new Map<string, string>();
  focus() {}
  contains() {
    return false;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
  }
  removeAttribute(key: string) {
    this.attributes.delete(key);
  }
  append(...children: ElementStub[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: ElementStub[]) {
    this.children = children;
    this.innerHTML = '';
  }
  fire(event = 'click') {
    this.dispatchEvent(new Event(event, { cancelable: true }));
  }
}
class RootStub extends ElementStub {
  nodes = new Map<string, ElementStub>();
  querySelector(selector: string): ElementStub {
    let node = this.nodes.get(selector);
    if (!node) {
      node = new ElementStub();
      const page = /data-page="([^"]+)"/.exec(selector),
        panel = /data-panel="([^"]+)"/.exec(selector);
      if (page) node.dataset.page = page[1]!;
      if (panel) node.dataset.panel = panel[1]!;
      this.nodes.set(selector, node);
    }
    return node;
  }
  querySelectorAll(selector: string) {
    const pages = ['login', 'token', 'reset', 'account', 'invites', 'characters', 'cocreation', 'members'];
    if (selector === '[data-panel]') return pages.map((p) => this.querySelector(`[data-panel="${p}"]`));
    if (selector === '[data-page]' || selector === '.admin-nav [data-page]')
      return pages.map((p) => this.querySelector(`[data-page="${p}"]`));
    if (selector.startsWith('input[type='))
      return ['password', 'token', 'bind-code', 'bind-password', 'reset-code', 'reset-password'].map((p) =>
        this.querySelector(`#admin-${p}`),
      );
    return [...this.nodes].filter(([key]) => key.includes('button') || key.startsWith('#')).map(([, value]) => value);
  }
}
const descendants = (node: ElementStub): ElementStub[] => [node, ...(node.children ?? []).flatMap(descendants)];
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const session = (permissions: AdminPermission[], role: 'owner' | 'admin' = 'admin'): AccountAdminSession => ({
  csrf: 'a'.repeat(64),
  expiresAt: 4_000_000_000_000,
  emailDeliveryAvailable: false,
  member: { id: 'admin-1', role, label: '合成管理员', email: 'a@example.com', createdAt: 1, permissions },
});

/** `notes`: the ids of 瓜瓜's new notes (what the counts and the list answer); without them the counts are fixed and the list is empty. */
function setup(t: test.TestContext, state: AccountAdminSession, withInbox = true, notes?: Set<string>) {
  const note = (id: string) => ({
    id,
    characterId: 'wei-guagua',
    createdAt: 1,
    pseudonym: '玩家#a1b2',
    status: 'new' as 'new' | 'processed',
    starred: false,
  });
  const root = new RootStub();
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'),
    originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      createElement: () => new ElementStub(),
      createTextNode: (value: string) => Object.assign(new ElementStub(), { textContent: value }),
    }),
  });
  const calls: string[] = [];
  const port = {
    restore: async () => state,
    login: async () => state,
    emailLogin: async () => state,
    logout: async () => {},
    bindStart: async () => ({ challengeId: 'b', expiresAt: 1 }),
    bindFinish: async () => state,
    resetStart: async () => ({ challengeId: 'r', expiresAt: 1 }),
    resetFinish: async () => {},
    members: async () => ({ members: [state.member], grants: [] }),
    issueMember: async () => ({ memberId: 'n', grantId: 'g', token: 'b'.repeat(43), duplicate: false }),
    setPermissions: async (_id: string, permissions: AdminPermission[]) => ({ ...state.member, permissions }),
    revokeCredential: async () => {},
    characters: new CharacterAdminClient(async () => ({
      characters: [
        { characterId: 'wei-guagua', displayName: '瓜瓜', publishedVersion: 1, draftRevision: null },
        { characterId: 'jojo', displayName: 'JOJO', publishedVersion: 1, draftRevision: null },
      ],
      deletions: [],
    })),
    ...(withInbox
      ? {
          cocreation: {
            counts: async () => {
              calls.push('counts');
              if (!notes) return { 'wei-guagua': 2 };
              return notes.size ? { 'wei-guagua': notes.size } : {};
            },
            list: async (filter?: { characterId?: string | null }) => {
              calls.push(filter?.characterId ? `list:${filter.characterId}` : 'list');
              const items = [...(notes ?? [])].map((id) => ({
                ...note(id),
                answerCount: 1,
                adoptedCount: 0,
                firstLine: '合成想法',
                hasNote: false,
              }));
              return { items, next: null };
            },
            detail: async (id: string) => ({
              ...note(id),
              batch: null,
              adminNote: null,
              processedAt: null,
              answers: [
                { ordinal: 0, cardId: 'free', targetField: 'free', kind: 'text', text: '合成想法', adoptedAt: null },
              ],
            }),
            setStatus: async (ids: string[], status: 'new' | 'processed' | 'archived') => {
              calls.push(`setStatus:${ids.join()}:${status}`);
              for (const id of ids) notes?.delete(id);
              return { updated: ids.length, status };
            },
            star: async () => {},
            note: async () => null,
            adopt: async () => ({ ordinal: 0, status: 'processed' as const }),
          },
        }
      : {}),
  };
  let dispose: (() => void) | undefined;
  t.after(() => {
    dispose?.();
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  return {
    root,
    calls,
    mount: async () => {
      dispose = startAccountAdminPage(root as unknown as HTMLElement, port as never);
      await flush();
    },
    tab: () => root.querySelector('[data-page="cocreation"]'),
  };
}

test('the 共创收件箱 tab appears for the owner and for read or manage, and for nobody else', async (t) => {
  for (const [label, state, visible] of [
    ['owner', session([], 'owner'), true],
    ['read', session(['cocreation.read']), true],
    ['manage', session(['cocreation.manage']), true],
    ['characters only', session(['category.characters', 'category.publication']), false],
    ['invites only', session(['invites.read']), false],
    ['nothing', session([]), false],
  ] as const)
    await t.test(label, async (sub) => {
      const f = setup(sub, state);
      await f.mount();
      assert.equal(f.tab().hidden, !visible, label);
    });
});

test('without an inbox client the page has no tab and never asks for counts', async (t) => {
  const f = setup(t, session([], 'owner'), false);
  await f.mount();
  assert.equal(f.tab().hidden, true);
  f.root.querySelector('[data-page="characters"]').fire();
  await flush();
  assert.deepEqual(f.calls, []);
});

test('opening the tab loads the inbox once; leaving it is allowed', async (t) => {
  const f = setup(t, session(['cocreation.read']));
  await f.mount();
  f.tab().fire();
  await flush();
  assert.deepEqual(f.calls, ['list']);
  assert.equal(f.root.querySelector('main').attributes.get('data-surface'), 'cocreation');
  f.root.querySelector('[data-page="account"]').fire();
  await flush();
  assert.equal(f.root.querySelector('main').attributes.get('data-surface'), 'account');
});

test('the character list asks for the unread counts first and shows the badge', async (t) => {
  const f = setup(t, session(['cocreation.read', 'category.characters']));
  await f.mount();
  f.root.querySelector('[data-page="characters"]').fire();
  await flush();
  await flush();
  assert.equal(f.calls[0], 'counts');
  const badge = descendants(f.root.querySelector('#admin-characters')).filter(
    (n) => n.className === 'cocreation-badge',
  );
  assert.equal(badge.length, 1, 'only 瓜瓜 has unread ideas');
  // in the rail the badge is the number alone (the words are its label and title).
  assert.equal(badge[0]!.textContent, '2');
  assert.equal(badge[0]!.attributes.get('aria-label'), '2 条新投稿 · 去共创收件箱处理');
});

test('a member without the permission never asks for counts and sees no badge', async (t) => {
  const f = setup(t, session(['category.characters']));
  await f.mount();
  f.root.querySelector('[data-page="characters"]').fire();
  await flush();
  await flush();
  assert.deepEqual(f.calls, []);
  assert.equal(
    descendants(f.root.querySelector('#admin-characters')).filter((n) => n.className === 'cocreation-badge').length,
    0,
  );
});

test('the badge on a card is a link that opens the 共创收件箱 filtered to that character, not the profile', async (t) => {
  const f = setup(t, session(['cocreation.read', 'category.characters']));
  await f.mount();
  f.root.querySelector('[data-page="characters"]').fire();
  await flush();
  await flush();
  f.calls.length = 0;
  const [badge] = descendants(f.root.querySelector('#admin-characters')).filter(
    (n) => n.className === 'cocreation-badge',
  );
  // the rail shows the number as the mark; the words are its label and title.
  assert.equal(badge!.textContent, '2', 'visible text, not only a tooltip');
  assert.equal(badge!.attributes.get('aria-label'), '2 条新投稿 · 去共创收件箱处理');
  assert.equal(badge!.attributes.get('href'), '#/cocreation/wei-guagua');
  let prevented = false;
  badge!.addEventListener('click', (event) => {
    prevented = event.defaultPrevented;
  });
  badge!.fire();
  await flush();
  await flush();
  assert.equal(prevented, true, 'the click is handled in place');
  assert.equal(f.root.querySelector('main').attributes.get('data-surface'), 'cocreation');
  assert.deepEqual(
    f.calls,
    ['list:wei-guagua'],
    'the inbox opened filtered to 瓜瓜; no character detail was requested',
  );
});

/** The marks of new notes in the rail: the red dot on the avatar and its count. */
const redMarks = (f: ReturnType<typeof setup>) =>
  descendants(f.root.querySelector('#admin-characters')).filter(
    (n) => n.className === 'cocreation-badge' || n.attributes.get('data-tone') === 'cc',
  );
const settle = async () => {
  for (let i = 0; i < 6; i++) await flush();
};

test('the red dot on the avatar is the same link as its count: the tip says where, the click opens the inbox on that character', async (t) => {
  const f = setup(t, session(['cocreation.read', 'category.characters']));
  await f.mount();
  f.root.querySelector('[data-page="characters"]').fire();
  await settle();
  const marks = redMarks(f);
  assert.deepEqual(
    marks.map((n) => n.className),
    ['admin-pick-st', 'cocreation-badge'],
  );
  for (const mark of marks) {
    assert.equal(mark.attributes.get('title'), '2 条新投稿 · 去共创收件箱处理');
    assert.equal(mark.attributes.get('href'), '#/cocreation/wei-guagua');
  }
  f.calls.length = 0;
  marks[0]!.fire();
  await settle();
  assert.equal(f.root.querySelector('main').attributes.get('data-surface'), 'cocreation');
  assert.deepEqual(f.calls, ['list:wei-guagua']);
});

test('the red dot stays when the character is opened and goes when its last new note is handled', async (t) => {
  const notes = new Set(['n1']);
  const f = setup(t, session(['cocreation.manage', 'category.characters']), true, notes);
  await f.mount();
  const rail = async () => {
    f.root.querySelector('[data-page="characters"]').fire();
    await settle();
  };
  await rail();
  descendants(f.root.querySelector('#admin-characters'))
    .find((n) => n.className === 'admin-pick' && n.attributes.get('data-character') === 'wei-guagua')!
    .fire();
  await settle();
  assert.equal(redMarks(f).length, 2, 'opening the character clears nothing');
  redMarks(f)[0]!.fire();
  await settle();
  descendants(f.root.querySelector('#admin-cocreation'))
    .find((n) => n.textContent === '整条标为已处理')!
    .fire();
  await settle();
  assert.ok(f.calls.includes('setStatus:n1:processed'));
  await rail();
  assert.equal(redMarks(f).length, 0, 'no note left in 新: no dot');
});
