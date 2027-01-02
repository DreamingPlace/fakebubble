import { peerIpHash } from '../admission/ip-key-input.ts';
import { CAST_BODY_LIMIT } from '../../../packages/contracts/web-cast.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { WEB_HTTP_LIMITS as LIMITS, WEB_IDENTITY_LIMITS } from '../../../config/web-v1.ts';
import {
  SessionClearedError,
  WebProviderApplication,
  WEB_PROVIDER_API as API,
  providerCharacterId,
  type WebProviderPrincipal,
} from '../generation/web-provider-application.ts';
import { WebProviderOffline } from '../generation/web-provider-offline.ts';
import { PROFILE_BODY_LIMIT } from '../characters/web-profile-limits.ts';
import { webProviderHTTPError } from '../platform/web-provider-http-error.ts';
import { logRefusal } from '../platform/web-refusal-status.ts';
import { routeWebInvite } from '../invites/web-invite-routes.ts';
import { routeWebAdminExport } from '../export/web-export-routes.ts';
import { routeWebGroups } from '../groups/web-group-routes.ts';
import { routeWebFeedbackAdmin } from '../turns/web-feedback-routes.ts';
import { routeWebAccountAdmin } from '../admin/web-account-admin-routes.ts';
import { routeWebPlayerAccounts } from '../identity/web-player-routes.ts';
import { COCREATION_BODY_LIMIT, routeWebCocreation } from '../cocreation/web-cocreation-routes.ts';
import { WORDINGS_IMPORT_BODY_LIMIT } from '../cocreation/web-cocreation-wordings-import.ts';
import { OWNER_BODY_LIMIT } from '../admin/web-owner-ops.ts';
import { BROADCAST_IMAGE_BODY_LIMIT } from '../broadcast/web-broadcast-image.ts';
import { BROADCAST_UPLOAD_BODY_LIMIT, broadcastAudio } from '../broadcast/web-broadcast-read.ts';
import { AVATAR_BODY_LIMIT, avatarHeaders } from '../characters/web-avatar.ts';
import { routeWebBilling } from '../admission/web-billing-routes.ts';
import { requireWebContent } from '../admission/web-retention.ts';
import type { HumanAction, TurnstileGate } from '../identity/web-turnstile.ts';
import { isReadOnlyAdminPost } from './web-admin-read.ts';
import { CloudRequestLimits } from './request-limits.ts';
import { cloudJSON } from './json.ts';

