// PreisPilot – Erkennung Stufe 2: Seitenabruf + strukturierte Daten (JSON-LD, og:price, Schema.org)
'use strict';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// Versteht deutsche und internationale Preisformate: "1.234,56 €", "€1,234.56", "1234.56", "19,-"
function parsePrice(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') return isFinite(input) ? input : null;
  let s = String(input).replace(/\u00a0/g, ' ').trim();
  if (!s) return null;
  s = s.replace(/,\s*[-–—]+/g, ',00');                 // "19,-" -> "19,00"
  const m = s.match(/-?\d+(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?/);
  if (!m) return null;
  let num = m[0].replace(/\s/g, '');
  const lastComma = num.lastIndexOf(',');
  const lastDot = num.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) num = num.replace(/\./g, '').replace(',', '.');
    else num = num.replace(/,/g, '');
  } else if (lastComma > -1) {
    const dec = num.length - lastComma - 1;
    num = dec === 3 && num.replace(/,/g, '').length > 3 ? num.replace(/,/g, '') : num.replace(/,/g, '.');
  } else if (lastDot > -1) {
    const dec = num.length - lastDot - 1;
    if (dec === 3) num = num.replace(/\./g, '');
  }
  const val = parseFloat(num);
  return isFinite(val) && val >= 0 ? val : null;
}

function detectCurrency(s) {
  if (!s) return null;
  const t = String(s).toUpperCase();
  if (t.includes('€') || t.includes('EUR')) return 'EUR';
  if (t.includes('$') || t.includes('USD')) return 'USD';
  if (t.includes('£') || t.includes('GBP')) return 'GBP';
  if (t.includes('CHF')) return 'CHF';
  if (t.includes('PLN') || t.includes('ZŁ')) return 'PLN';
  return null;
}

async function fetchPage(url, { timeoutMs = 25000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'de-DE,de;q=0.9,en;q=0.6',
        'Cache-Control': 'no-cache'
      }
    });
    const html = await res.text();
    return { status: res.status, ok: res.ok, html, finalUrl: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&euro;/g, '€').replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(Number(n)); } catch { return ' '; }
    });
}

function htmlToText(html, maxLen = 16000) {
  if (!html) return '';
  let t = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  t = decodeEntities(t).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.slice(0, maxLen);
}

const AVAIL_MAP = [
  [/instock|in_stock|limitedavailability|onlineonly|instoreonly/i, 'in_stock'],
  [/outofstock|out_of_stock|soldout|discontinued/i, 'out_of_stock'],
  [/preorder|presale|backorder/i, 'preorder']
];
function mapAvailability(v) {
  if (!v) return 'unknown';
  const s = String(v);
  for (const [re, val] of AVAIL_MAP) if (re.test(s)) return val;
  return 'unknown';
}

// GTIN/EAN-Prüfziffer (Mod-10) – verhindert, dass zufällige Zahlen als EAN durchgehen
function validGtin(s) {
  const d = String(s || '').replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(d.length)) return false;
  const digits = d.split('').map(Number);
  const check = digits.pop();
  let sum = 0;
  digits.reverse().forEach((n, i) => { sum += n * (i % 2 === 0 ? 3 : 1); });
  return (10 - (sum % 10)) % 10 === check;
}

function* walkJson(node) {
  if (!node || typeof node !== 'object') return;
  yield node;
  if (Array.isArray(node)) { for (const n of node) yield* walkJson(n); return; }
  for (const k of Object.keys(node)) yield* walkJson(node[k]);
}

