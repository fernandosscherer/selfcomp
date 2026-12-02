import { attributionKeys, config, ctaSources, maskPhone, normalizePhone, objectives, segments, services, validEmail } from './config.js';

const $ = (selector) => document.querySelector(selector);
const localPrivacy = { version: config.privacyVersion, url: '/conectar/privacidade.html', preview: true };
const localHost = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);

async function loadPrivacy() {
  try {
    const response = await fetch('/api/connect/config', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
    if (response.ok) return await response.json();
  } catch { /* A etapa de confirmação permite tentar novamente. */ }
  return localHost ? localPrivacy : null;
}

let privacy = await loadPrivacy();
function updatePrivacyLink() {
  $('#privacy-preview').hidden = !privacy?.preview;
  $('#privacy-link').hidden = !privacy;
  if (privacy) $('#privacy-link').href = privacy.url;
}
updatePrivacyLink();
const chat = $('.chat');
const panel = $('#panel');
const messages = $('#messages');
const status = $('#status');
const back = $('#back');
const restart = $('#restart');
const dialog = $('#restart-dialog');
const progress = $('#progress');
const params = new URLSearchParams(location.search);
const storageKey = 'selfcomp-connect-draft-v1';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const referrer = document.referrer ? new URL(document.referrer) : null;
const objective = Object.hasOwn(objectives, params.get('objetivo')) ? params.get('objetivo') : '';
const interest = Object.hasOwn(services, params.get('interesse')) ? params.get('interesse') : '';
const source = {
  source_cta: ctaSources.includes(params.get('origem')) ? params.get('origem') : 'direto',
  source_page: referrer?.origin === location.origin ? referrer.pathname : params.get('origem') ? '/' : '',
  referrer: referrer?.origin ?? '',
  ...Object.fromEntries(attributionKeys.map((key) => [key, params.get(key)?.slice(0, 120) ?? ''])),
};

const firstName = (a) => a.name?.trim().split(/\s+/)[0] ?? '';
const interestName = (key) => services[key][0];
const steps = [
  {
    key: 'objective', label: 'Objetivo do contato',
    question: () => {
      if (interest === 'infraops') return 'Olá! Vi que você está interessado em melhorar a infraestrutura da sua empresa. Vamos conhecer um pouco mais sobre sua operação?';
      if (interest === 'atendimento') return 'Olá! Vamos entender como podemos ajudar sua empresa a melhorar o atendimento e organizar suas oportunidades comerciais?';
      return 'Olá! Seja bem-vindo à Selfcomp.\n\nComo podemos ajudar você hoje?';
    },
    value: (a) => {
      if (a.objective === 'mensagem') return a.initialMessage;
      if (a.objective === 'conhecer') return 'Interesse em um serviço';
      return objectives[a.objective];
    },
  },
  { key: 'name', label: 'Nome', placeholder: 'Digite seu nome...', autocomplete: 'name', limit: 100, question: () => 'Ótimo! Para começarmos, como podemos chamar você?' },
  { key: 'company', label: 'Empresa', placeholder: 'Digite o nome da sua empresa...', autocomplete: 'organization', limit: 120, quick: 'Sou profissional autônomo', question: (a) => 'Prazer, ' + firstName(a) + '!\n\nQual é o nome da sua empresa?' },
  { key: 'sector', label: 'Segmento', placeholder: 'Digite seu segmento de atividade...', limit: 120, question: () => 'Em qual segmento sua empresa atua?\n\nSelecione uma das opções abaixo ou escreva seu segmento.' },
  { key: 'interests', label: 'Soluções de interesse', question: (a) => 'Perfeito, ' + firstName(a) + '!\n\nAgora queremos entender o que você gostaria de melhorar na sua empresa.\n\nVocê pode selecionar mais de uma opção.', value: (a) => a.interests?.map(interestName).join('\n') },
  { key: 'details', label: 'Informações complementares', placeholder: 'Conte um pouco sobre sua necessidade...', limit: 1200, quick: 'Prefiro conversar sobre isso na reunião', question: () => 'Existe algum desafio específico na sua empresa que você gostaria de compartilhar?\n\nIsso pode nos ajudar a preparar melhor nosso atendimento.', value: (a) => a.details || 'Prefiro conversar sobre isso na reunião' },
  { key: 'email', label: 'E-mail', placeholder: 'nome@empresa.com.br', type: 'email', autocomplete: 'email', limit: 254, question: (a) => 'Estamos quase terminando, ' + firstName(a) + '!\n\nQual é o seu melhor e-mail para contato?' },
  { key: 'phone', label: 'Telefone', placeholder: '(00) 00000-0000', type: 'tel', autocomplete: 'tel', limit: 30, question: () => 'Qual é o seu número de WhatsApp ou telefone para contato?' },
];

function freshState() {
  const preset = objective && objective !== 'mensagem' ? objective : (interest ? 'conhecer' : '');
  return { sessionId: crypto.randomUUID(), source, index: preset ? 1 : 0, answers: { objective: preset, interests: interest ? [interest] : [] }, updated: Date.now() };
}

function restore() {
  let draft;
  try { draft = JSON.parse(sessionStorage.getItem(storageKey)); } catch { return freshState(); }
  if (!draft || Date.now() - draft.updated > config.draftLifetime || !draft.answers || !Number.isInteger(draft.index) || draft.index < 0 || draft.index > steps.length) return freshState();
  if (params.has('origem') && !draft.pendingSubmission && source.source_cta !== draft.source?.source_cta) {
    draft.source = source;
    if (interest && draft.index <= 4) draft.answers.interests = [...new Set([interest, ...draft.answers.interests])];
  }
  return draft;
}

let state = restore();
let editing = false;
let timer = null;
let expiry = null;
let writing = false;
let saving = false;
let writingObjective = false;

function scheduleExpiry() {
  clearTimeout(expiry);
  expiry = setTimeout(forgetDraft, Math.max(0, state.updated + config.draftLifetime - Date.now()));
}

function store(index = state.index, touch = true) {
  if (touch) state.updated = Date.now();
  scheduleExpiry();
  try { sessionStorage.setItem(storageKey, JSON.stringify({ ...state, index })); } catch { /* A conversa continua em memória. */ }
}

function forgetDraft() {
  clearTimeout(expiry);
  try { sessionStorage.removeItem(storageKey); } catch { /* O armazenamento pode estar indisponível. */ }
}

function node(tag, props = {}, children = []) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key in element) element[key] = value;
    else element.setAttribute(key, value);
  }
  element.append(...children);
  return element;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '/conectar/icons.svg#' + name);
  svg.append(use);
  return svg;
}

