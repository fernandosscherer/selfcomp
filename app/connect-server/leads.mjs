import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { attributionKeys, config, ctaSources, normalizePhone, objectives, services, validEmail } from '../public/conectar/config.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const schema = [
  'CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
  'CREATE TABLE IF NOT EXISTS leads (',
  'id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,',
  'name TEXT NOT NULL, company TEXT NOT NULL, business_sector TEXT NOT NULL, email TEXT NOT NULL,',
  'phone TEXT NOT NULL, contact_objective TEXT NOT NULL, interests TEXT NOT NULL, message TEXT NOT NULL,',
  'source_page TEXT NOT NULL, source_cta TEXT NOT NULL, referrer TEXT NOT NULL,',
  'utm_source TEXT NOT NULL, utm_medium TEXT NOT NULL, utm_campaign TEXT NOT NULL, utm_content TEXT NOT NULL, utm_term TEXT NOT NULL,',
  "status TEXT NOT NULL DEFAULT 'Novo', privacy_notice_version TEXT NOT NULL, privacy_notice_at TEXT NOT NULL,",
  "conversion_action TEXT, conversion_clicked_at TEXT, email_notification_status TEXT NOT NULL DEFAULT 'pendente',",
  "webhook_status TEXT NOT NULL DEFAULT 'desativado');",
  'CREATE TABLE IF NOT EXISTS events (session_id TEXT NOT NULL, event TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0,',
  'created_at TEXT NOT NULL, PRIMARY KEY (session_id, event, step));',
  'CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE, kind TEXT NOT NULL,',
  "event TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pendente', attempts INTEGER NOT NULL DEFAULT 0,",
  'retry_at INTEGER NOT NULL, UNIQUE(lead_id, kind, event));',
].join('\n');

export function clean(value, limit, multiline = false) {
  if (typeof value !== 'string') return '';
  const controls = multiline ? /[\x00-\x08\x0b-\x1f\x7f]/g : /[\x00-\x1f\x7f]/g;
  return value.replace(/\r\n/g, '\n').replace(controls, ' ').trim().slice(0, limit);
}

export class RequestError extends Error {
  constructor(status) {
    super('Não foi possível processar a solicitação.');
    this.status = status;
  }
}

function sourcePath(value) {
  const path = clean(value, 180);
  return /^\/(?:[a-z\d-]+\/?)*$/.test(path) ? path : '';
}

