/* PreisPilot – Dashboard-Logik */
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

let articles = [];
let settingsCache = null;
let filter = 'all';
let detailId = null;
let pollTimer = null;

// ---------- Helfer ----------
async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Unbekannter Fehler.');
  return data;
}
function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('bad', bad);
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), bad ? 6000 : 3200);
}
function fmtPrice(p, c) {
  if (p === null || p === undefined) return '–';
  const sym = { EUR: '€', USD: '$', GBP: '£', CHF: 'CHF' }[c || 'EUR'] || (c || '');
  return p.toFixed(2).replace('.', ',') + '\u202f' + sym;
}
function rel(ts) {
  if (!ts) return 'noch nie';
  const d = Date.now() - ts;
  if (d < 90e3) return 'gerade eben';
  if (d < 3600e3) return 'vor ' + Math.round(d / 60e3) + ' Min.';
  if (d < 86400e3) return 'vor ' + Math.round(d / 3600e3) + ' Std.';
  return 'vor ' + Math.round(d / 86400e3) + ' Tagen';
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const AVAIL = { in_stock: ['verfügbar', 'in'], out_of_stock: ['ausverkauft', 'out'], preorder: ['vorbestellbar', 'in'], unknown: ['Status unbekannt', 'unknown'] };

function changeOf(a) {
  const pts = (a.spark || []).filter(p => p.price !== null);
  if (pts.length < 2) return null;
  let last = pts[pts.length - 1].price, prev = null;
  for (let i = pts.length - 2; i >= 0; i--) if (Math.abs(pts[i].price - last) > 0.009) { prev = pts[i].price; break; }
  if (prev === null || prev === 0) return null;
  return { pct: ((last - prev) / prev) * 100, prev, last };
}
function isBack(a) {
  const sp = a.spark || [];
  if (a.last_available !== 'in_stock') return false;
  return sp.slice(-6, -1).some(p => p.available === 'out_of_stock');
}

// ---------- Sparkline ----------
function sparkSVG(points, w = 130, h = 44, cls = 'a-spark') {
  const pts = (points || []).filter(p => p.price !== null);
  if (pts.length < 2) return `<svg class="${cls}" viewBox="0 0 ${w} ${h}"></svg>`;
  const prices = pts.map(p => p.price);
  const min = Math.min(...prices), max = Math.max(...prices);
  const pad = 4, span = (max - min) || 1;
  const x = i => pad + (i / (pts.length - 1)) * (w - 2 * pad);
  const y = p => h - pad - ((p - min) / span) * (h - 2 * pad);
  // Bon-Stil: Treppenlinie, weil Preise springen statt gleiten
  let dLine = `${x(0)},${y(prices[0])}`;
  for (let i = 1; i < pts.length; i++) dLine += ` ${x(i)},${y(prices[i - 1])} ${x(i)},${y(prices[i])}`;
  const color = prices[prices.length - 1] <= prices[0] ? 'var(--drop)' : 'var(--rise)';
  const area = `${x(0)},${h} ${dLine} ${x(pts.length - 1)},${h}`;
  return `<svg class="${cls}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <polyline class="area" points="${area}" fill="${color}"/>
    <polyline points="${dLine}" stroke="${color}"/>
  </svg>`;
}

// ---------- Übersicht ----------
function matchesFilter(a) {
  const ch = changeOf(a);
  switch (filter) {
    case 'drop': return ch && ch.pct < -0.01;
    case 'back': return isBack(a);
    case 'out': return a.last_available === 'out_of_stock';
    case 'error': return !!a.last_error;
    case 'paused': return !a.active;
    default: return true;
  }
}
function renderList() {
  const list = $('#article-list');
  const visible = articles.filter(matchesFilter);
  $('#empty-state').classList.toggle('hidden', articles.length > 0);
  list.innerHTML = visible.map(a => {
    const ch = changeOf(a);
    const [availText, availCls] = AVAIL[a.last_available] || AVAIL.unknown;
    const name = a.name || a.url;
    return `<div class="article ${a.active ? '' : 'paused'}" data-id="${a.id}" tabindex="0" role="button" aria-label="${esc(name)}">
      <div class="a-info">
        <div class="a-name">${esc(name)}</div>
        <div class="a-sub">
          <span>${esc(a.domain)}</span>
          <span>${esc(a.last_method || 'noch nicht geprüft')}</span>
          <span>${rel(a.last_checked)}</span>
          ${a.ean ? '<span>EAN ✓</span>' : ''}
          ${a.last_error ? `<span class="err">⚠ ${esc(a.last_error.split('.')[0])}</span>` : ''}
        </div>
      </div>
      <div class="a-pricewrap">
        <div class="a-price">${fmtPrice(a.last_price, a.last_currency)}</div>
        ${a.last_uvp && a.last_price && a.last_uvp > a.last_price ? `<div class="a-uvp">statt ${fmtPrice(a.last_uvp, a.last_currency)}</div>` : ''}
        ${ch ? `<span class="a-change ${ch.pct < 0 ? 'down' : 'up'}">${ch.pct < 0 ? '▼' : '▲'} ${Math.abs(ch.pct).toFixed(1).replace('.', ',')} %</span>` : ''}
        <div class="a-avail ${availCls}">${availText}${isBack(a) ? ' · wieder da!' : ''}</div>
      </div>
      ${sparkSVG(a.spark)}
    </div>`;
  }).join('') || (articles.length ? '<div class="empty"><h2>Nichts in diesem Filter.</h2></div>' : '');
  $$('#article-list .article').forEach(el => {
    el.addEventListener('click', () => openDetail(Number(el.dataset.id)));
    el.addEventListener('keydown', e => { if (e.key === 'Enter') openDetail(Number(el.dataset.id)); });
  });
}
function renderTicker(status) {
  $('#t-count').textContent = articles.filter(a => a.active).length;
  $('#t-drop').textContent = articles.filter(a => { const c = changeOf(a); return c && c.pct < -0.01; }).length;
  $('#t-back').textContent = articles.filter(isBack).length;
  const badge = $('#event-badge');
  badge.textContent = status.unseenEvents;
  badge.classList.toggle('hidden', !status.unseenEvents);
}

async function refresh() {
  try {
    const [ov, status] = await Promise.all([api('GET', '/api/overview'), api('GET', '/api/status')]);
    articles = ov.articles;
    renderList();
    renderTicker(status);
    updatePwCard(status);
  } catch (e) { /* Server kurz weg – nächster Versuch kommt */ }
}

// ---------- Artikel hinzufügen ----------
$('#add-btn').addEventListener('click', addArticle);
$('#add-url').addEventListener('keydown', e => { if (e.key === 'Enter') addArticle(); });
async function addArticle() {
  const input = $('#add-url');
  const url = input.value.trim();
  if (!url) return input.focus();
  $('#add-btn').disabled = true;
  try {
    await api('POST', '/api/articles', { url });
    input.value = '';
    toast('Artikel aufgenommen – erste Prüfung läuft.');
    setTimeout(refresh, 1500);
    setTimeout(refresh, 7000);
  } catch (e) { toast(e.message, true); }
  $('#add-btn').disabled = false;
}

// ---------- Filter & Tabs ----------
$$('#filter-chips .chip').forEach(c => c.addEventListener('click', () => {
  $$('#filter-chips .chip').forEach(x => x.classList.remove('active'));
  c.classList.add('active');
  filter = c.dataset.filter;
  renderList();
}));
function switchTab(name) {
  $$('.tab').forEach(x => x.classList.toggle('active', x.dataset.tab === name));
  $$('.tabpane').forEach(x => x.classList.remove('active'));
  $('#tab-' + name).classList.add('active');
  if (name === 'events') loadEvents();
  if (name === 'settings') loadSettings();
  if (name === 'deals') loadDeals();
}
$$('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));

// ---------- Meldungen ----------
async function loadEvents() {
  const events = await api('GET', '/api/events');
  $('#event-empty').classList.toggle('hidden', events.length > 0);
  $('#event-list').innerHTML = events.map(e => `
    <div class="event ${esc(e.type)}">
      <time>${new Date(e.ts).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</time>
      <span class="e-name">${esc(e.article_name || (e.article_url ? new URL(e.article_url).hostname : 'System'))}</span>
      <span>${esc(e.message)}</span>
    </div>`).join('');
  api('POST', '/api/events/seen').then(refresh).catch(() => {});
}

// ---------- Detail-Panel ----------
function closeDetail() { $('#detail').classList.add('hidden'); $('#detail-backdrop').classList.add('hidden'); detailId = null; }
$('#d-close').addEventListener('click', closeDetail);
$('#detail-backdrop').addEventListener('click', closeDetail);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDetail(); });

