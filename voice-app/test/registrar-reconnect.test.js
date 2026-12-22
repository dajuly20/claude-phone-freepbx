'use strict';
// 22.12.: drachtio stürzte beim REGISTER ab, die voice-app verband sich neu, meldete sich aber nie wieder an.
const test = require('node:test');
const assert = require('node:assert');
const MultiRegistrar = require('../lib/multi-registrar');

function fakeSrf(answer) {
  const sent = [];
  return { sent, request(uri, opts, cb) {
    sent.push(opts.headers.To);
    const handlers = {};
    cb(null, { on: (ev, fn) => { handlers[ev] = fn; } });
    if (answer) handlers.response({ status: answer, get: () => null });
  } };
}
const devices = { 700: { extension: '700', name: 'Vermittlung' }, 703: { extension: '703', name: 'HA' } };

test('reregisterAll meldet nach Neuverbinden alle Nebenstellen neu an', async () => {
  const srf = fakeSrf(200);
  const r = new MultiRegistrar(srf, { domain: 'pbx', registrar: '1.2.3.4', registrar_port: 5060, expiry: 3600 });
  r.registerAll(devices);
  assert.strictEqual(srf.sent.length, 2);
  r.reregisterAll('192.168.188.222', 0.05);
  await new Promise(res => setTimeout(res, 120));
  assert.strictEqual(srf.sent.length, 4);
  assert.strictEqual(r.timers.size, 3);          // je Nebenstelle ein Refresh (+ der abgelaufene '*')
  r.stop();
  assert.strictEqual(r.timers.size, 0);
});

test('ohne Antwort bleibt ein Wiederholungs-Timer stehen', () => {
  const srf = fakeSrf(null);
  const r = new MultiRegistrar(srf, { domain: 'pbx', registrar: '1.2.3.4', registrar_port: 5060, expiry: 3600 });
  r.registerAll({ 700: devices[700] });
  assert.ok(r.timers.has('700'));
  r.stop();
});
