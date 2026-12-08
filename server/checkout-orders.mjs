// ============================================================================
// ZapFlow OS — Entrada de pedidos do site/Console (antes do pagamento)
//
// Objetivo: quando uma empresa se cadastra no site (BridgeNF & cia) e gera um
// pedido, o CRM recebe contato + pedido com pagamento pendente ANTES do
// pagamento. Não envia nenhuma mensagem ao cliente: apenas grava.
//
// Contrato completo em docs/INTEGRACAO-PEDIDOS-CONSOLE.md
// ============================================================================

import crypto from 'node:crypto';
import { db, uid } from './db.mjs';
import { syncOrderToFinance } from './finance-v3.mjs';
import { recordKanbanHistory, getValidStages } from './kanban.mjs';
import { authenticateApiKey } from './garimpo-system.mjs';

const MAX_ITEMS_TEXT = 200;
const MAX_NOTES = 1000;

export function initCheckoutOrderSchema() {
  try { db.exec('ALTER TABLE orders ADD COLUMN external_id TEXT'); } catch {}
  try { db.exec("ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE orders ADD COLUMN payment_ref TEXT NOT NULL DEFAULT ''"); } catch {}
  // Garante a ficha do contato mesmo em base que ainda não rodou a migração de rastreamento.
  try { db.exec("ALTER TABLE contacts ADD COLUMN email TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE contacts ADD COLUMN doc TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE contacts ADD COLUMN city TEXT NOT NULL DEFAULT ''"); } catch {}
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_external_id ON orders(external_id) WHERE external_id IS NOT NULL AND external_id <> ''"
  );
}

initCheckoutOrderSchema();

function httpError(statusCode, message, code = '') {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function text(value, max = 160) {
  return String(value ?? '').trim().slice(0, max);
}

function digits(value) {
  return String(value ?? '').replace(/\D/g, '');
}

export function normalizePhone(raw) {
  let d = digits(raw);
  if (!d) throw httpError(422, 'customer.phone é obrigatório: o CRM é de WhatsApp e usa o telefone como identidade.', 'PHONE_REQUIRED');
  if (d.length === 10 || d.length === 11) d = `55${d}`;
  if (d.length < 10 || d.length > 15) throw httpError(422, 'customer.phone inválido: envie DDD + número (10 a 15 dígitos).', 'PHONE_INVALID');
  return d;
}

function money(value, field) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw httpError(422, `${field} deve ser um número maior ou igual a zero.`, 'AMOUNT_INVALID');
  return Math.round(n * 100) / 100;
}

function normalizeEmail(raw) {
  const e = text(raw, 160).toLowerCase();
  if (!e) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw httpError(422, 'customer.email inválido.', 'EMAIL_INVALID');
  return e;
}

function normalizeDoc(raw) {
  return digits(raw).slice(0, 14);
}

// Telefone gravado sem máscara, para comparar com o que chega da API.
const PHONE_NORMALIZED_SQL =
  "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '+', ''), '-', ''), ' ', ''), '.', ''), '(', ''), ')', '')";

function findContactByPhone(phone) {
  // Aceita base antiga com número local (sem 55) ou com máscara.
  const candidates = [phone];
  if (phone.startsWith('55') && phone.length >= 12) {
    candidates.push(phone.slice(-11), phone.slice(-10));
  }
  const stmt = db.prepare(
    `SELECT * FROM contacts
     WHERE phone = ?
        OR ${PHONE_NORMALIZED_SQL} = ?
     LIMIT 1`
  );
  for (const candidate of candidates) {
    const found = stmt.get(candidate, candidate);
    if (found) return found;
  }
  return undefined;
}

function mergeDossier(currentJson, patch) {
  let current = {};
  try { current = JSON.parse(currentJson || '{}') || {}; } catch {}
  return JSON.stringify({ ...current, ...patch });
}