async function openDetail(id) {
  detailId = id;
  const a = articles.find(x => x.id === id);
  if (!a) return;
  $('#detail').classList.remove('hidden');
  $('#detail-backdrop').classList.remove('hidden');
  $('#d-title').textContent = a.name || a.domain;
  $('#d-price').textContent = fmtPrice(a.last_price, a.last_currency);
  const [availText] = AVAIL[a.last_available] || AVAIL.unknown;
  const uvpInfo = a.last_uvp && a.last_price && a.last_uvp > a.last_price
    ? ` · UVP ${fmtPrice(a.last_uvp, a.last_currency)} (−${Math.round((1 - a.last_price / a.last_uvp) * 100)} %)` : '';
  $('#d-meta').textContent = `${availText} · ${a.last_method || 'noch nicht geprüft'} · ${rel(a.last_checked)}${uvpInfo}`;
  $('#d-name').value = a.name || '';
  $('#d-url').value = a.url;
  $('#d-interval').value = a.interval_min;
  $('#d-threshold').value = a.threshold_pct;
  $('#d-active').checked = !!a.active;
  $('#d-notes').value = a.notes || '';
  $('#d-ean').value = a.ean || '';
  $('#d-compare').value = a.compare_url || '';
  renderSelectorInfo(a);
  drawChart([]);
  try {
    const hist = await api('GET', `/api/articles/${id}/history`);
    drawChart(hist);
    const prices = hist.filter(h => h.price !== null).map(h => h.price);
    $('#d-histnote').textContent = prices.length > 1
      ? `Beobachtet seit ${new Date(hist[0].ts).toLocaleDateString('de-DE')} · Tiefstpreis ${fmtPrice(Math.min(...prices), a.last_currency)} · Höchstpreis ${fmtPrice(Math.max(...prices), a.last_currency)}`
      : 'Noch wenig Verlauf – kommt mit der Zeit von allein.';
  } catch { }
}
function renderSelectorInfo(a) {
  const shopSel = (settingsCache && settingsCache._shops || []).find(s => s.domain === a.domain);
  let info = 'Noch kein Bereich markiert – PreisPilot nutzt die automatische Erkennung (Stufe 2/3).';
  if (a.selector) info = 'Eigener Bereich für diesen Artikel ist markiert. ✓';
  else if (shopSel && shopSel.selector) info = `Bereich für ${a.domain} ist markiert – gilt für alle Artikel dieses Shops. ✓`;
  $('#d-selinfo').textContent = info + ' Hinweis: Beim Anklicken öffnet sich ein Browserfenster auf dem PreisPilot-Rechner.';
  $('#d-pick-clear').classList.toggle('hidden', !a.selector);
}
function drawChart(hist) {
  const svg = $('#d-chart');
  const pts = hist.filter(h => h.price !== null);
  if (pts.length < 2) { svg.innerHTML = '<text x="20" y="95" fill="var(--muted)" font-size="14">Noch nicht genug Daten für eine Kurve.</text>'; return; }
  const W = 640, H = 180, P = 26;
  const prices = pts.map(p => p.price);
  const min = Math.min(...prices), max = Math.max(...prices), span = (max - min) || 1;
  const t0 = pts[0].ts, t1 = pts[pts.length - 1].ts, tspan = (t1 - t0) || 1;
  const x = t => P + ((t - t0) / tspan) * (W - 2 * P);
  const y = p => H - P - ((p - min) / span) * (H - 2 * P);
  let d = `${x(pts[0].ts)},${y(prices[0])}`;
  for (let i = 1; i < pts.length; i++) d += ` ${x(pts[i].ts)},${y(prices[i - 1])} ${x(pts[i].ts)},${y(prices[i])}`;
  d += ` ${W - P},${y(prices[prices.length - 1])}`;
  const color = prices[prices.length - 1] <= prices[0] ? 'var(--drop)' : 'var(--rise)';
  svg.innerHTML = `
    <text x="${P}" y="16" fill="var(--muted)" font-size="11" font-family="var(--mono)">${max.toFixed(2).replace('.', ',')}</text>
    <text x="${P}" y="${H - 8}" fill="var(--muted)" font-size="11" font-family="var(--mono)">${min.toFixed(2).replace('.', ',')}</text>
    <polyline points="${d}" fill="none" stroke="${color}" stroke-width="2.5"/>`;
}
$('#d-save').addEventListener('click', async () => {
  try {
    await api('PUT', `/api/articles/${detailId}`, {
      name: $('#d-name').value, url: $('#d-url').value,
      interval_min: Number($('#d-interval').value), threshold_pct: Number($('#d-threshold').value),
      active: $('#d-active').checked, notes: $('#d-notes').value,
      ean: $('#d-ean').value, compare_url: $('#d-compare').value
    });
    toast('Gespeichert.');
    await refresh();
  } catch (e) { toast(e.message, true); }
});

