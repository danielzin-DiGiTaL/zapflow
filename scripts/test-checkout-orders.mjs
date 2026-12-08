// ============================================================================
// Teste isolado (:memory:) — Pedido do site/Console entrando no CRM antes do
// pagamento, com idempotência, financeiro pendente e nenhuma mensagem enviada.
//
// Rode com: NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 node scripts/test-checkout-orders.mjs
// ============================================================================

process.env.NODE_ENV = 'test';
process.env.ZAPFLOW_TEST_MEMORY = '1';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';

const { db, DB_PATH } = await import('../server/db.mjs');
if (DB_PATH !== ':memory:') {
  throw new Error(`Abortado: teste isolado exige DB_PATH === ':memory:', recebido ${DB_PATH}`);
}

const { initTrackingV3Schema } = await import('../server/tracking-v3.mjs');
initTrackingV3Schema();

const {
  createCheckoutOrder,
  markCheckoutOrderPaid,
  listCheckoutOrders,
  registerCheckoutOrderRoutes,
} = await import('../server/checkout-orders.mjs');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const count = (table) => Number(db.prepare(`SELECT COUNT(*) as n FROM ${table}`).get()?.n || 0);
const messagesBefore = count('messages');

console.log('\n[CHECKOUT] Pedido do site entra no CRM antes do pagamento...\n');

const basePayload = () => ({
  external_id: 'bridgenf-2026-000001',
  customer: {
    name: 'Padaria Pão Quente Ltda',
    phone: '(62) 99999-0001',
    email: 'financeiro@paoquente.com.br',
    doc: '12.345.678/0001-90',
    company: 'Padaria Pão Quente',
    city: 'Goiânia',
  },
  item_name: 'Nota Fiscal 2027 — Plano Fundador',
  quantity: 1,
  total_amount: 397.9,
  notes: 'Plano fundador travado por 24 meses',
  source: 'console-bridgenf',
});

await test('cria contato e pedido com pagamento pendente', () => {
  const out = createCheckoutOrder(basePayload(), { actor: 'api:Console BridgeNF' });
  assert.equal(out.replay, false);
  assert.equal(out.order.payment_status, 'pending');
  assert.equal(out.order.op_stage, 'recebido');
  assert.equal(out.order.stock_state, 'none');
  assert.equal(out.order.external_id, 'bridgenf-2026-000001');
  assert.equal(out.order.source, 'console-bridgenf');
  assert.equal(Number(out.order.total_amount), 397.9);
  assert.equal(out.contact.phone, '5562999990001');
  assert.equal(out.contact.stage, 'proposta', 'pedido pendente não é venda fechada');
  const savedContact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(out.contact.id);
  assert.equal(savedContact.email, 'financeiro@paoquente.com.br');
  assert.equal(savedContact.doc, '12345678000190');
  assert.equal(savedContact.city, 'Goiânia');
  assert.ok(out.financeEntryId, 'gera título a receber no Financeiro 3.0');

  const entry = db.prepare('SELECT * FROM fin_entries WHERE id = ?').get(out.financeEntryId);
  assert.equal(entry.status, 'pending');
  assert.equal(Number(entry.amount_cents), 39790);
  assert.equal(entry.origin_type, 'order');
  assert.equal(entry.order_id, out.order.id);
});

await test('reenvio do mesmo external_id não duplica pedido nem financeiro', () => {
  const ordersBefore = count('orders');
  const entriesBefore = count('fin_entries');
  const out = createCheckoutOrder(basePayload(), { actor: 'api:Console BridgeNF' });
  assert.equal(out.replay, true);
  assert.equal(count('orders'), ordersBefore);
  assert.equal(count('fin_entries'), entriesBefore);
  assert.equal(db.prepare("SELECT COUNT(*) as n FROM orders WHERE external_id = 'bridgenf-2026-000001'").get().n, 1);
});

await test('Idempotency-Key também protege pedido sem external_id', () => {
  const payload = basePayload();
  delete payload.external_id;
  const first = createCheckoutOrder(payload, { idempotencyKey: 'console-abc-123' });
  const second = createCheckoutOrder(payload, { idempotencyKey: 'console-abc-123' });
  assert.equal(first.replay, false);
  assert.equal(second.replay, true);
  assert.equal(second.order.id, first.order.id);
});

await test('mesmo telefone em pedido novo reaproveita o contato, sem duplicar cliente', () => {
  const contactsBefore = count('contacts');
  const payload = basePayload();
  payload.external_id = 'bridgenf-2026-000002';
  payload.item_name = 'Nota Fiscal 2027 — Plano Fundador (2ª empresa)';
  const out = createCheckoutOrder(payload, { actor: 'api:Console BridgeNF' });
  assert.equal(out.replay, false);
  assert.equal(count('contacts'), contactsBefore);
  assert.equal(out.contact.phone, '5562999990001');
});

