// Testes das travas operacionais. Roda em base em memória, sem servidor.
//   NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 ZAPFLOW_SEED_DEMO=0 node scripts/test-guardrails.mjs
process.env.NODE_ENV = 'test';
process.env.ZAPFLOW_TEST_MEMORY = '1';
process.env.ZAPFLOW_SEED_DEMO = '0';

import { db, setSetting } from '../server/db.mjs';
import { checkOutbound, recordOutbound, readGuardrails, guardrailSnapshot } from '../server/guardrails.mjs';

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

function config(overrides = {}) {
  const base = {
    pausa: { ligado: false },
    modoTeste: { ligado: false, numeros: [] },
    limiteDia: { ligado: false, valor: 120 },
    espacamento: { ligado: false, minSeg: 0 },
    horario: { ligado: false, inicio: '08:00', fim: '20:00', dias: [0, 1, 2, 3, 4, 5, 6] },
    iaPorConversa: { ligado: false, valor: 100 },
    iaPorDia: { ligado: false, valor: 300 },
  };
  const next = { ...base };
  for (const [k, v] of Object.entries(overrides)) next[k] = { ...base[k], ...v };
  setSetting('guardrails_config', next);
  return next;
}

const TELEFONE = '5562981977353';
const OUTRO = '5511999990000';

// --- dia/hora de hoje no fuso de Brasília, para montar janelas válidas
const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const parts = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]));
const mapaDias = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const hoje = mapaDias[parts.weekday];
const outroDia = (hoje + 1) % 7;

// ---------------------------------------------------------------------------
// 1. Pausa total
limparEnvios();
config({ pausa: { ligado: true } });
let r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('pausa ligada bloqueia IA', r.allowed === false && r.trava === 'pausa', JSON.stringify(r));
r = checkOutbound({ phone: TELEFONE, kind: 'human' });
check('pausa ligada bloqueia envio manual também', r.allowed === false && r.trava === 'pausa');

config({ pausa: { ligado: false } });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('pausa desligada, com o resto desligado, libera', r.allowed === true, JSON.stringify(r));

// ---------------------------------------------------------------------------
// 2. Janela de horário
limparEnvios();
config({ horario: { ligado: true, inicio: '00:00', fim: '23:59', dias: [hoje] } });
r = checkOutbound({ phone: TELEFONE });
check('dentro da janela libera', r.allowed === true, JSON.stringify(r));

config({ horario: { ligado: true, inicio: '00:00', fim: '23:59', dias: [outroDia] } });
r = checkOutbound({ phone: TELEFONE });
check('dia fora da janela bloqueia', r.allowed === false && r.trava === 'horario', JSON.stringify(r));

// janela que certamente não inclui agora: 00:00–00:01, salvo se agora for 00:00
const agoraMin = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
const inicioFora = `${String(Math.floor((agoraMin + 90) % 1440 / 60)).padStart(2, '0')}:${String((agoraMin + 90) % 60).padStart(2, '0')}`;
const fimFora = `${String(Math.floor((agoraMin + 120) % 1440 / 60)).padStart(2, '0')}:${String((agoraMin + 120) % 60).padStart(2, '0')}`;
config({ horario: { ligado: true, inicio: inicioFora, fim: fimFora, dias: [0, 1, 2, 3, 4, 5, 6] } });
r = checkOutbound({ phone: TELEFONE });
check('fora da janela de horário bloqueia', r.allowed === false && r.trava === 'horario', JSON.stringify(r));

// ---------------------------------------------------------------------------
// 3. Limite diário
limparEnvios();
config({ limiteDia: { ligado: true, valor: 2 } });
recordOutbound({ phone: OUTRO, kind: 'human' });
recordOutbound({ phone: OUTRO, kind: 'human' });
r = checkOutbound({ phone: TELEFONE });
check('limite diário atingido bloqueia o próximo envio', r.allowed === false && r.trava === 'limiteDia', JSON.stringify(r));

limparEnvios();
recordOutbound({ phone: OUTRO, kind: 'human' });
r = checkOutbound({ phone: TELEFONE });
check('abaixo do limite diário libera', r.allowed === true, JSON.stringify(r));

// ---------------------------------------------------------------------------
// 4. Espaçamento entre envios
limparEnvios();
config({ espacamento: { ligado: true, minSeg: 60 } });
recordOutbound({ phone: OUTRO, kind: 'human' });
r = checkOutbound({ phone: TELEFONE });
check('espaçamento bloqueia envio imediatamente após outro', r.allowed === false && r.trava === 'espacamento', JSON.stringify(r));