// Preisvergleich: eigener Produktlink gewinnt, sonst EAN, sonst Artikelname
function compareTarget(kind) {
  const a = articles.find(x => x.id === detailId);
  if (!a) return null;
  const own = $('#d-compare').value.trim();
  if (own && /^https?:\/\//i.test(own)) return own;
  const term = encodeURIComponent($('#d-ean').value.trim() || a.name || '');
  if (!term) return null;
  return kind === 'idealo'
    ? 'https://www.idealo.de/preisvergleich/MainSearchProductCategory.html?q=' + term
    : 'https://geizhals.de/?fs=' + term + '&sort=t&hloc=de';
}
$('#d-idealo').addEventListener('click', () => { const u = compareTarget('idealo'); if (u) window.open(u, '_blank'); });
$('#d-geizhals').addEventListener('click', () => { const u = compareTarget('geizhals'); if (u) window.open(u, '_blank'); });
$('#d-check').addEventListener('click', async () => {
  const btn = $('#d-check'); btn.disabled = true; btn.textContent = 'Prüfe …';
  try {
    await api('POST', `/api/articles/${detailId}/check`);
    await refresh();
    openDetail(detailId);
    toast('Prüfung abgeschlossen.');
  } catch (e) { toast(e.message, true); }
  btn.disabled = false; btn.textContent = 'Jetzt prüfen';
});
$('#d-delete').addEventListener('click', async () => {
  const a = articles.find(x => x.id === detailId);
  if (!confirm(`„${a?.name || a?.url}" wirklich löschen? Der Preisverlauf geht dabei verloren.`)) return;
  await api('DELETE', `/api/articles/${detailId}`);
  closeDetail();
  toast('Gelöscht.');
  refresh();
});
$('#d-makedeal').addEventListener('click', async () => {
  try {
    const deal = await api('POST', '/api/deals', { fromArticleId: detailId });
    closeDetail();
    switchTab('deals');
    await loadDeals();
    openDeal(deal.id);
    toast('Deal aus Artikel erstellt – Felder sind vorausgefüllt.');
  } catch (e) { toast(e.message, true); }
});
async function runClickHelper(scope) {
  const a = articles.find(x => x.id === detailId);
  if (!a) return;
  toast('Browserfenster öffnet sich auf dem PreisPilot-Rechner – dort den Preis anklicken …');
  try {
    const r = await api('POST', '/api/clickhelper', { url: a.url, scope, articleId: a.id });
    const priceNote = r.parsedPrice !== null ? ` Erkannter Preis: ${r.parsedPrice.toFixed(2).replace('.', ',')}.` : ' Achtung: Im angeklickten Text wurde kein Preis erkannt – eventuell genauer klicken.';
    toast('Bereich gespeichert.' + priceNote, r.parsedPrice === null);
    await loadSettings();
    await refresh();
    openDetail(detailId);
  } catch (e) { toast(e.message, true); }
}
$('#d-pick-shop').addEventListener('click', () => runClickHelper('shop'));
$('#d-pick-article').addEventListener('click', () => runClickHelper('article'));
$('#d-pick-clear').addEventListener('click', async () => {
  await api('PUT', `/api/articles/${detailId}`, { selector: '' });
  toast('Markierung entfernt.');
  await refresh(); openDetail(detailId);
});

// ---------- Einstellungen ----------
async function loadSettings() {
  const [s, shops] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/shops')]);
  s._shops = shops;
  settingsCache = s;
  $('#tg-token').value = s.telegram.token;
  $('#tg-chatid').value = s.telegram.chatId;
  $('#tg-enabled').checked = s.telegram.enabled;
  $('#tg-drop').checked = s.telegram.notifyDrop;
  $('#tg-rise').checked = s.telegram.notifyRise;
  $('#tg-restock').checked = s.telegram.notifyRestock;
  $('#tg-soldout').checked = s.telegram.notifySoldout;
  $('#tg-glitch').checked = s.telegram.notifyGlitch;
  $('#tg-best').checked = s.telegram.notifyBest;
  $('#ai-enabled').checked = s.aiEnabled;
  $('#def-interval').value = s.defaultIntervalMin;
  $('#def-threshold').value = s.defaultThresholdPct;
  $('#def-concurrent').value = s.maxConcurrent;
  $('#backup-dir').value = s.backupDir || '';
  $('#backup-auto').checked = s.backupAuto;
  const gh = s.github || {};
  $('#gh-user').value = gh.user || '';
  $('#gh-repo').value = gh.repo || '';
  $('#gh-branch').value = gh.branch || 'main';
  $('#gh-auto').checked = !!gh.autoCheck;
  renderProviders(s);
  renderShops(shops);
  renderVoiceSamples();
  $('#remote-url').textContent = `http://${location.hostname === 'localhost' ? 'DEIN-RECHNERNAME' : location.hostname}:${location.port || 80}`;
  loadUpdateInfo();
}
function renderProviders(s) {
  const wrap = $('#provider-list');
  wrap.innerHTML = '';
  s.providers.forEach((p, idx) => {
    if (!p._models) p._models = []; // geladene Modelle am Provider merken (überlebt Re-Render)
    const div = document.createElement('div');
    div.className = 'provider' + (p.id === s.activeProviderId ? ' active-provider' : '');
    div.innerHTML = `
      <div class="p-head">
        <label class="switch"><input type="radio" name="active-provider" ${p.id === s.activeProviderId ? 'checked' : ''}> Aktiv</label>
        <strong>${esc(p.name || 'Anbieter')}</strong>
        <span class="pill">${esc(p.id)}</span>
        ${s.providers.length > 1 ? '<button class="iconbtn p-remove" title="Entfernen">✕</button>' : ''}
      </div>
      <div class="row wrap">
        <label>Name<input class="p-name" type="text" value="${esc(p.name)}"></label>
        <label>Basis-URL<input class="p-url" type="text" value="${esc(p.baseUrl)}" placeholder="https://openrouter.ai/api/v1"></label>
      </div>
      <label>API-Schlüssel<input class="p-key" type="password" value="${esc(p.apiKey)}" placeholder="sk-or-…" autocomplete="off"></label>
      <label>Aktuelles Modell <span class="unit">(unten auswählen)</span><input class="p-model" type="text" value="${esc(p.model)}" placeholder="noch keins gewählt" readonly></label>
      <div class="modelrow">
        <button class="ghost p-models">Modelle laden</button>
        <label class="switch"><input type="checkbox" class="p-onlykey" ${p._onlyKey ? 'checked' : ''}> nur empfohlene</label>
      </div>
      <input class="p-modelsearch" type="text" placeholder="Modell suchen (z. B. sonnet, deepseek) …" style="display:none">
      <div class="p-modellist" style="display:none"></div>
      <p class="hint p-modelhint"></p>`;

    div.querySelector('input[type=radio]').addEventListener('change', () => { s.activeProviderId = p.id; renderProviders(s); });
    div.querySelector('.p-name').addEventListener('input', e => p.name = e.target.value);
    div.querySelector('.p-url').addEventListener('input', e => p.baseUrl = e.target.value);
    div.querySelector('.p-key').addEventListener('input', e => p.apiKey = e.target.value);
    const rm = div.querySelector('.p-remove');
    if (rm) rm.addEventListener('click', () => {
      s.providers = s.providers.filter(x => x.id !== p.id);
      if (s.activeProviderId === p.id) s.activeProviderId = s.providers[0]?.id;
      renderProviders(s);
    });

    const searchEl = div.querySelector('.p-modelsearch');
    const listEl = div.querySelector('.p-modellist');
    const hintEl = div.querySelector('.p-modelhint');

    // Empfohlene Modelle für natürliche deutsche Texte (Teil-Strings)
    const RECOMMENDED = ['sonnet', 'claude', 'deepseek', 'gpt-4o', 'mistral', 'llama-3', 'gemini'];
    const drawList = () => {
      const q = (searchEl.value || '').toLowerCase();
      const onlyKey = div.querySelector('.p-onlykey').checked;
      p._onlyKey = onlyKey;
      let models = p._models;
      if (onlyKey) models = models.filter(m => RECOMMENDED.some(r => String(m.id).toLowerCase().includes(r)));
      if (q) models = models.filter(m => String(m.id).toLowerCase().includes(q) || String(m.name).toLowerCase().includes(q));
      models = models.slice(0, 60);
      listEl.innerHTML = models.map(m =>
        `<div class="modelopt${m.id === p.model ? ' chosen' : ''}" data-id="${esc(m.id)}">
          <span class="mo-name">${esc(m.name || m.id)}</span>
          <span class="mo-meta">${m.promptPerMio !== null ? 'ca. ' + m.promptPerMio + ' $/Mio' : ''}</span>
        </div>`).join('') || '<div class="hint" style="padding:8px">Keine Treffer.</div>';
      listEl.querySelectorAll('.modelopt').forEach(opt => opt.addEventListener('click', () => {
        p.model = opt.dataset.id;                       // nur eine echte, vollständige ID
        div.querySelector('.p-model').value = p.model;
        listEl.querySelectorAll('.modelopt').forEach(o => o.classList.toggle('chosen', o.dataset.id === p.model));
        hintEl.textContent = 'Modell gewählt: ' + p.model + ' – nicht vergessen zu speichern.';
      }));
    };
    searchEl.addEventListener('input', drawList);
    div.querySelector('.p-onlykey').addEventListener('change', drawList);

    div.querySelector('.p-models').addEventListener('click', async (e) => {
      e.target.disabled = true; e.target.textContent = 'Lade …';
      try {
        await saveSettingsSilently();
        const r = await api('POST', '/api/ai/models', { providerId: p.id });
        p._models = r.models;
        searchEl.style.display = ''; listEl.style.display = '';
        drawList();
        hintEl.textContent = `${r.models.length} Modelle geladen, günstigste zuerst. Klick eines an.`;
      } catch (err) { toast(err.message, true); }
      e.target.disabled = false; e.target.textContent = 'Modelle laden';
    });

    // Falls Modelle schon geladen waren (Re-Render), Liste gleich wieder zeigen
    if (p._models && p._models.length) { searchEl.style.display = ''; listEl.style.display = ''; drawList(); }

    wrap.appendChild(div);
  });
}
$('#provider-add').addEventListener('click', () => {
  const s = settingsCache;
  s.providers.push({ id: 'anbieter-' + Date.now().toString(36), name: 'Neuer Anbieter', baseUrl: '', apiKey: '', model: '' });
  renderProviders(s);
});
function collectSettings() {
  const s = settingsCache;
  return {
    telegram: {
      token: $('#tg-token').value.trim(), chatId: $('#tg-chatid').value.trim(),
      enabled: $('#tg-enabled').checked, notifyDrop: $('#tg-drop').checked,
      notifyRise: $('#tg-rise').checked, notifyRestock: $('#tg-restock').checked, notifySoldout: $('#tg-soldout').checked,
      notifyGlitch: $('#tg-glitch').checked, notifyBest: $('#tg-best').checked
    },
    aiEnabled: $('#ai-enabled').checked,
    providers: s.providers.map(p => ({ id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: p.apiKey, model: p.model })),
    activeProviderId: s.activeProviderId,
    defaultIntervalMin: Number($('#def-interval').value) || 60,
    defaultThresholdPct: Number($('#def-threshold').value) || 5,
    maxConcurrent: Number($('#def-concurrent').value) || 2,
    backupDir: $('#backup-dir').value.trim(),
    backupAuto: $('#backup-auto').checked,
    github: {
      user: $('#gh-user').value.trim(),
      repo: $('#gh-repo').value.trim(),
      branch: $('#gh-branch').value.trim() || 'main',
      autoCheck: $('#gh-auto').checked
    }
  };
}
async function saveSettingsSilently() {
  const saved = await api('PUT', '/api/settings', collectSettings());
  // Server-Stand übernehmen, ABER lokale Provider-Objekte behalten (wegen _models und laufender Auswahl)
  const localProviders = settingsCache ? settingsCache.providers : null;
  settingsCache = saved;
  if (localProviders) settingsCache.providers = localProviders;
  settingsCache._shops = await api('GET', '/api/shops');
}
$('#settings-save').addEventListener('click', async () => {
  try {
    await saveSettingsSilently();
    $('#settings-note').textContent = 'Gespeichert. ✓';
    setTimeout(() => $('#settings-note').textContent = '', 2500);
  } catch (e) { toast(e.message, true); }
});

// Telegram-Schritte
$('#tg-check').addEventListener('click', async () => {
  try {
    await saveSettingsSilently();
    const r = await api('POST', '/api/telegram/test');
    $('#tg-botname').textContent = `Gefunden: @${r.bot.username} ✓`;
  } catch (e) { $('#tg-botname').textContent = ''; toast(e.message, true); }
});
$('#tg-detect').addEventListener('click', async () => {
  try {
    await saveSettingsSilently();
    const r = await api('POST', '/api/telegram/chats');
    $('#tg-chatid').value = r.chats[0].id;
    toast(`Chat gefunden: ${r.chats[0].label}. Nicht vergessen zu speichern!`);
  } catch (e) { toast(e.message, true); }
});
$('#tg-test').addEventListener('click', async () => {
  try {
    await saveSettingsSilently();
    const r = await api('POST', '/api/telegram/test');
    $('#tg-testnote').textContent = r.sent ? 'Nachricht ist raus – schau auf dein Handy. ✓' : 'Bot ok, aber noch keine Chat-ID (Schritt 2).';
  } catch (e) { $('#tg-testnote').textContent = ''; toast(e.message, true); }
});
$('#ai-test').addEventListener('click', async () => {
  try {
    await saveSettingsSilently();
    const r = await api('POST', '/api/ai/test');
    $('#ai-testnote').textContent = `Verbindung steht (Antwort: „${r.answer}"). ✓`;
  } catch (e) { $('#ai-testnote').textContent = ''; toast(e.message, true); }
});

// Erweiterte Erkennung
function updatePwCard(status) {
  const pill = $('#pw-status');
  const btn = $('#pw-install');
  if (status.playwright) {
    pill.textContent = 'installiert & aktiv'; pill.className = 'pill good'; btn.classList.add('hidden');
  } else if (status.playwrightInstalling) {
    pill.textContent = 'wird gerade installiert … (ein paar Minuten)'; pill.className = 'pill'; btn.classList.add('hidden');
  } else {
    pill.textContent = 'nicht installiert'; pill.className = 'pill bad'; btn.classList.remove('hidden');
  }
}
$('#pw-install').addEventListener('click', async () => {
  try {
    await api('POST', '/api/playwright/install');
    toast('Installation läuft im Hintergrund. Du kannst PreisPilot ganz normal weiterbenutzen.');
    refresh();
  } catch (e) { toast(e.message, true); }
});

// Shops
async function renderVoiceSamples() {
  let samples = [];
  try { samples = await api('GET', '/api/voice'); } catch { }
  voiceSamples = samples;
  const wrap = $('#voice-list');
  if (!wrap) return;
  wrap.innerHTML = samples.length ? samples.map(s => `
    <div class="voice-item" data-id="${s.id}">
      <div class="vi-head"><b>${esc(s.label || '(ohne Name)')}</b>${s.tags ? `<span class="vi-tags">${esc(s.tags)}</span>` : ''}<button class="iconbtn vi-del" title="Löschen">✕</button></div>
      <div class="vi-text">${esc((s.text || '').slice(0, 160))}${(s.text || '').length > 160 ? ' …' : ''}</div>
    </div>`).join('') : '<p class="hint">Noch keine Sprachproben. Füge unten deine erste hinzu.</p>';
  $$('#voice-list .vi-del').forEach(b => b.addEventListener('click', async (e) => {
    const id = e.target.closest('.voice-item').dataset.id;
    await api('DELETE', '/api/voice/' + id);
    renderVoiceSamples();
  }));
}
function renderShops(shops) {
  $('#shop-list').innerHTML = shops.length
    ? shops.map(s => `<div class="shoprow"><b>${esc(s.domain)}</b><span class="sel">${esc(s.selector)}</span><button class="iconbtn" data-domain="${esc(s.domain)}" title="Entfernen">✕</button></div>`).join('')
    : '<p class="hint">Noch kein Shop eingerichtet.</p>';
  $$('#shop-list .iconbtn').forEach(b => b.addEventListener('click', async () => {
    await api('DELETE', '/api/shops/' + encodeURIComponent(b.dataset.domain));
    loadSettings();
  }));
}

// Backup-Import
$('#backup-import').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const replace = confirm('OK = vorhandene Daten ERSETZEN.\nAbbrechen = Sicherung zu den vorhandenen Daten HINZUFÜGEN.');
    const r = await api('POST', '/api/backup/import', { data, mode: replace ? 'replace' : 'merge' });
    toast(`Sicherung eingespielt: ${r.articles} Artikel.`);
    refresh();
  } catch (err) { toast('Einspielen fehlgeschlagen: ' + err.message, true); }
  e.target.value = '';
});

