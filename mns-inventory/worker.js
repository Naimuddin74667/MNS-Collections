// MNS Collections — Inventory Manager API
// Cloudflare Worker + D1. Deployed by .github/workflows/deploy-inventory.yml
//
// All calls: https://<worker>/?action=<name>
//   GET  ?action=setupStatus           → { needsSetup }
//   POST ?action=setup                 → create first admin (only when no users exist)
//   POST ?action=login                 → { token, user }
// Everything else needs header:  Authorization: Bearer <token>
//
// Listing content (for Amazon / Flipkart push). Written once per parent SKU (ER-001) and shared by
// all colour variants (ER-001-GLD, ER-001-SLV). "{colour}" and "{stone}" in any text are replaced per variant.
// data.status: draft | confirmed | pushed
//   GET  ?action=getListing&sku=<SKU>        → { listing } fully resolved for one SKU (text, prices, stock)
//   GET  ?action=getListing&parent=<PARENT>  → { parent, data, skus } raw shared content for editing
//   POST ?action=saveListing  { parent, data }
//   GET  ?action=exportCatalog               → { listings:[...] } every active SKU, resolved
//
// Stock is never stored directly: it is the SUM of `delta` in the movements table.
//   stock-in (purchase)  → delta > 0
//   stock-out (sale etc) → delta < 0
//   adjust               → either sign (stock count corrections)

const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000; // Workers' max for PBKDF2
const CHANNELS = ['Amazon', 'Flipkart', 'Instagram', 'WhatsApp', 'Offline', 'Damage', 'Other'];
// Same colour codes as the operations page (ER-001-GLD → Gold)
const COLOURS = { GLD: 'Gold', SLV: 'Silver', RGD: 'Rose Gold', RG: 'Rose Gold', BLK: 'Black', WHT: 'White',
  OXD: 'Oxidised', GRN: 'Green', RED: 'Red', BLU: 'Blue', PNK: 'Pink', MRN: 'Maroon', MLT: 'Multi',
  LIM: 'Lime Green', LAV: 'Lavender', AQU: 'Aqua Blue', DGN: 'Dark Green' };
// Fixed for every MNS product (imitation jewellery)
const LISTING_DEFAULTS = { brand: 'MNS Collections', manufacturer: 'MNS Collections', country_of_origin: 'Unknown',
  hsn: '7117', gst_rate: 3, amazon_tax_code: 'A_GEN_JEWELLERY' };

// ---------- schema (auto-created on first request) ----------
let tablesReady = false;
async function ensureTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      pass_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'staff',
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      category TEXT,
      image TEXT,
      cost_price REAL DEFAULT 0,
      sell_price REAL DEFAULT 0,
      mrp REAL DEFAULT 0,
      low_stock_at INTEGER DEFAULT 3,
      amazon_asin TEXT,
      flipkart_fsn TEXT,
      active INTEGER DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      delta INTEGER NOT NULL,
      channel TEXT,
      unit_price REAL DEFAULT 0,
      note TEXT,
      move_date TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mov_product ON movements(product_id)`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_mov_date ON movements(move_date)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS images (
      sku TEXT NOT NULL,
      slot INTEGER NOT NULL,
      data BLOB NOT NULL,
      bytes INTEGER NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (sku, slot))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS listings (
      parent TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')))`),
  ]);
  tablesReady = true;
}

// ---------- helpers ----------
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}
function fail(message, status = 400) { return json({ ok: false, error: message }, status); }

function toHex(bytes) { return [...bytes].map(b => b.toString(16).padStart(2, '0')).join(''); }
function fromHex(hex) { return new Uint8Array(hex.match(/.{2}/g).map(h => parseInt(h, 16))); }

