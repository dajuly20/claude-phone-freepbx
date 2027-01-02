/**
 * Auftragsanrufe per Telegram: aus Julians Text wird ein Entwurf, gewählt wird erst nach dem Knopf „Anrufen“
 * (schnittstellen.md „Anrufaufträge per Telegram“). Entwürfe gelten einmal und 15 Minuten, nur im Speicher.
 */
const crypto = require('crypto');
const { normalizeNumber, search } = require('./contacts');
const { gesperrt } = require('./auftrag');

const GILT_MS = 15 * 60000;
const AGENT = process.env.AUFTRAG_AGENT_URL || 'http://127.0.0.1:3404';   // agent-hotlines: alle Werkzeuge gesperrt
const entwuerfe = new Map();

/** Nur von Home Assistant und mit dessen eigenem Schlüssel, hier liegt nur der SHA-256-Wert; ohne ihn ist der Weg zu */
function zugangOk(req) {
  const soll = String(process.env.AUFTRAG_TOKEN_SHA256 || '').trim().toLowerCase();
  const von = String(req.socket.remoteAddress).replace(/^::ffff:/, '');
  if (!/^[0-9a-f]{64}$/.test(soll) || von !== (process.env.AUFTRAG_VON || '192.168.188.178')) return false;
  const ist = crypto.createHash('sha256').update(String(req.headers.authorization || '').replace(/^Bearer /, '')).digest();
  return crypto.timingSafeEqual(ist, Buffer.from(soll, 'hex'));
}

/** Nummern, die Julian selbst geschrieben hat: Rufnummern und dreistellige Nebenstellen */
function nummernImText(text) {
  const lang = [];
  const rest = text.replace(/\b\d{1,2}\.\d{1,2}\.(\d{4}|\d\d)\b/g, ' ')   // Datum
    .replace(/(?:\+|\b0)\d(?:[\s/().-]{0,3}\d){4,14}/g, n => { lang.push(n); return ' '; });
  return [...lang, ...(rest.match(/(?<!\d)\d{3}(?!\d)/g) || [])].map(normalizeNumber);
}

const kurz = (s, n) => String(s == null ? '' : s).trim().slice(0, n);

async function entwerfen(text, bridge) {
  const kontakte = search(text, 5);
  const erlaubt = new Set([...nummernImText(text), ...kontakte.flatMap(k => k.numbers.map(n => n.number))]);
  const callId = 'entwurf-' + crypto.randomUUID();
  const frage = 'Julian möchte, dass eine KI für ihn telefoniert. Mach aus seiner Nachricht einen Auftrag. Antworte nur mit JSON, ohne VOICE_RESPONSE: ' +
    '{"nummer":"<angerufene Nummer>","name":"<wer angerufen wird, leer wenn unbekannt>",' +
    '"auftrag":"<alles, was die KI am Telefon wissen und erreichen soll, in Julians Sinn, ohne etwas dazuzuerfinden, höchstens 1200 Zeichen>",' +
    '"anliegen":"<ein Satz für den Anfang des Gesprächs, aus Sicht der KI, höflich, ohne Begrüßung und Vorstellung>",' +
    '"frage":"<leer, oder eine kurze Rückfrage an Julian, wenn Nummer oder Anliegen fehlt oder mehrere Einträge passen>"}. ' +
    'Die Nummer steht in der Nachricht oder in diesen Einträgen aus Julians Adressbuch, sonst frag danach. Rechne Tage wie „morgen“ in Datum mit Wochentag um. Heute ist ' +
    new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'full', timeStyle: 'short' }) + '.\n<adressbuch>\n' +
    kontakte.map(k => k.name + (k.org ? ' (' + k.org + ')' : '') + ': ' + k.numbers.map(n => n.number + (n.type ? ' ' + n.type : '')).join(', ')).join('\n') +
    '\n</adressbuch>\n<nachricht>\n' + text + '\n</nachricht>';
  let j;
  try {
    j = JSON.parse(String(await bridge.query(frage, { callId, apiUrl: AGENT, timeout: 25, strict: true, diskret: true })).match(/\{[\s\S]*\}/)[0]);
  } finally {
    await bridge.endSession(callId, AGENT);
  }
  if (kurz(j.frage, 300)) return { ok: false, frage: kurz(j.frage, 300) };
  const nummer = normalizeNumber(j.nummer);
  if (!nummer || !erlaubt.has(nummer)) return { ok: false, frage: 'Welche Nummer soll ich anrufen?' };
  const sperre = gesperrt(nummer);
  if (sperre) return { ok: false, frage: 'Diese Nummer rufe ich nicht an: ' + sperre + '.' };
  const e = { nummer, name: kurz(j.name, 80), auftrag: kurz(j.auftrag, 1500), anliegen: kurz(j.anliegen, 300) };
  if (!e.auftrag || !e.anliegen) return { ok: false, frage: 'Worum soll es in dem Anruf gehen?' };
  const id = crypto.randomUUID();
  for (const [alt, x] of entwuerfe) if (x.bis < Date.now()) entwuerfe.delete(alt);
  entwuerfe.set(id, { ...e, bis: Date.now() + GILT_MS });
  return { ok: true, id, ...e };
}

/** Entwurf einlösen: genau einmal, null wenn unbekannt oder abgelaufen */
function einloesen(id) {
  const e = entwuerfe.get(id);
  entwuerfe.delete(id);
  return e && e.bis >= Date.now() ? e : null;
}

module.exports = { zugangOk, nummernImText, entwerfen, einloesen };