// ---------- Start ----------
refresh();
loadSettings();
pollTimer = setInterval(refresh, 12000);

// ============ DEALS (MyDealz-Vorbereitung) ============
let deals = [];
let dealId = null;
let voiceSamples = [];

async function loadDeals() {
  try {
    deals = await api('GET', '/api/deals');
    renderDealList();
    await renderSampleDropdown();
    if (dealId && !deals.find(d => d.id === dealId)) { dealId = null; showDealEditor(false); }
  } catch (e) { /* still */ }
}
function renderDealList() {
  const list = $('#deal-list');
  list.innerHTML = deals.map(d => `
    <div class="deal-item ${d.id === dealId ? 'active' : ''}" data-id="${d.id}">
      <div class="di-title">${esc(d.title || '(ohne Titel)')}</div>
      <div class="di-sub">${d.price != null ? fmtPrice(d.price, 'EUR') : '—'}${d.merchant ? ' · ' + esc(d.merchant) : ''}</div>
    </div>`).join('');
  $$('#deal-list .deal-item').forEach(el => el.addEventListener('click', () => openDeal(Number(el.dataset.id))));
}
async function renderSampleDropdown() {
  let samples = voiceSamples;
  if (!samples.length) { try { samples = await api('GET', '/api/voice'); voiceSamples = samples; } catch { } }
  const sel = $('#dl-sample');
  if (sel) sel.innerHTML = '<option value="">automatisch passend wählen</option>' +
    samples.map(s => `<option value="${s.id}">${esc(s.label || 'Probe ' + s.id)}</option>`).join('');
}
function showDealEditor(show) {
  $('#deal-editor').classList.toggle('hidden', !show);
  $('#deal-empty').classList.toggle('hidden', show);
}
function dealField(id) { return $('#dl-' + id); }

