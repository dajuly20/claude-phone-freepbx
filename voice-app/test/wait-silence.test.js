/**
 * Julian 14.12.: Zwischenansage statt endloser Wartemusik, längere Satzende-Stille am Rechner,
 * Liste laufender Anrufe für sanfte Neustarts.
 * Run with: node --test test/wait-silence.test.js
 */
process.env.WAIT_NOTICE_MS = '60';
process.env.TON_PAUSE_MS = '0';   // Pause vor dem ersten Ton: ton-pause.test.js
const test = require('node:test');
const assert = require('assert');
const { EventEmitter } = require('events');
const { CallSession, ACTIVE_CALLS, resumeOffset } = require('../lib/call-session');

function mk(device, answerMs) {
  const ev = []; const dialog = new EventEmitter();
  const endpoint = { on() {}, uuid: 'u',
    play: (url) => { ev.push('play:' + url); return new Promise(r => setTimeout(r, /hold/.test(url) ? 10000 : 5)); },
    api: async (c, a) => { ev.push('api:' + a); } };
  const call = new CallSession({ endpoint, dialog, callUuid: 'w', device,
    options: { ttsService: { generateSpeech: async (t) => 'tts:' + t },
      claudeBridge: { query: () => new Promise(r => setTimeout(() => r('🗣️ VOICE_RESPONSE: ok'), answerMs)) } } });
  return { call, ev, dialog };
}

test('Antwort bleibt aus: Zwischenansage, dann wieder Musik', async () => {
  const { call, ev } = mk({ extension: '701', type: 'host' }, 170);
  await call.askClaude('http://a', 'x', { thinkingPhrases: ['Moment.'] });
  const notices = ev.filter(e => /^play:tts:(?!Moment\.)/.test(e))   /* Text ist zufällig */;
  assert.ok(notices.length >= 1, ev.join('\n'));
  assert.ok(ev.filter(e => /hold/.test(e)).length >= 2);
});

test('schnelle Antwort: keine Zwischenansage', async () => {
  const { call, ev } = mk({ extension: '700' }, 20);
  await call.askClaude('http://a', 'x', { thinkingPhrases: ['Moment.'] });
  assert.ok(!ev.some(e => /noch dran|noch dabei/.test(e)));
});

test('Satzende-Stille: Rechner länger, sonst Standard, je Gerät einstellbar', () => {
  assert.strictEqual(mk({ type: 'host' }, 1).call.endSilenceMs(1200), 2000);
  assert.strictEqual(mk({ type: 'operator' }, 1).call.endSilenceMs(1200), 1200);
  assert.strictEqual(mk({ type: 'claude', end_silence_ms: 1500 }, 1).call.endSilenceMs(1200), 1500);
});

test('laufende Anrufe: drin bis zum Auflegen', () => {
  const { call, dialog } = mk({ extension: '700' }, 1);
  assert.ok(ACTIVE_CALLS.has(call));
  dialog.emit('destroy');
  assert.ok(!ACTIVE_CALLS.has(call));
});

test('Fehl-Abbruch (Barge-in ohne Text): weiter ab der Abbruchstelle, nicht von vorn (Julian 15.12.)', async () => {
  const { call } = mk({ extension: '701', type: 'host' }, 1);
  const said = [];
  call.say = async (t, o) => { said.push([t, o]); };
  const answers = ['', 'tschüss'];
  call.listen = async () => { call.lastListenBarged = answers.length === 2; return answers.shift(); };
  // 6 s gespielt bei 8 Samples/ms → Position 48000; 1,5 s zurück = 36000
  call._interrupted = { text: 'Die lange Antwort.', url: 'u', result: { playbackLastOffsetPos: '48000', playbackMilliseconds: '6000' } };
  await call.converse('http://a', { greeting: null });
  assert.strictEqual(said[0][0], 'Die lange Antwort.');
  assert.strictEqual(said[0][1].seekOffset, 36000);
  assert.strictEqual(said[0][1].url, 'u');
  assert.ok(said[0][1].minSpeechMs >= 1500);
  assert.ok(!said.some(([t]) => /nichts verstanden/.test(t)));
});

test('Fehl-Abbruch ohne bekannte Position: nichts wiederholen', async () => {
  const { call } = mk({ extension: '701', type: 'host' }, 1);
  const said = [];
  call.say = async (t, o) => { said.push([t, o]); };
  const answers = ['', 'tschüss'];
  call.listen = async () => { call.lastListenBarged = answers.length === 2; return answers.shift(); };
  call._interrupted = { text: 'Die lange Antwort.', url: 'u' };
  await call.converse('http://a', { greeting: null });
  assert.ok(!said.some(([t]) => t === 'Die lange Antwort.'));
});

test('resumeOffset: kaum gespielt → von vorn, fortgesetzt → nie vor den letzten Einstieg', () => {
  assert.strictEqual(resumeOffset({ result: { playbackLastOffsetPos: '8000', playbackMilliseconds: '1000' } }), 0);
  assert.strictEqual(resumeOffset({ startOffset: 40000, result: { playbackLastOffsetPos: '44000', playbackMilliseconds: '500' } }), 40000);
  assert.strictEqual(resumeOffset({ result: {} }), -1);
});
