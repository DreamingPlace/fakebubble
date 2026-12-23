import { ensure } from '../../../packages/domain/errors.ts';
import type { TurnActor, WebTurns } from '../turns/web-turns.ts';
import type { WebGroups } from './web-groups.ts';

const BASE = '/api/web/provider/groups';
const ACTION = new RegExp(`^${BASE}/([A-Za-z0-9-]{1,128})/(rename|delete|add-member|remove-member|bubbles|turn)$`);

/** What each HTTP transport lends the router: its own session, CSRF + Origin check, body reader, trusted address hash and executor. */
export interface GroupRequest {
  method: string | undefined;
  path: string;
  /** The signed-in player (the session is already checked). */
  actor: TurnActor;
  /** Checks CSRF and Origin again and answers who is writing. */
  write: () => TurnActor;
  body: () => Promise<Record<string, unknown>>;
  ipHash: string;
  /** Makes sure the executor runs: it closes the turns and erases the voice of a deleted group. */
  wake: () => Promise<unknown>;
}

/**
 * GET .../groups, POST .../groups, POST .../groups/:id/{rename,add-member,remove-member,delete,bubbles}, GET .../groups/:id/turn.
 * What was said is read through the ordinary conversation routes (the conversation id is the group's id). Null = not a group route,
 * or not one for this player: the transport then answers what it answers for any unknown path, before a body or a CSRF header is
 * looked at.
 */
export async function routeWebGroups(
  { groups, turns }: { groups: WebGroups; turns: WebTurns },
  request: GroupRequest,
): Promise<{ status: number; body: unknown } | null> {
  const { method, path, actor } = request;
  const [, groupId, action] = ACTION.exec(path) ?? [];
  if (path !== BASE && !groupId) return null;
  if (!groups.open(actor.principalId)) return null;
  if (method === 'GET' && !groupId) return { status: 200, body: groups.list(actor) };
  if (method === 'GET' && groupId && action === 'turn') return { status: 200, body: turns.viewGroup(actor, groupId) };
  if (method !== 'POST' || action === 'turn') return null;
  request.write();
  const body = await request.body();
  const fields = (names: string, optional: readonly string[] = []) =>
    ensure(
      Object.keys(body)
        .filter((key) => !optional.includes(key))
        .sort()
        .join(',') === names,
      'INVALID_REQUEST',
    );
  // The session is checked once more after the body arrived: it may have ended meanwhile.
  const writer = () => {
    const current = request.write();
    ensure(current.principalId === actor.principalId, 'NOT_FOUND');
    return current;
  };
  if (!groupId) {
    // Without a name the group gets the default one.
    fields('characterIds,requestId', ['name']);
    const made = groups.create(writer(), {
      requestId: body.requestId,
      name: body.name,
      characterIds: body.characterIds,
    });
    return { status: made.duplicate ? 200 : 201, body: { group: made.group } };
  }
  if (action === 'rename') {
    fields('name');
    return { status: 200, body: groups.rename(writer(), groupId, body.name) };
  }
  if (action === 'bubbles') {
    fields('requestId,text', ['mentions', 'quoteMessageId']);
    const { requestId, text, mentions, quoteMessageId } = body;
    ensure(
      typeof requestId === 'string' &&
        typeof text === 'string' &&
        (quoteMessageId === undefined || typeof quoteMessageId === 'string') &&
        (mentions === undefined || (Array.isArray(mentions) && mentions.every((id) => typeof id === 'string'))),
      'INVALID_REQUEST',
    );
    await request.wake();
    const sent = turns.addGroupBubble(writer(), {
      requestId,
      groupId,
      text,
      quoteMessageId: quoteMessageId ?? null,
      mentions: mentions ?? [],
      ipHash: request.ipHash,
    });
    await request.wake();
    return { status: sent.duplicate ? 200 : 202, body: sent };
  }
  if (action === 'add-member' || action === 'remove-member') {
    fields('characterId');
    const change = action === 'add-member' ? 'addMember' : 'removeMember';
    return { status: 200, body: groups[change](writer(), groupId, body.characterId) };
  }
  fields('');
  const deleted = groups.delete(writer(), groupId);
  // The voice objects are erased by the sweep the executor's alarm runs.
  await request.wake();
  return { status: 200, body: deleted };
}
