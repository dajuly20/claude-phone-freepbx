/**
 * Status "Claude Code auf Julians Laptop" für die Telefonanlage.
 * Prüft jede Minute den Rechner hinter der Nebenstelle 701 (type: host) und
 * veröffentlicht retained nach MQTT:
 *   pbx2026/claudepc/status   {"status":"online"|"offline","ts":"<ISO>"}
 * online = der claude-api-server auf dem Rechner antwortet (dann klappt 701 sofort).
 * Die Anlage (Hauptmenü Taste 1) sagt damit „verfügbar“ / „gerade nicht verfügbar“;
 * mit ts gilt der Status nach 5 Min ohne Update als offline.
 *
 *   MQTT_URL (default mqtt://mqtt.mrz.ip:1883), MQTT_USER, MQTT_PASS,
 *   CLAUDEPC_STATUS_TOPIC, CLAUDEPC_STATUS_MS (default 60000), CLAUDEPC_STATUS=off
 */

const mqtt = require('mqtt');
const hostControl = require('./host-control');

const TOPIC = process.env.CLAUDEPC_STATUS_TOPIC || 'pbx2026/claudepc/status';
const INTERVAL_MS = Number(process.env.CLAUDEPC_STATUS_MS) || 60000;

function log(msg) {
  console.log('[' + new Date().toISOString() + '] CLAUDEPC ' + msg);
}

/** One status message for the host */
async function statusFor(host, check = hostControl.checkHost) {
  let state = 'down';
  try {
    state = (await check(host)).state;
  } catch (err) {
    log('Prüfung fehlgeschlagen: ' + err.message);
  }
  return { status: state === 'ready' ? 'online' : 'offline', ts: new Date().toISOString() };
}

/**
 * Start publishing. `host` = hostConfig of the 701 extension.
 * Returns a stop function (also used by tests).
 */
function start(host, { client, check, intervalMs = INTERVAL_MS } = {}) {
  if (process.env.CLAUDEPC_STATUS === 'off' || !host) return () => {};
  const c = client || mqtt.connect(process.env.MQTT_URL || 'mqtt://mqtt.mrz.ip:1883', {
    username: process.env.MQTT_USER || undefined,
    password: process.env.MQTT_PASS || undefined,
    reconnectPeriod: 30000,
    clientId: 'claude-phone-' + Math.random().toString(16).slice(2, 8)
  });
  if (c.on) c.on('error', (err) => log('MQTT-Fehler: ' + err.message));

  let last = null;
  async function tick() {
    const msg = await statusFor(host, check);
    if (msg.status !== last) log((host.name || 'Rechner') + ' ist ' + msg.status);
    last = msg.status;
    c.publish(TOPIC, JSON.stringify(msg), { retain: true, qos: 1 });
  }
  tick();
  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  return () => {
    clearInterval(timer);
    if (c.end) c.end();
  };
}

module.exports = { start, statusFor, TOPIC };
