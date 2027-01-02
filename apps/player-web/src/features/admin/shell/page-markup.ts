import { wordmarkSvg } from '../../brand/wordmark.ts';
import { navMarkup } from './admin-nav.ts';

/** The address the console is served from, so a test machine is never mistaken for the real one. */
export const environmentLabel = (hostname: string | undefined) =>
  !hostname ? '' : ['127.0.0.1', 'localhost', '[::1]'].includes(hostname) ? '本机测试环境' : hostname;

/** The whole console with every page hidden; `render` (page-paint.ts) shows the open one. */
export const pageMarkup = () => `<main class="invite-admin-page account-admin-page admin-shell" data-surface="login">
    <div class="admin-narrow-notice" role="note">管理后台请在电脑浏览器打开</div>
    <header class="admin-topbar">
      <div class="admin-brand"><h1 tabindex="-1">Burbur 管理</h1></div>
      <span class="admin-zone" id="admin-zone" hidden></span>
      <div class="admin-account" hidden>
        <button type="button" id="admin-account-toggle" class="admin-account-toggle" aria-haspopup="true" aria-expanded="false" aria-controls="admin-account-menu"></button>
        <div class="admin-menu" id="admin-account-menu" hidden>
          <p class="admin-identity"></p>
          <a class="admin-menu-item" href="#/account" data-page="account">我的账号</a>
          <button type="button" class="admin-menu-item" id="admin-logout">退出登录</button>
        </div>
      </div>
    </header>
    <div class="admin-frame">
    <nav class="admin-sidebar admin-nav" aria-label="管理页面" hidden>
      <div class="admin-side-brand">${wordmarkSvg({ size: 30, weight: 2, logo: true, className: 'hand admin-hand' })}<span class="admin-tag">ADMIN</span><span class="admin-env" id="admin-env"></span></div>
      <div class="admin-nav-groups">${navMarkup()}</div>
    </nav>
    <div class="admin-content" tabindex="-1">
    <section class="admin-conn" id="admin-conn" role="alert" hidden><p id="admin-conn-line"></p>
      <button type="button" id="admin-conn-open" class="admin-primary">验证 / 重新登录</button>
      <button type="button" id="admin-conn-retry" class="admin-primary" hidden>重试</button>
      <a id="admin-conn-link" href="/?mode=provider-admin" target="_blank" rel="noopener" hidden>重新验证</a></section>
    <section class="admin-access-notice" id="admin-access" role="alert" hidden><p>需要先通过 Cloudflare Access 验证身份。</p>
      <button type="button" id="admin-access-enter">前往验证</button></section>
    <section class="invite-admin-result" id="admin-secret" hidden><span id="admin-secret-label"></span><strong class="invite-admin-code" id="admin-secret-value"></strong>
      <button id="admin-secret-close" type="button">已记录，清除显示</button></section>
    <section data-panel="login" hidden>
      <form id="admin-email-login"><label for="admin-email">管理员邮箱</label><input id="admin-email" type="email" autocomplete="username" maxlength="254" required>
        <label for="admin-password">密码</label><div class="admin-password-field"><input id="admin-password" type="password" autocomplete="current-password" maxlength="256" required><button id="admin-password-toggle" type="button" class="admin-secondary" aria-controls="admin-password" aria-pressed="false">显示密码</button></div>
        <button type="submit">邮箱登录</button></form>
      <div class="admin-links"><button type="button" data-page="token">使用一次性登录凭据</button><button type="button" data-page="reset">忘记密码</button></div>
    </section>
    <section data-panel="token" hidden><form id="admin-token-login"><label for="admin-token">一次性登录凭据</label>
      <input id="admin-token" type="password" autocomplete="off" maxlength="43" required><p>由主管理员签发，有效期 1 小时，验证后即可进入管理。</p>
      <button type="submit">验证并进入</button></form><button class="admin-back" type="button" data-page="login">返回邮箱登录</button></section>
    <section data-panel="reset" hidden><form id="admin-reset-start"><label for="admin-reset-email">管理员邮箱</label>
      <input id="admin-reset-email" type="email" autocomplete="username" maxlength="254" required><button type="submit">申请密码重置</button></form>
      <form id="admin-reset-finish" hidden><label for="admin-reset-code">邮件验证码（6 位数字）</label><input id="admin-reset-code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" minlength="6" maxlength="6" required>
        <label for="admin-reset-password">新密码（8–18 个字符）</label><div class="admin-password-field"><input id="admin-reset-password" type="password" autocomplete="new-password" pattern=".{8,18}" maxlength="36" required><button id="admin-reset-password-toggle" type="button" class="admin-secondary" aria-controls="admin-reset-password" aria-pressed="false">显示密码</button></div>
        <p>重置密码会退出此账号的其他登录，但不会改变管理权限。</p><button type="submit">重置密码</button></form>
      <button class="admin-back" type="button" data-page="login">返回邮箱登录</button></section>
    <section data-panel="account" hidden><div class="page-head"><h2>我的账号</h2><div class="page-head-actions"></div></div><p id="admin-account-info"></p>
      <form id="admin-bind-start"><label for="admin-bind-email">用于以后登录的邮箱</label><input id="admin-bind-email" type="email" autocomplete="username" maxlength="254" required>
        <button type="submit">验证邮箱</button></form>
      <form id="admin-bind-finish" hidden><label for="admin-bind-code">邮件验证码（6 位数字）</label><input id="admin-bind-code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" minlength="6" maxlength="6" required>
        <label for="admin-bind-password">设置密码（8–18 个字符）</label><div class="admin-password-field"><input id="admin-bind-password" type="password" autocomplete="new-password" pattern=".{8,18}" maxlength="36" required><button id="admin-bind-password-toggle" type="button" class="admin-secondary" aria-controls="admin-bind-password" aria-pressed="false">显示密码</button></div>
        <button type="submit">完成邮箱绑定</button></form>
      <button id="admin-account-continue" class="admin-back" type="button" data-page="home">稍后绑定，进入管理</button></section>
    <section data-panel="invites" hidden><p id="admin-no-permissions" hidden>当前账号没有“邀请与额度”权限，请联系主管理员开通。</p><div id="admin-invites"></div></section>
    <section data-panel="characters" hidden><div class="page-head"><h2 id="wb-title">角色工作台</h2><div class="page-head-actions" id="wb-head"></div></div><div id="admin-characters"></div></section>
    <section data-panel="cast" hidden><div id="admin-cast"></div></section>
    <section data-panel="memes" hidden><div id="admin-memes"></div></section>
    <section data-panel="cocreation" hidden><div id="admin-cocreation"></div></section>
    <section data-panel="members" hidden><div class="page-head"><h2>管理员与权限</h2><div class="page-head-actions" id="admin-members-head"></div></div>
      <div id="admin-members-table" class="members-table-card"></div><div id="admin-members-list" class="members-list"></div>
      <div class="mb-new"><button id="admin-member-new" type="button" aria-controls="admin-member-issue">新管理员</button>
      <form id="admin-member-issue" class="mb-add" hidden><label class="mb-field mb-name-field" for="admin-member-label"><span>新管理员备注</span><input id="admin-member-label" maxlength="80" placeholder="共创写手 · 小雨" data-one-line="name" required></label>
        <div class="mb-field mb-preset-field" role="group" aria-labelledby="admin-new-permissions-label"><span id="admin-new-permissions-label">权限预设</span><span id="admin-new-permissions" class="mb-presets"></span></div>
        <div id="admin-new-grid" class="mb-grid mb-new-grid"></div>
        <div class="mb-issue"><button class="admin-primary" type="submit">签发凭据 · 0 项</button><span id="admin-issue-reason" class="mb-reason" aria-live="polite"></span></div></form></div>
    </section>
    <section data-panel="overview" hidden><div id="admin-overview"></div></section>
    <section data-panel="points" hidden><div id="admin-points"></div></section>
    <section data-panel="broadcast" hidden><div id="admin-broadcast"></div></section>
    <section data-panel="system" hidden><div id="admin-system"></div></section>
    <section data-panel="costs" hidden><div id="admin-costs"></div></section>
    <section data-panel="conversations" hidden><div id="admin-conversations"></div></section>
    <section data-panel="feedback" hidden><div id="admin-feedback"></div></section>
    <section data-panel="models" hidden><div id="admin-models"></div></section>
    </div>
    </div>
    <p class="invite-admin-status admin-statusbar sr-only" role="status" aria-live="polite"></p>
  </main>`;
