import { WebCharacterPreviews } from '../characters/web-character-preview.ts';
import { CAST_BODY_LIMIT } from '../../../packages/contracts/web-cast.ts';
import type { WebCharacterPreviewRunner } from '../characters/web-character-preview-runner.ts';
import { WebCharacterPreviewExecutor } from '../characters/web-character-preview-executor.ts';
import { createServer, type Server } from 'node:https';
import { connect } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { Clock } from '../../../packages/contracts/index.ts';
import { WEB_IDENTITY_LIMITS } from '../../../config/web-v1.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { isWebProviderCharacterId, type WebProviderOperation } from '../../../packages/contracts/web-provider.ts';
import type { WebStore } from '../platform/store.ts';
import { WebIdentity } from '../identity/web-identity.ts';
import { WebAdmission } from '../admission/web-admission.ts';
import { WebVerticalPublisher } from '../conversation/web-vertical-publisher.ts';
import { WebProviderExecutor } from './web-provider-executor.ts';
import { WebProviderRunner } from './web-provider-runner.ts';
import { localTls, type WebLocalConfig } from '../platform/web-local-config.ts';
import { serveLocalStatic } from '../platform/web-local-static.ts';
import { requireWebContent } from '../admission/web-retention.ts';
import type { WebAccountAdmin } from '../admin/web-account-admin.ts';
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
import { SHARE_PAGE } from '../share/web-share-path.ts';
import { AVATAR_BODY_LIMIT, avatarHeaders } from '../characters/web-avatar.ts';
import { webWelcomeLinesInstalled } from '../characters/web-welcome-schema.ts';
import { routeWebBilling } from '../admission/web-billing-routes.ts';
import { WebInviteActions } from '../invites/web-invite-actions.ts';
import { routeWebInvite } from '../invites/web-invite-routes.ts';
import {
  SessionClearedError,
  WebProviderApplication,
  type WebPlayerAccountsConfig,
} from './web-provider-application.ts';
import { installWebRuntimeSteps } from './web-runtime-steps.ts';
import { PROFILE_BODY_LIMIT } from '../characters/web-profile-limits.ts';
import { webProviderHTTPError } from '../platform/web-provider-http-error.ts';
import { logRefusal } from '../platform/web-refusal-status.ts';
import { peerIpHash } from '../admission/ip-key-input.ts';

const privateHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
/** A share's public answers are never cached and never name the page they were opened from. */
const shareHeaders = { ...privateHeaders, 'Referrer-Policy': 'no-referrer' };
const API = '/api/web/provider';
type Principal = ReturnType<WebIdentity['authenticate']>;
const characterId = isWebProviderCharacterId;
/** RFC1918 IPv4 only (plain or IPv4-mapped); used solely by the opt-in LAN test listener. */
export function privateIPv4(address: string | undefined) {
  const ip = address?.startsWith('::ffff:') ? address.slice(7) : address;
  const parts = ip?.split('.').map(Number);
  if (!parts || parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const [a, b] = parts as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ? ip! : null;
}
/** Explicit device-test listener on one private LAN address; the default stays loopback-only. */
export type ProviderNetwork = { host: string; cert: Buffer; key: Buffer };

/**
 * Loopback-only transport for the three-character provider runtime (schema 113). The Store stays
 * the sole business writer; the executor decides whether transports are offline fakes or live.
 */
export class WebProviderServer {
  readonly server: Server;
  private readonly previews: WebCharacterPreviewExecutor | undefined;
  private previewTimer: NodeJS.Timeout | undefined;
  readonly executor: WebProviderExecutor;
  private readonly store: WebStore;
  private readonly config: WebLocalConfig;
  private readonly identity: WebIdentity;
  private readonly admission: WebAdmission;
  private readonly publisher: WebVerticalPublisher;
  private readonly clock: Clock;
  private readonly inviteAdmin: WebAccountAdmin;
  private readonly inviteActions: WebInviteActions;
  private readonly streams = new Map<string, number>();
  private readonly activeStreams = new Set<ServerResponse>();
  private readonly host: string;
  private deletionTimer: NodeJS.Timeout | null = null;
  private broadcastTimer: NodeJS.Timeout | null = null;
  /** Closes the batches whose quiet period is over (the turn is the business object's own, not the open page's). */
  private turnTimer: NodeJS.Timeout | null = null;
  private broadcastTask: Promise<void> | null = null;
  private deletionError: string | null = null;
  private deletionTask: Promise<void> | null = null;
  private readonly application: WebProviderApplication;

  private readonly playerRoot: string;
  constructor(
    store: WebStore,
    config: WebLocalConfig,
    clock: Clock,
    runner: WebProviderRunner,
    network?: ProviderNetwork,
    previews?: WebCharacterPreviewRunner,
    players?: WebPlayerAccountsConfig,
    /** Where the built player site is served from; the built site by default (a test may point it at a stub). */
    playerRoot = fileURLToPath(new URL('../../player-web/dist', import.meta.url)),
  ) {
    this.playerRoot = playerRoot;
    store.requireProviderRuntime();
    ensure(
      config.mode === 'provider-local' &&
        store.instanceId === config.instanceId &&
        store.get<{ recovery_epoch: string }>('SELECT recovery_epoch FROM web_instance WHERE singleton=1')
          ?.recovery_epoch === config.recoveryEpoch,
      'WEB_LOCAL_INSTANCE_MISMATCH',
    );
    ensure(!network || privateIPv4(network.host) === network.host, 'WEB_PROVIDER_LAN_INVALID');
    this.host = network?.host ?? '127.0.0.1';
    if (network) config = { ...config, origin: `https://${network.host}:${config.port}` };
    this.store = store;
    this.config = config;
    this.clock = clock;
    installWebRuntimeSteps(store, { now: clock.now(), byok: players?.byok?.enabled === true, previews: !!previews });
    this.application = new WebProviderApplication(
      store,
      clock,
      { ...config, mode: 'provider-local' },
      undefined,
      players,
      undefined,
      true,
    );
    if (previews) {
      this.application.characterAdmin.enablePreviews(new WebCharacterPreviews(store, clock));
      // The admin speech path the runner was given (the runner drives its recovery).
      if (previews.speech) this.application.characterAdmin.enableSpeech(previews.speech);
      if (previews.direction) this.application.characterAdmin.enableDirection(previews.direction);
      if (previews.tidy) this.application.cocreation.enableTidy(previews.tidy);
      if (previews.cardTidy) this.application.cocreation.enableCardTidy(previews.cardTidy);
      if (previews.wordingGen) this.application.cocreation.enableWordingGen(previews.wordingGen);
      this.previews = new WebCharacterPreviewExecutor(previews);
    }
    // The runner opens a player's key through the application's key store (the only holder of sealed keys).
    runner.useByok(this.application.byok);
    this.identity = this.application.identity;
    this.admission = this.application.admission;
    this.publisher = this.application.publisher;
    this.executor = new WebProviderExecutor(store, clock, runner);
    this.inviteAdmin = this.application.inviteAdmin;
    this.inviteActions = this.application.inviteActions;
    this.server = createServer(
      { ...(network ? { cert: network.cert, key: network.key } : localTls(store.root)), maxHeaderSize: 8192 },
      (req, res) => {
        void this.handle(req, res);
      },
    );
  }

  async listen() {
    for (let attempt = 0; ; attempt++) {
      try {
        this.executor.start();
        break;
      } catch (error) {
        if (
          !(error instanceof DomainError) ||
          error.code !== 'WEB_COORDINATOR_BUSY' ||
          attempt >= 128 ||
          (await this.portOccupied())
        )
          throw error;
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      }
    }
    try {
      await new Promise<void>((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.config.port, this.host, () => {
          this.server.off('error', reject);
          resolve();
        });
      });
      this.deletionTimer = setInterval(() => {
        if (!this.deletionTask)
          this.deletionTask = this.application.characterDeletion
            .sweep()
            .then(
              () => {
                this.deletionError = null;
              },
              (error) => {
                this.deletionError = error instanceof DomainError ? error.code : 'CHARACTER_DELETION_FAILED';
              },
            )
            .finally(() => {
              this.deletionTask = null;
            });
      }, 1000);
      this.deletionTimer.unref();
      // A scheduled broadcast is started and delivered by the server's own timer, with no other request.
      this.broadcastTimer = setInterval(() => this.kickBroadcast(), 1000);
      this.broadcastTimer.unref();
      this.turnTimer = setInterval(() => {
        try {
          this.application.turns.pass();
        } catch (error) {
          console.error(
            JSON.stringify({ event: 'web_turn_pass_failed', code: (error as { code?: string }).code ?? 'ERROR' }),
          );
        }
      }, 250);
      this.turnTimer.unref();
      if (this.previews) {
        this.previewTimer = setInterval(() => this.previews!.kick(), 1000);
        this.previewTimer.unref();
      }
    } catch (error) {
      this.executor.stop();
      throw error;
    }
  }

  /** One pass of 广播 (start what is due, deliver a few batches). Never two at once. */
  private kickBroadcast() {
    if (this.broadcastTask) return;
    this.broadcastTask = this.application.broadcast
      .pass()
      .then(
        () => undefined,
        (error) => {
          console.error(
            JSON.stringify({ event: 'web_broadcast_pass_failed', code: (error as { code?: string }).code ?? 'ERROR' }),
          );
        },
      )
      .finally(() => {
        this.broadcastTask = null;
      });
  }

  private portOccupied() {
    return new Promise<boolean>((resolveProbe) => {
      const socket = connect(this.config.port, this.host);
      const done = (occupied: boolean) => {
        socket.destroy();
        resolveProbe(occupied);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(200, () => done(false));
    });
  }

  async close() {
    if (this.deletionTimer) clearInterval(this.deletionTimer);
    if (this.broadcastTimer) clearInterval(this.broadcastTimer);
    if (this.turnTimer) clearInterval(this.turnTimer);
    await this.broadcastTask;
    await this.deletionTask;
    if (this.previewTimer) clearInterval(this.previewTimer);
    await this.previews?.close();
    this.executor.stop();
    for (const stream of this.activeStreams) stream.end();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.executor.close();
  }

  private cookie(req: IncomingMessage, name = this.config.cookieName): string | undefined {
    const raw = req.headers.cookie;
    if (raw === undefined) return undefined;
    ensure(raw.length <= 4096 && !/[\r\n]/.test(raw), 'INVALID_REQUEST');
    const found = raw
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${name}=`));
    ensure(found.length <= 1, 'INVALID_REQUEST');
    return found[0]?.slice(name.length + 1);
  }

  private setCookie(res: ServerResponse, token: string, durable = false) {
    res.setHeader(
      'Set-Cookie',
      `${this.config.cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax${
        durable ? `; Max-Age=${WEB_IDENTITY_LIMITS.inviteCookieMaxAgeSeconds}` : ''
      }`,
    );
  }

  private authorizeWrite(req: IncomingMessage) {
    const token = this.cookie(req),
      origin = req.headers.origin,
      csrf = req.headers['x-csrf-token'];
    ensure(token, 'AUTH_REQUIRED');
    ensure(typeof origin === 'string' && typeof csrf === 'string', 'CSRF_INVALID');
    return { principal: this.identity.authorizeWrite(token, csrf, origin), token, csrf, origin };
  }

  private ipHash(req: IncomingMessage) {
    const client =
      this.host === '127.0.0.1'
        ? req.socket.remoteAddress === '127.0.0.1'
          ? '127.0.0.1'
          : null
        : privateIPv4(req.socket.remoteAddress);
    const hash = client === null ? null : peerIpHash(this.config.ipKey, 'web-local-ip-v1', client);
    ensure(hash, 'REGION_UNAVAILABLE');
    return hash;
  }

  private parseCursor(raw: string | null, principalId: string, conversationId?: string) {
    return this.application.parseCursor(raw, principalId, conversationId);
  }

  private json(res: ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { ...privateHeaders, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  private async body(req: IncomingMessage, maximum = 8192): Promise<Record<string, unknown>> {
    ensure(req.headers['content-type'] === 'application/json', 'INVALID_REQUEST');
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      ensure(size <= maximum, 'PAYLOAD_TOO_LARGE');
      chunks.push(bytes);
    }
    let data: unknown;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      ensure(false, 'INVALID_REQUEST');
    }
    ensure(data !== null && typeof data === 'object' && !Array.isArray(data), 'INVALID_REQUEST');
    return data as Record<string, unknown>;
  }

  private bootstrap(req: IncomingMessage, res: ServerResponse) {
    try {
      const result = this.application.bootstrap(this.cookie(req), this.ipHash(req));
      const token = this.cookie(req);
      if (result.issuedToken) this.setCookie(res, result.issuedToken);
      else if (result.durable && token) this.setCookie(res, token, true);
      this.json(res, 200, result.body);
    } catch (error) {
      if (
        error instanceof DomainError &&
        (error.code === 'GUEST_SESSION_EXPIRED' || error instanceof SessionClearedError)
      )
        res.setHeader('Set-Cookie', `${this.config.cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
      throw error;
    }
  }

  private operation(principal: Principal, operationId: string): WebProviderOperation {
    return this.application.operation(principal, operationId);
  }

  private events(principal: Principal, after: number, limit = 100) {
    return this.application.events(principal, after, limit);
  }

  private stream(req: IncomingMessage, res: ServerResponse, principal: Principal, token: string, after: number) {
    const active = this.streams.get(principal.principalId) ?? 0;
    ensure(active < 1 && this.activeStreams.size < 32, 'WEB_STREAM_LIMITED');
    this.streams.set(principal.principalId, active + 1);
    this.activeStreams.add(res);
    res.writeHead(200, {
      ...privateHeaders,
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let cursor = after,
      closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      this.activeStreams.delete(res);
      this.streams.set(principal.principalId, Math.max(0, (this.streams.get(principal.principalId) ?? 1) - 1));
      res.end();
    };
    const flush = () => {
      try {
        const current = this.identity.authenticate(token);
        ensure(current.principalId === principal.principalId, 'SESSION_EXPIRED');
        const page = this.events(current, cursor, 50);
        for (const event of page.events) {
          cursor = this.parseCursor(event.eventId, current.principalId);
          if (!res.write(`id: ${event.eventId}\ndata: ${JSON.stringify(event)}\n\n`)) {
            close();
            return;
          }
        }
        if (!page.events.length && !res.write(': heartbeat\n\n')) close();
      } catch {
        close();
      }
    };
    const timer = setInterval(flush, 250);
    timer.unref();
    req.on('close', close);
    flush();
  }

  private history(principal: Principal, conversationId: string, before: number | null) {
    return this.application.history(principal, conversationId, before);
  }

  /** Welcome clips are approved public catalog media; private chat audio is never served here. */
  private publicAudio(res: ServerResponse, mediaId: string) {
    const row =
      this.store.get<{ audio_bytes: Uint8Array; byte_length: number }>(
        `SELECT w.audio_bytes,w.byte_length
      FROM web_provider_welcome_assets w JOIN web_provider_voice_bindings v
        ON v.character_id=w.character_id AND v.voice_version=w.voice_version
      JOIN web_character_catalog c ON c.character_id=w.character_id WHERE w.media_id=?`,
        mediaId,
      ) ??
      // The clip of one line of a multi-line welcome, under the same catalog gate.
      (webWelcomeLinesInstalled(this.store)
        ? this.store.get<{ audio_bytes: Uint8Array; byte_length: number }>(
            `SELECT l.audio_bytes,l.byte_length FROM web_provider_welcome_lines l
          JOIN web_provider_voice_bindings v ON v.character_id=l.character_id AND v.voice_version=l.voice_version
          JOIN web_character_catalog c ON c.character_id=l.character_id WHERE l.media_id=?`,
            mediaId,
          )
        : undefined);
    ensure(row && row.audio_bytes.length === row.byte_length, 'NOT_FOUND');
    res.writeHead(200, {
      'Cache-Control': 'public, max-age=86400, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'audio/wav',
      'Content-Length': row.byte_length,
    });
    res.end(Buffer.from(row.audio_bytes));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    try {
      this.ipHash(req);
      ensure(req.headers.host === new URL(this.config.origin).host, 'ORIGIN_INVALID');
      ensure(
        typeof req.url === 'string' && req.url.length <= 2048 && req.url.startsWith('/') && !req.url.startsWith('//'),
        'INVALID_REQUEST',
      );
      const url = new URL(req.url, this.config.origin),
        path = url.pathname;
      if (req.method === 'GET' && path === '/health') {
        this.json(res, 200, {
          mode: 'provider-local',
          status: this.executor.lastError || this.deletionError ? 'degraded' : 'ok',
          workerError: this.executor.lastError,
          deletionError: this.deletionError,
        });
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (path === '/' || path === '/index.html')) {
        const modes = url.searchParams.getAll('mode');
        // The bare address serves the player directly (no 302 to ?mode=provider); the page treats "no mode" as the player.
        // Local demos remain available on the synthetic listener, not on the live service.
        ensure(
          modes.length <= 1 && (modes.length === 0 || ['provider', 'provider-admin'].includes(modes[0]!)),
          'NOT_FOUND',
        );
      }
      // A share link's page is the player's own page; the page reads the token from its address and asks the public route.
      if ((req.method === 'GET' || req.method === 'HEAD') && SHARE_PAGE.test(path) && !url.search) {
        req.url = '/';
        res.setHeader('Referrer-Policy', 'no-referrer');
      }
      if (serveLocalStatic(req, res, this.playerRoot)) return;
      // The two public share reads (no session, no cookie is read): the card, and the voice. Unknown, expired and purged
      // links answer identically (NOT_FOUND). Only the token is in the address.
      const shareRead = path.match(new RegExp(`^${API}/shares/([^/]{1,128})(/audio)?$`));
      if (req.method === 'GET' && shareRead) {
        const card = shareRead[2] ? null : this.application.shares.open(shareRead[1]!);
        if (shareRead[2]) {
          const bytes = await this.application.shares.audio(shareRead[1]!);
          ensure(bytes, 'NOT_FOUND');
          res.writeHead(200, { ...shareHeaders, 'Content-Type': 'audio/wav', 'Content-Length': bytes.length });
          res.end(Buffer.from(bytes));
          return;
        }
        ensure(card, 'NOT_FOUND');
        res.writeHead(200, { ...shareHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(card));
        return;
      }
      // The public catalog (the home cards before any session): no cookie is read or set, public card fields only.
      if (req.method === 'GET' && path === `${API}/catalog`) {
        res.writeHead(200, { ...shareHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(this.application.publicCatalog()));
        return;
      }
      const welcome = path.match(new RegExp(`^${API}/public-audio/([A-Za-z0-9_-]{1,128})$`));
      if (req.method === 'GET' && welcome) {
        this.publicAudio(res, welcome[1]!);
        return;
      }
      const image = path.match(new RegExp(`^${API}/public-image/([a-f0-9]{64})$`));
      if (req.method === 'GET' && image) {
        const found = await this.application.avatars.readPublic(image[1]!);
        res.writeHead(200, avatarHeaders(found.bytes.length));
        res.end(Buffer.from(found.bytes));
        return;
      }
      if (req.method === 'GET' && path === `${API}/admin/session`) {
        this.json(res, 200, this.inviteAdmin.session(this.cookie(req, `${this.config.cookieName}_admin`)));
        return;
      }
      if (
        req.method === 'POST' &&
        (path.startsWith(`${API}/invites/`) ||
          path.startsWith(`${API}/admin/`) ||
          path.startsWith(`${API}/cocreation/`) ||
          path.startsWith(`${API}/billing/`) ||
          path.startsWith(`${API}/account/`))
      ) {
        const localPath = `/api/web/local${path.slice(API.length)}`;
        const materialUpload = path.match(
          /^\/api\/web\/provider\/admin\/characters\/([A-Za-z0-9_-]{1,128})\/material-upload$/,
        );
        if (materialUpload)
          this.application.characterAdmin.authorizeMaterialUpload(
            {
              cookie: this.cookie(req, `${this.config.cookieName}_admin`),
              csrf: req.headers['x-csrf-token'],
              origin: req.headers.origin,
            },
            materialUpload[1]!,
          );
        const avatarUpload = path.match(
          /^\/api\/web\/provider\/admin\/characters\/([A-Za-z0-9_-]{1,128})\/avatar-upload$/,
        );
        if (avatarUpload)
          this.application.characterAdmin.authorizeAvatarUpload(
            {
              cookie: this.cookie(req, `${this.config.cookieName}_admin`),
              csrf: req.headers['x-csrf-token'],
              origin: req.headers.origin,
            },
            avatarUpload[1]!,
          );
        const characterWrite =
          /^\/api\/web\/provider\/admin\/(characters\/[A-Za-z0-9_-]{1,128}\/(save|review-start|run-start)|eval-sets\/save|cast\/(?:save|import-preview|merge-preview|import-file|memes-import-preview|memes-import)|profile-import\/(?:preview|apply)|characters\/[A-Za-z0-9_-]{1,128}\/(?:code-save|checklist-dismiss)|cocreation\/wordings\/import(?:-preview)?|cocreation\/card\/desk\/(?:save|write))$/.test(
            path,
          );
        // A run (up to 50 inputs of 4000 characters) and an eval set are larger than a profile save.
        const bulkWrite = /\/admin\/(characters\/[A-Za-z0-9_-]{1,128}\/run-start|eval-sets\/save)$/.test(path);
        if (characterWrite)
          this.inviteAdmin.authorize(
            this.cookie(req, `${this.config.cookieName}_admin`),
            req.headers['x-csrf-token'],
            req.headers.origin,
          );
        const input = {
          method: req.method,
          path: localPath,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          csrf: typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined,
          playerToken: this.cookie(req),
          adminCookie: this.cookie(req, `${this.config.cookieName}_admin`),
          trustedIpHash: this.ipHash(req),
          body: await this.body(
            req,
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
                      : /\/admin\/(?:cast\/(?:save|import-preview|merge-preview|import-file|memes-import-preview|memes-import)|profile-import\/(?:preview|apply))$/.test(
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
          (await routeWebPlayerAccounts(
            path.startsWith(`${API}/account/`) ? this.application.playerAccounts : null,
            input,
          )) ??
          (await routeWebFeedbackAdmin(this.application.feedbackAdmin, input)) ??
          routeWebAdminExport(this.application.exporter, input) ??
          (await routeWebAccountAdmin(
            this.inviteAdmin,
            input,
            this.application.characterAdmin,
            this.application.cocreation,
            this.application.chatReview,
            this.application.system,
            this.application.cast,
            this.application.ownerOps,
            this.application.broadcast,
          )) ??
          routeWebCocreation(this.application.cocreation, input) ??
          routeWebBilling(this.application.billing, input) ??
          routeWebInvite(this.inviteActions, input, this.inviteAdmin);
        // A route that queues work says so itself; the executor is woken now rather than at its next tick.
        if (result.queuesWork) this.kickBroadcast();
        if (result.issuedToken) this.setCookie(res, result.issuedToken, true);
        else if (result.clearPlayerCookie)
          res.setHeader('Set-Cookie', `${this.config.cookieName}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
        if (result.issuedAdminCookie)
          res.setHeader(
            'Set-Cookie',
            `${this.config.cookieName}_admin=${result.issuedAdminCookie}; Path=/; Secure; HttpOnly; SameSite=Lax`,
          );
        if (localPath === '/api/web/local/admin/logout')
          res.setHeader(
            'Set-Cookie',
            `${this.config.cookieName}_admin=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
          );
        this.json(res, result.status, result.body);
        return;
      }
      if (req.method === 'GET' && path === `${API}/account`) {
        this.json(
          res,
          200,
          this.application.playerAccounts?.info(this.cookie(req)) ?? { signupEnabled: false, signedIn: false },
        );
        return;
      }
      if (req.method === 'GET' && path === `${API}/bootstrap`) {
        this.bootstrap(req, res);
        return;
      }
      const send = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/operations$`));
      if (req.method === 'POST' && send) {
        ensure(characterId(send[1]!), 'NOT_FOUND');
        this.authorizeWrite(req);
        const body = await this.body(req);
        ensure(
          typeof body.requestId === 'string' &&
            typeof body.text === 'string' &&
            body.delivery === 'voice' &&
            Object.keys(body).sort().join(',') === 'delivery,requestId,text',
          'INVALID_REQUEST',
        );
        const ipHash = this.ipHash(req);
        const { principal, admitted } = this.store.transaction(() => {
          const { principal } = this.authorizeWrite(req);
          const admitted = this.admission.admit({
            principalId: principal.principalId,
            requestId: body.requestId as string,
            characterId: send[1]!,
            text: body.text as string,
            ipHash,
          });
          return { principal, admitted };
        });
        this.json(res, admitted.duplicate ? 200 : 202, {
          operation: this.operation(principal, admitted.operationId),
          duplicate: admitted.duplicate,
        });
        return;
      }
      // One bubble of a batch (the reply is one turn), where the turn is, and 👍 / 👎.
      const bubble = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/bubbles$`));
      if (req.method === 'POST' && bubble) {
        ensure(characterId(bubble[1]!), 'NOT_FOUND');
        this.authorizeWrite(req);
        const body = await this.body(req);
        ensure(
          typeof body.requestId === 'string' &&
            typeof body.text === 'string' &&
            (body.quoteMessageId === undefined || typeof body.quoteMessageId === 'string') &&
            Object.keys(body).every((key) => ['requestId', 'text', 'quoteMessageId'].includes(key)),
          'INVALID_REQUEST',
        );
        const ipHash = this.ipHash(req);
        const result = this.store.transaction(() =>
          this.application.turns.addBubble(this.authorizeWrite(req).principal, {
            requestId: body.requestId as string,
            characterId: bubble[1]!,
            text: body.text as string,
            quoteMessageId: (body.quoteMessageId as string | undefined) ?? null,
            ipHash,
          }),
        );
        this.json(res, result.duplicate ? 200 : 202, result);
        return;
      }
      // 重新开始: the player starts one chat over (see admission/web-chat-reset.ts).
      const restart = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/reset$`));
      if (req.method === 'POST' && restart) {
        ensure(characterId(restart[1]!), 'NOT_FOUND');
        this.authorizeWrite(req);
        const body = await this.body(req);
        ensure(typeof body.requestId === 'string' && Object.keys(body).join(',') === 'requestId', 'INVALID_REQUEST');
        const done = this.store.transaction(() => {
          const actor = this.authorizeWrite(req).principal;
          const result = this.application.chatReset.reset(
            { principalId: actor.principalId, characterId: restart[1]!, requestId: body.requestId as string },
            (operationId, principalId) => this.executor.cancel(operationId, principalId),
          );
          return { result, operation: this.operation(actor, result.operationId) };
        });
        this.json(res, done.result.duplicate ? 200 : 202, {
          operation: done.operation,
          reset: this.application.chatReset.view(restart[1]!, done.result),
          duplicate: done.result.duplicate,
        });
        return;
      }
      const turn = path.match(new RegExp(`^${API}/characters/([A-Za-z0-9_-]{1,128})/turn$`));
      if (req.method === 'GET' && turn) {
        ensure(characterId(turn[1]!), 'NOT_FOUND');
        const cookie = this.cookie(req);
        ensure(cookie, 'AUTH_REQUIRED');
        const current = this.identity.authenticate(cookie);
        this.json(res, 200, this.application.turns.view(current, turn[1]!));
        return;
      }
      if (req.method === 'POST' && path === `${API}/ratings`) {
        this.authorizeWrite(req);
        const body = await this.body(req);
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
        const rated = this.store.transaction(() => {
          const rater = this.authorizeWrite(req).principal;
          this.application.requireOpenConversation(rater, body.conversationId as string);
          return this.application.feedback.rate(rater, {
            requestId: body.requestId as string,
            conversationId: body.conversationId as string,
            messageId: body.messageId as string,
            rating: body.rating as 'up' | 'down' | 'none',
            ...(body.target === undefined ? {} : { target: body.target as 'voice' | 'content' }),
          });
        });
        this.json(res, 200, rated);
        return;
      }
      if (req.method === 'POST' && path === `${API}/shares`) {
        this.authorizeWrite(req);
        const body = await this.body(req);
        ensure(
          typeof body.requestId === 'string' &&
            typeof body.conversationId === 'string' &&
            typeof body.messageId === 'string' &&
            Object.keys(body).sort().join(',') === 'conversationId,messageId,requestId',
          'INVALID_REQUEST',
        );
        const made = this.store.transaction(() =>
          this.application.shares.create(this.authorizeWrite(req).principal, {
            requestId: body.requestId as string,
            conversationId: body.conversationId as string,
            messageId: body.messageId as string,
          }),
        );
        this.json(res, 200, { token: made.token, expiresAt: made.expiresAt });
        return;
      }
      const token = this.cookie(req);
      ensure(token, 'AUTH_REQUIRED');
      const principal = this.identity.authenticate(token);
      const byRequest = path.match(new RegExp(`^${API}/operations/by-request/([A-Za-z0-9_.-]{1,128})$`));
      if (req.method === 'GET' && byRequest) {
        const row = this.store.get<{ id: string }>(
          `SELECT id FROM web_operations
          WHERE principal_id=? AND world_id=? AND request_id=?`,
          principal.principalId,
          principal.world_id,
          byRequest[1]!,
        );
        ensure(row, 'NOT_FOUND');
        this.json(res, 200, this.operation(principal, row.id));
        return;
      }
      const operation = path.match(new RegExp(`^${API}/operations/([A-Za-z0-9_-]{1,128})$`));
      if (req.method === 'GET' && operation) {
        this.json(res, 200, this.operation(principal, operation[1]!));
        return;
      }
      const cancel = path.match(new RegExp(`^${API}/operations/([A-Za-z0-9_-]{1,128})/cancel$`));
      if (req.method === 'POST' && cancel) {
        this.authorizeWrite(req);
        await this.body(req);
        const result = this.store.transaction(() => {
          const current = this.authorizeWrite(req).principal;
          ensure(current.principalId === principal.principalId, 'NOT_FOUND');
          this.executor.cancel(cancel[1]!, current.principalId);
          return this.operation(current, cancel[1]!);
        });
        this.json(res, 200, result);
        return;
      }
      if (req.method === 'GET' && path === `${API}/sync`) {
        this.json(
          res,
          200,
          this.events(principal, this.parseCursor(url.searchParams.get('cursor'), principal.principalId)),
        );
        return;
      }
      if (req.method === 'GET' && path === `${API}/events`) {
        this.stream(
          req,
          res,
          principal,
          token,
          this.parseCursor(url.searchParams.get('cursor'), principal.principalId),
        );
        return;
      }
      const history = path.match(new RegExp(`^${API}/conversations/([A-Za-z0-9_-]{1,128})/history$`));
      if (req.method === 'GET' && history) {
        const raw = url.searchParams.get('before');
        const before = raw === null ? null : this.parseCursor(raw, principal.principalId, history[1]!);
        this.json(res, 200, this.history(principal, history[1]!, before));
        return;
      }
      const audio = path.match(
        new RegExp(
          `^${API}/conversations/([A-Za-z0-9_-]{1,128})/messages/([A-Za-z0-9_-]{1,128})/audio/([A-Za-z0-9_-]{1,128})$`,
        ),
      );
      if (req.method === 'GET' && audio) {
        requireWebContent(this.store, this.clock, principal.principalId, principal.world_id, 'read');
        // A broadcast's voice clip, read only by the player it was delivered to.
        const broadcast = broadcastAudio(
          this.store,
          { principalId: principal.principalId, worldId: principal.world_id, conversationId: audio[1]! },
          audio[2]!,
          audio[3]!,
        );
        if (broadcast) {
          res.writeHead(200, { ...privateHeaders, 'Content-Type': 'audio/wav', 'Content-Length': broadcast.length });
          res.end(broadcast);
          return;
        }
        this.application.requireOpenConversation(principal, audio[1]!);
        const row = this.store.get<{ character_id: string }>(
          `SELECT p.character_id FROM web_publication_items i
          JOIN web_publications p ON p.operation_id=i.operation_id WHERE i.message_id=? AND i.media_id=?
          AND p.principal_id=? AND p.player_id=? AND p.world_id=? AND p.conversation_id=?`,
          audio[2]!,
          audio[3]!,
          principal.principalId,
          principal.player_id,
          principal.world_id,
          audio[1]!,
        );
        ensure(row, 'NOT_FOUND');
        const bytes = this.publisher.readPublishedAudio(
          {
            principalId: principal.principalId,
            playerId: principal.player_id,
            worldId: principal.world_id,
            conversationId: audio[1]!,
            characterId: row.character_id,
          },
          audio[3]!,
        );
        res.writeHead(200, { ...privateHeaders, 'Content-Type': 'audio/wav', 'Content-Length': bytes.length });
        res.end(bytes);
        return;
      }
      const group = await routeWebGroups(this.application, {
        method: req.method,
        path,
        actor: principal,
        write: () => this.authorizeWrite(req).principal,
        body: () => this.body(req),
        ipHash: this.ipHash(req),
        // The timer of this server runs the turns and the sweeps.
        wake: async () => {},
      });
      if (group) {
        this.json(res, group.status, group.body);
        return;
      }
      ensure(false, 'NOT_FOUND');
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const failure = webProviderHTTPError(error);
      logRefusal(String(req.url ?? ''), failure.status, failure.body.error.code);
      this.json(res, failure.status, failure.body);
    }
  }
}
