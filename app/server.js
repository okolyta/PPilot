// PreisPilot – Server: Dashboard + API. Start: node app/server.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { exec } = require('node:child_process');

const db = require('./db');
const scraper = require('./scraper');
const browser = require('./browser');
const ai = require('./ai');
const telegram = require('./telegram');
const scheduler = require('./scheduler');
const deals = require('./deals');
const updater = require('./updater');

const PUBLIC_DIR = path.join(db.ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req, limit = 15 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('Anfrage zu groß.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('Ungültige Daten.')); }
    });
    req.on('error', reject);
  });
}
// Liest den Rohinhalt (z. B. eine hochgeladene ZIP-Datei) als Buffer.
function readRawBody(req, limit = 200 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('Die Datei ist zu groß.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:[^/]+/g, m => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
}

// ---------- Status ----------
route('GET', '/api/status', async () => {
  const s = db.getSettings();
  return {
    ok: true,
    version: updater.currentVersion(),
    playwright: browser.available(),
    playwrightInstalling: browser.isInstalling(),
    aiReady: !!(ai.activeProvider(s) && ai.activeProvider(s).apiKey && ai.activeProvider(s).model),
    telegramReady: !!(s.telegram.enabled && s.telegram.token && s.telegram.chatId),
    articleCount: db.listArticles().length,
    unseenEvents: db.unseenCount()
  };
});

// ---------- Artikel ----------
route('GET', '/api/articles', async () => db.listArticles());
route('POST', '/api/articles', async (req) => {
  const body = req.body;
  if (!body.url || !/^https?:\/\//i.test(body.url)) throw new Error('Bitte einen vollständigen Produktlink einfügen (beginnt mit http).');
  const article = db.addArticle({ ...body, domain: scraper.domainOf(body.url) });
  scheduler.checkArticle(article.id, { manual: true }); // direkt im Hintergrund prüfen
  return db.getArticle(article.id);
});
route('PUT', '/api/articles/:id', async (req, p) => {
  const a = db.updateArticle(p.id, { ...req.body, domain: req.body.url ? scraper.domainOf(req.body.url) : undefined });
  if (!a) throw new Error('Artikel nicht gefunden.');
  return a;
});
route('DELETE', '/api/articles/:id', async (_req, p) => { db.deleteArticle(p.id); return { ok: true }; });
route('POST', '/api/articles/:id/check', async (_req, p) => scheduler.checkArticle(p.id, { manual: true }));
route('GET', '/api/articles/:id/history', async (_req, p) => db.getHistory(p.id));

// ---------- Deals (MyDealz-Vorbereitung) ----------
route('GET', '/api/deals', async () => db.listDeals());
route('GET', '/api/deals/:id', async (_req, p) => {
  const d = db.getDeal(p.id);
  if (!d) throw new Error('Deal nicht gefunden.');
  return d;
});
route('POST', '/api/deals', async (req) => {
  // Optional aus getracktem Artikel vorbefüllen
  let base = req.body || {};
  if (base.fromArticleId) {
    const a = db.getArticle(base.fromArticleId);
    if (a) {
      base = {
        article_id: a.id,
        title: a.name || '',
        url: a.url,
        merchant: a.domain || '',
        price: a.last_price ?? '',
        uvp: a.last_uvp ?? '',
        compare_url: a.compare_url || (a.ean ? 'https://geizhals.de/?fs=' + encodeURIComponent(a.ean) + '&sort=t&hloc=de' : ''),
        code: a.notes || '',
        ...base
      };
      delete base.fromArticleId;
    }
  }
  return db.addDeal(base);
});
route('PUT', '/api/deals/:id', async (req, p) => {
  const d = db.updateDeal(p.id, req.body);
  if (!d) throw new Error('Deal nicht gefunden.');
  return d;
});
route('DELETE', '/api/deals/:id', async (_req, p) => { db.deleteDeal(p.id); return { ok: true }; });
route('POST', '/api/deals/probe', async (req) => {
  const url = String(req.body.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('Bitte einen vollständigen Produktlink einfügen (beginnt mit http).');
  return scheduler.probeUrl(url);
});
route('POST', '/api/deals/:id/title', async (_req, p) => {
  const d = db.getDeal(p.id);
  if (!d) throw new Error('Deal nicht gefunden.');
  return { title: deals.suggestTitle(d) };
});
route('POST', '/api/deals/:id/text', async (req, p) => {
  const d = db.getDeal(p.id);
  if (!d) throw new Error('Deal nicht gefunden.');
  const mode = req.body.mode || 'template';
  if (mode === 'ai') {
    const r = await deals.aiBody(db.getSettings(), d, {
      typos: !!req.body.typos,
      sampleCount: req.body.sampleCount || 2,
      forcedSampleId: req.body.forcedSampleId || null
    });
    return { body: r.body, mode: 'ai', usedSamples: r.usedSamples };
  }
  return { body: deals.templateBody(d), mode: 'template' };
});

// ---------- Sprachproben ----------
route('GET', '/api/voice', async () => db.listVoiceSamples());
route('POST', '/api/voice', async (req) => db.addVoiceSample(req.body));
route('PUT', '/api/voice/:id', async (req, p) => {
  const s = db.updateVoiceSample(p.id, req.body);
  if (!s) throw new Error('Sprachprobe nicht gefunden.');
  return s;
});
route('DELETE', '/api/voice/:id', async (_req, p) => { db.deleteVoiceSample(p.id); return { ok: true }; });

// ---------- Übersicht: Artikel + Mini-Verlauf für die Kurven ----------
route('GET', '/api/overview', async () => {
  const articles = db.listArticles().map(a => {
    const hist = db.getHistory(a.id, 30);
    return { ...a, spark: hist.map(h => ({ ts: h.ts, price: h.price, available: h.available })) };
  });
  return { articles };
});

// ---------- Ereignisse ----------
route('GET', '/api/events', async () => db.listEvents());
route('POST', '/api/events/seen', async () => { db.markEventsSeen(); return { ok: true }; });

// ---------- Einstellungen ----------
route('GET', '/api/settings', async () => db.getSettings());
route('PUT', '/api/settings', async (req) => db.saveSettings(req.body));

// ---------- KI: Modelle & Test ----------
route('POST', '/api/ai/models', async (req) => {
  const s = db.getSettings();
  const provider = (s.providers || []).find(p => p.id === req.body.providerId) || ai.activeProvider(s);
  return { models: await ai.listModels(provider) };
});
route('POST', '/api/ai/test', async () => {
  const s = db.getSettings();
  const provider = ai.activeProvider(s);
  const answer = await ai.chat(provider, [{ role: 'user', content: 'Antworte nur mit: OK' }], { maxTokens: 5 });
  return { ok: true, answer: String(answer).trim().slice(0, 40) };
});

// ---------- Telegram ----------
route('POST', '/api/telegram/test', async () => {
  const s = db.getSettings();
  if (!s.telegram.token) throw new Error('Bitte zuerst den Bot-Schlüssel eintragen und speichern.');
  const bot = await telegram.testBot(s.telegram.token);
  let sent = false;
  if (s.telegram.chatId) {
    await telegram.send({ ...s, telegram: { ...s.telegram, enabled: true } }, '✅ PreisPilot ist verbunden. Alarme kommen ab jetzt hier an.');
    sent = true;
  }
  return { ok: true, bot, sent };
});
route('POST', '/api/telegram/chats', async () => {
  const s = db.getSettings();
  if (!s.telegram.token) throw new Error('Bitte zuerst den Bot-Schlüssel eintragen und speichern.');
  const chats = await telegram.detectChats(s.telegram.token);
  if (!chats.length) throw new Error('Keine Nachricht gefunden. Schreibe deinem Bot in Telegram zuerst irgendetwas (z. B. "Start") und versuche es erneut.');
  return { chats };
});

// ---------- Shops & Klick-Helfer ----------
route('GET', '/api/shops', async () => db.listShops());
route('DELETE', '/api/shops/:domain', async (_req, p) => { db.deleteShop(decodeURIComponent(p.domain)); return { ok: true }; });
route('POST', '/api/clickhelper', async (req) => {
  const { url, scope, articleId } = req.body;
  if (!url) throw new Error('Kein Link übergeben.');
  if (!browser.available()) throw new Error('Dafür muss zuerst die Erweiterte Erkennung installiert werden (Einstellungen → Erweiterte Erkennung).');
  const r = await browser.clickHelper(url);
  if (!r.ok) throw new Error(r.error || 'Kein Bereich gewählt.');
  const test = scraper.parsePrice(r.sampleText);
  if (scope === 'article' && articleId) db.updateArticle(articleId, { selector: r.selector });
  else db.saveShopSelector(scraper.domainOf(url), r.selector);
  return { ok: true, selector: r.selector, sampleText: r.sampleText, parsedPrice: test, unique: r.unique };
});

// ---------- Erweiterte Erkennung (Playwright) per Klick installieren ----------
route('POST', '/api/playwright/install', async () => {
  const r = browser.startInstall(db.DATA_DIR, ok => {
    db.addEvent(null, ok ? 'info' : 'fehler', ok
      ? 'Erweiterte Erkennung erfolgreich installiert. Klick-Helfer und Schutz-Umgehung sind jetzt aktiv.'
      : 'Installation der Erweiterten Erkennung fehlgeschlagen. Details in data/install.log');
  });
  return r;
});

// ---------- Backup ----------
route('GET', '/api/backup/export', async (_req, _p, res) => {
  const data = JSON.stringify(db.exportAll(), null, 1);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="preispilot-backup-${new Date().toISOString().slice(0, 10)}.json"`
  });
  res.end(data);
  return null; // bereits beantwortet
});
route('POST', '/api/backup/import', async (req) => db.importAll(req.body.data, req.body.mode || 'merge'));

// ---------- Update-System ----------
route('GET', '/api/update/info', async () => ({
  version: updater.currentVersion(),
  backups: updater.listBackups().slice(0, 8)
}));
// Schritt 1: hochgeladene ZIP pruefen (raw-Body, wird im Dispatcher gesondert behandelt).
route('POST', '/api/update/inspect', async (req) => updater.inspect(req.rawBody));
// Schritt 2: geprueftes Update einspielen, dann sauber neu starten.
route('POST', '/api/update/apply', async () => {
  const r = updater.applyUpdate();
  scheduleRestart();
  return r;
});
// GitHub: nach Updates suchen (vergleicht Version im Repo mit der eigenen).
route('GET', '/api/update/github/check', async () => updater.checkGithub(db.getSettings().github));
// GitHub: neueste Version herunterladen und einspielen, dann neu starten.
route('POST', '/api/update/github/apply', async () => {
  const r = await updater.updateFromGithub(db.getSettings().github);
  scheduleRestart();
  return r;
});

// Sicherer Neustart: NICHT die laufende Start-Kern.bat ueberschreiben und im selben
// Lauf fortsetzen (das kann cmd.exe durcheinanderbringen). Stattdessen einen kleinen,
// sich selbst loeschenden Helfer starten, der nach kurzer Wartezeit frisch hochfaehrt –
// und diesen Prozess sauber beenden.
function scheduleRestart() {
  setTimeout(() => {
    try {
      if (process.platform === 'win32') {
        const helper = path.join(updater.UPDATES_DIR, 'neustart.cmd');
        const kern = path.join(db.ROOT, 'Start-Kern.bat');
        const script =
          '@echo off\r\n' +
          'chcp 65001 >nul\r\n' +
          'timeout /t 4 /nobreak >nul\r\n' +
          `cd /d "${db.ROOT}"\r\n` +
          `start "PreisPilot" "${kern}"\r\n` +
          'del "%~f0"\r\n';
        fs.mkdirSync(updater.UPDATES_DIR, { recursive: true });
        fs.writeFileSync(helper, script);
        const child = require('node:child_process').spawn('cmd.exe', ['/c', helper], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
      }
    } catch (e) { console.error('Neustart-Helfer fehlgeschlagen:', e.message); }
    // Sauber beenden (Code 0). Unter Windows uebernimmt der Helfer den Neustart.
    setTimeout(() => process.exit(0), 600);
  }, 1200);
}

// ---------- Server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = pathname.match(r.re);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => params[k] = m[i + 1]);
      try {
        if (pathname === '/api/update/inspect') {
          req.rawBody = await readRawBody(req);
        } else {
          req.body = (req.method === 'POST' || req.method === 'PUT') ? await readBody(req) : {};
        }
        const result = await r.handler(req, params, res);
        if (result !== null) json(res, 200, result);
      } catch (e) {
        json(res, 400, { error: e.message });
      }
      return;
    }
    return json(res, 404, { error: 'Unbekannte Anfrage.' });
  }

  // Statische Dateien (Dashboard)
  let file = pathname === '/' ? '/index.html' : pathname;
  file = path.normalize(file).replace(/^([.][.][/\\])+/, '');
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Nicht gefunden.'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

function openBrowser(urlStr) {
  const cmd = process.platform === 'win32' ? `start "" "${urlStr}"`
    : process.platform === 'darwin' ? `open "${urlStr}"` : `xdg-open "${urlStr}"`;
  exec(cmd, () => {});
}

const PORT = Number(process.env.PP_PORT) || db.getSettings().port || 3210;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    // Läuft schon (z. B. Doppelklick auf Start obwohl aktiv) – einfach das Dashboard öffnen
    console.log('PreisPilot läuft bereits. Öffne das Dashboard …');
    openBrowser(`http://localhost:${PORT}`);
    setTimeout(() => process.exit(0), 1500);
  } else {
    console.error('Serverfehler:', e.message);
    process.exit(1);
  }
});
server.listen(PORT, () => {
  console.log('──────────────────────────────────────────');
  console.log('  PreisPilot läuft.');
  console.log(`  Dashboard:  http://localhost:${PORT}`);
  console.log('  Dieses Fenster einfach minimiert lassen.');
  console.log('──────────────────────────────────────────');
  scheduler.startScheduler();
  scheduler.startBackups();
  // Optional: beim Start einmal bei GitHub nach einer neueren Version schauen
  // (nur MELDEN, nie automatisch installieren).
  const gh = db.getSettings().github;
  if (gh && gh.autoCheck && updater.ghConfigured(gh)) {
    setTimeout(() => {
      updater.checkGithub(gh)
        .then(r => { if (r.newer) db.addEvent(null, 'info', `Neue PreisPilot-Version V${r.latest} verfügbar (du hast V${r.current}). In den Einstellungen unter „Update einspielen“ aktualisieren.`); })
        .catch(() => { /* still – beim Start keine Fehlermeldung aufdraengen */ });
    }, 8000);
  }
  if (!process.env.PP_NO_BROWSER) openBrowser(`http://localhost:${PORT}`);
});

process.on('SIGINT', async () => { await browser.shutdown(); process.exit(0); });
process.on('SIGTERM', async () => { await browser.shutdown(); process.exit(0); });
