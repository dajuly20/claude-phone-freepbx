'use strict';
// Julian 27.12.: Raute nach dem Sprechen = „ich bin fertig“, ohne Sprechen bleibt sie Bug/Wunsch; Satzende passt sich dem Raum an.
const os = require('os'); const path = require('path'); const fs = require('fs');
const LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'raute-')), 'raute.jsonl');
process.env.RAUTE_LOG_FILE = LOG;
process.env.TON_PAUSE_MS = '0';
process.env.BARGE_IN = 'true';
process.env.BARGE_LOG_FILE = path.join(path.dirname(LOG), 'barge.jsonl');
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { AudioForkSession } = require('../lib/audio-fork');
const { CallSession } = require('../lib/call-session');
const { enableKeyTransfers, inCallKeys } = require('../lib/extension-handlers');

function ton(rms) {   // 20 ms Sinus mit diesem RMS
  const b = Buffer.alloc(640);
  for (let i = 0; i < 320; i++) b.writeInt16LE(Math.round(Math.min(32767, rms * Math.SQRT2) * Math.sin(i / 3)), i * 2);
  return b;
}
function leitung(endSilenceMs = 1200) {
  const ws = new EventEmitter();
  const audio = new AudioForkSession({ ws, callUuid: 'r', endSilenceMs });
  audio._pcmEndian = 'LE';
  const saetze = []; audio.on('utterance', (u) => saetze.push(u));
  const sende = (ms, rms) => { for (let i = 0; i < ms / 20 && !(saetze.length && saetze.fertig); i++) ws.emit('message', ton(rms)); };
  return { ws, audio, saetze, sende };
}
function anruf(audio, callerId = '502') {
  const ep = Object.assign(new EventEmitter(), { uuid: 'u', play: async () => ({}), api: async () => {} });
  const call = new CallSession({ endpoint: ep, dialog: Object.assign(new EventEmitter(), { destroy() {} }), callUuid: 'u', callerId,
    options: { audioForkServer: {} }, device: { extension: '700' } });
  call.audio = audio;
  return call;
}
const protokoll = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('Raute im Satz schließt ihn sofort ab und wird ohne Inhalt protokolliert', () => {
  const { audio, saetze, sende } = leitung();
  const call = anruf(audio);
  sende(2000, 100); sende(1000, 5000); sende(400, 100);
  assert.strictEqual(saetze.length, 0);
  assert.strictEqual(call.rauteFertig(), true);
  assert.strictEqual(saetze.length, 1);
  assert.strictEqual(call.rauteFertig(), true, 'zweiter Tasten-Handler: gleiche Antwort');
  assert.strictEqual(saetze.length, 1);
  const [r] = protokoll();
  assert.strictEqual(protokoll().length, 1);
  assert.deepStrictEqual(Object.keys(r).sort(), ['art', 'dauerMs', 'ext', 'grundgeraeusch', 'nebenstelle', 'pauseMs', 'spracheMs', 'ts']);
  assert.strictEqual(r.nebenstelle, '502'); assert.strictEqual(r.art, 'im_satz');
  assert.ok(r.pauseMs >= 380 && r.pauseMs <= 420, String(r.pauseMs));
  call._raute.at -= 1000;                                    // noch einmal gedrückt: weder Bug noch zweite Zeile
  assert.strictEqual(call.rauteFertig(), true);
  assert.strictEqual(protokoll().length, 1);
});

test('Raute ohne Sprechen, nach einem Knacks oder lange nach dem Satz bleibt Bug/Wunsch', () => {
  const a = leitung(); a.sende(2000, 100);
  assert.strictEqual(anruf(a.audio).rauteFertig(), false);
  const b = leitung(); b.sende(2000, 100); b.sende(100, 6000);
  assert.strictEqual(anruf(b.audio).rauteFertig(), false);
  const c = leitung(); c.sende(2000, 100); c.sende(1000, 5000); c.sende(1300, 100);
  assert.strictEqual(c.saetze.length, 1);
  const call = anruf(c.audio, '01700000000');
  const vorher = protokoll().length;
  assert.strictEqual(call.rauteFertig(), true, 'kurz danach gehört sie zum Satz');
  assert.strictEqual(protokoll().length, vorher + 1);
  assert.strictEqual(protokoll().pop().nebenstelle, 'extern', 'keine Rufnummer im Protokoll');
  c.audio.letzteAeusserung.at -= 2000; call._raute = null;
  assert.strictEqual(call.rauteFertig(), false);
  assert.strictEqual(new CallSession({ endpoint: {}, dialog: { on() {} }, callUuid: 'x', options: {}, device: {} }).rauteFertig(), false);
});

test('Raute in die Ansage hinein: Ansage bricht ab, der Satz geht an listen()', async () => {
  const { audio, saetze, sende } = leitung();
  const call = anruf(audio);
  let ende; call.play = () => new Promise((r) => { ende = r; });
  call.breakPlayback = async () => ende({});
  sende(2000, 100);
  const sagt = call.say('Lange Ansage', { url: 'x', minSpeechMs: 5000 });
  await new Promise((r) => setTimeout(r, 5));
  sende(800, 6000);
  assert.strictEqual(call.rauteFertig(), true);
  await sagt;
  assert.strictEqual(saetze.length, 1);
  assert.ok(call.bargedIn);
  assert.strictEqual(call._pendingUtterance, saetze[0]);
});

test('Satzende: lauter Raum schneidet den leiser gesprochenen Rest nicht ab, danach endet der Satz trotzdem', () => {
  const { saetze, sende } = leitung();
  sende(5000, 1500);                 // laufender Fernseher: feste Regel verlangte 3 × 1500 = 4500
  sende(600, 9000); sende(1600, 4200);
  assert.strictEqual(saetze.length, 0, 'Satz mitten im Sprechen beendet');
  sende(1300, 1500);
  assert.strictEqual(saetze.length, 1, 'Satz endet nicht im Raumgeräusch');
});

test('Satzende: lauter Sprecher, Gemurmel im Hintergrund hält den Satz nicht offen', () => {
  const { saetze, sende } = leitung();
  sende(3000, 100); sende(1000, 14000); sende(1300, 1700);
  assert.strictEqual(saetze.length, 1);
});

test('701 und 703: Raute-Taste fragt erst rauteFertig, sonst geht es zu Bug/Wunsch', async () => {
  for (const device of [{ extension: '701' }, { extension: '703' }]) {
    let taste; const ziele = []; let fertig = true;
    const call = { callerId: '502', pbxCaller: {}, options: {}, active: true, enableDtmf: (f) => { taste = f; },
      rauteFertig: () => fertig, breakPlayback: async () => {}, transfer: async (z) => { ziele.push(z); }, say: async () => {},
      converse: async () => {} };
    enableKeyTransfers(call, inCallKeys(device, call), device.extension);
    await taste('#'); assert.deepStrictEqual(ziele, []);
    fertig = false; await taste('#'); assert.deepStrictEqual(ziele, ['0#']);
  }
});
