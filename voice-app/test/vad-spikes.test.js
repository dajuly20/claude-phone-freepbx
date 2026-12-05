/**
 * Sprechpausen-Erkennung: einzelne Knackser verlängern die Eingabe nicht.
 * Run with: node --test test/vad-spikes.test.js
 */
const test = require('node:test');
const assert = require('assert');
const { EventEmitter } = require('events');
const { AudioForkSession } = require('../lib/audio-fork');

function chunk(amp) {          // 20 ms, 16 kHz, LE
  const b = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) b.writeInt16LE(amp ? Math.round(amp * Math.sin(i / 3)) : 0, i * 2);
  return b;
}

test('Knackser alle 300 ms beenden die Eingabe trotzdem nach der Pause', async () => {
  const ws = new EventEmitter();
  const s = new AudioForkSession({ ws, callUuid: 't', endSilenceMs: 1000 });
  const done = s.waitForUtterance({ timeoutMs: 5000 });
  for (let i = 0; i < 40; i++) ws.emit('message', chunk(9000));        // 800 ms Sprache
  let sent = 0;
  let finished = false;
  done.then(() => { finished = true; });
  for (; sent < 150 && !finished; sent++) {                             // bis 3 s Stille mit Knacksern
    ws.emit('message', chunk(sent % 15 === 0 ? 12000 : 0));
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.ok(finished, 'Eingabe wurde nicht beendet');
  assert.ok(sent <= 60, 'zu spät beendet nach ' + sent * 20 + ' ms');
});
