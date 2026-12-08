// ============================================================================
// Teste isolado (:memory:) — POST /api/v1/contacts (só a ficha do contato)
// Não cria pedido, não lança financeiro, não move etapa, não envia mensagem.
//
// NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 node scripts/test-contacts-api.mjs
// ============================================================================

process.env.NODE_ENV = 'test';
process.env.ZAPFLOW_TEST_MEMORY = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';

const { db, DB_PATH, uid } = await import('../server/db.mjs');
if (DB_PATH !== ':memory:') {
  throw new Error(`Abortado: teste isolado exige DB_PATH === ':memory:', recebido ${DB_PATH}`);
}

const { upsertContact, registerContactsApiRoutes } = await import('../server/contacts-api.mjs');
await import('../server/finance-v3.mjs'); // cria fin_entries (inicialização no import)
await import('../server/kanban.mjs'); // cria kanban_history

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const count = (table) => Number(db.prepare(`SELECT COUNT(*) as n FROM ${table}`).get()?.n || 0);
const baseline = {
  messages: count('messages'),
  orders: count('orders'),
  finEntries: count('fin_entries'),
  kanban: count('kanban_history'),
};

console.log('\n[CONTATOS] POST /api/v1/contacts — só a ficha, nada além...\n');

await test('cria contato novo em "novo", com telefone normalizado', () => {
  const out = upsertContact(
    {
      name: 'Mercado Bom Preço Ltda',
      phone: '(62) 98888-0002',
      email: 'contato@bompreco.com.br',
      doc: '12.345.678/0001-90',
      company: 'Mercado Bom Preço',
      city: 'Goiânia',
      source: 'console-bridgenf',
      external_id: 'cad-0001',
    },
    { actor: 'api:Console BridgeNF' }
  );
  assert.equal(out.created, true);
  assert.equal(out.contact.stage, 'novo');
  assert.equal(out.contact.phone, '5562988880002');
  assert.equal(out.contact.email, 'contato@bompreco.com.br');

  const row = db.prepare('SELECT * FROM contacts WHERE id = ?').get(out.contact.id);
  assert.equal(row.doc, '12345678000190');
  assert.equal(row.city, 'Goiânia');
  const dossier = JSON.parse(row.dossier_json);
  assert.equal(dossier.company, 'Mercado Bom Preço');
  assert.equal(dossier.source, 'console-bridgenf');
  assert.equal(dossier.external_id, 'cad-0001');
});

await test('mesmo telefone não duplica e não sobrescreve o nome existente', () => {
  const contactsBefore = count('contacts');
  const out = upsertContact(
    { name: 'Outro Nome Qualquer', phone: '62988880002', email: 'novo@bompreco.com.br', city: 'Anápolis' },
    { actor: 'api:Console BridgeNF' }
  );
  assert.equal(out.created, false);
  assert.equal(count('contacts'), contactsBefore);
  assert.equal(out.contact.name, 'Mercado Bom Preço Ltda');
  assert.equal(out.contact.email, 'contato@bompreco.com.br', 'e-mail já preenchido não é trocado');
  const row = db.prepare('SELECT city FROM contacts WHERE id = ?').get(out.contact.id);
  assert.equal(row.city, 'Goiânia', 'cidade já preenchida não é trocada');
});

await test('contato existente em outra etapa permanece na etapa (nada de mover funil)', () => {
  const id = uid('cnt');
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO contacts (id, name, phone, stage, niche, deal_value, dossier_json, last_message_at, created_at) VALUES (?, 'Cliente Antigo', '5562977770003', 'proposta', 'geral', 500, '{}', NULL, ?)"
  ).run(id, now);

  const out = upsertContact({ name: 'Cliente Antigo ME', phone: '+55 62 97777-0003', email: 'antigo@cliente.com' }, { actor: 'api:teste' });
  assert.equal(out.created, false);
  assert.equal(out.contact.stage, 'proposta');
  const row = db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
  assert.equal(Number(row.deal_value), 500);
  assert.equal(row.email, 'antigo@cliente.com', 'e-mail vazio é completado');
});

await test('contato com telefone mascarado é reconhecido, sem duplicar', () => {
  const id = uid('cnt');
  db.prepare(
    "INSERT INTO contacts (id, name, phone, stage, niche, deal_value, dossier_json, created_at) VALUES (?, 'Padaria Máscara', '(62) 96666-0004', 'novo', 'geral', 0, '{}', ?)"
  ).run(id, new Date().toISOString());
  const out = upsertContact({ phone: '5562966660004' }, { actor: 'api:teste' });
  assert.equal(out.created, false);
  assert.equal(out.contact.id, id);
});

await test('sem telefone: 422 PHONE_REQUIRED e nada é criado', () => {
  const contactsBefore = count('contacts');
  assert.throws(() => upsertContact({ name: 'Sem Telefone' }, { actor: 'api:teste' }), (err) => {
    assert.equal(err.statusCode, 422);
    assert.equal(err.code, 'PHONE_REQUIRED');
    return true;
  });
  assert.equal(count('contacts'), contactsBefore);
});

await test('telefone curto, e-mail inválido e contato novo sem nome são recusados', () => {
  assert.throws(() => upsertContact({ name: 'X', phone: '1234' }, { actor: 'api:teste' }), (e) => e.code === 'PHONE_INVALID');
  assert.throws(() => upsertContact({ name: 'X', phone: '62988880005', email: 'sem-arroba' }, { actor: 'api:teste' }), (e) => e.code === 'EMAIL_INVALID');
  assert.throws(() => upsertContact({ phone: '62988880006' }, { actor: 'api:teste' }), (e) => e.code === 'NAME_REQUIRED');
});

await test('nada de mensagem, pedido, financeiro ou histórico de funil', () => {
  assert.equal(count('messages'), baseline.messages);
  assert.equal(count('orders'), baseline.orders);
  assert.equal(count('fin_entries'), baseline.finEntries);
  assert.equal(count('kanban_history'), baseline.kanban);
});

await test('HTTP: 401 sem chave, 201 no novo, 200 no existente', async () => {
  const rawKey = `zf_${crypto.randomBytes(16).toString('hex')}`;
  db.prepare('INSERT INTO api_keys (id, name, prefix, key_hash, active, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(
    'key_test_contatos',
    'Console BridgeNF',
    rawKey.slice(0, 10),
    crypto.createHash('sha256').update(rawKey).digest('hex'),
    new Date().toISOString()
  );

  const app = express();
  app.use(express.json());
  registerContactsApiRoutes(app);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const payload = { name: 'Auto Peças Central', phone: '(62) 95555-0007', email: 'central@autopecas.com', source: 'console-bridgenf' };

  try {
    const noAuth = await fetch(`${base}/api/v1/contacts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(noAuth.status, 401);

    const first = await fetch(`${base}/api/v1/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify(payload),
    });
    const firstBody = await first.json();
    assert.equal(first.status, 201);
    assert.equal(firstBody.created, true);
    assert.equal(firstBody.contact.phone, '5562955550007');

    const second = await fetch(`${base}/api/v1/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify(payload),
    });
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.equal(secondBody.created, false);
    assert.equal(secondBody.contact.id, firstBody.contact.id);

    const bad = await fetch(`${base}/api/v1/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify({ name: 'Sem fone' }),
    });
    assert.equal(bad.status, 422);
    assert.equal((await bad.json()).code, 'PHONE_REQUIRED');
  } finally {
    server.close();
  }
});

console.log(`\n[CONTATOS] ${passed}/${passed} testes passaram.\n`);
