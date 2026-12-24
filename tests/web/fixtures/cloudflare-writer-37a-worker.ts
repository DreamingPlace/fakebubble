import { WebIsolatedGenerationSession } from '../../../workers/web-cloudflare/generation.ts';
import { plainEnvelope, writerCheckEnvelope } from '../../text-fixtures.ts';
import { rpcOnly, syntheticService } from './worker-fixture.ts';

let calls: { plain: boolean; temperature: unknown }[] = [];
/** Never deployed: the real generation session with a fake transport. A v8 draft is a plain completion, the guard is a forced tool. */
class SyntheticWriterSession extends WebIsolatedGenerationSession {
  constructor() {
    super(
      { EXTERNAL_CALLS: 'true', DEEPSEEK_API_KEY: 'offline-only', FISH_API_KEY: 'offline-only' },
      async (_url, init) => {
        const body = JSON.parse(String(init!.body));
        calls.push({ plain: !body.tools, temperature: body.temperature });
        if (!body.tools) return Response.json(plainEnvelope('好呀'));
        return Response.json(writerCheckEnvelope(body.tools[0].function.parameters.properties));
      },
    );
  }
}
export class SyntheticWriterService extends syntheticService(() => new SyntheticWriterSession()) {
  reset() {
    calls = [];
  }
  stats() {
    return calls.map((call) => ({ ...call }));
  }
}
export default rpcOnly;
