// PreisPilot – Deal-Texte für MyDealz: Vorlage (ohne KI) oder KI-geschrieben in DEINEM Stil
'use strict';
const ai = require('./ai');
const db = require('./db');

function fmtEuro(n) {
  if (n === null || n === undefined || n === '') return null;
  return Number(n).toFixed(2).replace('.', ',') + ' €';
}
function rabatt(price, ref) {
  if (!price || !ref || ref <= price) return null;
  return Math.round((1 - price / ref) * 100);
}

// Titel-Vorschlag im MyDealz-Stil: [Händler] Produktname für Preis (statt UVP)
function suggestTitle(d) {
  const parts = [];
  if (d.merchant) parts.push('[' + d.merchant + ']');
  if (d.title) parts.push(d.title);
  let tail = [];
  if (d.price) tail.push('für ' + fmtEuro(d.price));
  const r = rabatt(d.price, d.uvp);
  if (d.uvp) tail.push('statt ' + fmtEuro(d.uvp) + (r ? ` (−${r} %)` : ''));
  return (parts.join(' ') + (tail.length ? ' ' + tail.join(' ') : '')).trim();
}

// Eckdaten-Block unter jeden Text (sachlich, immer korrekt)
function factsBlock(d) {
  const lines = [];
  if (d.price) lines.push('Preis: ' + fmtEuro(d.price));
  if (d.uvp) {
    const r = rabatt(d.price, d.uvp);
    lines.push('UVP/VGP: ' + fmtEuro(d.uvp) + (r ? ` (−${r} %)` : ''));
  }
  if (d.compare_price) {
    const r = rabatt(d.price, d.compare_price);
    lines.push('Bester Vergleichspreis: ' + fmtEuro(d.compare_price) + (r ? ` (du sparst ${r} %)` : ''));
  }
  if (d.shipping !== null && d.shipping !== undefined && d.shipping !== '') {
    lines.push('Versand: ' + (Number(d.shipping) === 0 ? 'kostenlos' : fmtEuro(d.shipping)));
  }
  if (d.code) lines.push('Gutscheincode: ' + d.code);
  if (d.compare_url) lines.push('Preisvergleich: ' + d.compare_url);
  if (d.url) lines.push('Zum Deal: ' + d.url);
  return lines.join('\n');
}

// Ersparnis-Satz fürs Fließtext-Intro, wenn ein Vergleichspreis bekannt ist
function ersparnisSatz(d) {
  if (d.compare_price && d.price && d.compare_price > d.price) {
    const r = rabatt(d.price, d.compare_price);
    return `Laut Preisvergleich liegt der beste andere Kurs bei ${fmtEuro(d.compare_price)}, hier sparst du also rund ${r} %.`;
  }
  if (d.uvp && d.price && d.uvp > d.price) {
    const r = rabatt(d.price, d.uvp);
    return `Das sind rund ${r} % unter der UVP von ${fmtEuro(d.uvp)}.`;
  }
  return '';
}

// Vorlage ohne KI
function templateBody(d) {
  const intro = [];
  if (d.title) {
    intro.push(`${d.title}${d.merchant ? ' bei ' + d.merchant : ''} für ${fmtEuro(d.price) || '—'}.`);
  }
  const es = ersparnisSatz(d);
  if (es) intro.push(es);
  intro.push('');
  intro.push(factsBlock(d));
  return intro.join('\n');
}

// ---------- Clevere Auswahl der passendsten Sprachproben ----------
function tokenize(s) {
  return String(s || '').toLowerCase().match(/[a-zäöüß0-9]{3,}/g) || [];
}
const STOP = new Set(['und','der','die','das','für','mit','von','den','ein','eine','ist','auf','bei','zum','zur','aus','wie','auch','noch','aber','oder','des','dem','sich','man','hier','euch','ihr']);
function scoreAndSort(samples, deal) {
  const haystack = new Set([
    ...tokenize(deal.title), ...tokenize(deal.category),
    ...tokenize(deal.merchant), ...tokenize(deal.specs)
  ].filter(w => !STOP.has(w)));
  return samples.map(s => {
    const tagWords = tokenize(s.tags);
    const textWords = new Set(tokenize(s.text).filter(w => !STOP.has(w)));
    let score = 0;
    for (const t of tagWords) if (haystack.has(t)) score += 3;
    for (const w of haystack) if (textWords.has(w)) score += 1;
    return { s, score };
  }).sort((a, b) => b.score - a.score).map(x => x.s);
}
function pickVoiceSamples(deal, max = 2, forcedId = null) {
  const all = db.listVoiceSamples();
  if (!all.length) return [];
  if (forcedId) {
    const f = all.find(s => s.id === Number(forcedId));
    if (f) {
      const rest = scoreAndSort(all.filter(s => s.id !== f.id), deal).slice(0, Math.max(0, max - 1));
      return [f, ...rest];
    }
  }
  return scoreAndSort(all, deal).slice(0, max);
}

