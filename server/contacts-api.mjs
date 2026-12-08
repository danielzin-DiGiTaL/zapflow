// ============================================================================
// ZapFlow OS — Cadastro de contato por API (site/Console)
//
// Só a ficha do cliente: cria ou completa o contato pelo telefone. Não cria
// pedido, não lança financeiro, não move etapa, não envia mensagem e não
// dispara IA. Complementa o GET /api/v1/contacts que já existia.
//
// Contrato: docs/INTEGRACAO-CONTATOS-CONSOLE.md
// ============================================================================

import { db, uid } from './db.mjs';
import { authenticateApiKey } from './garimpo-system.mjs';

export function initContactsApiSchema() {
  // Bases antigas podem não ter estes campos (a migração de rastreamento os cria).
  try { db.exec("ALTER TABLE contacts ADD COLUMN email TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE contacts ADD COLUMN doc TEXT NOT NULL DEFAULT ''"); } catch {}
  try { db.exec("ALTER TABLE contacts ADD COLUMN city TEXT NOT NULL DEFAULT ''"); } catch {}
}

initContactsApiSchema();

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

// Telefone gravado sem máscara, para comparar com o que chega da API.
const PHONE_NORMALIZED_SQL =
  "REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(phone, '+', ''), '-', ''), ' ', ''), '.', ''), '(', ''), ')', '')";

export function normalizeContactPhone(raw) {
  let d = digits(raw);
  if (!d) throw httpError(422, 'phone é obrigatório: o CRM usa o telefone como identidade.', 'PHONE_REQUIRED');
  if (d.length === 10 || d.length === 11) d = `55${d}`;
  if (d.length < 10 || d.length > 15) throw httpError(422, 'phone inválido: envie DDD + número (10 a 15 dígitos).', 'PHONE_INVALID');
  return d;
}

function normalizeEmail(raw) {
  const e = text(raw, 160).toLowerCase();
  if (!e) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw httpError(422, 'email inválido.', 'EMAIL_INVALID');
  return e;
}

function mergeDossier(currentJson, patch) {
  let current = {};
  try { current = JSON.parse(currentJson || '{}') || {}; } catch {}
  return JSON.stringify({ ...current, ...patch });
}

function findByPhone(phone) {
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

function publicContact(contact) {
  return {
    id: contact.id,
    name: contact.name,
    phone: contact.phone,
    email: contact.email || '',
    stage: contact.stage,
    created_at: contact.created_at,
  };
}

/**
 * Cria o contato se o telefone é novo; se já existe, só completa o que está
 * vazio. Nunca altera etapa, valor de negociação ou histórico.
 */
export function upsertContact(payload = {}, { actor = 'console' } = {}) {
  const name = text(payload.name || payload.customer_name, 120);
  const phone = normalizeContactPhone(payload.phone || payload.customer?.phone);
  const email = normalizeEmail(payload.email || payload.customer?.email);
  const doc = digits(payload.doc || payload.cnpj || payload.cpf || payload.customer?.doc).slice(0, 14);
  const company = text(payload.company || payload.customer?.company, 160);
  const city = text(payload.city || payload.customer?.city, 80);
  const source = text(payload.source, 60) || 'console';
  const externalId = text(payload.external_id, 120);
  const now = new Date().toISOString();

  const existing = findByPhone(phone);

  if (existing) {
    const isEmpty = (v) => v === undefined || v === null || String(v).trim() === '';
    const patch = {
      ...(company ? { company } : {}),
      ...(externalId ? { external_id: externalId } : {}),
    };
    db.prepare('UPDATE contacts SET dossier_json = ? WHERE id = ?').run(
      mergeDossier(existing.dossier_json, { source, ...patch }),
      existing.id
    );
    if (email && isEmpty(existing.email)) {
      db.prepare('UPDATE contacts SET email = ? WHERE id = ?').run(email, existing.id);
    }
    if (doc && isEmpty(existing.doc)) {
      db.prepare('UPDATE contacts SET doc = ? WHERE id = ?').run(doc, existing.id);
    }
    if (city && isEmpty(existing.city)) {
      db.prepare('UPDATE contacts SET city = ? WHERE id = ?').run(city, existing.id);
    }
    return { created: false, contact: publicContact(db.prepare('SELECT * FROM contacts WHERE id = ?').get(existing.id)) };
  }

  if (name.length < 2) {
    throw httpError(422, 'name é obrigatório para contato novo (mínimo 2 caracteres).', 'NAME_REQUIRED');
  }

  const id = uid('cnt');
  db.prepare(
    `INSERT INTO contacts (id, name, phone, stage, niche, deal_value, dossier_json, email, doc, city, last_message_at, created_at)
     VALUES (?, ?, ?, 'novo', 'geral', 0, ?, ?, ?, ?, NULL, ?)`
  ).run(
    id,
    name,
    phone,
    mergeDossier('{}', { source, ...(company ? { company } : {}), ...(externalId ? { external_id: externalId } : {}), created_by: actor }),
    email,
    doc,
    city,
    now
  );

  return { created: true, contact: publicContact(db.prepare('SELECT * FROM contacts WHERE id = ?').get(id)) };
}

export function registerContactsApiRoutes(app) {
  const fail = (res, err) => {
    const status = err?.statusCode || 400;
    res.status(status).json({ ok: false, error: err?.message || 'Não foi possível salvar o contato.', ...(err?.code ? { code: err.code } : {}) });
  };

  // Cria ou completa o contato pelo telefone. Sem pedido, sem financeiro, sem mensagem.
  app.post('/api/v1/contacts', authenticateApiKey, (req, res) => {
    try {
      const out = upsertContact(req.body || {}, { actor: `api:${req.apiKeyActor || 'console'}` });
      res.status(out.created ? 201 : 200).json({ ok: true, created: out.created, contact: out.contact });
    } catch (err) {
      fail(res, err);
    }
  });
}
