import { afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { runInDurableObject, abortAllDurableObjects } from 'cloudflare:test';

// Each test starts from an empty desk: drop the pending watchdog alarm and stored state, then
// restart the object (closes its sockets). Otherwise a 45 s alarm keeps the runtime alive.
afterEach(async () => {
  const ns = (env as any).DESK as DurableObjectNamespace;
  const stub = ns.get(ns.idFromName('desk'));
  try { await runInDurableObject(stub, async (_i: unknown, state: DurableObjectState) => { await state.storage.deleteAlarm(); await state.storage.deleteAll(); }); } catch { /* not running */ }
  await abortAllDurableObjects();
});
