import { ensure } from '../../../packages/domain/errors.ts';
import type { GroupOwner, WebGroups } from './web-groups.ts';

const BASE = '/api/web/provider/groups';
const ACTION = new RegExp(`^${BASE}/([A-Za-z0-9-]{1,128})/(rename|delete|add-member|remove-member)$`);

/** What each HTTP transport lends the router: its own session, CSRF + Origin check and body reader. */
export interface GroupRequest {
  method: string | undefined;
  path: string;
  /** The signed-in player (the session is already checked). */
  actor: GroupOwner;
  /** Checks CSRF and Origin again and answers who is writing. */
  write: () => GroupOwner;
  body: () => Promise<Record<string, unknown>>;
}

/**
 * GET .../groups, POST .../groups, POST .../groups/:id/{rename,add-member,remove-member,delete}. Null = not a group route, or not
 * one for this player: the transport then answers what it answers for any unknown path, before a body or a CSRF header is looked at.
 */
export async function routeWebGroups(
  groups: WebGroups,
  request: GroupRequest,
): Promise<{ status: number; body: unknown } | null> {
  const { method, path, actor } = request;
  const action = ACTION.exec(path);
  if (path !== BASE && !action) return null;
  if (!groups.open(actor.principalId)) return null;
  if (method === 'GET' && !action) return { status: 200, body: groups.list(actor) };
  if (method !== 'POST') return null;
  request.write();
  const body = await request.body();
  const fields = (names: string) => ensure(Object.keys(body).sort().join(',') === names, 'INVALID_REQUEST');
  // The session is checked once more after the body arrived: it may have ended meanwhile.
  const writer = () => {
    const current = request.write();
    ensure(current.principalId === actor.principalId, 'NOT_FOUND');
    return current;
  };
  if (!action) {
    // Without a name the group gets the default one.
    fields(Object.hasOwn(body, 'name') ? 'characterIds,name,requestId' : 'characterIds,requestId');
    const made = groups.create(writer(), {
      requestId: body.requestId,
      name: body.name,
      characterIds: body.characterIds,
    });
    return { status: made.duplicate ? 200 : 201, body: { group: made.group } };
  }
  if (action[2] === 'rename') {
    fields('name');
    return { status: 200, body: groups.rename(writer(), action[1]!, body.name) };
  }
  if (action[2] === 'add-member' || action[2] === 'remove-member') {
    fields('characterId');
    const change = action[2] === 'add-member' ? 'addMember' : 'removeMember';
    return { status: 200, body: groups[change](writer(), action[1]!, body.characterId) };
  }
  fields('');
  return { status: 200, body: groups.delete(writer(), action[1]!) };
}
