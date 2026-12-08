// Etiqueta por palavra-chave: a regra que responde o lead também marca o segmento.
//   NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 ZAPFLOW_SEED_DEMO=0 node scripts/test-etiqueta-palavra-chave.mjs
process.env.NODE_ENV = 'test';
process.env.ZAPFLOW_TEST_MEMORY = '1';
process.env.ZAPFLOW_SEED_DEMO = '0';

import assert from 'node:assert/strict';
import { db } from '../server/db.mjs';
import { handleInboundMessage, saveAutoReplyConfig, getAutoReplyConfig, pickRuleReply } from '../server/inbound.mjs';

let passou = 0;
function check(nome, condicao, detalhe = '') {
  if (!condicao) throw new Error(`FALHOU ${nome}${detalhe ? ` — ${detalhe}` : ''}`);
  passou++;
  console.log(`ok   ${nome}`);
}

const TELEFONE = '5562988887777';

// Regra de palavra-chave com etiqueta, do jeito que a tela manda.
saveAutoReplyConfig({
  enabled: true,
  aiFallback: false,
  keywords: [{ id: 'kw_site', words: 'site, catálogo', reply: 'Oi {nome}! Te mando o catálogo.', tag: 'site', enabled: true }],
});
const cfg = getAutoReplyConfig();
check('configuração guarda a etiqueta da regra', cfg.keywords[0]?.tag === 'site', JSON.stringify(cfg.keywords[0]));

const regra = pickRuleReply({ text: 'vim pelo site de vocês', name: 'Ana', isNew: true, lastAutoAt: null });
check('regra escolhida traz a etiqueta', regra?.kind === 'palavra-chave' && regra?.tag === 'site', JSON.stringify(regra));

// Reinvestigar a mesma regra sem mandar o campo não pode apagar a etiqueta (tela antiga).
saveAutoReplyConfig({ keywords: [{ id: 'kw_site', words: 'site, catálogo', reply: 'Oi {nome}! Te mando o catálogo.', enabled: true }] });
check('editar a regra sem o campo mantém a etiqueta', getAutoReplyConfig().keywords[0]?.tag === 'site');

// Mensagem do cliente: responde e marca o contato.
const enviados = [];
const send = async (text) => {
  enviados.push(text);
  return { sent: true };
};
const r1 = await handleInboundMessage({ phone: TELEFONE, name: 'Ana', text: 'vim pelo site, quero o catálogo', send });
check('respondeu a palavra-chave', enviados.length === 1 && /catálogo/i.test(enviados[0] || ''), JSON.stringify(enviados));
const contato = db.prepare('SELECT * FROM contacts WHERE phone = ?').get(TELEFONE);
const dossier = JSON.parse(contato?.dossier_json || '{}');
check('contato ganhou a etiqueta no dossiê', Array.isArray(dossier.tags) && dossier.tags.includes('site'), JSON.stringify(dossier));
check('contato ficou na etapa de entrada (nada de mover funil)', contato?.stage === 'novo', String(contato?.stage));

// Segunda mensagem com a mesma palavra: a etiqueta não duplica.
await handleInboundMessage({ phone: TELEFONE, name: 'Ana', text: 'vi no site o valor', send });
const dossier2 = JSON.parse(db.prepare('SELECT dossier_json FROM contacts WHERE phone = ?').get(TELEFONE).dossier_json || '{}');
check('etiqueta não duplica', dossier2.tags.filter((t) => t === 'site').length === 1, JSON.stringify(dossier2.tags));

// Regra sem etiqueta continua igual: responde e não marca nada.
saveAutoReplyConfig({ keywords: [{ id: 'kw_preco', words: 'preço, valor', reply: 'Já te passo os valores.', enabled: true }] });
const r2 = await handleInboundMessage({ phone: '5511977776666', name: 'Bruno', text: 'qual o valor?', send });
const contato2 = db.prepare('SELECT dossier_json FROM contacts WHERE phone = ?').get('5511977776666');
const d2 = JSON.parse(contato2?.dossier_json || '{}');
check('regra sem etiqueta não marca o contato', !Array.isArray(d2.tags) || d2.tags.length === 0, JSON.stringify(d2));
check('regra sem etiqueta ainda responde', Boolean(r2?.contactId));

console.log(`\n[ETIQUETA] ${passou}/${passou} verificações passaram.`);
