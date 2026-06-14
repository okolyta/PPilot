// PreisPilot – Datenbank (nutzt das in Node.js eingebaute SQLite, keine Installation nötig)
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'preispilot.db'));

db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  name TEXT DEFAULT '',
  domain TEXT DEFAULT '',
  interval_min INTEGER DEFAULT 60,
  threshold_pct REAL DEFAULT 5,
  selector TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  active INTEGER DEFAULT 1,
  created_at INTEGER,
  last_checked INTEGER,
  last_price REAL,
  last_currency TEXT DEFAULT 'EUR',
  last_available TEXT DEFAULT 'unknown',
  last_method TEXT DEFAULT '',
  last_error TEXT DEFAULT '',
  err_count INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  price REAL,
  currency TEXT,
  available TEXT,
  method TEXT
);
CREATE INDEX IF NOT EXISTS idx_history_article ON history(article_id, ts);
CREATE TABLE IF NOT EXISTS shops (
  domain TEXT PRIMARY KEY,
  selector TEXT DEFAULT '',
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  article_id INTEGER,
  type TEXT,
  message TEXT,
  seen INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER,
  updated_at INTEGER,
  article_id INTEGER,
  title TEXT DEFAULT '',
  url TEXT DEFAULT '',
  merchant TEXT DEFAULT '',
  price REAL,
  uvp REAL,
  shipping REAL,
  code TEXT DEFAULT '',
  compare_url TEXT DEFAULT '',
  compare_price REAL,
  category TEXT DEFAULT '',
  body TEXT DEFAULT '',
  style TEXT DEFAULT '',
  image_url TEXT DEFAULT '',
  specs TEXT DEFAULT '',
  status TEXT DEFAULT 'entwurf'
);
CREATE TABLE IF NOT EXISTS voice_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER,
  label TEXT DEFAULT '',
  tags TEXT DEFAULT '',
  text TEXT DEFAULT ''
);
`);

// Sanfte Migration: neue Spalten bei bestehenden Datenbanken nachziehen
const articleCols = db.prepare('PRAGMA table_info(articles)').all().map(c => c.name);
if (!articleCols.includes('ean')) db.exec("ALTER TABLE articles ADD COLUMN ean TEXT DEFAULT ''");
if (!articleCols.includes('compare_url')) db.exec("ALTER TABLE articles ADD COLUMN compare_url TEXT DEFAULT ''");
if (!articleCols.includes('last_uvp')) db.exec('ALTER TABLE articles ADD COLUMN last_uvp REAL');

// Deal-Spalten nachziehen (für bestehende Installationen)
const dealCols = db.prepare('PRAGMA table_info(deals)').all().map(c => c.name);
if (!dealCols.includes('compare_price')) db.exec('ALTER TABLE deals ADD COLUMN compare_price REAL');
if (!dealCols.includes('image_url')) db.exec("ALTER TABLE deals ADD COLUMN image_url TEXT DEFAULT ''");
if (!dealCols.includes('specs')) db.exec("ALTER TABLE deals ADD COLUMN specs TEXT DEFAULT ''");

// ---------- Einstellungen ----------
const DEFAULT_SETTINGS = {
  port: 3210,
  defaultIntervalMin: 60,
  defaultThresholdPct: 5,
  maxConcurrent: 2,
  telegram: {
    token: '', chatId: '', enabled: false,
    notifyDrop: true, notifyRise: false, notifyRestock: true, notifySoldout: true,
    notifyGlitch: true, notifyBest: true
  },
  providers: [
    { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: '', model: '' }
  ],
  activeProviderId: 'openrouter',
  aiEnabled: true,
  backupDir: '',
  backupAuto: true,
  dealDefaults: { merchant: '', category: '', shipping: '' },
  dealTextProviderId: '',
  github: { user: '', repo: '', branch: 'main', autoCheck: false }
};

function deepMerge(base, extra) {
  if (Array.isArray(base) || Array.isArray(extra) || typeof base !== 'object' || base === null) {
    return extra === undefined ? base : extra;
  }
  const out = { ...base };
  for (const k of Object.keys(extra || {})) out[k] = deepMerge(base[k], extra[k]);
  return out;
}

function getSettings() {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('config');
  let saved = {};
  if (row) { try { saved = JSON.parse(row.value); } catch { saved = {}; } }
  return deepMerge(DEFAULT_SETTINGS, saved);
}

function saveSettings(patch) {
  const merged = deepMerge(getSettings(), patch || {});
  db.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('config', JSON.stringify(merged));
  return merged;
}

// ---------- Artikel ----------
function listArticles() {
  return db.prepare('SELECT * FROM articles ORDER BY id DESC').all();
}
function getArticle(id) {
  return db.prepare('SELECT * FROM articles WHERE id = ?').get(Number(id));
}
function addArticle(a) {
  const s = getSettings();
  const info = db.prepare(`INSERT INTO articles (url, name, domain, interval_min, threshold_pct, selector, notes, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    String(a.url || '').trim(),
    String(a.name || '').trim(),
    String(a.domain || '').trim(),
    Number(a.interval_min) > 0 ? Math.round(Number(a.interval_min)) : s.defaultIntervalMin,
    Number(a.threshold_pct) >= 0 ? Number(a.threshold_pct) : s.defaultThresholdPct,
    String(a.selector || ''),
    String(a.notes || ''),
    Date.now()
  );
  return getArticle(info.lastInsertRowid);
}
function updateArticle(id, a) {
  const cur = getArticle(id);
  if (!cur) return null;
  db.prepare(`UPDATE articles SET url=?, name=?, domain=?, interval_min=?, threshold_pct=?, selector=?, notes=?, active=?, ean=?, compare_url=? WHERE id=?`)
    .run(
      a.url !== undefined ? String(a.url).trim() : cur.url,
      a.name !== undefined ? String(a.name).trim() : cur.name,
      a.domain !== undefined ? String(a.domain).trim() : cur.domain,
      a.interval_min !== undefined ? Math.max(1, Math.round(Number(a.interval_min) || cur.interval_min)) : cur.interval_min,
      a.threshold_pct !== undefined ? Math.max(0, Number(a.threshold_pct)) : cur.threshold_pct,
      a.selector !== undefined ? String(a.selector) : cur.selector,
      a.notes !== undefined ? String(a.notes) : cur.notes,
      a.active !== undefined ? (a.active ? 1 : 0) : cur.active,
      a.ean !== undefined ? String(a.ean).replace(/\D/g, '') : (cur.ean || ''),
      a.compare_url !== undefined ? String(a.compare_url).trim() : (cur.compare_url || ''),
      Number(id)
    );
  return getArticle(id);
}
function setCheckResult(id, r) {
  db.prepare(`UPDATE articles SET last_checked=?, last_price=?, last_currency=?, last_available=?, last_method=?, last_error=?, err_count=?, last_uvp=? WHERE id=?`)
    .run(Date.now(), r.price ?? null, r.currency || 'EUR', r.available || 'unknown', r.method || '', r.error || '', r.errCount || 0, r.uvp ?? null, Number(id));
}
// Tiefster bisher gespeicherter Preis (für den Bestpreis-Alarm)
function minPrice(articleId) {
  const row = db.prepare('SELECT MIN(price) AS m FROM history WHERE article_id = ? AND price IS NOT NULL').get(Number(articleId));
  return row && row.m !== null ? row.m : null;
}
function deleteArticle(id) {
  db.prepare('DELETE FROM history WHERE article_id = ?').run(Number(id));
  db.prepare('DELETE FROM events WHERE article_id = ?').run(Number(id));
  db.prepare('DELETE FROM articles WHERE id = ?').run(Number(id));
}

