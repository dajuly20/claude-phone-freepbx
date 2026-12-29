'use strict';
/**
 * Anrufe vom 29.12.: leiser Anfang wurde als Big Endian gelesen (nur Rauschen), kurze Antworten gingen verloren,
 * danach 27 s Stille, Taste 4 beim Fräulein.
 */
process.env.TON_PAUSE_MS = '0';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { AudioForkSession } = require('../lib/audio-fork');
const { matchKeyword, operatorSilenceText, OPERATOR_KEYWORDS, runExtension } = require('../lib/extension-handlers');

const ton = (amp) => { const b = Buffer.alloc(640); for (let i = 0; i < 320; i++) b.writeInt16LE(Math.round(amp * Math.sin(i / 4)), i * 2); return b; };
const mk = (o = {}) => { const ws = new EventEmitter(); return { ws, s: new AudioForkSession({ ws, callUuid: 't', ...o }) }; };
const sende = (ws, n, amp) => { for (let i = 0; i < n; i++) ws.emit('message', ton(amp)); };

test('Leises erstes Stück: weiter richtig gelesen, Raumgeräusch ist keine Sprache, der Satz kommt an', () => {
  const { ws, s } = mk();
  let starts = 0; const got = [];
  s.on('speechStart', () => starts++); s.on('utterance', (u) => got.push(u));
  sende(ws, 100, 20);
  assert.strictEqual(starts, 0, 'Leises Rauschen als Sprache gewertet');
  sende(ws, 40, 8000); sende(ws, 70, 20);
  assert.strictEqual(got.length, 1);
});

for (const endSilenceMs of [1200, 2000]) {
  test('Kurze Antwort (240 ms) zählt, auch bei ' + endSilenceMs + ' ms Satzende-Pause; 100 ms nicht', () => {
    const { ws, s } = mk({ endSilenceMs });
    const got = []; let weg = 0;
    s.on('utterance', (u) => got.push(u)); s.on('rejected', () => weg++);
    sende(ws, 50, 20); sende(ws, 12, 8000); sende(ws, 110, 20);
    assert.strictEqual(got.length, 1);
    sende(ws, 5, 8000); sende(ws, 110, 20);
    assert.strictEqual(got.length, 1); assert.strictEqual(weg, 1);
  });
}

test('Verworfene Äußerung: bald nachfragen statt bis zum Timeout warten', async () => {
  const { ws, s } = mk();
  const t0 = Date.now();
  const p = s.waitForUtterance({ timeoutMs: 5000, rejectedMs: 60 });
  sende(ws, 50, 20); sende(ws, 5, 8000); sende(ws, 80, 20);
  await assert.rejects(p, { code: 'NO_SPEECH' });
  assert.ok(Date.now() - t0 < 2000);
});

test('„Viel Spaß“ allein ist Spiel und Spaß; Menü mit Ziffern als Wort', () => {
  for (const t of ['Viel Spaß', 'Viel und Spaß', 'Viel Spaß.', 'Oh. Äh, Spiel und Spaß, bitte']) assert.strictEqual(matchKeyword(t, OPERATOR_KEYWORDS), '40', t);
  assert.strictEqual(matchKeyword('Viel Spaß beim Kochen', OPERATOR_KEYWORDS), null);
  const text = operatorSilenceText({});
  assert.match(text, /Spiel und Spaß die Vier/); assert.doesNotMatch(text, /\d/);
});

test('700: Tasten 2–9 führen schon während der Begrüßung ins Menü, Taste 4 nach 40', async () => {
  const { CallSession } = require('../lib/call-session');
  const srv = require('node:http').createServer((q, r) => r.end('{}')).listen(0);
  await new Promise((r) => srv.once('listening', r));
  const agent = 'http://127.0.0.1:' + srv.address().port;
  const ziele = {};
  for (const taste of '23456789') {
    const endpoint = Object.assign(new EventEmitter(), { uuid: 'u', api: async () => endpoint.emit('stopp'),
      play: () => new Promise((r) => { endpoint.once('stopp', r); setTimeout(() => endpoint.emit('dtmf', { dtmf: taste }), 5); }) });
    const device = { extension: '700', type: 'operator', name: 'Vermittlung', agent };
    const call = new CallSession({ endpoint, dialog: new EventEmitter(), callUuid: 't' + taste, device, callerId: '501',
      options: { ttsService: { generateSpeech: async (t) => 'tts:' + t } } });
    call.transfer = async (z) => { ziele[taste] = z; call.active = false; };
    await runExtension(call, device, { deviceRegistry: { getAll: () => ({}), getDirectory: () => [] } });
  }
  srv.close();
  assert.deepStrictEqual(ziele, { 2: '20', 3: '30', 4: '40', 5: '50', 6: '60', 7: '7', 8: '80', 9: '90' });
});
