import { createServer } from 'node:http';
import { chmodSync, mkdirSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { config } from '../public/conectar/config.js';
import { openLeadStore, RequestError } from './leads.mjs';
import { notificationWorker, smtpReady } from './notifications.mjs';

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

export async function createConnectServer({ directory, env = {}, leadLimit = 20 } = {}) {
  const production = env.CONNECT_MODE === 'production';
  const driver = env.CONNECT_DB_DRIVER ?? (env.DB_NAME ? 'mysql' : 'sqlite');
  const dataRoot = resolve(directory ?? join(root, '.connect-data'));
  const siteRoot = resolve(root, 'dist');
  if (dataRoot === siteRoot || dataRoot.startsWith(siteRoot + sep)) throw new Error('Dados privados fora do diretório público.');
  if (!['mysql', 'sqlite'].includes(driver)) throw new Error('Banco não suportado.');
  const publicOrigins = (env.CONNECT_PUBLIC_ORIGINS || env.CONNECT_PUBLIC_ORIGIN || '').split(',').map((origin) => origin.trim()).filter(Boolean)
    .map((origin) => new URL(origin).origin);
  const privacy = production
    ? { version: env.CONNECT_PRIVACY_VERSION, url: env.CONNECT_PRIVACY_URL, preview: false }
    : { version: config.privacyVersion, url: '/conectar/privacidade.html', preview: true };
  if (production && (driver !== 'mysql' || !publicOrigins.length || publicOrigins.some((origin) => !origin.startsWith('https://'))
    || !/^[a-z\d._-]{1,80}$/i.test(privacy.version ?? '') || !privacy.url?.startsWith('https://')
    || env.CONNECT_ENABLE_DELIVERY !== 'true' || !smtpReady(env))) {
    throw new Error('Produção requer MySQL, origem HTTPS, política de privacidade e SMTP configurados.');
  }
  const privacyAddress = production ? new URL(privacy.url) : null;
  if (privacyAddress && (privacyAddress.username || privacyAddress.password || privacyAddress.pathname === '/conectar/privacidade.html' || privacy.version === config.privacyVersion)) {
    throw new Error('Informe a política e a versão definitivas de privacidade.');
  }
  const sqliteFile = join(dataRoot, 'leads.sqlite');
  if (driver === 'sqlite') mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  const hasWebhook = env.CONNECT_ENABLE_DELIVERY === 'true' && Boolean(env.CONNECT_WEBHOOK_URL && env.CONNECT_WEBHOOK_SECRET);
  const store = await openLeadStore(sqliteFile, { webhook: hasWebhook, mysql: driver === 'mysql' ? env : null, privacyVersion: privacy.version });
  if (driver === 'sqlite') chmodSync(sqliteFile, 0o600);
  let send;
  try {
    send = notificationWorker(store, dataRoot, env);
  } catch (error) {
    await store.close();
    throw error;
  }
  const rate = new Map();
  const interval = setInterval(() => {
    if (!production) void send().catch(() => {});
    const now = Date.now();
    for (const [key, bucket] of rate) if (bucket.until <= now) rate.delete(key);
  }, production ? 60_000 : 2000);
  interval.unref();

  function delivery() {
    if (production) void send().catch(() => process.stderr.write('Falha na fila de notificações do Selfcomp Connect.\n'));
  }

  function limit(req, res, category, maximum) {
    const peer = req.socket.remoteAddress;
    const proxyIP = env.CONNECT_TRUST_LOCAL_PROXY === 'true' && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)
      ? req.headers['x-real-ip'] : null;
    const key = category + ':' + (typeof proxyIP === 'string' && isIP(proxyIP) ? proxyIP : peer);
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
    if (!production) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    try {
      const address = new URL(req.url, 'http://localhost');
      if (address.pathname.startsWith('/api/')) {
        if (address.pathname === '/api/connect/config' && req.method === 'GET') {
          respond(res, 200, privacy);
          return;
        }
        if (req.method !== 'POST') throw new RequestError(405);
        const origin = req.headers.origin;
        if ((production && !origin) || (origin && !(publicOrigins.length ? publicOrigins.includes(origin) : origin === 'http://' + req.headers.host))) throw new RequestError(403);
        if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403);
        if (address.pathname === '/api/leads') {
          limit(req, res, 'leads', leadLimit);
          const result = await store.register(await bodyJSON(req));
          respond(res, result.duplicate ? 200 : 201, result);
          delivery();
          return;
        }
        if (address.pathname === '/api/leads/conversion') {
          limit(req, res, 'conversion', 60);
          await store.convert(await bodyJSON(req));
          respond(res, 204);
          delivery();
          return;
        }
        if (address.pathname === '/api/connect/events') {
          limit(req, res, 'events', 120);
          await store.record(await bodyJSON(req));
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
    void store.close().catch(() => {});
  });
  return { server, store, send };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const { server, send, store } = await createConnectServer({ directory: process.env.CONNECT_DATA_DIR, env: process.env });
  if (process.argv.includes('--drain-notifications')) {
    try {
      const { attempted, failed } = await send();
      process.stdout.write('Notificações processadas: ' + attempted + ', falhas: ' + failed + '.\n');
      if (failed) process.exitCode = 1;
    } finally {
      await store.close();
    }
  } else {
    const production = process.env.CONNECT_MODE === 'production';
    const port = Number(process.env.PORT ?? process.env.CONNECT_PORT ?? (production ? '3000' : '4329'));
    const address = process.env.CONNECT_HOST ?? (production ? '0.0.0.0' : '127.0.0.1');
    server.listen(port, address, () => process.stdout.write('Selfcomp Connect ouvindo na porta ' + port + '.\n'));
  }
}
