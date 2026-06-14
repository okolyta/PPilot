// PreisPilot – Erkennung Stufe 1: echter Browser (optional, per Ein-Klick-Upgrade nachinstallierbar)
// Nutzt EIN dauerhaftes Browserprofil (data/browser-profile): Cookies, Einwilligungen und
// bestandene Sicherheitsabfragen bleiben erhalten – wie bei einem ganz normalen Browser.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { UA } = require('./scraper');

const PROFILE_DIR = path.join(__dirname, '..', 'data', 'browser-profile');

let pw = null;
let ctx = null;          // headless Dauer-Kontext
let installing = false;
let helperActive = false;

function available() {
  if (pw) return true;
  try { pw = require('playwright'); return true; } catch { return false; }
}

async function closeCtx() {
  if (ctx) { await ctx.close().catch(() => {}); ctx = null; }
}

async function getCtx() {
  if (!available()) throw new Error('Erweiterte Erkennung ist noch nicht installiert.');
  if (helperActive) throw new Error('Der Klick-Helfer ist gerade offen – bitte erst dort den Preis anklicken oder das Fenster schließen.');
  if (ctx) return ctx;
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  ctx = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    userAgent: UA,
    locale: 'de-DE',
    viewport: { width: 1366, height: 900 },
    extraHTTPHeaders: { 'Accept-Language': 'de-DE,de;q=0.9,en;q=0.6' }
  });
  return ctx;
}

// Texte, an denen wir eine „echte Seite kurz da, dann Platzhalter"-Umschaltung erkennen
const INTERSTITIAL = [
  'vorübergehende dienstunterbrechung', 'systeme sind derzeit überlastet',
  'temporarily unavailable', 'service temporarily', 'zum schutz ihrer daten'
];
function looksBlocked(html) {
  const t = (html || '').toLowerCase();
  return INTERSTITIAL.some(p => t.includes(p)) && t.length < 60000;
}

// Seite mit echtem Browser laden; optional Text eines Selektors auslesen.
// Trick gegen "erst Produktseite, dann Schutzseite": früh nach dem ersten Laden
// einen Snapshot ziehen und behalten – manche Shops ersetzen den Inhalt erst danach.
async function render(url, selector = '') {
  const context = await getCtx();
  const page = await context.newPage();
  try {
    await page.route('**/*', route => {
      const t = route.request().resourceType();
      if (t === 'image' || t === 'font' || t === 'media') return route.abort();
      return route.continue();
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });

    // Früher Snapshot: solange die echte Seite (noch) da ist
    let earlyHtml = await page.content();
    let earlySelText = await readSelector(page, selector);

    await page.waitForTimeout(1500); // dynamische Preise nachladen lassen
    let html = await page.content();
    let selectorText = await readSelector(page, selector);

    // Ist die sichtbare Seite inzwischen auf eine Platzhalter-/Schutzseite gekippt?
    if (looksBlocked(html)) {
      // 1) Der frühe Snapshot enthält oft noch die echte Seite samt Preis-Daten
      if (!looksBlocked(earlyHtml) && (earlyHtml.includes('"price"') || earlyHtml.length > html.length + 2000)) {
        return { html: earlyHtml, selectorText: earlySelText || selectorText, recovered: 'früher Snapshot' };
      }
      // 2) Einmal neu laden und sofort (ohne Wartezeit) abgreifen
      try {
        await page.reload({ waitUntil: 'commit', timeout: 20000 });
        await page.waitForTimeout(400);
        const retryHtml = await page.content();
        const retrySel = await readSelector(page, selector);
        if (!looksBlocked(retryHtml)) return { html: retryHtml, selectorText: retrySel, recovered: 'Neuladen' };
        // 3) Auch wenn sichtbar blockiert: strukturierte Daten stehen oft noch im Quelltext
        if (retryHtml.includes('"price"') || retryHtml.includes('og:price')) {
          return { html: retryHtml, selectorText: retrySel, recovered: 'Daten trotz Platzhalter' };
        }
      } catch { /* ignore */ }
    }
    return { html, selectorText };
  } finally {
    await page.close().catch(() => {});
  }
}

async function readSelector(page, selector) {
  if (!selector) return null;
  try {
    const el = await page.waitForSelector(selector, { timeout: 6000 });
    return el ? (await el.textContent() || '').trim() : null;
  } catch { return null; }
}

