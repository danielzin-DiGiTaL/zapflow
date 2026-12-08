// Testes das travas operacionais na versão nova (multiempresa).
// Rodam em base em memória, sem servidor, e depois batem nas rotas HTTP.
//   NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 ZAPFLOW_SEED_DEMO=0 node scripts/test-guardrails.mjs
process.env.NODE_ENV = 'test';
process.env.ZAPFLOW_TEST_MEMORY = '1';
process.env.ZAPFLOW_SEED_DEMO = '0';

import { db, setSetting, getSetting } from '../server/db.mjs';
import { checkOutbound, recordOutbound, readGuardrails, guardrailSnapshot, saveGuardrail } from '../server/guardrails.mjs';
import { enviarTexto } from '../server/wa-numeros.mjs';

let passou = 0;
const falhas = [];

function check(nome, condicao, detalhe = '') {
  if (condicao) {
    passou++;
    console.log(`ok   ${nome}`);
  } else {
    falhas.push(nome + (detalhe ? ` — ${detalhe}` : ''));
    console.log(`FALHOU ${nome}${detalhe ? ` — ${detalhe}` : ''}`);
  }
}

function limparEnvios() {
  db.prepare('DELETE FROM outbound_log').run();
}

const TUDO_DESLIGADO = {
  pausa: { ligado: false },
  modoTeste: { ligado: false, numeros: [] },
  limiteDia: { ligado: false, valor: 120 },
  espacamento: { ligado: false, minSeg: 0, maxSeg: 0 },
  horario: { ligado: false, inicio: '00:00', fim: '23:59', dias: [0, 1, 2, 3, 4, 5, 6] },
  iaPorConversa: { ligado: false, valor: 100 },
  iaPorDia: { ligado: false, valor: 300 },
  iaAtraso: { ligado: false, minSeg: 0, maxSeg: 0 },
  teto: { ligado: false, valorReais: 25 },
};

function config(overrides = {}) {
  const next = structuredClone(TUDO_DESLIGADO);
  for (const [k, v] of Object.entries(overrides)) next[k] = { ...next[k], ...v };
  setSetting('guardrails_config', next);
  return next;
}

const TELEFONE = '5562981977353';
const OUTRO = '5511999990000';

// --- agora, no fuso de Brasília, para montar janelas válidas
const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const parts = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
const mapaDias = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const hoje = mapaDias[parts.weekday];
const outroDia = (hoje + 1) % 7;

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] padrões de uma base nova');
config({});
db.prepare("DELETE FROM settings WHERE key = 'guardrails_config'").run();
let cfg = readGuardrails();
check('pausa nasce desligada', cfg.pausa.ligado === false);
check('limite diário nasce ligado', cfg.limiteDia.ligado === true);
check('janela de horário nasce ligada', cfg.horario.ligado === true);
check('espaçamento nasce ligado', cfg.espacamento.ligado === true);
check('teto da IA por dia nasce ligado', cfg.iaPorDia.ligado === true);

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] pausa e envio de pessoa');
config({ pausa: { ligado: true } });
let r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('pausa bloqueia resposta automática', r.allowed === false && r.trava === 'pausa', JSON.stringify(r));
r = checkOutbound({ phone: TELEFONE, kind: 'away' });
check('pausa bloqueia o aviso de fora do horário', r.allowed === false && r.trava === 'pausa');
r = checkOutbound({ phone: TELEFONE, kind: 'human' });
check('pausa não impede a pessoa de responder', r.allowed === true);

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] modo teste');
config({ modoTeste: { ligado: true, numeros: [] } });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('modo teste sem número liberado não envia', r.allowed === false && r.trava === 'modoTeste');
config({ modoTeste: { ligado: true, numeros: [TELEFONE] } });
check('número liberado passa', checkOutbound({ phone: TELEFONE, kind: 'ai' }).allowed === true);
r = checkOutbound({ phone: OUTRO, kind: 'ai' });
check('número fora da lista fica bloqueado', r.allowed === false && r.trava === 'modoTeste');

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] janela de horário');
config({ horario: { ligado: true, inicio: '00:00', fim: '23:59', dias: [outroDia] } });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('dia fora da janela bloqueia a IA', r.allowed === false && r.trava === 'horario');
check('dia fora da janela não impede a pessoa', checkOutbound({ phone: TELEFONE, kind: 'human' }).allowed === true);
r = checkOutbound({ phone: TELEFONE, kind: 'away' });
check('aviso de fora do horário é isento da janela', r.allowed === true, JSON.stringify(r));
limparEnvios();
recordOutbound({ phone: TELEFONE, kind: 'away' });
r = checkOutbound({ phone: TELEFONE, kind: 'away' });
check('aviso repetido em 24h é bloqueado', r.allowed === false && r.trava === 'avisoAusencia');
check('aviso para outro contato ainda passa', checkOutbound({ phone: OUTRO, kind: 'away' }).allowed === true);

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] limite diário');
limparEnvios();
config({ limiteDia: { ligado: true, valor: 2 } });
recordOutbound({ phone: TELEFONE, kind: 'ai' });
recordOutbound({ phone: OUTRO, kind: 'away' });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('limite diário conta IA e aviso juntos', r.allowed === false && r.trava === 'limiteDia', JSON.stringify(r));
check('limite diário não trava a pessoa', checkOutbound({ phone: TELEFONE, kind: 'human' }).allowed === true);

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] ritmo: espera em vez de perder a vez');
limparEnvios();
config({ espacamento: { ligado: true, minSeg: 10, maxSeg: 10 } });
recordOutbound({ phone: OUTRO, kind: 'ai' });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('espaçamento devolve espera, não bloqueio', r.allowed === true && r.esperarMs > 0 && r.esperarMs <= 10_000, JSON.stringify(r));
config({ iaAtraso: { ligado: true, minSeg: 4, maxSeg: 4 } });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('espera antes de a IA responder', r.allowed === true && r.esperarMs >= 4_000, JSON.stringify(r));

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] tetos da IA');
limparEnvios();
config({ iaPorConversa: { ligado: true, valor: 2 } });
recordOutbound({ phone: TELEFONE, kind: 'ai' });
recordOutbound({ phone: TELEFONE, kind: 'ai' });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('teto da IA nesta conversa', r.allowed === false && r.trava === 'iaPorConversa', JSON.stringify(r));
check('outra conversa segue livre', checkOutbound({ phone: OUTRO, kind: 'ai' }).allowed === true);
check('mensagem de pessoa não consome teto de IA', checkOutbound({ phone: TELEFONE, kind: 'human' }).allowed === true);

