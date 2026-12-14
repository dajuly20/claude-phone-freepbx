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

test('Rechner (2 s Satzende): Denkpause von 1,5 s mitten im Satz bleibt ein Satz', async () => {
  const ws = new EventEmitter();
  const s = new AudioForkSession({ ws, callUuid: 'p', endSilenceMs: 2000 });
  const got = [];
  const done = s.waitForUtterance({ timeoutMs: 10000 }).then((u) => got.push(u));
  const send = async (n, amp) => { for (let i = 0; i < n && !got.length; i++) { ws.emit('message', chunk(amp)); await new Promise((r) => setTimeout(r, 0)); } };
  await send(300, 0);          // 6 s Ruhe (Rauschboden lernen)
  await send(60, 9000);        // 1,2 s Sprache
  await send(75, 0);           // 1,5 s Denkpause
  assert.strictEqual(got.length, 0, 'Satz wurde in der Denkpause abgeschickt');
  await send(60, 9000);        // weiter sprechen
  await send(110, 0);          // 2,2 s Stille → fertig
  await done;
  const ms = s._chunkDurationMs(got[0].audio.length);
  assert.ok(ms >= 4000, 'Satz zu kurz: ' + ms + ' ms – Teil vor der Pause fehlt');
});
