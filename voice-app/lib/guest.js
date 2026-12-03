/**
 * Gast-Empfang (704): Regeln für Anrufer von außen ohne PIN.
 * Die Grenzen stehen hier im Code – Claude kann nur vorschlagen, wohin verbunden wird.
 *
 * - feste Ziel-Liste (Personen 22–27, WG/Wohnzimmer 21/211, Nachrichten 2x9 und 219)
 * - nie nach außen, nie 2x8 (Handy), nie andere Nummern
 * - Gast-Telefonbuch der Anlage (nur freigegebene Einträge, PBX_GUEST_DIRECTORY_URL); fehlt es,
 *   nur die Namen aus dem normalen Telefonbuch – ohne Beschreibung (die enthält z. B. Handynummern)
 * - Anwesenheit/Beschreibung nur für bekannte Anrufer
 */

const axios = require('axios');

const DEFAULT_TARGETS = ['21', '211', '22', '23', '24', '25', '26', '27',
  '219', '229', '239', '249', '259', '269', '279'];
const DEFAULT_URL = 'http://192.168.188.42/nummernplan/telefonbuch-gast.json';
const CACHE_MS = 5 * 60 * 1000;
let cache = null;

function log(msg) {
  console.log('[' + new Date().toISOString() + '] ' + msg);
}

/** Nur exakt freigegebene Ziele – keine Vorwahl, kein Handy, keine anderen Nummern */
function isAllowed(target, allowed) {
  const t = String(target || '').trim();
  return /^[0-9]{2,3}$/.test(t) && allowed.map(String).includes(t);
}

/** Bekannt = die Anlage hat ihn erkannt (Person oder Name, nicht „extern“/„unbekannt“) */
function isKnown(pbxCaller) {
  if (!pbxCaller) return false;
  if (pbxCaller.bekannt) return pbxCaller.bekannt === '1';   // Anlage sagt es ausdrücklich (X-PBX-Bekannt)
  if (pbxCaller.person) return true;
  return !!(pbxCaller.name && !/^(extern|unbekannt|anonymous|nebenstelle\b)/i.test(pbxCaller.name));
}

/** Gast-Telefonbuch der Anlage (gleiches Schema wie telefonbuch.json), 5 min Cache; null wenn nicht da */
async function fetchGuestBook(opts = {}) {
  const now = Date.now();
  if (!opts.force && cache && now - cache.at < CACHE_MS) return cache.data;
  const url = process.env.PBX_GUEST_DIRECTORY_URL || DEFAULT_URL;
  try {
    const res = await (opts.http || axios).get(url, { timeout: 2000 });
    const data = res.data && Array.isArray(res.data.ziele) ? res.data : null;
    cache = { at: now, data };
    return data;
  } catch (err) {
    if (!cache) log('GAST-TELEFONBUCH nicht abrufbar (' + url + '): ' + err.message + ' – nur Namen, keine Anwesenheit');
    cache = { at: now, data: null };
    return null;
  }
}

/**
 * Text für [GAST-TELEFONBUCH]: nur erlaubte Ziele. Beschreibung (Anwesenheit) nur aus dem
 * Gast-Telefonbuch und nur für bekannte Anrufer.
 */
function buildGuestDirectory({ pbx, guestBook, allowed, known }) {
  const lines = [];
  const seen = new Set();
  const add = (z, withInfo) => {
    const nr = String(z.nummer);
    if (!isAllowed(nr, allowed) || seen.has(nr)) return;
    seen.add(nr);
    const info = withInfo && z.beschreibung ? ' – ' + String(z.beschreibung).replace(/[+0][0-9 /-]{6,}/g, '') : '';
    lines.push('- ' + nr + ': ' + z.name + info);
  };
  if (guestBook) for (const z of guestBook.ziele) add(z, known);
  if (pbx) for (const z of pbx.ziele) add(z, false);
  return lines.join('\n') || '(keine Ziele verfügbar – verbinde mit der WG-Mailbox)';
}

const ZUSTAND = { home: 'zu Hause', not_home: 'nicht zu Hause', away: 'nicht zu Hause', unknown: 'unbekannt' };

/** X-PBX-Anwesenheit "julian=home;lars=not_home" → "- Julian: zu Hause\n- Lars: nicht zu Hause" ('' wenn leer) */
function presenceText(header) {
  return String(header || '').split(/[;,]/).map((p) => p.trim()).filter(Boolean).map((p) => {
    const [who, state] = p.split('=').map((x) => (x || '').trim());
    if (!/^[a-zäöüß_-]{1,30}$/i.test(who)) return '';
    const name = who.charAt(0).toUpperCase() + who.slice(1);
    return '- ' + name + ': ' + (ZUSTAND[String(state).toLowerCase()] || 'unbekannt');
  }).filter(Boolean).join('\n');
}

function _resetCache() { cache = null; }

module.exports = { DEFAULT_TARGETS, isAllowed, isKnown, fetchGuestBook, buildGuestDirectory, presenceText, _resetCache };