function showImage(url) {
  const wrap = $('#dl-image-wrap'), img = $('#dl-image-preview'), open = $('#dl-image-open');
  if (url) {
    wrap.style.display = ''; dealField('image').value = url;
    img.src = url; img.style.display = ''; open.href = url;
  } else { wrap.style.display = 'none'; img.style.display = 'none'; dealField('image').value = ''; }
}

async function openDeal(id) {
  try {
    const d = await api('GET', `/api/deals/${id}`);
    dealId = id;
    renderDealList();
    showDealEditor(true);
    dealField('title').value = d.title || '';
    dealField('price').value = d.price ?? '';
    dealField('uvp').value = d.uvp ?? '';
    dealField('shipping').value = d.shipping ?? '';
    dealField('merchant').value = d.merchant || '';
    dealField('code').value = d.code || '';
    dealField('category').value = d.category || '';
    dealField('url').value = d.url || '';
    dealField('compare').value = d.compare_url || '';
    dealField('compare-price').value = d.compare_price ?? '';
    dealField('specs').value = d.specs || '';
    dealField('body').value = d.body || '';
    showImage(d.image_url || '');
    $('#dl-specs-wrap').style.display = d.specs ? '' : 'none';
    $('#dl-ai-note').textContent = '';
  } catch (e) { toast(e.message, true); }
}
function collectDeal() {
  return {
    title: dealField('title').value, price: dealField('price').value, uvp: dealField('uvp').value,
    shipping: dealField('shipping').value, merchant: dealField('merchant').value, code: dealField('code').value,
    category: dealField('category').value, url: dealField('url').value, compare_url: dealField('compare').value,
    compare_price: dealField('compare-price').value, specs: dealField('specs').value,
    image_url: dealField('image').value, body: dealField('body').value
  };
}
async function saveDeal(silent) {
  if (!dealId) return;
  const d = await api('PUT', `/api/deals/${dealId}`, collectDeal());
  const idx = deals.findIndex(x => x.id === dealId);
  if (idx > -1) deals[idx] = d;
  renderDealList();
  if (!silent) toast('Deal gespeichert.');
}

