// Travas operacionais aplicadas de verdade no caminho de envio.
//
// Regra de projeto: FALHA FECHADA. Qualquer dúvida sobre a configuração
// (leitura quebrada, valor inválido, campo ausente) bloqueia o envio
// automático. Um envio só sai quando todas as travas ligadas permitem.
//
// Quem chama: server/wa-numeros.mjs (enviarTexto e enviarAudio, o funil por
// onde passa todo envio real) e server/whatsapp-dispatcher.mjs (o caminho
// antigo de provedor único). A tela não decide nada: ela só lê e escreve a
// configuração que este módulo interpreta.
//
// Tipos de envio:
//   'ai'    — resposta automática de agente/IA. Sujeita a todas as travas.
//   'away'  — o aviso fixo de fora do horário: ÚNICO isento da janela (o
//             aviso existe justamente para quando ninguém atende), com teto
//             de 1 por contato em 24h, e sujeito às outras travas.
//   'human' — mensagem que uma pessoa digitou na tela. Não é robô: passa
//             fora da janela, não consome teto de IA. Continua registrada,
//             para o painel mostrar o volume real do dia.
import { db, getSetting, setSetting, uid, aoAbrirUnidade } from './db.mjs';

const FUSO = 'America/Sao_Paulo';

export const DEFAULT_GUARDRAILS = {
  pausa: { ligado: false },
  modoTeste: { ligado: false, numeros: [] },
  limiteDia: { ligado: true, valor: 120 },
  espacamento: { ligado: true, minSeg: 3, maxSeg: 10 },
  horario: { ligado: true, inicio: '08:00', fim: '20:00', dias: [1, 2, 3, 4, 5] },
  iaPorConversa: { ligado: true, valor: 15 },
  iaPorDia: { ligado: true, valor: 300 },
  iaAtraso: { ligado: true, minSeg: 2, maxSeg: 6 },
  teto: { ligado: false, valorReais: 25 },
};

export const GUARDRAIL_IDS = Object.keys(DEFAULT_GUARDRAILS);

export const AVISO_AUSENCIA_JANELA_MS = 24 * 60 * 60 * 1000;
const ESPERA_MAXIMA_MS = 5 * 60 * 1000; // nenhum envio fica mais de 5 min esperando espaço

