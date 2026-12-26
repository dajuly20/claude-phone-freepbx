'use strict';
// 26.12.: Stimme und Erkennung über den zentralen Sprachdienst, die eigene Kette bleibt der Notweg.
process.env.ELEVENLABS_API_KEY = 'x'; process.env.TTS_CACHE = 'off';
process.env.HA_URL = 'http://ha'; process.env.HA_TOKEN = 't'; process.env.STT_PROVIDER = 'homeassistant';
process.env.SPRACHDIENST_URL = 'http://sd';
process.env.HA_STT_PROVIDERS = 'sprachdienst,stt.b';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const log = []; let quelle = 'elevenlabs', fehler = null;
const fake = async () => { log.push('eleven'); return { data: Buffer.from('EL') }; };
fake.get = async (url) => { log.push(url); if (fehler) throw fehler; return { data: { menue: { id: 'V', modell: 'eleven_multilingual_v2' }, haus: { id: 'V', modell: 'eleven_turbo_v2_5' } } }; };
fake.post = async (url, body) => {
  log.push(url);
  if (url.startsWith('http://ha')) return { data: { text: 'notweg', result: 'success' } };
  if (fehler) throw fehler;
  if (url.endsWith('/stt')) return { data: { text: ' Licht aus ', quelle: 'elevenlabs' } };
  log.push(JSON.parse(body).stimme);
  return { data: Buffer.from('RIFF'), headers: { 'x-quelle': quelle } };
};
require.cache[require.resolve('axios')] = { id: 'axios', loaded: true, exports: fake };
const tts = require('../lib/tts-service');
const stt = require('../lib/whisper-client');
tts.setAudioDir(fs.mkdtempSync(path.join(os.tmpdir(), 'sd-')));
const weg = (status) => Object.assign(new Error('weg'), status ? { response: { status } } : {});

test('spricht über den Dienst, Name mit dem Modell der Voice-App, WAV', async () => {
  const info = {};
  assert.match(await tts.generateSpeech('Hallo', 'V', info), /\/tts-.*\.wav$/);
  assert.strictEqual(info.fallback, undefined);
  assert.deepStrictEqual(log, ['http://sd/stimmen', 'http://sd/tts', 'haus']);
});

test('X-Quelle ersatz → Fräulein sagt den Ersatz an', async () => {
  quelle = 'ersatz'; const info = {};
  await tts.generateSpeech('Hallo', 'V', info);
  assert.strictEqual(info.fallback, true);
});

test('unbekannte Stimme → eigene Kette', async () => {
  log.length = 0;
  await tts.generateSpeech('Hallo', 'unbekannt');
  assert.deepStrictEqual(log, ['http://sd/stimmen', 'eleven']);
});

test('Dienst weg → eigene Kette und eine Minute nicht mehr fragen; 4xx pausiert nicht', async () => {
  tts._resetPause(); fehler = weg(400); log.length = 0;
  await tts.generateSpeech('eins', 'V'); await tts.generateSpeech('zwei', 'V');
  assert.deepStrictEqual(log, ['http://sd/stimmen', 'eleven', 'http://sd/stimmen', 'eleven']);
  fehler = weg(503); log.length = 0;
  await tts.generateSpeech('drei', 'V'); await tts.generateSpeech('vier', 'V');
  assert.deepStrictEqual(log, ['http://sd/stimmen', 'eleven', 'eleven']);
});

test('Erkennung über den Dienst, bei Ausfall über die Kette', async () => {
  fehler = null;
  assert.strictEqual(await stt.transcribe(Buffer.alloc(640), { sampleRate: 16000 }), 'Licht aus');
  fehler = weg();
  assert.strictEqual(await stt.transcribe(Buffer.alloc(640), { sampleRate: 16000 }), 'notweg');
});