$('#deal-new').addEventListener('click', async () => {
  const d = await api('POST', '/api/deals', {});
  await loadDeals();
  openDeal(d.id);
});
$('#dl-save').addEventListener('click', () => saveDeal(false).catch(e => toast(e.message, true)));
$('#dl-delete').addEventListener('click', async () => {
  if (!dealId || !confirm('Diesen Deal-Entwurf löschen?')) return;
  await api('DELETE', `/api/deals/${dealId}`);
  dealId = null;
  await loadDeals();
  showDealEditor(false);
  toast('Deal gelöscht.');
});
$('#dl-title-suggest').addEventListener('click', async () => {
  try {
    await saveDeal(true);
    const r = await api('POST', `/api/deals/${dealId}/title`);
    dealField('title').value = r.title;
    toast('Titel vorgeschlagen.');
  } catch (e) { toast(e.message, true); }
});

// Modus-Umschaltung: KI-Optionen ein-/ausblenden
$$('input[name="dl-mode"]').forEach(r => r.addEventListener('change', () => {
  $('#dl-ai-options').style.display = document.querySelector('input[name="dl-mode"]:checked').value === 'ai' ? '' : 'none';
}));
$('#dl-generate').addEventListener('click', async () => {
  const btn = $('#dl-generate'); btn.disabled = true; btn.textContent = 'Erzeuge …';
  const note = $('#dl-ai-note');
  try {
    await saveDeal(true);
    const mode = document.querySelector('input[name="dl-mode"]:checked').value;
    const payload = { mode };
    if (mode === 'ai') {
      payload.forcedSampleId = $('#dl-sample').value || null;
      payload.typos = $('#dl-typos').checked;
      note.textContent = 'KI schreibt …';
    }
    const r = await api('POST', `/api/deals/${dealId}/text`, payload);
    dealField('body').value = r.body;
    await saveDeal(true);
    if (mode === 'ai' && r.usedSamples && r.usedSamples.length) {
      note.textContent = 'Verwendete Sprachproben: ' + r.usedSamples.map(s => s.label || ('#' + s.id)).join(', ');
    } else if (mode === 'ai') {
      note.textContent = 'Hinweis: Noch keine Sprachproben hinterlegt – der Text klingt generischer. Lege welche unter Einstellungen an.';
    } else { note.textContent = ''; }
    toast(mode === 'ai' ? 'KI-Text erzeugt.' : 'Vorlage eingefügt.');
  } catch (e) { note.textContent = ''; toast(e.message, true); }
  btn.disabled = false; btn.textContent = 'Text erzeugen';
});