function extractJsonLd(html) {
  const out = { price: null, currency: null, available: 'unknown', name: null, ean: null, brand: null, model: null, mpn: null, uvp: null };
  const re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    let data;
    try { data = JSON.parse(m[1].trim()); } catch { continue; }
    for (const node of walkJson(data)) {
      const type = String(node['@type'] || '');
      if (/Product/i.test(type) && node.name && !out.name) out.name = String(node.name).slice(0, 160);
      // EAN/GTIN in allen Spielarten (gtin14 > gtin13 > gtin > gtin12 > gtin8)
      if (!out.ean) {
        for (const key of ['gtin13', 'gtin14', 'gtin', 'gtin12', 'gtin8']) {
          const v = String(node[key] || '').replace(/\D/g, '');
          if (v && validGtin(v)) { out.ean = v; break; }
        }
      }
      if (!out.brand && node.brand) out.brand = typeof node.brand === 'string' ? node.brand : (node.brand.name || null);
      if (!out.model && node.model) out.model = typeof node.model === 'string' ? node.model : (node.model.name || null);
      if (!out.mpn && node.mpn) out.mpn = String(node.mpn);
      const isOffer = /Offer/i.test(type) || node.price !== undefined || node.lowPrice !== undefined;
      if (!isOffer) continue;
      const p = parsePrice(node.price ?? node.lowPrice ?? (node.priceSpecification && node.priceSpecification.price));
      if (p !== null && out.price === null) {
        out.price = p;
        out.currency = detectCurrency(node.priceCurrency) || out.currency;
      }
      // UVP/Streichpreis aus priceSpecification (Typ ListPrice/SRP/RRP)
      if (!out.uvp && node.priceSpecification) {
        const specs = Array.isArray(node.priceSpecification) ? node.priceSpecification : [node.priceSpecification];
        for (const spec of specs) {
          if (spec && /ListPrice|SRP|RRP|StrikePrice/i.test(String(spec.priceType || spec['@type'] || ''))) {
            const u = parsePrice(spec.price);
            if (u !== null) { out.uvp = u; break; }
          }
        }
      }
      const av = mapAvailability(node.availability);
      if (av !== 'unknown' && out.available === 'unknown') out.available = av;
    }
  }
  return out;
}

