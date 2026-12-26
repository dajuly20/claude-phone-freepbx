'use strict';
// 26.12.: Hängt ElevenLabs, statt einen Fehler zu liefern, muss die Ersatzstimme aus Home Assistant sprechen.
process.env.TTS_ELEVENLABS_TIMEOUT_MS = '200';
process.env.ELEVENLABS_API_KEY = 'x';
process.env.TTS_CACHE = 'off';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');

test('hängendes ElevenLabs: nach dem Zeitlimit spricht die Ersatzstimme', async () => {
  const srv = http.createServer((req, res) => {
    req.resume();
    if (req.url.startsWith('/v1/')) return;                      // ElevenLabs antwortet nie
    res.end(req.url === '/api/tts_get_url' ? '{"path":"/ton.mp3"}' : 'ID3ton');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  process.env.HA_URL = base; process.env.HA_TOKEN = 'x';
  const umleiten = axios.interceptors.request.use(c => { c.url = c.url.replace('https://api.elevenlabs.io', base); return c; });
  const tts = require('../lib/tts-service');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-'));
  tts.setAudioDir(dir);
  try {
    const info = {};
    await tts.generateSpeech('Hallo', 'stimme', info);
    assert.strictEqual(info.fallback, true);
  } finally { axios.interceptors.request.eject(umleiten); srv.closeAllConnections(); srv.close(); fs.rmSync(dir, { recursive: true }); }
});
