import { WorkerEntrypoint } from 'cloudflare:workers';
import { WebIsolatedGenerationSession } from '../../../workers/web-cloudflare/generation.ts';
import { plainEnvelope, writerCheckEnvelope } from '../../text-fixtures.ts';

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
export class SyntheticWriterService extends WorkerEntrypoint {
  open() {
    return new SyntheticWriterSession();
  }
  /** the single-call entries the business object uses for a reply, backed by the same synthetic session. */
  runText(job: Parameters<WebIsolatedGenerationSession['runText']>[0]) {
    return new SyntheticWriterSession().runText(job);
  }
  runSpeech(job: { wire: Parameters<WebIsolatedGenerationSession['speech']>[0]; callTimeoutMs: number }) {
    return new SyntheticWriterSession().speech(job.wire, async () => {}, job.callTimeoutMs);
  }
  reset() {
    calls = [];
  }
  stats() {
    return calls.map((call) => ({ ...call }));
  }
}
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
