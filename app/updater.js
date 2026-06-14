// PreisPilot – Update-System (Teil 1: ZIP-Upload + sicheres Einspielen)
// Grundsatz: KEINE npm-Pakete. Entpacken ueber Windows-Bordmittel (PowerShell/tar)
// bzw. unzip/tar auf anderen Systemen. data/ wird NIE ueberschrieben.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const db = require('./db');

const ROOT = db.ROOT;
const DATA_DIR = db.DATA_DIR;
const UPDATES_DIR = path.join(DATA_DIR, 'updates');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const STAGING_DIR = path.join(UPDATES_DIR, 'staging');
const PENDING_ZIP = path.join(UPDATES_DIR, 'pending.zip');
const PENDING_INFO = path.join(UPDATES_DIR, 'pending.json');

// Welche Dinge ein Update ersetzen darf. ALLES andere (vor allem data/) bleibt unangetastet.
const APP_DIRS = ['app', 'public'];
// Ordner, die beim Daten-Backup NICHT mitkopiert werden (zu gross / wuerden sich selbst enthalten).
const DATA_SKIP = new Set(['backups', 'updates']);

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function rmrf(d) { fs.rmSync(d, { recursive: true, force: true }); }

// ---------- Version ----------
function readVersionFile(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'version.json'), 'utf8');
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}
function currentVersion() {
  const v = readVersionFile(ROOT);
  return (v && v.version) ? String(v.version) : '2.4';
}

// ---------- ZIP entpacken (plattformabhaengig, ohne npm) ----------
function extractZip(zipPath, destDir) {
  rmrf(destDir);
  ensureDir(destDir);
  if (process.platform === 'win32') {
    // PowerShell ist auf jedem Windows 10/11 vorhanden.
    execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-Command', `Expand-Archive -LiteralPath "${zipPath}" -DestinationPath "${destDir}" -Force`
    ], { stdio: 'pipe' });
  } else {
    // Linux/Mac (z. B. Claudes Test-Sandbox): erst unzip, sonst tar.
    try {
      execFileSync('unzip', ['-o', '-q', zipPath, '-d', destDir], { stdio: 'pipe' });
    } catch {
      execFileSync('tar', ['-xf', zipPath, '-C', destDir], { stdio: 'pipe' });
    }
  }
}

// Manche ZIPs enthalten einen oberen Ordner (z. B. "PreisPilot/app/..." oder bei
// GitHub "<repo>-main/app/..."), andere liegen flach. Wir suchen den Ordner, in dem
// app/server.js liegt – bis zu zwei Ebenen tief.
function findSourceRoot(dir) {
  const queue = [{ d: dir, depth: 0 }];
  while (queue.length) {
    const { d, depth } = queue.shift();
    if (fs.existsSync(path.join(d, 'app', 'server.js'))) return d;
    if (depth >= 2) continue;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) if (e.isDirectory()) queue.push({ d: path.join(d, e.name), depth: depth + 1 });
  }
  return null;
}

// Prueft, ob es ein echtes PreisPilot-Paket ist. Gibt die Zielversion zurueck.
function validateSource(srcRoot) {
  if (!srcRoot || !fs.existsSync(path.join(srcRoot, 'app', 'server.js'))) {
    throw new Error('Das ist kein gueltiges PreisPilot-Paket: app/server.js fehlt.');
  }
  const v = readVersionFile(srcRoot);
  if (!v || v.app !== 'PreisPilot' || !v.version) {
    throw new Error('Das ist kein echtes PreisPilot-Paket (Kennung version.json fehlt oder passt nicht). Aus Sicherheitsgruenden abgelehnt.');
  }
  return String(v.version);
}

