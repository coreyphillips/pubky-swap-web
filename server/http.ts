import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { PublicError, type Mode, type Snapshot } from '../shared.js';

interface HttpOptions {
  port: number;
  docker: boolean;
  mode: Mode;
  webRoot: string;
  snapshot: () => Snapshot;
  action: (name: string, body: Record<string, unknown>) => Promise<unknown>;
}

const mime = new Map([
  ['.js', 'text/javascript'],
  ['.css', 'text/css'],
  ['.svg', 'image/svg+xml'],
  ['.woff2', 'font/woff2'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.wasm', 'application/wasm'],
]);

function loadAssets(root: string) {
  const assets = new Map<string, { type: string; bytes: Buffer }>();
  assets.set('/', { type: 'text/html; charset=utf-8', bytes: readFileSync(join(root, 'index.html')) });
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name === 'icon.svg') {
      assets.set('/icon.svg', { type: 'image/svg+xml', bytes: readFileSync(join(root, entry.name)) });
    }
    if (!entry.isDirectory() || entry.name !== 'assets') continue;
    const dir = join(root, 'assets');
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      const type = mime.get(extname(file.name));
      if (!type || !file.isFile()) continue;
      assets.set('/assets/' + file.name, { type, bytes: readFileSync(join(dir, file.name)) });
    }
  }
  return assets;
}

const bodyLimit = 64 * 1024;
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const mimeType = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (mimeType !== 'application/json') throw new PublicError('Expected application/json.', 415);
  if (Number(req.headers['content-length']) > bodyLimit) throw new PublicError('Request too large.', 413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) throw new PublicError('Request too large.', 413);
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new PublicError('Malformed JSON.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PublicError('Expected a JSON object.');
  }
  return value as Record<string, unknown>;
}

function secret() {
  return randomBytes(32).toString('base64url');
}

function matches(expected: string | undefined, actual: unknown): boolean {
  return (
    !!expected &&
    typeof actual === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(actual) &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(actual))
  );
}

function json(res: ServerResponse, status: number, data: unknown) {
  const body = JSON.stringify(data ?? { ok: true });
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

export async function startHttp(options: HttpOptions) {
  const assets = loadAssets(options.webRoot);
  const streams = new Set<ServerResponse>();
  const inFlight = new Set<Promise<unknown>>();
  const wallet = options.mode === 'wallet';
  let port = options.port;
  let login: string | undefined;
  let session: string | undefined;
  let stopping = false;

  function issueLink() {
    const base = 'http://127.0.0.1:' + port + '/';
    if (!wallet) return base;
    login = secret();
    session = undefined;
    for (const stream of streams) stream.end();
    streams.clear();
    return base + '#token=' + login;
  }

  function authorized(req: IncomingMessage) {
    const prefix = 'pubkyswap_' + port + '=';
    const cookie = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(prefix));
    return !wallet || matches(session, cookie?.slice(prefix.length));
  }

  function notify() {
    for (const stream of streams) {
      if (!stream.write('data: refresh\n\n')) stream.destroy();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self'",
        "connect-src 'self'",
        "img-src 'self' data:",
        "font-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ].join('; ')
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');

    if (stopping) throw new PublicError('Server stopping.', 503);
    const host = req.headers.host;
    if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) {
      throw new PublicError('Use the local server address.', 403);
    }
    const path = req.url?.split('?')[0] ?? '';
    const file = assets.get(path);
    if (file && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.bytes.length });
      return res.end(file.bytes);
    }

    const endpoint = /^\/api\/([a-zA-Z][a-zA-Z0-9_-]*)$/.exec(path)?.[1];
    if (!endpoint) throw new PublicError('Not found.', 404);
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    if (
      ((req.method === 'POST' || origin !== undefined) && origin !== 'http://' + host) ||
      (site && site !== 'same-origin' && site !== 'none')
    ) {
      throw new PublicError('Invalid request origin.', 403);
    }

    if (endpoint === 'session' && req.method === 'POST' && wallet) {
      const { token } = await readBody(req);
      if (!matches(login, token)) throw new PublicError('Invalid or used sign-in link.', 401);
      login = undefined;
      session = secret();
      res.setHeader('Set-Cookie', 'pubkyswap_' + port + '=' + session + '; Path=/api; HttpOnly; SameSite=Strict');
      return json(res, 200, { ok: true });
    }
    if (!authorized(req)) throw new PublicError('Sign in with the link from the server.', 401);
    if (endpoint === 'state' && req.method === 'GET') return json(res, 200, options.snapshot());
    if (endpoint === 'events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      res.write('data: refresh\n\n');
      streams.add(res);
      res.once('close', () => streams.delete(res));
      return;
    }
    if (req.method !== 'POST' || ['session', 'state', 'events'].includes(endpoint)) {
      throw new PublicError('Method not allowed.', 405);
    }
    const body = await readBody(req);
    if (!authorized(req)) throw new PublicError('Sign in again.', 401);
    if (stopping) throw new PublicError('Server stopping.', 503);
    const action = options.action(endpoint, body);
    inFlight.add(action);
    try {
      const result = await action;
      if (!res.destroyed) json(res, 200, result);
    } finally {
      inFlight.delete(action);
    }
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.destroyed) return;
      if (!req.complete) res.setHeader('Connection', 'close');
      if (error instanceof PublicError) return json(res, error.status, { error: error.message });
      json(res, 500, { error: 'Request failed. Check the connection and current status.' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, options.docker ? '0.0.0.0' : '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as { port: number }).port;

  const heartbeat = setInterval(() => {
    for (const stream of streams) {
      if (!stream.write(': connected\n\n')) stream.destroy();
    }
  }, 20_000).unref();

  async function close() {
    stopping = true;
    clearInterval(heartbeat);
    for (const stream of streams) stream.end();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.allSettled(inFlight);
  }

  return { url: issueLink(), issueLink, notify, close };
}