// ---------- Verlauf ----------
function addHistory(articleId, h) {
  db.prepare('INSERT INTO history (article_id, ts, price, currency, available, method) VALUES (?,?,?,?,?,?)')
    .run(Number(articleId), Date.now(), h.price ?? null, h.currency || 'EUR', h.available || 'unknown', h.method || '');
}
function getHistory(articleId, limit = 500) {
  return db.prepare('SELECT ts, price, currency, available, method FROM history WHERE article_id = ? ORDER BY ts DESC LIMIT ?')
    .all(Number(articleId), limit).reverse();
}
function lastHistoryTs(articleId) {
  const row = db.prepare('SELECT MAX(ts) AS m FROM history WHERE article_id = ?').get(Number(articleId));
  return row && row.m ? row.m : 0;
}

// ---------- Shops ----------
function getShopSelector(domain) {
  const row = db.prepare('SELECT selector FROM shops WHERE domain = ?').get(domain);
  return row ? row.selector : '';
}
function saveShopSelector(domain, selector) {
  db.prepare('INSERT INTO shops(domain, selector, updated_at) VALUES(?,?,?) ON CONFLICT(domain) DO UPDATE SET selector=excluded.selector, updated_at=excluded.updated_at')
    .run(domain, selector || '', Date.now());
}
function listShops() {
  return db.prepare('SELECT * FROM shops ORDER BY domain').all();
}
function deleteShop(domain) {
  db.prepare('DELETE FROM shops WHERE domain = ?').run(domain);
}

