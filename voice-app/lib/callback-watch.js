/* global Intl */
/**
 * Callback Watch – Rückrufe für alle Nebenstellen.
 * Places an announce call via the existing outbound API, either
 *   - at a time: minutes (from now) or at ("HH:MM" Berlin time or ISO), or
 *   - when a Home Assistant entity (state or one attribute) changes INTO
 *     one of the wanted values ("ruf mich an, wenn der Staubsauger losfährt").
 * `to` may be any number the PBX can dial (extension, Wählnummer, 0…, +49…).
 *
 *   POST   /api/callback-watch   { to, message, device?,
 *                                  minutes? | at? |
 *                                  entity, values: [..] | "a,b", attribute?, hours? (default 3) }
 *   GET    /api/callback-watch   active watches
 *   DELETE /api/callback-watch/:id
 *
 * Only a change counts: if the value already matches when the watch starts,
 * it waits until it has left and comes back. Watches expire after `hours`.
 * Sie überleben einen Neustart (restore(): Datei im Volume). Beim Start Überfälliges wird nur nachgeholt, wenn es
 * höchstens 30 min alt ist und nicht nachts (22–8 Uhr); jeder Rückruf höchstens einmal.
 */

const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');

const POLL_MS = Number(process.env.CALLBACK_POLL_MS) || 15000;
const MAX_WATCHES = 20;
const watches = new Map();
let timer = null;
let file = null;          // erst restore() schaltet das Speichern ein
let pausedUntil = 0;
const LATE_MS = 30 * 60000;
const START_DELAY_MS = 40000;   // erst müssen die Nebenstellen wieder angemeldet sein
let deps = { haGet: null, placeCall: null, callStatus: null };
const RETRY_MINUTES = Number(process.env.CALLBACK_RETRY_MINUTES) || 2;
const RETRY_WATCH_MS = Number(process.env.CALLBACK_RETRY_WATCH_MS) || 150000;

function log(msg) {
  console.log('[' + new Date().toISOString() + '] CALLBACK ' + msg);
}

/** Nach jeder Änderung; erst daneben schreiben, dann umbenennen, damit nie eine halbe Datei liegt */
function save() {
  if (!file) return;
  try {
    fs.writeFileSync(file + '.tmp', JSON.stringify([...watches.values()]), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  } catch (err) { log('Speichern fehlgeschlagen: ' + err.message); }
}

function startPolling() {
  if (!timer) timer = setInterval(() => { pollAll().catch(() => {}); }, POLL_MS);
}

/** Beim Start: gespeicherte Rückrufe laden */
function restore(path, now = Date.now(), delayMs = START_DELAY_MS) {
  file = path;
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log('gespeicherte Rückrufe nicht lesbar: ' + err.message);
      try { fs.renameSync(file, file + '.defekt'); } catch (e) { /* bleibt liegen */ }
    }
  }
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23' }).format(now));
  const night = hour >= 22 || hour < 8;
  for (const w of Array.isArray(list) ? list : []) {
    if (w.due && w.due < now && (night || now - w.due > LATE_MS)) {
      log(w.id + ' beim Neustart verpasst, wird nicht nachgeholt (fällig ' + new Date(w.due).toISOString() + ')');
    } else watches.set(w.id, w);
  }
  save();
  pausedUntil = now + delayMs;
  log(watches.size + ' Rückruf(e) nach Neustart übernommen');
  if (watches.size) startPolling();
}

/** Current value of an entity's state or attribute from Home Assistant */
async function defaultHaGet(entity, attribute) {
  const { HA_URL, HA_TOKEN } = process.env;
  if (!HA_URL || !HA_TOKEN) throw new Error('HA_URL/HA_TOKEN fehlen');
  const res = await axios.get(HA_URL.replace(/\/$/, '') + '/api/states/' + encodeURIComponent(entity), {
    timeout: 8000, headers: { Authorization: 'Bearer ' + HA_TOKEN }
  });
  const v = attribute ? (res.data.attributes || {})[attribute] : res.data.state;
  return v === undefined || v === null ? '' : String(v);
}

