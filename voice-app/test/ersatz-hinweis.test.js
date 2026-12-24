/**
 * Julian 14.12.: Springt die Ersatzstimme ein, sagt das Fräulein vorher einmal pro Anruf
 * „Hallo, ich bin das Fräulein vom Amt und ich bin hier Ersatz für die richtige Stimme von ElevenLabs.“
 * Run with: node --test test/ersatz-hinweis.test.js
 */
process.env.TON_PAUSE_MS = '0';   // Pause vor dem ersten Ton: ton-pause.test.js
const test = require('node:test');
const assert = require('assert');
const { CallSession } = require('../lib/call-session');
const tts = require('../lib/tts-service');

function mk({ fallback, hinweis = 'http://x/ersatz-hinweis.mp3' }) {
  const played = [];
  const endpoint = { on() {}, uuid: 'u', play: async (url) => { played.push(url); }, api: async () => {} };
  const ttsService = {
    generateSpeech: async (t, v, info) => { if (fallback && info) info.fallback = true; return 'tts:' + t; },
    ersatzHinweisUrl: () => hinweis
  };
  const call = new CallSession({ endpoint, dialog: { on() {} }, callUuid: 'u', device: { extension: '701' },
    options: { ttsService } });
  call.bargeInEnabled = () => false;
  return { call, played };
}

test('Ersatzstimme: Fräulein-Ansage einmal vorab, dann der normale Text', async () => {
  const { call, played } = mk({ fallback: true });
  await call.say('Erster Satz.');
  await call.say('Zweiter Satz.');
  assert.deepStrictEqual(played, ['http://x/ersatz-hinweis.mp3', 'tts:Erster Satz.', 'tts:Zweiter Satz.']);
});

test('ElevenLabs läuft: keine Ansage', async () => {
  const { call, played } = mk({ fallback: false });
  await call.say('Satz.');
  assert.deepStrictEqual(played, ['tts:Satz.']);
});

test('Datei fehlt: kein Abbruch, nur der Text', async () => {
  const { call, played } = mk({ fallback: true, hinweis: null });
  await call.say('Satz.');
  assert.deepStrictEqual(played, ['tts:Satz.']);
});

test('Wortlaut der Ansage wie mit Julian/freepbx abgestimmt', () => {
  assert.strictEqual(tts.ERSATZ_TEXT,
    'Hallo, ich bin das Fräulein vom Amt und ich bin hier Ersatz für die richtige Stimme von ElevenLabs.');
});
