/**
 * „Auflegen nach dem Sprechen“: Wer nach 0 oder 7 spricht und vor dem Verbinden auflegt, bekommt den Auftrag trotzdem erledigt.
 * Die Anlage schickt pbx2026/sprache-aufgelegt (schnittstellen.md); ziel 700 = Fräulein, 703 = Haussteuerung.
 *
 * Der Broker ist im Heimnetz ohne Anmeldung, die Nachricht ist also nicht vertrauenswürdig: nur interne Nebenstellen, jede
 * call_id einmal, nur frisch, Rückrufe nur nach intern, und bin/ha öffnet mit der Kennung „hat aufgelegt“ keine Haustür.
 */

const { EventEmitter } = require('events');
const mqtt = require('mqtt');
const { CallSession } = require('./call-session');
const handlers = require('./extension-handlers');
const pbxDirectory = require('./pbx-directory');

const TOPIC = 'pbx2026/sprache-aufgelegt';
const MAX_AGE_MS = 5 * 60000;
const seen = new Set();
const HAUS_RE = /^\s*🏠\s*HAUS\s*$/m;
const HAUS_HINT = '[HAUS] Geht es um Licht, Heizung, Rollos, Musik, Staubsauger, Listen, Termine oder andere Geräte, kannst du das ' +
  'nicht selbst: Schreibe nur die Zeile "🏠 HAUS", dann bekommt die Haussteuerung den Satz. Verbinden geht nicht mehr.';

function log(msg) {
  console.log('[' + new Date().toISOString() + '] AUFGELEGT ' + msg);
}

/** Nachricht prüfen. @returns {object|null} null = verwerfen */
function parse(payload, now = Date.now()) {
  let m;
  try { m = JSON.parse(String(payload)); } catch (e) { return null; }
  if (!m || typeof m !== 'object') return null;
  const text = typeof m.text === 'string' ? m.text.trim() : '';
  const ext = String(m.nebenstelle || m.caller || '');
  const ziel = String(m.ziel || '');
  const id = String(m.call_id || '');
  if (!text || text.length > 500 || !/^[4-6]\d\d$/.test(ext) || !/^70[03]$/.test(ziel) || !/^a[\w.-]{1,60}$/.test(id)) return null;
  const n = Number(m.ts);
  const ts = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(m.ts);
  if (!(Math.abs(now - ts) <= MAX_AGE_MS)) return null;
  if (seen.has(id)) return null;
  seen.add(id);
  if (seen.size > 200) seen.delete(seen.values().next().value);
  return { text, ext, ziel, id, person: typeof m.person === 'string' ? m.person.trim().toLowerCase() : '' };
}

async function handle(payload, { deviceRegistry, claudeBridge }) {
  const m = parse(payload);
  if (!m) { log('verworfen'); return; }
  const pbx = await pbxDirectory.fetchDirectory();
  const tel = ((pbx && pbx.nebenstellen) || {})[m.ext] || {};
  const pbxCaller = { ext: m.ext, person: m.person, ort: tel.ort || '',
    name: m.person ? m.person[0].toUpperCase() + m.person.slice(1) : tel.name || '' };
  const caller = handlers.identifyCaller(m.ext, pbxCaller);
  const kennung = handlers.kennungFuer(caller) + ', hat aufgelegt';

  const run = async (ext) => {
    const device = deviceRegistry.getAll()[ext];
    const call = new CallSession({ endpoint: { on() {} }, dialog: Object.assign(new EventEmitter(), { destroy() {} }),
      callUuid: 'aufgelegt-' + m.id + '-' + ext, callerId: m.ext, pbxCaller, options: { claudeBridge }, device });
    call.kennung = kennung;
    call.rueckrufNurIntern = true;
    const haus = ext === '703';
    const auswahl = haus && handlers.auswahlFuer(device, caller, false);
    const prompt = [device.prompt, caller.line, auswahl && auswahl.prompt, !haus && HAUS_HINT].concat(haus ? []
      : ['[TELEFONBUCH]', pbxDirectory.buildText(pbx, deviceRegistry.getAll(), deviceRegistry.getDirectory(), ext), '[END TELEFONBUCH]'])
      .filter(Boolean).join('\n');
    try {
      return await call.finishAfterHangup(haus ? device.agent : handlers.operatorAgentUrl(device, caller), m.text,
        { devicePrompt: prompt, timeout: device.timeout || 60 });
    } finally {
      await call.close();
    }
  };

  log(m.id + ' von ' + m.ext + ' an ' + m.ziel);
  const r = await run(m.ziel);
  if (m.ziel === '700' && HAUS_RE.test(r || '')) {
    log(m.id + ' weiter an 703');
    await run('703');
  }
}

function start(ctx) {
  const c = mqtt.connect(process.env.MQTT_URL || 'mqtt://mqtt.mrz.ip:1883', {
    username: process.env.MQTT_USER || undefined, password: process.env.MQTT_PASS || undefined,
    reconnectPeriod: 30000, clientId: 'claude-phone-aufgelegt-' + Math.random().toString(16).slice(2, 8)
  });
  c.on('error', (err) => log('MQTT-Fehler: ' + err.message));
  c.on('connect', () => c.subscribe(TOPIC, { qos: 1 }, (err) => log(err ? 'Abo fehlgeschlagen: ' + err.message : 'hört auf ' + TOPIC)));
  c.on('message', (t, payload, packet) => {
    if (packet && packet.retain) return;
    handle(payload, ctx).catch((err) => log('Fehler: ' + err.message));
  });
  return c;
}

module.exports = { start, handle, parse };
