/**
 * Julian 23.12.: Hintergrundmusik darf nicht als Sprache zählen, leise Sprache schon.
 * Run with: node --test test/vad-level.test.js
 */
const test = require('node:test');
const assert = require('assert');
const { EventEmitter } = require('events');
const { AudioForkSession } = require('../lib/audio-fork');

// Pseudo-Zufall (reproduzierbar)
let seed = 42;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
function gauss() { let u = 0; for (let i = 0; i < 6; i++) u += rnd(); return (u - 3) / Math.sqrt(0.5); }

/** 20 ms „sprachähnlich“: Rauschen mit Scheitelfaktor ~3–4, Ziel-RMS */
function speechChunk(rms) {
  const b = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) b.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(gauss() * rms))), i * 2);
  return b;
}
/** 20 ms Musik im Raum: gleichmäßiger Klang + gelegentlich ein Schlag (eine Spitze) */
function musicChunk(i, level) {
  const b = Buffer.alloc(640);
  for (let k = 0; k < 320; k++) {
    let v = level * (Math.sin((i * 320 + k) / 6) + 0.5 * Math.sin((i * 320 + k) / 2.3));
    if (i % 25 === 0 && k < 12) v += 9000 * (k % 2 ? -1 : 1);   // Beat: kurze Spitze
    b.writeInt16LE(Math.round(Math.max(-32767, Math.min(32767, v))), k * 2);
  }
  return b;
}
const zero = () => Buffer.alloc(640);

async function run(chunks) {
  const ws = new EventEmitter();
  const s = new AudioForkSession({ ws, callUuid: 'v', endSilenceMs: 800 });
  s._pcmEndian = 'LE';   // FreeSWITCH schickt immer L16 little-endian
  let starts = 0;
  s.on('speechStart', () => starts++);
  const got = [];
  s.waitForUtterance({ timeoutMs: 20000 }).then((u) => got.push(u), () => {});
  for (const c of chunks) { ws.emit('message', c); await new Promise((r) => setTimeout(r, 0)); }
  return { starts, got };
}

test('Musik im Raum (leise und mit Beat-Spitzen) startet keine Äußerung', async () => {
  const chunks = [];
  for (let i = 0; i < 400; i++) chunks.push(musicChunk(i, 500));   // 8 s
  const { starts, got } = await run(chunks);
  assert.strictEqual(starts, 0, 'Musik als Sprache erkannt');
  assert.strictEqual(got.length, 0);
});

test('Normale Sprache am Hörer (RMS ~2200) wird erkannt', async () => {
  const chunks = [];
  for (let i = 0; i < 100; i++) chunks.push(zero());                 // 2 s Ruhe
  for (let i = 0; i < 60; i++) chunks.push(speechChunk(2200));       // 1,2 s normale Sprache
  for (let i = 0; i < 60; i++) chunks.push(zero());                  // 1,2 s Stille
  const { starts, got } = await run(chunks);
  assert.strictEqual(starts, 1);
  assert.strictEqual(got.length, 1);
});

test('Normale Sprache über einer Musik im Hintergrund wird erkannt', async () => {
  const chunks = [];
  for (let i = 0; i < 300; i++) chunks.push(musicChunk(i, 400));
  for (let i = 0; i < 60; i++) { const m = musicChunk(300 + i, 400), sp = speechChunk(4000);
    for (let k = 0; k < 320; k++) sp.writeInt16LE(Math.max(-32767, Math.min(32767, sp.readInt16LE(k * 2) + m.readInt16LE(k * 2))), k * 2);
    chunks.push(sp); }
  for (let i = 0; i < 60; i++) chunks.push(musicChunk(360 + i, 400));
  const { starts } = await run(chunks);
  assert.ok(starts >= 1, 'Sprache über Musik nicht erkannt');
});

test('Einzelne Spitze (Knacks) startet keine Äußerung', async () => {
  const chunks = [];
  for (let i = 0; i < 100; i++) chunks.push(zero());
  const spike = Buffer.alloc(640); for (let k = 0; k < 10; k++) spike.writeInt16LE(k % 2 ? -20000 : 20000, k * 2);
  chunks.push(spike);
  for (let i = 0; i < 60; i++) chunks.push(zero());
  const { starts } = await run(chunks);
  assert.strictEqual(starts, 0);
});

test('Gänsehaut: leises Stichwort (RMS ~700) wird mit ihrer eigenen Schwelle erkannt, mit der allgemeinen nicht', async () => {
  const mk = () => { const c = []; for (let i = 0; i < 100; i++) c.push(zero()); for (let i = 0; i < 40; i++) c.push(speechChunk(700)); for (let i = 0; i < 60; i++) c.push(zero()); return c; };
  const ws = new EventEmitter();
  const s = new AudioForkSession({ ws, callUuid: 'g', endSilenceMs: 800 });
  s._pcmEndian = 'LE'; s.vadRmsMin = 650; s.vadPeakMin = 1800;   // wie agents/hotlines/46-gaensehaut/agent.json
  let starts = 0; s.on('speechStart', () => starts++);
  for (const c of mk()) { ws.emit('message', c); await new Promise((r) => setTimeout(r, 0)); }
  assert.strictEqual(starts, 1, 'leises Stichwort bei Gänsehaut nicht erkannt');
  const general = await run(mk());
  assert.strictEqual(general.starts, 0);
});

test('Gänsehaut: eigene Lautstärke, längere Gedichte, eigene Schwelle (agent.json)', () => {
  const a = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../../agents/hotlines/46-gaensehaut/agent.json'), 'utf8'));
  assert.ok(a.max_worte >= 120);
  assert.ok(a.vad_rms_min < 1000);
  assert.match(a.begruessung, /Stichwort/);
});

test('Beim Sprechen des Agenten (bargeMode) gilt eine höhere Schwelle', async () => {
  const mk = (rms) => { const c = []; for (let i = 0; i < 100; i++) c.push(zero()); for (let i = 0; i < 60; i++) c.push(speechChunk(rms)); for (let i = 0; i < 60; i++) c.push(zero()); return c; };
  const go = async (rms, barge) => {
    const ws = new EventEmitter();
    const s = new AudioForkSession({ ws, callUuid: 'b', endSilenceMs: 800 });
    s._pcmEndian = 'LE'; s.bargeMode = barge;
    let starts = 0; s.on('speechStart', () => starts++);
    for (const c of mk(rms)) { ws.emit('message', c); await new Promise((r) => setTimeout(r, 0)); }
    return starts;
  };
  assert.strictEqual(await go(2000, false), 1, 'beim Zuhören erkannt');
  assert.strictEqual(await go(2000, true), 0, 'Echo/leises Reden unterbricht nicht');
  assert.strictEqual(await go(3500, true), 1, 'lautes Dazwischensprechen unterbricht');
});