aoAbrirUnidade(() => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS outbound_log (
      id TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'ai',
      provider TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_outbound_log_created ON outbound_log(created_at);
    CREATE INDEX IF NOT EXISTS idx_outbound_log_phone ON outbound_log(phone);
  `);
});

export class GuardrailConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardrailConfigError';
  }
}

const digits = (s) => String(s || '').replace(/\D/g, '');

function spDayKey(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

function nowInSaoPaulo() {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: FUSO, weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const parts = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
  const map = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const day = map[parts.weekday];
  const minutes = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  return { day, minutes };
}

function toMinutes(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function assertNumber(valor, campo, min = 1) {
  const n = Number(valor);
  if (!Number.isFinite(n) || n < min) throw new GuardrailConfigError(`Trava "${campo}" com valor inválido (${String(valor)}).`);
  return Math.floor(n);
}

function assertMoney(valor, campo) {
  const n = Number(valor);
  if (!Number.isFinite(n) || n <= 0) throw new GuardrailConfigError(`Trava "${campo}" com valor em reais inválido (${String(valor)}).`);
  return n;
}

/** Lê e VALIDA a configuração. Lança GuardrailConfigError se algo não fizer sentido. */
export function readGuardrails() {
  let saved;
  try {
    saved = getSetting('guardrails_config', null);
  } catch (err) {
    throw new GuardrailConfigError(`Não foi possível ler a configuração de travas: ${err?.message || 'erro'} `);
  }
  if (saved !== null && (typeof saved !== 'object' || Array.isArray(saved))) {
    throw new GuardrailConfigError('Configuração de travas corrompida (não é um objeto).');
  }

  const out = {};
  for (const id of GUARDRAIL_IDS) {
    const base = DEFAULT_GUARDRAILS[id];
    const cur = saved && typeof saved[id] === 'object' && saved[id] ? saved[id] : {};
    out[id] = { ...base, ...cur };
    // Sem escolha salva vale o padrão da trava (as de proteção nascem ligadas).
    out[id].ligado = typeof cur.ligado === 'boolean' ? cur.ligado : base.ligado === true;
  }

  out.limiteDia.valor = assertNumber(out.limiteDia.valor, 'limiteDia.valor');
  out.espacamento.minSeg = assertNumber(out.espacamento.minSeg, 'espacamento.minSeg', 0);
  out.espacamento.maxSeg = assertNumber(out.espacamento.maxSeg, 'espacamento.maxSeg', 0);
  if (out.espacamento.maxSeg < out.espacamento.minSeg) {
    throw new GuardrailConfigError('Trava de espaçamento com máximo menor que o mínimo.');
  }
  out.iaPorConversa.valor = assertNumber(out.iaPorConversa.valor, 'iaPorConversa.valor');
  out.iaPorDia.valor = assertNumber(out.iaPorDia.valor, 'iaPorDia.valor');
  out.iaAtraso.minSeg = assertNumber(out.iaAtraso.minSeg, 'iaAtraso.minSeg', 0);
  out.iaAtraso.maxSeg = assertNumber(out.iaAtraso.maxSeg, 'iaAtraso.maxSeg', 0);
  if (out.iaAtraso.maxSeg < out.iaAtraso.minSeg) {
    throw new GuardrailConfigError('Espera da IA com máximo menor que o mínimo.');
  }
  out.teto.valorReais = assertMoney(out.teto.valorReais, 'teto.valorReais');

  const inicio = toMinutes(out.horario.inicio);
  const fim = toMinutes(out.horario.fim);
  if (inicio === null || fim === null) throw new GuardrailConfigError('Trava de horário com início ou fim inválido.');
  if (!Array.isArray(out.horario.dias) || out.horario.dias.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    throw new GuardrailConfigError('Trava de horário com dias inválidos.');
  }
  out.horario.inicio = String(out.horario.inicio);
  out.horario.fim = String(out.horario.fim);
  out.horario.dias = [...new Set(out.horario.dias)].sort();

  if (!Array.isArray(out.modoTeste.numeros)) throw new GuardrailConfigError('Modo teste com lista de números inválida.');
  out.modoTeste.numeros = out.modoTeste.numeros.map(digits).filter(Boolean);

  return out;
}

/** Salva uma trava, mesclando com o que já existe. Valida antes de gravar. */
export function saveGuardrail(id, campos = {}) {
  if (!GUARDRAIL_IDS.includes(id)) {
    const err = new Error('Trava não encontrada.');
    err.statusCode = 404;
    throw err;
  }
  const atual = readGuardrails();
  const next = { ...atual, [id]: { ...atual[id], ...(campos || {}) } };
  // Valida o resultado inteiro antes de gravar: trava quebrada nunca entra no banco.
  const antigo = getSetting('guardrails_config', null);
  setSetting('guardrails_config', next);
  try {
    const validado = readGuardrails();
    setSetting('guardrails_config', validado);
    return validado;
  } catch (err) {
    if (antigo === null) setSetting('guardrails_config', null);
    else setSetting('guardrails_config', antigo);
    throw err;
  }
}

function rowsSince(hours = 36) {
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  return db.prepare('SELECT phone, kind, created_at FROM outbound_log WHERE created_at >= ?').all(since);
}

function countOutboundToday(kind) {
  const hoje = spDayKey(new Date());
  return rowsSince().filter((r) => spDayKey(new Date(r.created_at)) === hoje && (!kind || r.kind === kind)).length;
}

function countOutboundTodayForPhone(phone, kind) {
  const alvo = digits(phone);
  const hoje = spDayKey(new Date());
  return rowsSince().filter((r) => spDayKey(new Date(r.created_at)) === hoje && digits(r.phone) === alvo && (!kind || r.kind === kind)).length;
}

function jaAvisouNasUltimas24h(phone) {
  const alvo = digits(phone);
  const desde = new Date(Date.now() - AVISO_AUSENCIA_JANELA_MS).toISOString();
  return db.prepare("SELECT phone FROM outbound_log WHERE kind = 'away' AND created_at >= ?").all(desde).some((r) => digits(r.phone) === alvo);
}

function lastSendAt(kind) {
  const row = kind
    ? db.prepare('SELECT MAX(created_at) AS ultimo FROM outbound_log WHERE kind = ?').get(kind)
    : db.prepare('SELECT MAX(created_at) AS ultimo FROM outbound_log').get();
  if (!row?.ultimo) return 0;
  const t = Date.parse(row.ultimo);
  return Number.isFinite(t) ? t : 0;
}

/** Quanto já foi gasto com IA hoje, em reais (tabela do medidor de custo). */
function gastoIaHojeReais() {
  const desde = `${spDayKey(new Date())}T00:00:00`;
  try {
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(confirmed_cost_brl_micro, estimated_cost_brl_micro, 0) + external_api_cost_brl_micro), 0) AS micro
           FROM ai_usage_events WHERE created_at >= ?`
      )
      .get(desde);
    return Number(row?.micro || 0) / 1_000_000;
  } catch {
    return 0; // sem medidor nesta instalação: não há teto de gasto a aplicar
  }
}

