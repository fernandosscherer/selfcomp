import { createServer } from 'node:http';
import { chmodSync, mkdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLeadStore, RequestError } from './leads.mjs';
import { notificationWorker } from './notifications.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

function respond(res, status, body = null) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body === null ? undefined : JSON.stringify(body));
}

async function bodyJSON(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new RequestError(415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 12_288) throw new RequestError(413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError(400);
  }
}

export function createConnectServer({ directory, env = {}, leadLimit = 20 } = {}) {
  const dataRoot = resolve(directory ?? join(root, '.connect-data'));
  const siteRoot = resolve(root, 'dist');
  if (dataRoot === siteRoot || dataRoot.startsWith(siteRoot + sep)) throw new Error('Dados privados fora do diretório público.');
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const sqliteFile = join(dataRoot, 'leads.sqlite');
  const hasWebhook = env.CONNECT_ENABLE_DELIVERY === 'true' && Boolean(env.CONNECT_WEBHOOK_URL && env.CONNECT_WEBHOOK_SECRET);
  const publicOrigin = env.CONNECT_PUBLIC_ORIGIN ? new URL(env.CONNECT_PUBLIC_ORIGIN).origin : null;
  const store = openLeadStore(sqliteFile, { webhook: hasWebhook });
  chmodSync(sqliteFile, 0o600);
  const send = notificationWorker(store, dataRoot, env);
  const rate = new Map();
  const interval = setInterval(() => {
    void send().catch(() => {});
    const now = Date.now();
    for (const [key, bucket] of rate) if (bucket.until <= now) rate.delete(key);
  }, 2000);
  interval.unref();

  function limit(req, res, category, maximum) {
    const key = category + ':' + req.socket.remoteAddress;
    const now = Date.now();
    const old = rate.get(key);
    const bucket = old && old.until > now ? old : { requests: 0, until: now + 60_000 };
    rate.set(key, bucket);
    if (++bucket.requests <= maximum) return;
    res.setHeader('Retry-After', Math.ceil((bucket.until - now) / 1000));
    throw new RequestError(429);
  }

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    try {
      const address = new URL(req.url, 'http://localhost');
      if (address.pathname.startsWith('/api/')) {
        if (req.method !== 'POST') throw new RequestError(405);
        const origin = req.headers.origin;
        if (origin && origin !== (publicOrigin ?? 'http://' + req.headers.host)) throw new RequestError(403);
        if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403);
        if (address.pathname === '/api/leads') {
          limit(req, res, 'leads', leadLimit);
          const result = store.register(await bodyJSON(req));
          respond(res, result.duplicate ? 200 : 201, result);
          return;
        }
        if (address.pathname === '/api/leads/conversion') {
          limit(req, res, 'conversion', 60);
          store.convert(await bodyJSON(req));
          respond(res, 204);
          return;
        }
        if (address.pathname === '/api/connect/events') {
          limit(req, res, 'events', 120);
          store.record(await bodyJSON(req));
          respond(res, 204);
          return;
        }
        throw new RequestError(404);
      }

      if (!['GET', 'HEAD'].includes(req.method)) throw new RequestError(405);
      const requested = decodeURIComponent(address.pathname);
      let file = resolve(siteRoot, '.' + requested);
      if (file !== siteRoot && !file.startsWith(siteRoot + sep)) throw new RequestError(404);
      let info = await stat(file).catch(() => null);
      if (info?.isDirectory()) {
        if (!requested.endsWith('/')) {
          res.writeHead(308, { Location: encodeURI(requested) + '/' + address.search });
          res.end();
          return;
        }
        file = join(file, 'index.html');
        info = await stat(file).catch(() => null);
      }
      if (!info?.isFile()) throw new RequestError(404);
      const content = await readFile(file);
      res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Content-Length': content.length, 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch (error) {
      const status = error instanceof RequestError ? error.status : error instanceof URIError ? 400 : 500;
      if (status === 500) process.stderr.write('Falha interna no Selfcomp Connect.\n');
      if (!res.headersSent) respond(res, status, { error: 'Não foi possível processar a solicitação.' });
      else res.end();
    }
  });
  server.requestTimeout = 15_000;
  server.on('close', () => {
    clearInterval(interval);
    store.db.close();
  });
  return { server, store, send };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const { server } = createConnectServer({ directory: process.env.CONNECT_DATA_DIR, env: process.env });
  const port = Number(process.env.CONNECT_PORT ?? '4329');
  server.listen(port, '127.0.0.1', () => process.stdout.write('Selfcomp Connect em http://127.0.0.1:' + port + '/conectar/\n'));
}