async function hashPassword(password, saltHex) {
  const salt = saltHex ? fromHex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, key, 256);
  return { hash: toHex(new Uint8Array(bits)), salt: toHex(salt) };
}
// Compare without leaking timing info
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function cleanUsername(u) { return String(u || '').trim().toLowerCase(); }
function validCredentials(username, password) {
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return 'Username: 3–30 letters, numbers, . _ -';
  if (String(password || '').length < 8) return 'Password must be at least 8 characters';
  return null;
}
function num(v, def = 0) {
  if (v === null || v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function text(v, max = 500) { return v == null ? null : String(v).trim().slice(0, max) || null; }
function today() { return new Date().toISOString().slice(0, 10); }

async function createSession(db, user) {
  const token = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  await db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').bind(token, user.id, expires).run();
  // Housekeeping: drop expired sessions
  await db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(new Date().toISOString()).run();
  return token;
}

async function currentUser(db, request) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  return db.prepare(`SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id
                     WHERE s.token = ? AND s.expires_at > ?`).bind(token, new Date().toISOString()).first();
}

async function productStock(db, productId) {
  const r = await db.prepare('SELECT COALESCE(SUM(delta),0) AS stock FROM movements WHERE product_id = ?').bind(productId).first();
  return r.stock;
}

// ---------- combos ----------
// A combo (ER-001-COMBO) holds no stock of its own: it is one piece of each colour variant (ER-001-GLD + ER-001-SLV),
// so its stock is the lowest stock among those colours, and selling one takes one of each.
const isComboSku = sku => /-COMBO$/i.test(String(sku || ''));
const comboBase = sku => String(sku || '').toUpperCase().replace(/-COMBO$/, '');
function applyComboStock(rows) {
  const byBase = {};
  rows.forEach(r => { if (!isComboSku(r.sku) && r.active) { const b = skuParts(r.sku).parent; (byBase[b] = byBase[b] || []).push(r.stock); } });
  rows.forEach(r => { if (isComboSku(r.sku)) { const s = byBase[comboBase(r.sku)] || []; r.stock = s.length ? Math.max(0, Math.min(...s)) : 0; r.combo = 1; } });
  return rows;
}
async function comboParts(db, sku) {
  const base = comboBase(sku);
  const { results } = await db.prepare(`SELECT p.id, p.sku, COALESCE((SELECT SUM(delta) FROM movements WHERE product_id = p.id),0) AS stock
    FROM products p WHERE p.active = 1 AND p.sku LIKE ? ORDER BY p.sku`).bind(base + '-%').all();
  return results.filter(r => !isComboSku(r.sku) && skuParts(r.sku).parent === base);
}

// ---------- public actions ----------
async function setupStatus(db) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM users').first();
  return json({ ok: true, needsSetup: r.n === 0 });
}

async function setup(db, body) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM users').first();
  if (r.n > 0) return fail('Setup already done — please log in', 403);
  const username = cleanUsername(body.username);
  const err = validCredentials(username, body.password);
  if (err) return fail(err);
  const { hash, salt } = await hashPassword(body.password);
  const res = await db.prepare("INSERT INTO users (username, pass_hash, salt, role) VALUES (?, ?, ?, 'admin')").bind(username, hash, salt).run();
  const user = { id: res.meta.last_row_id, username, role: 'admin' };
  return json({ ok: true, token: await createSession(db, user), user });
}

async function login(db, body) {
  const username = cleanUsername(body.username);
  const row = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
  // Hash even when user is missing so response time doesn't reveal which usernames exist
  const { hash } = await hashPassword(String(body.password || ''), row ? row.salt : '00'.repeat(16));
  if (!row || !safeEqual(hash, row.pass_hash)) return fail('Wrong username or password', 401);
  const user = { id: row.id, username: row.username, role: row.role };
  return json({ ok: true, token: await createSession(db, user), user });
}

// ---------- authenticated actions ----------
async function listProducts(db) {
  const { results } = await db.prepare(`
    SELECT p.*, COALESCE(SUM(m.delta),0) AS stock
    FROM products p LEFT JOIN movements m ON m.product_id = p.id
    GROUP BY p.id ORDER BY p.active DESC, p.sku`).all();
  return json({ ok: true, products: applyComboStock(results), channels: CHANNELS });
}