export interface WebHTTPExecution {
  wake(): Promise<void>;
  cancel(operationId: string, principalId: string): unknown;
}
/** Optional transport features; absence leaves them off. */
export interface WebHTTPOptions {
  /** TURNSTILE_ENABLED: required for a new guest, request-code and login. */
  human?: TurnstileGate | undefined;
  /** Called with no argument for every 5xx the transport answers (owner alerts count them; nothing else). */
  onServerError?: (() => void) | undefined;
}
export const TURNSTILE_HEADER = 'x-turnstile-token';
const privateHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/** Internal business-DO transport. The separate edge supplies the peer, never JSON or forwarded headers. */
export class WebProviderHTTP {
  private readonly app: WebProviderApplication;
  private readonly execution: WebHTTPExecution;
  private readonly limits: CloudRequestLimits;
  private readonly streams = new Map<string, () => void>();
  private readonly options: WebHTTPOptions;
  constructor(app: WebProviderApplication, execution: WebHTTPExecution, options: WebHTTPOptions = {}) {
    this.options = options;
    ensure(app.config.mode === 'provider-cloud' && app.store.providerAudio, 'WEB_CLOUD_MEDIA_MODE_MISMATCH');
    this.app = app;
    this.execution = execution;
    this.limits = new CloudRequestLimits(app.store, app.clock, () => app.security.overflow());
  }
  close() {
    for (const close of [...this.streams.values()]) close();
  }
  private cookie(request: Request, admin = false) {
    const raw = request.headers.get('cookie');
    if (raw === null) return undefined;
    ensure(raw.length <= 4096 && !/[\r\n,]/.test(raw), 'INVALID_REQUEST');
    const name = this.app.config.cookieName + (admin ? '_admin' : '');
    const found = raw
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${name}=`));
    ensure(found.length <= 1, 'INVALID_REQUEST');
    return found[0]?.slice(name.length + 1);
  }
  private setCookie(response: Response, token: string, admin = false, clear = false, durable = false) {
    const maxAge = clear ? '; Max-Age=0' : durable ? `; Max-Age=${WEB_IDENTITY_LIMITS.inviteCookieMaxAgeSeconds}` : '';
    response.headers.append(
      'set-cookie',
      `${this.app.config.cookieName}${admin ? '_admin' : ''}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax${maxAge}`,
    );
  }
  private write(request: Request) {
    const token = this.cookie(request),
      origin = request.headers.get('origin'),
      csrf = request.headers.get('x-csrf-token');
    ensure(token, 'AUTH_REQUIRED');
    ensure(origin && csrf, 'CSRF_INVALID');
    ensure(!request.signal.aborted, 'INVALID_REQUEST');
    return this.app.identity.authorizeWrite(token, csrf, origin);
  }
  /** Turnstile (when enabled): the token travels in a header so no body schema changes; it is checked before any work. */
  private async human(request: Request, action: HumanAction, peer: string) {
    try {
      await this.options.human?.require(request.headers.get(TURNSTILE_HEADER), action, peer);
    } catch (error) {
      // The refusal is counted (a day and an outcome, nothing else) for 系统状态 → 安全, then answered as before.
      if (error instanceof DomainError) {
        if (error.code === 'TURNSTILE_REQUIRED' || error.code === 'TURNSTILE_FAILED')
          this.app.security.record('failed');
        else if (error.code === 'TURNSTILE_UNAVAILABLE') this.app.security.record('unavailable');
      }
      throw error;
    }
  }
  private async body(request: Request, maximum = 8192) {
    ensure(request.headers.get('content-type') === 'application/json', 'INVALID_REQUEST');
    let value: unknown;
    try {
      value = await cloudJSON(request, maximum);
    } catch (error) {
      // A body that is too large says so (413); every other body failure stays the generic INVALID_REQUEST.
      if (error instanceof DomainError && error.code === 'PAYLOAD_TOO_LARGE') throw error;
      ensure(false, 'INVALID_REQUEST');
    }
    ensure(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST');
    return value as Record<string, unknown>;
  }
  async fetch(request: Request, trustedPeer: string) {
    let response: Response;
    try {
      response = await this.route(request, trustedPeer);
    } catch (error) {
      const failure = webProviderHTTPError(error);
      logRefusal(new URL(request.url).pathname, failure.status, failure.body.error.code);
      response = Response.json(failure.body, { status: failure.status });
      if (failure.status >= 500) this.options.onServerError?.();
      if (failure.status === 429)
        response.headers.set(
          'retry-after',
          String(failure.body.error.retryAfterMs ? Math.ceil(failure.body.error.retryAfterMs / 1000) : 60),
        );
    }
    for (const [key, value] of Object.entries(privateHeaders)) response.headers.set(key, value);
    return response;
  }
  private async route(request: Request, trustedPeer: string): Promise<Response> {
    const app = this.app,
      url = new URL(request.url),
      path = url.pathname,
      method = request.method;
    ensure(
      url.origin === app.config.origin &&
        !url.username &&
        !url.password &&
        (!request.headers.has('host') || request.headers.get('host') === url.host),
      'ORIGIN_INVALID',
    );
    ensure(!request.headers.has('origin') || request.headers.get('origin') === app.config.origin, 'ORIGIN_INVALID');
    const site = request.headers.get('sec-fetch-site');
    // Only the return from Cloudflare Access to /admin/enter may arrive cross-site, and only as a top-level GET navigation.
    const accessReturn =
      path === `${API}/admin/enter` && method === 'GET' && request.headers.get('sec-fetch-mode') === 'navigate';
    ensure(
      site === null || site === 'same-origin' || site === 'none' || (site === 'cross-site' && accessReturn),
      'ORIGIN_INVALID',
    );
    const fields = [...request.headers];
    ensure(
      fields.length <= 40 &&
        fields.reduce((n, [k, v]) => n + k.length + v.length + 4, 0) <= 8192 &&
        path.length + url.search.length <= 2048 &&
        !/[\\%]/.test(path) &&
        !path.startsWith('//'),
      'INVALID_REQUEST',
    );
    ensure(
      typeof trustedPeer === 'string' &&
        trustedPeer.length > 0 &&
        trustedPeer.length <= 128 &&
        /^[0-9a-fA-F:.]+$/.test(trustedPeer),
      'REGION_UNAVAILABLE',
    );
    const ipHash = peerIpHash(app.config.ipKey, 'web-cloud-ip-v1', trustedPeer);
    ensure(ipHash !== null, 'REGION_UNAVAILABLE');
    this.limits.rate('web:global', LIMITS.requestsGlobalPerMinute);
    this.limits.rate(`web:ip:${ipHash}`, LIMITS.requestsPerIpPerMinute);
    if (method === 'POST' && path.startsWith(API) && isReadOnlyAdminPost(path.slice(API.length)))
      this.limits.rate(`web:admin-read:${ipHash}`, LIMITS.adminReadsPerIpPerMinute);
    else if (method !== 'GET') this.limits.rate(`web:write:${ipHash}`, LIMITS.writesPerIpPerMinute);
    const allowedQuery =
      path === `${API}/sync` || path === `${API}/events` ? 'cursor' : path.endsWith('/history') ? 'before' : null;
    ensure(
      [...url.searchParams].every(([key]) => key === allowedQuery) &&
        (allowedQuery === null || url.searchParams.getAll(allowedQuery).length <= 1),
      'INVALID_REQUEST',
    );
    if (path === `${API}/admin/enter`) {
      ensure(method === 'GET', 'INVALID_REQUEST');
      // A fixed target: no parameter can choose where this goes, and nothing is read or written.
      return new Response(null, { status: 303, headers: { location: '/?mode=provider-admin' } });
    }
    const welcome = path.match(new RegExp(`^${API}/public-audio/([A-Za-z0-9_-]{1,128})$`));
    if (method === 'GET' && welcome) {
      this.limits.rate(`web:welcome:${ipHash}`, LIMITS.welcomePerIpPerMinute);
      this.limits.rate('web:welcome:global', LIMITS.welcomeGlobalPerMinute);
      const bytes = await new WebProviderOffline(app.store, app.clock).readWelcomeAudio(welcome[1]!);
      return new Response(Uint8Array.from(bytes), {
        headers: { 'content-type': 'audio/wav', 'content-length': String(bytes.length) },
      });
    }
    // A character's picture. Public like the welcome clip (no identity is read), served only while the live catalog names it.
    const image = path.match(new RegExp(`^${API}/public-image/([a-f0-9]{64})$`));
    if (method === 'GET' && image) {
      this.limits.rate(`web:image:${ipHash}`, LIMITS.welcomePerIpPerMinute);
      this.limits.rate('web:image:global', LIMITS.welcomeGlobalPerMinute);
      const found = await app.avatars.readPublic(image[1]!);
      return new Response(Uint8Array.from(found.bytes), { headers: avatarHeaders(found.bytes.length) });
    }
    // The public catalog (the home cards before any session). No cookie or session is read and none is set; only public
    // card fields are returned. Rate-limited per IP and globally like the share routes.
    if (method === 'GET' && path === `${API}/catalog`) {
      this.limits.rate(`web:catalog:${ipHash}`, LIMITS.catalogPerIpPerMinute);
      this.limits.rate('web:catalog:global', LIMITS.catalogGlobalPerMinute);
      return Response.json(app.publicCatalog(), {
        headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
      });
    }
    // The two public share reads. No session or cookie is read; the visitor needs only the token. Rate-limited per IP and
    // globally. Unknown, expired and purged links answer identically (NOT_FOUND); nothing is cached and the page is not named.
    const shareRead = path.match(new RegExp(`^${API}/shares/([^/]{1,128})(/audio)?$`));
    if (method === 'GET' && shareRead) {
      this.limits.rate(`web:share:${ipHash}`, LIMITS.sharePerIpPerMinute);
      this.limits.rate('web:share:global', LIMITS.shareGlobalPerMinute);
      const shareHeaders = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
      if (shareRead[2]) {
        const bytes = await app.shares.audio(shareRead[1]!);
        ensure(bytes, 'NOT_FOUND');
        return new Response(Uint8Array.from(bytes), {
          headers: { ...shareHeaders, 'content-type': 'audio/wav', 'content-length': String(bytes.length) },
        });
      }
      const card = app.shares.open(shareRead[1]!);
      ensure(card, 'NOT_FOUND');
      return Response.json(card, { headers: shareHeaders });
    }
    if (method === 'GET' && path === `${API}/admin/session`)
      return Response.json(app.inviteAdmin.session(this.cookie(request, true)));
    if (
      method === 'POST' &&
      (path.startsWith(`${API}/invites/`) ||
        path.startsWith(`${API}/admin/`) ||
        path.startsWith(`${API}/cocreation/`) ||
        path.startsWith(`${API}/billing/`) ||
        path.startsWith(`${API}/account/`))
    ) {
      const localPath = `/api/web/local${path.slice(API.length)}`;
      if (localPath === '/api/web/local/account/request-code') await this.human(request, 'code', trustedPeer);
      else if (localPath === '/api/web/local/account/login') await this.human(request, 'login', trustedPeer);
      const materialUpload = path.match(
        /^\/api\/web\/provider\/admin\/characters\/([A-Za-z0-9_-]{1,128})\/material-upload$/,
      );
      if (materialUpload)
        app.characterAdmin.authorizeMaterialUpload(
          {
            cookie: this.cookie(request, true),
            csrf: request.headers.get('x-csrf-token'),
            origin: request.headers.get('origin'),
          },
          materialUpload[1]!,
        );
      const avatarUpload = path.match(
        /^\/api\/web\/provider\/admin\/characters\/([A-Za-z0-9_-]{1,128})\/avatar-upload$/,
      );
      if (avatarUpload)
        app.characterAdmin.authorizeAvatarUpload(
          {
            cookie: this.cookie(request, true),
            csrf: request.headers.get('x-csrf-token'),
            origin: request.headers.get('origin'),
          },
          avatarUpload[1]!,
        );
      const characterWrite =
        /^\/api\/web\/provider\/admin\/(characters\/[A-Za-z0-9_-]{1,128}\/(save|review-start|run-start)|eval-sets\/save|cast\/(?:save|import-preview|merge-preview|import-file)|profile-import\/(?:preview|apply)|characters\/[A-Za-z0-9_-]{1,128}\/(?:code-save|checklist-dismiss)|cocreation\/wordings\/import(?:-preview)?|cocreation\/card\/desk\/(?:save|write))$/.test(
          path,
        );
      // A run (up to 50 inputs of 4000 characters) and an eval set are larger than a profile save.
      const bulkWrite = /\/admin\/(characters\/[A-Za-z0-9_-]{1,128}\/run-start|eval-sets\/save)$/.test(path);
      if (characterWrite)
        app.inviteAdmin.authorize(
          this.cookie(request, true),
          request.headers.get('x-csrf-token'),
          request.headers.get('origin'),
        );
      const input = {
        method,
        path: localPath,
        origin: request.headers.get('origin') ?? undefined,
        csrf: request.headers.get('x-csrf-token') ?? undefined,
        playerToken: this.cookie(request),
        adminCookie: this.cookie(request, true),
        trustedIpHash: ipHash,
        body: await this.body(
          request,
          avatarUpload
            ? AVATAR_BODY_LIMIT
            : materialUpload
              ? 8_001_024
              : path === `${API}/admin/broadcast/upload`
                ? BROADCAST_UPLOAD_BODY_LIMIT
                : path === `${API}/admin/broadcast/image-upload`
                  ? BROADCAST_IMAGE_BODY_LIMIT
                  : /\/admin\/cocreation\/wordings\/import(?:-preview)?$/.test(path)
                    ? WORDINGS_IMPORT_BODY_LIMIT
                    : /\/admin\/(?:cast\/(?:save|import-preview|merge-preview|import-file)|profile-import\/(?:preview|apply))$/.test(
                          path,
                        )
                      ? CAST_BODY_LIMIT
                      : bulkWrite
                        ? 786_432
                        : characterWrite
                          ? PROFILE_BODY_LIMIT
                          : path.startsWith(`${API}/admin/owner/`)
                            ? OWNER_BODY_LIMIT
                            : path.startsWith(`${API}/cocreation/`) || path.startsWith(`${API}/admin/cocreation/`)
                              ? COCREATION_BODY_LIMIT
                              : 8192,
        ),
      };
      const result =
        (await routeWebPlayerAccounts(path.startsWith(`${API}/account/`) ? app.playerAccounts : null, input)) ??
        (await routeWebFeedbackAdmin(app.feedbackAdmin, input)) ??
        routeWebAdminExport(app.exporter, input) ??
        (await routeWebAccountAdmin(
          app.inviteAdmin,
          input,
          app.characterAdmin,
          app.cocreation,
          app.chatReview,
          app.system,
          app.cast,
          app.ownerOps,
          app.broadcast,
        )) ??
        routeWebCocreation(app.cocreation, input) ??
        routeWebBilling(app.billing, input) ??
        routeWebInvite(app.inviteActions, input, app.inviteAdmin);
      // A route that queues work for the executor says so itself (queuesWork); the transport wakes it.
      if (result.queuesWork) await this.execution.wake();
      const response = Response.json(result.body, { status: result.status });
      if (result.issuedToken) this.setCookie(response, result.issuedToken, false, false, true);
      else if (result.clearPlayerCookie) this.setCookie(response, '', false, true);
      if (result.issuedAdminCookie) this.setCookie(response, result.issuedAdminCookie, true);
      if (localPath === '/api/web/local/admin/logout') this.setCookie(response, '', true, true);
      return response;
    }
    if (method === 'GET' && path === `${API}/account`)
      return Response.json(app.playerAccounts?.info(this.cookie(request)) ?? { signupEnabled: false, signedIn: false });
    if (method === 'GET' && path === `${API}/bootstrap`) {
      // A first visit without a cookie creates a guest: that is the one bootstrap Turnstile guards.
      if (!this.cookie(request)) await this.human(request, 'guest', trustedPeer);
      try {
        const result = app.bootstrap(this.cookie(request), ipHash),
          response = Response.json(result.body);
        const current = this.cookie(request);
        if (result.issuedToken) this.setCookie(response, result.issuedToken);
        else if (result.durable && current) this.setCookie(response, current, false, false, true);
        return response;
      } catch (error) {
        if (
          !(error instanceof DomainError) ||
          (error.code !== 'GUEST_SESSION_EXPIRED' && !(error instanceof SessionClearedError))
        )
          throw error;
        const failure = webProviderHTTPError(error),
          response = Response.json(failure.body, { status: failure.status });
        this.setCookie(response, '', false, true);
        return response;
      }
    }
    const send = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/operations$`));
    if (method === 'POST' && send) {
      ensure(providerCharacterId(send[1]!), 'NOT_FOUND');
      this.write(request);
      const body = await this.body(request);
      ensure(
        typeof body.requestId === 'string' &&
          typeof body.text === 'string' &&
          body.delivery === 'voice' &&
          Object.keys(body).sort().join(',') === 'delivery,requestId,text',
        'INVALID_REQUEST',
      );
      await this.execution.wake();
      return app.store.transaction(() => {
        const actor = this.write(request);
        const result = app.admission.admit({
          principalId: actor.principalId,
          ipHash,
          requestId: body.requestId as string,
          text: body.text as string,
          characterId: send[1]!,
        });
        return Response.json(
          { operation: app.operation(actor, result.operationId), duplicate: result.duplicate },
          { status: result.duplicate ? 200 : 202 },
        );
      });
    }
    // One bubble of a batch (the reply is one turn), where the turn is, and 👍 / 👎.
    const bubble = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/bubbles$`));
    if (method === 'POST' && bubble) {
      ensure(providerCharacterId(bubble[1]!), 'NOT_FOUND');
      this.write(request);
      const body = await this.body(request);
      ensure(
        typeof body.requestId === 'string' &&
          typeof body.text === 'string' &&
          (body.quoteMessageId === undefined || typeof body.quoteMessageId === 'string') &&
          Object.keys(body).every((key) => ['requestId', 'text', 'quoteMessageId'].includes(key)),
        'INVALID_REQUEST',
      );
      await this.execution.wake();
      const result = app.store.transaction(() =>
        app.turns.addBubble(this.write(request), {
          requestId: body.requestId as string,
          characterId: bubble[1]!,
          text: body.text as string,
          quoteMessageId: (body.quoteMessageId as string | undefined) ?? null,
          ipHash,
        }),
      );
      // The business object's own alarm closes the batch when the player has been quiet for 4 s (or at once at five bubbles).
      await this.execution.wake();
      return Response.json(result, { status: result.duplicate ? 200 : 202 });
    }
    // 重新开始: the player starts one chat over (see admission/web-chat-reset.ts).
    const restart = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/reset$`));
    if (method === 'POST' && restart) {
      ensure(providerCharacterId(restart[1]!), 'NOT_FOUND');
      this.write(request);
      const body = await this.body(request);
      ensure(typeof body.requestId === 'string' && Object.keys(body).join(',') === 'requestId', 'INVALID_REQUEST');
      await this.execution.wake();
      return app.store.transaction(() => {
        const actor = this.write(request);
        const result = app.chatReset.reset(
          { principalId: actor.principalId, characterId: restart[1]!, requestId: body.requestId as string },
          (operationId, principalId) => this.execution.cancel(operationId, principalId),
        );
        return Response.json(
          {
            operation: app.operation(actor, result.operationId),
            reset: app.chatReset.view(restart[1]!, result),
            duplicate: result.duplicate,
          },
          { status: result.duplicate ? 200 : 202 },
        );
      });
    }
    const turn = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/turn$`));
    if (method === 'GET' && turn) {
      ensure(providerCharacterId(turn[1]!), 'NOT_FOUND');
      const cookie = this.cookie(request);
      ensure(cookie, 'AUTH_REQUIRED');
      return Response.json(app.turns.view(app.identity.authenticate(cookie), turn[1]!));
    }
    if (method === 'POST' && path === `${API}/ratings`) {
      this.write(request);
      const body = await this.body(request);
      ensure(
        typeof body.requestId === 'string' &&
          typeof body.conversationId === 'string' &&
          typeof body.messageId === 'string' &&
          typeof body.rating === 'string' &&
          Object.keys(body).every((key) =>
            ['requestId', 'conversationId', 'messageId', 'rating', 'target'].includes(key),
          ),
        'INVALID_REQUEST',
      );
      return Response.json(
        app.store.transaction(() => {
          const rater = this.write(request);
          app.requireOpenConversation(rater, body.conversationId as string);
          return app.feedback.rate(rater, {
            requestId: body.requestId as string,
            conversationId: body.conversationId as string,
            messageId: body.messageId as string,
            rating: body.rating as 'up' | 'down' | 'none',
            ...(body.target === undefined ? {} : { target: body.target as 'voice' | 'content' }),
          });
        }),
      );
    }
    if (method === 'POST' && path === `${API}/shares`) {
      this.write(request);
      const body = await this.body(request);
      ensure(
        typeof body.requestId === 'string' &&
          typeof body.conversationId === 'string' &&
          typeof body.messageId === 'string' &&
          Object.keys(body).sort().join(',') === 'conversationId,messageId,requestId',
        'INVALID_REQUEST',
      );
      return app.store.transaction(() => {
        const made = app.shares.create(this.write(request), {
          requestId: body.requestId as string,
          conversationId: body.conversationId as string,
          messageId: body.messageId as string,
        });
        return Response.json({ token: made.token, expiresAt: made.expiresAt });
      });
    }
    const token = this.cookie(request);
    ensure(token, 'AUTH_REQUIRED');
    const actor = app.identity.authenticate(token);
    const byRequest = path.match(new RegExp(`^${API}/operations/by-request/([A-Za-z0-9_.-]{1,128})$`));
    if (method === 'GET' && byRequest) {
      const row = app.store.get<{ id: string }>(
        'SELECT id FROM web_operations WHERE principal_id=? AND world_id=? AND request_id=?',
        actor.principalId,
        actor.world_id,
        byRequest[1]!,
      );
      ensure(row, 'NOT_FOUND');
      return Response.json(app.operation(actor, row.id));
    }
    const operation = path.match(new RegExp(`^${API}/operations/([A-Za-z0-9_-]{1,128})$`));
    if (method === 'GET' && operation) return Response.json(app.operation(actor, operation[1]!));
    const cancel = path.match(new RegExp(`^${API}/operations/([A-Za-z0-9_-]{1,128})/cancel$`));
    if (method === 'POST' && cancel) {
      this.write(request);
      const body = await this.body(request);
      ensure(Object.keys(body).length === 0, 'INVALID_REQUEST');
      await this.execution.wake();
      return app.store.transaction(() => {
        const current = this.write(request);
        ensure(current.principalId === actor.principalId, 'NOT_FOUND');
        this.execution.cancel(cancel[1]!, current.principalId);
        return Response.json(app.operation(current, cancel[1]!));
      });
    }
    if (method === 'GET' && path === `${API}/sync`)
      return Response.json(app.events(actor, app.parseCursor(url.searchParams.get('cursor'), actor.principalId)));
    if (method === 'GET' && path === `${API}/events`)
      return this.stream(request, actor, token, app.parseCursor(url.searchParams.get('cursor'), actor.principalId));
    const history = path.match(new RegExp(`^${API}/conversations/([A-Za-z0-9_-]{1,128})/history$`));
    if (method === 'GET' && history) {
      const before = url.searchParams.get('before');
      return Response.json(
        app.history(
          actor,
          history[1]!,
          before === null ? null : app.parseCursor(before, actor.principalId, history[1]!),
        ),
      );
    }
    const audio = path.match(
      new RegExp(
        `^${API}/conversations/([A-Za-z0-9_-]{1,128})/messages/([A-Za-z0-9_-]{1,128})/audio/([A-Za-z0-9_-]{1,128})$`,
      ),
    );
    if (method === 'GET' && audio) {
      requireWebContent(app.store, app.clock, actor.principalId, actor.world_id, 'read');
      // A broadcast's voice clip (one stored per character per broadcast), read only by the player it was delivered to.
      const broadcast = broadcastAudio(
        app.store,
        { principalId: actor.principalId, worldId: actor.world_id, conversationId: audio[1]! },
        audio[2]!,
        audio[3]!,
      );
      if (broadcast)
        return new Response(Uint8Array.from(broadcast), {
          headers: { 'content-type': 'audio/wav', 'content-length': String(broadcast.length) },
        });
      app.requireOpenConversation(actor, audio[1]!);
      const row = app.store.get<{ character_id: string }>(
        `SELECT p.character_id FROM web_publication_items i
        JOIN web_publications p ON p.operation_id=i.operation_id WHERE i.message_id=? AND i.media_id=?
        AND p.principal_id=? AND p.player_id=? AND p.world_id=? AND p.conversation_id=?`,
        audio[2]!,
        audio[3]!,
        actor.principalId,
        actor.player_id,
        actor.world_id,
        audio[1]!,
      );
      ensure(row, 'NOT_FOUND');
      const bytes = await app.publisher.readPublishedAudioAsync(
        {
          principalId: actor.principalId,
          playerId: actor.player_id,
          worldId: actor.world_id,
          conversationId: audio[1]!,
          characterId: row.character_id,
        },
        audio[3]!,
      );
      const current = app.identity.authenticate(token);
      ensure(current.principalId === actor.principalId && current.world_id === actor.world_id, 'SESSION_EXPIRED');
      return new Response(Uint8Array.from(bytes), {
        headers: { 'content-type': 'audio/wav', 'content-length': String(bytes.length) },
      });
    }
    // A broadcast's image, read only by the player whose own message carries it.
    const picture = path.match(
      new RegExp(
        `^${API}/conversations/([A-Za-z0-9_-]{1,128})/messages/([A-Za-z0-9_-]{1,128})/image/([A-Za-z0-9_-]{1,128})$`,
      ),
    );
    if (method === 'GET' && picture) {
      const bytes = await app.broadcast.images.readForPlayer(
        { principalId: actor.principalId, worldId: actor.world_id, conversationId: picture[1]! },
        picture[2]!,
        picture[3]!,
        () => {
          const current = app.identity.authenticate(token);
          ensure(current.principalId === actor.principalId && current.world_id === actor.world_id, 'SESSION_EXPIRED');
          requireWebContent(app.store, app.clock, actor.principalId, actor.world_id, 'read');
        },
      );
      // The edge lets the player's own browser keep it (it checks this path and type itself).
      return new Response(Uint8Array.from(bytes), {
        headers: { 'content-type': 'image/webp', 'content-length': String(bytes.length) },
      });
    }
    const group = await routeWebGroups(app, {
      method,
      path,
      actor,
      write: () => this.write(request),
      body: () => this.body(request),
      ipHash,
      wake: () => this.execution.wake(),
    });
    if (group) return Response.json(group.body, { status: group.status });
    ensure(false, 'NOT_FOUND');
  }
  private stream(request: Request, actor: WebProviderPrincipal, token: string, after: number) {
    const app = this.app;
    ensure(!this.streams.has(actor.principalId) && this.streams.size < 32, 'WEB_STREAM_LIMITED');
    app.events(actor, after, 50);
    let controller: ReadableStreamDefaultController<Uint8Array>,
      closed = false,
      cursor = after;
    let timer: ReturnType<typeof setInterval>, deadline: ReturnType<typeof setTimeout>;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearTimeout(deadline);
      this.streams.delete(actor.principalId);
      request.signal.removeEventListener('abort', close);
      controller.close();
    };
    const flush = () => {
      try {
        if (request.signal.aborted || (controller.desiredSize ?? 0) <= 0) {
          close();
          return;
        }
        const current = app.identity.authenticate(token);
        ensure(current.principalId === actor.principalId && current.world_id === actor.world_id, 'SESSION_EXPIRED');
        const page = app.events(current, cursor, 50);
        let output = '';
        for (const event of page.events) {
          cursor = app.parseCursor(event.eventId, current.principalId);
          output += `id: ${event.eventId}\ndata: ${JSON.stringify(event)}\n\n`;
        }
        controller.enqueue(new TextEncoder().encode(output || ': heartbeat\n\n'));
      } catch {
        close();
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
      cancel: () => {
        if (!closed) {
          closed = true;
          clearInterval(timer);
          clearTimeout(deadline);
          this.streams.delete(actor.principalId);
          request.signal.removeEventListener('abort', close);
        }
      },
    });
    this.streams.set(actor.principalId, close);
    timer = setInterval(flush, LIMITS.streamPollMs);
    deadline = setTimeout(close, LIMITS.streamMaxMs);
    request.signal.addEventListener('abort', close, { once: true });
    flush();
    return new Response(body, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' },
    });
  }
}
