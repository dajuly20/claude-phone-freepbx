'use strict';
// 24.12.: Nach 0/7 gesprochen und aufgelegt → Auftrag trotzdem ausführen, aber nur in festen Grenzen (Broker ohne Anmeldung).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { execFile } = require('child_process');
process.env.OWNER_CALLER_IDS = '502';
const pbx = require('../lib/pbx-directory');
pbx.fetchDirectory = async () => ({ ziele: [], regeln: [], nebenstellen: { 500: { name: 'Küche', ort: 'Küche (WLAN)' },
  502: { name: 'Julian', ort: 'Julians Zimmer' } } });
const { handle, parse } = require('../lib/sprache-aufgelegt');
const { ACTIVE_CALLS } = require('../lib/call-session');
const cw = require('../lib/callback-watch');

let n = 0;
const msg = (o) => JSON.stringify({ text: 'Licht Küche aus', caller: '500', nebenstelle: '500', person: '', raum: '12', ziel: '703',
  ts: new Date().toISOString(), call_id: 'a' + (++n), ...o });
const devices = { 700: { extension: '700', agent: 'http://voll', agent_wg: 'http://wg' }, 703: { extension: '703', agent: 'http://haus' } };
const ctx = (antwort) => {
  const q = [];
  return { q, deviceRegistry: { getAll: () => devices, getDirectory: () => ({}) },
    claudeBridge: { endSession: async () => {}, query: async (t, o) => { q.push({ t, ...o }); return antwort(o); } } };
};

test('nur interne Nebenstellen, frisch, einmal, bekanntes Ziel', () => {
  assert.ok(parse(msg()));
  for (const o of [{ nebenstelle: '01701234567' }, { nebenstelle: '703' }, { nebenstelle: 'stg1' }, { ziel: '701' }, { ziel: '' },
    { call_id: '17' }, { text: ' ' }, { text: 'x'.repeat(501) }, { ts: '2026-01-01T00:00:00Z' }, { ts: undefined }]) {
    assert.strictEqual(parse(msg(o)), null, JSON.stringify(o));
  }
  assert.strictEqual(parse('kein json'), null);
  const m = msg();
  assert.ok(parse(m));
  assert.strictEqual(parse(m), null);
  assert.ok(parse(msg({ ts: Math.floor(Date.now() / 1000) })));
});

test('703: Satz geht mit Kennung an den Haus-Agenten, Rückruf nur intern', async () => {
  cw._reset();
  cw.setup({ placeCall: async () => null });
  const c = ctx(() => '🗣️ VOICE_RESPONSE: ok\n⏰ RÜCKRUF: {"an":"","in_minuten":5,"ansage":"Welches?"}\n' +
    '⏰ RÜCKRUF: {"an":"0170123456","in_minuten":5,"ansage":"x"}\n⏰ RÜCKRUF: {"an":"112","in_minuten":5,"ansage":"x"}');
  await handle(msg(), c);
  assert.strictEqual(c.q.length, 1);
  assert.deepStrictEqual([c.q[0].t, c.q[0].apiUrl, c.q[0].caller], ['Licht Küche aus', 'http://haus', '500']);
  assert.strictEqual(c.q[0].kennung, 'unbekannte Person, nicht Julian, Ort: Küche, hat aufgelegt');
  assert.match(c.q[0].devicePrompt, /\[AUFGELEGT\]/);
  assert.deepStrictEqual([...cw.watches.values()].map(w => w.to), ['500']);
  assert.strictEqual(ACTIVE_CALLS.size, 0);   // sonst wartet jeder Deploy ewig
  cw._reset();
});

test('700: Hausauftrag geht an 703 weiter; volles Wissen nur für Julian', async () => {
  let c = ctx(o => o.apiUrl === 'http://haus' ? '🗣️ VOICE_RESPONSE: ok' : '🏠 HAUS');
  await handle(msg({ ziel: '700' }), c);
  assert.deepStrictEqual(c.q.map(x => x.apiUrl), ['http://wg', 'http://haus']);
  c = ctx(() => '🗣️ VOICE_RESPONSE: ok');
  await handle(msg({ ziel: '700', nebenstelle: '502', person: 'julian' }), c);
  assert.deepStrictEqual(c.q.map(x => [x.apiUrl, x.kennung]), [['http://voll', 'Julian, Ort: Julians Zimmer, hat aufgelegt']]);
});

test('bin/ha: nach dem Auflegen keine Tür, auch nicht mit --confirmed', async () => {
  const seen = [];
  const srv = require('http').createServer((req, res) => { req.resume(); seen.push(req.url); res.end('{}'); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const ha = (kennung, ...args) => new Promise(r => execFile(process.execPath, [path.join(__dirname, '../../agents/homeassistant/bin/ha'), ...args],
    { env: { ...process.env, HA_URL: 'http://127.0.0.1:' + srv.address().port, HA_TOKEN: 'x', CLAUDE_PHONE_CALLER: '502', CLAUDE_PHONE_KENNUNG: kennung } },
    err => r(err ? err.code : 0)));
  const auf = 'Julian, Ort: Julians Zimmer, hat aufgelegt';
  const tuer = ['call', 'script.turn_on', 'script.haustuer_per_telefon', '--confirmed'];
  try {
    assert.strictEqual(await ha(auf, ...tuer), 1);
    assert.strictEqual(await ha(auf, 'assist', 'Mach die Haustür auf, ja wirklich'), 1);
    assert.strictEqual(await ha(auf, 'assist', 'Türöffner drücken'), 1);
    assert.strictEqual(seen.length, 0);
    assert.strictEqual(await ha(auf, 'assist', 'Licht im Flur aus'), 0);
    assert.strictEqual(await ha('Julian, Ort: Julians Zimmer', ...tuer), 0);
  } finally { srv.close(); }
});
