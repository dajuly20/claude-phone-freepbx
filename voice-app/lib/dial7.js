/**
 * Menü-7-Aktionen für die Agenten, wie wenn der Anrufer sie selbst wählt:
 * veröffentlicht pbx2026/dial7 (Schema in shared-wg-telefonie/schnittstellen.md)
 * und wartet bis zu 3 s auf pbx2026/antwort/<call_id>.
 *
 * Nur freigegebene Ziffern (DIAL7_ALLOWED, Standard 5,50,51 = Standort-Freigabe:
 * Stand / aus / an). HA prüft selbst, welche Person zur Nebenstelle gehört –
 * so kann ein Agent nur für den Anrufer schalten.
 *
 *   POST /api/dial7  { digits, caller, caller_name? }  →  { success, ok, code, text }
 */

const crypto = require('crypto');
const express = require('express');
const mqtt = require('mqtt');

const ALLOWED = (process.env.DIAL7_ALLOWED || '5,50,51').split(',').map(s => s.trim()).filter(Boolean);
const ANSWER_MS = Number(process.env.DIAL7_ANSWER_MS) || 3000;

let client = null;
function getClient() {
  if (!client) {
    client = mqtt.connect(process.env.MQTT_URL || 'mqtt://mqtt.mrz.ip:1883', {
      username: process.env.MQTT_USER || undefined,
      password: process.env.MQTT_PASS || undefined,
      reconnectPeriod: 30000,
      clientId: 'claude-phone-dial7-' + Math.random().toString(16).slice(2, 8)
    });
    client.on('error', (err) => log('MQTT-Fehler: ' + err.message));
  }
  return client;
}

function log(msg) {
  console.log('[' + new Date().toISOString() + '] DIAL7 ' + msg);
}

/** Publish dial7 and wait for HA's answer. Resolves { ok, code, text } or { ok:false, timeout:true } */
function send({ digits, caller, callerName }, { client: c = getClient(), timeoutMs = ANSWER_MS } = {}) {
  digits = String(digits || '').trim();
  caller = String(caller || '').trim();
  if (!ALLOWED.includes(digits)) return Promise.reject(new Error('Ziffern ' + digits + ' nicht erlaubt (' + ALLOWED.join(',') + ')'));
  if (!caller) return Promise.reject(new Error('Anrufer unbekannt'));

  const callId = 'cp-' + crypto.randomBytes(6).toString('hex');
  const topic = 'pbx2026/antwort/' + callId;
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      c.removeListener('message', onMessage);
      if (c.unsubscribe) c.unsubscribe(topic);
      resolve(result);
    };
    const onMessage = (t, payload) => {
      if (t !== topic) return;
      let j = {};
      try { j = JSON.parse(payload.toString()); } catch (e) { j = { text: payload.toString() }; }
      finish({ ok: j.ok !== false, code: j.code || '', text: j.text || '' });
    };
    const timer = setTimeout(() => finish({ ok: false, timeout: true, text: '' }), timeoutMs);
    c.on('message', onMessage);
    c.subscribe(topic, () => {
      const msg = { digits, caller, caller_name: callerName || '', call_id: callId,
        nebenstelle: caller, person: '', raum: '', ts: new Date().toISOString(), quelle: 'claude-phone' };
      log(digits + ' für ' + caller);
      c.publish('pbx2026/dial7', JSON.stringify(msg), { qos: 1 });
    });
  });
}

const router = express.Router();
router.post('/dial7', express.json(), async (req, res) => {
  const { digits, caller, caller_name: callerName } = req.body || {};
  try {
    const r = await send({ digits, caller, callerName });
    res.json({ success: true, ...r });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

module.exports = { router, send, ALLOWED };
