import { exports } from 'cloudflare:workers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { TEST_SECRETS } from './secrets';

export const BASE = 'https://desk.example';
export const S = {
  mcp: TEST_SECRETS.MCP_TOKEN,
  face: TEST_SECRETS.FACE_TOKEN,
  ha: TEST_SECRETS.HA_READ_TOKEN,
  state: TEST_SECRETS.HA_STATE_TOKEN,
  family: TEST_SECRETS.FAMILY_FACE_TOKEN,
  desk01: JSON.parse(TEST_SECRETS.DEVICE_TOKENS)['desk-01'] as string,
  desk02: JSON.parse(TEST_SECRETS.DEVICE_TOKENS)['desk-02'] as string,
};
export const ALL_SECRETS = [S.mcp, S.face, S.ha, S.state, S.family, S.desk01, S.desk02];
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const uid = () => crypto.randomUUID();

export const workerFetch = (input: string | Request, init?: RequestInit) =>
  (exports as any).default.fetch(typeof input === 'string' ? (input.startsWith('http') ? input : BASE + input) : input, init) as Promise<Response>;

/** Raw JSON-RPC call to /mcp (stateless server: no initialize needed per call). */
export async function rpc(method: string, params: unknown, token: string | null = S.mcp, id: number = 1) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await workerFetch('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, text, headers: res.headers };
}
export async function tool(name: string, args: Record<string, unknown>) {
  const r = await rpc('tools/call', { name, arguments: args });
  if (r.status !== 200) throw new Error(`tools/call ${name}: HTTP ${r.status} ${r.text}`);
  return r.body.result.structuredContent as any;
}
export const event = (args: Record<string, unknown>) => tool('robot_event', { event_id: uid(), origin: 'phone', request_id: null, ...args });

/** Real MCP SDK client over the in-process Worker. */
export async function sdkClient(token = S.mcp) {
  const client = new Client({ name: 'vitest', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(BASE + '/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (url: string | URL | Request, init?: RequestInit) => workerFetch(new Request(url as any, init)),
  });
  await client.connect(transport);
  return client;
}

export interface Display { ws: WebSocket; bins: ArrayBuffer[]; msgs: any[]; next: (pred: (m: any) => boolean, ms?: number) => Promise<any>; closed: Promise<{ code: number; reason: string }>; send: (m: unknown) => void }

/** Open /display; optionally send hello. */
export async function openDisplay(hello: Record<string, unknown> | null = { type: 'hello', device_id: 'desk-01', role: 'esp32', token: S.desk01 }, headers: Record<string, string> = {}): Promise<Display> {
  const res = await workerFetch('/display', { headers: { upgrade: 'websocket', ...headers } });
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status}`);
  const ws = res.webSocket;
  ws.accept();
  const msgs: any[] = [];
  const waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  let closeResolve!: (v: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((r) => { closeResolve = r; });
  const bins: ArrayBuffer[] = []; // v1.16.0 binary audio frames
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') { const d: any = ev.data; if (d instanceof ArrayBuffer) bins.push(d.slice(0)); else void d.arrayBuffer().then((b: ArrayBuffer) => bins.push(b)); return; } // test client gets Blobs
    const m = JSON.parse(ev.data as string);
    msgs.push(m);
    for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  ws.addEventListener('close', (ev) => closeResolve({ code: ev.code, reason: ev.reason }));
  const next = (pred: (m: any) => boolean, ms = 3000) => {
    const found = msgs.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout waiting for message; got ' + JSON.stringify(msgs.map((x) => x.type)))), ms);
      waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  };
  const send = (m: unknown) => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  if (hello) send(hello);
  return { ws, bins, msgs, next, closed, send };
}
export const faceHello = (extra: Record<string, unknown> = {}) => ({ type: 'hello', device_id: 'browser-face', role: 'face', token: S.face, ...extra });
export const familyHello = (extra: Record<string, unknown> = {}) => ({ type: 'hello', device_id: 'family-face', role: 'face', token: S.family, fw: 'family-face-1.16.1', ...extra });
export const withTimeout = <T>(p: Promise<T>, ms = 3000) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

/** runInDurableObject with loose types (its generics recurse too deeply for tsc on RPC stubs). */
export async function inDesk<R>(fn: (instance: any, state: DurableObjectState) => R | Promise<R>): Promise<R> {
  const { runInDurableObject } = await import('cloudflare:test');
  const { env } = await import('cloudflare:workers');
  const ns: any = (env as any).DESK;
  return (runInDurableObject as any)(ns.get(ns.idFromName('desk')), fn);
}
