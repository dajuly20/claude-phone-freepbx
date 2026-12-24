/**
 * Bugliste 13.12.: Auflegen nach dem Sprechen (trotzdem ausführen, sonst Rückruf) und Barge-in.
 * Run with: node --test test/hangup-bargein.test.js
 */
process.env.BARGE_IN_GRACE_MS = '0';   // Anlauf-Schonzeit im Test aus
const test = require('node:test');
const assert = require('assert');
const { EventEmitter } = require('events');
const { CallSession } = require('../lib/call-session');
const callbackWatch = require('../lib/callback-watch');

const added = [];
callbackWatch.add = (w) => { added.push(w); return { id: 'x' + added.length, to: w.to }; };

function mkCall({ device = { extension: '703' }, query } = {}) {
  const queries = [];
  const call = new CallSession({ endpoint: { on() {} }, dialog: { on() {} }, callUuid: 'h', callerId: '220',
    options: { claudeBridge: { query: async (t, o) => { queries.push({ t, o }); return query(t, o); } } }, device });
  call.say = async () => {};
  return { call, queries };
}

test('aufgelegt nach dem Satz: Auftrag wird trotzdem an Claude gegeben (mit [AUFGELEGT]), Rückruf angelegt', async () => {
  added.length = 0;
  const { call, queries } = mkCall({ query: async () =>
    'VOICE_RESPONSE: Auf wie viel Grad?\n⏰ RÜCKRUF: {"an":"","in_minuten":1,"ansage":"Auf wie viel Grad soll die Heizung?","gespraech":true,"kontext":"Heizung stellen"}' });
  call.listen = async () => { call.active = false; return 'Stell die Heizung'; };
  call.askClaude = async () => { throw new Error('kein Gespräch mehr'); };
  await call.converse('http://agent', { devicePrompt: 'P', maxTurns: 3 });
  assert.strictEqual(queries.length, 1);
  assert.strictEqual(queries[0].t, 'Stell die Heizung');
  assert.match(queries[0].o.devicePrompt, /\[AUFGELEGT\]/);
  assert.strictEqual(added.length, 1);
  assert.strictEqual(added[0].to, '220');
  assert.strictEqual(added[0].conversation, true);
  assert.strictEqual(added[0].context, 'Heizung stellen');
});

test('aufgelegt während Claude nachdenkt (ohne Auto-Rückruf): Rückfrage ohne Rückruf → Nachfrage legt Rückruf an', async () => {
  added.length = 0;
  const { call, queries } = mkCall({ device: { extension: '703', auto_callback: false }, query: async () =>
    '⏰ RÜCKRUF: {"an":"","in_minuten":1,"ansage":"Auf wie viel Grad?","gespraech":true}' });
  call.listen = async () => 'Stell die Heizung';
  call.askClaude = async () => { call.active = false; return '🗣️ VOICE_RESPONSE: Auf wie viel Grad?'; };
  await call.converse('http://agent', { maxTurns: 3 });
  assert.strictEqual(queries.length, 1);
  assert.match(queries[0].t, /\[AUFGELEGT\]/);
  assert.strictEqual(added.length, 1);
});

test('aufgelegt während der Wartemusik (703, seit 22.12.): Rückruf mit der Antwort, ohne neue Anfrage; Hotlines gar nichts', async () => {
  added.length = 0;
  let { call, queries } = mkCall({ query: async () => 'x' });
  call.listen = async () => 'Mach das Licht aus';
  call.askClaude = async () => { call.active = false; return '🗣️ VOICE_RESPONSE: Licht ist aus.'; };
  await call.converse('http://agent', { maxTurns: 3 });
  assert.strictEqual(queries.length, 0);
  assert.strictEqual(added.length, 1);
  assert.match(added[0].message, /Du hattest aufgelegt\. Licht ist aus\./);
  assert.strictEqual(added[0].retries, 1);

  added.length = 0;
  ({ call, queries } = mkCall({ device: { extension: '703', auto_callback: false }, query: async () => 'x' }));
  call.listen = async () => 'Mach das Licht aus';
  call.askClaude = async () => { call.active = false; return '🗣️ VOICE_RESPONSE: Licht ist aus.'; };
  await call.converse('http://agent', { maxTurns: 3 });
  assert.strictEqual(added.length, 0);                    // ohne Auto-Rückruf wie früher: kein Rückruf

  ({ call, queries } = mkCall({ device: { extension: '946', after_hangup: false }, query: async () => 'x' }));
  call.listen = async () => { call.active = false; return 'Noch ein Gedicht'; };
  await call.converse('http://agent', { maxTurns: 3 });
  assert.strictEqual(queries.length, 0);
});

