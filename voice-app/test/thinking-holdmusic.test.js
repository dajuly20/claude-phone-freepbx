/**
 * Julian 14.12.: Vermittlung klang abgehackt – Denk-Satz wurde von uuid_break mitten im Wort abgeschnitten,
 * danach rutschte Wartemusik aus der Warteschlange nach. Jetzt: Denk-Satz läuft zu Ende, Musik nur bei Bedarf,
 * Abbruch mit „all“.
 * Run with: node --test test/thinking-holdmusic.test.js
 */
process.env.TON_PAUSE_MS = '0';   // Pause vor dem ersten Ton: ton-pause.test.js
const test = require('node:test');
const assert = require('assert');
const { CallSession } = require('../lib/call-session');

function mk({ answerMs, phraseMs }) {
  const ev = [];
  const endpoint = { on() {}, uuid: 'u',
    play: (url) => { ev.push('play:' + url); return new Promise(r => setTimeout(r, /hold|wodka|music/i.test(url) ? 10000 : phraseMs)); },
    api: async (cmd, arg) => { ev.push('api:' + cmd + ' ' + arg); } };
  const call = new CallSession({ endpoint, dialog: { on() {} }, callUuid: 'u', device: { extension: '700' },
    options: { ttsService: { generateSpeech: async (t) => 'tts:' + t },
      claudeBridge: { query: () => new Promise(r => setTimeout(() => { ev.push('answer'); r('🗣️ VOICE_RESPONSE: ok'); }, answerMs)) } } });
  return { call, ev };
}

test('schnelle Antwort während des Denk-Satzes: kein Abbruch, keine Wartemusik', async () => {
  const { call, ev } = mk({ answerMs: 30, phraseMs: 120 });
  const r = await call.askClaude('http://a', 'hallo', { thinkingPhrases: ['Moment.'] });
  assert.match(r, /ok/);
  assert.deepStrictEqual(ev.filter(e => e.startsWith('api:')), []);
  assert.ok(!ev.some(e => /hold/.test(e)));
  assert.ok(ev.indexOf('answer') < ev.length);   // Antwort kam, Satz lief trotzdem zu Ende
});

test('langsame Antwort: nach dem Denk-Satz Wartemusik, danach Abbruch mit all', async () => {
  const { call, ev } = mk({ answerMs: 200, phraseMs: 30 });
  await call.askClaude('http://a', 'hallo', { thinkingPhrases: ['Moment.'] });
  const playIdx = ev.findIndex(e => e.startsWith('play:tts:'));
  const holdIdx = ev.findIndex(e => /hold/.test(e));
  assert.ok(playIdx >= 0 && holdIdx > playIdx);
  assert.ok(ev.includes('api:uuid_break u all'));
});
