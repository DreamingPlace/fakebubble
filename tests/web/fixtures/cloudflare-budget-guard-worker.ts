import { WebBudgetGuard } from '../../../apps/server/cloudflare/web-budget-guard.ts';
import type { WebBudgetStatusRPC, WebBudgetTopUpRPC } from '../../../apps/server/cloudflare/web-budget-client.ts';
export { WebBusinessObject, WebOperatorService } from '../../../workers/web-cloudflare/business.ts';

/**
 * Test entry (never deployed) for the business Worker's slot in the production topology. The object and the operator service are the
 * real ones; only `fetch` differs. It builds the budget guard exactly as the business object does, over the same kind of value:
 * `env.BUDGET`, a service binding to the real budget Worker entry, which is an RPC stub and not a plain object. Every answer is
 * HTTP 200 with the value or the error message, which is the text the owner console's error mapping reads.
 */
type Environment = { BUDGET: WebBudgetStatusRPC & WebBudgetTopUpRPC };
let guard: WebBudgetGuard | undefined;

export default {
  async fetch(request: Request, env: Environment) {
    guard ??= new WebBudgetGuard(env.BUDGET, { now: () => Date.now() });
    const { pathname } = new URL(request.url);
    try {
      if (pathname === '/budget/summary') return Response.json({ value: await guard.summary() });
      if (pathname === '/budget/topup') {
        const body = (await request.json()) as { requestId: string; provider: 'deepseek' | 'fish'; micros: number };
        return Response.json({ value: await guard.topUp(body.requestId, body.provider, body.micros) });
      }
      return new Response(null, { status: 404 });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) });
    }
  },
};