function button(label, className = 'button secondary', type = 'button') {
  return node('button', { type, className, textContent: label });
}

function bubble(text, visitor = false) {
  messages.append(node('div', { className: visitor ? 'bubble visitor' : 'bubble', 'aria-label': visitor ? 'Você' : $('#chat-title').textContent, textContent: text }));
}

let scrollFrame;
function scrollMessages() {
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => {
    messages.scrollTo({ top: messages.scrollHeight, behavior: reducedMotion.matches ? 'instant' : 'smooth' });
  });
}

function answerLabel(step) {
  return step.value ? step.value(state.answers) : state.answers[step.key];
}

function questionLabel(index) {
  return steps[index]?.question(state.answers) ?? ('Obrigado pelas informações, ' + firstName(state.answers) + '!\n\nConfira seus dados antes de continuarmos.');
}

function redraw() {
  messages.replaceChildren();
  if (state.index > 0) {
    for (let i = 0; i < state.index; i++) {
      if (i === 0 && !steps[0].value(state.answers)) continue;
      bubble(questionLabel(i));
      bubble(answerLabel(steps[i]) ?? '', true);
    }
  }
  bubble(questionLabel(state.index));
  controls();
  if (state.index === steps.length) showReview();
  else renderStep();
  scrollMessages();
}