await test('telefone ausente é rejeitado com 422 (sem criar contato órfão)', () => {
  const contactsBefore = count('contacts');
  const payload = basePayload();
  payload.external_id = 'bridgenf-2026-000003';
  payload.customer.phone = '';
  assert.throws(() => createCheckoutOrder(payload, { actor: 'api:teste' }), (err) => {
    assert.equal(err.statusCode, 422);
    assert.equal(err.code, 'PHONE_REQUIRED');
    return true;
  });
  assert.equal(count('contacts'), contactsBefore);
});

await test('valor inválido e item vazio são rejeitados', () => {
  const badAmount = basePayload();
  badAmount.external_id = 'bridgenf-2026-000004';
  badAmount.total_amount = 'trezentos';
  assert.throws(() => createCheckoutOrder(badAmount, { actor: 'api:teste' }), (err) => err.statusCode === 422);

  const noItem = basePayload();
  noItem.external_id = 'bridgenf-2026-000005';
  noItem.item_name = '';
  assert.throws(() => createCheckoutOrder(noItem, { actor: 'api:teste' }), (err) => err.statusCode === 422);
});

await test('pagamento confirmado fecha o pedido, o financeiro e o funil', () => {
  const created = listCheckoutOrders({ external_id: 'bridgenf-2026-000002' })[0];
  const out = markCheckoutOrderPaid(created.id, { payment_ref: 'MP-998877', paid_at: '2026-12-07T12:00:00.000Z' }, { actor: 'api:Console BridgeNF' });
  assert.equal(out.order.payment_status, 'paid');
  assert.equal(out.order.paid_at, '2026-12-07T12:00:00.000Z');
  assert.equal(out.order.payment_ref, 'MP-998877');
  assert.equal(out.contact.stage, 'fechado');

  const entry = db.prepare("SELECT * FROM fin_entries WHERE origin_type = 'order' AND origin_ref_id = ?").get(out.order.id);
  assert.equal(entry.status, 'paid');
  assert.equal(Number(entry.paid_cents), Number(entry.amount_cents));
});

await test('confirmar pagamento duas vezes é idempotente', () => {
  const order = listCheckoutOrders({ external_id: 'bridgenf-2026-000002' })[0];
  const out = markCheckoutOrderPaid(order.id, { payment_ref: 'MP-998877' }, { actor: 'api:Console BridgeNF' });
  assert.equal(out.replay, true);
  assert.equal(out.order.payment_status, 'paid');
});

await test('pedido inexistente devolve 404', () => {
  assert.throws(() => markCheckoutOrderPaid('ord_nao_existe', {}, { actor: 'api:teste' }), (err) => err.statusCode === 404);
});

await test('nenhuma mensagem ao cliente foi criada em todo o fluxo', () => {
  assert.equal(count('messages'), messagesBefore);
});

await test('estoque não é movimentado por pedido da API', () => {
  const moves = count('stock_movements');
  assert.equal(moves, 0);
});

await test('API com Bearer: 401 sem chave, 201 com chave, leitura por external_id', async () => {
  const rawKey = `zf_${crypto.randomBytes(16).toString('hex')}`;
  db.prepare('INSERT INTO api_keys (id, name, prefix, key_hash, active, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(
    'key_test_console',
    'Console BridgeNF',
    rawKey.slice(0, 10),
    crypto.createHash('sha256').update(rawKey).digest('hex'),
    new Date().toISOString()
  );

  const app = express();
  app.use(express.json());
  registerCheckoutOrderRoutes(app);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const noAuth = await fetch(`${base}/api/v1/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noAuth.status, 401);

    const payload = basePayload();
    payload.external_id = 'bridgenf-2026-http-1';
    payload.customer = { ...payload.customer, phone: '(62) 98888-0002', name: 'Mercado Bom Preço' };

    const created = await fetch(`${base}/api/v1/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify(payload),
    });
    const body = await created.json();
    assert.equal(created.status, 201);
    assert.equal(body.ok, true);
    assert.equal(body.order.payment_status, 'pending');
    assert.equal(body.contact.phone, '5562988880002');

    const replay = await fetch(`${base}/api/v1/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify(payload),
    });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).replay, true);

    const list = await fetch(`${base}/api/v1/orders?external_id=bridgenf-2026-http-1`, {
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    const listed = await list.json();
    assert.equal(listed.count, 1);

    const bad = await fetch(`${base}/api/v1/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rawKey}` },
      body: JSON.stringify({ ...payload, external_id: 'bridgenf-http-sem-telefone', customer: { name: 'Sem Telefone' } }),
    });
    assert.equal(bad.status, 422);
    assert.equal((await bad.json()).code, 'PHONE_REQUIRED');
  } finally {
    server.close();
  }
});

console.log(`\n[CHECKOUT] ${passed}/${passed} testes passaram.\n`);
