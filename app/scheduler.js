// PreisPilot – Der Wächter: prüft Artikel in ihren Intervallen über die dreistufige Erkennung
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const scraper = require('./scraper');
const browser = require('./browser');
const ai = require('./ai');
const telegram = require('./telegram');

let running = 0;
const inFlight = new Set();
const HEARTBEAT_MS = 24 * 60 * 60 * 1000; // mindestens 1 Verlaufspunkt pro Tag

function fmtPrice(p, c) {
  if (p === null || p === undefined) return '–';
  const sym = { EUR: '€', USD: '$', GBP: '£', CHF: 'CHF' }[c || 'EUR'] || c || '';
  return p.toFixed(2).replace('.', ',') + ' ' + sym;
}

const AVAIL_DE = { in_stock: 'verfügbar', out_of_stock: 'ausverkauft', preorder: 'vorbestellbar', unknown: 'unbekannt' };

// ---------- Die dreistufige Erkennung ----------
async function detect(article, settings) {
  const selector = (article.selector || '').trim() || db.getShopSelector(article.domain);
  let html = null;
  let selectorText = null;
  let method = '';
  let blocked = false;

  // Seite besorgen: erst leichtgewichtig per Abruf, bei Bot-Schutz oder Selektor per echtem Browser
  if (selector && browser.available()) {
    const r = await browser.render(article.url, selector);
    html = r.html;
    selectorText = r.selectorText;
  } else {
    try {
      const r = await scraper.fetchPage(article.url);
      html = r.html;
      blocked = !r.ok && [403, 429, 503].includes(r.status);
      if (!r.ok && !blocked) blocked = r.status >= 400;
      // Platzhalter-/Schutzseite trotz HTTP 200 (z. B. Joybuy „Dienstunterbrechung")
      if (!blocked && scraper.looksBlocked(html)) blocked = true;
    } catch (e) {
      blocked = true;
    }
    if ((blocked || !html || html.length < 500) && browser.available()) {
      const r = await browser.render(article.url, selector || '');
      html = r.html;
      selectorText = r.selectorText;
      blocked = false;
    } else if (blocked) {
      throw new Error('Shop blockiert den einfachen Abruf. Tipp: Erweiterte Erkennung installieren (Einstellungen → Erweiterte Erkennung).');
    }
  }

  const structured = scraper.extractStructured(html || '');
  const text = scraper.htmlToText(html || '');

  let price = null;
  let currency = structured.currency || 'EUR';

  // Stufe 1: vom Nutzer angeklickter Bereich
  if (selectorText) {
    const p = scraper.parsePrice(selectorText);
    if (p !== null) {
      price = p;
      currency = scraper.detectCurrency(selectorText) || currency;
      method = 'Bereich (Klick-Helfer)';
    }
  }
  // Stufe 2: strukturierte Daten
  if (price === null && structured.price !== null) {
    price = structured.price;
    method = 'Strukturierte Daten';
  }

  let available = structured.available;
  if (available === 'unknown') available = scraper.availabilityFromText(text);

  // Stufe 3: KI-Backup – nur wenn 1+2 leer ausgehen
  if (price === null && settings.aiEnabled) {
    const provider = ai.activeProvider(settings);
    if (provider && provider.apiKey && provider.model) {
      const r = await ai.extractPriceAI(provider, text, article.name);
      if (r.price !== null) {
        price = r.price;
        currency = r.currency || currency;
        method = 'KI-Backup';
      }
      if (available === 'unknown' && r.available !== 'unknown') available = r.available;
    }
  }

  return { price, currency, available, method, suggestedName: structured.name, suggestedEan: structured.ean, uvp: structured.uvp };
}