function controls() {
  back.disabled = saving || state.pendingSubmission || (Boolean(state.lead) && !state.updating) || (state.index === 0 && !editing && !writing && !writingObjective);
  restart.disabled = saving || Boolean(state.pendingSubmission) || Boolean(state.lead);
  $('#progress-text').textContent = 'Etapa ' + Math.min(config.questionCount + 1, state.index + 1) + ' de ' + (config.questionCount + 1);
  progress.max = config.questionCount + 1;
  progress.value = Math.min(progress.max, state.index + 1);
  progress.setAttribute('aria-valuetext', 'Etapa ' + progress.value + ' de ' + progress.max);
}

function cancelTyping() {
  clearTimeout(timer);
  timer = null;
  writing = false;
  chat.removeAttribute('data-typing');
  panel.inert = false;
  status.textContent = 'Assistente virtual';
  messages.querySelector('.typing')?.remove();
}

function api(path, data, keepalive = false) {
  return fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data), keepalive, signal: keepalive ? undefined : AbortSignal.timeout(8000),
  });
}

function event(type, extra = {}) {
  void api('/api/connect/events', { sessionId: state.sessionId, type, ...extra }, true).catch(() => {});
}

function submitAnswer(value, label = value) {
  if (writing || saving) return;
  const current = steps[state.index];
  if (typeof value === 'object' && !Array.isArray(value)) Object.assign(state.answers, value);
  else state.answers[current.key] = value;
  const wasEditing = editing;
  const target = wasEditing ? steps.length : state.index + 1;
  event('step_completed', { step: state.index + 1 });
  editing = false;
  writingObjective = false;
  bubble(label, true);
  messages.focus({ preventScroll: true });
  panel.inert = true;
  chat.setAttribute('data-typing', '');
  status.textContent = 'Digitando...';
  writing = true;
  messages.append(node('div', { className: 'bubble typing', 'aria-hidden': 'true' }, [node('span'), node('span'), node('span')]));
  scrollMessages();

  // Drafts resume on the next question if the visitor reloads during typing.
  store(target);
  timer = setTimeout(() => {
    cancelTyping();
    state.index = target;
    store();
    if (wasEditing) {
      redraw();
      return;
    }
    controls();
    bubble(questionLabel(state.index));
    if (state.index === steps.length) showReview();
    else renderStep(true);
    scrollMessages();
  }, config.typingDelay);
  controls();
}

function answerObjective(key) {
  if (key === 'mensagem') {
    writingObjective = true;
    renderStep(true);
    controls();
    return;
  }
  submitAnswer({ objective: key, initialMessage: '' }, objectives[key]);
}

function feedback(message, field) {
  const error = panel.querySelector('.error');
  error.textContent = message;
  field?.setAttribute('aria-invalid', 'true');
  field?.focus({ preventScroll: true });
}

function textComposer(step, preset, receive, focus) {
  const isMessage = step.key === 'details' || writingObjective;
  const input = node(isMessage ? 'textarea' : 'input', {
    id: 'answer', 'aria-label': step.label, 'aria-describedby': 'answer-error',
    placeholder: step.placeholder ?? '', value: preset ?? '', maxLength: step.limit,
  });
  if (!isMessage) input.type = step.type ?? 'text';
  if (step.autocomplete) input.autocomplete = step.autocomplete;
  if (step.key === 'phone') input.inputMode = 'tel';
  const form = node('form', { className: 'compose', noValidate: true }, [input, button('Enviar', 'button primary', 'submit')]);
  input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid');
    panel.querySelector('.error').textContent = '';
    if (step.key === 'phone' && input.selectionStart === input.value.length) input.value = maskPhone(input.value);
  });
  input.addEventListener('keydown', (e) => {
    if (isMessage && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = input.value.trim();
    if (!value && step.key !== 'details') return feedback('Preencha este campo para continuar.', input);
    if (step.key === 'email' && !validEmail(value)) return feedback('Confira se o e-mail foi digitado corretamente.', input);
    if (step.key === 'phone' && !normalizePhone(value)) return feedback('Informe um telefone com DDD ou número internacional iniciado por + e código do país.', input);
    receive(step.key === 'name' ? value.replace(/\s+/g, ' ') : value);
  });
  panel.append(form);
  if (focus) input.focus({ preventScroll: true });
}