// Kopier-Knöpfe (Einzelfelder)
function flashCopy(btn) { const o = btn.textContent; btn.classList.add('copied'); btn.textContent = 'Kopiert!'; setTimeout(() => { btn.classList.remove('copied'); btn.textContent = o; }, 1200); }
document.addEventListener('click', e => {
  const btn = e.target.closest('.copybtn');
  if (!btn) return;
  const el = $('#' + btn.dataset.copy);
  if (!el) return;
  navigator.clipboard.writeText(el.value || '').then(() => flashCopy(btn)).catch(() => toast('Kopieren nicht möglich.', true));
});
$('#dl-copyall').addEventListener('click', () => {
  const text = (dealField('title').value || '') + '\n\n' + (dealField('body').value || '');
  navigator.clipboard.writeText(text.trim()).then(() => toast('Titel + Text kopiert.')).catch(() => toast('Kopieren nicht möglich.', true));
});

// "Daten holen": Produktseite auslesen und NUR leere Felder befüllen
$('#dl-fetch').addEventListener('click', async () => {
  const url = dealField('url').value.trim();
  if (!/^https?:\/\//i.test(url)) { toast('Bitte zuerst einen Produktlink einfügen.', true); return; }
  const btn = $('#dl-fetch'); btn.disabled = true; btn.textContent = 'Hole …';
  const note = $('#dl-fetch-note');
  note.textContent = 'Lese Produktseite … (bei geschützten Shops kann das einen Moment dauern)';
  try {
    const d = await api('POST', '/api/deals/probe', { url });
    const setIfEmpty = (field, val) => {
      const el = dealField(field);
      if (el && (el.value === '' || el.value === null) && val !== null && val !== undefined && val !== '') {
        el.value = val; return true;
      }
      return false;
    };
    const filled = [];
    if (setIfEmpty('title', d.name)) filled.push('Titel');
    if (setIfEmpty('price', d.price)) filled.push('Preis');
    if (setIfEmpty('uvp', d.uvp)) filled.push('UVP');
    if (setIfEmpty('merchant', d.merchant)) filled.push('Händler');
    // Bild und Specs übernehmen (zeigen, falls vorhanden)
    if (d.image && !dealField('image').value) { showImage(d.image); filled.push('Bild'); }
    if (d.specs && !dealField('specs').value) { dealField('specs').value = d.specs; $('#dl-specs-wrap').style.display = ''; filled.push('Produktdaten'); }
    // Vergleichslink aus EAN bauen, falls Feld leer und EAN vorhanden
    if (d.ean && dealField('compare').value === '') {
      dealField('compare').value = 'https://geizhals.de/?fs=' + encodeURIComponent(d.ean) + '&sort=t&hloc=de';
      filled.push('Vergleichslink (aus EAN)');
    }
    await saveDeal(true);
    if (filled.length) {
      note.textContent = `Übernommen: ${filled.join(', ')}. ${d.method ? '(Methode: ' + d.method + ')' : ''} Felder mit Inhalt wurden nicht angetastet.`;
      toast('Daten übernommen.');
    } else {
      note.textContent = d.price === null
        ? 'Keine neuen Daten gefunden. Tipp: Bei geschützten Shops die Erweiterte Erkennung installieren, oder Felder von Hand füllen.'
        : 'Alle passenden Felder waren schon ausgefüllt – nichts überschrieben.';
    }
  } catch (e) { note.textContent = ''; toast(e.message, true); }
  btn.disabled = false; btn.textContent = 'Daten holen';
});

// Sprachprobe hinzufügen
$('#voice-add-btn').addEventListener('click', async () => {
  const text = $('#voice-text').value.trim();
  if (!text) { toast('Bitte einen Beispieltext einfügen.', true); return; }
  try {
    await api('POST', '/api/voice', {
      label: $('#voice-label').value.trim(),
      tags: $('#voice-tags').value.trim(),
      text
    });
    $('#voice-label').value = ''; $('#voice-tags').value = ''; $('#voice-text').value = '';
    await renderVoiceSamples();
    voiceSamples = await api('GET', '/api/voice');
    toast('Sprachprobe gespeichert.');
  } catch (e) { toast(e.message, true); }
});

// ============ UPDATE-SYSTEM (Teil 1) ============
async function loadUpdateInfo() {
  try {
    const info = await api('GET', '/api/update/info');
    $('#up-version').textContent = 'V' + info.version;
    const b = $('#up-backups');
    if (info.backups && info.backups.length) {
      b.innerHTML = 'Letzte Update-Backups (im Ordner <code>data\\backups</code>): '
        + info.backups.map(n => `<code>${esc(n)}</code>`).join(', ');
    } else {
      b.innerHTML = '';
    }
  } catch { /* still */ }
}

$('#up-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const note = $('#up-note');
  note.textContent = 'Datei wird geprüft …';

  // Schritt 1: ZIP prüfen (Roh-Upload, keine JSON-Verpackung).
  let check;
  try {
    const res = await fetch('/api/update/inspect', { method: 'POST', body: file });
    check = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(check.error || 'Prüfung fehlgeschlagen.');
  } catch (err) {
    note.textContent = '';
    toast('Update abgelehnt: ' + err.message, true);
    return;
  }

  // Sicherheitsabfrage mit Versionsnummern.
  note.textContent = '';
  const same = check.fromVersion === check.toVersion;
  const frage = same
    ? `Version V${check.toVersion} erneut einspielen?\n\nEs wird automatisch ein Backup angelegt, danach startet PreisPilot neu.`
    : `Update von V${check.fromVersion} auf V${check.toVersion} einspielen?\n\nEs wird automatisch ein Backup angelegt, deine Daten bleiben erhalten. Danach startet PreisPilot neu.`;
  if (!confirm(frage)) { toast('Update abgebrochen. Es wurde nichts verändert.'); return; }

  // Schritt 2: einspielen + Neustart.
  $('#up-overlay-title').textContent = 'Update wird eingespielt …';
  $('#up-overlay').classList.remove('hidden');
  try {
    const r = await api('POST', '/api/update/apply');
    $('#up-overlay-title').textContent = `Neustart läuft (V${r.toVersion}) …`;
    waitForRestart(r.toVersion);
  } catch (err) {
    $('#up-overlay').classList.add('hidden');
    toast('Update fehlgeschlagen: ' + err.message, true);
    loadUpdateInfo();
  }
});