// ---------- Schritt 1: ZIP pruefen (ohne etwas zu veraendern) ----------
function inspect(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 100) {
    throw new Error('Es wurde keine gueltige Datei empfangen.');
  }
  // ZIP-Dateien beginnen mit "PK".
  if (!(zipBuffer[0] === 0x50 && zipBuffer[1] === 0x4b)) {
    throw new Error('Die hochgeladene Datei ist keine ZIP-Datei. Bitte die .zip-Datei waehlen, die du von Claude bekommen hast.');
  }
  ensureDir(UPDATES_DIR);
  // Atomar: erst in einen Temp-Ordner entpacken und pruefen. Erst wenn alles passt,
  // wird es zum gueltigen Stand befoerdert. So macht eine abgelehnte Datei ein zuvor
  // geprueftes, gutes Update NICHT kaputt.
  const tmpZip = path.join(UPDATES_DIR, 'pruef.zip');
  const tmpDir = path.join(UPDATES_DIR, 'pruef');
  fs.writeFileSync(tmpZip, zipBuffer);
  extractZip(tmpZip, tmpDir);
  const tmpSrc = findSourceRoot(tmpDir);
  const toVersion = validateSource(tmpSrc); // wirft bei fremden/kaputten Paketen
  const fromVersion = currentVersion();

  // Pruefung bestanden -> als gueltigen Stand uebernehmen.
  rmrf(STAGING_DIR); rmrf(PENDING_ZIP); rmrf(PENDING_INFO);
  fs.renameSync(tmpDir, STAGING_DIR);
  fs.renameSync(tmpZip, PENDING_ZIP);
  const srcRoot = findSourceRoot(STAGING_DIR);
  fs.writeFileSync(PENDING_INFO, JSON.stringify({ srcRoot, fromVersion, toVersion, ts: Date.now() }, null, 1));
  return { ok: true, fromVersion, toVersion };
}

// ---------- Backup vor dem Update ----------
// Tolerantes, rekursives Kopieren: einzelne gesperrte Dateien (z. B. Browser-Cache)
// brechen das Backup NICHT ab.
function copyTreeTolerant(src, dest, skipNames) {
  ensureDir(dest);
  let entries = [];
  try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (skipNames && skipNames.has(e.name)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dest, e.name);
    try {
      if (e.isDirectory()) copyTreeTolerant(s, d, null);
      else fs.copyFileSync(s, d);
    } catch { /* einzelne Datei ueberspringen, Backup laeuft weiter */ }
  }
}

function timestamp() {
  const n = new Date();
  const p = x => String(x).padStart(2, '0');
  return `${n.getFullYear()}-${p(n.getMonth() + 1)}-${p(n.getDate())}-${p(n.getHours())}${p(n.getMinutes())}`;
}

function backupBeforeUpdate(stamp) {
  const dir = path.join(BACKUPS_DIR, `vor-update-${stamp}`);
  ensureDir(dir);
  // 1) Logischer Daten-Export (zuverlaessigste Sicherung, sperrt nie). PFLICHT.
  fs.writeFileSync(path.join(dir, 'daten-export.json'), JSON.stringify(db.exportAll(), null, 1));
  // 2) Aktuellen Programmcode sichern (fuer ein Zurueckrollen). PFLICHT.
  const codeDir = path.join(dir, 'code');
  ensureDir(codeDir);
  for (const sub of APP_DIRS) {
    const s = path.join(ROOT, sub);
    if (fs.existsSync(s)) fs.cpSync(s, path.join(codeDir, sub), { recursive: true });
  }
  for (const e of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (e.isFile()) {
      try { fs.copyFileSync(path.join(ROOT, e.name), path.join(codeDir, e.name)); } catch {}
    }
  }
  // 3) Daten-Ordner als Datei-Kopie (best effort), ohne backups/ und updates/.
  copyTreeTolerant(DATA_DIR, path.join(dir, 'data'), DATA_SKIP);
  return dir;
}

