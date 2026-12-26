'use strict';
// 23.12.: Spracherkennung mit Ausweichkette – ausgefallener Anbieter 10 min übersprungen, leerer Text ist kein Fehler.
const test = require('node:test');
const assert = require('node:assert');
const axios = require('axios');

test('erster Anbieter fällt aus → zweiter, danach wird der erste übersprungen', async () => {
  process.env.STT_PROVIDER = 'homeassistant';
  process.env.HA_URL = 'http://ha'; process.env.HA_TOKEN = 't';
  process.env.HA_STT_PROVIDERS = 'stt.a,stt.b';
  const calls = [];
  const orig = axios.post;
  axios.post = async (url) => {
    calls.push(url.split('/').pop());
    if (url.endsWith('stt.a')) return { data: { text: null, result: 'error' } };
    return { data: { text: '', result: 'success' } };          // Stille
  };
  try {
    const stt = require('../lib/whisper-client');
    assert.strictEqual(await stt.transcribe(Buffer.alloc(640), { sampleRate: 16000 }), '');
    assert.deepStrictEqual(calls, ['stt.a', 'stt.b']);
    calls.length = 0;
    await stt.transcribe(Buffer.alloc(640), { sampleRate: 16000 });
    assert.deepStrictEqual(calls, ['stt.b'], 'ausgefallener Anbieter wird übersprungen');
    stt._sttDownUntil.clear();
  } finally { axios.post = orig; delete process.env.HA_STT_PROVIDERS; }
});

test('Standard ist ElevenLabs, nicht mehr die HA-Cloud', () => {
  delete process.env.HA_STT_PROVIDERS; delete process.env.HA_STT_PROVIDER;
  assert.deepStrictEqual(require('../lib/whisper-client').sttProviders(), ['stt.elevenlabs_sprache_zu_text']);
});

test('faster_whisper bekommt „de“, Cloud-Anbieter „de-DE“', async () => {
  process.env.HA_STT_PROVIDERS = 'stt.a,stt.faster_whisper';
  const lang = []; const orig = axios.post;
  axios.post = async (url, _b, o) => { lang.push(o.headers['X-Speech-Content'].split('language=')[1]); if (/stt\.a$/.test(url)) throw new Error('weg'); return { data: { text: 'ja', result: 'success' } }; };
  const stt = require('../lib/whisper-client');
  try { assert.strictEqual(await stt.transcribe(Buffer.alloc(640), { sampleRate: 16000 }), 'ja'); assert.deepStrictEqual(lang, ['de-DE', 'de']); }
  finally { axios.post = orig; stt._sttDownUntil.clear(); delete process.env.HA_STT_PROVIDERS; }
});

test('Whisper wird nur einzeln gefragt, auch nach einem Fehler', async () => {
  process.env.HA_STT_PROVIDERS = 'stt.faster_whisper';
  let laufend = 0, max = 0, n = 0; const orig = axios.post;
  axios.post = async () => {
    max = Math.max(max, ++laufend);
    await new Promise(r => setTimeout(r, 10));
    laufend--;
    if (++n === 1) throw new Error('weg');
    return { data: { text: 'ja', result: 'success' } };
  };
  const stt = require('../lib/whisper-client');
  try {
    const r = await Promise.allSettled([1, 2, 3].map(() => stt.transcribe(Buffer.alloc(640), { sampleRate: 16000 })));
    assert.deepStrictEqual(r.map(x => x.status), ['rejected', 'fulfilled', 'fulfilled']);
    assert.strictEqual(max, 1);
  } finally { axios.post = orig; stt._sttDownUntil.clear(); delete process.env.HA_STT_PROVIDERS; }
});