async function saveProduct(db, body) {
  const sku = text(body.sku, 60);
  const name = text(body.name, 200);
  if (!sku || !name) return fail('SKU and name are required');
  const fields = [sku.toUpperCase(), name, text(body.category, 60), body.image ? String(body.image).slice(0, 400000) : null,
    num(body.cost_price), num(body.sell_price), num(body.mrp), Math.max(0, Math.round(num(body.low_stock_at, 3))),
    text(body.amazon_asin, 20), text(body.flipkart_fsn, 30), body.active === 0 || body.active === false ? 0 : 1];
  try {
    if (body.id) {
      await db.prepare(`UPDATE products SET sku=?, name=?, category=?, image=?, cost_price=?, sell_price=?, mrp=?,
        low_stock_at=?, amazon_asin=?, flipkart_fsn=?, active=?, updated_at=datetime('now') WHERE id=?`).bind(...fields, body.id).run();
      return json({ ok: true, id: body.id });
    }
    const res = await db.prepare(`INSERT INTO products (sku, name, category, image, cost_price, sell_price, mrp,
      low_stock_at, amazon_asin, flipkart_fsn, active) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).bind(...fields).run();
    const id = res.meta.last_row_id;
    // Optional opening stock when creating a product
    const opening = Math.round(num(body.opening_stock));
    if (opening > 0) {
      await db.prepare(`INSERT INTO movements (product_id, type, delta, unit_price, note, move_date, created_by)
        VALUES (?, 'in', ?, ?, 'Opening stock', ?, ?)`).bind(id, opening, num(body.cost_price), today(), body._user).run();
    }
    return json({ ok: true, id });
  } catch (e) {
    if (String(e).includes('UNIQUE')) return fail('This SKU already exists');
    throw e;
  }
}

async function deleteProduct(db, body) {
  const used = await db.prepare('SELECT COUNT(*) AS n FROM movements WHERE product_id = ?').bind(body.id).first();
  if (used.n > 0) return fail('This product has stock history — mark it inactive instead of deleting');
  await db.prepare('DELETE FROM products WHERE id = ?').bind(body.id).run();
  return json({ ok: true });
}

async function listMovements(db, url) {
  const productId = url.searchParams.get('product_id');
  const limit = Math.min(2000, Math.max(1, num(url.searchParams.get('limit'), 500)));
  const sql = `SELECT m.*, p.sku, p.name FROM movements m JOIN products p ON p.id = m.product_id
               ${productId ? 'WHERE m.product_id = ?' : ''} ORDER BY m.move_date DESC, m.id DESC LIMIT ?`;
  const stmt = productId ? db.prepare(sql).bind(productId, limit) : db.prepare(sql).bind(limit);
  const { results } = await stmt.all();
  return json({ ok: true, movements: results });
}

async function addMovement(db, body, user) {
  const product = await db.prepare('SELECT id, sku, cost_price FROM products WHERE id = ?').bind(body.product_id).first();
  if (!product) return fail('Product not found');
  const type = body.type;
  const qty = Math.round(num(body.qty));
  if (!['in', 'out', 'adjust'].includes(type)) return fail('Type must be in, out or adjust');
  if (qty === 0 || (type !== 'adjust' && qty < 0)) return fail('Enter a valid quantity');
  if (isComboSku(product.sku)) return comboSale(db, body, user, product, type, qty);

  let delta = type === 'out' ? -qty : qty;
  const stock = await productStock(db, product.id);
  if (stock + delta < 0) return fail(`Only ${stock} in stock — cannot go below zero`);

  const channel = type === 'out' ? (CHANNELS.includes(body.channel) ? body.channel : 'Other') : null;
  const unitPrice = type === 'in' ? num(body.unit_price, product.cost_price) : num(body.unit_price);
  const moveDate = /^\d{4}-\d{2}-\d{2}$/.test(body.move_date || '') ? body.move_date : today();

  await db.prepare(`INSERT INTO movements (product_id, type, delta, channel, unit_price, note, move_date, created_by)
    VALUES (?,?,?,?,?,?,?,?)`).bind(product.id, type, delta, channel, unitPrice, text(body.note), moveDate, user.username).run();
  // A purchase at a new price becomes the product's current cost price
  if (type === 'in' && body.update_cost && unitPrice > 0) {
    await db.prepare("UPDATE products SET cost_price=?, updated_at=datetime('now') WHERE id=?").bind(unitPrice, product.id).run();
  }
  return json({ ok: true, stock: stock + delta });
}

// Selling a combo records a sale of each colour variant, splitting the combo price between them
async function comboSale(db, body, user, product, type, qty) {
  if (type !== 'out') return fail('A combo has no stock of its own. Add or adjust stock on its colours instead.');
  const parts = await comboParts(db, product.sku);
  if (!parts.length) return fail('No active colour variants found for this combo');
  const short = parts.filter(p => p.stock < qty);
  if (short.length) return fail('Not enough stock: ' + short.map(p => `${p.sku} has ${p.stock}`).join(', '));
  const channel = CHANNELS.includes(body.channel) ? body.channel : 'Other';
  const unitPrice = Math.round(num(body.unit_price) / parts.length * 100) / 100;
  const moveDate = /^\d{4}-\d{2}-\d{2}$/.test(body.move_date || '') ? body.move_date : today();
  const note = text(('Combo ' + product.sku + ' ' + (body.note || '')).trim());
  await db.batch(parts.map(p => db.prepare(`INSERT INTO movements (product_id, type, delta, channel, unit_price, note, move_date, created_by)
    VALUES (?,?,?,?,?,?,?,?)`).bind(p.id, 'out', -qty, channel, unitPrice, note, moveDate, user.username)));
  return json({ ok: true, stock: Math.min(...parts.map(p => p.stock - qty)) });
}

async function deleteMovement(db, body) {
  const m = await db.prepare('SELECT * FROM movements WHERE id = ?').bind(body.id).first();
  if (!m) return fail('Entry not found');
  const stock = await productStock(db, m.product_id);
  if (stock - m.delta < 0) return fail('Deleting this entry would make stock negative');
  await db.prepare('DELETE FROM movements WHERE id = ?').bind(body.id).run();
  return json({ ok: true });
}

async function listUsers(db) {
  const { results } = await db.prepare('SELECT id, username, role, created_at FROM users ORDER BY id').all();
  return json({ ok: true, users: results });
}

async function addUser(db, body) {
  const username = cleanUsername(body.username);
  const err = validCredentials(username, body.password);
  if (err) return fail(err);
  const role = body.role === 'admin' ? 'admin' : 'staff';
  const { hash, salt } = await hashPassword(body.password);
  try {
    await db.prepare('INSERT INTO users (username, pass_hash, salt, role) VALUES (?,?,?,?)').bind(username, hash, salt, role).run();
  } catch (e) {
    if (String(e).includes('UNIQUE')) return fail('Username already taken');
    throw e;
  }
  return json({ ok: true });
}

async function deleteUser(db, body, user) {
  if (Number(body.id) === user.id) return fail("You can't delete yourself");
  await db.batch([
    db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(body.id),
    db.prepare('DELETE FROM users WHERE id = ?').bind(body.id),
  ]);
  return json({ ok: true });
}

async function changePassword(db, body, user) {
  const row = await db.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  const { hash } = await hashPassword(String(body.old_password || ''), row.salt);
  if (!safeEqual(hash, row.pass_hash)) return fail('Current password is wrong', 401);
  const err = validCredentials(user.username, body.new_password);
  if (err) return fail(err);
  const next = await hashPassword(body.new_password);
  await db.prepare('UPDATE users SET pass_hash=?, salt=? WHERE id=?').bind(next.hash, next.salt, user.id).run();
  return json({ ok: true });
}

async function logout(db, request) {
  const token = (request.headers.get('Authorization') || '').slice(7);
  await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
  return json({ ok: true });
}

// ---------- listing content ----------
function skuParts(sku) {
  const parts = String(sku || '').toUpperCase().split('-');
  const last = parts[parts.length - 1];
  if (parts.length >= 3 && /^[A-Z]{2,4}$/.test(last)) return { parent: parts.slice(0, -1).join('-'), code: last, colour: COLOURS[last] || last };
  return { parent: String(sku || '').toUpperCase(), code: '', colour: '' };
}
const LISTING_STATUSES = ['draft', 'confirmed', 'pushed'];
const fill = (v, colour, stone = '') => typeof v === 'string'
  ? v.replace(/\{colour\}/gi, colour).replace(/\{stone\}/gi, stone).replace(/[ \t]{2,}/g, ' ').trim()
  : Array.isArray(v) ? v.map(x => fill(x, colour, stone)).filter(Boolean) : v;

// Merge shared content + this SKU's own values (colour, title override) + product row
function resolveListing(p, raw) {
  const { parent, code, colour: skuColour } = skuParts(p.sku);
  const d = raw || {};
  const v = (d.variants || {})[p.sku] || {};
  const colour = v.colour || skuColour || d.colour || '';
  const stone = v.stone || '';
  const f = x => fill(x, colour, stone);
  const t = k => f(d[k] || '') || null;
  const out = {
    sku: p.sku, parent, variant_code: code || null, product_id: p.id, active: !!p.active,
    ...LISTING_DEFAULTS,
    brand: d.brand || LISTING_DEFAULTS.brand,
    title: f(v.title || d.title || p.name),
    amazon_title: f(v.title || d.amazon_title || d.title || p.name),
    flipkart_title: f(v.title || d.flipkart_title || d.title || p.name),
    bullets: f(d.bullets || []),
    description: t('description'),
    amazon_description: t('amazon_description') || t('description'),
    flipkart_description: t('flipkart_description') || t('description'),
    search_keywords: t('search_keywords'),
    colour, stone: stone || null,
    status: LISTING_STATUSES.includes(d.status) ? d.status : 'draft',
    attributes: {},
    price: { cost: p.cost_price, selling: p.sell_price, mrp: p.mrp },
    stock: p.stock, amazon_asin: p.amazon_asin, flipkart_fsn: p.flipkart_fsn,
    listing_saved: !!raw,
  };
  for (const k of ['product_type', 'jewellery_type', 'material', 'base_metal', 'plating', 'stone', 'closure', 'occasion',
    'style', 'target_audience', 'size', 'weight_g', 'pack_contents', 'care', 'warranty'])
    if (d[k] != null && d[k] !== '') out.attributes[k] = f(d[k]);
  return out;
}

async function loadListingRaw(db, parent) {
  const row = await db.prepare('SELECT data FROM listings WHERE parent = ?').bind(parent).first();
  try { return row ? JSON.parse(row.data) : null; } catch (e) { return null; }
}

async function getListing(db, url) {
  const parentQ = url.searchParams.get('parent');
  if (parentQ) {
    const parent = parentQ.toUpperCase();
    const { results } = await db.prepare("SELECT id, sku FROM products WHERE sku = ? OR sku LIKE ? ORDER BY sku").bind(parent, parent + '-%').all();
    return json({ ok: true, parent, data: await loadListingRaw(db, parent), skus: results.filter(r => skuParts(r.sku).parent === parent) });
  }
  const sku = String(url.searchParams.get('sku') || '').toUpperCase();
  const p = await db.prepare(`SELECT p.*, COALESCE((SELECT SUM(delta) FROM movements WHERE product_id = p.id),0) AS stock
    FROM products p WHERE p.sku = ?`).bind(sku).first();
  if (!p) return fail('SKU not found');
  if (isComboSku(p.sku)) { const parts = await comboParts(db, p.sku); p.stock = parts.length ? Math.max(0, Math.min(...parts.map(x => x.stock))) : 0; }
  return json({ ok: true, listing: resolveListing(p, await loadListingRaw(db, skuParts(sku).parent)) });
}

async function saveListing(db, body, user) {
  const parent = text(body.parent, 60);
  if (!parent || !body.data || typeof body.data !== 'object') return fail('parent and data are required');
  if (!LISTING_STATUSES.includes(body.data.status)) body.data.status = 'draft';
  const str = JSON.stringify(body.data);
  if (str.length > 100000) return fail('Listing text is too long');
  await db.prepare(`INSERT INTO listings (parent, data, updated_by) VALUES (?,?,?)
    ON CONFLICT(parent) DO UPDATE SET data=excluded.data, updated_by=excluded.updated_by, updated_at=datetime('now')`)
    .bind(parent.toUpperCase(), str, user.username).run();
  return json({ ok: true });
}

async function exportCatalog(db) {
  const [{ results: prods }, { results: rows }] = await Promise.all([
    db.prepare(`SELECT p.*, COALESCE(SUM(m.delta),0) AS stock FROM products p LEFT JOIN movements m ON m.product_id = p.id
                WHERE p.active = 1 GROUP BY p.id ORDER BY p.sku`).all(),
    db.prepare('SELECT parent, data FROM listings').all(),
  ]);
  const raw = Object.fromEntries(rows.map(r => { try { return [r.parent, JSON.parse(r.data)]; } catch (e) { return [r.parent, null]; } }));
  const listings = applyComboStock(prods).map(p => resolveListing(p, raw[skuParts(p.sku).parent] || null));
  return json({ ok: true, count: listings.length, listings });
}

// ---------- Amazon SP-API (admin only) ----------
// Secrets (Cloudflare → Workers → mns-inventory → Settings → Variables and Secrets), never in code:
//   SP_CLIENT_ID, SP_CLIENT_SECRET, SP_REFRESH_TOKEN  (LWA credentials of app "MNS Inventory Manager")
//   SP_SELLER_ID                                       (Merchant Token, Seller Central → Account Info)
//   GET  ?action=amzStatus                    → which secrets are set + live check (marketplace participations)
//   GET  ?action=amzGetItem&sku=<SKU>         → Amazon's copy of a listing (summaries, attributes, issues, offers)
//   POST ?action=amzSetTitle  { sku, title, productType?, validate? }   → change item_name on Amazon
//   POST ?action=amzPatch     { sku, productType, patches, validate? }  → any JSON-Patch on a listing
//   POST ?action=amzPut       { sku, productType, attributes, validate? } → create a new listing (or replace one)
// validate:true sends mode=VALIDATION_PREVIEW: Amazon checks the change but does not apply it.
const SP_HOST = 'https://sellingpartnerapi-eu.amazon.com';
const SP_MARKETPLACE = 'A21TJRUUN4KGV'; // Amazon.in
const SP_SECRETS = ['SP_CLIENT_ID', 'SP_CLIENT_SECRET', 'SP_REFRESH_TOKEN', 'SP_SELLER_ID'];
let spToken = null, spTokenExpires = 0;

function spMissing(env) { return SP_SECRETS.filter(k => !env[k]); }

async function spAccessToken(env) {
  if (spToken && Date.now() < spTokenExpires - 60000) return spToken;
  const res = await fetch('https://api.amazon.com/auth/o2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: env.SP_REFRESH_TOKEN,
      client_id: env.SP_CLIENT_ID, client_secret: env.SP_CLIENT_SECRET }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error('Amazon login failed: ' + (data.error_description || data.error || res.status));
  spToken = data.access_token; spTokenExpires = Date.now() + (data.expires_in || 3600) * 1000;
  return spToken;
}

async function spCall(env, method, path, body) {
  const missing = spMissing(env);
  if (missing.length) throw new Error('Missing Worker secrets: ' + missing.join(', '));
  const res = await fetch(SP_HOST + path, {
    method,
    headers: { 'x-amz-access-token': await spAccessToken(env), 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

const spItemPath = (env, sku) =>
  `/listings/2021-08-01/items/${encodeURIComponent(env.SP_SELLER_ID)}/${encodeURIComponent(String(sku).toUpperCase())}`;

async function amzStatus(env) {
  const missing = spMissing(env);
  const secrets = Object.fromEntries(SP_SECRETS.map(k => [k, !!env[k]]));
  if (missing.length) return json({ ok: false, secrets, error: 'Missing Worker secrets: ' + missing.join(', ') });
  const r = await spCall(env, 'GET', '/sellers/v1/marketplaceParticipations');
  const parts = (r.data.payload || []).map(p => ({ marketplace: p.marketplace && p.marketplace.id,
    name: p.marketplace && p.marketplace.name, active: p.participation && p.participation.isParticipating }));
  return json({ ok: r.ok, secrets, httpStatus: r.status, marketplaces: parts, errors: r.data.errors || null });
}

async function amzGetItem(env, url) {
  const sku = url.searchParams.get('sku');
  if (!sku) return fail('sku is required');
  const r = await spCall(env, 'GET', spItemPath(env, sku) +
    `?marketplaceIds=${SP_MARKETPLACE}&includedData=summaries,attributes,issues,offers,fulfillmentAvailability`);
  return json({ ok: r.ok, httpStatus: r.status, item: r.data });
}

async function amzPatchItem(env, sku, productType, patches, validate) {
  const q = `?marketplaceIds=${SP_MARKETPLACE}` + (validate ? '&mode=VALIDATION_PREVIEW' : '');
  const r = await spCall(env, 'PATCH', spItemPath(env, sku) + q, { productType, patches });
  return json({ ok: r.ok && r.data.status !== 'INVALID', httpStatus: r.status, validateOnly: !!validate,
    status: r.data.status, submissionId: r.data.submissionId, issues: r.data.issues || r.data.errors || [] });
}

async function amzSetTitle(env, body) {
  const sku = text(body.sku, 60), title = text(body.title, 200);
  if (!sku || !title) return fail('sku and title are required');
  if (title.length > 75) return fail('Title is ' + title.length + ' characters; Amazon allows 75');
  return amzPatchItem(env, sku, text(body.productType, 40) || 'EARRING', [{
    op: 'replace', path: '/attributes/item_name',
    value: [{ value: title, language_tag: 'en_IN', marketplace_id: SP_MARKETPLACE }],
  }], !!body.validate);
}

// Status board: every Amazon listing + every MNS product, compared. GET ?action=amzBoard
const ISSUE_HELP = {
  '8115': 'Amazon thinks this should have an offer but the condition is missing. On a parent, set skip_offer = true.',
  '100473': 'A banned phrase is used (for example "Party Wear"). Reword it.',
  '90000900': 'Amazon ignored a field that does not exist for this product type.',
  '18027': 'The main image does not meet Amazon rules (pure white background, product only).',
  '90220': 'A required field is missing.',
};
async function amzBoard(env, db) {
  const items = [];
  let next = '', guard = 0;
  do {
    const r = await spCall(env, 'GET', `/listings/2021-08-01/items/${encodeURIComponent(env.SP_SELLER_ID)}?marketplaceIds=${SP_MARKETPLACE}` +
      `&includedData=summaries,issues,offers,fulfillmentAvailability&pageSize=20` + (next ? '&pageToken=' + encodeURIComponent(next) : ''));
    if (!r.ok) return json({ ok: false, httpStatus: r.status, error: 'Amazon: ' + JSON.stringify(r.data.errors || r.data).slice(0, 300) });
    items.push(...(r.data.items || []));
    next = (r.data.pagination && r.data.pagination.nextToken) || '';
  } while (next && ++guard < 25);

  const { results: prods } = await db.prepare(`SELECT p.id, p.sku, p.name, p.sell_price, p.mrp, p.amazon_asin, p.active,
      COALESCE((SELECT SUM(delta) FROM movements WHERE product_id = p.id),0) AS stock FROM products p`).all();
  const stockOf = applyComboStock(prods);
  const bySku = Object.fromEntries(stockOf.map(p => [p.sku.toUpperCase(), p]));
  const amzSkus = items.map(i => String(i.sku).toUpperCase());

  const rows = items.map(i => {
    const sku = String(i.sku).toUpperCase();
    const s = (i.summaries || [])[0] || {};
    const st = s.status || [];
    const offer = (i.offers || [])[0];
    const fa = (i.fulfillmentAvailability || [])[0];
    const issues = (i.issues || []).map(x => ({ code: x.code, severity: x.severity, message: x.message,
      help: ISSUE_HELP[x.code] || '', fields: x.attributeNames || [] }));
    const isParent = !offer && amzSkus.some(o => o !== sku && o.startsWith(sku + '-'));
    const p = bySku[sku];
    let state, next;
    if (isParent) { state = 'parent'; next = 'Groups the colours. Nothing to sell.'; }
    else if (issues.some(x => x.severity === 'ERROR')) { state = 'problem'; next = 'Fix the error shown.'; }
    else if (!s.mainImage) { state = 'photos'; next = 'Upload photos (Hero first).'; }
    else if (st.includes('BUYABLE')) { state = (fa && fa.quantity > 0) ? 'live' : 'nostock'; next = state === 'live' ? '' : 'Add stock.'; }
    else if (!offer) { state = 'nooffer'; next = 'Offer not active yet. Wait a few hours or re-send the offer.'; }
    else { state = 'waiting'; next = 'Amazon is still processing.'; }
    if (!isParent && issues.length && state === 'live') next = 'Live, but see the warning.';
    return { sku, asin: s.asin || null, title: s.itemName || '', image: s.mainImage ? s.mainImage.link : null,
      amazonStatus: st, state, next, issues,
      amazon: { price: offer ? Number(offer.price && offer.price.amount) : null, qty: fa ? fa.quantity : null },
      ours: p ? { name: p.name, price: p.sell_price, mrp: p.mrp, stock: p.stock, asin: p.amazon_asin, active: !!p.active } : null };
  });
  // Active MNS products not on Amazon at all
  for (const p of stockOf) {
    if (!p.active || amzSkus.includes(p.sku.toUpperCase())) continue;
    rows.push({ sku: p.sku.toUpperCase(), asin: null, title: '', image: null, amazonStatus: [], state: 'notlisted',
      next: 'Not on Amazon yet.', issues: [], amazon: { price: null, qty: null },
      ours: { name: p.name, price: p.sell_price, mrp: p.mrp, stock: p.stock, asin: p.amazon_asin, active: true } });
  }
  rows.sort((a, b) => (a.state === 'notlisted') - (b.state === 'notlisted') || a.sku.localeCompare(b.sku));
  return json({ ok: true, checkedAt: new Date().toISOString(), count: rows.length, rows });
}

// ---------- product photos (stored in D1, served publicly so Amazon can fetch them) ----------
// Slot 1 = main image (Hero), slots 2–9 = other images 1–8.
// Public: GET /img/<SKU>/<slot>-<version>.jpg
//   GET  ?action=listImages&sku=<SKU>       → { images:[{slot, bytes, updated_at, url}] }
//   POST ?action=saveImage   { sku, slot, data }   (data = base64 JPEG, max 1.9 MB)
//   POST ?action=deleteImage { sku, slot }
//   POST ?action=amzPushImages { sku, validate? }  (admin) → sends the stored photos to Amazon
const IMG_MAX = 1900000;
const imgVer = t => String(t || '').replace(/\D/g, '');
const imgUrl = (origin, sku, slot, t) => `${origin}/img/${encodeURIComponent(sku)}/${slot}-${imgVer(t)}.jpg`;

async function serveImage(db, m) {
  const row = await db.prepare('SELECT data FROM images WHERE sku = ? AND slot = ?').bind(decodeURIComponent(m[1]).toUpperCase(), Number(m[2])).first();
  if (!row) return new Response('Not found', { status: 404, headers: CORS });
  const body = row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data);
  return new Response(body, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', ...CORS } });
}

async function listImages(db, url) {
  const sku = String(url.searchParams.get('sku') || '').toUpperCase();
  if (!sku) return fail('sku is required');
  const { results } = await db.prepare('SELECT slot, bytes, updated_at FROM images WHERE sku = ? ORDER BY slot').bind(sku).all();
  return json({ ok: true, sku, images: results.map(r => ({ ...r, url: imgUrl(url.origin, sku, r.slot, r.updated_at) })) });
}

async function saveImage(db, body, user) {
  const sku = String(text(body.sku, 60) || '').toUpperCase(), slot = Math.round(num(body.slot));
  if (!sku || slot < 1 || slot > 9) return fail('sku and slot 1–9 are required');
  let bin;
  try { bin = Uint8Array.from(atob(String(body.data || '').replace(/^data:image\/\w+;base64,/, '')), c => c.charCodeAt(0)); }
  catch (e) { return fail('Photo data is not valid'); }
  if (bin.length < 100 || bin[0] !== 0xFF || bin[1] !== 0xD8) return fail('Photo must be a JPEG');
  if (bin.length > IMG_MAX) return fail('Photo is too large (max 1.9 MB)');
  await db.prepare(`INSERT INTO images (sku, slot, data, bytes, updated_by) VALUES (?,?,?,?,?)
    ON CONFLICT(sku, slot) DO UPDATE SET data=excluded.data, bytes=excluded.bytes, updated_by=excluded.updated_by, updated_at=datetime('now')`)
    .bind(sku, slot, bin, bin.length, user.username).run();
  return json({ ok: true, sku, slot, bytes: bin.length });
}

async function deleteImage(db, body) {
  const sku = String(text(body.sku, 60) || '').toUpperCase(), slot = Math.round(num(body.slot));
  await db.prepare('DELETE FROM images WHERE sku = ? AND slot = ?').bind(sku, slot).run();
  return json({ ok: true });
}

async function amzPushImages(env, db, body, url) {
  const sku = String(text(body.sku, 60) || '').toUpperCase();
  if (!sku) return fail('sku is required');
  const { results } = await db.prepare('SELECT slot, updated_at FROM images WHERE sku = ? ORDER BY slot').bind(sku).all();
  if (!results.length) return fail('No photos saved for ' + sku);
  if (!results.some(r => r.slot === 1)) return fail('Add the main photo (slot 1, Hero) first');
  const patches = results.map(r => ({ op: 'replace',
    path: '/attributes/' + (r.slot === 1 ? 'main_product_image_locator' : 'other_product_image_locator_' + (r.slot - 1)),
    value: [{ media_location: imgUrl(url.origin, sku, r.slot, r.updated_at), marketplace_id: SP_MARKETPLACE }] }));
  return amzPatchItem(env, sku, text(body.productType, 40) || 'EARRING', patches, !!body.validate);
}

// Look up attribute names in Amazon's product type schema: ?action=amzSchema&productType=EARRING&find=highlight
async function amzSchema(env, url) {
  const pt = String(url.searchParams.get('productType') || 'EARRING').toUpperCase();
  const find = String(url.searchParams.get('find') || '').toLowerCase();
  const r = await spCall(env, 'GET', `/definitions/2020-09-01/productTypes/${encodeURIComponent(pt)}?marketplaceIds=${SP_MARKETPLACE}&requirements=LISTING&locale=en_IN`);
  if (!r.ok) return json({ ok: false, httpStatus: r.status, errors: r.data.errors || r.data });
  const link = r.data.schema && r.data.schema.link && r.data.schema.link.resource;
  const schema = link ? await (await fetch(link)).json() : {};
  const props = schema.properties || {};
  const match = Object.entries(props).filter(([k, v]) => !find || k.toLowerCase().includes(find)
      || String(v.title || '').toLowerCase().includes(find) || String(v.description || '').toLowerCase().includes(find))
    .map(([k, v]) => ({ name: k, title: v.title, description: String(v.description || '').slice(0, 300),
      maxLength: JSON.stringify(v).match(/"maxLength":(\d+)/)?.[1] || null }));
  return json({ ok: true, productType: pt, version: r.data.productTypeVersion && r.data.productTypeVersion.version,
    required: schema.required || [], count: Object.keys(props).length, match });
}

// Create or fully replace a listing: { sku, productType, attributes, requirements?, validate? }
async function amzPut(env, body) {
  const sku = text(body.sku, 60), productType = text(body.productType, 40);
  if (!sku || !productType || !body.attributes || typeof body.attributes !== 'object') return fail('sku, productType and attributes are required');
  const q = `?marketplaceIds=${SP_MARKETPLACE}` + (body.validate ? '&mode=VALIDATION_PREVIEW' : '');
  const payload = { productType, requirements: text(body.requirements, 40) || 'LISTING', attributes: body.attributes };
  const r = await spCall(env, 'PUT', spItemPath(env, sku) + q, payload);
  return json({ ok: r.ok && r.data.status !== 'INVALID', httpStatus: r.status, validateOnly: !!body.validate,
    status: r.data.status, submissionId: r.data.submissionId, issues: r.data.issues || r.data.errors || [] });
}

async function amzPatch(env, body) {
  const sku = text(body.sku, 60), productType = text(body.productType, 40);
  if (!sku || !productType || !Array.isArray(body.patches) || !body.patches.length) return fail('sku, productType and patches are required');
  return amzPatchItem(env, sku, productType, body.patches, !!body.validate);
}

// ---------- router ----------
export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    const action = url.searchParams.get('action') || '';
    const db = env.DB;
    try {
      await ensureTables(db);
      const imgMatch = request.method === 'GET' && url.pathname.match(/^\/img\/([^/]+)\/(\d)(?:-\d*)?\.jpg$/i);
      if (imgMatch) return serveImage(db, imgMatch);
      const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};

      // Public
      if (action === 'setupStatus') return setupStatus(db);
      if (action === 'setup') return setup(db, body);
      if (action === 'login') return login(db, body);
      if (!action) return json({ ok: true, service: 'mns-inventory' });

      // Logged in
      const user = await currentUser(db, request);
      if (!user) return fail('Please log in again', 401);
      body._user = user.username;

      switch (action) {
        case 'me': return json({ ok: true, user });
        case 'logout': return logout(db, request);
        case 'listProducts': return listProducts(db);
        case 'saveProduct': return saveProduct(db, body);
        case 'deleteProduct': return deleteProduct(db, body);
        case 'listMovements': return listMovements(db, url);
        case 'addMovement': return addMovement(db, body, user);
        case 'deleteMovement': return deleteMovement(db, body);
        case 'changePassword': return changePassword(db, body, user);
        case 'getListing': return getListing(db, url);
        case 'saveListing': return saveListing(db, body, user);
        case 'exportCatalog': return exportCatalog(db);
        case 'listImages': return listImages(db, url);
        case 'saveImage': return saveImage(db, body, user);
        case 'deleteImage': return deleteImage(db, body);
      }

      // Admin only
      if (user.role !== 'admin') return fail('Admin only', 403);
      switch (action) {
        case 'listUsers': return listUsers(db);
        case 'addUser': return addUser(db, body);
        case 'deleteUser': return deleteUser(db, body, user);
        case 'amzStatus': return amzStatus(env);
        case 'amzGetItem': return amzGetItem(env, url);
        case 'amzSetTitle': return amzSetTitle(env, body);
        case 'amzPatch': return amzPatch(env, body);
        case 'amzPut': return amzPut(env, body);
        case 'amzSchema': return amzSchema(env, url);
        case 'amzBoard': return amzBoard(env, db);
        case 'amzPushImages': return amzPushImages(env, db, body, url);
      }
      return fail('Unknown action: ' + action, 404);
    } catch (e) {
      return fail('Server error: ' + (e.message || e), 500);
    }
  },
};