function quickOptions(values, choose, label) {
  const list = node('div', { className: 'options', role: 'group', 'aria-label': label });
  for (const [key, text] of values) {
    const choice = button(text, 'option');
    choice.addEventListener('click', () => choose(key));
    list.append(choice);
  }
  panel.append(list);
  return list;
}

function renderInterests() {
  const group = node('fieldset', {});
  group.append(node('legend', { textContent: 'Selecione uma ou mais soluções' }));
  const choices = node('div', { className: 'options' });
  for (const [key, [text, artwork]] of Object.entries(services)) {
    const input = node('input', { type: 'checkbox', value: key, checked: state.answers.interests.includes(key) });
    choices.append(node('label', { className: 'option' }, [input, icon(artwork), text]));
  }
  const next = button('Continuar', 'button primary');
  next.addEventListener('click', () => {
    const checked = [...choices.querySelectorAll('input:checked')].map((input) => input.value);
    if (!checked.length) return feedback('Selecione pelo menos uma solução ou peça orientação.', choices.querySelector('input'));
    submitAnswer(checked, checked.map(interestName).join('\n'));
  });
  group.append(choices, next);
  panel.append(group);
  return choices.querySelector('input');
}

function renderStep(advance = false) {
  chat.classList.remove('is-review', 'is-complete');
  panel.scrollTop = 0;
  const step = steps[state.index];
  panel.replaceChildren(node('p', { className: 'error', id: 'answer-error', role: 'alert' }));

  if (step.key === 'objective') {
    if (!writingObjective) {
      const choices = quickOptions(Object.entries(objectives).filter(([key]) => key !== 'conhecer'), answerObjective, 'Objetivo do contato');
      if (advance) choices.querySelector('button').focus({ preventScroll: true });
    }
    else textComposer({ ...step, label: 'Sua mensagem', placeholder: 'Escreva sua mensagem...', limit: 800 }, state.answers.initialMessage, (value) => submitAnswer({ objective: 'mensagem', initialMessage: value }, value), true);
    return;
  }
  if (step.key === 'interests') {
    const first = renderInterests();
    if (advance || editing) first.focus({ preventScroll: true });
    return;
  }
  if (step.key === 'sector') {
    const choices = quickOptions(segments.map((label) => [label, label]), submitAnswer, 'Segmentos de atividade');
    if (advance && !editing) choices.querySelector('button').focus({ preventScroll: true });
    panel.append(node('p', { className: 'hint', textContent: 'Não encontrou seu segmento? Escreva abaixo.' }));
  }
  if (step.quick) quickOptions([[step.quick, step.quick]], (value) => {
    if (step.key === 'details') submitAnswer('', value);
    else submitAnswer(value);
  }, 'Resposta rápida');
  textComposer(step, state.answers[step.key], (value) => submitAnswer(value, value || step.quick), editing || (advance && !matchMedia('(pointer: coarse)').matches && !['sector', 'company', 'details'].includes(step.key)));
}

function edit(index) {
  if (state.pendingSubmission) return;
  if (state.lead) state.updating = true;
  chat.classList.remove('is-complete');
  editing = true;
  state.index = index;
  writingObjective = false;
  bubble(questionLabel(index));
  controls();
  renderStep(true);
  scrollMessages();
}

function contactURL() {
  const a = state.answers;
  const url = new URL(config.whatsapp);
  const identity = a.company === 'Sou profissional autônomo' ? ', profissional autônomo' : ', da empresa ' + a.company;
  url.searchParams.set('text', 'Olá! Meu nome é ' + a.name + identity + '. Acabei de preencher o assistente de contato no site da Selfcomp e gostaria de conversar sobre ' + a.interests.map(interestName).join(', ').toLowerCase() + '.');
  return url.href;
}