function fillContactFields(contactId, { email, doc, city }) {
  if (email) {
    try { db.prepare("UPDATE contacts SET email = ? WHERE id = ? AND (email IS NULL OR email = '')").run(email, contactId); } catch {}
  }
  if (doc) {
    try { db.prepare("UPDATE contacts SET doc = ? WHERE id = ? AND (doc IS NULL OR doc = '')").run(doc, contactId); } catch {}
  }
  if (city) {
    try { db.prepare("UPDATE contacts SET city = ? WHERE id = ? AND (city IS NULL OR city = '')").run(city, contactId); } catch {}
  }
}

function dedupeKey(payload, idempotencyHeader) {
  const explicit = text(payload.external_id, 120) || text(idempotencyHeader, 120);
  if (explicit) return explicit;
  const day = new Date().toISOString().slice(0, 10);
  const seed = [
    normalizePhone(payload?.customer?.phone),
    normalizeEmail(payload?.customer?.email),
    text(payload.item_name, MAX_ITEMS_TEXT),
    money(payload.total_amount, 'total_amount').toFixed(2),
    day,
  ].join('|');
  return `auto:${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
}

function currentOrder(orderId) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
}

function contactPublic(contact) {
  if (!contact) return null;
  return {
    id: contact.id,
    name: contact.name,
    phone: contact.phone,
    email: contact.email || '',
    stage: contact.stage,
    deal_value: Number(contact.deal_value || 0),
  };
}

function moveContactStage(contact, toStage, { actor, note, meta }) {
  const valid = getValidStages('commercial').map((s) => s.id);
  if (!valid.includes(toStage) || contact.stage === toStage) return contact.stage;
  const fromStage = contact.stage;
  db.prepare('UPDATE contacts SET stage = ?, updated_at = ? WHERE id = ?').run(toStage, new Date().toISOString(), contact.id);
  recordKanbanHistory({
    board: 'commercial',
    entityId: contact.id,
    entityName: contact.name,
    fromStage,
    toStage,
    actor,
    note,
    meta,
  });
  return toStage;
}

/**
 * Cria (ou reaproveita, quando o mesmo pedido é reenviado) contato + pedido
 * com pagamento pendente. Idempotente por external_id / Idempotency-Key.
 */
export function createCheckoutOrder(payload = {}, { actor = 'console', idempotencyKey = '' } = {}) {
  const customer = payload.customer && typeof payload.customer === 'object' ? payload.customer : {};
  const name = text(customer.name || payload.customer_name, 120);
  if (name.length < 2) throw httpError(422, 'customer.name é obrigatório (mínimo 2 caracteres).', 'NAME_REQUIRED');

  const phone = normalizePhone(customer.phone);
  const email = normalizeEmail(customer.email);
  const doc = normalizeDoc(customer.doc || customer.cnpj || customer.cpf);

  const itemName = text(payload.item_name || payload.item, MAX_ITEMS_TEXT);
  if (!itemName) throw httpError(422, 'item_name é obrigatório: descreva o que está sendo pedido.', 'ITEM_REQUIRED');

  const quantity = Math.max(1, Math.min(999, Math.trunc(Number(payload.quantity) || 1)));
  const totalAmount = money(payload.total_amount, 'total_amount');
  const notes = text(payload.notes, MAX_NOTES);
  const externalId = dedupeKey(payload, idempotencyKey);
  const source = text(payload.source || 'console', 60) || 'console';
  const company = text(customer.company || payload.company, 160);
  const city = text(customer.city, 80);

  const replay = db
    .prepare("SELECT * FROM orders WHERE external_id = ? AND external_id <> ''")
    .get(externalId);
  if (replay) {
    const contact = replay.contact_id ? db.prepare('SELECT * FROM contacts WHERE id = ?').get(replay.contact_id) : null;
    return { order: replay, contact: contactPublic(contact), financeEntryId: null, replay: true };
  }

  const now = new Date().toISOString();
  let contact = findContactByPhone(phone);
  const contactCreated = !contact;
  if (!contact) {
    const id = uid('cnt');
    db.prepare(
      `INSERT INTO contacts (id, name, phone, stage, niche, deal_value, dossier_json, email, doc, city, last_message_at, created_at)
       VALUES (?, ?, ?, 'novo', 'geral', 0, ?, ?, ?, ?, NULL, ?)`
    ).run(
      id,
      name,
      phone,
      mergeDossier('{}', {
        source,
        external_id: externalId,
        company,
        doc,
        city,
        email,
        created_by: actor,
      }),
      email,
      doc,
      city,
      now
    );
    contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(id);
  } else {
    db.prepare('UPDATE contacts SET dossier_json = ?, updated_at = ? WHERE id = ?').run(
      mergeDossier(contact.dossier_json, {
        source,
        external_id: externalId,
        ...(company ? { company } : {}),
        ...(doc ? { doc } : {}),
        ...(city ? { city } : {}),
        ...(email ? { email } : {}),
      }),
      now,
      contact.id
    );
    fillContactFields(contact.id, { email, doc, city });
    contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(contact.id);
  }

  const orderId = uid('ord');
  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO orders
        (id, contact_id, customer_name, product_id, variant_id, item_name, quantity, total_amount, op_stage, notes,
         stock_state, external_id, source, payment_status, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'recebido', ?, 'none', ?, ?, 'pending', ?, ?)`
    ).run(orderId, contact.id, name, itemName, quantity, totalAmount, notes, externalId, source, now, now);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    if (String(err?.message || '').includes('UNIQUE')) {
      const existing = db.prepare('SELECT * FROM orders WHERE external_id = ?').get(externalId);
      if (existing) {
        const c = existing.contact_id ? db.prepare('SELECT * FROM contacts WHERE id = ?').get(existing.contact_id) : null;
        return { order: existing, contact: contactPublic(c), financeEntryId: null, replay: true };
      }
    }
    throw err;
  }

  // Sem mexer em estágio fechado: pedido pendente não é venda fechada.
  if (contact.stage !== 'fechado') {
    db.prepare('UPDATE contacts SET deal_value = ?, updated_at = ? WHERE id = ?').run(totalAmount, now, contact.id);
    moveContactStage(contact, 'proposta', {
      actor,
      note: `Pedido ${externalId} recebido do site — aguardando pagamento.`,
      meta: { orderId, externalId, totalAmount, source },
    });
  }

  let financeEntryId = null;
  try {
    financeEntryId = syncOrderToFinance(currentOrder(orderId));
  } catch {}

  recordKanbanHistory({
    board: 'operational',
    entityId: orderId,
    entityName: `${name} · ${itemName}`,
    fromStage: null,
    toStage: 'recebido',
    actor,
    note: `Pedido do site registrado (${source}) — pagamento pendente.`,
    meta: { externalId, totalAmount, quantity, financeEntryId, contactCreated },
  });

  const saved = currentOrder(orderId);
  return {
    order: saved,
    contact: contactPublic(db.prepare('SELECT * FROM contacts WHERE id = ?').get(contact.id)),
    financeEntryId,
    replay: false,
  };
}

