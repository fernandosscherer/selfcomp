import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mysqlDatabase, sqliteDatabase } from './database.mjs';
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

export async function openLeadStore(path, settings = {}) {
  const mysql = Boolean(settings.mysql);
  const database = await (mysql ? mysqlDatabase(settings.mysql) : sqliteDatabase(path, schema));

  async function insert(query, table, row, ignoreDuplicate = false) {
    const fields = Object.keys(row);
    try {
      return await query.run('INSERT INTO ' + table + ' (' + fields.join(',') + ') VALUES (' + fields.map(() => '?').join(',') + ')', Object.values(row));
    } catch (error) {
      if (ignoreDuplicate && database.duplicate(error)) return 0;
      throw error;
    }
  }

  const setting = mysql ? 'setting' : 'key';
  let secret;
  try {
    secret = await database.query(async (query) => {
      await insert(query, 'app_settings', { [setting]: 'conversion_secret', value: randomBytes(32).toString('hex') }, true);
      return (await query.get('SELECT value FROM app_settings WHERE ' + setting + ' = ?', ['conversion_secret'])).value;
    });
  } catch (error) {
    await database.close();
    throw error;
  }
  const token = (id, session) => createHmac('sha256', secret).update(id + ':' + session).digest('hex');
  const outbox = (query, leadId, kind, name) => insert(query, 'outbox', {
    id: randomUUID(), lead_id: leadId, kind, event: name, retry_at: Date.now(),
  }, true);
  const event = (query, session, name, step = 0) => insert(query, 'events', {
    session_id: session, event: name, step, created_at: new Date().toISOString(),
  }, true);

  async function register(body) {
    const { sessionId, answers = {}, source = {}, privacyVersion, companyWebsite, updateToken, updateId } = body;
    const updating = updateToken !== undefined || updateId !== undefined;
    if (updating && (typeof updateToken !== 'string' || !/^[0-9a-f]{64}$/.test(updateToken) || typeof updateId !== 'string' || !/^[0-9a-f]{32}$/.test(updateId))) throw new RequestError(422);
    if (typeof sessionId !== 'string' || !uuidPattern.test(sessionId) || companyWebsite) throw new RequestError(422);
    if (privacyVersion !== (settings.privacyVersion ?? config.privacyVersion)) {
      const stored = await database.query((query) => query.get('SELECT id, privacy_notice_version FROM leads WHERE session_id = ?', [sessionId]));
      if (!updating && stored?.privacy_notice_version === privacyVersion) {
        return { id: stored.id, conversionToken: token(stored.id, sessionId), duplicate: true };
      }
      throw new RequestError(409);
    }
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
    if (!name || !company || !sector || !validEmail(email) || !phone || typeof objective !== 'string' || !Object.hasOwn(objectives, objective)
      || (objective === 'mensagem' && !initialMessage) || !interests.length || interests.some((key) => typeof key !== 'string' || !Object.hasOwn(services, key))) {
      await database.query((query) => event(query, sessionId, 'lead_error'));
      throw new RequestError(422);
    }

    return database.transaction(async (query) => {
      const now = new Date().toISOString();
      if (updating) {
        const existing = await query.get('SELECT id, session_id FROM leads WHERE session_id = ?' + database.lock, [sessionId]);
        if (!existing || !timingSafeEqual(Buffer.from(updateToken, 'hex'), Buffer.from(token(existing.id, sessionId), 'hex'))) throw new RequestError(404);
        const editEvent = 'u:' + updateId;
        const already = await query.get('SELECT id FROM outbox WHERE lead_id=? AND kind=? AND event=?', [existing.id, 'email', editEvent]);
        if (already) return { id: existing.id, conversionToken: token(existing.id, sessionId), duplicate: true };
        await query.run('UPDATE leads SET name=?, company=?, business_sector=?, email=?, phone=?, contact_objective=?, interests=?, message=?, updated_at=?, email_notification_status=? WHERE id=?', [name, company, sector, email, phone, objective, JSON.stringify(interests), [objective === 'mensagem' && initialMessage, details].filter(Boolean).join('\n\n'), now, 'pendente', existing.id]);
        await outbox(query, existing.id, 'email', editEvent);
        if (settings.webhook) await outbox(query, existing.id, 'webhook', editEvent);
        return { id: existing.id, conversionToken: token(existing.id, sessionId), duplicate: false };
      }
      const id = randomUUID();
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
      if (!await insert(query, 'leads', lead, true)) {
        const existing = await query.get('SELECT id FROM leads WHERE session_id = ?', [sessionId]);
        if (!existing) throw new Error('Registro concorrente não localizado.');
        return { id: existing.id, conversionToken: token(existing.id, sessionId), duplicate: true };
      }
      await outbox(query, id, 'email', 'lead.created');
      if (settings.webhook) await outbox(query, id, 'webhook', 'lead.created');
      await event(query, sessionId, 'lead_created');
      await event(query, sessionId, 'connect_completed');
      return { id, conversionToken: token(id, sessionId), duplicate: false };
    });
  }

  async function convert(body) {
    const { id, conversionToken, action } = body;
    if (typeof id !== 'string' || !uuidPattern.test(id) || typeof conversionToken !== 'string'
      || !/^[0-9a-f]{64}$/.test(conversionToken) || !['whatsapp', 'calendly'].includes(action)) throw new RequestError(422);
    return database.transaction(async (query) => {
      const lead = await query.get('SELECT session_id FROM leads WHERE id = ?' + database.lock, [id]);
      if (!lead || !timingSafeEqual(Buffer.from(conversionToken, 'hex'), Buffer.from(token(id, lead.session_id), 'hex'))) throw new RequestError(404);
      if (!await event(query, lead.session_id, action + '_clicked')) return;
      const now = new Date().toISOString();
      await query.run('UPDATE leads SET conversion_action=?, conversion_clicked_at=?, updated_at=? WHERE id=?', [action, now, now, id]);
      if (settings.webhook) await outbox(query, id, 'webhook', 'lead.' + action + '.clicked');
    });
  }

  async function record(body) {
    const { sessionId, type, step } = body;
    if (typeof sessionId !== 'string' || !uuidPattern.test(sessionId) || !['connect_started', 'step_completed', 'connect_restarted', 'lead_error'].includes(type)) throw new RequestError(422);
    if (type === 'step_completed' && (!Number.isInteger(step) || step < 1 || step > config.questionCount)) throw new RequestError(422);
    await database.query((query) => event(query, sessionId, type, type === 'step_completed' ? step : 0));
  }

  function pending() {
    return database.query((query) => query.all("SELECT * FROM outbox WHERE status='pendente' AND retry_at<=? ORDER BY retry_at,id LIMIT 8", [Date.now()]));
  }

  function claim(job) {
    const now = Date.now();
    const lease = now + 120_000;
    return database.query(async (query) => {
      const changed = await query.run("UPDATE outbox SET retry_at=? WHERE id=? AND status='pendente' AND attempts=? AND retry_at<=?", [lease, job.id, job.attempts, now]);
      return changed ? lease : 0;
    });
  }

  function mark(job, outcome, lease) {
    const attempts = job.attempts + 1;
    const state = outcome === 'erro' && attempts < 5 ? 'pendente' : outcome;
    return database.transaction(async (query) => {
      const changed = await query.run('UPDATE outbox SET status=?, attempts=?, retry_at=? WHERE id=? AND attempts=? AND retry_at=?',
        [state, attempts, Date.now() + 30_000 * 2 ** (attempts - 1), job.id, job.attempts, lease]);
      if (!changed) return;
      if (job.kind === 'email') await query.run('UPDATE leads SET email_notification_status=? WHERE id=?', [outcome, job.lead_id]);
      else if (job.event === 'lead.created') await query.run('UPDATE leads SET webhook_status=? WHERE id=?', [outcome, job.lead_id]);
    });
  }

  let closing;
  return {
    query: database.query, close: () => closing ??= database.close(),
    register, record, convert, pending, claim, mark,
    lead: (id) => database.query((query) => query.get('SELECT * FROM leads WHERE id = ?', [id])),
  };
}