// EAN-Notnägel ohne strukturierte Daten: rohe JSON-Schnipsel, Microdata, beschriftete Tabellen
function extractEanFallback(html) {
  const candidates = [];
  let m;
  const reJson = /"gtin1?[2348]?"\s*:\s*"?(\d{8,14})"?/gi;
  while ((m = reJson.exec(html)) !== null) candidates.push(m[1]);
  const reMicro = /itemprop\s*=\s*["']gtin1?[234]?["'][^>]*content\s*=\s*["'](\d{8,14})["']/gi;
  while ((m = reMicro.exec(html)) !== null) candidates.push(m[1]);
  // Beschriftung "EAN"/"GTIN" gefolgt von einer Nummer in der Nähe (Tabellenzeilen, dt/dd, Spans)
  const reLabel = /\b(?:EAN|GTIN)(?:-?Code|-?Nummer|-?Nr\.?)?\b[^0-9]{0,120}?(\d{8,14})/gi;
  while ((m = reLabel.exec(html)) !== null) candidates.push(m[1]);
  // Erst 13-stellige mit gültiger Prüfziffer, dann der Rest
  const valid = candidates.filter(validGtin);
  return valid.find(c => c.length === 13) || valid[0] || null;
}


// UVP/Streichpreis im HTML finden: durchgestrichene Tags, typische CSS-Klassen,
// Beschriftungen wie "UVP", "Statt", "vorher" (z. B. bei Höffner). Erster plausibler Treffer
// in Dokument-Reihenfolge gewinnt (Produktbereich steht fast immer oben).
function extractUvpFallback(html, price) {
  if (!price) return null;
  const cands = [];
  let m;
  const reDel = /<(?:del|s|strike)\b[^>]*>([\s\S]{0,120}?)<\/(?:del|s|strike)>/gi;
  while ((m = reDel.exec(html)) !== null) {
    const p = parsePrice(decodeEntities(m[1]).replace(/<[^>]+>/g, ' '));
    if (p !== null) cands.push({ pos: m.index, val: p });
  }
  const reCls = /class\s*=\s*["'][^"']*(?:uvp|old-?price|oldPrice|was-?price|strike|crossed|price-?before)[^"']*["'][^>]*>([^<]{1,50})/gi;
  while ((m = reCls.exec(html)) !== null) {
    const p = parsePrice(decodeEntities(m[1]));
    if (p !== null) cands.push({ pos: m.index, val: p });
  }
  const reLab = /\b(?:UVP|Statt|vorher|ehem\.|Streichpreis|Originalpreis|Bisher)\b[^0-9€]{0,40}?(\d{1,3}(?:[.\s]\d{3})*(?:,\d{2})?|\d+(?:[.,]\d{1,2})?)/gi;
  while ((m = reLab.exec(html)) !== null) {
    const p = parsePrice(m[1]);
    if (p !== null) cands.push({ pos: m.index, val: p });
  }
  // Plausibel: spürbar über dem aktuellen Preis, aber nicht absurd (Schutz vor fremden Preisen auf der Seite)
  const ok = cands.filter(c => c.val > price * 1.04 && c.val < price * 60).sort((a, b) => a.pos - b.pos);
  return ok.length ? ok[0].val : null;
}

function metaContent(html, attr, names) {
  for (const name of names) {
    const re = new RegExp(`<meta[^>]+${attr}\\s*=\\s*["']${name.replace(/[:.]/g, '\\$&')}["'][^>]*>`, 'i');
    const tag = html.match(re);
    if (!tag) continue;
    const c = tag[0].match(/content\s*=\s*["']([^"']*)["']/i);
    if (c && c[1].trim()) return c[1].trim();
  }
  return null;
}

function extractStructured(html) {
  const ld = extractJsonLd(html);
  let price = ld.price;
  let currency = ld.currency;
  let available = ld.available;
  let source = price !== null ? 'json-ld' : null;

  if (price === null) {
    const metaPrice = metaContent(html, 'property', ['product:price:amount', 'og:price:amount'])
      || metaContent(html, 'name', ['product:price:amount', 'twitter:data1']);
    const p = parsePrice(metaPrice);
    if (p !== null) {
      price = p;
      currency = currency || detectCurrency(metaContent(html, 'property', ['product:price:currency', 'og:price:currency']));
      source = 'meta-tag';
    }
  }
  if (price === null) {
    const ip = html.match(/itemprop\s*=\s*["']price["'][^>]*content\s*=\s*["']([^"']+)["']/i)
      || html.match(/content\s*=\s*["']([^"']+)["'][^>]*itemprop\s*=\s*["']price["']/i);
    const p = ip ? parsePrice(ip[1]) : null;
    if (p !== null) { price = p; source = 'microdata'; }
  }
  // Amazon-spezifisch: Preis steckt in eigenen Spans, nicht im JSON-LD
  if (price === null) {
    const amazon = extractAmazonPrice(html);
    if (amazon.price !== null) {
      price = amazon.price;
      source = 'amazon';
      if (!currency) currency = 'EUR';
    }
  }
  if (available === 'unknown') {
    const av = metaContent(html, 'property', ['product:availability', 'og:availability']);
    available = mapAvailability(av);
  }
  if (available === 'unknown') {
    const link = html.match(/itemprop\s*=\s*["']availability["'][^>]*(?:href|content)\s*=\s*["']([^"']+)["']/i);
    if (link) available = mapAvailability(link[1]);
  }
  const ogTitle = metaContent(html, 'property', ['og:title']) || (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const name = ld.name || (ogTitle ? decodeEntities(ogTitle).trim().slice(0, 160) : null);
  const ean = ld.ean || extractEanFallback(html);
  let uvp = ld.uvp || extractUvpFallback(html, price);
  if (uvp !== null && price !== null && uvp <= price * 1.04) uvp = null;
  const image = extractImage(html);
  const specs = extractSpecs(html);
  return { price, currency: currency || 'EUR', available, source, name, ean, brand: ld.brand, model: ld.model || ld.mpn, uvp, image, specs };
}

// Amazon zeigt den Preis in zerlegten Spans (a-price-whole + a-price-fraction)
// oder in versteckten Feldern. Hier robust zusammensetzen.
function extractAmazonPrice(html) {
  let price = null;
  let m = html.match(/<span class="a-price[^"]*"[^>]*>\s*<span class="a-offscreen">([^<]+)<\/span>/i);
  if (m) price = parsePrice(m[1]);
  if (price === null) {
    const whole = html.match(/<span class="a-price-whole">([\d.\s]+)/i);
    const frac = html.match(/<span class="a-price-fraction">(\d{2})/i);
    if (whole) {
      const w = whole[1].replace(/[^\d]/g, '');
      price = parsePrice(w + (frac ? ',' + frac[1] : ',00'));
    }
  }
  if (price === null) {
    m = html.match(/data-asin-price="([\d.,]+)"/i) || html.match(/"priceAmount"\s*:\s*([\d.]+)/i);
    if (m) price = parsePrice(m[1]);
  }
  return { price };
}

// Produktbild: og:image bevorzugt (fast überall vorhanden und sauber)
function extractImage(html) {
  const og = metaContent(html, 'property', ['og:image', 'og:image:secure_url'])
    || metaContent(html, 'name', ['twitter:image', 'twitter:image:src']);
  if (og && /^https?:\/\//i.test(og)) return og;
  // JSON-LD image
  const m = html.match(/"image"\s*:\s*"(https?:\/\/[^"]+)"/i)
    || html.match(/"image"\s*:\s*\[\s*"(https?:\/\/[^"]+)"/i);
  return m ? m[1] : null;
}

// Produktdaten/Spezifikationen aus typischen Tabellen (inkl. Amazon-Detailtabellen)
function extractSpecs(html, maxRows = 12) {
  const rows = [];
  const seen = new Set();
  const push = (k, v) => {
    k = decodeEntities(k).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().replace(/:$/, '');
    v = decodeEntities(v).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (k.length < 2 || k.length > 40 || v.length < 1 || v.length > 120) return;
    if (/^(preis|price|eur|versand|menge|anzahl)$/i.test(k)) return;
    const key = k.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    rows.push(k + ': ' + v);
  };
  // Klassische Tabellenzeilen <tr><th/td>Label</th><td>Wert</td>
  let m;
  const reTr = /<tr[^>]*>\s*<t[hd][^>]*>([\s\S]*?)<\/t[hd]>\s*<t[hd][^>]*>([\s\S]*?)<\/t[hd]>\s*<\/tr>/gi;
  while ((m = reTr.exec(html)) !== null && rows.length < maxRows) push(m[1], m[2]);
  // Definitionslisten <dt>/<dd>
  const reDl = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
  while ((m = reDl.exec(html)) !== null && rows.length < maxRows) push(m[1], m[2]);
  return rows.join('\n');
}

// Letzte kostenlose Rettung: typische "ausverkauft"-Formulierungen im sichtbaren Text
const OUT_PHRASES = [
  'ausverkauft', 'derzeit nicht verfügbar', 'zurzeit nicht verfügbar', 'momentan nicht verfügbar',
  'nicht auf lager', 'nicht lieferbar', 'artikel ist leider nicht', 'vergriffen', 'sold out', 'out of stock',
  'derzeit nicht auf lager', 'aktuell nicht verfügbar', 'nicht mehr verfügbar'
];
const IN_PHRASES = [
  'auf lager', 'sofort lieferbar', 'sofort verfügbar', 'lieferbar in', 'in den warenkorb', 'jetzt kaufen',
  'add to cart', 'in stock', 'versandfertig'
];
function availabilityFromText(text) {
  const t = (text || '').toLowerCase();
  for (const p of OUT_PHRASES) if (t.includes(p)) return 'out_of_stock';
  for (const p of IN_PHRASES) if (t.includes(p)) return 'in_stock';
  return 'unknown';
}

// Erkennt Platzhalter-/Schutzseiten, die trotz HTTP 200 statt der echten Seite kommen
const BLOCK_PHRASES = [
  'vorübergehende dienstunterbrechung', 'systeme sind derzeit überlastet',
  'zum schutz ihrer daten', 'temporarily unavailable', 'service temporarily unavailable',
  'access denied', 'request blocked', 'are you a human', 'enable javascript and cookies'
];
function looksBlocked(html) {
  const t = (html || '').toLowerCase();
  return BLOCK_PHRASES.some(p => t.includes(p)) && t.length < 60000;
}

module.exports = { domainOf, parsePrice, detectCurrency, fetchPage, htmlToText, extractStructured, availabilityFromText, validGtin, looksBlocked, UA };
