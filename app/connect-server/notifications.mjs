import { createHmac } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { objectives, services } from '../public/conectar/config.js';

const escape = (value) => String(value ?? '').replace(/[<>&"']/g, (char) => ({
  '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;',
})[char]);

export function mailContent(lead) {
  const label = objectives[lead.contact_objective];
  const interests = JSON.parse(lead.interests).map((key) => services[key][0]).join(', ');
  const groups = {
    'Dados do contato': { Nome: lead.name, Empresa: lead.company, Segmento: lead.business_sector, 'E-mail': lead.email, Telefone: lead.phone },
    'Interesse comercial': { Objetivo: label, Soluções: interests, Necessidade: lead.message },
    Registro: { 'Data e hora': lead.created_at, Identificador: lead.id },
  };
  const whatsapp = 'https://wa.me/' + lead.phone.replace(/\D/g, '');
  const contact = 'mailto:' + encodeURIComponent(lead.email);
  const text = Object.entries(groups).map(([group, fields]) => group + '\n' + Object.entries(fields).map(([k, v]) => k + ': ' + (v || '—')).join('\n')).join('\n\n');
  const blocks = Object.entries(groups).map(([group, fields]) => '<h2 style="font-size:15px;color:#182f40">' + escape(group) + '</h2><dl style="margin:0 0 24px">' + Object.entries(fields)
    .map(([key, val]) => '<dt style="font-weight:700">' + escape(key) + '</dt><dd style="margin:0 0 8px;white-space:pre-wrap;overflow-wrap:anywhere">' + escape(val || '—') + '</dd>').join('') + '</dl>').join('');
  const html = '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:16px;background:#f8f7f4;color:#26343e;font:14px/1.5 Arial,sans-serif"><main style="max-width:620px;margin:auto;padding:20px;background:#fff;font:14px/1.5 Arial,sans-serif"><h1 style="font-size:21px;color:#182f40">Novo contato comercial</h1><p>Recebido pelo site da Selfcomp.</p>' + blocks + '<p><a style="color:#96390e" href="' + escape(whatsapp) + '">Conversar pelo WhatsApp</a> · <a style="color:#96390e" href="' + escape(contact) + '">Responder por e-mail</a></p></main></body></html>';
  return {
    subject: 'Novo contato Selfcomp - ' + String(lead.name).replace(/[\r\n]+/g, ' ').trim(),
    text: text + '\n\nWhatsApp: ' + whatsapp + '\nE-mail: ' + contact, html, replyTo: lead.email,
  };
}

export function smtpReady(env) {
  return ['CONNECT_SMTP_HOST', 'CONNECT_SMTP_USER', 'CONNECT_SMTP_PASS', 'CONNECT_MAIL_FROM', 'CONNECT_MAIL_TO'].every((key) => env[key]);
}

export function notificationWorker(store, directory, env = process.env) {
  const enabled = env.CONNECT_ENABLE_DELIVERY === 'true';
  const smtpConfigured = enabled && smtpReady(env);
  const port = Number(env.CONNECT_SMTP_PORT ?? '587');
  const smtp = smtpConfigured ? nodemailer.createTransport({
    host: env.CONNECT_SMTP_HOST, port, secure: port === 465, requireTLS: port !== 465,
    auth: { user: env.CONNECT_SMTP_USER, pass: env.CONNECT_SMTP_PASS },
    connectionTimeout: 6000, greetingTimeout: 6000, socketTimeout: 8500,
  }) : null;
  const webhook = enabled && env.CONNECT_WEBHOOK_SECRET && env.CONNECT_WEBHOOK_URL ? new URL(env.CONNECT_WEBHOOK_URL) : null;
  if (webhook && webhook.protocol !== 'https:') throw new Error('Webhook requer HTTPS.');
  let active;
  let requested = false;

  async function deliver(job) {
    const lead = await store.lead(job.lead_id);
    if (job.kind === 'email') {
      const mail = mailContent(lead);
      if (smtp) {
        await smtp.sendMail({ ...mail, from: env.CONNECT_MAIL_FROM, to: env.CONNECT_MAIL_TO });
        return 'enviado';
      }
      if (enabled) return 'erro';
      const outbox = join(directory, 'emails');
      await mkdir(outbox, { recursive: true, mode: 0o700 });
      const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
      const preview = await stream.sendMail({ ...mail, from: 'selfcomp@example.invalid', to: 'comercial@example.invalid' });
      await writeFile(join(outbox, lead.id + '.eml'), preview.message, { mode: 0o600 });
      return 'simulado';
    }

    if (!webhook) return 'erro';
    const timestamp = String(Date.now());
    const payload = JSON.stringify({ id: job.id, event: job.event.startsWith('u:') ? 'lead.updated' : job.event, lead: {
      id: lead.id, name: lead.name, email: lead.email, phone: lead.phone, company: lead.company,
      business_sector: lead.business_sector, contact_objective: lead.contact_objective,
      interests: JSON.parse(lead.interests), message: lead.message, source_cta: lead.source_cta, created_at: lead.created_at,
    } });
    const signature = createHmac('sha256', env.CONNECT_WEBHOOK_SECRET).update(timestamp + '.' + payload).digest('hex');
    const response = await fetch(webhook, {
      method: 'POST', body: payload, redirect: 'error', signal: AbortSignal.timeout(6000),
      headers: { 'Content-Type': 'application/json', 'X-Selfcomp-Signature': 'sha256=' + signature, 'X-Selfcomp-Timestamp': timestamp },
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Webhook recusou a notificação.');
    return 'enviado';
  }

  return function run() {
    if (active) {
      requested = true;
      return active;
    }
    active = (async () => {
      const report = { attempted: 0, failed: 0 };
      for (let batch = 0; batch < 4; batch++) {
        requested = false;
        for (const job of await store.pending()) {
          const lease = await store.claim(job);
          if (!lease) continue;
          let result;
          try { result = await deliver(job); } catch { result = 'erro'; }
          await store.mark(job, result, lease);
          report.attempted++;
          if (result === 'erro') report.failed++;
        }
        if (!requested) break;
      }
      return report;
    })().finally(() => { active = undefined; });
    return active;
  };
}