// ---------- KI-Text in DEINEM Stil ----------
async function aiBody(settings, d, opts = {}) {
  const provider = settings.dealTextProviderId
    ? (settings.providers || []).find(p => p.id === settings.dealTextProviderId)
    : ai.activeProvider(settings);
  if (!provider || !provider.apiKey || !provider.model) {
    throw new Error('Für KI-Texte bitte in den Einstellungen einen KI-Anbieter mit Modell einrichten.');
  }

  const samples = pickVoiceSamples(d, opts.sampleCount || 2, opts.forcedSampleId || null);
  const facts = factsBlock(d);
  const wantTypo = !!opts.typos;

  const sys = [
    'Du schreibst den Beschreibungstext für einen Schnäppchen-Deal auf der deutschen Plattform MyDealz.',
    'Schreibe AUSSCHLIESSLICH so, wie der Nutzer in seinen Beispieltexten schreibt: locker, persönlich, ehrlich, wie ein Mensch in einem Forum.',
    'Der Text darf NIEMALS nach KI oder Werbung klingen.',
    'STRENG VERBOTEN: Gedankenstriche als Stilmittel, Marketing-Floskeln, Wörter wie "zudem", "darüber hinaus",',
    '"in der heutigen Zeit", "ein wahrer Genuss", "Tauchen Sie ein", aufgeblasene Adjektive, Sie-Anrede falls der Nutzer duzt.',
    'Schreibe wie der Nutzer: meist per "ihr/euch".',
    'Erfinde KEINE Fakten und KEINE Produkteigenschaften. Nutze nur die unten gelieferten Daten.',
    'Wenn etwas unbekannt ist, lass es weg. Keine erfundenen Tests, keine erfundenen Erfahrungen.',
    wantTypo ? 'Baue ein oder zwei beiläufige, glaubwürdige Tippfehler ein, damit es menschlich wirkt (nicht übertreiben).' : 'Schreibe locker, kleine Unregelmäßigkeiten sind ok.',
    'Schreibe 3 bis 7 Sätze Fließtext. KEINEN Titel, KEINE Eckdaten-Liste (die hängt das System selbst an).'
  ].join(' ');

  let user = '';
  if (samples.length) {
    user += 'Hier sind echte Texte des Nutzers. Ahme GENAU diesen Tonfall, Rhythmus und die Wortwahl nach, aber übernimm NICHT den Inhalt:\n\n';
    samples.forEach((s, i) => { user += `--- Beispiel ${i + 1}${s.label ? ' (' + s.label + ')' : ''} ---\n${s.text}\n\n`; });
  } else {
    user += 'Schreibe locker, persönlich und menschlich, im Stil eines erfahrenen MyDealz-Nutzers, der duzt.\n\n';
  }
  user += 'Schreibe jetzt den Beschreibungstext für diesen Deal. Daten:\n' + facts + '\n';
  if (d.specs) user += '\nWeitere Produktdaten (nur nutzen, wenn wirklich interessant, nicht stumpf aufzählen):\n' + d.specs + '\n';
  if (d.category) user += '\nKategorie: ' + d.category + '\n';
  const es = ersparnisSatz(d);
  if (es) user += '\nWenn es passt, erwähne beiläufig die Ersparnis: ' + es + '\n';
  user += '\nNur der Fließtext, ohne Titel, ohne Datenliste.';

  let text = await ai.chat(provider, [
    { role: 'system', content: sys },
    { role: 'user', content: user }
  ], { maxTokens: 500 });

  text = String(text).trim().replace(/^["“”]|["“”]$/g, '');
  text = text.replace(/\s+—\s+/g, ', ').replace(/\s+–\s+/g, ', ');
  return { body: text + '\n\n' + facts, usedSamples: samples.map(s => ({ id: s.id, label: s.label })) };
}

module.exports = { suggestTitle, factsBlock, templateBody, aiBody, pickVoiceSamples, fmtEuro, rabatt };
