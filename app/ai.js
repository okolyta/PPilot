// PreisPilot – Erkennung Stufe 3: KI-Backup über austauschbare Provider (OpenAI-kompatible Schnittstelle)
'use strict';

function activeProvider(settings) {
  const list = settings.providers || [];
  return list.find(p => p.id === settings.activeProviderId) || list[0] || null;
}

function normBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

async function chat(provider, messages, { maxTokens = 300, timeoutMs = 45000 } = {}) {
  if (!provider || !provider.apiKey) throw new Error('Kein API-Schlüssel hinterlegt.');
  if (!provider.model) throw new Error('Kein Modell ausgewählt.');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(normBase(provider.baseUrl) + '/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + provider.apiKey,
        'HTTP-Referer': 'http://localhost',
        'X-Title': 'PreisPilot'
      },
      body: JSON.stringify({ model: provider.model, messages, temperature: 0, max_tokens: maxTokens })
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`KI-Anbieter antwortete mit ${res.status}: ${text.slice(0, 300)}`);
    const data = JSON.parse(text);
    const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('Leere Antwort vom KI-Anbieter.');
    return content;
  } finally {
    clearTimeout(timer);
  }
}

// Live-Modellliste (OpenRouter liefert hier auch die Preise mit – andere Anbieter zumindest die Namen)
async function listModels(provider) {
  if (!provider) throw new Error('Kein Anbieter ausgewählt.');
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers['Authorization'] = 'Bearer ' + provider.apiKey;
  const res = await fetch(normBase(provider.baseUrl) + '/models', { headers });
  if (!res.ok) throw new Error(`Modellliste nicht abrufbar (${res.status}). Stimmen Basis-URL und Schlüssel?`);
  const data = await res.json();
  const arr = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []);
  return arr.map(m => {
    const promptPrice = m.pricing ? parseFloat(m.pricing.prompt) : null;
    return {
      id: m.id || m.name,
      name: m.name || m.id,
      // Preis pro 1 Mio. Eingabe-Tokens in USD, falls der Anbieter ihn liefert
      promptPerMio: promptPrice !== null && isFinite(promptPrice) ? +(promptPrice * 1e6).toFixed(3) : null
    };
  }).filter(m => m.id).sort((a, b) => {
    if (a.promptPerMio === null && b.promptPerMio === null) return String(a.id).localeCompare(String(b.id));
    if (a.promptPerMio === null) return 1;
    if (b.promptPerMio === null) return -1;
    return a.promptPerMio - b.promptPerMio;
  });
}

function parseJsonLoose(s) {
  let t = String(s).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start > -1 && end > start) t = t.slice(start, end + 1);
  return JSON.parse(t);
}

// Stufe 3: aus dem Seitentext Preis + Verfügbarkeit ziehen – strikt, ohne Raten
async function extractPriceAI(provider, pageText, articleName) {
  const sys = 'Du extrahierst Produktdaten aus dem Text einer Händlerseite. Antworte AUSSCHLIESSLICH mit einem JSON-Objekt, ohne Erklärung, ohne Markdown. Schema: {"preis": Zahl oder null, "waehrung": "EUR"|"USD"|"GBP"|"CHF"|null, "verfuegbar": "ja"|"nein"|"unklar"}. Regeln: Nimm den aktuellen Verkaufspreis des Hauptprodukts (nicht UVP, nicht durchgestrichene Preise, nicht Zubehör oder "Kunden kauften auch"). Wenn du dir nicht sicher bist, gib null bzw. "unklar" zurück. Erfinde NIEMALS Werte.';
  const user = `Produkt (falls bekannt): ${articleName || 'unbekannt'}\n\nSeitentext:\n${String(pageText).slice(0, 14000)}`;
  const raw = await chat(provider, [
    { role: 'system', content: sys },
    { role: 'user', content: user }
  ], { maxTokens: 120 });
  const data = parseJsonLoose(raw);
  const price = (typeof data.preis === 'number' && isFinite(data.preis) && data.preis >= 0) ? data.preis : null;
  const currency = ['EUR', 'USD', 'GBP', 'CHF'].includes(data.waehrung) ? data.waehrung : null;
  const map = { ja: 'in_stock', nein: 'out_of_stock', unklar: 'unknown' };
  return { price, currency, available: map[data.verfuegbar] || 'unknown' };
}

module.exports = { activeProvider, chat, listModels, extractPriceAI };
