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
import { createConnection } from 'mysql2/promise';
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
  const mysqlSocket = process.env.CONNECT_TEST_MYSQL_SOCKET;
  let mysql;
  let mysqlCleanup;
  if (mysqlSocket) {
    const admin = await createConnection({ socketPath: mysqlSocket, user: 'root' });
    const database = 'connect_test_' + randomUUID().replace(/-/g, '');
    await admin.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4');
    mysqlCleanup = async () => {
      try { await admin.query('DROP DATABASE ' + database); } finally { await admin.end(); }
    };
    mysql = { CONNECT_DB_DRIVER: 'mysql', CONNECT_DB_SOCKET: mysqlSocket, DB_USER: 'root', DB_PASSWORD: '', DB_NAME: database };
  }
  const app = await createConnectServer({ ...options, directory, env: { ...options?.env, ...mysql } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    await app.store.close();
    if (mysqlCleanup) await mysqlCleanup();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    ...app, directory, mysql,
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
  const lead = await store.lead(id);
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
  assert.equal((await store.lead(id)).conversion_action, 'calendly');
  const allEvents = await store.query((query) => query.all('SELECT * FROM events ORDER BY event'));
  assert.equal(allEvents.filter((row) => row.event === 'whatsapp_clicked').length, 1);
  assert.equal(allEvents.some((row) => row.event === 'meeting_scheduled'), false);
  assert.ok(!JSON.stringify(allEvents).includes(body.answers.email));
  await send();
  assert.equal((await store.lead(id)).email_notification_status, 'simulado');
  assert.deepEqual(await readdir(join(directory, 'emails')), [id + '.eml']);
  const email = await readFile(join(directory, 'emails', id + '.eml'), 'utf8');
  assert.ok(email.includes('Reply-To: ficticio@example.invalid'));
});

test('edição autenticada atualiza o mesmo contato e repetição não duplica notificações', async (t) => {
  const { post, store } = await start(t);
  const original = example();
  const created = await (await post('/api/leads', original)).json();
  const edit = { ...original, answers: { ...original.answers, name: 'Pessoa Corrigida' }, updateToken: created.conversionToken, updateId: randomUUID().replaceAll('-', '') };
  assert.equal((await post('/api/leads', { ...edit, updateToken: 'a'.repeat(64) })).status, 404);
  const first = await post('/api/leads', edit);
  const second = await post('/api/leads', edit);
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal((await first.json()).id, created.id);
  assert.equal((await second.json()).id, created.id);
  assert.equal((await store.lead(created.id)).name, 'Pessoa Corrigida');
  const jobs = await store.query((query) => query.all('SELECT event FROM outbox WHERE lead_id=?', [created.id]));
  assert.equal(jobs.length, 2);
});