/** Announce call through our own outbound API */
async function defaultPlaceCall(w) {
  const port = Number(process.env.HTTP_PORT) || 3000;
  const res = await axios.post('http://127.0.0.1:' + port + '/api/outbound-call',
    { to: w.to, message: w.message, mode: w.conversation ? 'conversation' : 'announce', device: w.device || undefined,
      context: w.context || undefined }, { timeout: 10000 });
  return res.data && res.data.callId;
}

/** Status of an outbound call (state, answeredAt) – null when unknown/expired */
async function defaultCallStatus(callId) {
  const port = Number(process.env.HTTP_PORT) || 3000;
  try {
    const res = await axios.get('http://127.0.0.1:' + port + '/api/call/' + callId, { timeout: 5000 });
    return res.data && res.data.data;
  } catch (e) { return null; }
}

/** Nicht abgenommen / besetzt? Dann nach RETRY_MINUTES noch einmal (w.retries > 0), sonst Schluss */
async function retryIfUnanswered(w, callId, pollMs = 3000) {
  const end = Date.now() + RETRY_WATCH_MS;
  while (Date.now() < end) {
    await new Promise(r => setTimeout(r, pollMs));
    const s = await deps.callStatus(callId);
    if (!s) return;                                         // abgelaufen: nichts Sicheres bekannt
    if (s.answeredAt || ['PLAYING', 'CONVERSING'].includes(s.state)) return;   // angenommen
    if (s.state === 'FAILED' || s.state === 'COMPLETED') {
      log(w.id + ' nicht angenommen (' + s.state + ') – noch ein Versuch in ' + RETRY_MINUTES + ' min');
      add({ to: w.to, message: w.message, device: w.device, minutes: RETRY_MINUTES, conversation: w.conversation,
        context: w.context, retries: w.retries - 1 });
      return;
    }
  }
}

/** "19:30" (Europe/Berlin, today or tomorrow) or an ISO timestamp → ms */
function parseAt(at, now = Date.now()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(at).trim());
  if (!m) {
    const t = Date.parse(at);
    if (Number.isNaN(t)) throw new Error('at ungültig (HH:MM oder ISO)');
    return t;
  }
  // Berlin offset right now (handles summer/winter time)
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now));
  const g = (t) => Number(parts.find(p => p.type === t).value);
  const berlinNowAsUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'));
  const offset = berlinNowAsUtc - Math.floor(now / 60000) * 60000;
  let t = Date.UTC(g('year'), g('month') - 1, g('day'), Number(m[1]), Number(m[2])) - offset;
  if (t <= now) t += 86400000;
  return t;
}

function normalizeValues(values) {
  const list = Array.isArray(values) ? values : String(values || '').split(',');
  return list.map(v => String(v).trim().toLowerCase()).filter(Boolean);
}

async function fire(w, why) {
  if (!watches.delete(w.id)) return;   // schon ausgelöst oder gelöscht
  save();                              // vor dem Anruf: ein Neustart jetzt darf ihn nicht wiederholen
  log(w.id + ' ' + why + ' → Anruf an ' + w.to);
  try {
    const callId = await deps.placeCall(w);
    if (w.retries > 0 && callId) retryIfUnanswered(w, callId).catch(() => {});
  } catch (err) {
    log(w.id + ' Anruf fehlgeschlagen: ' + err.message);
    if (w.retries > 0) add({ to: w.to, message: w.message, device: w.device, minutes: RETRY_MINUTES,
      conversation: w.conversation, context: w.context, retries: w.retries - 1 });
  }
}