// Nach dem Einspielen wartet die Seite, bis der Server wieder antwortet, und lädt dann neu.
function waitForRestart(targetVersion) {
  let tries = 0;
  const tick = async () => {
    tries++;
    try {
      const s = await api('GET', '/api/status');
      // Server ist wieder da -> kurze Erfolgsmeldung, dann neu laden.
      $('#up-overlay-title').textContent = `Fertig! Jetzt auf V${s.version}.`;
      $('#up-overlay-text').textContent = 'Die Seite wird neu geladen …';
      setTimeout(() => location.reload(), 1200);
      return;
    } catch {
      if (tries > 40) { // ~80 s
        $('#up-overlay-text').textContent = 'Der Neustart dauert ungewöhnlich lange. Lade die Seite gleich selbst neu (F5).';
        return;
      }
      setTimeout(tick, 2000);
    }
  };
  // Etwas warten, bis der alte Server sich beendet hat.
  setTimeout(tick, 3000);
}

// ---------- GitHub-Update (Teil 2) ----------
$('#gh-check').addEventListener('click', async () => {
  const note = $('#gh-note');
  $('#gh-apply').classList.add('hidden');
  // Erst still speichern, damit die eingetragenen Repo-Daten serverseitig vorliegen.
  note.textContent = 'Suche …';
  try {
    await saveSettingsSilently();
    const r = await api('GET', '/api/update/github/check');
    if (r.newer) {
      note.textContent = `Neue Version verfügbar: V${r.latest} (du hast V${r.current}).`;
      $('#gh-apply').classList.remove('hidden');
    } else {
      note.textContent = `Alles aktuell – du hast bereits V${r.current}.`;
    }
  } catch (e) {
    note.textContent = '';
    toast('Suche fehlgeschlagen: ' + e.message, true);
  }
});

$('#gh-apply').addEventListener('click', async () => {
  if (!confirm('Neueste Version von GitHub herunterladen und einspielen?\n\nEs wird automatisch ein Backup angelegt, deine Daten bleiben erhalten. Danach startet PreisPilot neu.')) return;
  $('#up-overlay-title').textContent = 'Lade Update von GitHub …';
  $('#up-overlay-text').textContent = 'PreisPilot lädt die neue Version, legt ein Backup an und startet gleich neu. Bitte dieses Fenster offen lassen.';
  $('#up-overlay').classList.remove('hidden');
  try {
    const r = await api('POST', '/api/update/github/apply');
    $('#up-overlay-title').textContent = `Neustart läuft (V${r.toVersion}) …`;
    waitForRestart(r.toVersion);
  } catch (e) {
    $('#up-overlay').classList.add('hidden');
    toast('Update fehlgeschlagen: ' + e.message, true);
  }
});