export function recordOutbound({ phone, kind = 'ai', provider = null } = {}) {
  const clean = digits(phone);
  if (!clean) return;
  db.prepare('INSERT INTO outbound_log (id, phone, kind, provider, created_at) VALUES (?, ?, ?, ?, ?)').run(
    uid('out'),
    clean,
    kind === 'human' ? 'human' : kind === 'away' ? 'away' : 'ai',
    provider ? String(provider).slice(0, 40) : null,
    new Date().toISOString()
  );
}

/**
 * Decide se um envio pode sair e, quando for só questão de ritmo, quanto esperar.
 * @returns {{allowed: boolean, reason?: string, trava?: string, esperarMs?: number}}
 */
export function checkOutbound({ phone, kind = 'ai' } = {}) {
  const clean = digits(phone);
  if (!clean) return { allowed: false, trava: 'telefone', reason: 'Envio bloqueado: telefone inválido.' };

  // Pessoa digitando na tela: não é robô, não passa por trava.
  if (kind === 'human') return { allowed: true };

  let cfg;
  try {
    cfg = readGuardrails();
  } catch (err) {
    return { allowed: false, trava: 'configuracao', reason: `Envio bloqueado: configuração de travas ilegível (${err?.message || 'erro de leitura'}).` };
  }

  if (cfg.pausa.ligado) {
    return { allowed: false, trava: 'pausa', reason: 'Envio bloqueado: robôs em pausa total.' };
  }

  if (cfg.modoTeste.ligado) {
    if (cfg.modoTeste.numeros.length === 0) {
      return { allowed: false, trava: 'modoTeste', reason: 'Envio bloqueado: modo teste ligado sem nenhum número liberado.' };
    }
    if (!cfg.modoTeste.numeros.includes(clean)) {
      return { allowed: false, trava: 'modoTeste', reason: 'Envio bloqueado: número fora da lista do modo teste.' };
    }
  }

  if (kind === 'away') {
    if (jaAvisouNasUltimas24h(clean)) {
      return { allowed: false, trava: 'avisoAusencia', reason: 'Envio bloqueado: este contato já recebeu o aviso de fora do horário nas últimas 24h.' };
    }
  } else if (cfg.horario.ligado) {
    const { day, minutes } = nowInSaoPaulo();
    if (!cfg.horario.dias.includes(day)) {
      return { allowed: false, trava: 'horario', reason: 'Envio bloqueado: hoje não é dia de envio na janela configurada.' };
    }
    const ini = toMinutes(cfg.horario.inicio);
    const fim = toMinutes(cfg.horario.fim);
    const dentro = ini <= fim ? minutes >= ini && minutes < fim : minutes >= ini || minutes < fim;
    if (!dentro) {
      return { allowed: false, trava: 'horario', reason: `Envio bloqueado: fora da janela ${cfg.horario.inicio}–${cfg.horario.fim} (horário de Brasília).` };
    }
  }

  if (cfg.limiteDia.ligado) {
    const enviados = countOutboundToday('ai') + countOutboundToday('away');
    if (enviados >= cfg.limiteDia.valor) {
      return { allowed: false, trava: 'limiteDia', reason: `Envio bloqueado: limite diário atingido (${enviados}/${cfg.limiteDia.valor}).` };
    }
  }

  if (kind === 'ai') {
    if (cfg.teto.ligado) {
      const gasto = gastoIaHojeReais();
      if (gasto >= cfg.teto.valorReais) {
        return {
          allowed: false,
          trava: 'teto',
          reason: `Envio bloqueado: teto de gasto com IA do dia atingido (R$ ${gasto.toFixed(2)} de R$ ${cfg.teto.valorReais.toFixed(2)}).`,
        };
      }
    }
    if (cfg.iaPorDia.ligado) {
      const hoje = countOutboundToday('ai');
      if (hoje >= cfg.iaPorDia.valor) {
        return { allowed: false, trava: 'iaPorDia', reason: `Envio bloqueado: teto de respostas da IA por dia atingido (${hoje}/${cfg.iaPorDia.valor}).` };
      }
    }
    if (cfg.iaPorConversa.ligado) {
      const naConversa = countOutboundTodayForPhone(clean, 'ai');
      if (naConversa >= cfg.iaPorConversa.valor) {
        return { allowed: false, trava: 'iaPorConversa', reason: `Envio bloqueado: teto da IA nesta conversa atingido (${naConversa}/${cfg.iaPorConversa.valor}).` };
      }
    }
  }

  // Ritmo: espera em vez de bloquear. Um envio automático não perde a vez por
  // estar cedo demais, só entra na fila com o intervalo configurado.
  let esperarMs = 0;
  if (cfg.espacamento.ligado && cfg.espacamento.minSeg > 0) {
    const ultimo = lastSendAt('ai') || lastSendAt('away');
    if (ultimo) {
      const alvo = cfg.espacamento.minSeg * 1000 + Math.random() * Math.max(0, (cfg.espacamento.maxSeg - cfg.espacamento.minSeg) * 1000);
      esperarMs = Math.max(esperarMs, Math.min(ultimo + alvo - Date.now(), ESPERA_MAXIMA_MS));
    }
  }
  if (kind === 'ai' && cfg.iaAtraso.ligado && cfg.iaAtraso.maxSeg > 0) {
    const atraso = (cfg.iaAtraso.minSeg + Math.random() * Math.max(0, cfg.iaAtraso.maxSeg - cfg.iaAtraso.minSeg)) * 1000;
    esperarMs = Math.max(esperarMs, Math.min(atraso, ESPERA_MAXIMA_MS));
  }

  return { allowed: true, esperarMs: Math.max(0, Math.round(esperarMs)) };
}

let ultimoBloqueio = null;

/** Painel de travas: configuração + contadores reais + último bloqueio. */
export function guardrailSnapshot() {
  const metrics = { sentToday: countOutboundToday('ai') + countOutboundToday('away'), aiToday: countOutboundToday('ai'), humanToday: countOutboundToday('human'), lastBlock: ultimoBloqueio };
  try {
    return { ok: true, guardrails: readGuardrails(), metrics };
  } catch (err) {
    return { ok: false, configError: err?.message || 'Configuração de travas ilegível.', metrics };
  }
}

export function noteBlock(phone, reason) {
  ultimoBloqueio = { phone: digits(phone).slice(-4), reason, at: new Date().toISOString() };
}
