import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveBinding } from '../../../src/features/prototype/provider-binding.ts';
import { ProviderApi, ProviderApiError } from '../../../src/services/provider-api.ts';
import {
  syntheticProviderBootstrap,
  parseWebProviderBootstrap,
  type WebProviderOperation,
  type WebProviderBootstrap,
  type WebProviderMessage,
} from '../../../../../packages/contracts/web-provider.ts';

class NodeStub {
  className = '';
  textContent = '';
  value = '';
  disabled = false;
  hidden = false;
  private html = '';
  readOnly = false;
  required = false;
  placeholder = '';
  open = false;
  get innerHTML() {
    return this.html;
  }
  set innerHTML(value: string) {
    this.html = value;
    if (value.includes('voice-stack'))
      for (const name of ['.message-avatar', '.play-button', '.transcript-toggle', '.transcript']) this.node(name);
    if (value.includes('id="invite-code"'))
      for (const name of [
        'input',
        'form',
        '.invite-cancel',
        '.invite-recover',
        'button[type="submit"]',
        '.invite-state',
      ])
        this.node(name);
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  dataset: Record<string, string> = {};
  // the 额度 block's bar and the 小卡 colours are set through the CSSOM.
  style = { setProperty() {}, getPropertyValue: () => '' };
  parent: NodeStub | null = null;
  children: NodeStub[] = [];
  nodes = new Map<string, NodeStub>();
  listeners = new Map<string, Array<(event: { preventDefault(): void }) => void>>();
  attributes = new Map<string, string>();
  classList = {
    add: (name: string) => {
      this.className += ` ${name}`;
    },
    contains: (name: string) => this.className.split(' ').includes(name),
    remove: (name: string) => {
      this.className = this.className
        .split(' ')
        .filter((c) => c !== name)
        .join(' ');
    },
  };
  get isConnected() {
    return this.parent !== null;
  }
  append(...nodes: NodeStub[]) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this);
    this.parent = null;
  }
  replaceChildren() {
    for (const node of this.children) node.parent = null;
    this.children = [];
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  addEventListener(name: string, listener: (event: { preventDefault(): void }) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  dispatch(name: string) {
    for (const listener of this.listeners.get(name) ?? []) listener({ preventDefault() {} });
  }
  querySelector(selector: string): NodeStub | null {
    return (
      this.nodes.get(selector) ??
      this.children.find((node) => selector.startsWith('.') && node.classList.contains(selector.slice(1))) ??
      null
    );
  }
  querySelectorAll(selector: string): NodeStub[] {
    const classes = selector.split('[')[0]!.split('.').slice(1).filter(Boolean);
    // descendants, like the real thing: the children and what was registered by selector
    const found: NodeStub[] = [];
    const walk = (node: NodeStub) => {
      for (const child of [...node.children, ...node.nodes.values()]) {
        if (!found.includes(child)) {
          if (classes.every((name) => child.classList.contains(name))) found.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return found;
  }
  node(selector: string) {
    const node = new NodeStub();
    this.nodes.set(selector, node);
    return node;
  }
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function view(remaining = 3) {
  const boot = syntheticProviderBootstrap();
  // Valid executable wire shape on this offline test transport, never a live provider.
  boot.fixture = false;
  for (const character of boot.characters) character.availability = { state: 'available', personaVersion: 1 };
  if (boot.access.kind !== 'guest') throw Error('fixture');
  boot.access.remainingReplies = remaining;
  boot.access.canSend = remaining > 0;
  return parseWebProviderBootstrap(boot);
}
function operation(status: WebProviderOperation['status'] = 'published') {
  return {
    operationId: 'op',
    requestId: 'r',
    characterId: 'wei-guagua',
    conversationId: 'c',
    status,
    revision: 1,
    acceptedAt: 1,
    deadlineAt: 300001,
    errorCode: null,
    canCancel: false,
    canRetry: false,
    publication: null,
  } as WebProviderOperation;
}
async function fixture(t: test.TestContext, wait?: (ms: number) => Promise<void>) {
  const previous = { document: globalThis.document, window: globalThis.window };
  const document = Object.assign(new NodeStub(), { body: new NodeStub(), createElement: () => new NodeStub() });
  const window = new NodeStub();
  Object.assign(globalThis, { document, window });
  t.after(() => Object.assign(globalThis, previous));
  const head = new NodeStub(),
    note = head.node('.head-note'),
    card = new NodeStub();
  const list = card.node('.sent-messages'),
    body = card.node('.chat-body'),
    title = card.node('.chat-head strong');
  title.textContent = '合成人物';
  card.className = 'is-chat';
  const editor = card.node('textarea'),
    button = card.node('.send-button');
  editor.value = '保留我的草稿';
  const messages: string[] = [];
  let boots = 0,
    submits = 0,
    lookups = 0,
    served = false,
    openOperation: WebProviderOperation | null = null,
    lastOperation: WebProviderOperation | null = null;
  const handlers = {
    bootstrap: async () => view(),
    redeem: async (_input: { code: string; requestId: string }) => ({
      entitlement: undefined,
      duplicate: false,
    }),
    submit: async () => ({ operation: operation(), duplicate: false }),
    lookup: async () => operation(),
    wait: async (op: WebProviderOperation) => op,
    history: async (): Promise<{ messages: WebProviderMessage[] }> => ({
      // the stored bubble and the turn it belongs to, as the server's history names them.
      messages: lastOperation
        ? ([
            {
              messageId: `bubble-${submits}`,
              conversationId: 'c',
              characterId: 'wei-guagua',
              operationId: lastOperation.operationId,
              replyOrdinal: null,
              author: 'player',
              origin: 'input',
              text: 'x',
              createdAt: 1,
              audio: null,
            },
          ] as WebProviderMessage[])
        : [],
    }),
  };
  const api = {
    bootstrap: async () => {
      boots++;
      return handlers.bootstrap();
    },
    submit: async () => {
      submits++;
      return handlers.submit();
    },
    // The page sends BUBBLES (`sendBubble`) and follows the turn they
    // make (`turn`, `operation`). The old handlers (`submit` / `lookup` / `wait` / `history`) keep describing what the server does
    // for one message: a bubble is accepted through `handlers.submit`, the turn is its operation, and the page waits for it through
    // `handlers.wait` exactly as before, so every observable assertion below is about the same behaviour.
    sendBubble: async () => {
      submits++;
      const sent = await handlers.submit();
      lastOperation = sent.operation;
      // a bubble sent while a turn is open waits for the NEXT turn: it opens none
      if (!openOperation) {
        openOperation = sent.operation;
        served = false;
      }
      return {
        messageId: `bubble-${submits}`,
        conversationId: sent.operation.conversationId,
        duplicate: sent.duplicate,
        turn: { state: 'replying', dueAt: null, pending: 1, operationId: sent.operation.operationId, errorCode: null },
      };
    },
    turn: async () => {
      if (openOperation && !served) {
        served = true;
        return { state: 'replying', dueAt: null, pending: 0, operationId: openOperation.operationId, errorCode: null };
      }
      openOperation = null;
      return { state: 'idle', dueAt: null, pending: 0, operationId: null, errorCode: null };
    },
    operation: async () => lastOperation ?? handlers.lookup(),
    byRequest: async () => {
      lookups++;
      return handlers.lookup();
    },
    waitForOperation: async (op: WebProviderOperation) => handlers.wait(op),
    history: () => handlers.history(),
    redeemInvite: (input: { code: string; requestId: string }) => handlers.redeem(input),
  } as unknown as ProviderApi;
  const binding = await LiveBinding.connect(api, wait);
  const cards = new Map([
    ['wei-guagua', card],
    ['jojo', new NodeStub()],
    ['chen-jimi', new NodeStub()],
  ]);
  binding.attach({
    head: head as unknown as HTMLElement,
    card: (id) => cards.get(id)! as unknown as HTMLElement,
    name: () => '合成人物',
    mark: () => '合',
    say: (message) => messages.push(message),
  });
  // `send` resolves when the bubble is accepted and the page follows the turn in the background;
  // the old tests described a send that returned with the reply, so the harness waits for the turn to settle too.
  const send = async (accepted?: () => void) => {
    await binding.send('wei-guagua', editor.value, card as unknown as HTMLElement, accepted);
    await binding.settled();
  };
  return {
    head,
    binding,
    handlers,
    send,
    note,
    list,
    editor,
    button,
    messages,
    document,
    window,
    body,
    title,
    card,
    calls: () => ({ boots, submits, lookups }),
  };
}

test('stale three-reply page refreshes before sending; exhausted IP causes no POST or phantom bubble', async (t) => {
  const f = await fixture(t);
  assert.match(f.note.textContent, /3/);
  f.handlers.bootstrap = async () => view(0);
  let cleared = false;
  await f.send(() => {
    cleared = true;
  });
  assert.equal(f.calls().submits, 0);
  assert.equal(f.list.children.length, 0);
  assert.match(f.note.textContent, /0/);
  assert.equal(cleared, false);
  assert.equal(f.editor.value, '保留我的草稿');
  assert.equal(f.button.disabled, true);
  assert.match(f.messages.at(-1)!, /次数已用完/);
});

test('catalog changes block stale sends and media without discarding the editor or addressing absent cards', async (t) => {
  const f = await fixture(t);
  f.handlers.bootstrap = async () => {
    const boot = view();
    boot.characters[0]!.displayName = '已发布新名字';
    return boot;
  };
  let cleared = false;
  await f.send(() => {
    cleared = true;
  });
  assert.equal(f.calls().submits, 0);
  assert.equal(cleared, false);
  assert.equal(f.editor.value, '保留我的草稿');
  assert.equal(f.button.disabled, true);
  assert.match(f.note.textContent, /人物资料已更新/);
  assert.match(f.messages.at(-1)!, /刷新/);
  f.binding.playWelcome('wei-guagua');
  assert.match(f.messages.at(-1)!, /刷新/);
});

test('unavailable published character cannot be sent even when principal quota remains', async (t) => {
  const f = await fixture(t);
  // Create the binding with an already unavailable character, avoiding a catalog-change rejection.
  const viewField = Object.getOwnPropertyDescriptor(f.binding, 'view')!.value;
  viewField.characters.find((item: { characterId: string }) => item.characterId === 'wei-guagua').availability = {
    state: 'unavailable',
    reason: 'voice_unverified',
  };
  f.handlers.bootstrap = async () => structuredClone(viewField);
  await f.send();
  assert.equal(f.calls().submits, 0);
  assert.match(f.messages.at(-1)!, /暂未开放/);
});

test('quota race after preflight refreshes the header and explicitly labels a rejected message', async (t) => {
  const f = await fixture(t);
  f.handlers.submit = async () => {
    f.handlers.bootstrap = async () => view(0);
    throw new ProviderApiError(403, 'TRIAL_EXHAUSTED');
  };
  let cleared = 0;
  await f.send(() => {
    cleared++;
  });
  assert.equal(f.calls().submits, 1);
  assert.equal(f.calls().lookups, 0);
  assert.equal(cleared, 0);
  assert.match(f.note.textContent, /0/);
  assert.equal(f.list.children.length, 1);
  assert.equal(f.list.children[0]!.classList.contains('not-sent'), true);
  assert.match(f.list.children[0]!.querySelector('.message-send-state')!.textContent, /未发送/);
});

test('once a bubble is sent, the ones that were not leave the chat; one the server stored and then refused stays', async (t) => {
  const f = await fixture(t);
  const { submit } = f.handlers;
  const marks = () =>
    f.list.children
      .filter((row) => row.classList.contains('outgoing'))
      .map((row) => [row.dataset.messageId ?? null, row.classList.contains('not-sent')]);
  await f.send();
  f.list.children[0]!.classList.add('not-sent');
  f.handlers.submit = async () => {
    throw new ProviderApiError(403, 'POINTS_INSUFFICIENT');
  };
  await f.send();
  await f.send();
  assert.deepEqual(marks(), [
    ['bubble-1', true],
    [null, true],
    [null, true],
  ]);
  f.handlers.submit = submit;
  await f.send();
  assert.deepEqual(marks(), [
    ['bubble-1', true],
    ['bubble-4', false],
  ]);
});

test('failed quota refresh cannot leave the stale three-reply claim visible', async (t) => {
  const f = await fixture(t);
  f.handlers.submit = async () => {
    f.handlers.bootstrap = async () => {
      throw Error('offline');
    };
    throw new ProviderApiError(403, 'TRIAL_EXHAUSTED');
  };
  await f.send();
  assert.doesNotMatch(f.note.textContent, /3/);
  assert.match(f.note.textContent, /确认/);
  assert.equal(f.button.disabled, true);
  assert.match(f.messages.at(-1)!, /次数已用完/);
});

test('preflight failure preserves the draft and never reaches the provider submit', async (t) => {
  const f = await fixture(t);
  f.handlers.bootstrap = async () => {
    throw Error('offline');
  };
  let cleared = 0;
  await f.send(() => {
    cleared++;
  });
  assert.equal(f.calls().submits, 0);
  assert.equal(cleared, 0);
  assert.equal(f.list.children.length, 0);
  assert.match(f.note.textContent, /确认/);
});

test('known accepted operation clears the unchanged draft only on acknowledgement, not while waiting', async (t) => {
  const f = await fixture(t);
  let resolve!: (value: ReturnType<typeof operation>) => void;
  f.handlers.wait = () =>
    new Promise((yes) => {
      resolve = yes;
    });
  let accepted = 0;
  const sending = f.send(() => {
    accepted++;
  });
  await flush();
  assert.equal(accepted, 1);
  // this step was "a second send while the reply runs is refused (上一条还在回复中)". That rule is gone by the
  // owner's decision: the composer is never blocked, and the new bubble is accepted and waits for the NEXT turn. What the test
  // protects is unchanged: the draft is cleared only by the bubble's own acknowledgement.
  let second = 0;
  await f.binding.send('wei-guagua', '再发一条', f.card as unknown as HTMLElement, () => {
    second++;
  });
  assert.equal(second, 1, 'the second bubble is accepted while the first reply runs');
  assert.equal(f.calls().submits, 2);
  f.handlers.bootstrap = async () => view(2);
  resolve(operation());
  await sending;
  assert.match(f.note.textContent, /2/);
  // The player's two bubbles are stored messages.
  assert.equal(f.list.children.length, 2);
});

test('accepted UNKNOWN is not described as unsent or refunded and is never retried', async (t) => {
  const f = await fixture(t);
  f.handlers.wait = async () => operation('unknown');
  let accepted = 0;
  await f.send(() => {
    accepted++;
  });
  assert.equal(accepted, 1);
  assert.equal(f.calls().submits, 1);
  assert.match(f.messages.at(-1)!, /尚未确认/);
  assert.equal(f.list.children[0]!.classList.contains('not-sent'), false);
  assert.match(f.list.children[0]!.querySelector('.message-send-state')!.textContent, /已发送/);
});

test('returning to a background page refreshes IP quota without sending a message', async (t) => {
  const f = await fixture(t);
  f.handlers.bootstrap = async () => view(0);
  f.document.hidden = false;
  f.document.dispatch('visibilitychange');
  await flush();
  assert.match(f.note.textContent, /0/);
  assert.equal(f.calls().submits, 0);
  assert.equal(f.button.disabled, true);
});

test('preflight identity change clears the previous identity display and refuses to send its draft', async (t) => {
  const f = await fixture(t);
  f.list.append(new NodeStub());
  f.handlers.bootstrap = async () => {
    const next = view();
    next.access.principalId = 'different';
    next.access.worldId = 'different';
    return next;
  };
  await f.send();
  assert.equal(f.calls().submits, 0);
  assert.equal(f.list.children.length, 0);
  assert.match(f.messages.at(-1)!, /身份/);
});

test('lost submit receipt and lookup 404 remain uncertain, not rejected or automatically resent', async (t) => {
  const f = await fixture(t);
  let accepted = 0;
  f.handlers.submit = async () => {
    throw Error('lost response');
  };
  f.handlers.lookup = async () => {
    throw new ProviderApiError(404, 'NOT_FOUND');
  };
  await f.send(() => {
    accepted++;
  });
  // there is no lookup any more; the uncertain bubble is asked ONCE more with the SAME request id (a bubble
  // is idempotent per request id, so that can never make a second bubble). Was: submits 1, lookups 1.
  assert.equal(f.calls().submits, 2);
  assert.equal(f.calls().lookups, 0);
  assert.equal(accepted, 0);
  assert.equal(f.list.children[0]!.classList.contains('not-sent'), false);
  assert.match(f.list.children[0]!.querySelector('.message-send-state')!.textContent, /结果待确认/);
  assert.match(f.messages.at(-1)!, /勿重复发送/);
});

test('server 502 after admission is recovered by request lookup without a second submit', async (t) => {
  const f = await fixture(t);
  let accepted = 0;
  const original = f.handlers.submit;
  let tries = 0;
  f.handlers.submit = async () => {
    // the first answer is lost (a 502 after the server stored the bubble); the same request id then finds it.
    if (++tries === 1) throw new ProviderApiError(502, 'INTERNAL_ERROR');
    return original();
  };
  await f.send(() => {
    accepted++;
  });
  assert.equal(f.calls().submits, 2, 'the same request id, once more: never a second bubble');
  assert.equal(f.calls().lookups, 0);
  assert.equal(accepted, 1);
  assert.equal(
    f.list.children.length,
    1,
    'the one stored bubble stays on the page (was 0: the echo was replaced by the history copy)',
  );
});

test('preflight preserves the first-character lock instead of attempting another provider call', async (t) => {
  const f = await fixture(t);
  f.handlers.bootstrap = async () => {
    const boot = view();
    if (boot.access.kind === 'guest') boot.access.lockedCharacterId = 'jojo';
    return boot;
  };
  await f.send();
  assert.equal(f.calls().submits, 0);
  assert.equal(f.list.children.length, 0);
  assert.equal(f.button.disabled, true);
  assert.match(f.messages.at(-1)!, /第一个聊天/);
});

/** the top bar's 我的信息 button, then its 输入邀请码 row (or 核对邀请 while a redemption is unconfirmed). */
const everything = (node: NodeStub): NodeStub[] => [node, ...node.children.flatMap(everything)];
function openInviteBox(f: Awaited<ReturnType<typeof fixture>>) {
  const entry = f.head.querySelector('.invite-entry');
  if (entry) {
    entry.dispatch('click');
    return;
  }
  everything(f.head.querySelector('.head-actions')!)
    .find((b) => b.textContent === '我的信息')!
    .dispatch('click');
  everything(f.document.body.querySelector('.mi-sheet')!)
    .find((b) => b.textContent === '输入邀请码' || b.textContent === '核对邀请')!
    .dispatch('click');
}

test('provider invitation freezes one request across double click and an uncertain response', async (t) => {
  const f = await fixture(t);
  const requests: string[] = [];
  let reject!: (error: Error) => void;
  f.handlers.redeem = (input) => {
    requests.push(input.requestId);
    return new Promise((_yes, no) => {
      reject = no;
    });
  };
  const invite = f.binding as unknown as { redeem(code: string): Promise<boolean> };
  const first = invite.redeem('A'.repeat(43));
  void invite.redeem('A'.repeat(43));
  assert.equal(requests.length, 1, 'only one redeem may leave the page');
  reject(Error('response lost'));
  await first;
  await invite.redeem('B'.repeat(43));
  assert.equal(requests.length, 1, 'an unknown result must never become a fresh request');
  await f.send();
  f.window.dispatch('focus');
  await flush();
  assert.equal(f.calls().submits, 0);
  assert.equal(f.calls().boots, 1);
  assert.equal(f.button.disabled, true);
});

test('mounted invite dialog locks double submit, preserves intent across Escape/reopen and closes on acceptance', async (t) => {
  const f = await fixture(t);
  let finish!: (value: Awaited<ReturnType<typeof f.handlers.redeem>>) => void,
    requests = 0;
  f.handlers.redeem = async () => {
    requests++;
    return new Promise((yes) => {
      finish = yes;
    });
  };
  // 邀请码 is a row of 我的信息 now, not a top-bar button; opening the box goes through it.
  const open = () => {
    openInviteBox(f);
    return f.document.body.children[0]!;
  };
  const first = open(),
    input = first.querySelector('input')!,
    form = first.querySelector('form')!;
  input.value = 'A'.repeat(43);
  form.dispatch('submit');
  form.dispatch('submit');
  assert.equal(requests, 1);
  assert.equal(input.readOnly, true);
  assert.equal(input.value, '');
  assert.equal(first.querySelector('button[type="submit"]')!.disabled, true);
  first.dispatch('cancel');
  assert.equal(f.document.body.children.length, 0);
  const second = open();
  assert.notEqual(second, first);
  assert.equal(second.querySelector('input')!.readOnly, true);
  finish({ entitlement: undefined, duplicate: false });
  await flush();
  assert.equal(f.document.body.children.length, 0);
  assert.match(f.messages.at(-1)!, /已解锁/);
  assert.equal(f.editor.value, '保留我的草稿');
  assert.equal(requests, 1);
});

test('mounted unknown invite exposes original-request recovery, including after close; no new request', async (t) => {
  const f = await fixture(t);
  let requests = 0;
  f.handlers.redeem = async () => {
    requests++;
    throw Error('lost');
  };
  openInviteBox(f);
  let dialog = f.document.body.children[0]!;
  dialog.querySelector('input')!.value = 'A'.repeat(43);
  dialog.querySelector('form')!.dispatch('submit');
  await flush();
  assert.equal(dialog.querySelector('button[type="submit"]')!.hidden, true);
  assert.equal(dialog.querySelector('.invite-recover')!.hidden, false);
  assert.match(dialog.querySelector('.invite-state')!.textContent, /不要刷新/);
  dialog.querySelector('.invite-cancel')!.dispatch('click');
  openInviteBox(f);
  dialog = f.document.body.children[0]!;
  assert.equal(dialog.querySelector('input')!.readOnly, true);
  dialog.querySelector('form')!.dispatch('submit');
  await flush();
  assert.equal(requests, 1);
});

function responseMessages(): WebProviderMessage[] {
  return ['player', 'character', 'character', 'character'].map((author, i) => ({
    messageId: 'm' + i,
    conversationId: 'c',
    characterId: 'wei-guagua',
    operationId: 'op',
    replyOrdinal: i ? i - 1 : null,
    author: author as 'player' | 'character',
    origin: i ? 'narrative' : 'input',
    text: '离线合成消息' + i,
    createdAt: i,
    audio: null,
  }));
}

test('waiting uses the nickname status, never an ellipsis bubble; failure restores the name', async (t) => {
  const f = await fixture(t);
  let resolve!: (v: WebProviderOperation) => void;
  f.handlers.wait = () =>
    new Promise((yes) => {
      resolve = yes;
    });
  const sending = f.send();
  await flush();
  assert.equal(f.title.textContent, '正在讲话中');
  assert.equal(f.list.querySelector('.pending-row'), null);
  resolve(operation('unknown'));
  await sending;
  assert.equal(f.title.textContent, '合成人物');
  assert.equal(f.calls().submits, 1);
});

test('new reply bubbles are paced in server order without extra submits; ordinary history is immediate', async (t) => {
  const pauses: { ms: number; release(): void }[] = [];
  const f = await fixture(
    t,
    (ms) =>
      new Promise<void>((release) => {
        pauses.push({ ms, release });
      }),
  );
  f.handlers.history = async () => ({ messages: responseMessages() });
  const sending = f.send();
  await flush();
  assert.deepEqual(
    f.list.children.map((row) => row.dataset.messageId),
    // The player's own bubble stays on the page as the stored message (id bubble-1)
    // instead of being replaced by the history copy; the order of the character's bubbles is what this test protects.
    ['bubble-1', 'm0', 'm1'],
  );
  assert.equal(f.title.textContent, '正在讲话中');
  assert.equal(pauses.length, 1);
  pauses[0]!.release();
  await flush();
  assert.deepEqual(
    f.list.children.map((row) => row.dataset.messageId),
    ['bubble-1', 'm0', 'm1', 'm2'],
  );
  assert.equal(pauses.length, 2);
  assert.ok(pauses.every((p) => p.ms >= 1200 && p.ms <= 4000));
  pauses[1]!.release();
  await sending;
  assert.deepEqual(
    f.list.children.map((row) => row.dataset.messageId),
    ['bubble-1', 'm0', 'm1', 'm2', 'm3'],
  );
  assert.equal(f.title.textContent, '合成人物');
  assert.equal(f.calls().submits, 1);
  const next = view();
  next.conversations = [
    { characterId: 'wei-guagua', conversationId: 'c', lastMessageId: 'm3', unreadCount: 0, resetAvailableAt: null },
  ];
  f.handlers.bootstrap = async () => next;
  const binding = f.binding as unknown as {
    updateView(v: ReturnType<typeof view>): boolean;
    loaded: Set<string>;
    shown: Set<string>;
  };
  binding.updateView(next);
  binding.loaded.clear();
  binding.shown.clear();
  f.list.replaceChildren();
  await f.binding.open('wei-guagua', f.card as unknown as HTMLElement);
  assert.equal(f.list.children.length, 4);
  assert.equal(pauses.length, 2, 'history must not replay presentation waits');
});

test('identity change during presentation cancels remaining old messages and restores header', async (t) => {
  let release!: () => void;
  const f = await fixture(
    t,
    () =>
      new Promise<void>((yes) => {
        release = yes;
      }),
  );
  f.handlers.history = async () => ({ messages: responseMessages() });
  const sending = f.send();
  await flush();
  const next = view();
  next.access.principalId = 'different';
  next.access.worldId = 'different';
  (f.binding as unknown as { updateView(v: ReturnType<typeof view>): void }).updateView(next);
  release();
  await sending;
  assert.equal(f.list.children.length, 0);
  assert.equal(f.title.textContent, '合成人物');
});

test('late history from an old identity is not appended after an identity switch', async (t) => {
  const f = await fixture(t);
  let resolve!: (v: { messages: WebProviderMessage[] }) => void;
  f.handlers.history = () =>
    new Promise((yes) => {
      resolve = yes;
    });
  const sending = f.send();
  await flush();
  const next = view();
  next.access.principalId = 'different';
  (f.binding as unknown as { updateView(v: ReturnType<typeof view>): void }).updateView(next);
  resolve({ messages: responseMessages() });
  await sending;
  assert.equal(f.list.children.length, 0);
  assert.equal(f.calls().submits, 1);
});

test('leaving a conversation drains presentation without delays or autoplay from the hidden character', async (t) => {
  const f = await fixture(t, async () => {
    throw Error('a closed card must not pace history');
  });
  let played = 0;
  (f.binding as unknown as { playMessage(): Promise<void> }).playMessage = async () => {
    played++;
  };
  f.card.className = '';
  f.handlers.history = async () => ({
    messages: responseMessages().map((m) =>
      m.author === 'character'
        ? { ...m, audio: { revision: 1, status: 'ready', mediaId: 'offline-media', durationMs: 250, errorCode: null } }
        : m,
    ),
  });
  await f.send();
  assert.equal(f.list.children.length, 5); // The player's own bubble stays on the page (+1)
  assert.equal(played, 0);
  assert.equal(f.title.textContent, '合成人物');
});

test('incoming presentation does not drag a reader away from earlier messages', async (t) => {
  const f = await fixture(t, async () => {});
  f.body.scrollHeight = 1000;
  f.body.clientHeight = 300;
  f.handlers.history = async () => {
    f.body.scrollTop = 40;
    return { messages: responseMessages() };
  };
  await f.send();
  assert.equal(f.list.children.length, 5); // The player's own bubble stays.
  assert.equal(f.body.scrollTop, 40);
});

test('a voice reply delivered as text fallback renders as an ordinary text bubble: no play button, no error', async (t) => {
  const f = await fixture(t, async () => {});
  const base = {
    conversationId: 'c',
    characterId: 'wei-guagua',
    operationId: 'op',
    createdAt: 1,
    audio: null,
  } as const;
  f.handlers.history = async () => ({
    messages: [
      { ...base, messageId: 'in', replyOrdinal: null, author: 'player', origin: 'input', text: '你好' },
      {
        ...base,
        messageId: 'fb0',
        replyOrdinal: 0,
        author: 'character',
        origin: 'narrative',
        text: '回复第一段',
        deliveryFallback: 'text',
      },
      {
        ...base,
        messageId: 'fb1',
        replyOrdinal: 1,
        author: 'character',
        origin: 'narrative',
        text: '回复第二段',
        deliveryFallback: 'text',
      },
    ] as WebProviderMessage[],
  });
  await f.send();
  const rows = f.list.children;
  assert.deepEqual(
    rows.map((row) => row.dataset.messageId),
    ['bubble-1', 'in', 'fb0', 'fb1'], // see above (the own bubble stays; 'in' is the history copy of it)
  );
  for (const row of rows.slice(2)) {
    assert.equal(row.className, 'message-row incoming');
    assert.equal(row.innerHTML, '', 'no voice stack, play button or transcript toggle');
    const bubble = row.children.find((node) => node.className.includes('text-bubble'))!;
    assert.ok(bubble, 'a text bubble');
    assert.ok(!bubble.className.includes('error') && !bubble.className.includes('not-sent'));
  }
  assert.deepEqual(
    // the own bubble (the stored message) leads; the replies follow as before.
    rows.slice(2).map((row) => row.children.find((node) => node.className.includes('text-bubble'))!.textContent),
    ['回复第一段', '回复第二段'],
  );
  assert.deepEqual(f.messages, [], 'nothing was announced as an error');
  assert.equal(f.title.textContent, '合成人物');
  assert.equal(f.calls().submits, 1);
});

class FakeAudio {
  static all: FakeAudio[] = [];
  static reject = false;
  paused = false;
  played = false;
  listeners = new Map<string, Array<() => void>>();
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeAudio.all.push(this);
  }
  addEventListener(name: string, listener: () => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }
  play() {
    if (FakeAudio.reject) return Promise.reject(new Error('NotAllowedError'));
    this.played = true;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  end() {
    for (const listener of this.listeners.get('ended') ?? []) listener();
  }
}

async function voiceFixture(t: test.TestContext, kinds: Array<'voice' | 'text'>) {
  const f = await fixture(t, async () => {});
  FakeAudio.all = [];
  FakeAudio.reject = false;
  const previous = { Audio: (globalThis as { Audio?: unknown }).Audio, createObjectURL: URL.createObjectURL };
  const revoked: string[] = [];
  let urls = 0;
  Object.assign(globalThis, { Audio: FakeAudio });
  URL.createObjectURL = () => `blob:clip-${urls++}`;
  const revoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => void revoked.push(url);
  t.after(() => {
    Object.assign(globalThis, { Audio: previous.Audio });
    URL.createObjectURL = previous.createObjectURL;
    URL.revokeObjectURL = revoke;
  });
  const fetched: string[] = [];
  (f.binding as unknown as { api: { audio(input: { messageId: string }): Promise<ArrayBuffer> } }).api.audio = async (
    input,
  ) => {
    fetched.push(input.messageId);
    return new ArrayBuffer(4);
  };
  const base = { conversationId: 'c', characterId: 'wei-guagua', operationId: 'op', createdAt: 1 } as const;
  const replies = kinds.map(
    (kind, i) =>
      ({
        ...base,
        messageId: 'v' + i,
        replyOrdinal: i,
        author: 'character',
        origin: 'narrative',
        text: '语音' + i,
        audio:
          kind === 'voice'
            ? { revision: 1, status: 'ready', mediaId: 'media' + i, durationMs: 1000, errorCode: null }
            : null,
        ...(kind === 'text' ? { deliveryFallback: 'text' } : {}),
      }) as WebProviderMessage,
  );
  f.handlers.history = async () => ({ messages: replies });
  const button = (id: string) =>
    f.list.children.find((row) => row.dataset.messageId === id)!.querySelector('.play-button')!;
  return { ...f, fetched, revoked, button, audios: () => FakeAudio.all };
}

test('voice queue: the second clip starts when the first ends, in display order, and blobs are revoked', async (t) => {
  const f = await voiceFixture(t, ['voice', 'voice']);
  await f.send();
  await flush();
  assert.equal(f.audios().length, 1);
  assert.equal(f.button('v0').attributes.get('data-playing'), 'true');
  f.audios()[0]!.end();
  await flush();
  assert.equal(f.audios().length, 2);
  assert.deepEqual(f.fetched, ['v0', 'v1']);
  assert.deepEqual(f.revoked, ['blob:clip-0']);
  assert.equal(f.button('v0').attributes.get('data-playing'), 'false');
  assert.equal(f.button('v1').attributes.get('data-playing'), 'true');
  f.audios()[1]!.end();
  await flush();
  assert.equal(f.audios().length, 2, 'queue ends after the last clip');
  assert.deepEqual(f.revoked, ['blob:clip-0', 'blob:clip-1']);
});

test('voice queue: tapping a bubble mid-queue plays it, then continues with the unplayed ones after it', async (t) => {
  const f = await voiceFixture(t, ['voice', 'voice', 'voice']);
  await f.send();
  await flush();
  f.button('v1').dispatch('click');
  await flush();
  assert.equal(f.audios()[0]!.paused, true);
  assert.equal(f.audios().length, 2);
  assert.deepEqual(f.fetched, ['v0', 'v1']);
  f.audios()[1]!.end();
  await flush();
  assert.deepEqual(f.fetched, ['v0', 'v1', 'v2']);
  f.audios()[2]!.end();
  await flush();
  assert.equal(f.audios().length, 3);
  assert.deepEqual(f.revoked, ['blob:clip-0', 'blob:clip-1', 'blob:clip-2']);
});

test('voice queue: leaving the chat stops it and revokes the blob; a late end does not continue', async (t) => {
  const f = await voiceFixture(t, ['voice', 'voice']);
  await f.send();
  await flush();
  f.binding.stopVoice();
  assert.equal(f.audios()[0]!.paused, true);
  assert.deepEqual(f.revoked, ['blob:clip-0']);
  assert.equal(f.button('v0').attributes.get('data-playing'), 'false');
  f.audios()[0]!.end();
  await flush();
  assert.equal(f.audios().length, 1);
});

test('voice queue: a hidden page stops it; a card that left chat does not continue', async (t) => {
  const f = await voiceFixture(t, ['voice', 'voice', 'voice']);
  await f.send();
  await flush();
  f.card.className = '';
  f.audios()[0]!.end();
  await flush();
  assert.equal(f.audios().length, 1, 'card no longer in chat');
  f.card.className = 'is-chat';
  f.button('v1').dispatch('click');
  await flush();
  assert.equal(f.audios().length, 2);
  Object.assign(f.document, { hidden: true });
  f.document.dispatch('visibilitychange');
  assert.equal(f.audios()[1]!.paused, true);
  f.audios()[1]!.end();
  await flush();
  assert.equal(f.audios().length, 2);
});

test('voice queue: text-fallback bubbles are skipped', async (t) => {
  const f = await voiceFixture(t, ['voice', 'text', 'voice']);
  await f.send();
  await flush();
  f.audios()[0]!.end();
  await flush();
  assert.deepEqual(f.fetched, ['v0', 'v2']);
  assert.equal(f.audios().length, 2);
});

test('voice queue: blocked autoplay keeps the notice, and a tap continues the queue from that bubble', async (t) => {
  const f = await voiceFixture(t, ['voice', 'voice']);
  FakeAudio.reject = true;
  await f.send();
  await flush();
  assert.match(f.messages.at(-1)!, /点一下再播放语音/);
  assert.deepEqual(f.revoked, ['blob:clip-0'], 'rejected clip is released');
  FakeAudio.reject = false;
  f.button('v0').dispatch('click');
  await flush();
  f.audios()[1]!.end();
  await flush();
  assert.deepEqual(f.fetched, ['v0', 'v0', 'v1']);
});

// Sending never stops playback now; the next reply's clips wait behind the current one (see the three tests below).
function nextReply(f: Awaited<ReturnType<typeof voiceFixture>>, count: number) {
  f.handlers.wait = async (op) => ({ ...op, operationId: 'op2' });
  f.handlers.history = async () => ({
    messages: Array.from(
      { length: count },
      (_, i) =>
        ({
          conversationId: 'c',
          characterId: 'wei-guagua',
          operationId: 'op2',
          createdAt: 2,
          messageId: 'w' + i,
          replyOrdinal: i,
          author: 'character',
          origin: 'narrative',
          text: '新语音' + i,
          audio: { revision: 1, status: 'ready', mediaId: 'newmedia' + i, durationMs: 1000, errorCode: null },
        }) as WebProviderMessage,
    ),
  });
}

test('voice queue: sending mid-playback never stops it; the new reply waits and plays when the current clip ends', async (t) => {
  const f = await voiceFixture(t, ['voice', 'voice']);
  await f.send();
  await flush();
  const first = f.audios()[0]!;
  nextReply(f, 1);
  await f.send();
  await flush();
  assert.equal(first.paused, false, 'sending does not stop the clip');
  assert.equal(f.audios().length, 1, 'the new clip waits');
  assert.equal(f.button('w0').attributes.get('data-queued'), 'true');
  first.end();
  await flush();
  assert.deepEqual(f.fetched, ['v0', 'v1'], 'the rest of the first reply is still ahead of the new one');
  f.audios()[1]!.end();
  await flush();
  assert.deepEqual(f.fetched, ['v0', 'v1', 'w0']);
  assert.equal(f.button('w0').attributes.get('data-queued'), undefined);
  assert.equal(f.button('w0').attributes.get('data-playing'), 'true');
});

test('voice queue: a message arriving mid-playback is queued, not played over the current one', async (t) => {
  const f = await voiceFixture(t, ['voice']);
  await f.send();
  await flush();
  nextReply(f, 2);
  await f.send();
  await flush();
  assert.equal(f.audios().length, 1);
  assert.equal(f.button('w0').attributes.get('data-queued'), 'true');
  assert.equal(f.button('w1').attributes.get('data-queued'), 'true');
  f.audios()[0]!.end();
  await flush();
  f.audios()[1]!.end();
  await flush();
  f.audios()[2]!.end();
  await flush();
  assert.deepEqual(f.fetched, ['v0', 'w0', 'w1']);
});

test('voice queue: a manual tap wins over the queue, which then continues from that message; leaving the chat empties it', async (t) => {
  const f = await voiceFixture(t, ['voice', 'voice']);
  await f.send();
  await flush();
  nextReply(f, 2);
  await f.send();
  await flush();
  f.button('w0').dispatch('click');
  await flush();
  assert.equal(f.audios()[0]!.paused, true, 'the tap interrupts the clip that was playing');
  assert.deepEqual(f.fetched, ['v0', 'w0']);
  assert.equal(f.button('w0').attributes.get('data-queued'), undefined);
  f.audios()[1]!.end();
  await flush();
  assert.deepEqual(f.fetched, ['v0', 'w0', 'w1'], 'continues after the tapped message');
  f.binding.stopVoice();
  assert.equal(f.button('v1').attributes.get('data-queued'), undefined, 'the queue is empty after leaving');
  f.audios()[2]!.end();
  await flush();
  assert.equal(f.audios().length, 3);
});

test('welcome audio remains demand-only: connecting/attaching creates no audio, tapping plays only that welcome', async (t) => {
  const f = await voiceFixture(t, []);
  const boot = (f.binding as unknown as { view: WebProviderBootstrap }).view;
  boot.characters[1]!.welcome.audio = {
    state: 'available',
    mediaId: 'welcome',
    url: '/api/web/provider/public-audio/welcome',
    version: 'v1',
    sha256: 'a'.repeat(64),
    durationMs: 1000,
  };
  assert.equal(f.audios().length, 0);
  assert.deepEqual(f.fetched, []);
  f.binding.playWelcome(boot.characters[1]!.characterId);
  assert.equal(f.audios().length, 1);
  assert.equal(f.audios()[0]!.played, true);
  assert.equal(f.audios()[0]!.url, '/api/web/provider/public-audio/welcome');
});

test('initial attachment loads only the selected conversation; selecting another loads its history once', async (t) => {
  const f = await fixture(t);
  const boot = (f.binding as unknown as { view: WebProviderBootstrap }).view;
  boot.conversations = boot.characters.map((c, i) => ({
    characterId: c.characterId,
    conversationId: `lazy-${i}`,
    lastMessageId: null,
    unreadCount: 0,
    resetAvailableAt: null,
  }));
  const head = new NodeStub();
  head.node('.head-note');
  const cards = boot.characters.map(() => {
    const card = new NodeStub();
    card.node('.sent-messages');
    card.node('.chat-body');
    card.node('textarea');
    card.node('.send-button');
    return card;
  });
  cards[1]!.className = 'is-active';
  let reads = 0;
  f.handlers.history = async () => {
    reads++;
    return { messages: [] };
  };
  f.binding.attach({
    head: head as unknown as HTMLElement,
    say: () => {},
    mark: () => '测',
    name: () => '合成',
    card: (id) => cards[boot.characters.findIndex((c) => c.characterId === id)] as unknown as HTMLElement,
  });
  await flush();
  assert.equal(reads, 1, 'off-screen histories must not delay startup');
  await f.binding.open(boot.characters[0]!.characterId, cards[0] as unknown as HTMLElement);
  await f.binding.open(boot.characters[0]!.characterId, cards[0] as unknown as HTMLElement);
  assert.equal(reads, 2, 'first selection loads history, revisiting does not refetch');
});

test('the two reads that start a session have 15 s each; /account out of time fails the start, /account failed leaves the defaults', async () => {
  const given: unknown[] = [];
  const connect = (failure: Error) =>
    LiveBinding.connect({
      bootstrap: async (limitMs?: number) => {
        given.push(limitMs);
        return view(3);
      },
      account: async (limitMs?: number) => {
        given.push(limitMs);
        throw failure;
      },
    } as unknown as ProviderApi);
  await assert.rejects(
    connect(new ProviderApiError(0, 'READ_TIMED_OUT')),
    (error: unknown) => error instanceof ProviderApiError && error.code === 'READ_TIMED_OUT',
  );
  assert.deepEqual(given, [15_000, 15_000]);
  for (const failure of [new ProviderApiError(503, 'INTERNAL_ERROR'), new TypeError('Failed to fetch')])
    assert.equal((await connect(failure)).ready, true);
});