// ---------- Ein Artikel: prüfen, vergleichen, melden ----------
async function checkArticle(id, { manual = false } = {}) {
  const article = db.getArticle(id);
  if (!article || inFlight.has(article.id)) return db.getArticle(id);
  inFlight.add(article.id);
  const settings = db.getSettings();
  try {
    const r = await detect(article, settings);

    if (!article.name && r.suggestedName) db.updateArticle(article.id, { name: r.suggestedName });
    if (!article.ean && r.suggestedEan) {
      db.updateArticle(article.id, { ean: r.suggestedEan });
      db.addEvent(article.id, 'info', `EAN automatisch erkannt: ${r.suggestedEan} – Preisvergleich ist jetzt mit einem Klick möglich.`);
    }

    const prevPrice = article.last_price;
    const prevAvail = article.last_available || 'unknown';
    const firstCheck = !article.last_checked;
    const minBefore = db.minPrice(article.id); // tiefster Preis VOR dieser Prüfung

    const notes = [];
    let alertText = null;
    const priceChanged = r.price !== null && prevPrice !== null && Math.abs(r.price - prevPrice) > 0.009;

    // ---------- Preisfehler-Verdacht (höchste Priorität) ----------
    if (r.price !== null && (firstCheck || priceChanged)) {
      const suspicions = [];
      if (r.uvp && r.price <= r.uvp * 0.15) {
        const off = Math.round((1 - r.price / r.uvp) * 100);
        suspicions.push(`${fmtPrice(r.price, r.currency)} bei UVP ${fmtPrice(r.uvp, r.currency)} (−${off} %)`);
      }
      if (prevPrice !== null && prevPrice > 0) {
        const ratio = prevPrice / r.price;
        if (ratio > 9.4 && ratio < 10.6) suspicions.push(`Preis exakt um Faktor 10 gefallen (${fmtPrice(prevPrice, r.currency)} → ${fmtPrice(r.price, r.currency)}) – Komma-Verdacht`);
      }
      if (minBefore !== null && !firstCheck && r.price <= minBefore * 0.5) {
        suspicions.push(`Preis liegt ${Math.round((1 - r.price / minBefore) * 100)} % unter dem bisherigen Tiefstpreis (${fmtPrice(minBefore, r.currency)})`);
      }
      if (suspicions.length) {
        const msg = 'Preisfehler-Verdacht: ' + suspicions.join(' · ');
        notes.push({ type: 'preisfehler', msg });
        if (settings.telegram.notifyGlitch) {
          alertText = `🚨 PREISFEHLER-VERDACHT\n${article.name || article.domain}\n${suspicions.join('\n')}\n${article.url}`;
        }
      }
    }

    if (r.price !== null) {
      if (firstCheck || prevPrice === null) {
        notes.push({ type: 'neu', msg: `Startpreis erfasst: ${fmtPrice(r.price, r.currency)} (${r.method})` });
      } else if (Math.abs(r.price - prevPrice) > 0.009) {
        const pct = prevPrice > 0 ? ((r.price - prevPrice) / prevPrice) * 100 : 0;
        const dir = r.price < prevPrice ? 'gefallen' : 'gestiegen';
        const msg = `Preis ${dir}: ${fmtPrice(prevPrice, r.currency)} → ${fmtPrice(r.price, r.currency)} (${pct > 0 ? '+' : ''}${pct.toFixed(1).replace('.', ',')} %)`;
        notes.push({ type: r.price < prevPrice ? 'preis_runter' : 'preis_hoch', msg });
        const t = settings.telegram;
        const overThreshold = Math.abs(pct) >= (article.threshold_pct ?? settings.defaultThresholdPct);
        if (overThreshold && ((r.price < prevPrice && t.notifyDrop) || (r.price > prevPrice && t.notifyRise))) {
          alertText = (alertText ? alertText + '\n\n' : '') + `${r.price < prevPrice ? '📉' : '📈'} ${article.name || article.domain}\n${msg}\n${article.url}`;
        }
      }
      // ---------- Bestpreis seit Beobachtung ----------
      if (!firstCheck && priceChanged && minBefore !== null && r.price < minBefore - 0.009) {
        const bmsg = `Neuer Bestpreis seit Beobachtung: ${fmtPrice(r.price, r.currency)} (bisheriger Tiefstpreis: ${fmtPrice(minBefore, r.currency)})`;
        notes.push({ type: 'bestpreis', msg: bmsg });
        if (settings.telegram.notifyBest) {
          alertText = (alertText ? alertText + '\n\n' : '') + `🏆 Bestpreis: ${article.name || article.domain}\n${bmsg}\n${article.url}`;
        }
      }
    }

    if (r.available !== 'unknown' && prevAvail !== 'unknown' && r.available !== prevAvail) {
      if (r.available === 'in_stock' && prevAvail === 'out_of_stock') {
        notes.push({ type: 'wieder_da', msg: 'Wieder verfügbar!' });
        if (settings.telegram.notifyRestock) {
          alertText = (alertText ? alertText + '\n\n' : '') + `🟢 Wieder verfügbar: ${article.name || article.domain}` +
            (r.price !== null ? ` – ${fmtPrice(r.price, r.currency)}` : '') + `\n${article.url}`;
        }
      } else if (r.available === 'out_of_stock') {
        notes.push({ type: 'ausverkauft', msg: 'Jetzt ausverkauft.' });
        if (settings.telegram.notifySoldout) {
          alertText = (alertText ? alertText + '\n\n' : '') + `🔴 Ausverkauft: ${article.name || article.domain}\n${article.url}`;
        }
      }
    }

    const changed = notes.length > 0;
    const heartbeatDue = Date.now() - db.lastHistoryTs(article.id) > HEARTBEAT_MS;
    if (changed || heartbeatDue || firstCheck) {
      db.addHistory(article.id, { price: r.price, currency: r.currency, available: r.available, method: r.method });
    }
    for (const n of notes) db.addEvent(article.id, n.type, n.msg);

    if (r.price === null && !manual) {
      // Nichts gefunden – kein Drama, aber festhalten
      db.setCheckResult(article.id, {
        price: prevPrice, currency: article.last_currency, available: r.available !== 'unknown' ? r.available : prevAvail,
        method: r.method || article.last_method,
        error: 'Kein Preis erkannt. Tipp: Bereich per Klick-Helfer markieren oder KI-Backup aktivieren.',
        errCount: (article.err_count || 0) + 1,
        uvp: article.last_uvp
      });
    } else {
      db.setCheckResult(article.id, {
        price: r.price !== null ? r.price : prevPrice,
        currency: r.currency,
        available: r.available !== 'unknown' ? r.available : prevAvail,
        method: r.method || article.last_method,
        error: r.price === null ? 'Kein Preis erkannt.' : '',
        errCount: r.price === null ? (article.err_count || 0) + 1 : 0,
        uvp: r.price !== null ? r.uvp : article.last_uvp
      });
    }

    if (alertText) {
      try { await telegram.send(settings, alertText); }
      catch (e) { db.addEvent(article.id, 'fehler', 'Telegram-Versand fehlgeschlagen: ' + e.message); }
    }
    return db.getArticle(article.id);
  } catch (e) {
    const wasOk = !article.last_error;
    db.setCheckResult(article.id, {
      price: article.last_price, currency: article.last_currency, available: article.last_available,
      method: article.last_method, error: e.message, errCount: (article.err_count || 0) + 1,
      uvp: article.last_uvp
    });
    if (wasOk) db.addEvent(article.id, 'fehler', `Prüfung fehlgeschlagen: ${e.message}`);
    return db.getArticle(article.id);
  } finally {
    inFlight.delete(article.id);
  }
}