// ---------- App-Dateien ersetzen (transaktionssicher) ----------
// Alte Ordner werden zuerst nur UMBENANNT (kostet keinen Speicher, blitzschnelles
// Rollback). Schlaegt irgendetwas fehl, wird alles aus den beiseitegelegten Kopien
// zurueckgesetzt – auch wenn die Platte voll ist.
function replaceFromSource(srcRoot) {
  const aside = []; // { to, old, file? }
  const suffix = '.alt-' + process.pid;
  try {
    // 1) Ordner app/ und public/ per Umbenennen ersetzen.
    for (const sub of APP_DIRS) {
      const from = path.join(srcRoot, sub);
      if (!fs.existsSync(from)) continue;
      const to = path.join(ROOT, sub);
      const old = to + suffix;
      rmrf(old);
      if (fs.existsSync(to)) { fs.renameSync(to, old); aside.push({ to, old }); }
      fs.cpSync(from, to, { recursive: true });
    }
    // 2) Einzelne Dateien im Hauptordner (Start-Dateien, ANLEITUNG.html, version.json, …).
    for (const e of fs.readdirSync(srcRoot, { withFileTypes: true })) {
      if (!e.isFile()) continue;
      const to = path.join(ROOT, e.name);
      const old = to + suffix;
      if (fs.existsSync(to)) { fs.copyFileSync(to, old); aside.push({ to, old, file: true }); }
      fs.copyFileSync(path.join(srcRoot, e.name), to);
    }
    // Erfolg -> beiseitegelegte Kopien entfernen.
    for (const a of aside) { try { a.file ? fs.rmSync(a.old, { force: true }) : rmrf(a.old); } catch {} }
    // data/ wird bewusst NIE angefasst.
  } catch (e) {
    // Rollback aus den beiseitegelegten Kopien (Umbenennen = ohne Speicherbedarf).
    for (const a of aside) {
      try {
        if (a.file) { fs.copyFileSync(a.old, a.to); fs.rmSync(a.old, { force: true }); }
        else { rmrf(a.to); fs.renameSync(a.old, a.to); }
      } catch {}
    }
    throw e;
  }
}

// ---------- Schritt 2: Update wirklich einspielen ----------
// Macht NUR die Datei-Arbeit. Den Neustart loest server.js aus.
function applyUpdate() {
  let info = null;
  try { info = JSON.parse(fs.readFileSync(PENDING_INFO, 'utf8')); } catch {}
  if (!info || !info.srcRoot || !fs.existsSync(info.srcRoot)) {
    throw new Error('Kein geprueftes Update vorhanden. Bitte die Datei erneut hochladen.');
  }
  // Sicherheitshalber noch einmal pruefen.
  const toVersion = validateSource(info.srcRoot);
  const fromVersion = currentVersion();

  const stamp = timestamp();
  let backupDir;
  try {
    backupDir = backupBeforeUpdate(stamp);
  } catch (e) {
    db.addEvent(null, 'fehler', `Update abgebrochen, Sicherung fehlgeschlagen: ${e.message}`);
    throw new Error(`Update abgebrochen: Die Sicherung konnte nicht angelegt werden (${e.message}). Aus Vorsicht wurde NICHTS verändert. Bitte Speicherplatz im Ordner data\\backups prüfen.`);
  }

  try {
    replaceFromSource(info.srcRoot);
  } catch (e) {
    // replaceFromSource hat bereits automatisch zurueckgerollt.
    db.addEvent(null, 'fehler', `Update fehlgeschlagen und zurueckgerollt: ${e.message}`);
    throw new Error(`Update fehlgeschlagen: ${e.message} – der alte Stand wurde wiederhergestellt. Ein vollstaendiges Backup liegt in data\\backups\\${path.basename(backupDir)}.`);
  }

  // Aufraeumen (Staging/Pending), Backup bleibt erhalten.
  try { rmrf(STAGING_DIR); rmrf(PENDING_ZIP); rmrf(PENDING_INFO); } catch {}
  db.addEvent(null, 'info', `Update eingespielt: Version ${fromVersion} → ${toVersion}. Backup: ${path.basename(backupDir)}. PreisPilot startet neu …`);
  return { ok: true, fromVersion, toVersion, backupDir: path.basename(backupDir) };
}

function listBackups() {
  try {
    return fs.readdirSync(BACKUPS_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name.startsWith('vor-update-'))
      .map(e => e.name).sort().reverse();
  } catch { return []; }
}