function makeSummary() {
  const summary = node('dl', { className: 'review' });
  for (const [index, step] of steps.entries()) {
    const control = button('Editar', 'option');
    control.setAttribute('aria-label', 'Editar ' + step.label.toLowerCase());
    control.disabled = Boolean(state.pendingSubmission);
    control.addEventListener('click', () => edit(index));
    const value = step.key === 'objective' && state.answers.objective === 'mensagem'
      ? objectives.mensagem + ': ' + (state.answers.initialMessage ?? '')
      : answerLabel(step);
    summary.append(node('div', { className: 'review-row' }, [
      node('dt', { textContent: step.label }), node('dd', { textContent: value ?? '' }), node('dd', {}, [control]),
    ]));
  }
  return summary;
}

function showReview() {
  const moveFocus = chat.contains(document.activeElement);
  chat.classList.add('is-review');
  const heading = node('h2', { textContent: 'Confira seus dados', tabIndex: -1 });
  const summary = makeSummary();
  const privacyNotice = node('p', { className: 'hint' }, [
    'Seus dados serão utilizados pela Selfcomp para responder à sua solicitação e dar continuidade ao atendimento comercial.',
    ...(privacy ? [' Consulte nossa ', node('a', { href: privacy.url, target: '_blank', rel: 'noopener', textContent: 'Política de Privacidade' }), '.'] : []),
  ]);
  const confirm = button(!privacy ? 'Carregar política de privacidade' : state.pendingSubmission ? 'Tentar novamente' : 'Confirmar e continuar', 'button primary');
  confirm.addEventListener('click', () => saveLead(confirm));
  const trap = node('input', { id: 'company-website', className: 'sr-only', name: 'company-website', autocomplete: 'off', tabIndex: -1, 'aria-hidden': 'true' });
  panel.replaceChildren(heading, summary, privacyNotice, trap,
    node('p', { className: 'error', role: 'alert' }),
    node('p', { id: 'saving-status', className: 'hint', role: 'status', textContent: state.pendingSubmission ? 'Confirme a tentativa anterior com as mesmas respostas.' : '' }), confirm);
  controls();
}

async function saveLead(confirm) {
  if (saving || (state.lead && !state.updating)) return;
  if (!privacy) {
    saving = true;
    confirm.disabled = true;
    controls();
    privacy = await loadPrivacy();
    saving = false;
    controls();
    updatePrivacyLink();
    if (privacy) showReview();
    else {
      confirm.disabled = false;
      panel.querySelector('.error').textContent = 'A política de privacidade está indisponível. Tente novamente para poder conferir e confirmar.';
    }
    return;
  }
  const repeated = Boolean(state.pendingSubmission);
  state.pendingSubmission ??= {
    sessionId: state.sessionId, answers: state.answers, source: state.source,
    privacyVersion: privacy.version, companyWebsite: $('#company-website').value,
    ...(state.updating ? { updateToken: state.lead.conversionToken, updateId: crypto.randomUUID().replaceAll('-', '') } : {}),
  };
  store();
  saving = true;
  confirm.disabled = true;
  controls();
  for (const control of panel.querySelectorAll('.review button')) control.disabled = true;
  panel.querySelector('.error').replaceChildren();
  $('#saving-status').textContent = 'Estamos registrando suas informações...';
  try {
    const response = await api('/api/leads', state.pendingSubmission);
    if (response.status === 409) {
      delete state.pendingSubmission;
      store();
      privacy = await loadPrivacy();
      updatePrivacyLink();
      showReview();
      panel.querySelector('.error').textContent = 'A política de privacidade mudou. Confira a versão atual e confirme novamente.';
      return;
    }
    if (!response.ok) {
      if (!repeated && [400, 403, 415, 422, 429].includes(response.status)) {
        delete state.pendingSubmission;
        store();
      }
      throw new Error('Registro indisponível');
    }
    const lead = await response.json();
    if (!lead.id || !lead.conversionToken) throw new Error('Registro não confirmado');
    state.lead = lead;
    state.updating = false;
    delete state.pendingSubmission;
    forgetDraft();
    showCompletion();
    return;
  } catch {
    event('lead_error');
    panel.querySelector('.error').textContent = 'Não conseguimos registrar suas informações neste momento. Seus dados continuam disponíveis nesta conversa. Por favor, tente novamente.';
    confirm.textContent = 'Tentar novamente';
    if (!panel.querySelector('.fallback')) panel.append(node('div', { className: 'actions fallback' }, [
      node('a', { className: 'button secondary', href: contactURL(), target: '_blank', rel: 'noopener noreferrer', textContent: 'Conversar pelo WhatsApp' }),
    ]));
  } finally {
    saving = false;
    confirm.disabled = false;
    for (const control of panel.querySelectorAll('.review button')) control.disabled = Boolean(state.pendingSubmission);
    const status = $('#saving-status');
    if (status) status.textContent = state.pendingSubmission ? 'Tente novamente com as mesmas respostas para confirmar o registro.' : '';
    controls();
  }
}