/**
 * Confirma o pagamento de um pedido criado pelo site. Idempotente.
 * Não cria cobrança, não envia mensagem: só registra o que o Console confirmou.
 */
export function markCheckoutOrderPaid(orderId, payload = {}, { actor = 'console' } = {}) {
  const order = currentOrder(orderId);
  if (!order) throw httpError(404, 'Pedido não encontrado.', 'ORDER_NOT_FOUND');

  const status = text(payload.status, 20).toLowerCase();
  if (status && status !== 'paid') {
    throw httpError(422, 'Esta rota só confirma pagamento. Estorno é ação manual no Financeiro.', 'UNSUPPORTED_STATUS');
  }

  if (order.payment_status === 'paid') {
    return {
      order,
      contact: contactPublic(order.contact_id ? db.prepare('SELECT * FROM contacts WHERE id = ?').get(order.contact_id) : null),
      replay: true,
    };
  }

  const now = new Date().toISOString();
  const paidAt = text(payload.paid_at, 40) || now;
  if (Number.isNaN(Date.parse(paidAt))) throw httpError(422, 'paid_at deve ser uma data ISO válida.', 'PAID_AT_INVALID');
  const paymentRef = text(payload.payment_ref || payload.payment_id, 120);

  db.prepare("UPDATE orders SET payment_status = 'paid', paid_at = ?, payment_ref = ?, updated_at = ? WHERE id = ?").run(
    paidAt,
    paymentRef,
    now,
    orderId
  );

  try { syncOrderToFinance(currentOrder(orderId)); } catch {}

  const contact = order.contact_id ? db.prepare('SELECT * FROM contacts WHERE id = ?').get(order.contact_id) : null;
  if (contact) {
    const nextStage = contact.stage === 'fechado' ? contact.stage : 'fechado';
    if (nextStage === 'fechado' && contact.stage !== 'fechado') {
      db.prepare('UPDATE contacts SET deal_value = ?, updated_at = ? WHERE id = ?').run(
        Number(order.total_amount || 0),
        now,
        contact.id
      );
      moveContactStage(contact, 'fechado', {
        actor,
        note: `Pagamento confirmado pelo Console (${paymentRef || 'sem referência'}).`,
        meta: { orderId, paymentRef, totalAmount: Number(order.total_amount || 0) },
      });
    }
  }

  return {
    order: currentOrder(orderId),
    contact: contactPublic(contact ? db.prepare('SELECT * FROM contacts WHERE id = ?').get(contact.id) : null),
    replay: false,
  };
}