// ---------- Ereignisse ----------
function addEvent(articleId, type, message) {
  db.prepare('INSERT INTO events (ts, article_id, type, message) VALUES (?,?,?,?)')
    .run(Date.now(), articleId ?? null, type, message);
}
function listEvents(limit = 200) {
  return db.prepare(`SELECT e.*, a.name AS article_name, a.url AS article_url
    FROM events e LEFT JOIN articles a ON a.id = e.article_id
    ORDER BY e.id DESC LIMIT ?`).all(limit);
}
function markEventsSeen() {
  db.prepare('UPDATE events SET seen = 1 WHERE seen = 0').run();
}
function unseenCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM events WHERE seen = 0').get().c;
}

// ---------- Backup ----------
function exportAll() {
  return {
    exportedAt: new Date().toISOString(),
    app: 'PreisPilot',
    version: 1,
    settings: getSettings(),
    articles: listArticles(),
    shops: listShops(),
    history: db.prepare('SELECT * FROM history ORDER BY id').all(),
    events: db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 500').all()
  };
}
function importAll(data, mode = 'merge') {
  if (!data || data.app !== 'PreisPilot') throw new Error('Das ist keine PreisPilot-Sicherung.');
  if (mode === 'replace') {
    db.exec('DELETE FROM history; DELETE FROM events; DELETE FROM articles; DELETE FROM shops;');
  }
  const idMap = new Map();
  for (const a of data.articles || []) {
    const created = addArticle(a);
    db.prepare('UPDATE articles SET active=?, last_price=?, last_currency=?, last_available=?, last_checked=? WHERE id=?')
      .run(a.active ? 1 : 0, a.last_price ?? null, a.last_currency || 'EUR', a.last_available || 'unknown', a.last_checked ?? null, created.id);
    idMap.set(a.id, created.id);
  }
  for (const h of data.history || []) {
    const nid = idMap.get(h.article_id);
    if (!nid) continue;
    db.prepare('INSERT INTO history (article_id, ts, price, currency, available, method) VALUES (?,?,?,?,?,?)')
      .run(nid, h.ts, h.price, h.currency, h.available, h.method);
  }
  for (const sh of data.shops || []) saveShopSelector(sh.domain, sh.selector);
  if (data.settings) saveSettings(data.settings);
  return { articles: idMap.size };
}

