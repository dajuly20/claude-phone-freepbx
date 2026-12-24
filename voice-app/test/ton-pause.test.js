'use strict';
// Julian 24.12.: „Man hört den Anfang eigentlich nie.“ → Stille vor dem allerersten Ton, ohne Tasten und Gesagtes zu verlieren.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { CallSession } = require('../lib/call-session');
const { playMessage } = require('../lib/outbound-handler');

function mk(pbxCaller, inDerPause) {
  const played = [];
  let call;
  const endpoint = { on() {}, uuid: 'u', api: async () => {},
    play: async (f) => { played.push(f); if (/^silence/.test(f) && inDerPause) await inDerPause(call); } };
  call = new CallSession({ endpoint, dialog: Object.assign(new EventEmitter(), { destroy() {} }), callUuid: 'u', callerId: '502', pbxCaller,
    options: {}, device: { extension: '700' } });
  return { call, played };
}

test('einmal pro Anruf, kurz nach einer Ansage der Anlage, per .env einstellbar', async () => {
  let { call, played } = mk({ ext: '502' });
  await call.play('a'); await call.play('b');
  assert.deepStrictEqual(played, ['silence_stream://1000', 'a', 'b']);
  for (const p of [{ ton: true }, { sprechpause: true }]) {
    ({ call, played } = mk(p));
    await call.play('a');
    assert.deepStrictEqual(played, ['silence_stream://300', 'a']);
  }
  for (const [wert, soll] of [['1500', ['silence_stream://1500', 'a']], ['0', ['a']], ['quatsch', ['silence_stream://1000', 'a']]]) {
    process.env.TON_PAUSE_MS = wert;
    ({ call, played } = mk(null));
    await call.play('a');
    assert.deepStrictEqual(played, soll, wert);
  }
  delete process.env.TON_PAUSE_MS;
});

test('Taste, Sprechen oder Auflegen in der Pause: Begrüßung fängt nicht mehr an', async () => {
  for (const f of [c => c.breakPlayback(), c => { c.bargedIn = true; }, c => { c.active = false; }, c => { c.handedOff = true; }]) {
    const { call, played } = mk(null, f);
    await call.play('gruss');
    assert.deepStrictEqual(played, ['silence_stream://1000']);
    call.active = false;
  }
});

test('Pause scheitert → Ansage kommt trotzdem; Rückruf: Stille nach dem Abheben', async () => {
  const { call, played } = mk(null, () => { throw new Error('x'); });
  await call.play('gruss');
  assert.strictEqual(played[1], 'gruss');
  const tts = require('../lib/tts-service');
  const orig = tts.generateSpeech;
  tts.generateSpeech = async () => 'tts';
  const out = [];
  try { await playMessage({ play: async (f) => { out.push(f); } }, 'Hallo'); } finally { tts.generateSpeech = orig; }
  assert.deepStrictEqual(out, ['silence_stream://1000', 'tts']);
});