export function listCheckoutOrders(filters = {}) {
  const where = [];
  const params = [];
  if (filters.external_id) { where.push('external_id = ?'); params.push(text(filters.external_id, 120)); }
  if (filters.contact_id) { where.push('contact_id = ?'); params.push(text(filters.contact_id, 60)); }
  if (filters.payment_status) { where.push('payment_status = ?'); params.push(text(filters.payment_status, 20)); }
  if (filters.since) { where.push('created_at >= ?'); params.push(text(filters.since, 40)); }
  const limit = Math.max(1, Math.min(200, Number(filters.limit) || 50));
  const sql = `SELECT * FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ${limit}`;
  return db.prepare(sql).all(...params).map((o) => ({ ...o }));
}

export function registerCheckoutOrderRoutes(app) {
  const fail = (res, err) => {
    const status = err?.statusCode || 400;
    res.status(status).json({ ok: false, error: err?.message || 'Não foi possível registrar o pedido.', ...(err?.code ? { code: err.code } : {}) });
  };

  // Cria (ou reaproveita) contato + pedido com pagamento pendente.
  app.post('/api/v1/orders', authenticateApiKey, (req, res) => {
    try {
      const actor = `api:${req.apiKeyActor || 'console'}`;
      const out = createCheckoutOrder(req.body || {}, { actor, idempotencyKey: req.get('idempotency-key') || '' });
      res.status(out.replay ? 200 : 201).json({
        ok: true,
        replay: out.replay,
        order: out.order,
        contact: out.contact,
        finance_entry_id: out.financeEntryId,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  // Consulta de pedidos (verificação e conciliação).
  app.get('/api/v1/orders', authenticateApiKey, (req, res) => {
    try {
      const orders = listCheckoutOrders(req.query || {});
      res.json({ ok: true, orders, count: orders.length });
    } catch (err) {
      fail(res, err);
    }
  });

  app.get('/api/v1/orders/:id', authenticateApiKey, (req, res) => {
    const order = currentOrder(req.params.id);
    if (!order) return res.status(404).json({ ok: false, error: 'Pedido não encontrado.', code: 'ORDER_NOT_FOUND' });
    res.json({ ok: true, order });
  });

  // Confirma pagamento já recebido pelo Console. Não cobra e não envia mensagem.
  app.post('/api/v1/orders/:id/payment', authenticateApiKey, (req, res) => {
    try {
      const actor = `api:${req.apiKeyActor || 'console'}`;
      const out = markCheckoutOrderPaid(req.params.id, req.body || {}, { actor });
      res.json({ ok: true, replay: out.replay, order: out.order, contact: out.contact });
    } catch (err) {
      fail(res, err);
    }
  });
}
