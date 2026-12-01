export const config = Object.freeze({
  company: 'Selfcomp',
  typingDelay: 3000,
  typingCycle: 1200,
  fadeDuration: 250,
  questionCount: 8,
  draftLifetime: 60 * 60 * 1000,
  privacyVersion: 'homologacao-2027-01',
  whatsapp: 'https://wa.me/5551993696153',
  calendly: 'https://calendly.com/fscherer-selfcomp/',
});

export const objectives = {
  diagnostico: 'Agendar um diagnóstico gratuito',
  conhecer: 'Conhecer uma solução',
  proposta: 'Solicitar uma proposta comercial',
  especialista: 'Conversar com um especialista',
  mensagem: 'Escrever uma mensagem',
};

export const segments = [
  'Comércio e e-commerce', 'Prestação de serviços', 'Indústria', 'Tecnologia', 'Saúde',
  'Educação', 'Imobiliário', 'Investimentos', 'Setor público',
];

export const services = {
  atendimento: ['Melhorar atendimento e vendas', 'headset'],
  automacao: ['Automatizar tarefas e processos', 'workflow'],
  agentes: ['Implantar agentes de inteligência artificial', 'bot'],
  crm: ['Organizar clientes e oportunidades comerciais', 'users'],
  gestao: ['Melhorar a gestão da empresa', 'chart-no-axes-combined'],
  integracoes: ['Integrar sistemas e ferramentas', 'blocks'],
  infraops: ['Melhorar infraestrutura e segurança', 'server'],
  sites: ['Criar ou modernizar meu site', 'globe'],
  sistemas: ['Desenvolver um sistema personalizado', 'code-xml'],
  orientacao: ['Preciso de orientação para identificar oportunidades', 'message-circle'],
};

export const attributionKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
export const ctaSources = ['menu', 'hero', 'solucoes', 'automacao', 'infraops', 'gestao', 'sites', 'deskai', 'rodape', 'flutuante', 'agendar', 'diagnostico', 'direto'];

export function normalizePhone(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim();
  if (!/^\+?[\d\s().-]+$/.test(cleaned)) return null;
  const digits = cleaned.replace(/\D/g, '');
  const domestic = /^[1-9]\d(?:[2-5]\d{7}|9\d{8})$/;
  if (!cleaned.startsWith('+')) return domestic.test(digits) ? '+55' + digits : null;
  if (digits.startsWith('55')) return domestic.test(digits.slice(2)) ? '+' + digits : null;
  return /^[1-9]\d{7,14}$/.test(digits) ? '+' + digits : null;
}

export function maskPhone(value) {
  if (!/^\s*[\d\s().-]*$/.test(value)) return value;
  const digits = value.replace(/\D/g, '');
  if (!digits || digits.length > 11) return value;
  if (digits.length <= 2) return '(' + digits;
  const area = '(' + digits.slice(0, 2) + ') ';
  const local = digits.slice(2);
  if (local.length <= 4) return area + local;
  const split = local.startsWith('9') ? 5 : 4;
  return area + local.slice(0, split) + (local.length > split ? '-' + local.slice(split) : '');
}

export function validEmail(value) {
  if (typeof value !== 'string' || value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  if (!local || !domain || extra !== undefined || local.length > 64) return false;
  const atom = /^[a-z\d!#$%&\x27*+/=?^_\x60{|}~-]+$/i;
  const domainLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
  const labels = domain.split('.');
  return local.split('.').every((part) => atom.test(part)) && labels.length > 1 && labels.every((part) => domainLabel.test(part));
}