function conversion(label, description, artwork, href, action) {
  const card = node('a', { className: 'conversion', 'data-action': action, href, target: '_blank', rel: 'noopener noreferrer' }, [
    node('strong', {}, [icon(artwork), label]), node('p', { textContent: description }),
  ]);
  card.addEventListener('click', () => {
    const { id, conversionToken } = state.lead;
    void api('/api/leads/conversion', { id, conversionToken, action }, true).catch(() => {});
  });
  return card;
}

function showCompletion() {
  chat.classList.remove('is-review');
  chat.classList.add('is-complete');
  const heading = node('h2', { className: 'complete-title', textContent: 'Obrigado, ' + firstName(state.answers) + '!', tabIndex: -1 });
  const badge = node('div', { className: 'complete-icon', 'aria-hidden': 'true' }, [icon('check')]);
  const summary = makeSummary();
  summary.classList.add('complete-summary');
  panel.replaceChildren(badge, heading,
    node('p', { className: 'hint', textContent: 'Recebemos suas informações. Agora podemos conversar sobre as melhores oportunidades para melhorar a produtividade e os resultados da sua empresa.' }),
    node('div', { className: 'conversions' }, [
      conversion('Agendar diagnóstico', 'Escolha um horário para conversar com um especialista da Selfcomp.', 'calendar-days', config.calendly, 'calendly'),
      conversion('Conversar pelo WhatsApp', 'Fale direto com nossa equipe.', 'message-circle', contactURL(), 'whatsapp'),
    ]),
    node('h3', { textContent: 'Seus dados', className: 'complete-edit' }), summary,
    node('p', { className: 'hint' }, [node('a', { href: '/', textContent: 'Voltar ao site da Selfcomp' })]));
  panel.scrollTop = 0;
  heading.focus({ preventScroll: true });
  controls();
}

back.addEventListener('click', () => {
  $('.tools').open = false;
  if (saving || (state.lead && !state.updating) || state.pendingSubmission) return;
  if (writingObjective) writingObjective = false;
  else if (writing) cancelTyping();
  else if (!editing) state.index = Math.max(0, state.index - 1);
  else state.index = steps.length;
  editing = false;
  store();
  redraw();
});

restart.addEventListener('click', () => {
  $('.tools').open = false;
  dialog.returnValue = '';
  dialog.showModal();
});
dialog.addEventListener('close', () => {
  if (dialog.returnValue !== 'restart') return;
  event('connect_restarted');
  cancelTyping();
  forgetDraft();
  state = freshState();
  editing = false;
  writingObjective = false;
  store();
  event('connect_started');
  redraw();
  $('.tools summary').focus({ preventScroll: true });
});

chat.style.setProperty('--typing-cycle', config.typingCycle + 'ms');
chat.style.setProperty('--fade-time', config.fadeDuration + 'ms');
store(state.index, false);
event('connect_started');
redraw();