// ---------- Teil 2: GitHub-Anbindung ----------
// Versionen wie "2.4" / "2.5.1" vergleichen (fehlende Stellen = 0).
function parseVer(s) {
  return String(s || '').trim().replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
}
function isNewer(latest, current) {
  const a = parseVer(latest), b = parseVer(current);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}
function normGh(gh) {
  const user = String(gh && gh.user || '').trim().replace(/\s/g, '');
  const repo = String(gh && gh.repo || '').trim().replace(/\s/g, '');
  const branch = String(gh && gh.branch || '').trim() || 'main';
  return { user, repo, branch };
}
function ghConfigured(gh) {
  const n = normGh(gh);
  return !!(n.user && n.repo);
}
function rawUrl(n, file) {
  return `https://raw.githubusercontent.com/${encodeURIComponent(n.user)}/${encodeURIComponent(n.repo)}/${encodeURIComponent(n.branch)}/${file}`;
}
function zipUrl(n) {
  return `https://codeload.github.com/${encodeURIComponent(n.user)}/${encodeURIComponent(n.repo)}/zip/refs/heads/${encodeURIComponent(n.branch)}`;
}
function repoUrl(n) {
  return `https://github.com/${n.user}/${n.repo}`;
}

async function fetchWithTimeout(url, opts = {}, ms = 30000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal, redirect: 'follow' }); }
  finally { clearTimeout(t); }
}

// Prueft das Repo: liest version.json und vergleicht mit der eigenen Version.
async function checkGithub(gh) {
  const n = normGh(gh);
  if (!ghConfigured(n)) throw new Error('Bitte zuerst GitHub-Benutzername und Repo-Name eintragen und speichern.');
  let res;
  try {
    res = await fetchWithTimeout(rawUrl(n, 'version.json'), { headers: { 'Accept': 'application/json' } });
  } catch {
    throw new Error('Keine Verbindung zu GitHub. Internet pruefen und erneut versuchen.');
  }
  if (res.status === 404) {
    throw new Error('Nichts gefunden. Stimmen Benutzername, Repo-Name und Zweig (meist "main")? Liegt die version.json im Hauptordner des Repos? Ist das Repo oeffentlich?');
  }
  if (!res.ok) throw new Error(`GitHub antwortete mit Fehler ${res.status}.`);
  let remote;
  try { remote = JSON.parse(await res.text()); }
  catch { throw new Error('Die version.json im Repo ist beschaedigt oder keine gueltige JSON-Datei.'); }
  if (!remote || remote.app !== 'PreisPilot' || !remote.version) {
    throw new Error('Im Repo liegt zwar eine version.json, aber sie gehoert nicht zu PreisPilot.');
  }
  const current = currentVersion();
  const latest = String(remote.version);
  return { ok: true, configured: true, current, latest, newer: isNewer(latest, current), repoUrl: repoUrl(n) };
}

// Laedt den Repo-Inhalt als ZIP herunter und gibt den Buffer zurueck.
async function downloadGithubZip(gh) {
  const n = normGh(gh);
  let res;
  try { res = await fetchWithTimeout(zipUrl(n), {}, 120000); }
  catch { throw new Error('Download von GitHub fehlgeschlagen (keine Verbindung oder Zeitueberschreitung).'); }
  if (!res.ok) throw new Error(`Download von GitHub fehlgeschlagen (Fehler ${res.status}).`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100) throw new Error('Der Download von GitHub war leer.');
  return buf;
}

// Holt das neueste Paket von GitHub und spielt es ueber dieselbe sichere Logik ein.
async function updateFromGithub(gh) {
  const buf = await downloadGithubZip(gh);
  inspect(buf);          // prueft Echtheit (app/server.js + PreisPilot-version.json)
  return applyUpdate();  // Backup, ersetzen, Rollback bei Fehler
}

module.exports = {
  currentVersion, inspect, applyUpdate, listBackups,
  checkGithub, updateFromGithub, ghConfigured,
  ROOT, UPDATES_DIR, BACKUPS_DIR
};