// Klick-Helfer: sichtbares Fenster mit demselben Profil (Cookies bleiben!),
// Nutzer klickt den Preis an, wir errechnen einen robusten Selektor.
async function clickHelper(url) {
  if (!available()) throw new Error('Erweiterte Erkennung ist noch nicht installiert.');
  if (helperActive) throw new Error('Der Klick-Helfer läuft bereits.');
  helperActive = true;
  await closeCtx(); // Profil freigeben, damit das sichtbare Fenster es nutzen kann
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const visible = await pw.chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    locale: 'de-DE',
    viewport: null,
    userAgent: UA
  });

  const result = await new Promise(async (resolve) => {
    let done = false;
    const finish = (val) => { if (!done) { done = true; resolve(val); } };
    let page;
    try {
      page = visible.pages()[0] || await visible.newPage();
    } catch (e) {
      return finish({ ok: false, error: 'Fenster konnte nicht geöffnet werden: ' + e.message });
    }

    await page.exposeFunction('ppPick', (payload) => finish({ ok: true, ...payload })).catch(() => {});
    page.on('close', () => finish({ ok: false, error: 'Fenster wurde geschlossen, ohne einen Preis anzuklicken.' }));
    visible.on('close', () => finish({ ok: false, error: 'Browser wurde beendet.' }));

    const overlay = () => {
      if (window.__ppActive) return; window.__ppActive = true;
      const bar = document.createElement('div');
      bar.textContent = '🎯 PreisPilot: Klicke jetzt auf den PREIS des Produkts. (Esc = abbrechen)';
      Object.assign(bar.style, { position: 'fixed', top: '0', left: '0', right: '0', zIndex: 2147483647,
        background: '#14202B', color: '#fff', font: 'bold 15px system-ui', padding: '10px 16px', textAlign: 'center' });
      document.documentElement.appendChild(bar);
      let last = null;
      const hl = (el, on) => { if (el && el.style) el.style.outline = on ? '3px solid #FF5A1F' : ''; };
      document.addEventListener('mousemove', e => {
        const el = e.target; if (el === last || el === bar) return;
        hl(last, false); last = el; hl(el, true);
      }, true);
      document.addEventListener('keydown', e => { if (e.key === 'Escape') window.ppPick({ cancelled: true }); }, true);

      const cssEscape = s => (window.CSS && CSS.escape) ? CSS.escape(s) : s.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
      const goodClass = c => /^[a-zA-Z][a-zA-Z0-9_-]{2,40}$/.test(c) && !/^(js-|is-|has-)/.test(c) && !/\d{4,}/.test(c);
      const segFor = el => {
        if (el.id && document.querySelectorAll('#' + cssEscape(el.id)).length === 1) return { sel: '#' + cssEscape(el.id), stop: true };
        for (const a of ['data-testid', 'data-test', 'data-qa', 'itemprop', 'data-price']) {
          const v = el.getAttribute && el.getAttribute(a);
          if (v) return { sel: el.tagName.toLowerCase() + '[' + a + '="' + v.replace(/"/g, '\\"') + '"]', stop: false };
        }
        let s = el.tagName.toLowerCase();
        const cls = Array.from(el.classList || []).filter(goodClass).slice(0, 2);
        if (cls.length) s += '.' + cls.map(cssEscape).join('.');
        const parent = el.parentElement;
        if (parent) {
          const sib = Array.from(parent.children).filter(c => c.tagName === el.tagName);
          if (sib.length > 1 && !cls.length) s += ':nth-of-type(' + (sib.indexOf(el) + 1) + ')';
        }
        return { sel: s, stop: false };
      };
      const buildSelector = el => {
        const parts = []; let cur = el; let depth = 0;
        while (cur && cur.nodeType === 1 && depth < 6) {
          const { sel, stop } = segFor(cur);
          parts.unshift(sel);
          const candidate = parts.join(' > ');
          try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch {}
          if (stop) return candidate;
          cur = cur.parentElement; depth++;
        }
        return parts.join(' > ');
      };

      document.addEventListener('click', e => {
        if (e.target === bar) return;
        e.preventDefault(); e.stopPropagation();
        hl(last, false);
        const el = e.target;
        const selector = buildSelector(el);
        let unique = false; try { unique = document.querySelectorAll(selector).length === 1; } catch {}
        window.ppPick({ selector, sampleText: (el.textContent || '').trim().slice(0, 80), unique });
      }, true);
    };

    try {
      await page.addInitScript(overlay); // überlebt Seitenwechsel, Consent-Banner und Reloads
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      // Falls der Shop kurz die echte Seite zeigt und dann auf eine Platzhalter-/Schutzseite
      // umschaltet: ein paar Mal automatisch neu laden, bis die Produktseite stehen bleibt.
      for (let i = 0; i < 4; i++) {
        await page.waitForTimeout(1600);
        let cur = '';
        try { cur = (await page.content()).toLowerCase(); } catch { break; }
        const blocked = INTERSTITIAL.some(p => cur.includes(p)) && cur.length < 60000;
        if (!blocked) break;
        try { await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }); } catch { break; }
      }
      await page.evaluate(overlay).catch(() => {});
    } catch (e) {
      finish({ ok: false, error: 'Seite konnte nicht geladen werden: ' + e.message });
    }
    setTimeout(() => finish({ ok: false, error: 'Zeitüberschreitung – kein Preis angeklickt.' }), 5 * 60 * 1000);
  });

  await visible.close().catch(() => {});
  helperActive = false;
  if (result.cancelled) return { ok: false, error: 'Abgebrochen.' };
  return result;
}

// Ein-Klick-Installation aus dem Dashboard heraus (läuft im Hintergrund, Log in data/install.log)
function startInstall(dataDir, onDone) {
  if (installing) return { started: false, reason: 'Läuft bereits.' };
  installing = true;
  const log = fs.createWriteStream(path.join(dataDir, 'install.log'), { flags: 'a' });
  log.write(`\n===== Installation gestartet: ${new Date().toISOString()} =====\n`);
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'cmd' : 'sh';
  const args = isWin
    ? ['/c', 'npm install playwright --no-fund --no-audit && npx playwright install chromium']
    : ['-c', 'npm install playwright --no-fund --no-audit && npx playwright install chromium'];
  const child = spawn(cmd, args, { cwd: __dirname, shell: false });
  child.stdout.on('data', d => log.write(d));
  child.stderr.on('data', d => log.write(d));
  child.on('close', code => {
    installing = false;
    pw = null; // Neu laden beim nächsten available()
    log.write(`===== Beendet mit Code ${code} =====\n`);
    log.end();
    if (onDone) onDone(code === 0);
  });
  child.on('error', err => {
    installing = false;
    log.write('FEHLER: ' + err.message + '\n');
    log.end();
    if (onDone) onDone(false);
  });
  return { started: true };
}

function isInstalling() { return installing; }

async function shutdown() { await closeCtx(); }

module.exports = { available, render, clickHelper, startInstall, isInstalling, shutdown };