async function checkOne(w) {
  if (w.due) {
    if (Date.now() >= w.due) await fire(w, 'Zeit erreicht');
    return;
  }
  if (Date.now() > w.expires) {
    log(w.id + ' abgelaufen (' + w.entity + ')');
    watches.delete(w.id);
    save();
    return;
  }
  let value;
  try {
    value = (await deps.haGet(w.entity, w.attribute)).toLowerCase();
  } catch (err) {
    log(w.id + ' HA-Fehler: ' + err.message);
    return;
  }
  const hit = w.values.includes(value);
  if (w.last === null) {                 // baseline
    w.last = value;
    w.armed = !hit;
    save();
    return;
  }
  const changed = value !== w.last;
  if (!hit) w.armed = true;
  w.last = value;
  if (changed) save();
  if (hit && w.armed) await fire(w, w.entity + (w.attribute ? '.' + w.attribute : '') + ' = ' + value);
}

async function pollAll() {
  if (Date.now() < pausedUntil) return;
  for (const w of [...watches.values()]) await checkOne(w);
  if (!watches.size && timer) {
    clearInterval(timer);
    timer = null;
  }
}

const MAX_TIMER_MS = 7 * 86400000;

function add({ entity, values, to, message, attribute, device, hours, minutes, at, conversation, context, retries }) {
  to = String(to || '').replace(/[\s/-]/g, '');
  if (!/^(\+[1-9]\d{1,14}|\d{1,15})$/.test(to)) throw new Error('to fehlt/ungültig');
  if (!message || String(message).length > 500) throw new Error('message fehlt/zu lang');
  if (watches.size >= MAX_WATCHES) throw new Error('zu viele Rückrufe aktiv');
  const base = { id: crypto.randomBytes(4).toString('hex'), to, message: String(message), device: device || '',
    conversation: !!conversation, context: context ? String(context).slice(0, 1000) : '',
    retries: Math.max(0, Math.min(Number(retries) || 0, 3)),
    created: new Date().toISOString() };
  let w;
  if (minutes !== undefined && minutes !== null && minutes !== '' || at) {
    const due = at ? parseAt(at) : Date.now() + Number(minutes) * 60000;
    if (!Number.isFinite(due) || due - Date.now() > MAX_TIMER_MS) throw new Error('Zeitpunkt ungültig (max. 7 Tage)');
    w = { ...base, due, expires: due };
    log(w.id + ' neu: um ' + new Date(due).toISOString() + ' Anruf an ' + to);
  } else {
    if (!/^[a-z_]+\.[a-z0-9_]+$/.test(String(entity || ''))) throw new Error('entity oder minutes/at fehlt');
    const vals = normalizeValues(values);
    if (!vals.length) throw new Error('values fehlt');
    const h = Math.min(Math.max(Number(hours) || 3, 0.1), 24);
    w = { ...base, entity, attribute: attribute || '', values: vals, expires: Date.now() + h * 3600000,
      last: null, armed: false };
    log(w.id + ' neu: ' + entity + (w.attribute ? '.' + w.attribute : '') + ' → ' + vals.join('/') +
      ', Anruf an ' + to + ' (' + h + ' h)');
  }
  watches.set(w.id, w);
  save();
  startPolling();
  checkOne(w).catch(() => {});        // baseline right away
  return w;
}

const router = express.Router();

router.post('/callback-watch', (req, res) => {
  try {
    const w = add(req.body || {});
    res.json({ success: true, id: w.id, expires: new Date(w.expires).toISOString() });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/callback-watch', (req, res) => {
  res.json([...watches.values()].map(w => ({ id: w.id, to: w.to, message: w.message,
    due: w.due ? new Date(w.due).toISOString() : undefined, entity: w.entity, attribute: w.attribute,
    values: w.values, last: w.last, armed: w.armed, expires: new Date(w.expires).toISOString() })));
});

router.delete('/callback-watch/:id', (req, res) => {
  const success = watches.delete(req.params.id);
  save();
  res.json({ success });
});

function setup(opts = {}) {
  deps = { haGet: opts.haGet || defaultHaGet, placeCall: opts.placeCall || defaultPlaceCall,
    callStatus: opts.callStatus || defaultCallStatus };
}
setup();

function _reset() {
  watches.clear();
  if (timer) clearInterval(timer);
  timer = null;
  file = null;
  pausedUntil = 0;
}

module.exports = { router, setup, restore, add, pollAll, checkOne, parseAt, _reset, watches, retryIfUnanswered };