// ---------- Taktgeber: gestaffelt, schonend für Shops und den N100 ----------
const domainLastTouch = new Map(); // Domain -> Zeitstempel der letzten Prüfung
const domainBusy = new Set();      // Domains, die gerade geprüft werden
const DOMAIN_GAP_MS = 90 * 1000;   // pro Shop mindestens 90 s Abstand (Captcha-Vorbeugung)

function dueArticles() {
  const now = Date.now();
  const picked = [];
  const pickedDomains = new Set();
  for (const a of db.listArticles()) {
    if (!a.active || inFlight.has(a.id)) continue;
    if (a.domain && (domainBusy.has(a.domain) || pickedDomains.has(a.domain))) continue;
    if (a.domain && now - (domainLastTouch.get(a.domain) || 0) < DOMAIN_GAP_MS) continue;
    const backoff = Math.min(a.err_count || 0, 4); // bei Dauerfehlern automatisch seltener prüfen
    const interval = a.interval_min * 60000 * (1 + backoff);
    if (a.last_checked && now - a.last_checked < interval) continue;
    picked.push(a);
    if (a.domain) pickedDomains.add(a.domain);
  }
  return picked;
}

function startScheduler() {
  setInterval(async () => {
    const settings = db.getSettings();
    const max = Math.max(1, Number(settings.maxConcurrent) || 2);
    const due = dueArticles();
    while (running < max && due.length) {
      const a = due.shift();
      running++;
      if (a.domain) { domainBusy.add(a.domain); domainLastTouch.set(a.domain, Date.now()); }
      const jitter = Math.random() * 4000; // nicht alle exakt gleichzeitig
      setTimeout(() => {
        checkArticle(a.id).finally(() => {
          running--;
          if (a.domain) { domainBusy.delete(a.domain); domainLastTouch.set(a.domain, Date.now()); }
        });
      }, jitter);
    }
  }, 20000);
}