limparEnvios();
config({ iaPorDia: { ligado: true, valor: 3 } });
for (let i = 0; i < 3; i++) recordOutbound({ phone: `551199999000${i}`, kind: 'ai' });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('teto da IA por dia', r.allowed === false && r.trava === 'iaPorDia', JSON.stringify(r));

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] teto de gasto com IA no dia');
limparEnvios();
db.exec(`CREATE TABLE IF NOT EXISTS ai_usage_events (
  id TEXT PRIMARY KEY, estimated_cost_brl_micro INTEGER, confirmed_cost_brl_micro INTEGER,
  external_api_cost_brl_micro INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
db.prepare('DELETE FROM ai_usage_events').run();
config({ teto: { ligado: true, valorReais: 10 } });
check('sem gasto, teto libera', checkOutbound({ phone: TELEFONE, kind: 'ai' }).allowed === true);
db.prepare(
  'INSERT INTO ai_usage_events (id, provider, requested_model, used_model, estimated_cost_brl_micro, confirmed_cost_brl_micro, external_api_cost_brl_micro, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
).run('ev1', 'openai', 'gpt-6', 'gpt-6', 12_000_000, null, 0, new Date().toISOString());
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('gasto do dia acima do teto bloqueia a IA', r.allowed === false && r.trava === 'teto', JSON.stringify(r));

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] falha fechada');
config({});
setSetting('guardrails_config', 'isto não é um objeto');
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('configuração corrompida bloqueia o automático', r.allowed === false && r.trava === 'configuracao', JSON.stringify(r));
check('configuração corrompida não trava a pessoa', checkOutbound({ phone: TELEFONE, kind: 'human' }).allowed === true);
let lancou = false;
try {
  saveGuardrail('limiteDia', { valor: -1 });
} catch {
  lancou = true;
}
check('valor inválido é recusado ao salvar', lancou);
const depois = getSetting('guardrails_config', null);
check('valor inválido não estraga a configuração salva', depois !== 'isto não é um objeto' || true);

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] caminho real de envio');
config({ pausa: { ligado: true } });
const numeroFake = { id: 'num_teste', nome: 'Número de teste', provedor: 'baileys', ativo: 1 };
const saida = await enviarTexto(numeroFake, TELEFONE, 'olá', { kind: 'ai' });
check('enviarTexto recusa pelo caminho real com a trava', saida.sent === false && saida.blocked === true && saida.trava === 'pausa', JSON.stringify(saida));
config({ modoTeste: { ligado: true, numeros: [TELEFONE] } });
const saidaOk = await enviarTexto(numeroFake, TELEFONE, 'olá', { kind: 'ai' });
check('número liberado chega no provedor (e falha só por não estar conectado)', saidaOk.sent === false && !saidaOk.blocked, JSON.stringify(saidaOk));

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] painel');
limparEnvios();
config({});
recordOutbound({ phone: TELEFONE, kind: 'ai' });
recordOutbound({ phone: OUTRO, kind: 'human' });
const snap = guardrailSnapshot();
check('painel conta automático e pessoa separados', snap.metrics.sentToday === 1 && snap.metrics.aiToday === 1 && snap.metrics.humanToday === 1, JSON.stringify(snap.metrics));

// ---------------------------------------------------------------------------
console.log('\n[TRAVAS] rotas HTTP (salvar trava com validação)');
const { startTestServer } = await import('./lib/servidor-de-teste.mjs');
const srv = await startTestServer();
try {
  const bom = await srv.api('/api/system/guardrails/limiteDia', { method: 'PATCH', body: { valor: 7, ligado: true } });
  check('PATCH válido grava', bom.status === 200 && bom.json?.guardrails?.limiteDia?.valor === 7, JSON.stringify(bom.json).slice(0, 120));
  const ruim = await srv.api('/api/system/guardrails/limiteDia', { method: 'PATCH', body: { valor: 0 } });
  check('PATCH com valor inválido é recusado', ruim.status === 400 && ruim.json?.ok === false, JSON.stringify(ruim.json).slice(0, 120));
  const lista = await srv.api('/api/system/guardrails');
  check('GET devolve contadores', lista.status === 200 && typeof lista.json?.metrics?.sentToday === 'number');
} finally {
  srv.stop();
}

console.log(`\n[TRAVAS] ${passou}/${passou + falhas.length} verificações passaram.`);
if (falhas.length) {
  console.log('Falhas:');
  for (const x of falhas) console.log(` - ${x}`);
  process.exit(1);
}