test('callback-watch: gespraech → mode conversation mit context', async () => {
  delete require.cache[require.resolve('../lib/callback-watch')];
  const cw = require('../lib/callback-watch');
  const w = cw.add({ to: '220', message: 'Auf wie viel Grad?', minutes: 60, conversation: true, context: 'Heizung' });
  assert.strictEqual(w.conversation, true);
  assert.strictEqual(w.context, 'Heizung');
  cw._reset();
});

// Fake-Audio für Barge-in
function fakeAudio() {
  const a = new EventEmitter();
  a._inSpeech = false; a._speechBytes = 0; a.captureEnabled = false;
  a.setCaptureEnabled = (on) => { a.captureEnabled = on; };
  a._chunkDurationMs = (b) => b / 32;   // 16 kHz, 16 bit
  a.waitForUtterance = () => new Promise((res) => a.once('utterance', res));
  return a;
}

test('Barge-in: Sprechen während der Ansage bricht sie ab, listen() nimmt die Äußerung ohne Piep', async () => {
  const audio = fakeAudio();
  let broken = 0; const played = [];
  let finishPlay;
  const call = new CallSession({ endpoint: { on() {}, api: async () => { broken++; finishPlay && finishPlay(); } },
    dialog: { on() {} }, callUuid: 'b', options: {
      audioForkServer: {}, ttsService: { generateSpeech: async (t) => 'url:' + t },
      whisperClient: { transcribe: async () => 'Julian' } }, device: { extension: '700' } });
  call.audio = audio;
  call.play = (url) => { played.push(url); return url.startsWith('url:') ? new Promise(r => { finishPlay = r; }) : Promise.resolve(); };
  const saying = call.say('Fernamt, Vermittlung …');
  await new Promise(r => setTimeout(r, 0));
  assert.strictEqual(audio.captureEnabled, true);
  audio._inSpeech = true; audio.emit('speechStart');
  audio._speechBytes = 32 * 1100;                      // 1100 ms Sprache (Schwelle 1000 seit 23.12.)
  await saying;
  assert.strictEqual(call.bargedIn, true);
  assert.ok(broken >= 1);
  await call.say('Noch was');                          // übersprungen, der Anrufer spricht
  assert.ok(!played.includes('url:Noch was'));
  audio.emit('utterance', { audio: Buffer.alloc(10) });
  const t = await call.listen();
  assert.strictEqual(t, 'Julian');
  assert.ok(!played.some(u => /ready-beep/.test(u)));
  assert.strictEqual(call.bargedIn, false);
});

test('Barge-in: kurzes Geräusch (< 700 ms) bricht nicht ab', async () => {
  const audio = fakeAudio();
  let broken = 0; let finishPlay;
  const call = new CallSession({ endpoint: { on() {}, api: async () => { broken++; } }, dialog: { on() {} }, callUuid: 'n',
    options: { audioForkServer: {}, ttsService: { generateSpeech: async (t) => 'url:' + t } }, device: {} });
  call.audio = audio;
  call.play = () => new Promise(r => { finishPlay = r; });
  const saying = call.say('Hallo');
  await new Promise(r => setTimeout(r, 0));
  audio._inSpeech = true; audio.emit('speechStart'); audio._speechBytes = 32 * 500;
  await new Promise(r => setTimeout(r, 120));
  audio._inSpeech = false;
  await new Promise(r => setTimeout(r, 80));
  finishPlay();
  await saying;
  assert.strictEqual(broken, 0);
  assert.ok(!call.bargedIn);
  assert.strictEqual(audio.captureEnabled, false);
});

test('Barge-in: Begrüßung am Rechner (host) braucht längeres Sprechen', async () => {
  const audio = fakeAudio();
  let broken = 0; let finishPlay;
  const call = new CallSession({ endpoint: { on() {}, api: async () => { broken++; } }, dialog: { on() {} }, callUuid: 'g',
    options: { audioForkServer: {}, ttsService: { generateSpeech: async (t) => 'url:' + t } },
    device: { extension: '701', type: 'host' } });
  assert.strictEqual(call.greetingBargeInMs(), 1200);
  assert.strictEqual(new CallSession({ endpoint: { on() {} }, dialog: { on() {} }, callUuid: 'o', options: {},
    device: { extension: '700', type: 'operator' } }).greetingBargeInMs(), undefined);
  call.audio = audio;
  call.play = () => new Promise(r => { finishPlay = r; });
  const saying = call.say('Hier ist Claude auf Julians Rechner.', { minSpeechMs: call.greetingBargeInMs() });
  await new Promise(r => setTimeout(r, 0));
  audio._inSpeech = true; audio.emit('speechStart'); audio._speechBytes = 32 * 900;   // 900 ms < 1200
  await new Promise(r => setTimeout(r, 120));
  assert.strictEqual(broken, 0);
  audio._speechBytes = 32 * 1300;
  await new Promise(r => setTimeout(r, 120));
  assert.ok(broken >= 1);
  finishPlay();
  await saying;
  assert.strictEqual(call.bargedIn, true);
});