function referrerOrigin(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

export function openLeadStore(path, settings = {}) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  db.exec(schema);
  const statement = (sql) => db.prepare(sql);
  statement("INSERT OR IGNORE INTO app_settings VALUES ('conversion_secret', ?)").run(randomBytes(32).toString('hex'));
  const secret = statement("SELECT value FROM app_settings WHERE key='conversion_secret'").get().value;
  const getLead = statement('SELECT * FROM leads WHERE id = ?');
  const getBySession = statement('SELECT id FROM leads WHERE session_id = ?');
  const outbox = statement('INSERT OR IGNORE INTO outbox(id, lead_id, kind, event, retry_at) VALUES (?, ?, ?, ?, ?)');
  const eventStatement = statement('INSERT OR IGNORE INTO events VALUES (?, ?, ?, ?)');
  const event = (session, name, step = 0) => eventStatement.run(session, name, step, new Date().toISOString());
  const token = (id, session) => createHmac('sha256', secret).update(id + ':' + session).digest('hex');

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function register(body) {
    const { sessionId, answers = {}, source = {}, privacyVersion, companyWebsite } = body;
    if (!uuidPattern.test(sessionId ?? '') || companyWebsite || privacyVersion !== config.privacyVersion) throw new RequestError(422);
    if (!answers || typeof answers !== 'object' || !source || typeof source !== 'object') throw new RequestError(422);
    const name = clean(answers.name, 100);
    const company = clean(answers.company, 120);
    const sector = clean(answers.sector, 120);
    const email = clean(answers.email, 254).toLowerCase();
    const phone = normalizePhone(answers.phone);
    const initialMessage = clean(answers.initialMessage, 800, true);
    const details = clean(answers.details, 1200, true);
    const objective = answers.objective;
    const interests = Array.isArray(answers.interests) ? [...new Set(answers.interests)] : [];
    if (!name || !company || !sector || !validEmail(email) || !phone || (typeof objective !== 'string' || !Object.hasOwn(objectives, objective))
      || (objective === 'mensagem' && !initialMessage) || !interests.length || interests.some((key) => typeof key !== 'string' || !Object.hasOwn(services, key))) {
      event(sessionId, 'lead_error');
      throw new RequestError(422);
    }

    return transaction(() => {
      const existing = getBySession.get(sessionId);
      const id = existing?.id ?? randomUUID();
      if (existing) return { id, conversionToken: token(id, sessionId), duplicate: true };
      const now = new Date().toISOString();
      const lead = {
        id, session_id: sessionId, created_at: now, updated_at: now, name, company, business_sector: sector, email, phone,
        contact_objective: objective, interests: JSON.stringify(interests),
        message: [objective === 'mensagem' && initialMessage, details].filter(Boolean).join('\n\n'),
        source_page: sourcePath(source.source_page),
        source_cta: ctaSources.includes(source.source_cta) ? source.source_cta : 'direto',
        referrer: referrerOrigin(source.referrer),
        ...Object.fromEntries(attributionKeys.map((key) => [key, clean(source[key], 120)])),
        privacy_notice_version: privacyVersion, privacy_notice_at: now,
        webhook_status: settings.webhook ? 'pendente' : 'desativado',
      };
      const fields = Object.keys(lead);
      statement('INSERT INTO leads (' + fields.join(',') + ') VALUES (' + fields.map(() => '?').join(',') + ')').run(...Object.values(lead));
      outbox.run(randomUUID(), id, 'email', 'lead.created', Date.now());
      if (settings.webhook) outbox.run(randomUUID(), id, 'webhook', 'lead.created', Date.now());
      event(sessionId, 'lead_created');
      event(sessionId, 'connect_completed');
      return { id, conversionToken: token(id, sessionId), duplicate: false };
    });
  }

  function convert(body) {
    const { id, conversionToken, action } = body;
    if (!uuidPattern.test(id ?? '') || !/^[0-9a-f]{64}$/.test(conversionToken ?? '') || !['whatsapp', 'calendly'].includes(action)) throw new RequestError(422);
    const lead = getLead.get(id);
    if (!lead || !timingSafeEqual(Buffer.from(conversionToken, 'hex'), Buffer.from(token(id, lead.session_id), 'hex'))) throw new RequestError(404);
    transaction(() => {
      const result = event(lead.session_id, action + '_clicked');
      if (!result.changes) return;
      const now = new Date().toISOString();
      statement('UPDATE leads SET conversion_action=?, conversion_clicked_at=?, updated_at=? WHERE id=?').run(action, now, now, id);
      if (settings.webhook) outbox.run(randomUUID(), id, 'webhook', 'lead.' + action + '.clicked', Date.now());
    });
  }

  function record(body) {
    const { sessionId, type, step } = body;
    if (!uuidPattern.test(sessionId ?? '') || !['connect_started', 'step_completed', 'connect_restarted', 'lead_error'].includes(type)) throw new RequestError(422);
    if (type === 'step_completed' && (!Number.isInteger(step) || step < 1 || step > config.questionCount)) throw new RequestError(422);
    event(sessionId, type, type === 'step_completed' ? step : 0);
  }

  function pending() {
    return statement("SELECT * FROM outbox WHERE status='pendente' AND retry_at<=? ORDER BY retry_at LIMIT 8").all(Date.now());
  }

  function claim(job) {
    const now = Date.now();
    return Boolean(statement("UPDATE outbox SET retry_at=? WHERE id=? AND status='pendente' AND retry_at<=?")
      .run(now + 120_000, job.id, now).changes);
  }

  function mark(job, outcome) {
    const attempts = job.attempts + 1;
    const state = outcome === 'erro' && attempts < 5 ? 'pendente' : outcome;
    transaction(() => {
      statement('UPDATE outbox SET status=?, attempts=?, retry_at=? WHERE id=?').run(state, attempts, Date.now() + 30_000 * 2 ** (attempts - 1), job.id);
      if (job.kind === 'email') statement('UPDATE leads SET email_notification_status=? WHERE id=?').run(outcome, job.lead_id);
      else if (job.event === 'lead.created') statement('UPDATE leads SET webhook_status=? WHERE id=?').run(outcome, job.lead_id);
    });
  }

  return { db, register, record, convert, pending, claim, mark, lead: (id) => getLead.get(id) };
}
