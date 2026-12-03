// Part 64: the 多轮预演 HTTP fixture with the owner's Claude test key set (the business object knows the column exists). Never shipped.
import { fixtureRehearsal } from './cloudflare-http-worker.ts';
fixtureRehearsal.on = true;
fixtureRehearsal.byok = true;
export * from './cloudflare-http-worker.ts';
export { default } from './cloudflare-http-worker.ts';