test('validação, proteção contra spam, requisição externa e limite', async (t) => {
  const { post, store } = await start(t, { leadLimit: 4 });
  const body = example();
  assert.equal((await post('/api/leads', body, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await post('/api/leads', { ...body, companyWebsite: 'valor' })).status, 422);
  assert.equal((await post('/api/leads', { ...body, answers: { ...body.answers, email: 'x,outra@empresa.example' } })).status, 422);
  assert.equal((await post('/api/leads', { ...body, privacyVersion: 'outra' })).status, 409);
  assert.equal((await post('/api/leads', body, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('/api/leads', body)).status, 429);
  assert.equal(Number((await store.query((query) => query.get('SELECT COUNT(*) n FROM leads'))).n), 0);
});

test('persistência e falha da notificação preservam o lead e permitem nova tentativa', async (t) => {
  const { store, directory, send, post, mysql } = await start(t, { env: { CONNECT_ENABLE_DELIVERY: 'true' } });
  const body = example();
  body.answers.company = '<tag> & Empresa';
  const response = await post('/api/leads', body);
  assert.equal(response.status, 201);
  const { id, conversionToken } = await response.json();
  await send();
  assert.equal((await store.lead(id)).email_notification_status, 'erro');
  const job = await store.query((query) => query.get('SELECT status, attempts, retry_at FROM outbox WHERE lead_id=?', [id]));
  assert.equal(job.status, 'pendente');
  assert.equal(job.attempts, 1);
  assert.ok(job.retry_at > Date.now());
  const reopened = await openLeadStore(join(directory, 'leads.sqlite'), { mysql });
  try {
    assert.equal((await reopened.register(body)).conversionToken, conversionToken);
    const html = mailContent(await reopened.lead(id)).html;
    assert.ok(html.includes('&lt;tag&gt; &amp; Empresa'));
    assert.ok(!html.includes('<tag>'));
  } finally {
    await reopened.close();
  }
});

test('uma notificação é reservada por apenas um processo', async (t) => {
  const { store, directory, post, mysql } = await start(t);
  const response = await post('/api/leads', example());
  assert.equal(response.status, 201);
  const other = await openLeadStore(join(directory, 'leads.sqlite'), { mysql });
  try {
    const job = (await other.pending())[0];
    assert.ok(await store.claim(job));
    assert.equal(await other.claim(job), 0);
    assert.equal((await other.pending()).length, 0);
  } finally {
    await other.close();
  }
});

test('modo de produção exige política publicada, SMTP e MySQL', async () => {
  await assert.rejects(createConnectServer({ env: { CONNECT_MODE: 'production' } }), /Produção requer MySQL/);
});

test('API em modo de produção aplica a política e as origens configuradas', { skip: !process.env.CONNECT_TEST_MYSQL_SOCKET }, async (t) => {
  const { post, server, store } = await start(t, { env: {
    CONNECT_MODE: 'production', CONNECT_PUBLIC_ORIGINS: 'https://staging.example.invalid,https://www.staging.example.invalid',
    CONNECT_PRIVACY_VERSION: 'policy-test-v1', CONNECT_PRIVACY_URL: 'https://staging.example.invalid/privacidade/',
    CONNECT_ENABLE_DELIVERY: 'true', CONNECT_SMTP_HOST: '127.0.0.1', CONNECT_SMTP_PORT: '1',
    CONNECT_SMTP_USER: 'teste', CONNECT_SMTP_PASS: 'ficticio', CONNECT_MAIL_FROM: 'de@example.invalid', CONNECT_MAIL_TO: 'para@example.invalid',
  } });
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/connect/config');
  assert.equal(response.headers.get('x-robots-tag'), null);
  assert.deepEqual(await response.json(), { version: 'policy-test-v1', url: 'https://staging.example.invalid/privacidade/', preview: false });
  const body = { ...example(), privacyVersion: 'policy-test-v1' };
  assert.equal((await post('/api/leads', body)).status, 403);
  assert.equal((await post('/api/leads', body, { Origin: 'https://other.example.invalid' })).status, 403);
  assert.equal((await post('/api/leads', { ...body, privacyVersion: config.privacyVersion }, { Origin: 'https://staging.example.invalid' })).status, 409);
  const lead = await post('/api/leads', body, { Origin: 'https://www.staging.example.invalid' });
  assert.equal(lead.status, 201);
  const { id } = await lead.json();
  assert.equal((await store.lead(id)).privacy_notice_version, 'policy-test-v1');
  const duplicate = await post('/api/leads', body, { Origin: 'https://staging.example.invalid' });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).id, id);
});

test('mudança da política preserva um registro já confirmado e pede nova confirmação de sessões inéditas', async (t) => {
  const { directory, mysql, post } = await start(t);
  const body = example();
  const earlier = await post('/api/leads', body);
  assert.equal(earlier.status, 201);
  const { id } = await earlier.json();
  const rotated = await openLeadStore(join(directory, 'leads.sqlite'), { mysql, privacyVersion: 'nova-v2' });
  try {
    assert.equal((await rotated.register(body)).id, id);
    await assert.rejects(rotated.register(example()), (error) => error.status === 409);
    assert.equal((await rotated.register({ ...example(), privacyVersion: 'nova-v2' })).duplicate, false);
  } finally {
    await rotated.close();
  }
});