// ---------- Deals (MyDealz-Vorbereitung) ----------
function listDeals() {
  return db.prepare('SELECT * FROM deals ORDER BY id DESC').all();
}
function getDeal(id) {
  return db.prepare('SELECT * FROM deals WHERE id = ?').get(Number(id));
}
function addDeal(d) {
  const now = Date.now();
  const info = db.prepare(`INSERT INTO deals
    (created_at, updated_at, article_id, title, url, merchant, price, uvp, shipping, code, compare_url, compare_price, category, body, style, image_url, specs, status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    now, now, d.article_id ?? null,
    String(d.title || ''), String(d.url || '').trim(), String(d.merchant || ''),
    d.price != null && d.price !== '' ? Number(d.price) : null,
    d.uvp != null && d.uvp !== '' ? Number(d.uvp) : null,
    d.shipping != null && d.shipping !== '' ? Number(d.shipping) : null,
    String(d.code || ''), String(d.compare_url || '').trim(),
    d.compare_price != null && d.compare_price !== '' ? Number(d.compare_price) : null,
    String(d.category || ''), String(d.body || ''), String(d.style || ''),
    String(d.image_url || ''), String(d.specs || ''), String(d.status || 'entwurf')
  );
  return getDeal(info.lastInsertRowid);
}
function updateDeal(id, d) {
  const cur = getDeal(id);
  if (!cur) return null;
  const v = (key) => d[key] !== undefined ? d[key] : cur[key];
  const num = x => (x === null || x === '' || x === undefined) ? null : Number(x);
  db.prepare(`UPDATE deals SET updated_at=?, title=?, url=?, merchant=?, price=?, uvp=?, shipping=?, code=?, compare_url=?, compare_price=?, category=?, body=?, style=?, image_url=?, specs=?, status=? WHERE id=?`)
    .run(Date.now(),
      String(v('title')), String(v('url')).trim(), String(v('merchant')),
      d.price !== undefined ? num(d.price) : cur.price,
      d.uvp !== undefined ? num(d.uvp) : cur.uvp,
      d.shipping !== undefined ? num(d.shipping) : cur.shipping,
      String(v('code')), String(v('compare_url')).trim(),
      d.compare_price !== undefined ? num(d.compare_price) : cur.compare_price,
      String(v('category')), String(v('body')), String(v('style')),
      String(v('image_url')), String(v('specs')), String(v('status')),
      Number(id));
  return getDeal(id);
}
function deleteDeal(id) { db.prepare('DELETE FROM deals WHERE id = ?').run(Number(id)); }

// ---------- Sprachproben (für KI-Stil) ----------
function listVoiceSamples() {
  return db.prepare('SELECT * FROM voice_samples ORDER BY id DESC').all();
}
function addVoiceSample(s) {
  const info = db.prepare('INSERT INTO voice_samples (created_at, label, tags, text) VALUES (?,?,?,?)')
    .run(Date.now(), String(s.label || ''), String(s.tags || ''), String(s.text || ''));
  return db.prepare('SELECT * FROM voice_samples WHERE id = ?').get(info.lastInsertRowid);
}
function updateVoiceSample(id, s) {
  const cur = db.prepare('SELECT * FROM voice_samples WHERE id = ?').get(Number(id));
  if (!cur) return null;
  db.prepare('UPDATE voice_samples SET label=?, tags=?, text=? WHERE id=?')
    .run(s.label !== undefined ? String(s.label) : cur.label,
         s.tags !== undefined ? String(s.tags) : cur.tags,
         s.text !== undefined ? String(s.text) : cur.text, Number(id));
  return db.prepare('SELECT * FROM voice_samples WHERE id = ?').get(Number(id));
}
function deleteVoiceSample(id) { db.prepare('DELETE FROM voice_samples WHERE id = ?').run(Number(id)); }

module.exports = {
  DATA_DIR, ROOT,
  getSettings, saveSettings,
  listArticles, getArticle, addArticle, updateArticle, deleteArticle, setCheckResult, minPrice,
  listDeals, getDeal, addDeal, updateDeal, deleteDeal,
  listVoiceSamples, addVoiceSample, updateVoiceSample, deleteVoiceSample,
  addHistory, getHistory, lastHistoryTs,
  getShopSelector, saveShopSelector, listShops, deleteShop,
  addEvent, listEvents, markEventsSeen, unseenCount,
  exportAll, importAll
};