// ---------- Tägliches Auto-Backup (z. B. in den Google-Drive-Ordner) ----------
function startBackups() {
  const doBackup = () => {
    const settings = db.getSettings();
    if (!settings.backupAuto) return;
    try {
      const dir = settings.backupDir && settings.backupDir.trim()
        ? settings.backupDir.trim()
        : path.join(db.DATA_DIR, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().slice(0, 10);
      const file = path.join(dir, `preispilot-backup-${stamp}.json`);
      fs.writeFileSync(file, JSON.stringify(db.exportAll(), null, 1));
      // Nur die letzten 14 behalten
      const all = fs.readdirSync(dir).filter(f => f.startsWith('preispilot-backup-')).sort();
      for (const old of all.slice(0, Math.max(0, all.length - 14))) fs.unlinkSync(path.join(dir, old));
    } catch (e) {
      db.addEvent(null, 'fehler', 'Auto-Backup fehlgeschlagen: ' + e.message);
    }
  };
  setTimeout(doBackup, 60 * 1000);            // kurz nach dem Start
  setInterval(doBackup, 24 * 60 * 60 * 1000); // dann täglich
}

// Einen Link einmalig prüfen, ohne ihn als Artikel zu speichern (für den Deal-Eingeber)
async function probeUrl(url) {
  const settings = db.getSettings();
  const pseudo = {
    url, name: '',
    domain: scraper.domainOf(url),
    selector: '' // nutzt automatisch den Shop-Selektor, falls vorhanden
  };
  const r = await detect(pseudo, settings);
  // Bild und Specs separat aus der Seite ziehen (detect liefert sie nicht durch)
  let image = '', specs = '';
  try {
    const page = await scraper.fetchPage(url).catch(() => null);
    if (page && page.html) {
      const s = scraper.extractStructured(page.html);
      image = s.image || '';
      specs = s.specs || '';
    }
  } catch { /* egal */ }
  return {
    name: r.suggestedName || '',
    price: r.price,
    currency: r.currency,
    uvp: r.uvp,
    ean: r.suggestedEan || '',
    available: r.available,
    method: r.method,
    image, specs,
    merchant: pseudo.domain.replace(/^www\./, '')
  };
}

module.exports = { startScheduler, startBackups, checkArticle, probeUrl, fmtPrice, AVAIL_DE };
