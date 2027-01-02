import type { AccountAdminSession } from '../../../services/account-admin-api.ts';
import { h } from '../../cocreation/h.ts';
import { bindTip } from '../ui/tooltip.ts';
import type { PageShell } from './page-state.ts';

/** What binding an email is for, as the field's hover tip (the field keeps the focus; the label adds no tab stop). */
export function bindEmailTip(root: HTMLElement) {
  const label = root.querySelector<HTMLElement>('label[for="admin-bind-email"]');
  const field = root.querySelector<HTMLElement>('#admin-bind-email');
  // (the component tests' small DOM answers every selector with a stand-in that is not an element: only a real one gets the tip)
  if (label && field && typeof label.hasAttribute === 'function' && typeof field.hasAttribute === 'function') {
    const tip = h('span', {
      text: '绑定邮箱仅用于以后方便登录，也可以稍后再做。',
      attrs: { id: 'admin-bind-email-tip' },
    });
    label.append(tip);
    bindTip(label, tip, field);
    field.setAttribute('aria-describedby', 'admin-bind-email-tip');
  }
}

/**
 * The forms an administrator signs in with (e-mail, one-time token, password reset, e-mail binding) and the secrets on the page.
 * A password or token is taken out of its field before it is sent; `clearSecrets` empties every secret of the page.
 */
export function signInForms(
  { port, state, q, value, listen }: PageShell,
  {
    status,
    submit,
    active,
    navigate,
    clearInviteSecrets,
  }: {
    status: { textContent: string };
    submit: (selector: string, work: () => Promise<void>) => void;
    active: (result: AccountAdminSession) => Promise<void>;
    navigate: (next: string) => boolean;
    clearInviteSecrets: () => void;
  },
) {
  const passwordIds = ['admin-password', 'admin-bind-password', 'admin-reset-password'];
  const concealPassword = (id: string) => {
    q<HTMLInputElement>(`#${id}`).type = 'password';
    const button = q<HTMLButtonElement>(`#${id}-toggle`);
    button.textContent = '显示密码';
    button.setAttribute('aria-pressed', 'false');
  };
  const clearSecrets = () => {
    clearInviteSecrets();
    // Explicit IDs also clear secrets while their input is temporarily visible as text.
    for (const id of [...passwordIds, 'admin-token', 'admin-bind-code', 'admin-reset-code'])
      q<HTMLInputElement>(`#${id}`).value = '';
    for (const id of passwordIds) concealPassword(id);
    q<HTMLElement>('#admin-secret-value').textContent = '';
    q<HTMLElement>('#admin-secret').hidden = true;
  };
  for (const id of passwordIds)
    listen(q(`#${id}-toggle`), 'click', () => {
      if (state.disposed) return;
      const input = q<HTMLInputElement>(`#${id}`),
        visible = input.type === 'password';
      input.type = visible ? 'text' : 'password';
      const button = q<HTMLButtonElement>(`#${id}-toggle`);
      button.textContent = visible ? '隐藏密码' : '显示密码';
      button.setAttribute('aria-pressed', String(visible));
    });
  const showSecret = (label: string, secret: string | null) => {
    if (state.disposed) return;
    q<HTMLElement>('#admin-secret-label').textContent = label;
    q<HTMLElement>('#admin-secret-value').textContent = secret ?? '';
    q<HTMLElement>('#admin-secret').hidden = !secret;
    status.textContent = secret
      ? '请现在安全记录，仅显示一次；不要在公开聊天中发送。'
      : '请求已处理，原凭据无法再次显示。请核对列表，不要重复创建。';
  };
  submit('#admin-email-login', async () => {
    const email = value('admin-email'),
      password = value('admin-password');
    q<HTMLInputElement>('#admin-password').value = '';
    concealPassword('admin-password');
    await active(await port.emailLogin(email, password));
  });
  submit('#admin-token-login', async () => {
    const token = value('admin-token');
    q<HTMLInputElement>('#admin-token').value = '';
    await active(await port.login(token));
  });
  submit('#admin-bind-start', async () => {
    const result = await port.bindStart(value('admin-bind-email'));
    if (state.disposed) return;
    state.bindId = result.challengeId;
    status.textContent = '验证请求已提交。请查收邮件，输入最新验证码；暂未收到时不要连续申请。';
  });
  submit('#admin-bind-finish', async () => {
    if (!state.bindId) return;
    const password = value('admin-bind-password');
    q<HTMLInputElement>('#admin-bind-password').value = '';
    concealPassword('admin-bind-password');
    await active(await port.bindFinish(state.bindId, value('admin-bind-code').trim(), password));
    if (!state.disposed) status.textContent = '邮箱已绑定，以后可使用邮箱和密码登录。';
  });
  submit('#admin-reset-start', async () => {
    const result = await port.resetStart(value('admin-reset-email'));
    if (state.disposed) return;
    state.resetId = result.challengeId;
    status.textContent = '请求已提交。如果该邮箱已绑定账号，将收到重置邮件。';
  });
  submit('#admin-reset-finish', async () => {
    if (!state.resetId) return;
    const password = value('admin-reset-password');
    q<HTMLInputElement>('#admin-reset-password').value = '';
    concealPassword('admin-reset-password');
    await port.resetFinish(state.resetId, value('admin-reset-code').trim(), password);
    if (state.disposed) return;
    state.session = null;
    navigate('login');
    status.textContent = '密码已重置，请用新密码登录。';
  });
  listen(q('#admin-secret-close'), 'click', clearSecrets);
  return { clearSecrets, showSecret };
}