limparEnvios();
db.prepare('INSERT INTO outbound_log (id, phone, kind, provider, created_at) VALUES (?, ?, ?, ?, ?)').run(
  'out_antigo',
  OUTRO,
  'human',
  null,
  new Date(Date.now() - 120 * 1000).toISOString()
);
r = checkOutbound({ phone: TELEFONE });
check('espaçamento libera depois do intervalo', r.allowed === true, JSON.stringify(r));

// ---------------------------------------------------------------------------
// 5. Modo teste
limparEnvios();
config({ modoTeste: { ligado: true, numeros: [] } });
r = checkOutbound({ phone: TELEFONE });
check('modo teste sem número liberado bloqueia (falha fechada)', r.allowed === false && r.trava === 'modoTeste', JSON.stringify(r));

config({ modoTeste: { ligado: true, numeros: [TELEFONE] } });
r = checkOutbound({ phone: TELEFONE });
check('modo teste libera o número da lista', r.allowed === true, JSON.stringify(r));
r = checkOutbound({ phone: OUTRO });
check('modo teste bloqueia número fora da lista', r.allowed === false && r.trava === 'modoTeste', JSON.stringify(r));

// ---------------------------------------------------------------------------
// 6. Teto da IA por dia e por conversa
limparEnvios();
config({ iaPorDia: { ligado: true, valor: 1 } });
recordOutbound({ phone: OUTRO, kind: 'ai' });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('teto de IA por dia bloqueia', r.allowed === false && r.trava === 'iaPorDia', JSON.stringify(r));
r = checkOutbound({ phone: TELEFONE, kind: 'human' });
check('teto de IA por dia não bloqueia envio manual', r.allowed === true, JSON.stringify(r));

limparEnvios();
config({ iaPorConversa: { ligado: true, valor: 1 } });
recordOutbound({ phone: TELEFONE, kind: 'ai' });
r = checkOutbound({ phone: TELEFONE, kind: 'ai' });
check('teto de IA por conversa bloqueia o mesmo contato', r.allowed === false && r.trava === 'iaPorConversa', JSON.stringify(r));
r = checkOutbound({ phone: OUTRO, kind: 'ai' });
check('teto de IA por conversa não afeta outro contato', r.allowed === true, JSON.stringify(r));

// ---------------------------------------------------------------------------
// 7. Falha fechada: configuração ilegível ou corrompida
limparEnvios();
setSetting('guardrails_config', { horario: { ligado: true, inicio: '25:99', fim: 'xx' } });
r = checkOutbound({ phone: TELEFONE });
check('horário inválido bloqueia em vez de liberar', r.allowed === false && r.trava === 'configuracao', JSON.stringify(r));

setSetting('guardrails_config', 'isto-nao-e-objeto');
r = checkOutbound({ phone: TELEFONE });
check('configuração corrompida bloqueia em vez de liberar', r.allowed === false && r.trava === 'configuracao', JSON.stringify(r));

setSetting('guardrails_config', { limiteDia: { ligado: true, valor: 'muitas' } });
r = checkOutbound({ phone: TELEFONE });
check('limite diário com valor inválido bloqueia', r.allowed === false && r.trava === 'configuracao', JSON.stringify(r));

// ---------------------------------------------------------------------------
// 8. Leitura e contadores
limparEnvios();
config();
const lido = readGuardrails();
check('leitura devolve todas as travas aplicáveis', ['pausa', 'modoTeste', 'limiteDia', 'espacamento', 'horario', 'iaPorConversa', 'iaPorDia'].every((k) => k in lido));
check('travas decorativas não existem mais', !('teto' in lido) && !('iaAtraso' in lido));

recordOutbound({ phone: TELEFONE, kind: 'ai' });
const snap = guardrailSnapshot();
check('contador de envios do dia conta o que saiu', snap.metrics.sentToday === 1 && snap.metrics.aiToday === 1, JSON.stringify(snap.metrics));

// ---------------------------------------------------------------------------
// 9. O envio real passa pela trava (dispatcher)
config({ pausa: { ligado: true } });
const { sendWhatsAppTextUnified } = await import('../server/whatsapp-dispatcher.mjs');
const envio = await sendWhatsAppTextUnified(TELEFONE, 'teste de trava');
check('dispatcher não envia com pausa ligada', envio.sent === false && envio.blocked === true && envio.trava === 'pausa', JSON.stringify(envio));

config();
const envio2 = await sendWhatsAppTextUnified(TELEFONE, 'teste sem trava');
check('dispatcher chega ao provedor quando nada bloqueia', envio2.blocked !== true, JSON.stringify(envio2));

// ---------------------------------------------------------------------------
console.log(`\n${passou} passaram, ${falhas.length} falharam`);
if (falhas.length) {
  console.log('Falhas:\n- ' + falhas.join('\n- '));
  process.exit(1);
}
