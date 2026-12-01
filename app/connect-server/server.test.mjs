import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { config, maskPhone, normalizePhone, validEmail } from '../public/conectar/config.js';
import { createConnectServer } from './server.mjs';
import { openLeadStore } from './leads.mjs';
import { mailContent } from './notifications.mjs';

function example() {
  return {
    sessionId: randomUUID(), privacyVersion: config.privacyVersion, companyWebsite: '',
    answers: {
      name: 'Pessoa Fictícia', company: 'Empresa & Cia', sector: 'Investimentos', email: 'ficticio@example.invalid',
      phone: '(51) 99999-0102', objective: 'mensagem', initialMessage: 'Mensagem inicial.',
      interests: ['automacao', 'sites'], details: 'Texto complementar.',
    },
    source: { source_page: '/', source_cta: 'hero', utm_campaign: 'campanha-ficticia', referrer: 'https://site.example/origem?segredo=123' },
  };
}

async function start(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'selfcomp-connect-test-'));
  const app = createConnectServer({ directory, ...options });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  return {
    ...app, directory,
    post: (route, input, headers = {}) => fetch('http://127.0.0.1:' + app.server.address().port + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input),
    }),
  };
}

test('formata e normaliza telefones nacionais e preserva internacionais', () => {
  assert.equal(maskPhone('51999990102'), '(51) 99999-0102');
  assert.equal(maskPhone('5133330102'), '(51) 3333-0102');
  assert.equal(normalizePhone('(51) 99999-0102'), '+5551999990102');
  assert.equal(normalizePhone('+55 (51) 3333-0102'), '+555133330102');
  assert.equal(normalizePhone('+1 202 555 0102'), '+12025550102');
  assert.equal(normalizePhone('+'), null);
  assert.equal(normalizePhone('abc51 99999-0102'), null);
  assert.equal(validEmail('pessoa..teste@example.invalid'), false);
  assert.equal(validEmail('pessoa@-example.invalid'), false);
  assert.equal(validEmail('pessoa+teste@example.invalid'), true);
});

test('registro transacional, repetição e conversão com identificador seguro', async (t) => {
  const { post, store, directory, send } = await start(t);
  const body = example();
  await post('/api/connect/events', { type: 'connect_started', sessionId: body.sessionId, email: body.answers.email });
  const responses = await Promise.all(Array.from({ length: 4 }, () => post('/api/leads', body)));
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 200, 201]);
  const created = await Promise.all(responses.map((r) => r.json()));
  const { id, conversionToken } = created[0];
  assert.ok(created.every((entry) => entry.id === id && entry.conversionToken === conversionToken));
  const lead = store.lead(id);
  assert.equal(lead.status, 'Novo');
  assert.equal(lead.phone, '+5551999990102');
  assert.equal(lead.referrer, 'https://site.example');
  assert.equal(lead.source_cta, 'hero');
  assert.equal(lead.utm_campaign, 'campanha-ficticia');
  assert.equal(lead.message, 'Mensagem inicial.\n\nTexto complementar.');
  assert.equal(lead.privacy_notice_version, config.privacyVersion);
  assert.equal(lead.conversion_action, null);
  assert.equal((await post('/api/leads/conversion', { id, conversionToken: 'a'.repeat(64), action: 'calendly' })).status, 404);
  for (const action of ['whatsapp', 'whatsapp', 'calendly']) {
    assert.equal((await post('/api/leads/conversion', { id, conversionToken, action })).status, 204);
  }
  assert.equal(store.lead(id).conversion_action, 'calendly');
  const allEvents = store.db.prepare('SELECT * FROM events ORDER BY event').all();
  assert.equal(allEvents.filter((row) => row.event === 'whatsapp_clicked').length, 1);
  assert.equal(allEvents.some((row) => row.event === 'meeting_scheduled'), false);
  assert.ok(!JSON.stringify(allEvents).includes(body.answers.email));
  await send();
  assert.equal(store.lead(id).email_notification_status, 'simulado');
  assert.deepEqual(await readdir(join(directory, 'emails')), [id + '.eml']);
  const email = await readFile(join(directory, 'emails', id + '.eml'), 'utf8');
  assert.ok(email.includes('Reply-To: ficticio@example.invalid'));
});

test('validação, proteção contra spam, requisição externa e limite', async (t) => {
  const { post, store } = await start(t, { leadLimit: 4 });
  const body = example();
  assert.equal((await post('/api/leads', body, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await post('/api/leads', { ...body, companyWebsite: 'valor' })).status, 422);
  assert.equal((await post('/api/leads', { ...body, answers: { ...body.answers, email: 'x,outra@empresa.example' } })).status, 422);
  assert.equal((await post('/api/leads', { ...body, privacyVersion: 'outra' })).status, 422);
  assert.equal((await post('/api/leads', body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/leads', body)).status, 429);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM leads').get().n, 0);
});

test('persistência e falha da notificação preservam o lead e permitem nova tentativa', async (t) => {
  const { store, directory, send, post } = await start(t, { env: { CONNECT_ENABLE_DELIVERY: 'true' } });
  const body = example();
  body.answers.company = '<tag> & Empresa';
  const response = await post('/api/leads', body);
  assert.equal(response.status, 201);
  const { id, conversionToken } = await response.json();
  await send();
  assert.equal(store.lead(id).email_notification_status, 'erro');
  const job = store.db.prepare('SELECT status, attempts, retry_at FROM outbox WHERE lead_id=?').get(id);
  assert.equal(job.status, 'pendente');
  assert.equal(job.attempts, 1);
  assert.ok(job.retry_at > Date.now());
  const reopened = openLeadStore(join(directory, 'leads.sqlite'));
  try {
    assert.equal(reopened.register(body).conversionToken, conversionToken);
    const html = mailContent(reopened.lead(id)).html;
    assert.ok(html.includes('&lt;tag&gt; &amp; Empresa'));
    assert.ok(!html.includes('<tag>'));
  } finally {
    reopened.db.close();
  }
});

test('uma notificação é reservada por apenas um processo', async (t) => {
  const { store, directory, post } = await start(t);
  const response = await post('/api/leads', example());
  assert.equal(response.status, 201);
  const other = openLeadStore(join(directory, 'leads.sqlite'));
  try {
    const job = other.pending()[0];
    assert.equal(store.claim(job), true);
    assert.equal(other.claim(job), false);
    assert.equal(other.pending().length, 0);
  } finally {
    other.db.close();
  }
});
